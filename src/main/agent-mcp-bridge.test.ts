/**
 * agent-mcp-bridge.test.ts — 本机标准 HTTP MCP 桥集成测试（真实回环 HTTP + 真实 OmpBackendService + RemoteAuthManager）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { LocalBridgeAuthManager } from '../../electron/local-bridge-auth';
import { RemoteAuthManager } from '../../electron/remote-auth';
import { OmpBackendService, type PoolLike } from '../../electron/backend-service';
import {
  AgentMcpBridge,
  isAllowedLoopbackHost,
  isAllowedOriginHeader,
  isWithinSessionsRoot,
} from '../../electron/agent-mcp-bridge';
import { IPC } from '../shared/ipc-channels';
import type { RpcCommand, RpcResponse } from '../shared/rpc-types';

function httpJsonRequest(
  port: number,
  pathname: string,
  opts: { method?: string; host?: string; origin?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {
      Host: opts.host ?? `127.0.0.1:${port}`,
    };
    if (opts.origin) headers.Origin = opts.origin;
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
    }
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: opts.method ?? 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try {
            json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('AgentMcpBridge helpers', () => {
  it('validates Host / Origin headers', () => {
    expect(isAllowedLoopbackHost('127.0.0.1:17581')).toBe(true);
    expect(isAllowedLoopbackHost('localhost:17581')).toBe(true);
    expect(isAllowedLoopbackHost('[::1]:17581')).toBe(true);
    expect(isAllowedLoopbackHost('evil.example.com:17581')).toBe(false);
    expect(isAllowedLoopbackHost(undefined)).toBe(false);

    expect(isAllowedOriginHeader(undefined)).toBe(true);
    expect(isAllowedOriginHeader('http://127.0.0.1:3000')).toBe(true);
    expect(isAllowedOriginHeader('http://localhost:5173')).toBe(true);
    expect(isAllowedOriginHeader('https://evil.com')).toBe(false);
  });

  it('rejects session paths outside sessionsRoot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-mcp-root-'));
    try {
      const root = path.join(dir, 'sessions');
      const okFile = path.join(root, 'ws', 'a.jsonl');
      fs.mkdirSync(path.dirname(okFile), { recursive: true });
      fs.writeFileSync(okFile, '', 'utf8');

      expect(await isWithinSessionsRoot(okFile, root)).toBe(true);
      expect(await isWithinSessionsRoot(path.join(dir, 'outside.jsonl'), root)).toBe(false);
      expect(await isWithinSessionsRoot(path.join(root, '..', 'outside.jsonl'), root)).toBe(false);
      expect(await isWithinSessionsRoot(path.join(root, 'ws', 'bad.txt'), root)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AgentMcpBridge HTTP MCP integration', () => {
  let tmpDir: string;
  let sessionsRoot: string;
  let realSessionPath: string;
  let auth: LocalBridgeAuthManager;
  let backend: OmpBackendService;
  let bridge: AgentMcpBridge;
  let port: number;
  let token: string;
  let agentId: string;
  let broadcasts: Array<{ channel: string; payload: unknown; target: string }>;
  let online: Map<string, { cwd: string }>;
  let acquireMock: ReturnType<typeof vi.fn>;
  let acquireNewMock: ReturnType<typeof vi.fn>;
  let sendMock: ReturnType<typeof vi.fn>;
  let writeMock: ReturnType<typeof vi.fn>;
  let unpinMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-mcp-int-'));
    sessionsRoot = path.join(tmpDir, 'sessions');
    realSessionPath = path.join(sessionsRoot, 'proj', 'session-1.jsonl');
    fs.mkdirSync(path.dirname(realSessionPath), { recursive: true });
    fs.writeFileSync(realSessionPath, '', 'utf8');

    broadcasts = [];
    online = new Map();
    writeMock = vi.fn();
    unpinMock = vi.fn();
    sendMock = vi.fn(async <T = unknown>(sp: string, cmd: RpcCommand): Promise<RpcResponse<T>> => {
      if (cmd.type === 'get_state') {
        return {
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionFile: realSessionPath } as unknown as T,
        };
      }
      return {
        type: 'response',
        command: cmd.type,
        success: true,
        data: { echoed: cmd.type, sp } as unknown as T,
      };
    });

    acquireMock = vi.fn(async (sp, cwd) => {
      online.set(sp, { cwd });
    });
    acquireNewMock = vi.fn(async (tempKey, cwd) => {
      online.set(tempKey, { cwd });
    });
    const fakePool: PoolLike = {
      get: (sp) => online.get(sp),
      onlinePaths: () => [...online.keys()],
      pin: vi.fn(),
      unpin: unpinMock,
      send: sendMock as PoolLike['send'],
      write: writeMock,
      acquire: acquireMock,
      acquireNew: acquireNewMock,
      evict: vi.fn((sp) => {
        online.delete(sp);
      }),
      renameKey: vi.fn((oldKey, newKey) => {
        const prev = online.get(oldKey) ?? { cwd: tmpDir };
        online.delete(oldKey);
        online.set(newKey, prev);
      }),
    };

    auth = new LocalBridgeAuthManager(tmpDir);
    await auth.init();
    const created = await auth.createAgentToken({ name: 'Antigravity', approvalMode: 'yolo' });
    token = created.deviceToken;
    agentId = created.agent.id;

    backend = new OmpBackendService({
      userDataDir: tmpDir,
      getPool: () => fakePool,
      getAgentDir: () => tmpDir,
      getOmpInfo: () => ({ path: 'omp.exe', version: '19.4.10', agentDir: tmpDir }),
      broadcast: (channel, payload, target) => broadcasts.push({ channel, payload, target }),
      sessions: {
        listSessions: async () => [{ id: 's1', path: realSessionPath, cwd: tmpDir, title: 'Demo', mtime: 100 }],
        deleteSession: async () => undefined,
        readSessionMessages: async () => [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        readUserEntries: async () => [],
        readSessionTail: async () => null,
      },
      skills: {
        listSkills: async () => [],
        readSkillDetail: async () => ({ name: 'x', enabled: true }),
        setSkillEnabled: async () => undefined,
        uninstallSkill: async () => ({ ok: true, moved: [] }),
      },
      automations: {
        loadAutomations: async () => ({ version: 1, tasks: [], runs: [] }),
        saveAutomations: async () => undefined,
        recordAutomationRun: async () => undefined,
      },
      models: {
        readModelsConfig: async () => ({ providers: {} }),
        writeProvider: async () => undefined,
        deleteProvider: async () => undefined,
        fetchProviderModels: async () => [],
      },
      bridges: {
        getWecomStatus: () => null,
        saveWecomConfig: async () => ({} as never),
        testWecom: async () => ({ ok: true, message: 'ok' }),
        getFeishuStatus: () => null,
        saveFeishuConfig: async () => ({} as never),
        testFeishu: async () => ({ ok: true, message: 'ok' }),
      },
      resolveHookArgs: async () => [],
      parseHookFile: async (p) => ({ path: p, hasDefault: false, namedHooks: [], events: [] }),
      syncCustomCss: async () => ({}),
      appendDiag: () => undefined,
    });

    await backend.saveWorkspaces({
      version: 1,
      workspaces: [{ id: 'w1', cwd: tmpDir, displayName: 'Repo', collapsed: false, createdAt: 1, approvalMode: 'yolo' }],
      currentId: 'w1',
    });

    bridge = new AgentMcpBridge({
      backend,
      auth,
      sessionsRootDir: () => sessionsRoot,
      getInfo: () => ({ uiVersion: '0.6.14', ompVersion: '19.4.10', ompPath: 'omp.exe' }),
    });
    port = await bridge.start(0);
  });

  afterEach(async () => {
    await bridge.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('enforces loopback Host, Origin, and PAT Bearer auth (and immediate revocation)', async () => {
    const health = await httpJsonRequest(port, '/health');
    expect(health.status).toBe(200);
    expect(health.json?.ok).toBe(true);

    const noAuth = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(noAuth.status).toBe(401);

    const badHost = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      host: 'evil.com:17581',
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(badHost.status).toBe(403);

    const badOrigin = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      origin: 'https://evil.com',
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(badOrigin.status).toBe(403);

    const okPing = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(okPing.status).toBe(200);
    expect(okPing.json?.result).toEqual({});

    // 远程设备令牌无法调用本地控制桥（彻底隔离）
    const remoteAuth = new RemoteAuthManager(tmpDir);
    await remoteAuth.init();
    const pairSess = remoteAuth.createPairingSession();
    const { deviceToken: remoteDeviceToken } = await remoteAuth.redeemPairToken(
      pairSess.pairToken,
      'Phone',
      'android',
      '100.64.0.10',
    );
    const remoteRejected = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token: remoteDeviceToken,
      body: { jsonrpc: '2.0', id: 99, method: 'ping' },
    });
    expect(remoteRejected.status).toBe(401);

    // 吊销 Agent 令牌后立即拒绝
    await auth.revokeAgent(agentId);
    const revoked = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', id: 2, method: 'ping' },
    });
    expect(revoked.status).toBe(401);
  });

  it('handles MCP initialize, notifications/initialized, tools/list, and thin REST /api/tools/*', async () => {
    const init = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    });
    expect(init.status).toBe(200);
    expect((init.json?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe('omp-ui');

    const notif = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(notif.status).toBe(202);

    const list = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(list.status).toBe(200);
    const tools = (list.json?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.some((t) => t.name === 'omp_send_prompt')).toBe(true);
    expect(tools.some((t) => t.name === 'omp_respond_ui')).toBe(true);

    const rest = await httpJsonRequest(port, '/api/tools/omp_health', {
      method: 'POST',
      token,
      body: {},
    });
    expect(rest.status).toBe(200);
    expect((rest.json?.result as { ok: boolean }).ok).toBe(true);
  });

  it('executes omp_send_prompt with wait=true, token-lean default, verbose mode, and desktop RemotePromptSent sync', async () => {
    sendMock.mockImplementation(async (sp: string, cmd: RpcCommand) => {
      if (cmd.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionFile: realSessionPath } };
      }
      if (cmd.type === 'prompt') {
        queueMicrotask(() => {
          bridge.handleFrame(sp, {
            type: 'message_update',
            assistantMessageEvent: { type: 'thinking_delta', delta: 'deep thoughts' },
            message: { role: 'assistant', content: [] },
          });
          bridge.handleFrame(sp, {
            type: 'tool_execution_start',
            toolCallId: 'tc-1',
            toolName: 'write',
            args: { path: 'demo.html' },
          });
          bridge.handleFrame(sp, {
            type: 'tool_execution_end',
            toolCallId: 'tc-1',
            toolName: 'write',
            isError: false,
          });
          bridge.handleFrame(sp, { type: 'agent_end', isTerminal: false, messages: [] });
          bridge.handleFrame(sp, {
            type: 'agent_end',
            messages: [
              {
                role: 'assistant',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Done!' }],
              },
            ],
          });
        });
      }
      return { type: 'response', command: cmd.type, success: true, data: {} };
    });

    const resp = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'omp_send_prompt', arguments: { message: 'build demo', wait: true, timeoutMs: 5000 } },
      },
    });
    expect(resp.status).toBe(200);
    const mcpResult = resp.json?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(mcpResult.isError).toBe(false);
    const data = JSON.parse(mcpResult.content[0]!.text) as Record<string, unknown>;
    expect(data.sessionPath).toBe(realSessionPath);
    expect(data.status).toBe('completed');
    expect(data.text).toBe('Done!');
    expect(data.thinkingChars).toBe('deep thoughts'.length);
    expect(data.thinking).toBeUndefined();
    expect(data.toolCalls).toEqual([{ toolCallId: 'tc-1', toolName: 'write', isError: false }]);

    // 确认触发了桌面端气泡同步事件
    const promptEvts = broadcasts.filter((b) => b.channel === IPC.RemotePromptSent);
    expect(promptEvts).toHaveLength(1);
    expect(promptEvts[0]?.target).toBe('desktop-only');

    // verbose=true 时返回完整 thinking、messages 与 tool args
    const verboseResp = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'omp_send_prompt',
          arguments: { sessionPath: realSessionPath, message: 'again', wait: true, verbose: true },
        },
      },
    });
    const verboseData = JSON.parse(
      (verboseResp.json?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as Record<string, unknown>;
    expect(verboseData.thinking).toBe('deep thoughts');
    expect(verboseData.toolCalls).toEqual([
      { toolCallId: 'tc-1', toolName: 'write', args: { path: 'demo.html' }, isError: false },
    ]);
  });

  it('returns awaiting_ui on interactive extension_ui_request and syncs omp_respond_ui through BackendService', async () => {
    online.set(realSessionPath, { cwd: tmpDir });
    sendMock.mockImplementation(async (sp: string, cmd: RpcCommand) => {
      if (cmd.type === 'prompt') {
        queueMicrotask(() => {
          const uiFrame = {
            type: 'extension_ui_request' as const,
            id: 'ui-req-99',
            method: 'confirm' as const,
            title: 'Run bash?',
            message: 'npm test',
          };
          backend.trackPoolFrame(sp, uiFrame);
          bridge.handleFrame(sp, uiFrame);
        });
      }
      return { type: 'response', command: cmd.type, success: true, data: {} };
    });

    const promptResp = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'omp_send_prompt', arguments: { sessionPath: realSessionPath, message: 'run tests' } },
      },
    });
    const promptData = JSON.parse(
      (promptResp.json?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; pendingRequests: Array<{ id: string }> };
    expect(promptData.status).toBe('awaiting_ui');
    expect(promptData.pendingRequests[0]?.id).toBe('ui-req-99');

    // 经由 BackendService 应答后，自动写入 pool、unpin 并向全端广播 RemoteUiResolved 关闭桌面弹窗
    const respondResp = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'omp_respond_ui',
          arguments: { sessionPath: realSessionPath, id: 'ui-req-99', confirmed: true },
        },
      },
    });
    expect((respondResp.json?.result as { isError: boolean }).isError).toBe(false);
    expect(writeMock).toHaveBeenCalledWith(realSessionPath, {
      type: 'extension_ui_response',
      id: 'ui-req-99',
      confirmed: true,
    });
    expect(unpinMock).toHaveBeenCalledWith(realSessionPath, 'ui-req-99');
    expect(broadcasts.some((b) => b.channel === IPC.RemoteUiResolved)).toBe(true);
    expect(backend.getStateSnapshot().pendingUiRequests).toHaveLength(0);
  });

  it('handles process exit during send() cleanly without unhandled rejection and blocks path traversal on omp_get_messages', async () => {
    online.set(realSessionPath, { cwd: tmpDir });
    sendMock.mockImplementationOnce(async (sp: string) => {
      bridge.handleProcessExit(sp, 1);
      throw new Error('omp process exited');
    });

    const crashed = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'omp_send_prompt', arguments: { sessionPath: realSessionPath, message: 'boom' } },
      },
    });
    expect(crashed.status).toBe(200);
    expect((crashed.json?.result as { isError: boolean }).isError).toBe(true);

    const traversal = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'omp_get_messages',
          arguments: { sessionPath: path.join(tmpDir, 'secret.jsonl') },
        },
      },
    });
    expect((traversal.json?.result as { isError: boolean }).isError).toBe(true);
    expect((traversal.json?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      'sessions directory',
    );
  });

  it('cleans up turn waiter immediately when HTTP client disconnects mid-wait (P0-1)', async () => {
    online.set(realSessionPath, { cwd: tmpDir });
    let promptDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      promptDispatched = resolve;
    });
    sendMock.mockImplementation(async (_sp: string, cmd: RpcCommand) => {
      if (cmd.type === 'prompt') promptDispatched();
      return { type: 'response', command: cmd.type, success: true, data: {} };
    });

    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: { name: 'omp_send_prompt', arguments: { sessionPath: realSessionPath, message: 'slow', wait: true, timeoutMs: 60000 } },
    });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
      },
    });
    req.on('error', () => undefined);
    req.write(payload);
    req.end();

    await dispatched;
    expect(bridge.activeWaiterCount()).toBe(1);

    // 模拟调用方在等待期间强行断开连接
    req.destroy();
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.activeWaiterCount()).toBe(0);
  });

  it('rejects concurrent wait=true calls on the same session and validates cwd & sessionPath boundaries (P0-3, P1-5, P1-6)', async () => {
    online.set(realSessionPath, { cwd: tmpDir });
    let firstDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      firstDispatched = resolve;
    });
    sendMock.mockImplementation(async (_sp: string, cmd: RpcCommand) => {
      if (cmd.type === 'prompt') firstDispatched();
      return { type: 'response', command: cmd.type, success: true, data: {} };
    });

    // 1) 发起第一个阻塞等待回合
    const firstPromise = httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: { name: 'omp_send_prompt', arguments: { sessionPath: realSessionPath, message: 'turn-1', wait: true } },
      },
    });
    await dispatched;

    // 2) 同会话并发第二个 wait=true 必须立即被拒绝，而非挂死到超时
    const second = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 51,
        method: 'tools/call',
        params: { name: 'omp_send_prompt', arguments: { sessionPath: realSessionPath, message: 'turn-2', wait: true } },
      },
    });
    expect((second.json?.result as { isError: boolean }).isError).toBe(true);
    expect((second.json?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain('active wait=true');

    // 结束第一个回合
    bridge.handleFrame(realSessionPath, {
      type: 'agent_end',
      messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'first-done' }] }],
    });
    const first = await firstPromise;
    expect((first.json?.result as { isError: boolean }).isError).toBe(false);

    // 3) 不存在的 cwd 拒绝
    const badCwd = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 52,
        method: 'tools/call',
        params: { name: 'omp_open_session', arguments: { cwd: path.join(tmpDir, 'does-not-exist-dir') } },
      },
    });
    expect((badCwd.json?.result as { isError: boolean }).isError).toBe(true);
    expect((badCwd.json?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain('工作目录不存在');

    // 4) 越权 sessionPath（未在线且不在 sessionsRoot 内）在 omp_open_session / omp_abort 均被拒绝
    const outsidePath = path.join(tmpDir, 'evil.jsonl');
    const badOpen = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 53,
        method: 'tools/call',
        params: { name: 'omp_open_session', arguments: { sessionPath: outsidePath, cwd: tmpDir } },
      },
    });
    expect((badOpen.json?.result as { isError: boolean }).isError).toBe(true);
    expect((badOpen.json?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain('sessions directory');

    const badAbort = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token,
      body: {
        jsonrpc: '2.0',
        id: 54,
        method: 'tools/call',
        params: { name: 'omp_abort', arguments: { sessionPath: outsidePath } },
      },
    });
    expect((badAbort.json?.result as { isError: boolean }).isError).toBe(true);
    expect((badAbort.json?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain('sessions directory');
  });

  it('applies per-agent default approvalMode, model, and defaultCwd; allows valid overrides and falls back when requested model is missing', async () => {
    const agentDir = path.join(tmpDir, 'agent-workspace');
    fs.mkdirSync(agentDir, { recursive: true });
    const created = await auth.createAgentToken({
      name: 'CoderAgent',
      approvalMode: 'write',
      model: 'openai/gpt-5',
      defaultCwd: agentDir,
    });

    const setModelCalls: Array<{ provider: string; modelId: string }> = [];
    sendMock.mockImplementation(async (_sp: string, cmd: RpcCommand) => {
      if (cmd.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionFile: realSessionPath } };
      }
      if (cmd.type === 'set_model') {
        const m = cmd as { type: 'set_model'; provider: string; modelId: string };
        setModelCalls.push({ provider: m.provider, modelId: m.modelId });
        if (m.provider === 'ghost' && m.modelId === 'missing') {
          return { type: 'response', command: 'set_model', success: false, error: 'Model not found' };
        }
        return { type: 'response', command: 'set_model', success: true, data: { provider: m.provider, id: m.modelId } };
      }
      return { type: 'response', command: cmd.type, success: true, data: {} };
    });

    // 1) 未传参数：全部使用该 Agent 的默认配置（write + openai/gpt-5 + agentDir）
    const r1 = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token: created.deviceToken,
      body: {
        jsonrpc: '2.0',
        id: 60,
        method: 'tools/call',
        params: { name: 'omp_open_session', arguments: {} },
      },
    });
    const d1 = JSON.parse((r1.json?.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
    expect(d1.cwd).toBe(path.resolve(agentDir));
    expect(d1.approvalMode).toBe('write');
    expect(d1.model).toBe('openai/gpt-5');
    expect(acquireNewMock).toHaveBeenLastCalledWith(expect.any(String), path.resolve(agentDir), 'write', undefined, [], expect.anything());
    expect(setModelCalls).toEqual([{ provider: 'openai', modelId: 'gpt-5' }]);

    // 2) 外部显式指定了不存在的模型与非法权限模式：自动回退为该 Agent 的默认配置
    setModelCalls.length = 0;
    const r2 = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token: created.deviceToken,
      body: {
        jsonrpc: '2.0',
        id: 61,
        method: 'tools/call',
        params: {
          name: 'omp_open_session',
          arguments: { approvalMode: 'invalid-mode', model: 'ghost/missing' },
        },
      },
    });
    const d2 = JSON.parse((r2.json?.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
    expect(d2.approvalMode).toBe('write');
    expect(d2.model).toBe('openai/gpt-5');
    expect(String(d2.modelFallback ?? '')).toContain('openai/gpt-5');
    expect(setModelCalls).toEqual([
      { provider: 'ghost', modelId: 'missing' },
      { provider: 'openai', modelId: 'gpt-5' },
    ]);

    // 3) 外部显式指定合法模型与合法权限模式：允许覆盖
    setModelCalls.length = 0;
    const r3 = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token: created.deviceToken,
      body: {
        jsonrpc: '2.0',
        id: 62,
        method: 'tools/call',
        params: {
          name: 'omp_open_session',
          arguments: { approvalMode: 'always-ask', model: 'anthropic/claude-opus-4' },
        },
      },
    });
    const d3 = JSON.parse((r3.json?.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
    expect(d3.approvalMode).toBe('always-ask');
    expect(d3.model).toBe('anthropic/claude-opus-4');
    expect(d3.modelFallback).toBeUndefined();
    expect(setModelCalls).toEqual([{ provider: 'anthropic', modelId: 'claude-opus-4' }]);

    // 4) 在线修改该 Agent 默认配置（不换令牌）：下次不传参立即生效
    await auth.updateAgent(created.agent.id, {
      approvalMode: 'always-ask-cached',
      model: 'google/gemini-2.5-pro',
    });
    setModelCalls.length = 0;
    const r4 = await httpJsonRequest(port, '/mcp', {
      method: 'POST',
      token: created.deviceToken,
      body: {
        jsonrpc: '2.0',
        id: 63,
        method: 'tools/call',
        params: { name: 'omp_open_session', arguments: {} },
      },
    });
    const d4 = JSON.parse((r4.json?.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
    expect(d4.approvalMode).toBe('always-ask-cached');
    expect(d4.model).toBe('google/gemini-2.5-pro');
  });
});
