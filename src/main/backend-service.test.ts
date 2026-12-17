import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  OmpBackendService,
  REMOTE_ALLOWED_CHANNELS,
  WorkspacesConflictError,
  type PoolLike,
} from '../../electron/backend-service';
import { IPC } from '../shared/ipc-channels';
import type { OmpModelsConfig, OmpProviderConfig } from '../shared/ipc-channels';
import { sanitizeModelsConfigForRemote } from '../../electron/omp-config';
import type { RemoteEventEnvelope } from '../shared/remote-types';

describe('OmpBackendService', () => {
  let tmpDir: string;
  let modelsStore: OmpModelsConfig;
  let poolCalls: Array<{ fn: string; sp: string; arg?: unknown }>;
  let broadcasts: Array<{ channel: string; payload: unknown; target: string; envelope?: RemoteEventEnvelope }>;
  let pinnedSet: Set<string>;
  let service: OmpBackendService;
  let writeShouldFail: Error | null;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omp-backend-svc-'));
    modelsStore = {
      providers: {
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          api: 'openai-completions',
          apiKey: 'sk-super-secret-value',
        },
      },
    };
    poolCalls = [];
    broadcasts = [];
    pinnedSet = new Set();
    writeShouldFail = null;

    const fakePool: PoolLike = {
      get: () => ({}),
      onlinePaths: () => ['/proj/a'],
      pin: (sp, id) => {
        pinnedSet.add(`${sp}::${id}`);
        poolCalls.push({ fn: 'pin', sp, arg: id });
      },
      unpin: (sp, id) => {
        pinnedSet.delete(`${sp}::${id}`);
        poolCalls.push({ fn: 'unpin', sp, arg: id });
      },
      send: async (sp, cmd) => {
        poolCalls.push({ fn: 'send', sp, arg: cmd });
        return { type: 'response', command: cmd.type, success: true } as any;
      },
      write: (sp, cmd) => {
        if (writeShouldFail) throw writeShouldFail;
        poolCalls.push({ fn: 'write', sp, arg: cmd });
      },
      acquire: async () => undefined,
      acquireNew: async () => undefined,
      evict: () => undefined,
      renameKey: (oldKey, newKey) => {
        poolCalls.push({ fn: 'renameKey', sp: oldKey, arg: newKey });
      },
    };

    service = new OmpBackendService({
      userDataDir: tmpDir,
      getPool: () => fakePool,
      getAgentDir: () => path.join(tmpDir, 'agent'),
      getOmpInfo: () => ({ path: 'omp', version: '19.0.0', agentDir: path.join(tmpDir, 'agent') }),
      broadcast: (channel, payload, target, envelope) => {
        broadcasts.push({ channel, payload, target, envelope });
      },
      sessions: {
        listSessions: async () => [],
        deleteSession: async () => undefined,
        readSessionMessages: async () => [],
        readUserEntries: async () => [],
        readSessionTail: async () => null,
      },
      skills: {
        listSkills: async () => [],
        readSkillDetail: async (name) => ({ name, enabled: true }),
        setSkillEnabled: async () => undefined,
        uninstallSkill: async () => ({ ok: true, moved: [] }),
      },
      automations: {
        loadAutomations: async () => ({ version: 1, tasks: [], runs: [] }),
        saveAutomations: async () => undefined,
        recordAutomationRun: async () => undefined,
      },
      models: {
        readModelsConfig: async () => modelsStore,
        writeProvider: async (id, cfg: OmpProviderConfig) => {
          const prev = modelsStore.providers?.[id];
          const next = { ...cfg };
          if (cfg.clearApiKey) {
            delete next.apiKey;
          } else if (!next.apiKey && prev?.apiKey && cfg.auth !== 'none') {
            next.apiKey = prev.apiKey;
          }
          delete next.apiKeyConfigured;
          delete next.clearApiKey;
          modelsStore.providers = { ...(modelsStore.providers ?? {}), [id]: next };
        },
        deleteProvider: async () => undefined,
        fetchProviderModels: async () => [],
      },
      bridges: {
        getWecomStatus: () => null,
        saveWecomConfig: async () => ({ enabled: false, connected: false, botId: '', cwd: '', approvalMode: 'yolo', injectMode: 'steer', bindings: [], activeChats: [] }),
        testWecom: async () => ({ ok: true, message: 'ok' }),
        getFeishuStatus: () => null,
        saveFeishuConfig: async () => ({ enabled: false, connected: false, botId: '', cwd: '', approvalMode: 'yolo', injectMode: 'steer', bindings: [], activeChats: [] }),
        testFeishu: async () => ({ ok: true, message: 'ok' }),
      },
      resolveHookArgs: async () => [],
      parseHookFile: async (p) => ({ path: p, hasDefault: true, namedHooks: [], events: [] }),
      syncCustomCss: async () => ({}),
      appendDiag: () => undefined,
    });
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('enforces explicit channel whitelist for remote calls', async () => {
    expect(REMOTE_ALLOWED_CHANNELS.has(IPC.RemoteSaveConfig)).toBe(false);
    await expect(
      service.invokeChannel(IPC.RemoteSaveConfig, [{}], { isRemote: true }),
    ).rejects.toThrow(/禁止调用/);
    await expect(
      service.invokeChannel(IPC.WindowClose, [], { isRemote: true }),
    ).rejects.toThrow(/禁止调用/);
  });

  it('strips plaintext apiKey from remote readModelsConfig while preserving desktop reads', async () => {
    const remoteCfg = (await service.invokeChannel(IPC.OmpModelsRead, [], { isRemote: true })) as OmpModelsConfig;
    expect(remoteCfg.providers?.deepseek?.apiKey).toBeUndefined();
    expect(remoteCfg.providers?.deepseek?.apiKeyConfigured).toBe(true);

    const desktopCfg = (await service.invokeChannel(IPC.OmpModelsRead, [], { isRemote: false })) as OmpModelsConfig;
    expect(desktopCfg.providers?.deepseek?.apiKey).toBe('sk-super-secret-value');

    const sanitized = sanitizeModelsConfigForRemote(modelsStore);
    expect(sanitized.providers?.deepseek?.apiKey).toBeUndefined();
    expect(sanitized.providers?.deepseek?.apiKeyConfigured).toBe(true);
  });

  it('implements first-wins 3-step UI approval state machine with renameKey, cancel.targetId, and write failures', async () => {
    // 1) 新请求入队 & renameKey 迁移
    service.trackPoolFrame('__new_temp1', { type: 'extension_ui_request', id: 'req-1', method: 'confirm', title: 'Run bash?' });
    expect(service.getStateSnapshot().pendingUiRequests).toHaveLength(1);
    expect(pinnedSet.has('__new_temp1::req-1')).toBe(true);

    service.renameKey('__new_temp1', '/real/session.jsonl');
    expect(service.getStateSnapshot().pendingUiRequests[0]?.sessionPath).toBe('/real/session.jsonl');

    // 2) 瞬态写失败时回滚为 pending 允许重试
    writeShouldFail = new Error('transient pipe busy');
    await expect(
      service.rpcSend('__new_temp1', { type: 'extension_ui_response', id: 'req-1', confirmed: true }),
    ).rejects.toThrow(/transient/);
    expect(service.getStateSnapshot().pendingUiRequests).toHaveLength(1);

    // 3) 写成功：用服务端记录的 /real/session.jsonl 写入，unpin 并广播 remote:ui-resolved
    writeShouldFail = null;
    const r1 = await service.rpcSend('__new_temp1', { type: 'extension_ui_response', id: 'req-1', confirmed: true });
    expect((r1 as { success?: boolean }).success).toBe(true);
    expect(poolCalls.find((c) => c.fn === 'write')?.sp).toBe('/real/session.jsonl');
    expect(pinnedSet.has('/real/session.jsonl::req-1')).toBe(false);
    expect(broadcasts.some((b) => b.channel === IPC.RemoteUiResolved)).toBe(true);

    // 4) 第二次并发应答幂等返回 alreadyResolved，不再写 omp
    const writeCountBefore = poolCalls.filter((c) => c.fn === 'write').length;
    const r2 = (await service.rpcSend('/real/session.jsonl', {
      type: 'extension_ui_response',
      id: 'req-1',
      confirmed: true,
    })) as { alreadyResolved?: boolean };
    expect(r2.alreadyResolved).toBe(true);
    expect(poolCalls.filter((c) => c.fn === 'write').length).toBe(writeCountBefore);

    // 5) cancel 帧按 targetId 清理
    service.trackPoolFrame('/real/session.jsonl', { type: 'extension_ui_request', id: 'req-2', method: 'confirm' });
    service.trackPoolFrame('/real/session.jsonl', { type: 'extension_ui_request', id: 'cancel-evt', method: 'cancel', targetId: 'req-2' });
    expect(service.getStateSnapshot().pendingUiRequests).toHaveLength(0);

    // 6) 进程离线写失败清理孤儿请求
    service.trackPoolFrame('/real/session.jsonl', { type: 'extension_ui_request', id: 'req-3', method: 'confirm' });
    writeShouldFail = new Error('omp process not online for session: /real/session.jsonl');
    await expect(
      service.rpcSend('/real/session.jsonl', { type: 'extension_ui_response', id: 'req-3', confirmed: true }),
    ).rejects.toThrow(/not online/);
    expect(service.getStateSnapshot().pendingUiRequests).toHaveLength(0);
  });

  it('maintains monotonic eventSeq and serverBootId across snapshot and broadcasts', async () => {
    service.emitEvent(IPC.RpcEvent, { type: 'agent_start', __sessionPath: '/proj/a' }, 'all');
    const snap = service.getStateSnapshot();
    expect(snap.serverBootId).toBe(service.serverBootId);
    expect(snap.snapshotSeq).toBe(1);

    service.emitEvent(IPC.RpcEvent, { type: 'agent_end', __sessionPath: '/proj/a' }, 'all');
    const last = broadcasts[broadcasts.length - 1];
    expect(last?.envelope?.seq).toBe(2);
    expect(last?.envelope?.serverBootId).toBe(snap.serverBootId);
  });

  it('rejects stale WorkspacesSave with WorkspacesConflictError and propagates write failures', async () => {
    const initial = await service.getWorkspaces();
    expect(initial.workspacesVersion).toBe(1);

    const saved = await service.saveWorkspaces(
      { version: 1, workspaces: [{ id: 'w1', cwd: tmpDir, displayName: 'W1', collapsed: false, createdAt: 1 }], currentId: 'w1' },
      1,
    );
    expect(saved.workspacesVersion).toBe(2);

    // 使用过期 baseVersion=1 提交必须抛 409 WorkspacesConflictError
    await expect(
      service.saveWorkspaces({ version: 1, workspaces: [], currentId: null }, 1),
    ).rejects.toBeInstanceOf(WorkspacesConflictError);

    // 模拟磁盘写入失败：必须向上 reject，绝不静默吞错或递增版本号
    const spy = vi.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(new Error('EACCES: disk full'));
    await expect(
      service.saveWorkspaces({ version: 1, workspaces: [], currentId: null }, 2),
    ).rejects.toThrow(/disk full/);
    spy.mockRestore();
    expect(service.getWorkspacesVersion()).toBe(2);
  });

  it('browseRemoteFs normalizes paths, filters extensions, and rejects null bytes', async () => {
    const dir = path.join(tmpDir, 'fs-test');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'hook.ts'), 'export default () => {}');
    await fs.promises.writeFile(path.join(dir, 'note.txt'), 'secret');

    await expect(service.browseRemoteFs('bad\0path', { mode: 'dir' })).rejects.toThrow(/非法路径/);
    const res = await service.browseRemoteFs(dir, { mode: 'file', extensions: ['.ts'] });
    expect(res.entries.map((e) => e.name)).toEqual(['hook.ts']);
    expect((res.entries[0] as unknown as { content?: string }).content).toBeUndefined();
  });

  it('emits RemotePromptSent to desktop-only when remote client sends prompt/steer/follow_up', async () => {
    broadcasts.length = 0;
    await service.invokeChannel(
      IPC.RpcSend,
      ['/proj/s1.jsonl', { type: 'prompt', message: 'hello from plugin' }],
      { isRemote: true },
    );
    const remoteEvents = broadcasts.filter((b) => b.channel === IPC.RemotePromptSent);
    expect(remoteEvents).toHaveLength(1);
    expect(remoteEvents[0]?.target).toBe('desktop-only');
    expect(remoteEvents[0]?.payload).toMatchObject({
      sessionPath: '/proj/s1.jsonl',
      message: 'hello from plugin',
      mode: 'prompt',
    });

    // 桌面端自己发送时不重复触发 RemotePromptSent
    broadcasts.length = 0;
    await service.invokeChannel(
      IPC.RpcSend,
      ['/proj/s1.jsonl', { type: 'prompt', message: 'hello from desktop' }],
      { isRemote: false },
    );
    expect(broadcasts.filter((b) => b.channel === IPC.RemotePromptSent)).toHaveLength(0);
  });

  it('persists and reloads showIntermediateText boolean in workspaces.json', async () => {
    await service.saveWorkspaces({ version: 1, workspaces: [], currentId: null, showIntermediateText: false }, 1);
    const loaded1 = await service.getWorkspaces();
    expect(loaded1.file.showIntermediateText).toBe(false);

    await service.saveWorkspaces({ version: 1, workspaces: [], currentId: null, showIntermediateText: true }, 2);
    const loaded2 = await service.getWorkspaces();
    expect(loaded2.file.showIntermediateText).toBe(true);
  });

  it('broadcasts OmpSessionForked, migrates pending UI requests, and returns onlinePaths on RendererReady', async () => {
    service.trackPoolFrame('D:\\proj\\parent.jsonl', {
      type: 'extension_ui_request',
      id: 'fork-req-1',
      method: 'confirm',
      title: 'Continue?',
    });
    broadcasts.length = 0;

    service.handlePoolSessionForked('D:\\proj\\parent.jsonl', 'D:\\proj\\forked.jsonl');
    expect(broadcasts.some((b) =>
      b.channel === IPC.OmpSessionForked
      && b.target === 'all'
      && (b.payload as { parentPath?: string; newPath?: string }).parentPath === 'D:\\proj\\parent.jsonl'
      && (b.payload as { parentPath?: string; newPath?: string }).newPath === 'D:\\proj\\forked.jsonl',
    )).toBe(true);
    expect(service.getStateSnapshot().pendingUiRequests[0]?.sessionPath).toBe('D:\\proj\\forked.jsonl');

    // 迟到的旧路径审批应答通过 keyAliases 与大小写归一校验正常落到分叉后的新会话
    const resp = await service.rpcSend('d:/proj/parent.jsonl', {
      type: 'extension_ui_response',
      id: 'fork-req-1',
      confirmed: true,
    });
    expect((resp as { success?: boolean }).success).toBe(true);
    expect(poolCalls.filter((c) => c.fn === 'write').pop()?.sp).toBe('D:\\proj\\forked.jsonl');

    // RendererReady 返回当前在线路径列表供桌面端重载同步在线态
    const readyRes = (await service.invokeChannel(IPC.RendererReady, [], { isRemote: false })) as { onlinePaths?: string[] };
    expect(readyRes.onlinePaths).toEqual(['/proj/a']);
  });
});
