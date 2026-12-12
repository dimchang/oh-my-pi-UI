import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { WebSocket } from 'ws';
import { RemoteAuthManager } from '../../electron/remote-auth';
import { OmpBackendService, type PoolLike } from '../../electron/backend-service';
import { RemoteServer, isAllowedIpv4Source } from '../../electron/remote-server';
import { IPC } from '../shared/ipc-channels';

function httpsRequest(
  urlStr: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
    ca?: string;
  } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: opts.method ?? 'GET',
        headers: opts.headers,
        ca: opts.ca,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('RemoteServer (HTTPS + WSS integration)', () => {
  let tmpDir: string;
  let staticDir: string;
  let auth: RemoteAuthManager;
  let backend: OmpBackendService;
  let server: RemoteServer;
  let baseUrl: string;
  let wsUrl: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omp-remote-srv-'));
    staticDir = path.join(tmpDir, 'static');
    await fs.promises.mkdir(staticDir, { recursive: true });
    await fs.promises.writeFile(path.join(staticDir, 'index.html'), '<html><body>OMP-RENDERER-OK</body></html>', 'utf8');

    auth = new RemoteAuthManager(tmpDir);
    await auth.init();

    const pool: PoolLike = {
      get: () => ({}),
      onlinePaths: () => ['/ws/test'],
      pin: () => undefined,
      unpin: () => undefined,
      send: async () => ({ type: 'response', command: 'get_state', success: true } as any),
      write: () => undefined,
      acquire: async () => undefined,
      acquireNew: async () => undefined,
      evict: () => undefined,
      renameKey: () => undefined,
    };

    backend = new OmpBackendService({
      userDataDir: tmpDir,
      getPool: () => pool,
      getAgentDir: () => path.join(tmpDir, 'agent'),
      getOmpInfo: () => ({ path: 'omp', version: '19.0.0', agentDir: path.join(tmpDir, 'agent') }),
      broadcast: (_ch, _p, target, env) => {
        if (target === 'all' && env) server?.broadcastEnvelope(env);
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
        readModelsConfig: async () => ({ providers: { p1: { baseUrl: 'https://x.ai', apiKey: 'sk-secret' } } }),
        writeProvider: async () => undefined,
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

    server = new RemoteServer({
      auth,
      backend,
      uiVersion: '0.6.2',
      staticDir,
      testBindHosts: ['127.0.0.1'],
      testPort: 0,
    });
    await auth.updateConfig({ enabled: true });
    await server.start();
    const port = server.getBoundPorts()[0]!.port;
    baseUrl = `https://127.0.0.1:${port}`;
    wsUrl = `wss://127.0.0.1:${port}/api/ws`;
  });

  afterEach(async () => {
    await server.stopInternal();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('validates IPv4-only source guard rules', () => {
    expect(isAllowedIpv4Source('127.0.0.1')).toBe(true);
    expect(isAllowedIpv4Source('::ffff:192.168.1.25')).toBe(true);
    expect(isAllowedIpv4Source('100.88.12.3')).toBe(true);
    expect(isAllowedIpv4Source('8.8.8.8')).toBe(false);
    expect(isAllowedIpv4Source('fd7a:115c:a1e0::1')).toBe(false);
    expect(isAllowedIpv4Source('::1')).toBe(false);
  });

  it('serves minimal /api/ping, returns 401 on unauthenticated GET /, and supports /pair browser cookie flow', async () => {
    const ping = await httpsRequest(`${baseUrl}/api/ping`);
    expect(ping.status).toBe(200);
    const pingJson = JSON.parse(ping.body.toString('utf8'));
    expect(pingJson).toEqual({ ok: true, serverId: auth.getConfigSync().serverId, protocolVersion: 1 });
    expect(pingJson.serverName).toBeUndefined();

    // 未鉴权访问 GET / 必须返回 401 + X-Omp-Auth-Error，绝不返回 200
    const unauthHome = await httpsRequest(`${baseUrl}/`);
    expect(unauthHome.status).toBe(401);
    expect(unauthHome.headers['x-omp-auth-error']).toBe('SESSION_EXPIRED');
    expect(unauthHome.body.toString('utf8')).not.toContain('OMP-RENDERER-OK');

    // GET /pair 免 Cookie 可打开
    const pairPage = await httpsRequest(`${baseUrl}/pair`);
    expect(pairPage.status).toBe(200);

    // 浏览器配对签发 HttpOnly; Secure; SameSite=Strict Cookie
    const pairing = await server.createPairingInfo();
    const pairResp = await httpsRequest(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairToken: pairing.pairCode, deviceName: 'Safari', platform: 'web' }),
    });
    expect(pairResp.status).toBe(200);
    const setCookie = String(pairResp.headers['set-cookie']?.[0] ?? '');
    expect(setCookie).toContain('omp_sid=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Strict');
    const cookiePair = setCookie.split(';')[0]!;

    // 携带 Cookie 访问 GET / 成功拿到业务 HTML
    const homeOk = await httpsRequest(`${baseUrl}/`, { headers: { Cookie: cookiePair } });
    expect(homeOk.status).toBe(200);
    expect(homeOk.body.toString('utf8')).toContain('OMP-RENDERER-OK');

    // Cookie 鉴权写接口跨 Origin 必须被 403 拦截，同 Origin 放行
    const csrfBlocked = await httpsRequest(`${baseUrl}/api/invoke/${IPC.OmpModelsRead}`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: [] }),
    });
    expect(csrfBlocked.status).toBe(403);

    const sameOriginOk = await httpsRequest(`${baseUrl}/api/invoke/${IPC.OmpModelsRead}`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: [] }),
    });
    expect(sameOriginOk.status).toBe(200);
    const modelsJson = JSON.parse(sameOriginOk.body.toString('utf8'));
    expect(modelsJson.data.providers.p1.apiKey).toBeUndefined();
    expect(modelsJson.data.providers.p1.apiKeyConfigured).toBe(true);
  });

  it('supports Bearer auth, multipart upload, POST /api/image, WSS 4401/4403 & Kill Switch', async () => {
    const pairing = await server.createPairingInfo();
    const pairResp = await httpsRequest(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairToken: pairing.pairCode, deviceName: 'Pixel9', platform: 'android' }),
    });
    const { deviceToken } = JSON.parse(pairResp.body.toString('utf8')) as { deviceToken: string };

    // 1) Multipart upload + POST /api/image 读取
    const boundary = '----ompTestBoundary123';
    const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const mpBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nimage\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="shot.png"\r\nContent-Type: image/png\r\n\r\n`),
      fakePng,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await httpsRequest(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body: mpBody,
    });
    expect(up.status).toBe(200);
    const upJson = JSON.parse(up.body.toString('utf8')) as { ok: boolean; path: string };
    expect(upJson.ok).toBe(true);

    const imgResp = await httpsRequest(`${baseUrl}/api/image`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: upJson.path }),
    });
    expect(imgResp.status).toBe(200);
    expect(imgResp.headers['content-type']).toBe('image/png');
    expect(imgResp.body.equals(fakePng)).toBe(true);

    // 2) WS 失效 Cookie 必须返回 4403（而非 4401）
    const badCookieCode = await new Promise<number>((resolve) => {
      const w = new WebSocket(wsUrl, {
        rejectUnauthorized: false,
        headers: { Cookie: 'omp_sid=expired-sid', Origin: baseUrl },
      });
      w.on('close', (code) => resolve(code));
    });
    expect(badCookieCode).toBe(4403);

    // 3) WS 无效 Bearer 返回 4401
    const badTokenCode = await new Promise<number>((resolve) => {
      const w = new WebSocket(wsUrl, {
        rejectUnauthorized: false,
        headers: { Authorization: 'Bearer invalid-token' },
      });
      w.on('close', (code) => resolve(code));
    });
    expect(badTokenCode).toBe(4401);

    // 4) 合法 Bearer WS：auth_ok + ping/pong + eventSeq 广播 + Kill Switch 强断 4401
    const ws = new WebSocket(wsUrl, {
      rejectUnauthorized: false,
      headers: { Authorization: `Bearer ${deviceToken}` },
    });
    const received: unknown[] = [];
    const closePromise = new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
    });

    await new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        received.push(msg);
        if (msg.type === 'auth_ok') {
          ws.send(JSON.stringify({ type: 'ping' }));
        } else if (msg.type === 'pong') {
          backend.emitEvent(IPC.RpcEvent, { type: 'agent_start', __sessionPath: '/ws/test' }, 'all');
        } else if (msg.type === 'event') {
          resolve();
        }
      });
    });

    expect(received.some((m: any) => m.type === 'pong')).toBe(true);
    expect(received.some((m: any) => m.type === 'event' && m.seq === 1)).toBe(true);

    // 5) Kill Switch 停服：WS 收到 4401 关闭、设备表清空、enabled=false
    await server.killSwitch();
    expect(await closePromise).toBe(4401);
    expect(server.isRunning()).toBe(false);
    expect(auth.getConfigSync().enabled).toBe(false);
    expect(auth.listDevices()).toHaveLength(0);
    expect(await auth.verifyBearerToken(deviceToken)).toEqual({ ok: false, code: 'DEVICE_REVOKED' });
  });

  it('prefers staticDir over devRendererUrl when built index.html exists', async () => {
    const devPriorityServer = new RemoteServer({
      auth,
      backend,
      uiVersion: '0.6.4',
      staticDir,
      devRendererUrl: 'http://127.0.0.1:1',
      testBindHosts: ['127.0.0.1'],
      testPort: 0,
    });
    await auth.updateConfig({ enabled: true });
    await devPriorityServer.start();
    try {
      const port = devPriorityServer.getBoundPorts()[0]!.port;
      const srvUrl = `https://127.0.0.1:${port}`;
      const pairing = await devPriorityServer.createPairingInfo();
      const pairResp = await httpsRequest(`${srvUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: pairing.pairCode, deviceName: 'Android', platform: 'android' }),
      });
      const { deviceToken } = JSON.parse(pairResp.body.toString('utf8')) as { deviceToken: string };
      const homeResp = await httpsRequest(`${srvUrl}/`, {
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
      expect(homeResp.status).toBe(200);
      expect(homeResp.body.toString('utf8')).toContain('OMP-RENDERER-OK');
    } finally {
      await devPriorityServer.stopInternal();
    }
  });

  it('supports localhost-only bindMode and plugin platform pairing without LAN/Tailscale', async () => {
    const localServer = new RemoteServer({
      auth,
      backend,
      uiVersion: '0.6.11',
      staticDir,
      testPort: 0,
    });
    await auth.updateConfig({ enabled: true, bindMode: 'localhost-only' });
    await localServer.start();
    try {
      const bound = localServer.getBoundPorts();
      expect(bound).toHaveLength(1);
      expect(bound[0]?.host).toBe('127.0.0.1');

      const snap = localServer.getStatusSnapshot();
      expect(snap.endpoints[0]?.kind).toBe('localhost');
      expect(snap.endpoints[0]?.origin).toBe(`https://127.0.0.1:${bound[0]!.port}`);

      const pairing = await localServer.createPairingInfo();
      expect(pairing.payload.endpoints).toHaveLength(1);
      expect(pairing.payload.endpoints[0]?.kind).toBe('localhost');

      const pairResp = await httpsRequest(`${snap.endpoints[0]!.origin}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: pairing.pairCode, deviceName: 'Antigravity', platform: 'plugin' }),
      });
      expect(pairResp.status).toBe(200);
      expect(pairResp.headers['set-cookie']).toBeUndefined();
      const parsed = JSON.parse(pairResp.body.toString('utf8')) as { ok: boolean; deviceToken: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.deviceToken.length).toBeGreaterThan(20);
      expect(auth.listDevices().some((d) => d.platform === 'plugin' && d.name === 'Antigravity')).toBe(true);
    } finally {
      await localServer.stopInternal();
    }
  });

  it('always keeps 127.0.0.1 listening alongside tailscale-only and falls back cleanly when Tailscale is absent', async () => {
    const fallbackServer = new RemoteServer({
      auth,
      backend,
      uiVersion: '0.6.11',
      staticDir,
      testPort: 0,
    });
    // 模拟当前无 Tailscale 网卡：仍保底监听 127.0.0.1 并给出温和警告，不拖垮本机插件
    vi.spyOn(fallbackServer, 'detectNetworkCandidates').mockResolvedValueOnce([]);
    await auth.updateConfig({ enabled: true, bindMode: 'tailscale-only' });
    const snap = await fallbackServer.start();
    try {
      expect(snap.running).toBe(true);
      expect(fallbackServer.getBoundPorts().map((b) => b.host)).toEqual(['127.0.0.1']);
      expect(snap.lastWarning).toMatch(/127\.0\.0\.1/);
      expect(snap.lastError).toBeUndefined();
    } finally {
      await fallbackServer.stopInternal();
    }
  });

  it('omits localhost from QR PairingPayload when a remote endpoint is also present', async () => {
    const dualServer = new RemoteServer({
      auth,
      backend,
      uiVersion: '0.6.11',
      staticDir,
      testBindHosts: ['127.0.0.1'],
      testPort: 0,
    });
    await auth.updateConfig({
      enabled: true,
      bindMode: 'tailscale-only',
      customCert: undefined,
    });
    await dualServer.start();
    try {
      // 若配置了远程自定义域名（相当于存在远程端点），二维码应过滤掉 localhost
      await auth.updateConfig({
        customCert: { certPath: 'dummy', keyPath: 'dummy', domain: 'my-pc.tailnet.ts.net' },
      });
      const snap = dualServer.getStatusSnapshot();
      expect(snap.endpoints.some((e) => e.kind === 'tailscale')).toBe(true);
      expect(snap.endpoints.some((e) => e.kind === 'localhost')).toBe(true);
      // 远程端点排在前面
      expect(snap.endpoints[0]?.kind).toBe('tailscale');

      const pairing = await dualServer.createPairingInfo();
      expect(pairing.payload.endpoints.every((e) => e.kind !== 'localhost')).toBe(true);
    } finally {
      await dualServer.stopInternal();
    }
  });
});
