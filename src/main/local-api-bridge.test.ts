/**
 * local-api-bridge.test.ts — 本地控制桥单元测试 + 真实回环 HTTP/SSE 集成测试（无 Electron mock）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyEnvOverrides,
  loadLocalApiConfig,
  maskToken,
  parseLocalApiConfig,
  saveLocalApiConfig,
} from '../../electron/local-api-config';
import {
  isAllowedLoopbackHost,
  isAuthorizedRequest,
  isWithinSessionsRoot,
  LocalApiBridge,
  type LocalApiBridgeDeps,
} from '../../electron/local-api-bridge';
import type { LocalApiActivityEvent, LocalApiBridgeStatus } from '../shared/ipc-channels';
import type { RpcResponse } from '../shared/rpc-types';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omp-local-api-test-'));
}

function makeFakePool(sessionsRoot: string) {
  const online = new Set<string>();
  const fakeRealSession = path.join(sessionsRoot, 'proj', 'session-1.jsonl');

  const pool = {
    acquire: vi.fn(async (sessionPath: string) => {
      online.add(sessionPath);
      return {} as never;
    }),
    acquireNew: vi.fn(async (tempKey: string) => {
      online.add(tempKey);
      return {} as never;
    }),
    renameKey: vi.fn((oldKey: string, newKey: string) => {
      online.delete(oldKey);
      online.add(newKey);
      return undefined;
    }),
    send: vi.fn(async <T = unknown>(sessionPath: string, cmd: { type: string }): Promise<RpcResponse<T>> => {
      if (cmd.type === 'get_state') {
        return {
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionFile: fakeRealSession } as unknown as T,
        };
      }
      return {
        type: 'response',
        command: cmd.type,
        success: true,
        data: { echoed: cmd.type, sessionPath } as unknown as T,
      };
    }),
    write: vi.fn(),
    evict: vi.fn((sessionPath: string) => {
      online.delete(sessionPath);
    }),
    unpin: vi.fn(),
    onlinePaths: vi.fn(() => [...online]),
    get: vi.fn((sessionPath: string) => (online.has(sessionPath) ? ({} as never) : undefined)),
  };

  return { pool, online, fakeRealSession };
}

function requestWithHost(
  port: number,
  pathname: string,
  opts: { method?: string; host?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {
      Host: opts.host ?? `127.0.0.1:${port}`,
    };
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
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(text) as Record<string, unknown>,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('local-api-config & security helpers', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('解析配置、端口校验/回退、原子落盘与环境变量覆盖', async () => {
    const parsed = parseLocalApiConfig(
      JSON.stringify({ enabled: true, port: 80, token: '  abc  ', approvalMode: 'bad', allowRawRpc: false }),
      'D:\\work',
    );
    expect(parsed).toEqual({
      enabled: true,
      port: 17890,
      token: 'abc',
      cwd: 'D:\\work',
      approvalMode: 'write',
      allowRawRpc: false,
    });

    const dir = makeTempDir();
    dirs.push(dir);
    await saveLocalApiConfig(dir, {
      enabled: true,
      port: 18000,
      token: 'secret-token-1234',
      cwd: 'D:\\proj',
      approvalMode: 'yolo',
      allowRawRpc: true,
    });
    const loaded = await loadLocalApiConfig(dir);
    expect(loaded.port).toBe(18000);
    expect(loaded.token).toBe('secret-token-1234');
    expect(loaded.approvalMode).toBe('yolo');

    const overridden = applyEnvOverrides(loaded, {
      OMP_LOCAL_API: '0',
      OMP_LOCAL_API_PORT: '19001',
      OMP_LOCAL_API_TOKEN: 'env-tok',
    });
    expect(overridden.enabled).toBe(false);
    expect(overridden.port).toBe(19001);
    expect(overridden.token).toBe('env-tok');

    expect(maskToken('')).toBe('');
    expect(maskToken('1234567890abcdef')).toBe('1234…cdef');
  });

  it('Host 白名单与 Bearer 鉴权校验', () => {
    expect(isAllowedLoopbackHost('127.0.0.1:17890')).toBe(true);
    expect(isAllowedLoopbackHost('localhost:17890')).toBe(true);
    expect(isAllowedLoopbackHost('[::1]:17890')).toBe(true);
    expect(isAllowedLoopbackHost('evil.example.com:17890')).toBe(false);
    expect(isAllowedLoopbackHost(undefined)).toBe(false);

    expect(isAuthorizedRequest('Bearer my-secret', 'my-secret')).toBe(true);
    expect(isAuthorizedRequest('Bearer wrong', 'my-secret')).toBe(false);
    expect(isAuthorizedRequest(undefined, 'my-secret')).toBe(false);
  });

  it('sessionsRoot 路径边界校验拒绝目录穿越', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const sessionsRoot = path.join(dir, 'sessions');
    const valid = path.join(sessionsRoot, 'ws', 'chat.jsonl');
    fs.mkdirSync(path.dirname(valid), { recursive: true });
    fs.writeFileSync(valid, '', 'utf8');

    expect(await isWithinSessionsRoot(valid, sessionsRoot)).toBe(true);
    expect(await isWithinSessionsRoot(path.join(dir, 'outside.jsonl'), sessionsRoot)).toBe(false);
    expect(await isWithinSessionsRoot(path.join(sessionsRoot, '..', 'outside.jsonl'), sessionsRoot)).toBe(false);
    expect(await isWithinSessionsRoot(path.join(sessionsRoot, 'ws', 'not-jsonl.txt'), sessionsRoot)).toBe(false);
  });
});

describe('LocalApiBridge HTTP + SSE integration', () => {
  let tmpDir: string;
  let sessionsRoot: string;
  let bridge: LocalApiBridge;
  let fake: ReturnType<typeof makeFakePool>;
  let port: number;
  let token: string;
  let statuses: LocalApiBridgeStatus[];
  let activities: LocalApiActivityEvent[];

  beforeEach(async () => {
    tmpDir = makeTempDir();
    sessionsRoot = path.join(tmpDir, 'sessions');
    fs.mkdirSync(sessionsRoot, { recursive: true });
    fake = makeFakePool(sessionsRoot);
    statuses = [];
    activities = [];
    bridge = new LocalApiBridge();

    const deps: LocalApiBridgeDeps = {
      pool: fake.pool as unknown as LocalApiBridgeDeps['pool'],
      userDataDir: tmpDir,
      resolveHooks: async () => [],
      resolveSystemPrompt: async () => undefined,
      resolveIntentTracing: async () => false,
      getWorkspaces: async () => [],
      listSessions: async () => [
        { id: 's1', path: fake.fakeRealSession, cwd: 'D:\\repo', title: 'Test', mtime: 100 },
      ],
      readSessionMessages: async () => [],
      sessionsRootDir: () => sessionsRoot,
      getInfo: () => ({ uiVersion: '0.6.2', ompVersion: '19.4.10', ompPath: 'omp.exe' }),
      defaultCwd: 'D:\\repo',
      onStatusChange: (s) => statuses.push(s),
      onActivity: (ev) => activities.push(ev),
      log: () => undefined,
    };

    await bridge.init(deps);
    vi.stubEnv('OMP_LOCAL_API_PORT', '0');
    const saved = await bridge.saveConfig({
      enabled: true,
      port: 17890,
      token: 'test-token-value',
      cwd: 'D:\\repo',
      approvalMode: 'write',
      allowRawRpc: true,
    });
    port = saved.actualPort;
    token = bridge.getToken();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await bridge.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('鉴权与 Host 校验：/api/health 免鉴权，/api/info 拒绝无/错 token 和恶意 Host', async () => {
    const health = await requestWithHost(port, '/api/health');
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);

    const noAuth = await requestWithHost(port, '/api/info');
    expect(noAuth.status).toBe(401);

    const badAuth = await requestWithHost(port, '/api/info', { token: 'wrong-token' });
    expect(badAuth.status).toBe(401);

    const badHost = await requestWithHost(port, '/api/info', { host: 'evil.com:17890', token });
    expect(badHost.status).toBe(403);

    const ok = await requestWithHost(port, '/api/info', { token });
    expect(ok.status).toBe(200);
    expect(ok.json.uiVersion).toBe('0.6.2');
  });

  it('POST /api/sessions 新建会话并完成 __bridge_ -> realSession 迁移', async () => {
    const resp = await requestWithHost(port, '/api/sessions', {
      method: 'POST',
      token,
      body: { cwd: 'D:\\repo', approvalMode: 'yolo' },
    });
    expect(resp.status).toBe(200);
    expect(resp.json.sessionPath).toBe(fake.fakeRealSession);
    expect(resp.json.resumed).toBe(false);
    expect(fake.pool.acquireNew).toHaveBeenCalledTimes(1);
    expect(fake.pool.renameKey).toHaveBeenCalledWith(expect.stringMatching(/^__bridge_/), fake.fakeRealSession);
  });

  it('POST /api/prompt(wait=true) 忽略非终态 agent_end 并聚合增量与最终回复', async () => {
    fake.pool.send.mockImplementation((async (sessionPath: string, cmd: { type: string }) => {
      if (cmd.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionFile: fake.fakeRealSession } };
      }
      if (cmd.type === 'prompt') {
        queueMicrotask(() => {
          bridge.handleFrame(sessionPath, {
            type: 'message_update',
            assistantMessageEvent: { type: 'thinking_delta', delta: 'step1 ' },
            message: { role: 'assistant', content: [] },
          });
          bridge.handleFrame(sessionPath, {
            type: 'tool_execution_start',
            toolCallId: 'tc1',
            toolName: 'read',
            args: { path: 'a.ts' },
          });
          bridge.handleFrame(sessionPath, {
            type: 'tool_execution_end',
            toolCallId: 'tc1',
            toolName: 'read',
            isError: false,
          });
          bridge.handleFrame(sessionPath, {
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' },
            message: { role: 'assistant', content: [{ type: 'text', text: 'Hello ' }] },
          });
          // 非终态 agent_end 不应提前结束等待
          bridge.handleFrame(sessionPath, { type: 'agent_end', isTerminal: false, messages: [] });
          bridge.handleFrame(sessionPath, {
            type: 'agent_end',
            messages: [
              {
                role: 'assistant',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Hello World!' }],
                usage: {
                  input: 10,
                  output: 5,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 15,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
              },
            ],
          });
        });
      }
      return { type: 'response', command: cmd.type, success: true, data: {} };
    }) as typeof fake.pool.send);

    const resp = await requestWithHost(port, '/api/prompt', {
      method: 'POST',
      token,
      body: { message: 'hi', wait: true, timeoutMs: 5000 },
    });
    expect(resp.status).toBe(200);
    expect(resp.json.sessionPath).toBe(fake.fakeRealSession);
    expect(resp.json.text).toBe('Hello World!');
    expect(resp.json.thinkingChars).toBe('step1 '.length);
    // 默认精简模式省略 thinking 原文、全量 messages 与工具 args
    expect(resp.json.thinking).toBeUndefined();
    expect(resp.json.messages).toBeUndefined();
    expect(resp.json.stopReason).toBe('stop');
    expect(resp.json.timedOut).toBe(false);
    expect(resp.json.toolCalls).toEqual([{ toolCallId: 'tc1', toolName: 'read', isError: false }]);

    // 显式开启 verbose（includeThinking/includeMessages/includeToolArgs）时返回完整明细
    const verboseResp = await requestWithHost(port, '/api/prompt', {
      method: 'POST',
      token,
      body: {
        sessionPath: fake.fakeRealSession,
        message: 'hi again',
        wait: true,
        timeoutMs: 5000,
        includeThinking: true,
        includeMessages: true,
        includeToolArgs: true,
      },
    });
    expect(verboseResp.status).toBe(200);
    expect(verboseResp.json.thinking).toBe('step1 ');
    expect(Array.isArray(verboseResp.json.messages)).toBe(true);
    expect(verboseResp.json.toolCalls).toEqual([
      { toolCallId: 'tc1', toolName: 'read', args: { path: 'a.ts' }, isError: false },
    ]);
  });

  it('onActivity 正确广播 session_opened 与 prompt_sent（含 focus 透传）', async () => {
    await requestWithHost(port, '/api/sessions', {
      method: 'POST',
      token,
      body: { cwd: 'D:\\repo', focus: false },
    });
    await requestWithHost(port, '/api/prompt', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, message: 'hello world' },
    });
    await requestWithHost(port, '/api/steer', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, message: 'turn left', focus: false },
    });
    await requestWithHost(port, '/api/follow-up', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, message: 'afterward' },
    });

    expect(activities).toEqual([
      { kind: 'session_opened', sessionPath: fake.fakeRealSession, cwd: 'D:\\repo', resumed: false, focus: false },
      { kind: 'prompt_sent', sessionPath: fake.fakeRealSession, cwd: 'D:\\repo', message: 'hello world', mode: 'prompt', focus: true },
      { kind: 'prompt_sent', sessionPath: fake.fakeRealSession, cwd: 'D:\\repo', message: 'turn left', mode: 'steer', focus: false },
      { kind: 'prompt_sent', sessionPath: fake.fakeRealSession, cwd: 'D:\\repo', message: 'afterward', mode: 'follow_up', focus: true },
    ]);
  });

  it('steer / follow-up / abort / rpc 与 allowRawRpc 控制', async () => {
    await requestWithHost(port, '/api/sessions', { method: 'POST', token, body: {} });
    const steer = await requestWithHost(port, '/api/steer', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, message: 'change direction' },
    });
    expect(steer.status).toBe(200);

    const followup = await requestWithHost(port, '/api/follow-up', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, message: 'next step' },
    });
    expect(followup.status).toBe(200);

    const abort = await requestWithHost(port, '/api/abort', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession },
    });
    expect(abort.status).toBe(200);

    const badRpc = await requestWithHost(port, '/api/rpc', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, command: { type: 'extension_ui_response', id: 'x' } },
    });
    expect(badRpc.status).toBe(400);

    const okRpc = await requestWithHost(port, '/api/rpc', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, command: { type: 'get_state' } },
    });
    expect(okRpc.status).toBe(200);

    await bridge.saveConfig({
      enabled: true,
      port,
      token,
      cwd: 'D:\\repo',
      approvalMode: 'write',
      allowRawRpc: false,
    });
    const blockedRpc = await requestWithHost(port, '/api/rpc', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, command: { type: 'get_state' } },
    });
    expect(blockedRpc.status).toBe(403);
  });

  it('待应答 extension_ui_request 追踪、/api/respond 应答与 cancel 清理', async () => {
    bridge.handleFrame(fake.fakeRealSession, {
      type: 'extension_ui_request',
      id: 'req-1',
      method: 'confirm',
      title: 'Run bash?',
      message: 'npm test',
    });
    bridge.handleFrame(fake.fakeRealSession, {
      type: 'extension_ui_request',
      id: 'req-2',
      method: 'select',
      title: 'Pick one',
      options: ['a', 'b'],
    });

    const p1 = await requestWithHost(port, '/api/pending-requests', { token });
    expect(p1.status).toBe(200);
    expect((p1.json.requests as unknown[]).length).toBe(2);

    const respond = await requestWithHost(port, '/api/respond', {
      method: 'POST',
      token,
      body: { sessionPath: fake.fakeRealSession, id: 'req-1', confirmed: true },
    });
    expect(respond.status).toBe(200);
    expect(fake.pool.write).toHaveBeenCalledWith(fake.fakeRealSession, {
      type: 'extension_ui_response',
      id: 'req-1',
      confirmed: true,
    });
    expect(fake.pool.unpin).toHaveBeenCalledWith(fake.fakeRealSession, 'req-1');

    bridge.handleFrame(fake.fakeRealSession, {
      type: 'extension_ui_request',
      id: 'c1',
      method: 'cancel',
      targetId: 'req-2',
    });
    const p2 = await requestWithHost(port, '/api/pending-requests', { token });
    expect((p2.json.requests as unknown[]).length).toBe(0);
  });

  it('GET /api/events SSE 无损推送帧流并按 sessionPath 过滤', async () => {
    const received: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `/api/events?sessionPath=${encodeURIComponent('S1')}`,
          method: 'GET',
          headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            received.push(chunk);
            const joined = received.join('');
            if (joined.includes('keep-me')) {
              req.destroy();
              resolve();
            }
          });
          // 等 connected 握手后再推两帧，测试过滤与无损长文本
          setTimeout(() => {
            bridge.handleFrame('S2', { type: 'notice', message: 'ignore-me' });
            bridge.handleFrame('S1', { type: 'notice', message: 'keep-me-' + 'x'.repeat(5000) });
          }, 20);
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
      req.end();
    });

    const full = received.join('');
    expect(full).not.toContain('ignore-me');
    expect(full).toContain('keep-me-' + 'x'.repeat(5000));
  });

  it('GET /api/sessions/messages 拒绝越权路径', async () => {
    const outside = path.join(tmpDir, 'secret.jsonl');
    const resp = await requestWithHost(
      port,
      `/api/sessions/messages?sessionPath=${encodeURIComponent(outside)}`,
      { token },
    );
    expect(resp.status).toBe(403);
  });
});
