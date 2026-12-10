/**
 * local-api-bridge.ts — 仅绑定 127.0.0.1 的本地 HTTP + SSE 控制桥（纯 Node，不依赖 Electron）。
 *
 * 设计目标：
 * 1. 让外部编排器 / AI Agent / 本地 CLI 通过标准 HTTP + SSE 驱动 OMP 会话，
 *    同时保持 OMP-UI 桌面窗口实时可见（共享同一个 OmpProcessPool）。
 * 2. 无损透传 OmpFrame（不截断长输出、不丢弃 thinking/toolcall delta）。
 * 3. 安全边界：仅监听 127.0.0.1 + Host 白名单校验（防 DNS rebinding）+ Bearer token 常量时间校验。
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { OmpProcessPool } from './omp-pool';
import {
  applyEnvOverrides,
  defaultLocalApiConfig,
  generateLocalApiToken,
  loadLocalApiConfig,
  maskToken,
  normalizePort,
  saveLocalApiConfig,
  writeRuntimeInfo,
} from './local-api-config';
import type {
  ApprovalMode,
  LocalApiActivityEvent,
  LocalApiBridgeConfig,
  LocalApiBridgeStatus,
  SessionSummary,
  Workspace,
} from '../src/shared/ipc-channels';
import type {
  AgentMessage,
  ExtensionUIResponseCommand,
  OmpFrame,
  ReplayMessage,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcImage,
  Usage,
} from '../src/shared/rpc-types';
import { isToolMountNotice } from '../src/shared/notice-filter';

export const LOCAL_API_TEMP_PREFIX = '__bridge_';

const HOST_LOOPBACK = '127.0.0.1';
const MAX_RING_PER_SESSION = 500;
const MAX_TRACKED_SESSIONS = 32;
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;
const MIN_WAIT_TIMEOUT_MS = 1_000;
const MAX_WAIT_TIMEOUT_MS = 1_800_000;
const SMALL_BODY_LIMIT_BYTES = 256 * 1024;
const PROMPT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 25_000;

const VALID_APPROVAL_MODES = new Set<ApprovalMode>(['yolo', 'write', 'always-ask']);
const INTERACTIVE_UI_METHODS = new Set(['confirm', 'select', 'input', 'editor', 'open_url', 'form']);

export interface LocalApiBridgeDeps {
  pool: Pick<
    OmpProcessPool,
    'acquire' | 'acquireNew' | 'renameKey' | 'send' | 'write' | 'evict' | 'unpin' | 'onlinePaths' | 'get'
  >;
  userDataDir: string;
  resolveHooks: (sessionPath?: string) => Promise<string[]>;
  resolveSystemPrompt: () => Promise<string | undefined>;
  resolveIntentTracing: () => Promise<boolean>;
  resolveDefaultModel?: () => Promise<string | undefined>;
  getWorkspaces: () => Promise<Workspace[]>;
  listSessions: (cwd?: string) => Promise<SessionSummary[]>;
  readSessionMessages: (sessionPath: string) => Promise<ReplayMessage[]>;
  sessionsRootDir: () => string;
  getInfo: () => { uiVersion: string; ompVersion: string; ompPath: string };
  defaultCwd: string;
  onStatusChange: (status: LocalApiBridgeStatus) => void;
  onActivity?: (event: LocalApiActivityEvent) => void;
  log: (line: string) => void;
}

export interface BufferedFrameEvent {
  seq: number;
  ts: number;
  sessionPath: string;
  frame: OmpFrame;
}

export interface PendingUiRequestEntry {
  sessionPath: string;
  id: string;
  method: string;
  title?: string;
  message?: string;
  prompt?: string;
  options?: unknown[];
  defaultValue?: string;
  placeholder?: string;
  secret?: boolean;
  html?: string;
  url?: string;
  launchUrl?: string;
  timeout?: number;
  createdAt: number;
  raw: RpcExtensionUIRequest;
}

export interface ToolCallSummary {
  toolCallId: string;
  toolName: string;
  args?: unknown;
  isError?: boolean;
}

export interface PromptTurnResult {
  sessionPath: string;
  text: string;
  thinking?: string;
  thinkingChars: number;
  stopReason?: string;
  errorMessage?: string;
  usage?: Usage;
  toolCalls: ToolCallSummary[];
  messages?: AgentMessage[];
  timedOut: boolean;
}

export interface PromptFormatOptions {
  includeThinking?: boolean;
  includeMessages?: boolean;
  includeToolArgs?: boolean;
}

/** 精简待返回给编排器的回合结果，避免几十 KB 的 thinking 原文或全量 messages 撑爆上游上下文。 */
export function formatPromptResult(raw: PromptTurnResult, opts: PromptFormatOptions = {}): PromptTurnResult {
  const toolCalls: ToolCallSummary[] = opts.includeToolArgs
    ? raw.toolCalls
    : raw.toolCalls.map(({ toolCallId, toolName, isError }) => ({ toolCallId, toolName, isError }));
  const out: PromptTurnResult = {
    sessionPath: raw.sessionPath,
    text: raw.text,
    thinkingChars: raw.thinkingChars,
    stopReason: raw.stopReason,
    errorMessage: raw.errorMessage,
    usage: raw.usage,
    toolCalls,
    timedOut: raw.timedOut,
  };
  if (opts.includeThinking) out.thinking = raw.thinking ?? '';
  if (opts.includeMessages) out.messages = raw.messages ?? [];
  return out;
}

interface TurnWaiter {
  sessionPath: string;
  textDelta: string;
  thinkingDelta: string;
  lastStopReason?: string;
  lastErrorMessage?: string;
  toolCalls: Map<string, ToolCallSummary>;
  timer: NodeJS.Timeout;
  resolve: (result: PromptTurnResult) => void;
  reject: (err: Error) => void;
}

interface SseClient {
  res: http.ServerResponse;
  sessionPathFilter: string | null;
  heartbeat: NodeJS.Timeout;
}

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * 校验 HTTP Host 头是否指向本地回环地址（防 DNS rebinding 攻击）。
 * 仅允许 `localhost`、`127.0.0.1`、`[::1]`（可带 `:port`）。
 */
export function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return false;
  if (raw.startsWith('[')) {
    return /^\[::1\](:\d+)?$/.test(raw);
  }
  const hostname = raw.replace(/:\d+$/, '');
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

/**
 * 常量时间校验 `Authorization: Bearer <token>`。
 * 先做 SHA-256 定长摘要再 `timingSafeEqual`，避免暴露 token 长度。
 */
export function isAuthorizedRequest(authHeader: string | undefined, expectedToken: string): boolean {
  const expected = expectedToken.trim();
  if (!expected || !authHeader) return false;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!m || !m[1]) return false;
  const presented = m[1].trim();
  if (!presented) return false;
  const digestA = createHash('sha256').update(presented, 'utf8').digest();
  const digestB = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

/** 校验目标会话文件路径是否严格位于 sessionsRoot 之内且以 `.jsonl` 结尾（防目录穿越）。 */
export async function isWithinSessionsRoot(sessionPath: string, sessionsRoot: string): Promise<boolean> {
  if (!sessionPath || !sessionPath.toLowerCase().endsWith('.jsonl')) return false;
  const normRoot = async (p: string): Promise<string> => {
    try {
      return (await fs.promises.realpath(p)).toLowerCase();
    } catch {
      return path.resolve(p).toLowerCase();
    }
  };
  const root = await normRoot(sessionsRoot);
  const target = await normRoot(sessionPath);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

function clampWaitTimeout(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_WAIT_TIMEOUT_MS;
  return Math.max(MIN_WAIT_TIMEOUT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(n)));
}

function normalizePathKey(p: string): string {
  return path.normalize(p).toLowerCase();
}

function extractTextFromMessage(msg: AgentMessage | undefined): string {
  if (!msg || !Array.isArray(msg.content)) return '';
  return msg.content
    .filter((c): c is { type: 'text'; text: string } => Boolean(c && c.type === 'text' && typeof c.text === 'string'))
    .map((c) => c.text)
    .join('');
}

function extractThinkingFromMessage(msg: AgentMessage | undefined): string {
  if (!msg || !Array.isArray(msg.content)) return '';
  return msg.content
    .filter(
      (c): c is { type: 'thinking'; thinking: string } =>
        Boolean(c && c.type === 'thinking' && typeof c.thinking === 'string'),
    )
    .map((c) => c.thinking)
    .join('');
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, `Request body exceeds limit (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON request body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function parseImages(raw: unknown): RpcImage[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new HttpError(400, 'images must be an array');
  const out: RpcImage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new HttpError(400, 'Each image must be an object');
    const rec = item as Record<string, unknown>;
    if (rec.type !== 'image' || typeof rec.data !== 'string' || typeof rec.mimeType !== 'string') {
      throw new HttpError(400, 'Each image must have { type: "image", data, mimeType }');
    }
    out.push({ type: 'image', data: rec.data, mimeType: rec.mimeType });
  }
  return out;
}

export class LocalApiBridge {
  private deps: LocalApiBridgeDeps | null = null;
  private persistedCfg: LocalApiBridgeConfig = defaultLocalApiConfig();
  private effectiveCfg: LocalApiBridgeConfig = defaultLocalApiConfig();
  private server: http.Server | null = null;
  private actualPort = 0;
  private lastError: string | undefined;
  private seqCounter = 0;
  private eventRings = new Map<string, BufferedFrameEvent[]>();
  private pendingRequests = new Map<string, PendingUiRequestEntry>();
  private turnWaiters = new Map<string, TurnWaiter[]>();
  private sseClients = new Set<SseClient>();
  private lifecycleQueue: Promise<void> = Promise.resolve();

  async init(deps: LocalApiBridgeDeps): Promise<LocalApiBridgeConfig> {
    this.deps = deps;
    let loaded = await loadLocalApiConfig(deps.userDataDir, deps.defaultCwd);
    if (!loaded.token) {
      loaded = { ...loaded, token: generateLocalApiToken() };
      await saveLocalApiConfig(deps.userDataDir, loaded).catch((e) => {
        deps.log(`[local-api] initial token save failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    this.persistedCfg = loaded;
    this.effectiveCfg = applyEnvOverrides(loaded);
    if (!this.effectiveCfg.token) {
      this.effectiveCfg.token = generateLocalApiToken();
    }
    await this.syncServer();
    this.emitStatus();
    return this.persistedCfg;
  }

  async saveConfig(cfg: LocalApiBridgeConfig): Promise<LocalApiBridgeStatus> {
    const deps = this.deps;
    if (!deps) throw new Error('local-api bridge not initialized');

    const preservedToken =
      cfg.token && cfg.token.trim()
        ? cfg.token.trim()
        : this.persistedCfg.token || generateLocalApiToken();

    const next: LocalApiBridgeConfig = {
      enabled: cfg.enabled === true,
      port: normalizePort(cfg.port, this.persistedCfg.port),
      token: preservedToken,
      cwd: typeof cfg.cwd === 'string' ? cfg.cwd : this.persistedCfg.cwd,
      approvalMode: VALID_APPROVAL_MODES.has(cfg.approvalMode) ? cfg.approvalMode : 'yolo',
      allowRawRpc: cfg.allowRawRpc !== false,
    };

    await saveLocalApiConfig(deps.userDataDir, next);
    this.persistedCfg = next;
    this.effectiveCfg = applyEnvOverrides(next);
    await this.syncServer();
    this.emitStatus();
    return this.status();
  }

  async regenerateToken(): Promise<LocalApiBridgeStatus> {
    const deps = this.deps;
    if (!deps) throw new Error('local-api bridge not initialized');
    const next: LocalApiBridgeConfig = {
      ...this.persistedCfg,
      token: generateLocalApiToken(),
    };
    await saveLocalApiConfig(deps.userDataDir, next);
    this.persistedCfg = next;
    this.effectiveCfg = applyEnvOverrides(next);
    this.emitStatus();
    return this.status();
  }

  getToken(): string {
    return this.effectiveCfg.token;
  }

  status(): LocalApiBridgeStatus {
    return {
      enabled: this.effectiveCfg.enabled,
      listening: Boolean(this.server?.listening),
      host: HOST_LOOPBACK,
      port: this.effectiveCfg.port,
      actualPort: this.actualPort,
      cwd: this.effectiveCfg.cwd || this.deps?.defaultCwd || '',
      approvalMode: this.effectiveCfg.approvalMode,
      allowRawRpc: this.effectiveCfg.allowRawRpc,
      hasToken: Boolean(this.effectiveCfg.token),
      tokenPreview: maskToken(this.effectiveCfg.token),
      sseClients: this.sseClients.size,
      pendingRequests: this.pendingRequests.size,
      lastError: this.lastError,
    };
  }

  /** 帧流入口：由 main.ts 的 pool.onFrame 无损转发。 */
  handleFrame(sessionPath: string, frame: OmpFrame): void {
    const f = frame as Record<string, unknown>;
    const type = typeof f.type === 'string' ? f.type : '';

    this.seqCounter += 1;
    const entry: BufferedFrameEvent = {
      seq: this.seqCounter,
      ts: Date.now(),
      sessionPath,
      frame,
    };
    this.appendRing(sessionPath, entry);
    this.trackUiRequest(sessionPath, type, f);
    this.updateTurnWaiters(sessionPath, type, f);
    this.broadcastSse('frame', entry, String(entry.seq));
  }

  handleReady(sessionPath: string): void {
    this.broadcastSse('ready', { sessionPath, ts: Date.now() });
  }

  handleProcessExit(sessionPath: string, code: number | null): void {
    for (const [id, req] of this.pendingRequests) {
      if (req.sessionPath === sessionPath) {
        this.pendingRequests.delete(id);
      }
    }
    const waiters = this.turnWaiters.get(sessionPath);
    if (waiters && waiters.length > 0) {
      this.turnWaiters.delete(sessionPath);
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.reject(new Error(`omp process exited (code=${code ?? 'null'}) for session: ${sessionPath}`));
      }
    }
    this.broadcastSse('process_exit', { sessionPath, code, ts: Date.now() });
  }

  async dispose(): Promise<void> {
    for (const waiters of this.turnWaiters.values()) {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.reject(new Error('local-api bridge disposed'));
      }
    }
    this.turnWaiters.clear();
    this.pendingRequests.clear();
    await this.stopServer();
  }

  // ---- 服务器生命周期（串行队列防止并发 saveConfig 竞态） ----

  private syncServer(): Promise<void> {
    const run = this.lifecycleQueue.then(() => this.syncServerInternal());
    this.lifecycleQueue = run.catch(() => undefined);
    return run;
  }

  private async syncServerInternal(): Promise<void> {
    if (!this.effectiveCfg.enabled) {
      await this.stopServer();
      this.lastError = undefined;
      return;
    }
    const targetPort = this.effectiveCfg.port;
    if (this.server?.listening && (targetPort === 0 || this.actualPort === targetPort)) {
      return;
    }
    await this.stopServer();
    await this.startServer(targetPort);
  }

  private async startServer(port: number): Promise<void> {
    const srv = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          if (err instanceof HttpError) {
            sendJson(res, err.statusCode, { ok: false, error: err.message });
          } else {
            sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        } else {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      srv.once('error', (err: NodeJS.ErrnoException) => {
        const msg =
          err.code === 'EADDRINUSE'
            ? `Port ${port} is already in use`
            : err.message || String(err);
        this.lastError = msg;
        this.actualPort = 0;
        this.server = null;
        this.deps?.log(`[local-api] listen error on ${HOST_LOOPBACK}:${port}: ${msg}`);
        try {
          srv.close();
        } catch {
          /* noop */
        }
        finish();
      });

      srv.listen(port, HOST_LOOPBACK, () => {
        const addr = srv.address();
        this.server = srv;
        this.actualPort = addr && typeof addr === 'object' ? addr.port : port;
        this.lastError = undefined;
        this.deps?.log(`[local-api] listening on http://${HOST_LOOPBACK}:${this.actualPort}`);
        if (this.deps) {
          void writeRuntimeInfo(this.deps.userDataDir, {
            pid: process.pid,
            host: HOST_LOOPBACK,
            port: this.actualPort,
            startedAt: Date.now(),
          })
            .catch(() => undefined)
            .finally(finish);
          return;
        }
        finish();
      });
    });
  }

  private async stopServer(): Promise<void> {
    for (const client of this.sseClients) {
      clearInterval(client.heartbeat);
      try {
        client.res.end();
      } catch {
        /* noop */
      }
    }
    this.sseClients.clear();

    const srv = this.server;
    this.server = null;
    this.actualPort = 0;

    if (this.deps) {
      await writeRuntimeInfo(this.deps.userDataDir, null).catch(() => undefined);
    }

    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  // ---- HTTP 路由 ----

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const deps = this.deps;
    if (!deps) throw new HttpError(503, 'bridge not initialized');

    if (!isAllowedLoopbackHost(req.headers.host)) {
      throw new HttpError(403, 'Forbidden Host header');
    }

    const url = new URL(req.url || '/', `http://${HOST_LOOPBACK}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'omp-ui-local-api',
        host: HOST_LOOPBACK,
        port: this.actualPort,
      });
      return;
    }

    if (!isAuthorizedRequest(req.headers.authorization, this.effectiveCfg.token)) {
      throw new HttpError(401, 'Unauthorized');
    }

    if (pathname === '/api/info' && method === 'GET') {
      const info = deps.getInfo();
      sendJson(res, 200, {
        ok: true,
        ...info,
        defaultCwd: this.effectiveCfg.cwd || deps.defaultCwd,
        defaultApprovalMode: this.effectiveCfg.approvalMode,
        allowRawRpc: this.effectiveCfg.allowRawRpc,
        onlineSessions: deps.pool.onlinePaths(),
      });
      return;
    }

    if (pathname === '/api/workspaces' && method === 'GET') {
      const workspaces = await deps.getWorkspaces();
      sendJson(res, 200, { ok: true, workspaces });
      return;
    }

    if (pathname === '/api/sessions' && method === 'GET') {
      const cwdParam = url.searchParams.get('cwd') || undefined;
      const sessions = await deps.listSessions(cwdParam);
      const onlineSet = new Set(deps.pool.onlinePaths().map(normalizePathKey));
      const annotated = sessions.map((s) => ({
        ...s,
        online: onlineSet.has(normalizePathKey(s.path)),
      }));
      sendJson(res, 200, { ok: true, sessions: annotated });
      return;
    }

    if (pathname === '/api/sessions' && method === 'POST') {
      const body = await readJsonBody(req, SMALL_BODY_LIMIT_BYTES);
      const requestedSession = typeof body.sessionPath === 'string' ? body.sessionPath.trim() : '';
      const cwd = this.resolveCwd(body.cwd);
      const approvalMode = this.resolveApprovalMode(body.approvalMode);
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined;
      const restore = body.restore === true;
      const focus = body.focus !== false;

      if (requestedSession) {
        await this.ensureSessionOnline(requestedSession, cwd, approvalMode, { model, restore });
        deps.onActivity?.({ kind: 'session_opened', sessionPath: requestedSession, cwd, resumed: true, focus });
        sendJson(res, 200, {
          ok: true,
          sessionPath: requestedSession,
          cwd,
          approvalMode,
          resumed: true,
        });
        return;
      }

      const sessionPath = await this.createAndAdoptSession(cwd, approvalMode, systemPrompt, model);
      deps.onActivity?.({ kind: 'session_opened', sessionPath, cwd, resumed: false, focus });
      sendJson(res, 200, {
        ok: true,
        sessionPath,
        cwd,
        approvalMode,
        resumed: false,
      });
      return;
    }

    if (
      (pathname === '/api/sessions/release' && method === 'POST') ||
      (pathname === '/api/sessions/process' && method === 'DELETE')
    ) {
      const body = await readJsonBody(req, SMALL_BODY_LIMIT_BYTES);
      const sessionPath = typeof body.sessionPath === 'string' ? body.sessionPath.trim() : '';
      if (!sessionPath) throw new HttpError(400, 'sessionPath is required');
      deps.pool.evict(sessionPath);
      sendJson(res, 200, { ok: true, sessionPath });
      return;
    }

    if (pathname === '/api/sessions/messages' && method === 'GET') {
      const sessionPath = url.searchParams.get('sessionPath')?.trim() || '';
      if (!sessionPath) throw new HttpError(400, 'sessionPath query parameter is required');
      const allowed = await isWithinSessionsRoot(sessionPath, deps.sessionsRootDir());
      if (!allowed) throw new HttpError(403, 'sessionPath must reside within the OMP sessions directory');
      const messages = await deps.readSessionMessages(sessionPath);
      sendJson(res, 200, { ok: true, sessionPath, messages });
      return;
    }

    if (pathname === '/api/sessions/events' && method === 'GET') {
      const sessionPath = url.searchParams.get('sessionPath')?.trim() || '';
      if (!sessionPath) throw new HttpError(400, 'sessionPath query parameter is required');
      const sinceSeqRaw = url.searchParams.get('sinceSeq');
      const sinceSeq = sinceSeqRaw !== null ? Number(sinceSeqRaw) : 0;
      const ring = this.eventRings.get(sessionPath) ?? [];
      const events = Number.isFinite(sinceSeq) && sinceSeq > 0 ? ring.filter((e) => e.seq > sinceSeq) : [...ring];
      sendJson(res, 200, { ok: true, sessionPath, events });
      return;
    }

    if (pathname === '/api/prompt' && method === 'POST') {
      const body = await readJsonBody(req, PROMPT_BODY_LIMIT_BYTES);
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message) throw new HttpError(400, 'message is required');
      const images = parseImages(body.images);
      const cwd = this.resolveCwd(body.cwd);
      const approvalMode = this.resolveApprovalMode(body.approvalMode);
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined;
      const wait = body.wait === true;
      const timeoutMs = clampWaitTimeout(body.timeoutMs);
      const focus = body.focus !== false;
      const formatOpts: PromptFormatOptions = {
        includeThinking: body.includeThinking === true,
        includeMessages: body.includeMessages === true,
        includeToolArgs: body.includeToolArgs === true,
      };

      let sessionPath = typeof body.sessionPath === 'string' ? body.sessionPath.trim() : '';
      if (!sessionPath) {
        sessionPath = await this.createAndAdoptSession(cwd, approvalMode, systemPrompt, model);
        deps.onActivity?.({ kind: 'session_opened', sessionPath, cwd, resumed: false, focus });
      } else {
        await this.ensureSessionOnline(sessionPath, cwd, approvalMode, { model });
      }

      const cmd: RpcCommand = images && images.length > 0
        ? { type: 'prompt', message, images }
        : { type: 'prompt', message };

      if (!wait) {
        deps.onActivity?.({ kind: 'prompt_sent', sessionPath, cwd, message, mode: 'prompt', focus });
        const response = await deps.pool.send(sessionPath, cmd, 30_000);
        if (!response.success) {
          throw new HttpError(502, response.error || 'prompt command failed');
        }
        sendJson(res, 200, { ok: true, sessionPath, response });
        return;
      }

      // 必须在 pool.send() 之前注册 waiter，防止快速回合在 send() 返回前就发出 agent_end
      const { waiter, promise } = this.registerTurnWaiter(sessionPath, timeoutMs);
      try {
        deps.onActivity?.({ kind: 'prompt_sent', sessionPath, cwd, message, mode: 'prompt', focus });
        const response = await deps.pool.send(sessionPath, cmd, 30_000);
        if (!response.success) {
          this.cancelWaiter(waiter);
          throw new HttpError(502, response.error || 'prompt command failed');
        }
      } catch (err) {
        this.cancelWaiter(waiter);
        throw err;
      }

      const result = formatPromptResult(await promise, formatOpts);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if ((pathname === '/api/steer' || pathname === '/api/follow-up') && method === 'POST') {
      const body = await readJsonBody(req, PROMPT_BODY_LIMIT_BYTES);
      const sessionPath = typeof body.sessionPath === 'string' ? body.sessionPath.trim() : '';
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!sessionPath) throw new HttpError(400, 'sessionPath is required');
      if (!message) throw new HttpError(400, 'message is required');
      const images = parseImages(body.images);
      const focus = body.focus !== false;
      const cwd = deps.pool.get(sessionPath)?.cwd ?? this.resolveCwd(body.cwd);
      const type = pathname === '/api/steer' ? 'steer' : 'follow_up';
      const cmd: RpcCommand = images && images.length > 0 ? { type, message, images } : { type, message };
      deps.onActivity?.({ kind: 'prompt_sent', sessionPath, cwd, message, mode: type, focus });
      const response = await deps.pool.send(sessionPath, cmd, 30_000);
      if (!response.success) {
        throw new HttpError(502, response.error || `${type} command failed`);
      }
      sendJson(res, 200, { ok: true, sessionPath, response });
      return;
    }

    if (pathname === '/api/abort' && method === 'POST') {
      const body = await readJsonBody(req, SMALL_BODY_LIMIT_BYTES);
      const sessionPath = typeof body.sessionPath === 'string' ? body.sessionPath.trim() : '';
      if (!sessionPath) throw new HttpError(400, 'sessionPath is required');
      const response = await deps.pool.send(sessionPath, { type: 'abort' }, 15_000);
      sendJson(res, 200, { ok: true, sessionPath, response });
      return;
    }

    if (pathname === '/api/rpc' && method === 'POST') {
      if (!this.effectiveCfg.allowRawRpc) {
        throw new HttpError(403, 'Raw RPC endpoint is disabled by configuration');
      }
      const body = await readJsonBody(req, PROMPT_BODY_LIMIT_BYTES);
      const sessionPath = typeof body.sessionPath === 'string' ? body.sessionPath.trim() : '';
      const command = body.command as RpcCommand | undefined;
      if (!sessionPath) throw new HttpError(400, 'sessionPath is required');
      if (!command || typeof command !== 'object' || Array.isArray(command) || typeof command.type !== 'string') {
        throw new HttpError(400, 'command object with string type is required');
      }
      if (command.type === 'extension_ui_response') {
        throw new HttpError(400, 'Use POST /api/respond for extension_ui_response');
      }
      const timeoutMs = body.timeoutMs !== undefined ? clampWaitTimeout(body.timeoutMs) : undefined;
      const response = await deps.pool.send(sessionPath, command, timeoutMs);
      sendJson(res, 200, { ok: true, sessionPath, response });
      return;
    }

    if (pathname === '/api/pending-requests' && method === 'GET') {
      const filterPath = url.searchParams.get('sessionPath')?.trim() || '';
      const list = [...this.pendingRequests.values()].filter(
        (r) => !filterPath || r.sessionPath === filterPath,
      );
      sendJson(res, 200, { ok: true, requests: list });
      return;
    }

    if (pathname === '/api/respond' && method === 'POST') {
      const body = await readJsonBody(req, SMALL_BODY_LIMIT_BYTES);
      const sessionPath = typeof body.sessionPath === 'string' ? body.sessionPath.trim() : '';
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!sessionPath) throw new HttpError(400, 'sessionPath is required');
      if (!id) throw new HttpError(400, 'id is required');

      const { sessionPath: _sp, id: _id, type: _t, ...rest } = body;
      const cmd: ExtensionUIResponseCommand = {
        ...rest,
        type: 'extension_ui_response',
        id,
      };
      deps.pool.write(sessionPath, cmd);
      deps.pool.unpin(sessionPath, id);
      this.pendingRequests.delete(id);
      sendJson(res, 200, { ok: true, sessionPath, id });
      return;
    }

    if (pathname === '/api/events' && method === 'GET') {
      const filterPath = url.searchParams.get('sessionPath')?.trim() || null;
      this.attachSseClient(req, res, filterPath);
      return;
    }

    throw new HttpError(404, `Unknown endpoint: ${method} ${pathname}`);
  }

  // ---- 会话与池辅助 ----

  private resolveCwd(rawCwd: unknown): string {
    if (typeof rawCwd === 'string' && rawCwd.trim()) return rawCwd.trim();
    return this.effectiveCfg.cwd || this.deps?.defaultCwd || process.cwd();
  }

  private resolveApprovalMode(rawMode: unknown): ApprovalMode {
    if (VALID_APPROVAL_MODES.has(rawMode as ApprovalMode)) {
      return rawMode as ApprovalMode;
    }
    return this.effectiveCfg.approvalMode;
  }

  private async createAndAdoptSession(
    cwd: string,
    approvalMode: ApprovalMode,
    systemPromptOverride?: string,
    model?: string,
  ): Promise<string> {
    const deps = this.deps!;
    const tempKey = `${LOCAL_API_TEMP_PREFIX}${randomUUID()}`;
    const [hooks, defaultPrompt, intentTracing, defaultModel] = await Promise.all([
      deps.resolveHooks(tempKey),
      systemPromptOverride !== undefined ? Promise.resolve(systemPromptOverride) : deps.resolveSystemPrompt(),
      deps.resolveIntentTracing(),
      model
        ? Promise.resolve(model)
        : deps.resolveDefaultModel
          ? deps.resolveDefaultModel()
          : Promise.resolve(undefined),
    ]);
    await deps.pool.acquireNew(tempKey, cwd, approvalMode, defaultPrompt, hooks, {
      model: defaultModel,
      intentTracing,
    });
    try {
      const st = await deps.pool.send(tempKey, { type: 'get_state' }, 10_000);
      const sf = (st.data as { sessionFile?: unknown } | undefined)?.sessionFile;
      if (st.success && typeof sf === 'string' && sf && !sf.startsWith(LOCAL_API_TEMP_PREFIX)) {
        deps.pool.renameKey(tempKey, sf);
        return sf;
      }
    } catch {
      /* get_state 失败时保留 tempKey，后续帧与命令仍可用 tempKey 路由 */
    }
    return tempKey;
  }

  private async ensureSessionOnline(
    sessionPath: string,
    cwd: string,
    approvalMode: ApprovalMode,
    opts?: { model?: string; restore?: boolean },
  ): Promise<void> {
    const deps = this.deps!;
    if (deps.pool.get(sessionPath) && !opts?.model && !opts?.restore) {
      return;
    }
    const [hooks, intentTracing] = await Promise.all([
      deps.resolveHooks(sessionPath),
      deps.resolveIntentTracing(),
    ]);
    await deps.pool.acquire(sessionPath, cwd, approvalMode, hooks, {
      model: opts?.model,
      restore: opts?.restore,
      intentTracing,
    });
  }

  // ---- 帧缓冲、待应答交互与回合等待 ----

  private appendRing(sessionPath: string, entry: BufferedFrameEvent): void {
    let ring = this.eventRings.get(sessionPath);
    if (!ring) {
      if (this.eventRings.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = this.eventRings.keys().next().value;
        if (oldestKey !== undefined) this.eventRings.delete(oldestKey);
      }
      ring = [];
      this.eventRings.set(sessionPath, ring);
    }
    ring.push(entry);
    if (ring.length > MAX_RING_PER_SESSION) {
      ring.shift();
    }
  }

  private trackUiRequest(sessionPath: string, type: string, frame: Record<string, unknown>): void {
    if (type === 'agent_end' && frame.isTerminal !== false) {
      for (const [id, req] of this.pendingRequests) {
        if (req.sessionPath === sessionPath) {
          this.pendingRequests.delete(id);
        }
      }
      return;
    }
    if (type !== 'extension_ui_request') return;

    const method = typeof frame.method === 'string' ? frame.method : '';
    const id = typeof frame.id === 'string' ? frame.id : '';
    if (method === 'cancel') {
      const targetId = typeof frame.targetId === 'string' && frame.targetId ? frame.targetId : id;
      if (targetId) this.pendingRequests.delete(targetId);
      return;
    }
    if (!id || !INTERACTIVE_UI_METHODS.has(method)) return;

    this.pendingRequests.set(id, {
      sessionPath,
      id,
      method,
      title: typeof frame.title === 'string' ? frame.title : undefined,
      message: typeof frame.message === 'string' ? frame.message : undefined,
      prompt: typeof frame.prompt === 'string' ? frame.prompt : undefined,
      options: Array.isArray(frame.options) ? frame.options : undefined,
      defaultValue: typeof frame.defaultValue === 'string' ? frame.defaultValue : undefined,
      placeholder: typeof frame.placeholder === 'string' ? frame.placeholder : undefined,
      secret: typeof frame.secret === 'boolean' ? frame.secret : undefined,
      html: typeof frame.html === 'string' ? frame.html : undefined,
      url: typeof frame.url === 'string' ? frame.url : undefined,
      launchUrl: typeof frame.launchUrl === 'string' ? frame.launchUrl : undefined,
      timeout: typeof frame.timeout === 'number' ? frame.timeout : undefined,
      createdAt: Date.now(),
      raw: frame as unknown as RpcExtensionUIRequest,
    });
  }

  private registerTurnWaiter(
    sessionPath: string,
    timeoutMs: number,
  ): { waiter: TurnWaiter; promise: Promise<PromptTurnResult> } {
    let resolveFn!: (result: PromptTurnResult) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<PromptTurnResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const waiter: TurnWaiter = {
      sessionPath,
      textDelta: '',
      thinkingDelta: '',
      toolCalls: new Map(),
      timer: undefined as unknown as NodeJS.Timeout,
      resolve: resolveFn,
      reject: rejectFn,
    };

    waiter.timer = setTimeout(() => {
      this.removeWaiter(waiter);
      waiter.resolve({
        sessionPath: waiter.sessionPath,
        text: waiter.textDelta,
        thinking: waiter.thinkingDelta,
        thinkingChars: waiter.thinkingDelta.length,
        stopReason: waiter.lastStopReason,
        errorMessage: waiter.lastErrorMessage,
        toolCalls: [...waiter.toolCalls.values()],
        messages: [],
        timedOut: true,
      });
    }, timeoutMs);

    const list = this.turnWaiters.get(sessionPath) ?? [];
    list.push(waiter);
    this.turnWaiters.set(sessionPath, list);

    return { waiter, promise };
  }

  private removeWaiter(waiter: TurnWaiter): void {
    clearTimeout(waiter.timer);
    const list = this.turnWaiters.get(waiter.sessionPath);
    if (!list) return;
    const idx = list.indexOf(waiter);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.turnWaiters.delete(waiter.sessionPath);
  }

  private cancelWaiter(waiter: TurnWaiter): void {
    this.removeWaiter(waiter);
  }

  private updateTurnWaiters(sessionPath: string, type: string, frame: Record<string, unknown>): void {
    const list = this.turnWaiters.get(sessionPath);
    if (!list || list.length === 0) return;
    const active = list[0];
    if (!active) return;

    if (type === 'message_update') {
      const evt = frame.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (evt?.type === 'text_delta' && typeof evt.delta === 'string') {
        active.textDelta += evt.delta;
      } else if (evt?.type === 'thinking_delta' && typeof evt.delta === 'string') {
        active.thinkingDelta += evt.delta;
      }
      return;
    }

    if (type === 'tool_execution_start') {
      const toolCallId = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
      const toolName =
        typeof frame.toolName === 'string'
          ? frame.toolName
          : typeof frame.name === 'string'
            ? frame.name
            : 'unknown';
      if (toolCallId) {
        active.toolCalls.set(toolCallId, {
          toolCallId,
          toolName,
          args: frame.args,
        });
      }
      return;
    }

    if (type === 'tool_execution_end') {
      const toolCallId = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
      if (toolCallId) {
        const prev = active.toolCalls.get(toolCallId);
        if (prev) {
          prev.isError = frame.isError === true;
        } else {
          active.toolCalls.set(toolCallId, {
            toolCallId,
            toolName: typeof frame.toolName === 'string' ? frame.toolName : 'unknown',
            isError: frame.isError === true,
          });
        }
      }
      return;
    }

    if (type === 'message_end') {
      const msg = frame.message as AgentMessage | undefined;
      if (msg && msg.role === 'assistant') {
        if (typeof msg.stopReason === 'string') active.lastStopReason = msg.stopReason;
        if (typeof msg.errorMessage === 'string') active.lastErrorMessage = msg.errorMessage;
      }
      return;
    }

    if (type === 'notice') {
      const level = typeof frame.level === 'string' ? frame.level : '';
      const message = typeof frame.message === 'string' ? frame.message : '';
      if (level === 'error' && message && !isToolMountNotice(message)) {
        this.removeWaiter(active);
        active.resolve({
          sessionPath,
          text: active.textDelta,
          thinking: active.thinkingDelta,
          thinkingChars: active.thinkingDelta.length,
          stopReason: 'error',
          errorMessage: message,
          toolCalls: [...active.toolCalls.values()],
          messages: [],
          timedOut: false,
        });
      }
      return;
    }

    if (type === 'agent_end') {
      if (frame.isTerminal === false) return;
      this.removeWaiter(active);
      const messages = Array.isArray(frame.messages) ? (frame.messages as AgentMessage[]) : [];
      let lastAssistant: AgentMessage | undefined;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m && m.role === 'assistant') {
          lastAssistant = m;
          break;
        }
      }
      const msgText = extractTextFromMessage(lastAssistant);
      const msgThinking = extractThinkingFromMessage(lastAssistant);
      const thinking = msgThinking || active.thinkingDelta;
      active.resolve({
        sessionPath,
        text: msgText || active.textDelta,
        thinking,
        thinkingChars: thinking.length,
        stopReason: lastAssistant?.stopReason ?? active.lastStopReason,
        errorMessage: lastAssistant?.errorMessage ?? active.lastErrorMessage,
        usage: lastAssistant?.usage,
        toolCalls: [...active.toolCalls.values()],
        messages,
        timedOut: false,
      });
    }
  }

  // ---- SSE 广播 ----

  private attachSseClient(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionPathFilter: string | null,
  ): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n');
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, sessionPath: sessionPathFilter })}\n\n`);

    const heartbeat = setInterval(() => {
      try {
        res.write(': hb\n\n');
      } catch {
        /* close 事件会负责清理 */
      }
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();

    const client: SseClient = { res, sessionPathFilter, heartbeat };
    this.sseClients.add(client);

    req.on('close', () => {
      clearInterval(heartbeat);
      this.sseClients.delete(client);
    });
  }

  private broadcastSse(eventName: string, data: unknown, id?: string): void {
    if (this.sseClients.size === 0) return;
    const sessionPath =
      data && typeof data === 'object' && 'sessionPath' in data
        ? (data as { sessionPath?: unknown }).sessionPath
        : undefined;
    const prefix = id ? `id: ${id}\n` : '';
    const chunk = `${prefix}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;

    for (const client of this.sseClients) {
      if (client.sessionPathFilter && sessionPath !== client.sessionPathFilter) continue;
      try {
        client.res.write(chunk);
      } catch {
        clearInterval(client.heartbeat);
        this.sseClients.delete(client);
      }
    }
  }

  private emitStatus(): void {
    this.deps?.onStatusChange(this.status());
  }
}
