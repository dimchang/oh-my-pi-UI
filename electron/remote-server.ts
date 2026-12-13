/**
 * remote-server.ts — HTTPS + WSS 远程服务（显式 IPv4 网卡绑定、Cookie+Origin/Bearer 双鉴权、Kill Switch）。
 *
 * 设计要点（solution-omp-ui-remote.md §4, §5.3–5.4）：
 * - 纯 Node 实现（不 import 'electron'），支持真实 127.0.0.1 ephemeral port 集成测试；
 * - 彻底禁止 0.0.0.0 泛监听：仅绑定核实后的具体 Tailscale IPv4 与/或选定 LAN IPv4；
 * - Fail-Closed IPv4 守卫：拒绝全部原生 IPv6 与公网 IPv4；
 * - GET / 未鉴权必返 HTTP 401（X-Omp-Auth-Error: SESSION_EXPIRED），绝不下发业务 JS；
 * - GET /pair 独立同源轻量配对页，供手机浏览器直接签发 omp_sid Cookie；
 * - Cookie 鉴权写接口与 WS Upgrade 强制校验同源 Origin。
 */

import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Duplex } from 'stream';
import * as QRCode from 'qrcode';
import { WebSocketServer, WebSocket } from 'ws';
import { parseMultipartFormData } from '../src/main/remote-multipart';
import type {
  EndpointKind,
  EndpointSpec,
  PairingPayload,
  RemoteClientPlatform,
  RemoteEventEnvelope,
  RemoteInterfaceCandidate,
  RemotePairingInfo,
  RemoteStatusSnapshot,
} from '../src/shared/remote-types';
import { RemoteAuthManager, type ActiveTlsContext, type StoredDeviceRecord } from './remote-auth';
import { OmpBackendService, WorkspacesConflictError } from './backend-service';

const execFileAsync = promisify(execFile);

const VIRTUAL_NIC_RE = /(vethernet|wsl|docker|vmware|virtualbox|hyper-v|loopback|isatap|teredo|utun|tun\d)/i;
const TAILSCALE_NIC_RE = /tailscale/i;
const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export interface RemoteServerOptions {
  auth: RemoteAuthManager;
  backend: OmpBackendService;
  uiVersion: string;
  /** 打包态静态目录（out/renderer） */
  staticDir: string;
  /** dev 态 Vite 地址（ELECTRON_RENDERER_URL） */
  devRendererUrl?: string;
  /** 测试注入：覆盖实际绑定 host（例如 ['127.0.0.1']）与端口（0 = 随机端口） */
  testBindHosts?: string[];
  testPort?: number;
  /** 状态变化回调（推送给桌面端） */
  onStatusChange?: (status: RemoteStatusSnapshot) => void;
  log?: (line: string) => void;
}

interface WsClient {
  ws: WebSocket;
  deviceId: string;
  isAlive: boolean;
  authenticated: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
  remoteIp: string;
}

interface BoundServer {
  host: string;
  port: number;
  server: https.Server;
  wss: WebSocketServer;
}

/** 将 socket.remoteAddress 归一化（剥离 ::ffff: 前缀）。 */
export function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  return raw;
}

/** 判断 IPv4 是否落入 Tailscale CGNAT 100.64.0.0/10 */
export function isTailscaleCgnatIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

/** Fail-Closed 来源 IP 守卫：仅允许 IPv4 环回、RFC1918 私网、CGNAT 100.64/10。 */
export function isAllowedIpv4Source(rawIp: string | undefined): boolean {
  const ip = normalizeRemoteIp(rawIp);
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  return false;
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const seg of header.split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isSameHttpsOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader || !hostHeader) return false;
  try {
    const u = new URL(originHeader);
    return u.protocol === 'https:' && u.host.toLowerCase() === hostHeader.toLowerCase();
  } catch {
    return false;
  }
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const buf = await readRawBody(req, maxBytes);
  if (buf.byteLength === 0) return {} as T;
  return JSON.parse(buf.toString('utf8')) as T;
}

function readRawBody(req: http.IncomingMessage, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function renderUnauthorizedHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OMP-UI 未认证</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif}
.card{max-width:380px;padding:24px;border:1px solid #30363d;border-radius:12px;background:#161b22;text-align:center}
a{display:inline-block;margin-top:16px;padding:10px 18px;border-radius:8px;background:#2f81f7;color:#fff;text-decoration:none;font-weight:600}</style></head>
<body><div class="card"><h2>设备未认证或会话已过期</h2><p>请前往配对页面输入桌面端展示的 60 秒一次性配对码，或在 OMP-Android 中连接。</p><a href="/pair">前往配对页</a></div></body>
</html>`;
}

function renderPairingHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OMP-UI 设备配对</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif;padding:16px}
.card{width:100%;max-width:400px;padding:24px;border:1px solid #30363d;border-radius:12px;background:#161b22;box-sizing:border-box}
h2{margin:0 0 8px;font-size:18px}p{margin:0 0 16px;color:#8b949e;font-size:13px;line-height:1.5}
label{display:block;font-size:13px;margin-bottom:6px;color:#c9d1d9}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;font-size:14px;margin-bottom:14px}
button{width:100%;padding:11px;border:none;border-radius:8px;background:#2f81f7;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
button:disabled{opacity:.6}.err{margin-top:12px;color:#f85149;font-size:13px;min-height:18px}</style></head>
<body><div class="card"><h2>连接本机 OMP-UI</h2><p>在 PC 端「设置 → 远程访问」点击生成配对码，输入文本配对码即可完成浏览器认证。</p>
<form id="f"><label for="n">设备名称</label><input id="n" placeholder="例如：我的手机浏览器" maxlength="48">
<label for="t">一次性配对码（60 秒有效）</label><input id="t" required autocomplete="off" placeholder="粘贴 64 位配对码">
<button type="submit" id="b">配对并进入</button><div class="err" id="e"></div></form>
<script>
const f=document.getElementById('f'),e=document.getElementById('e'),b=document.getElementById('b');
f.addEventListener('submit',async(ev)=>{ev.preventDefault();e.textContent='';b.disabled=true;
try{const r=await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pairToken:document.getElementById('t').value.trim(),deviceName:document.getElementById('n').value.trim()||'手机浏览器',platform:'web'})});
const j=await r.json();if(!r.ok||!j.ok){throw new Error(j.error||'配对失败');}location.replace('/');}
catch(err){e.textContent=err.message||'配对失败';b.disabled=false;}});
</script></div></body></html>`;
}

export class RemoteServer {
  private bound: BoundServer[] = [];
  private wsClients = new Set<WsClient>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private activeTls: ActiveTlsContext | null = null;
  private candidates: RemoteInterfaceCandidate[] = [];
  private stopping = false;
  private lastWarning: string | undefined;
  private lastError: string | undefined;

  constructor(private readonly opts: RemoteServerOptions) {}

  /**
   * 远程端始终优先托管打包好的静态资源（out/renderer）：
   * dev 态的 Vite 服务包含内联 `@react-refresh`、HMR WebSocket 与 `/@fs/...` 路径，
   * 会触发远程端 CSP 拦截或 Android WebView `shouldInterceptRequest` 异常从而白屏。
   * 仅当静态产物不存在（或显式设置 OMP_REMOTE_USE_DEV_PROXY=1）时才回退到 devRendererUrl。
   */
  private shouldUseDevProxy(): boolean {
    if (!this.opts.devRendererUrl) return false;
    if (process.env.OMP_REMOTE_USE_DEV_PROXY === '1') return true;
    try {
      return !fs.existsSync(path.join(path.resolve(this.opts.staticDir), 'index.html'));
    } catch {
      return true;
    }
  }

  isRunning(): boolean {
    return this.bound.length > 0 && !this.stopping;
  }

  getBoundPorts(): Array<{ host: string; port: number }> {
    return this.bound.map((b) => ({ host: b.host, port: b.port }));
  }

  /** 探测可用 LAN 与 Tailscale 接口，优先调用 tailscale ip -4 核实 Tailscale 接口身份。 */
  async detectNetworkCandidates(): Promise<RemoteInterfaceCandidate[]> {
    let verifiedTsIp: string | null = null;
    try {
      const { stdout } = await execFileAsync('tailscale', ['ip', '-4'], { timeout: 1500 });
      const first = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => isTailscaleCgnatIpv4(s));
      if (first) verifiedTsIp = first;
    } catch {
      /* tailscale CLI 不存在或未连接，回退网卡名+网段识别 */
    }

    const ifaces = os.networkInterfaces();
    const out: RemoteInterfaceCandidate[] = [];
    const seen = new Set<string>();

    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!addrs) continue;
      for (const a of addrs) {
        if (a.family !== 'IPv4' || a.internal) continue;
        if (seen.has(a.address)) continue;

        if (verifiedTsIp && a.address === verifiedTsIp) {
          seen.add(a.address);
          out.push({ name, ip: a.address, kind: 'tailscale', verified: true });
          continue;
        }
        if (TAILSCALE_NIC_RE.test(name) && isTailscaleCgnatIpv4(a.address)) {
          seen.add(a.address);
          out.push({ name, ip: a.address, kind: 'tailscale', verified: true });
          continue;
        }
        if (!VIRTUAL_NIC_RE.test(name) && isPrivateLanIpv4(a.address)) {
          seen.add(a.address);
          out.push({ name, ip: a.address, kind: 'lan', verified: false });
        }
      }
    }

    // 若 tailscale CLI 查到了 IP 但未在常规枚举里命中（罕见别名），补入
    if (verifiedTsIp && !seen.has(verifiedTsIp)) {
      out.unshift({ name: 'Tailscale', ip: verifiedTsIp, kind: 'tailscale', verified: true });
    }

    out.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'tailscale' ? -1 : 1;
      return a.ip.localeCompare(b.ip);
    });
    this.candidates = out;
    return out;
  }

  private resolveBindHosts(candidates: RemoteInterfaceCandidate[]): { hosts: string[]; warning?: string } {
    if (this.opts.testBindHosts && this.opts.testBindHosts.length > 0) {
      return { hosts: [...new Set(this.opts.testBindHosts)] };
    }
    const cfg = this.opts.auth.getConfigSync();
    const tsCandidates = candidates.filter((c) => c.kind === 'tailscale');
    const lanCandidates = candidates.filter((c) => c.kind === 'lan');

    const pickedTs =
      (cfg.selectedTailscaleIp && tsCandidates.some((c) => c.ip === cfg.selectedTailscaleIp)
        ? cfg.selectedTailscaleIp
        : tsCandidates[0]?.ip) ?? undefined;

    if (cfg.bindMode === 'tailscale-only') {
      if (!pickedTs) {
        throw new Error('未检测到已连接的 Tailscale IPv4 接口，无法开启远程访问（严禁降级监听 0.0.0.0）');
      }
      return { hosts: [pickedTs] };
    }

    const pickedLan =
      (cfg.selectedLanIp && lanCandidates.some((c) => c.ip === cfg.selectedLanIp)
        ? cfg.selectedLanIp
        : lanCandidates[0]?.ip) ?? undefined;

    const remoteHosts = [pickedLan, pickedTs].filter((x): x is string => Boolean(x));
    if (remoteHosts.length === 0) {
      throw new Error('未检测到可用的局域网或 Tailscale IPv4 接口，无法开启远程访问（严禁降级监听 0.0.0.0）');
    }
    return { hosts: [...new Set(remoteHosts)] };
  }

  async start(): Promise<RemoteStatusSnapshot> {
    if (this.bound.length > 0) {
      await this.stopInternal();
    }
    this.stopping = false;
    this.lastWarning = undefined;
    this.lastError = undefined;

    await this.opts.auth.init();
    const cfg = await this.opts.auth.loadConfig();
    const candidates = await this.detectNetworkCandidates();

    let hosts: string[];
    let warning: string | undefined;
    try {
      const resolved = this.resolveBindHosts(candidates);
      hosts = resolved.hosts;
      warning = resolved.warning;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.emitStatus();
      throw e;
    }

    const tlsCtx = await this.opts.auth.loadActiveTlsContext(hosts);
    this.activeTls = tlsCtx;
    const listenPort = this.opts.testPort !== undefined ? this.opts.testPort : cfg.port;

    const created: BoundServer[] = [];
    try {
      for (const host of hosts) {
        const targetPort = listenPort !== 0 ? listenPort : (created[0]?.port ?? 0);
        const b = await this.listenOnHost(host, targetPort, tlsCtx);
        created.push(b);
      }
    } catch (e) {
      for (const b of created) {
        try {
          b.server.closeAllConnections();
          b.server.close();
        } catch {
          /* noop */
        }
      }
      this.lastError = e instanceof Error ? e.message : String(e);
      this.emitStatus();
      throw e;
    }

    this.bound = created;
    this.lastWarning = warning;
    this.pingTimer = setInterval(() => this.heartbeatWsClients(), 25_000);
    this.opts.log?.(
      `[remote] listening on ${this.bound.map((b) => `${b.host}:${b.port}`).join(', ')} (renderer=${this.shouldUseDevProxy() ? 'dev-proxy' : 'static'})`,
    );
    this.emitStatus();
    return this.getStatusSnapshot();
  }

  private listenOnHost(host: string, port: number, tlsCtx: ActiveTlsContext): Promise<BoundServer> {
    return new Promise((resolve, reject) => {
      const server = https.createServer({ key: tlsCtx.key, cert: tlsCtx.cert }, (req, res) => {
        void this.handleHttp(req, res);
      });
      const wss = new WebSocketServer({ noServer: true });

      server.on('upgrade', (req, socket, head) => {
        void this.handleWsUpgrade(req, socket, head, wss);
      });

      const onErr = (err: Error) => {
        server.removeListener('error', onErr);
        reject(err);
      };
      server.once('error', onErr);
      server.listen(port, host, () => {
        server.removeListener('error', onErr);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({ host, port: actualPort, server, wss });
      });
    });
  }

  async stopInternal(): Promise<void> {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const c of [...this.wsClients]) {
      if (c.authTimer) clearTimeout(c.authTimer);
      try {
        c.ws.close(1001, 'SERVER_STOPPED');
      } catch {
        /* noop */
      }
      try {
        c.ws.terminate();
      } catch {
        /* noop */
      }
    }
    this.wsClients.clear();

    await Promise.all(
      this.bound.map(
        (b) =>
          new Promise<void>((resolve) => {
            try {
              b.wss.close();
            } catch {
              /* noop */
            }
            try {
              b.server.closeAllConnections();
            } catch {
              /* noop */
            }
            b.server.close(() => resolve());
          }),
      ),
    );
    this.bound = [];
    this.emitStatus();
  }

  /**
   * Kill Switch 5 步原子停服（solution-omp-ui-remote.md §5.3(3)）：
   * 1. stopping = true 拒新请求；2. 落盘 enabled=false + revokeAllDevices；
   * 3. 清空内存配对与 Cookie；4. 踢 WS(4401)+terminate 并 closeAllConnections；
   * 5. 不触碰桌面端正在运行的 omp 会话进程。
   */
  async killSwitch(): Promise<RemoteStatusSnapshot> {
    this.stopping = true;
    await this.opts.auth.updateConfig({ enabled: false });
    await this.opts.auth.revokeAllDevices();

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const c of [...this.wsClients]) {
      if (c.authTimer) clearTimeout(c.authTimer);
      try {
        c.ws.close(4401, 'DEVICE_REVOKED');
      } catch {
        /* noop */
      }
      try {
        c.ws.terminate();
      } catch {
        /* noop */
      }
    }
    this.wsClients.clear();

    await Promise.all(
      this.bound.map(
        (b) =>
          new Promise<void>((resolve) => {
            try {
              b.wss.close();
            } catch {
              /* noop */
            }
            try {
              b.server.closeAllConnections();
            } catch {
              /* noop */
            }
            b.server.close(() => resolve());
          }),
      ),
    );
    this.bound = [];
    this.stopping = false;
    this.emitStatus();
    return this.getStatusSnapshot();
  }

  async revokeDeviceAndKick(deviceId: string): Promise<RemoteStatusSnapshot> {
    await this.opts.auth.revokeDevice(deviceId);
    for (const c of [...this.wsClients]) {
      if (c.deviceId === deviceId) {
        if (c.authTimer) clearTimeout(c.authTimer);
        try {
          c.ws.close(4401, 'DEVICE_REVOKED');
        } catch {
          /* noop */
        }
        try {
          c.ws.terminate();
        } catch {
          /* noop */
        }
        this.wsClients.delete(c);
      }
    }
    this.emitStatus();
    return this.getStatusSnapshot();
  }

  async kickDeviceGracefullyForRotate(deviceId: string): Promise<void> {
    for (const c of [...this.wsClients]) {
      if (c.deviceId === deviceId) {
        if (c.authTimer) clearTimeout(c.authTimer);
        try {
          c.ws.close(4403, 'TOKEN_ROTATED');
        } catch {
          /* noop */
        }
        this.wsClients.delete(c);
      }
    }
    this.emitStatus();
  }

  async reloadTlsContext(): Promise<RemoteStatusSnapshot> {
    const hosts = this.bound.map((b) => b.host);
    const tlsCtx = await this.opts.auth.loadActiveTlsContext(hosts.length ? hosts : ['127.0.0.1']);
    this.activeTls = tlsCtx;
    for (const b of this.bound) {
      b.server.setSecureContext({ key: tlsCtx.key, cert: tlsCtx.cert });
    }
    this.emitStatus();
    return this.getStatusSnapshot();
  }

  async regenerateCertAndKickAll(): Promise<RemoteStatusSnapshot> {
    const hosts = this.bound.map((b) => b.host);
    const tlsCtx = await this.opts.auth.regenerateCertAndKey(hosts.length ? hosts : ['127.0.0.1']);
    this.activeTls = tlsCtx;
    for (const c of [...this.wsClients]) {
      try {
        c.ws.close(4401, 'CERT_REGENERATED');
      } catch {
        /* noop */
      }
      try {
        c.ws.terminate();
      } catch {
        /* noop */
      }
    }
    this.wsClients.clear();
    for (const b of this.bound) {
      b.server.setSecureContext({ key: tlsCtx.key, cert: tlsCtx.cert });
    }
    this.emitStatus();
    return this.getStatusSnapshot();
  }

  async createPairingInfo(): Promise<RemotePairingInfo> {
    const cfg = await this.opts.auth.loadConfig();
    if (!this.isRunning() || !this.activeTls) {
      throw new Error('请先开启远程服务再生成配对二维码');
    }
    const sess = this.opts.auth.createPairingSession();
    const allEndpoints = this.buildEndpoints();
    // 同时监听远程网卡与本机 127.0.0.1 时，二维码中仅放远程可达端点（避免手机端探活 127.0.0.1）；
    // 仅本机监听时保留 127.0.0.1 供本机插件/MCP 配对。
    const remoteEndpoints = allEndpoints.filter((e) => e.kind !== 'localhost');
    const endpoints = remoteEndpoints.length > 0 ? remoteEndpoints : allEndpoints;
    const payload: PairingPayload = {
      v: 1,
      serverId: cfg.serverId,
      name: os.hostname(),
      endpoints,
      pairToken: sess.pairToken,
      expiresAt: sess.expiresAt,
    };
    const qrDataUrl = await QRCode.toDataURL(JSON.stringify(payload), {
      margin: 1,
      width: 240,
      errorCorrectionLevel: 'M',
    });
    return {
      payload,
      qrDataUrl,
      pairCode: sess.pairToken,
      expiresAt: sess.expiresAt,
    };
  }

  buildEndpoints(): EndpointSpec[] {
    const cfg = this.opts.auth.getConfigSync();
    const certPin = this.activeTls?.certPin ?? '';
    const list: EndpointSpec[] = [];

    const remoteList: EndpointSpec[] = [];
    const localList: EndpointSpec[] = [];

    for (const b of this.bound) {
      const kind: EndpointKind =
        b.host === '127.0.0.1' ? 'localhost' : isTailscaleCgnatIpv4(b.host) ? 'tailscale' : 'lan';
      const spec: EndpointSpec = {
        origin: `https://${b.host}:${b.port}`,
        kind,
        tlsMode: 'pinned',
        certPin,
      };
      if (kind === 'localhost') localList.push(spec);
      else remoteList.push(spec);
    }
    if (cfg.customCert?.domain) {
      const portPart = this.bound[0]?.port ?? cfg.port;
      remoteList.push({
        origin: `https://${cfg.customCert.domain}:${portPart}`,
        kind: 'tailscale',
        tlsMode: 'system_ca',
        certPin: certPin || undefined,
      });
    }
    return [...remoteList, ...localList];
  }

  getStatusSnapshot(): RemoteStatusSnapshot {
    const cfg = this.opts.auth.getConfigSync();
    const onlineIds = new Set<string>();
    for (const c of this.wsClients) {
      if (c.authenticated && c.deviceId) onlineIds.add(c.deviceId);
    }
    const devices = this.opts.auth.listDevices(onlineIds);
    return {
      enabled: cfg.enabled,
      running: this.isRunning(),
      port: this.bound[0]?.port ?? cfg.port,
      bindMode: cfg.bindMode,
      listeningAddresses: this.bound.map((b) => `${b.host}:${b.port}`),
      endpoints: this.isRunning() ? this.buildEndpoints() : [],
      certPin: this.activeTls?.certPin ?? '',
      certMode: this.activeTls?.mode ?? 'self-signed',
      onlineCount: onlineIds.size,
      devices,
      candidates: this.candidates,
      lastWarning: this.lastWarning,
      lastError: this.lastError,
      config: cfg,
    };
  }

  private emitStatus(): void {
    this.opts.onStatusChange?.(this.getStatusSnapshot());
  }

  broadcastEnvelope(envelope: RemoteEventEnvelope): void {
    const raw = JSON.stringify(envelope);
    for (const c of this.wsClients) {
      if (c.authenticated && c.ws.readyState === WebSocket.OPEN) {
        c.ws.send(raw);
      }
    }
  }

  private heartbeatWsClients(): void {
    for (const c of [...this.wsClients]) {
      if (!c.authenticated) continue;
      if (!c.isAlive) {
        this.wsClients.delete(c);
        try {
          c.ws.terminate();
        } catch {
          /* noop */
        }
        this.emitStatus();
        continue;
      }
      c.isAlive = false;
      try {
        c.ws.ping();
      } catch {
        /* noop */
      }
    }
  }

  // ---- HTTP 请求鉴权与路由 ----

  private async authenticateHttp(
    req: http.IncomingMessage,
    requireOriginOnCookie: boolean,
  ): Promise<
    | { ok: true; device: StoredDeviceRecord; via: 'bearer' | 'cookie' }
    | { ok: false; status: number; code: 'SESSION_EXPIRED' | 'DEVICE_REVOKED' | 'ORIGIN_FORBIDDEN' }
  > {
    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      const res = await this.opts.auth.verifyBearerToken(token, remoteIp);
      if (!res.ok) return { ok: false, status: 401, code: res.code };
      return { ok: true, device: res.device, via: 'bearer' };
    }

    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies['omp_sid'];
    if (!sid) {
      return { ok: false, status: 401, code: 'SESSION_EXPIRED' };
    }
    const res = this.opts.auth.verifySessionCookie(sid, remoteIp);
    if (!res.ok) {
      return { ok: false, status: 401, code: res.code };
    }
    if (requireOriginOnCookie && !isSameHttpsOrigin(req.headers.origin, req.headers.host)) {
      return { ok: false, status: 403, code: 'ORIGIN_FORBIDDEN' };
    }
    return { ok: true, device: res.device, via: 'cookie' };
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isAllowedIpv4Source(req.socket.remoteAddress)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden source IP');
      req.socket.destroy();
      return;
    }
    if (this.stopping) {
      sendJson(res, 503, { ok: false, error: 'Remote service stopped' });
      return;
    }

    const reqUrl = new URL(req.url || '/', `https://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);

    try {
      // 1. 免鉴权探活（精简返回，不泄露 hostname / UI 版本）
      if (method === 'GET' && pathname === '/api/ping') {
        const cfg = this.opts.auth.getConfigSync();
        sendJson(res, 200, { ok: true, serverId: cfg.serverId, protocolVersion: 1 });
        return;
      }

      // 2. 独立同源浏览器配对页（免 Cookie，无业务 JS）
      if (method === 'GET' && pathname === '/pair') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderPairingHtml());
        return;
      }

      // 3. 核销配对码
      if (method === 'POST' && pathname === '/api/pair') {
        const body = await readJsonBody<{ pairToken?: string; deviceName?: string; platform?: string }>(req);
        const rawPlatform = typeof body.platform === 'string' ? body.platform.trim() : '';
        if (rawPlatform === 'plugin') {
          sendJson(res, 400, {
            ok: false,
            error: '远程配对仅支持 Android 与手机浏览器，外部智能体请前往 PC 端「设置 → 本地控制桥」生成令牌',
          });
          return;
        }
        if (rawPlatform && rawPlatform !== 'android' && rawPlatform !== 'web') {
          sendJson(res, 400, { ok: false, error: `不支持的客户端平台：${rawPlatform}` });
          return;
        }
        const platform: RemoteClientPlatform = rawPlatform === 'web' ? 'web' : 'android';
        try {
          const { device, deviceToken } = await this.opts.auth.redeemPairToken(
            String(body.pairToken ?? ''),
            String(body.deviceName ?? ''),
            platform,
            remoteIp,
          );
          const cfg = this.opts.auth.getConfigSync();
          const headers: Record<string, string> = {};
          if (platform === 'web') {
            const { sid, expiresInSec } = this.opts.auth.createSessionCookie(device.id);
            headers['Set-Cookie'] =
              `omp_sid=${encodeURIComponent(sid)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${expiresInSec}`;
          }
          sendJson(
            res,
            200,
            {
              ok: true,
              deviceId: device.id,
              deviceToken,
              serverId: cfg.serverId,
              serverName: os.hostname(),
              uiVersion: this.opts.uiVersion,
              tokenExpiresAt: device.expiresAt,
            },
            headers,
          );
          this.emitStatus();
        } catch (err) {
          sendJson(res, 401, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // 4. Bearer 换 Cookie（浏览器或特殊场景）
      if (method === 'POST' && pathname === '/api/auth/session') {
        const auth = await this.authenticateHttp(req, false);
        if (!auth.ok || auth.via !== 'bearer') {
          sendJson(res, 401, { ok: false, code: auth.ok ? 'DEVICE_REVOKED' : auth.code });
          return;
        }
        const { sid, expiresInSec } = this.opts.auth.createSessionCookie(auth.device.id);
        sendJson(
          res,
          200,
          {
            ok: true,
            expiresIn: expiresInSec,
            serverName: os.hostname(),
            uiVersion: this.opts.uiVersion,
          },
          {
            'Set-Cookie': `omp_sid=${encodeURIComponent(sid)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${expiresInSec}`,
          },
        );
        return;
      }

      // 5. Token 轮换
      if (method === 'POST' && pathname === '/api/auth/rotate') {
        const authHeader = req.headers.authorization;
        const token = typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)
          ? authHeader.replace(/^Bearer\s+/i, '').trim()
          : '';
        if (!token) {
          sendJson(res, 401, { ok: false, code: 'DEVICE_REVOKED' });
          return;
        }
        try {
          const rotated = await this.opts.auth.rotateToken(token, remoteIp);
          await this.kickDeviceGracefullyForRotate(rotated.deviceId);
          sendJson(res, 200, {
            ok: true,
            deviceToken: rotated.deviceToken,
            tokenExpiresAt: rotated.tokenExpiresAt,
          });
        } catch {
          sendJson(res, 401, { ok: false, code: 'DEVICE_REVOKED' });
        }
        return;
      }

      // 6. 状态快照
      if (method === 'GET' && pathname === '/api/state/snapshot') {
        const auth = await this.authenticateHttp(req, false);
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, code: auth.code });
          return;
        }
        sendJson(res, 200, this.opts.backend.getStateSnapshot());
        return;
      }

      // 7. 业务白名单通道调用
      if (method === 'POST' && pathname.startsWith('/api/invoke/')) {
        const auth = await this.authenticateHttp(req, true);
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, code: auth.code });
          return;
        }
        const channel = decodeURIComponent(pathname.slice('/api/invoke/'.length));
        const body = await readJsonBody<{ args?: unknown[]; baseVersion?: number }>(req);
        const args = Array.isArray(body.args) ? body.args : [];
        try {
          const data = await this.opts.backend.invokeChannel(channel, args, {
            isRemote: true,
            baseVersion: typeof body.baseVersion === 'number' ? body.baseVersion : undefined,
          });
          sendJson(res, 200, { ok: true, data });
        } catch (err) {
          if (err instanceof WorkspacesConflictError) {
            sendJson(res, 409, { ok: false, ...err.toPayload() });
            return;
          }
          const status = (err as { statusCode?: number }).statusCode ?? 400;
          sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // 8. 文件/图片上传
      if (method === 'POST' && pathname === '/api/upload') {
        const auth = await this.authenticateHttp(req, true);
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, code: auth.code });
          return;
        }
        const raw = await readRawBody(req, 22 * 1024 * 1024);
        const parsed = parseMultipartFormData(raw, String(req.headers['content-type'] ?? ''));
        if (!parsed.file) {
          sendJson(res, 400, { ok: false, error: '未收到上传文件' });
          return;
        }
        const purpose = parsed.fields.purpose === 'image' ? 'image' : 'file';
        const saved = await this.opts.backend.saveUploadedFile(
          parsed.file.data,
          parsed.file.filename,
          purpose,
        );
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      // 9. POST 读取白名单图片二进制流（路径走 body）
      if (method === 'POST' && pathname === '/api/image') {
        const auth = await this.authenticateHttp(req, true);
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, code: auth.code });
          return;
        }
        const body = await readJsonBody<{ path?: string }>(req);
        if (!body.path || typeof body.path !== 'string') {
          sendJson(res, 400, { ok: false, error: '缺少 path 参数' });
          return;
        }
        try {
          const { buffer, mime } = await this.opts.backend.readImageRaw(body.path);
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': String(buffer.byteLength),
            'Cache-Control': 'private, max-age=60',
          });
          res.end(buffer);
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // 10. 静态页面 / 资源托管（未鉴权访问 GET / 必须返回 HTTP 401，绝不返回 200 或业务 JS）
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const auth = await this.authenticateHttp(req, false);
        if (!auth.ok) {
          res.writeHead(401, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Omp-Auth-Error': auth.code,
          });
          res.end(renderUnauthorizedHtml());
          return;
        }
        if (this.shouldUseDevProxy()) {
          await this.proxyDevRenderer(req, res, pathname + reqUrl.search);
          return;
        }
        await this.serveStaticFile(pathname, res);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      this.opts.log?.(`[remote-http-error] ${pathname}: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : 'Internal Server Error' });
      }
    }
  }

  private async serveStaticFile(pathname: string, res: http.ServerResponse): Promise<void> {
    const root = path.resolve(this.opts.staticDir);
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(root, rel);
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
      this.opts.log?.(`[remote-static] 403 ${pathname}`);
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    let target = candidate;
    try {
      const st = await fs.promises.stat(target);
      if (st.isDirectory()) target = path.join(target, 'index.html');
    } catch {
      // SPA fallback 到 index.html（仅对非资源路径）
      if (!path.extname(rel)) target = path.join(root, 'index.html');
      else {
        this.opts.log?.(`[remote-static] 404 ${pathname}`);
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
    }
    try {
      const buf = await fs.promises.readFile(target);
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      });
      res.end(buf);
    } catch {
      this.opts.log?.(`[remote-static] 404 ${pathname}`);
      res.writeHead(404);
      res.end('Not Found');
    }
  }

  private async proxyDevRenderer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqPath: string,
  ): Promise<void> {
    const base = new URL(this.opts.devRendererUrl!);
    const upstream = await fetch(new URL(reqPath, base).toString(), {
      method: req.method,
      headers: { Accept: String(req.headers.accept ?? '*/*') },
    });
    let buf: Buffer = Buffer.from(await upstream.arrayBuffer());
    const ct = upstream.headers.get('content-type') || 'application/octet-stream';
    if (ct.includes('text/html')) {
      const rewritten = buf
        .toString('utf8')
        .replace(/script-src\s+'self'(?!\s+'unsafe-inline')/i, "script-src 'self' 'unsafe-inline'");
      buf = Buffer.from(rewritten, 'utf8');
    }
    res.writeHead(upstream.status, { 'Content-Type': ct, 'Cache-Control': 'no-store' });
    res.end(buf);
  }

  // ---- WebSocket Upgrade 与鉴权分级 ----

  private async handleWsUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): Promise<void> {
    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
    if (!isAllowedIpv4Source(remoteIp) || this.stopping) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const reqUrl = new URL(req.url || '/', `https://${req.headers.host || 'localhost'}`);
    if (reqUrl.pathname !== '/api/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const authHeader = req.headers.authorization;
    const cookies = parseCookies(req.headers.cookie);
    const hasCookie = Boolean(cookies['omp_sid']);
    const hasBearer = typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader);

    // 若携带 Cookie，必须通过同源 Origin 校验防 CSWSH
    if (!hasBearer && hasCookie && !isSameHttpsOrigin(req.headers.origin, req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, async (ws) => {
      const client: WsClient = {
        ws,
        deviceId: '',
        isAlive: true,
        authenticated: false,
        remoteIp,
      };
      this.wsClients.add(client);

      ws.on('pong', () => {
        client.isAlive = true;
      });

      ws.on('close', () => {
        if (client.authTimer) clearTimeout(client.authTimer);
        this.wsClients.delete(client);
        this.emitStatus();
      });

      const acceptDevice = (device: StoredDeviceRecord) => {
        if (client.authTimer) {
          clearTimeout(client.authTimer);
          client.authTimer = undefined;
        }
        client.authenticated = true;
        client.deviceId = device.id;
        client.isAlive = true;
        ws.send(
          JSON.stringify({
            type: 'auth_ok',
            clientId: device.id,
            serverBootId: this.opts.backend.serverBootId,
          }),
        );
        this.emitStatus();
      };

      // 1) Upgrade 头携带 Bearer
      if (hasBearer) {
        const token = authHeader!.replace(/^Bearer\s+/i, '').trim();
        const vr = await this.opts.auth.verifyBearerToken(token, remoteIp);
        if (!vr.ok) {
          ws.close(4401, 'DEVICE_REVOKED');
          return;
        }
        acceptDevice(vr.device);
      } else if (hasCookie) {
        // 2) Upgrade 头携带 Cookie
        const vr = this.opts.auth.verifySessionCookie(cookies['omp_sid']!, remoteIp);
        if (!vr.ok) {
          ws.close(vr.code === 'DEVICE_REVOKED' ? 4401 : 4403, vr.code);
          return;
        }
        acceptDevice(vr.device);
      } else {
        // 3) 首帧认证模式（5s 未认证按 4403 断开）
        client.authTimer = setTimeout(() => {
          if (!client.authenticated) {
            ws.close(4403, 'SESSION_EXPIRED');
          }
        }, 5000);
      }

      ws.on('message', async (raw) => {
        client.isAlive = true;
        let msg: { type?: string; token?: string };
        try {
          msg = JSON.parse(raw.toString('utf8')) as { type?: string; token?: string };
        } catch {
          return;
        }
        if (!client.authenticated) {
          if (msg.type === 'auth' && typeof msg.token === 'string') {
            const vr = await this.opts.auth.verifyBearerToken(msg.token, remoteIp);
            if (!vr.ok) {
              ws.close(4401, 'DEVICE_REVOKED');
              return;
            }
            acceptDevice(vr.device);
          } else {
            ws.close(4403, 'SESSION_EXPIRED');
          }
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  }
}
