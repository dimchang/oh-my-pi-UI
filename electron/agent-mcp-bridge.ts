/**
 * agent-mcp-bridge.ts — 基于 OmpBackendService + LocalBridgeAuthManager 的本机标准 HTTP MCP 控制桥（纯 Node）。
 *
 * 设计要点：
 * 1. 仅监听 127.0.0.1（独立端口，默认 17581，与远程访问彻底解耦），供本机 Antigravity / Claude Code /
 *    Cursor / Codex 等支持 Streamable HTTP MCP 的外部智能体**零插件直连**；
 * 2. 安全边界：127.0.0.1 回环绑定 + Host 头白名单（防 DNS Rebinding）+ 非回环 Origin 拒绝 +
 *    使用 LocalBridgeAuthManager.verifyBearerToken（SHA-256 哈希校验，独立于远程设备令牌，支持单令牌吊销与 Kill Switch）；
 * 3. 单一真值源：所有会话创建/续接/迁移、prompt/steer/follow_up、待审批弹窗查询与应答均经由
 *    OmpBackendService 执行，桌面端与手机端状态 100% 同步（不绕过 pendingUiRequests 状态机）；
 * 4. 健壮性：回合等待器在注册即吞掉提前 reject 防 UnhandledPromiseRejection；监听 req close 立即清理
 *    断开客户端的 waiter；Windows 路径归一化匹配；关闭时强制断开 keep-alive 连接不阻塞。
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { OmpBackendService } from './backend-service';
import type { LocalBridgeAuthManager } from './local-bridge-auth';
import { IPC, type ApprovalMode, type AcquireOptions } from '../src/shared/ipc-channels';
import type { LocalBridgeAgentInfo } from '../src/shared/remote-types';
import type {
  AgentMessage,
  ExtensionUIResponseCommand,
  OmpFrame,
  RpcCommand,
  RpcResponse,
  Usage,
} from '../src/shared/rpc-types';
import { isToolMountNotice } from '../src/shared/notice-filter';

const HOST_LOOPBACK = '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;
const MIN_WAIT_TIMEOUT_MS = 1_000;
const MAX_WAIT_TIMEOUT_MS = 1_800_000;
const SUPPORTED_MCP_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const DEFAULT_MCP_VERSION = '2025-03-26';

const VALID_APPROVAL_MODES = new Set<ApprovalMode>([
  'yolo',
  'write',
  'always-ask',
  'always-ask-cached',
]);
const INTERACTIVE_UI_METHODS = new Set(['confirm', 'select', 'input', 'editor', 'open_url', 'form']);

export interface AgentMcpBridgeDeps {
  backend: Pick<
    OmpBackendService,
    | 'invokeChannel'
    | 'rpcSend'
    | 'acquireSession'
    | 'newSessionForCwd'
    | 'renameKey'
    | 'getStateSnapshot'
    | 'getWorkspaces'
  >;
  auth: Pick<LocalBridgeAuthManager, 'verifyBearerToken'>;
  sessionsRootDir: () => string;
  getInfo: () => { uiVersion: string; ompVersion: string; ompPath: string };
  log?: (line: string) => void;
}

export interface ToolCallSummary {
  toolCallId: string;
  toolName: string;
  args?: unknown;
  isError?: boolean;
}

export interface PromptTurnResult {
  sessionPath: string;
  status: 'completed' | 'awaiting_ui' | 'error' | 'timeout';
  text: string;
  thinking?: string;
  thinkingChars: number;
  stopReason?: string;
  errorMessage?: string;
  model?: string;
  modelFallback?: string;
  usage?: Usage;
  toolCalls: ToolCallSummary[];
  pendingRequests?: unknown[];
  messages?: AgentMessage[];
  timedOut: boolean;
}

interface TurnWaiter {
  sessionKey: string;
  sessionPath: string;
  waitForUi: 'return' | 'keep_waiting';
  textDelta: string;
  thinkingDelta: string;
  lastStopReason?: string;
  lastErrorMessage?: string;
  toolCalls: Map<string, ToolCallSummary>;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  resolve: (result: PromptTurnResult) => void;
  reject: (err: Error) => void;
}

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

class RpcProtocolError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** 校验 HTTP Host 头必须指向回环地址（防 DNS Rebinding）。 */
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

/** 若携带浏览器 Origin 头，仅允许回环来源（防网页跨站请求）。 */
export function isAllowedOriginHeader(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  } catch {
    return false;
  }
}

/** 校验目标会话文件路径严格位于 sessionsRoot 之内且以 `.jsonl` 结尾（防目录穿越）。 */
export async function isWithinSessionsRoot(sessionPath: string, sessionsRoot: string): Promise<boolean> {
  if (!sessionPath || !sessionPath.toLowerCase().endsWith('.jsonl')) return false;
  const norm = async (p: string): Promise<string> => {
    try {
      return (await fs.promises.realpath(p)).toLowerCase();
    } catch {
      return path.resolve(p).toLowerCase();
    }
  };
  const root = await norm(sessionsRoot);
  const target = await norm(sessionPath);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

function normalizePathKey(p: string): string {
  return path.normalize(p).toLowerCase();
}

function clampWaitTimeout(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_WAIT_TIMEOUT_MS;
  return Math.max(MIN_WAIT_TIMEOUT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(n)));
}

function normalizeApprovalMode(raw: unknown, fallback: ApprovalMode = 'yolo'): ApprovalMode {
  return typeof raw === 'string' && VALID_APPROVAL_MODES.has(raw as ApprovalMode)
    ? (raw as ApprovalMode)
    : fallback;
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

function unwrapRpcResult(raw: unknown, fallbackMsg: string): RpcResponse {
  if (raw && typeof raw === 'object' && '__rpcError' in raw) {
    throw new Error(String((raw as { __rpcError?: unknown }).__rpcError || fallbackMsg));
  }
  const resp = raw as RpcResponse | undefined;
  if (!resp || typeof resp !== 'object') {
    throw new Error(fallbackMsg);
  }
  return resp;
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

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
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
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

export const MCP_TOOLS = [
  {
    name: 'omp_health',
    description: '检查运行中的 OMP-UI 状态、OMP 版本、在线会话与待审批弹窗数量。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'omp_list_workspaces',
    description: '列出 OMP-UI 已注册的工作空间目录及默认权限模式。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'omp_list_sessions',
    description: '列出历史与在线会话（标注 online 状态），可按工作目录 cwd 过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '可选：按工作目录过滤' },
        limit: { type: 'number', description: '可选：最多返回条数（默认 50，最大 200）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_open_session',
    description: '在 OMP-UI 中新建一个隔离会话（自动获取真实 .jsonl 路径）或唤起/续接已有会话。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionPath: { type: 'string', description: '可选：已有会话的 .jsonl 路径；留空则新建会话' },
        cwd: { type: 'string', description: '可选：工作目录绝对路径；留空默认取当前 Agent 配置的默认目录或首个已注册工作空间' },
        approvalMode: {
          type: 'string',
          enum: ['yolo', 'write', 'always-ask', 'always-ask-cached'],
          description: '可选：覆盖权限模式；省略或传入无效值时使用当前 Agent 配置的默认权限模式',
        },
        model: {
          type: 'string',
          description: '可选：覆盖模型（格式 provider/modelId）；省略或找不到指定模型时自动回退为当前 Agent 配置的默认模型',
        },
        restore: { type: 'boolean', description: '可选：是否使用 -r + RPC resume 续跑中断回合（不自动续跑子代理）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_send_prompt',
    description:
      '向 OMP-UI 发送提示词并在桌面端实时渲染执行过程。未传 sessionPath 时自动新建隔离会话；默认 wait=true 同步等待回合完成并返回精简摘要（避免撑爆调用方上下文）。',
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        message: { type: 'string', description: '要发送给 OMP 的任务指令' },
        sessionPath: { type: 'string', description: '可选：目标会话路径；省略则自动新建会话' },
        cwd: { type: 'string', description: '可选：工作目录绝对路径；留空默认取当前 Agent 配置的默认目录或首个已注册工作空间' },
        approvalMode: {
          type: 'string',
          enum: ['yolo', 'write', 'always-ask', 'always-ask-cached'],
          description: '可选：覆盖权限模式；省略或传入无效值时使用当前 Agent 配置的默认权限模式',
        },
        model: {
          type: 'string',
          description: '可选：覆盖模型（格式 provider/modelId）；省略或找不到指定模型时自动回退为当前 Agent 配置的默认模型',
        },
        wait: { type: 'boolean', description: '是否等待本回合结束（默认 true）' },
        timeoutMs: { type: 'number', description: '等待超时毫秒数（默认 600000，范围 1000..1800000）' },
        waitForUi: {
          type: 'string',
          enum: ['return', 'keep_waiting'],
          description: '遇到需要人工/外部确认的交互弹窗时：return（默认，立即返回 awaiting_ui 与待审批详情）或 keep_waiting',
        },
        verbose: { type: 'boolean', description: '为 true 时返回完整 thinking 原文、工具参数与全量 messages（默认 false）' },
        includeThinking: { type: 'boolean', description: '是否返回完整 thinking 原文' },
        includeMessages: { type: 'boolean', description: '是否返回全量 messages' },
        includeToolArgs: { type: 'boolean', description: '是否返回工具调用 args' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_steer',
    description: '在会话运行中途发送纠偏指令（当前工具结束后切换方向）。',
    inputSchema: {
      type: 'object',
      required: ['sessionPath', 'message'],
      properties: {
        sessionPath: { type: 'string', description: '目标会话路径' },
        message: { type: 'string', description: '纠偏内容' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_follow_up',
    description: '排队追加下一条消息（当前回合结束后自动继续执行）。',
    inputSchema: {
      type: 'object',
      required: ['sessionPath', 'message'],
      properties: {
        sessionPath: { type: 'string', description: '目标会话路径' },
        message: { type: 'string', description: '追加内容' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_abort',
    description: '中止指定会话当前正在进行的生成或工具执行。',
    inputSchema: {
      type: 'object',
      required: ['sessionPath'],
      properties: {
        sessionPath: { type: 'string', description: '目标会话路径' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_get_messages',
    description: '读取指定会话已落盘的历史消息（仅允许读取 OMP sessions 目录下的 .jsonl 文件）。',
    inputSchema: {
      type: 'object',
      required: ['sessionPath'],
      properties: {
        sessionPath: { type: 'string', description: '目标会话 .jsonl 绝对路径' },
        limit: { type: 'number', description: '可选：仅返回最后 N 条消息' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_list_pending_ui',
    description: '查询当前所有待应答的交互弹窗（工具确认 / 选择 / 表单输入），与桌面端/移动端实时同步。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionPath: { type: 'string', description: '可选：仅过滤指定会话的待应答请求' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_respond_ui',
    description: '应答指定的交互弹窗请求（经由 OmpBackendService first-wins 状态机，自动同步关闭桌面端/移动端弹窗）。',
    inputSchema: {
      type: 'object',
      required: ['sessionPath', 'id'],
      properties: {
        sessionPath: { type: 'string', description: '目标会话路径' },
        id: { type: 'string', description: '待应答请求 id' },
        confirmed: { type: 'boolean', description: 'confirm 类弹窗：是否批准' },
        value: { type: 'string', description: 'select/input/editor 类弹窗：输入或选中值' },
        values: { type: 'object', description: 'form 类弹窗：表单键值对象' },
        cancelled: { type: 'boolean', description: '是否取消该请求' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omp_release_session',
    description: '从 OMP-UI 进程池中释放指定会话对应的 omp 子进程。',
    inputSchema: {
      type: 'object',
      required: ['sessionPath'],
      properties: {
        sessionPath: { type: 'string', description: '目标会话路径' },
      },
      additionalProperties: false,
    },
  },
] as const;

export class AgentMcpBridge {
  private server: http.Server | null = null;
  private actualPort = 0;
  private turnWaiters = new Map<string, TurnWaiter[]>();
  /** 记录外部调用方在会话中显式覆写并成功生效的模型，避免续聊未传 model 时覆盖掉显式指定模型。 */
  private explicitSessionModels = new Map<string, string>();

  constructor(private readonly deps: AgentMcpBridgeDeps) {}

  isRunning(): boolean {
    return Boolean(this.server?.listening);
  }

  getPort(): number {
    return this.actualPort;
  }

  getMcpUrl(): string | undefined {
    return this.isRunning() && this.actualPort > 0 ? `http://${HOST_LOOPBACK}:${this.actualPort}/mcp` : undefined;
  }

  /** 当前活跃的回合 waiter 数量（用于诊断与断连清理单测）。 */
  activeWaiterCount(): number {
    let total = 0;
    for (const list of this.turnWaiters.values()) total += list.length;
    return total;
  }

  async start(port: number): Promise<number> {
    if (this.server?.listening && port !== 0 && this.actualPort === port) {
      return this.actualPort;
    }
    await this.stop();

    const srv = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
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

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        srv.removeListener('error', onErr);
        try {
          srv.close();
        } catch {
          /* noop */
        }
        reject(err);
      };
      srv.once('error', onErr);
      srv.listen(port, HOST_LOOPBACK, () => {
        srv.removeListener('error', onErr);
        const addr = srv.address();
        this.server = srv;
        this.actualPort = addr && typeof addr === 'object' ? addr.port : port;
        this.deps.log?.(`[mcp-bridge] listening on http://${HOST_LOOPBACK}:${this.actualPort}/mcp`);
        resolve();
      });
    });

    return this.actualPort;
  }

  async stop(): Promise<void> {
    for (const list of this.turnWaiters.values()) {
      for (const w of list) {
        this.settleReject(w, new Error('OMP-UI MCP bridge stopped'));
      }
    }
    this.turnWaiters.clear();
    this.explicitSessionModels.clear();

    const srv = this.server;
    this.server = null;
    this.actualPort = 0;
    if (!srv) return;

    try {
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
    } catch {
      /* noop */
    }
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  /** 由 main.ts pool.onFrame 转发（与 RemoteServer / 桌面端共享同一帧流）。 */
  handleFrame(sessionPath: string, frame: OmpFrame): void {
    const key = normalizePathKey(sessionPath);
    const list = this.turnWaiters.get(key);
    if (!list || list.length === 0) return;
    const active = list[0];
    if (!active) return;

    const f = frame as Record<string, unknown>;
    const type = typeof f.type === 'string' ? f.type : '';

    if (type === 'message_update') {
      const evt = f.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (evt?.type === 'text_delta' && typeof evt.delta === 'string') {
        active.textDelta += evt.delta;
      } else if (evt?.type === 'thinking_delta' && typeof evt.delta === 'string') {
        active.thinkingDelta += evt.delta;
      }
      return;
    }

    if (type === 'tool_execution_start') {
      const toolCallId = typeof f.toolCallId === 'string' ? f.toolCallId : '';
      const toolName =
        typeof f.toolName === 'string' ? f.toolName : typeof f.name === 'string' ? f.name : 'unknown';
      if (toolCallId) {
        active.toolCalls.set(toolCallId, { toolCallId, toolName, args: f.args });
      }
      return;
    }

    if (type === 'tool_execution_end') {
      const toolCallId = typeof f.toolCallId === 'string' ? f.toolCallId : '';
      if (toolCallId) {
        const prev = active.toolCalls.get(toolCallId);
        if (prev) {
          prev.isError = f.isError === true;
        } else {
          active.toolCalls.set(toolCallId, {
            toolCallId,
            toolName: typeof f.toolName === 'string' ? f.toolName : 'unknown',
            isError: f.isError === true,
          });
        }
      }
      return;
    }

    if (type === 'message_end') {
      const msg = f.message as AgentMessage | undefined;
      if (msg && msg.role === 'assistant') {
        if (typeof msg.stopReason === 'string') active.lastStopReason = msg.stopReason;
        if (typeof msg.errorMessage === 'string') active.lastErrorMessage = msg.errorMessage;
      }
      return;
    }

    if (type === 'extension_ui_request') {
      const method = typeof f.method === 'string' ? f.method : '';
      if (active.waitForUi === 'return' && INTERACTIVE_UI_METHODS.has(method)) {
        const snap = this.deps.backend.getStateSnapshot();
        const pending = snap.pendingUiRequests.filter(
          (p) => normalizePathKey(p.sessionPath) === key,
        );
        this.removeWaiter(active);
        this.settleResolve(active, {
          sessionPath: active.sessionPath,
          status: 'awaiting_ui',
          text: active.textDelta,
          thinking: active.thinkingDelta,
          thinkingChars: active.thinkingDelta.length,
          stopReason: active.lastStopReason,
          errorMessage: active.lastErrorMessage,
          toolCalls: [...active.toolCalls.values()],
          pendingRequests: pending.length > 0 ? pending : [frame],
          timedOut: false,
        });
      }
      return;
    }

    if (type === 'notice') {
      const level = typeof f.level === 'string' ? f.level : '';
      const message = typeof f.message === 'string' ? f.message : '';
      if (level === 'error' && message && !isToolMountNotice(message)) {
        this.removeWaiter(active);
        this.settleResolve(active, {
          sessionPath: active.sessionPath,
          status: 'error',
          text: active.textDelta,
          thinking: active.thinkingDelta,
          thinkingChars: active.thinkingDelta.length,
          stopReason: 'error',
          errorMessage: message,
          toolCalls: [...active.toolCalls.values()],
          timedOut: false,
        });
      }
      return;
    }

    if (type === 'agent_end') {
      if (f.isTerminal === false) return;
      this.removeWaiter(active);
      const messages = Array.isArray(f.messages) ? (f.messages as AgentMessage[]) : [];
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
      const stopReason = lastAssistant?.stopReason ?? active.lastStopReason;
      const errorMessage = lastAssistant?.errorMessage ?? active.lastErrorMessage;
      this.settleResolve(active, {
        sessionPath: active.sessionPath,
        status: stopReason === 'error' ? 'error' : 'completed',
        text: msgText || active.textDelta,
        thinking,
        thinkingChars: thinking.length,
        stopReason,
        errorMessage,
        usage: lastAssistant?.usage,
        toolCalls: [...active.toolCalls.values()],
        messages,
        timedOut: false,
      });
    }
  }

  /** 由 main.ts pool.onExit / onReplaced 转发，立即中止挂起 waiter。 */
  handleProcessExit(sessionPath: string, code: number | null): void {
    const key = normalizePathKey(sessionPath);
    this.explicitSessionModels.delete(key);
    const waiters = this.turnWaiters.get(key);
    if (!waiters || waiters.length === 0) return;
    this.turnWaiters.delete(key);
    for (const w of waiters) {
      this.settleReject(w, new Error(`omp process exited (code=${code ?? 'null'}) for session: ${sessionPath}`));
    }
  }

  // ---- HTTP 入口 ----

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      throw new HttpError(403, 'Forbidden Host header');
    }
    if (!isAllowedOriginHeader(req.headers.origin)) {
      throw new HttpError(403, 'Forbidden Origin header');
    }

    const url = new URL(req.url || '/', `http://${HOST_LOOPBACK}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'omp-ui-mcp',
        host: HOST_LOOPBACK,
        port: this.actualPort,
      });
      return;
    }

    // 所有业务端点强制校验 Bearer Token（使用本地控制桥独立 Agent 令牌表，与远程设备隔离）
    const authHeader = req.headers.authorization;
    const token =
      typeof authHeader === 'string' && /^Bearer\s+(.+)$/i.test(authHeader.trim())
        ? authHeader.trim().replace(/^Bearer\s+/i, '').trim()
        : '';
    if (!token) {
      throw new HttpError(401, 'Unauthorized: missing Bearer token');
    }
    const vr = await this.deps.auth.verifyBearerToken(token, HOST_LOOPBACK);
    if (!vr.ok) {
      throw new HttpError(401, `Unauthorized: ${vr.code}`);
    }
    const callerAgent = vr.agent;

    // 标准 Streamable HTTP MCP 端点（无状态模式）
    if (pathname === '/mcp') {
      if (method === 'GET') {
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return;
      }
      if (method === 'DELETE') {
        res.writeHead(200);
        res.end();
        return;
      }
      if (method !== 'POST') {
        throw new HttpError(405, 'Method Not Allowed');
      }
      await this.handleMcpPost(req, res, callerAgent);
      return;
    }

    // 薄 REST 快捷入口（与 MCP 共用同一工具分发器，方便脚本 / curl 直接调用）
    if (pathname.startsWith('/api/tools/') && method === 'POST') {
      const toolName = decodeURIComponent(pathname.slice('/api/tools/'.length));
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      const args = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
      const { ac, detach } = this.createDisconnectAbort(res);
      try {
        const result = await this.callTool(toolName, args, ac.signal, callerAgent);
        if (!res.destroyed) sendJson(res, 200, { ok: true, result });
      } finally {
        detach();
      }
      return;
    }

    throw new HttpError(404, `Unknown endpoint: ${method} ${pathname}`);
  }

  /**
   * 监听客户端提前断开连接：Node 16+ 在 body 读完后 req.close 已提前触发，
   * 必须监听 res.close（且 !res.writableEnded）才能捕获等待期间的对端断开。
   */
  private createDisconnectAbort(res: http.ServerResponse): { ac: AbortController; detach: () => void } {
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    if (res.destroyed && !res.writableEnded) ac.abort();
    res.on('close', onClose);
    return { ac, detach: () => res.removeListener('close', onClose) };
  }

  private async handleMcpPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    agent?: LocalBridgeAgentInfo,
  ): Promise<void> {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    const { ac, detach } = this.createDisconnectAbort(res);

    try {
      if (Array.isArray(body)) {
        const responses: unknown[] = [];
        for (const item of body) {
          const resp = await this.handleJsonRpcMessage(item, ac.signal, agent);
          if (resp !== null) responses.push(resp);
        }
        if (res.destroyed) return;
        if (responses.length === 0) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, responses);
        return;
      }

      const resp = await this.handleJsonRpcMessage(body, ac.signal, agent);
      if (res.destroyed) return;
      if (resp === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, resp);
    } finally {
      detach();
    }
  }

  private async handleJsonRpcMessage(
    raw: unknown,
    signal: AbortSignal,
    agent?: LocalBridgeAgentInfo,
  ): Promise<Record<string, unknown> | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const msg = raw as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    const hasId = 'id' in msg && msg.id !== undefined;
    const id = hasId ? (msg.id as string | number | null) : null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    if (msg.jsonrpc !== '2.0' || !method) {
      return hasId
        ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } }
        : null;
    }

    // 通知帧（无 id）：静默接受
    if (!hasId) {
      return null;
    }

    try {
      const result = await this.dispatchMcpMethod(method, msg.params, signal, agent);
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (err instanceof RpcProtocolError) {
        return { jsonrpc: '2.0', id, error: { code: err.code, message: err.message } };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  private async dispatchMcpMethod(
    method: string,
    params: unknown,
    signal: AbortSignal,
    agent?: LocalBridgeAgentInfo,
  ): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const p = params && typeof params === 'object' ? (params as { protocolVersion?: unknown }) : {};
        const clientVer = typeof p.protocolVersion === 'string' ? p.protocolVersion : '';
        const protocolVersion = SUPPORTED_MCP_VERSIONS.has(clientVer) ? clientVer : DEFAULT_MCP_VERSION;
        const info = this.deps.getInfo();
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'omp-ui', version: info.uiVersion },
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: MCP_TOOLS };
      case 'tools/call': {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          throw new RpcProtocolError(-32602, 'Invalid params: object expected');
        }
        const rec = params as { name?: unknown; arguments?: unknown };
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        if (!name) throw new RpcProtocolError(-32602, 'Invalid params: tool name is required');
        const args =
          rec.arguments && typeof rec.arguments === 'object' && !Array.isArray(rec.arguments)
            ? (rec.arguments as Record<string, unknown>)
            : {};
        try {
          const data = await this.callTool(name, args, signal, agent);
          return {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            isError: false,
          };
        } catch (err) {
          if (err instanceof RpcProtocolError) throw err;
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }],
            isError: true,
          };
        }
      }
      default:
        throw new RpcProtocolError(-32601, `Method not found: ${method}`);
    }
  }

  // ---- 统一工具分发（全部走 OmpBackendService） ----

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    agent?: LocalBridgeAgentInfo,
  ): Promise<unknown> {
    switch (name) {
      case 'omp_health': {
        const snap = this.deps.backend.getStateSnapshot();
        const info = this.deps.getInfo();
        return {
          ok: true,
          ...info,
          mcpUrl: this.getMcpUrl(),
          onlineSessions: snap.onlinePaths,
          pendingUiCount: snap.pendingUiRequests.length,
          ...(agent
            ? {
                agent: {
                  id: agent.id,
                  name: agent.name,
                  approvalMode: agent.approvalMode,
                  ...(agent.model ? { model: agent.model } : {}),
                  ...(agent.defaultCwd ? { defaultCwd: agent.defaultCwd } : {}),
                },
              }
            : {}),
        };
      }

      case 'omp_list_workspaces': {
        const res = await this.deps.backend.getWorkspaces();
        return {
          workspaces: res.file.workspaces.map((w) => ({
            id: w.id,
            cwd: w.cwd,
            displayName: w.displayName,
            approvalMode: w.approvalMode ?? 'yolo',
          })),
          staleCwds: res.staleCwds,
        };
      }

      case 'omp_list_sessions': {
        const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
        const rawLimit = typeof args.limit === 'number' ? args.limit : Number(args.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
        const list = (await this.deps.backend.invokeChannel(IPC.SessionList, [cwd], { isRemote: true })) as Array<{
          path: string;
          id: string;
          cwd: string;
          title: string;
          mtime: number;
        }>;
        const onlineSet = new Set(this.deps.backend.getStateSnapshot().onlinePaths.map(normalizePathKey));
        return {
          sessions: list.slice(0, limit).map((s) => ({
            ...s,
            online: onlineSet.has(normalizePathKey(s.path)),
          })),
          total: list.length,
        };
      }

      case 'omp_open_session': {
        const requested = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        const cwd = await this.resolveCwd(args.cwd, agent?.defaultCwd);
        const agentDefaultMode = normalizeApprovalMode(agent?.approvalMode, 'yolo');
        const approvalMode = normalizeApprovalMode(args.approvalMode, agentDefaultMode);
        const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
        const defaultModel = agent?.model?.trim() || undefined;
        const restore = args.restore === true;

        if (requested) {
          await this.assertAllowedSessionPath(requested);
          await this.ensureSessionOnline(requested, cwd, approvalMode, { restore });
          const modelOutcome = await this.applyModelWithFallback(requested, requestedModel, defaultModel);
          return {
            sessionPath: requested,
            cwd,
            approvalMode,
            resumed: true,
            ...(modelOutcome.appliedModel ? { model: modelOutcome.appliedModel } : {}),
            ...(modelOutcome.modelFallback ? { modelFallback: modelOutcome.modelFallback } : {}),
          };
        }
        const sessionPath = await this.createAndAdoptSession(cwd, approvalMode);
        const modelOutcome = await this.applyModelWithFallback(sessionPath, requestedModel, defaultModel);
        return {
          sessionPath,
          cwd,
          approvalMode,
          resumed: false,
          ...(modelOutcome.appliedModel ? { model: modelOutcome.appliedModel } : {}),
          ...(modelOutcome.modelFallback ? { modelFallback: modelOutcome.modelFallback } : {}),
        };
      }

      case 'omp_send_prompt': {
        const message = typeof args.message === 'string' ? args.message.trim() : '';
        if (!message) throw new Error('message is required');
        const cwd = await this.resolveCwd(args.cwd, agent?.defaultCwd);
        const agentDefaultMode = normalizeApprovalMode(agent?.approvalMode, 'yolo');
        const approvalMode = normalizeApprovalMode(args.approvalMode, agentDefaultMode);
        const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
        const defaultModel = agent?.model?.trim() || undefined;
        const wait = args.wait !== false;
        const timeoutMs = clampWaitTimeout(args.timeoutMs);
        const waitForUi = args.waitForUi === 'keep_waiting' ? 'keep_waiting' : 'return';
        const verbose = args.verbose === true;
        const includeThinking = verbose || args.includeThinking === true;
        const includeMessages = verbose || args.includeMessages === true;
        const includeToolArgs = verbose || args.includeToolArgs === true;

        let sessionPath = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        let modelOutcome: { appliedModel?: string; modelFallback?: string } = {};
        if (!sessionPath) {
          sessionPath = await this.createAndAdoptSession(cwd, approvalMode);
          modelOutcome = await this.applyModelWithFallback(sessionPath, requestedModel, defaultModel);
        } else {
          await this.assertAllowedSessionPath(sessionPath);
          const { wasOnline } = await this.ensureSessionOnline(sessionPath, cwd, approvalMode);
          if (requestedModel) {
            modelOutcome = await this.applyModelWithFallback(sessionPath, requestedModel, defaultModel);
          } else if (!wasOnline || !this.explicitSessionModels.has(normalizePathKey(sessionPath))) {
            modelOutcome = await this.applyModelWithFallback(sessionPath, undefined, defaultModel);
          }
        }

        const cmd: RpcCommand = { type: 'prompt', message };
        if (!wait) {
          const resp = unwrapRpcResult(
            await this.deps.backend.rpcSend(sessionPath, cmd, 30_000, { isRemote: true }),
            'prompt command failed',
          );
          if (!resp.success) throw new Error(resp.error || 'prompt command failed');
          return {
            sessionPath,
            status: 'dispatched',
            response: resp,
            ...(modelOutcome.appliedModel ? { model: modelOutcome.appliedModel } : {}),
            ...(modelOutcome.modelFallback ? { modelFallback: modelOutcome.modelFallback } : {}),
          };
        }

        const { waiter, promise } = this.registerTurnWaiter(sessionPath, timeoutMs, waitForUi);
        // 立刻挂载静默 catch，防止 send() 期间进程退出触发 UnhandledPromiseRejection
        promise.catch(() => undefined);

        const onAbort = () => {
          this.removeWaiter(waiter);
          this.settleReject(waiter, new Error('Caller disconnected while waiting for turn'));
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            throw new Error('Caller disconnected');
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
          const resp = unwrapRpcResult(
            await this.deps.backend.rpcSend(sessionPath, cmd, 30_000, { isRemote: true }),
            'prompt command failed',
          );
          if (!resp.success) {
            this.removeWaiter(waiter);
            throw new Error(resp.error || 'prompt command failed');
          }
          const rawResult = await promise;
          const formatted = this.formatPromptResult(rawResult, {
            includeThinking,
            includeMessages,
            includeToolArgs,
          });
          if (modelOutcome.appliedModel) formatted.model = modelOutcome.appliedModel;
          if (modelOutcome.modelFallback) formatted.modelFallback = modelOutcome.modelFallback;
          return formatted;
        } catch (err) {
          this.removeWaiter(waiter);
          throw err;
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
      }

      case 'omp_steer':
      case 'omp_follow_up': {
        const sessionPath = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        const message = typeof args.message === 'string' ? args.message.trim() : '';
        if (!sessionPath) throw new Error('sessionPath is required');
        if (!message) throw new Error('message is required');
        await this.assertAllowedSessionPath(sessionPath);
        const type = name === 'omp_steer' ? 'steer' : 'follow_up';
        const resp = unwrapRpcResult(
          await this.deps.backend.rpcSend(sessionPath, { type, message }, 30_000, { isRemote: true }),
          `${type} command failed`,
        );
        if (!resp.success) throw new Error(resp.error || `${type} command failed`);
        return { sessionPath, mode: type, ok: true };
      }

      case 'omp_abort': {
        const sessionPath = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        if (!sessionPath) throw new Error('sessionPath is required');
        await this.assertAllowedSessionPath(sessionPath);
        const resp = unwrapRpcResult(
          await this.deps.backend.rpcSend(sessionPath, { type: 'abort' }, 15_000, { isRemote: true }),
          'abort command failed',
        );
        return { sessionPath, ok: resp.success, error: resp.error };
      }

      case 'omp_get_messages': {
        const sessionPath = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        if (!sessionPath) throw new Error('sessionPath is required');
        const allowed = await isWithinSessionsRoot(sessionPath, this.deps.sessionsRootDir());
        if (!allowed) throw new Error('sessionPath must reside within the OMP sessions directory');
        const messages = (await this.deps.backend.invokeChannel(IPC.SessionMessages, [sessionPath], {
          isRemote: true,
        })) as unknown[];
        const rawLimit = typeof args.limit === 'number' ? args.limit : Number(args.limit);
        const sliced =
          Number.isFinite(rawLimit) && rawLimit > 0 ? messages.slice(-Math.floor(rawLimit)) : messages;
        return { sessionPath, messages: sliced, total: messages.length };
      }

      case 'omp_list_pending_ui': {
        const filterPath = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        const filterKey = filterPath ? normalizePathKey(filterPath) : '';
        const snap = this.deps.backend.getStateSnapshot();
        const requests = snap.pendingUiRequests.filter(
          (item) => !filterKey || normalizePathKey(item.sessionPath) === filterKey,
        );
        return { requests };
      }

      case 'omp_respond_ui': {
        const sessionPath = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!sessionPath) throw new Error('sessionPath is required');
        if (!id) throw new Error('id is required');
        await this.assertAllowedSessionPath(sessionPath);
        const cmd: ExtensionUIResponseCommand = {
          type: 'extension_ui_response',
          id,
          ...(typeof args.confirmed === 'boolean' ? { confirmed: args.confirmed } : {}),
          ...(typeof args.value === 'string' ? { value: args.value } : {}),
          ...(args.values && typeof args.values === 'object' ? { values: args.values as Record<string, unknown> } : {}),
          ...(typeof args.cancelled === 'boolean' ? { cancelled: args.cancelled } : {}),
        };
        const resp = await this.deps.backend.rpcSend(sessionPath, cmd, 15_000, { isRemote: true });
        return { sessionPath, id, response: resp };
      }

      case 'omp_release_session': {
        const sessionPath = typeof args.sessionPath === 'string' ? args.sessionPath.trim() : '';
        if (!sessionPath) throw new Error('sessionPath is required');
        await this.assertAllowedSessionPath(sessionPath);
        this.explicitSessionModels.delete(normalizePathKey(sessionPath));
        await this.deps.backend.invokeChannel(IPC.OmpRelease, [sessionPath], { isRemote: true });
        return { sessionPath, released: true };
      }

      default:
        throw new RpcProtocolError(-32602, `Unknown tool: ${name}`);
    }
  }

  // ---- 会话与 Waiter 辅助 ----

  /**
   * 解析工作目录：
   * 1. 若调用方显式传了 cwd，必须存在且为目录（防止传错路径误操作默认目录）；
   * 2. 若未传 cwd，优先使用当前 Agent 配置的 defaultCwd（若存在且为目录）；
   * 3. 否则回退到 OMP-UI 首个已注册工作空间。
   */
  private async resolveCwd(rawCwd: unknown, agentDefaultCwd?: string): Promise<string> {
    const explicit = typeof rawCwd === 'string' && rawCwd.trim() ? rawCwd.trim() : '';
    if (explicit) {
      return this.assertValidDirectory(explicit);
    }

    const agentDir = typeof agentDefaultCwd === 'string' && agentDefaultCwd.trim() ? agentDefaultCwd.trim() : '';
    if (agentDir) {
      try {
        return await this.assertValidDirectory(agentDir);
      } catch {
        this.deps.log?.(`[mcp-bridge] agent defaultCwd unavailable ("${agentDir}"), falling back to workspace`);
      }
    }

    const ws = await this.deps.backend.getWorkspaces();
    const fallback = ws.file.workspaces[0]?.cwd ?? '';
    if (!fallback) {
      throw new Error('cwd is required when no workspace is registered in OMP-UI');
    }
    return this.assertValidDirectory(fallback);
  }

  private async assertValidDirectory(candidate: string): Promise<string> {
    const resolved = path.resolve(candidate);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(resolved);
    } catch {
      throw new Error(`工作目录不存在: ${candidate}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`工作目录路径不是文件夹: ${candidate}`);
    }
    return resolved;
  }

  /** 校验 sessionPath 必须位于 OMP sessions 目录内（.jsonl），或为当前已在线会话（含 __new_ 临时键）。 */
  private async assertAllowedSessionPath(sessionPath: string): Promise<void> {
    const snap = this.deps.backend.getStateSnapshot();
    const key = normalizePathKey(sessionPath);
    if (snap.onlinePaths.some((p) => normalizePathKey(p) === key)) return;
    const allowed = await isWithinSessionsRoot(sessionPath, this.deps.sessionsRootDir());
    if (!allowed) {
      throw new Error('sessionPath must reside within the OMP sessions directory');
    }
  }

  private async createAndAdoptSession(
    cwd: string,
    approvalMode: ApprovalMode,
  ): Promise<string> {
    const tempKey = `__new_${randomUUID()}`;
    const created = await this.deps.backend.newSessionForCwd(tempKey, cwd, approvalMode);
    let activePath = created.sessionPath;

    try {
      const st = unwrapRpcResult(
        await this.deps.backend.rpcSend(activePath, { type: 'get_state' }, 10_000, { isRemote: true }),
        'get_state failed',
      );
      const sf = (st.data as { sessionFile?: unknown } | undefined)?.sessionFile;
      if (st.success && typeof sf === 'string' && sf && !sf.startsWith('__new_')) {
        this.deps.backend.renameKey(activePath, sf);
        activePath = sf;
      }
    } catch {
      /* get_state 失败时保留 tempKey */
    }

    return activePath;
  }

  private async ensureSessionOnline(
    sessionPath: string,
    cwd: string,
    approvalMode: ApprovalMode,
    opts?: Pick<AcquireOptions, 'restore'>,
  ): Promise<{ wasOnline: boolean }> {
    const snap = this.deps.backend.getStateSnapshot();
    const wasOnline = snap.onlinePaths.some((p) => normalizePathKey(p) === normalizePathKey(sessionPath));
    if (wasOnline && !opts?.restore) return { wasOnline: true };
    await this.deps.backend.acquireSession(sessionPath, cwd, approvalMode, opts);
    return { wasOnline };
  }

  private async trySetModel(sessionPath: string, modelSpec: string): Promise<{ ok: boolean; error?: string }> {
    const slash = modelSpec.indexOf('/');
    if (slash <= 0 || slash >= modelSpec.length - 1) {
      return { ok: false, error: `Invalid model format: ${modelSpec}` };
    }
    const provider = modelSpec.slice(0, slash).trim();
    const modelId = modelSpec.slice(slash + 1).trim();
    if (!provider || !modelId) {
      return { ok: false, error: `Invalid model format: ${modelSpec}` };
    }
    try {
      const resp = unwrapRpcResult(
        await this.deps.backend.rpcSend(sessionPath, { type: 'set_model', provider, modelId }, 15_000, {
          isRemote: true,
        }),
        'set_model failed',
      );
      if (!resp.success) {
        return { ok: false, error: resp.error || 'set_model failed' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 模型选择优先级：
   * 1. 外部指定了 requestedModel → 尝试切换；成功则记录该会话的显式覆写模型；
   * 2. 若 requestedModel 找不到/切换失败 → 自动回退到该 Agent 配置的 defaultModel（若有效）；
   * 3. 若外部未指定 → 若配置了 defaultModel 则切换为 defaultModel，否则沿用 OMP 默认模型。
   */
  private async applyModelWithFallback(
    sessionPath: string,
    requestedModel?: string,
    defaultModel?: string,
  ): Promise<{ appliedModel?: string; modelFallback?: string }> {
    const sessionKey = normalizePathKey(sessionPath);
    if (requestedModel) {
      const primary = await this.trySetModel(sessionPath, requestedModel);
      if (primary.ok) {
        this.explicitSessionModels.set(sessionKey, requestedModel);
        return { appliedModel: requestedModel };
      }
      this.explicitSessionModels.delete(sessionKey);
      if (defaultModel && defaultModel !== requestedModel) {
        const fallback = await this.trySetModel(sessionPath, defaultModel);
        if (fallback.ok) {
          this.deps.log?.(
            `[mcp-bridge] requested model "${requestedModel}" unavailable (${primary.error ?? 'not found'}), fell back to agent default "${defaultModel}"`,
          );
          return {
            appliedModel: defaultModel,
            modelFallback: `指定模型 "${requestedModel}" 不可用，已回退为默认模型 "${defaultModel}"`,
          };
        }
      }
      this.deps.log?.(
        `[mcp-bridge] requested model "${requestedModel}" unavailable (${primary.error ?? 'not found'}), using OMP default model`,
      );
      return {
        modelFallback: `指定模型 "${requestedModel}" 不可用，已回退为 OMP 默认模型`,
      };
    }

    if (defaultModel) {
      const defRes = await this.trySetModel(sessionPath, defaultModel);
      if (defRes.ok) {
        return { appliedModel: defaultModel };
      }
      this.deps.log?.(
        `[mcp-bridge] agent default model "${defaultModel}" unavailable (${defRes.error ?? 'not found'}), using OMP default model`,
      );
    }
    return {};
  }

  private formatPromptResult(
    raw: PromptTurnResult,
    opts: { includeThinking: boolean; includeMessages: boolean; includeToolArgs: boolean },
  ): PromptTurnResult {
    const toolCalls: ToolCallSummary[] = opts.includeToolArgs
      ? raw.toolCalls
      : raw.toolCalls.map(({ toolCallId, toolName, isError }) => ({ toolCallId, toolName, isError }));
    const out: PromptTurnResult = {
      sessionPath: raw.sessionPath,
      status: raw.status,
      text: raw.text,
      thinkingChars: raw.thinkingChars,
      stopReason: raw.stopReason,
      errorMessage: raw.errorMessage,
      usage: raw.usage,
      toolCalls,
      timedOut: raw.timedOut,
    };
    if (raw.pendingRequests) out.pendingRequests = raw.pendingRequests;
    if (opts.includeThinking) out.thinking = raw.thinking ?? '';
    if (opts.includeMessages) out.messages = raw.messages ?? [];
    return out;
  }

  private registerTurnWaiter(
    sessionPath: string,
    timeoutMs: number,
    waitForUi: 'return' | 'keep_waiting',
  ): { waiter: TurnWaiter; promise: Promise<PromptTurnResult> } {
    const sessionKey = normalizePathKey(sessionPath);
    const existing = this.turnWaiters.get(sessionKey);
    if (existing && existing.length > 0) {
      throw new Error(
        `Session already has an active wait=true turn (${sessionPath}); wait for it to finish or use omp_steer / omp_follow_up`,
      );
    }

    let resolveFn!: (result: PromptTurnResult) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<PromptTurnResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const waiter: TurnWaiter = {
      sessionKey,
      sessionPath,
      waitForUi,
      textDelta: '',
      thinkingDelta: '',
      toolCalls: new Map(),
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      settled: false,
      resolve: resolveFn,
      reject: rejectFn,
    };

    waiter.timer = setTimeout(() => {
      this.removeWaiter(waiter);
      this.settleResolve(waiter, {
        sessionPath: waiter.sessionPath,
        status: 'timeout',
        text: waiter.textDelta,
        thinking: waiter.thinkingDelta,
        thinkingChars: waiter.thinkingDelta.length,
        stopReason: waiter.lastStopReason,
        errorMessage: waiter.lastErrorMessage,
        toolCalls: [...waiter.toolCalls.values()],
        timedOut: true,
      });
    }, timeoutMs);

    const list = this.turnWaiters.get(sessionKey) ?? [];
    list.push(waiter);
    this.turnWaiters.set(sessionKey, list);
    return { waiter, promise };
  }

  private removeWaiter(waiter: TurnWaiter): void {
    clearTimeout(waiter.timer);
    const list = this.turnWaiters.get(waiter.sessionKey);
    if (!list) return;
    const idx = list.indexOf(waiter);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.turnWaiters.delete(waiter.sessionKey);
  }

  private settleResolve(waiter: TurnWaiter, result: PromptTurnResult): void {
    if (waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  private settleReject(waiter: TurnWaiter, err: Error): void {
    if (waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.reject(err);
  }
}
