/**
 * store.ts — zustand 全局状态。
 *
 * 渲染数据模型（依据 M1.0 实测事件序列）：
 * - ChatMessage 代表一条 user/assistant 消息；parts 是其 content[] 的 UI 形态。
 * - 流式渲染直接取 message_update.message.content[] 全量（omp 已累计），不必自己拼 delta。
 */

import { create } from 'zustand';
import type {
  AgentMessage,
  ContextUsage,
  ModelInfo,
  QueuedMessagesSnapshot,
  RpcSessionState,
  SlashCommand,
  ThinkingLevel,
  TodoPhase,
  TodoItem,
} from '../shared/rpc-types';
import type { SessionSummary, Workspace, WorkspacesFile, ApprovalMode, AcquireOptions, AppearanceConfig, HookFileConfig, CustomCssConfig, AutomationTask, SessionTailInfo } from '../shared/ipc-channels';
import { clampPanelWidth } from './utils/panel-width';
import type { RemoteStatusSnapshot } from '../shared/remote-types';
export type { SessionTailInfo } from '../shared/ipc-channels';
import type { SkillInfo } from '../shared/ipc-channels';
import { ompStat, exportDiagLines } from './diagnostics';
import { cwdKey, pathsEqual, modelKey } from './utils/path-key';
import { TEMP_KEY_PREFIX } from './utils/temp-session';
import {
  detectCrashInterrupt,
  lastUserTextFromChat,
  CRASH_INTERRUPT_TOAST,
  type CrashInterruptInfo,
} from './utils/crash-interrupt';
import { buildThemeCSS, getThemePreset } from './themes';
import { extractDiff, extractChangeSummary } from './components/DiffView';

export type PartKind = 'text' | 'thinking' | 'tool';

export interface ToolPart {
  kind: 'tool';
  toolCallId: string;
  toolName: string;
  status: 'running' | 'done' | 'error';
  args?: unknown;
  result?: unknown;
  /** 流式输出文本（omp 的 partialResult.content[] 里 type=text 的累积拼合）。 */
  partial?: string;
  /** omp 对该次工具调用的一句话意图（tool_execution_start.intent），语言不固定。
   *  task/hub/bash 都带；回答"在等什么"的直接信号。 */
  intent?: string;
}

/** 子智能体（omp `task` 工具派生的 agent 作业）在 UI 侧的状态快照。
 *  数据源：tool_execution_update|task 的 partialResult.details.progress[]（运行中，约 150ms 一帧）、
 *  async-result 消息的 details.jobs[] + content 内 <task-result> 标签（终态）。
 *  实测 progress 项有两套字段组合，resolvedModel/contextTokens/contextWindow 可能缺失 → 全部可选。 */
export interface SubagentJob {
  id: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  agent?: string;
  agentSource?: string;
  assignment?: string;
  /** 派发这批子智能体时的意图（取自所属 tool_execution_start.intent）。 */
  intent?: string;
  /** 首次在 UI 见到的时间（omp 的 durationMs 只在终态才有值，运行中恒为 0）。 */
  startedAt: number;
  durationMs?: number;
  resolvedModel?: string;
  modelRole?: string;
  toolCount?: number;
  tokens?: number;
  contextTokens?: number;
  contextWindow?: number;
  errorText?: string;
  /** 由 args.tasks[].name 猜出的占位条目。omp 会给撞名的 job 自动改名（实测 `CrossName-2`），
   *  故占位 id 未必是真 id —— 真实帧一到就转正，若真 id 是它的 `-N` 变体则淘汰。 */
  provisional?: boolean;
}

export interface TextPart {
  kind: 'text';
  text: string;
  /** 过程说明标记：该文本块与 toolCall 同处一条 assistant 消息（通常为中间计划/阶段结论/过渡旁白）。
   *  当系统设置「显示中间对话」关闭（showIntermediateText=false）时，此标记用于将其收进折叠块；
   *  开启时全部可见 text 按时间线直接展示。 */
  narration?: boolean;
}
export interface ThinkingPart { kind: 'thinking'; text: string; /** omp 19.4.1+：思考块耗时（ms） */ duration?: number; }

export type MessagePart = TextPart | ThinkingPart | ToolPart;

/** 已附加到对话的文件（发送时把绝对路径拼进 prompt，让 agent 用文件读取工具按需读取）。
 *  区分于普通文本：附件只持有路径引用，UI 以芯片展示，agent 真正读取由 omp 工具完成。 */
export interface Attachment {
  /** 文件绝对路径 */
  path: string;
  /** 文件名（basename） */
  name: string;
  /** 字节大小（可选，仅用于展示） */
  size?: number;
  /** 附件类型：image 走缩略图预览，file 走文件芯片。可选——渲染侧以 isImageFile(name) 为准，kind 仅作可选加速。 */
  kind?: 'file' | 'image';
}

/** 按扩展名判定文件是否为图片（用于附件缩略图分支）。覆盖常见位图与 svg。
 *  注意：gif/svg 虽为图片也按此判定，缩略图统一走 readImageAsDataUrl（不依赖浏览器原生 <img> file://）。 */
export function isImageFile(name: string): boolean {
  const e = (name || '').toLowerCase().split('.').pop() || '';
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(e);
}

/**
 * 从 UI 请求里提取工具名，作为"始终允许"缓存的 key。
 * omp 的 confirm 请求把工具名 + 命令塞在 title 里（用 \n 分隔），工具名是第一行。
 * 无法解析时返回 null（此时不启用自动放行）。
 */
export function toolNameOf(req: UiRequest): string | null {
  // 优先读结构化字段：部分 confirm 请求在 raw 上直接带 tool / toolName 字段
  const raw = req.raw as { tool?: unknown; toolName?: unknown } | undefined;
  if (raw) {
    if (typeof raw.tool === 'string' && raw.tool.trim()) return raw.tool.trim();
    if (typeof raw.toolName === 'string' && raw.toolName.trim()) return raw.toolName.trim();
  }
  // 回退：omp 把工具名 + 命令塞进 title 首行（\n 分隔），首行即工具名。
  // 该解析较脆弱（依赖文案格式），仅作为结构化字段缺失时的兜底。
  const text = req.title ?? req.message ?? '';
  const firstLine = text.split('\n')[0]?.trim();
  return firstLine ? firstLine : null;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | string;
  /** 墙钟时间（epoch ms）：user=本地发送时刻；assistant=omp 该次模型请求的开始时刻
   *  （JSONL 实测 timestamp 字段，历史回放可重建）。回合「开始→结束·总用时」时间线据此计算。 */
  timestamp?: number;
  parts: MessagePart[];
  streaming?: boolean;
  /** 用量：totalTokens 是**该次请求的上下文总量**（input+cacheRead+output，不可跨请求累加）；
   *  outputTokens/reasoningTokens 是本次生成量（可跨请求求和，回合摘要行用）；duration 为该请求耗时。 */
  usage?: {
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    duration?: number;
  };
  /** stopReason==='error' 时的错误信息（模型 404/限流等） */
  error?: string;
  /** true=该用户消息来自 steer（引导），UI 用 distinct 样式 + 标记渲染 */
  steered?: boolean;
  /** true=该用户消息来自 follow_up（排队），UI 用 distinct 样式 + 标记渲染 */
  queued?: boolean;
  /** 随消息附带的文件（历史消息中点击可在系统应用/文件管理器打开） */
  attachments?: Attachment[];
  /** 本地输入框乐观插入后尚未收到 omp 回显的标记；命中一次即消费，避免重复且允许后续相同文本（如多次「你好」）正常入列。 */
  awaitingEcho?: boolean;
  /** message_start(user) 已匹配/新建该气泡、正等待配对的 message_end(user) 收尾的标记。 */
  echoPendingEnd?: boolean;
}

export interface UiRequest {
  id: string;
  method: string;
  title?: string;
  message?: string;
  prompt?: string;
  options?: Array<string | { value: string; label?: string; description?: string }>;
  defaultValue?: string;
  placeholder?: string;
  url?: string;
  launchUrl?: string;
  text?: string;
  level?: string;
  targetId?: string;
  /** omp 18.18+: input 密码遮罩 */
  secret?: boolean;
  /** omp 19.0+: select 初始高亮/已勾选索引与标记符号 */
  initialIndex?: number;
  selectionMarker?: string;
  checkedIndices?: number[];
  markableCount?: number;
  /** omp 19.5.1+: select 审阅确认态（approval: true）及选项详情（上游为 { description?: string }[]） */
  approval?: boolean;
  optionDetails?: Array<string | { description?: string }>;
  /** omp 19.1.0+: ask 原生 HTML 表单源码与超时（ms） */
  html?: string;
  timeout?: number;
  /** UI 请求来源的会话 path（多进程：应答时路由回该会话进程） */
  sessionPath?: string;
  raw: unknown;
}

/** 历史会话原模型不可恢复时的弹窗上下文（omp 18.6.3+） */
export interface ModelRestorePrompt {
  sessionPath: string;
  cwd: string;
  approvalMode: ApprovalMode;
  missingModel: string;
  restore?: boolean;
}

/** `/btw` 旁路问答浮层状态（omp 18.4+ / 18.13+） */
export interface BtwPanelState {
  open: boolean;
  sessionPath: string;
  question: string;
  answer: string;
  streaming: boolean;
  topicId?: string;
}

/** 从 acquire 报错中解析 `Could not restore model <provider/id>`（omp 18.6.3+）。 */
export function parseModelRestoreError(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = /Could not restore model\s+([^\s\r\n"'`]+)/i.exec(msg);
  return m?.[1] ?? null;
}

/** 某会话绑定的 omp 进程状态（多进程池：每会话一进程） */
export interface ProcState {
  status: 'spawning' | 'online' | 'offline' | 'evicted';
  isStreaming: boolean;
  isAborting: boolean;
  /** 流式看门狗：该会话最近一次收到 omp 帧的时间（ms epoch）。
   *  背景（实证 session 01a02a7c）：omp 工具执行无超时，eval 挂死 9h38m 期间不发任何帧，
   *  isStreaming 永远 true、UI 永远"生成中"。看门狗据此判定疑似卡死。 */
  lastFrameAt?: number;
  /** 流式看门狗：判定卡死的起始时间（=触发时距最后帧已超阈值的时刻标记）。
   *  任意新帧到达即清除（applyAgentEvent 统一写 undefined）；仅提示，不自动中断。 */
  stuckSince?: number;
  /** 流式看门狗（0.5.21）：get_state 对账**连续失败**计数（超时/异常）。
   *  成功对账或任意新帧到达时归零；连续达阈（RECON_MAX_FAILS）→ 判定进程失联并清理。
   *  背景（实证 01a0cc6c）：exit 事件丢失后 reconcileStreamingState 每 30s 静默失败一次，
   *  无限循环 25h——失败必须被计数并最终收敛到清理动作。 */
  reconFailCount?: number;
}

/** toast 的可选动作（目前只有「重发上一条」）与常驻开关。
 *  0.5.39：崩溃中断的红色 toast 必须 sticky——5 秒自动消失用户根本来不及点按钮。 */
export interface ToastOptions {
  action?: 'resend';
  sessionPath?: string;
  sticky?: boolean;
}

export interface ToastItem {
  id: number;
  text: string;
  level: string;
  action?: 'resend';
  sessionPath?: string;
  sticky?: boolean;
}

interface AppState {
  ready: boolean;
  ompExited: number | null | false;
  isStreaming: boolean;
  /** 用户已点停止、正在等 omp 响应 abort（防止重复点击） */
  isAborting: boolean;
  /** 正在新建会话（spawn 在途）。InputBox 据此冻结输入——2026-09-14 修复 P0-2 双保险：
   *  即使指针切换存在遗漏的时序分支，也不会在新建期间把消息投给旧会话。 */
  creatingSession: boolean;
  messages: ChatMessage[];
  /** per-session 消息缓冲：sessionPath -> ChatMessage[]。
   *  每会话一进程，帧带 __sessionPath 路由到对应缓冲槽，UI 显示 currentSessionPath 的槽。 */
  sessionsMap: Record<string, ChatMessage[]>;
  /** 已通过读盘（loadSessionMessages）或本地新建（resetChat）完整水合过的会话集合。
   *  仅收到后台实时帧而建立的 sessionsMap 槽位不在此集合中，切入时仍可触发一次读盘补齐旧历史。 */
  hydratedSessions: Record<string, true>;
  /** per-session 进程状态：每个会话的 omp 进程在线/流式/中止状态。
   *  全局 isStreaming/isAborting 派生自 currentSessionPath 对应的 ProcState。 */
  procStateMap: Record<string, ProcState>;
  model?: ModelInfo;
  thinkingLevel?: ThinkingLevel;
  /** omp 19.x get_state.thinkingLevels：当前模型真实支持的思考选择器档位 */
  availableThinkingLevels?: ThinkingLevel[];
  contextUsage?: ContextUsage;
  /** omp 18.2.1+ get_state：生成吞吐（tok/s），状态栏展示用 */
  tokensPerSecond?: number;
  /** omp 18.6+ / 19.0+ get_state：Fast/Slow 模式与用量限额状态 */
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  slowModeSupported?: boolean;
  slowModeEnabled?: boolean;
  usageLimit?: { stage?: string; resetAt?: string; [k: string]: unknown };
  /** omp 18.4+ / 18.10+：各会话原生排队消息（steering / followUp） */
  queuedMessagesMap: Record<string, QueuedMessagesSnapshot>;
  setQueuedMessages(sessionPath: string, q: QueuedMessagesSnapshot): void;
  /** omp 18.6.3+：历史会话原模型不可恢复时的替代模型选择弹窗 */
  modelRestorePrompt: ModelRestorePrompt | null;
  setModelRestorePrompt(p: ModelRestorePrompt | null): void;
  /** omp 18.4+ / 18.13+：`/btw` 旁路问答浮层状态 */
  btwPanel: BtwPanelState | null;
  setBtwPanel(p: BtwPanelState | null): void;
  sessionId?: string;
  slashCommands: SlashCommand[];
  /** 已安装技能（技能页网格）：来自主进程扫描（含已停用项），enabled 反映 config.yml */
  skills: SkillInfo[];
  sessions: SessionSummary[];
  /** 会话显示名覆盖层（host 侧，不依赖 omp 写盘）：sessionPath -> 用户自定义名。
   *  持久化到 workspaces.json，UI 优先用覆盖名显示；与"项目重命名"同思路（覆盖层，不改 JSONL 本身）。 */
  sessionNames: Record<string, string>;
  currentSessionPath?: string;
  uiQueue: UiRequest[]; // extension_ui_request 待应答队列（单队列顺序展示）
  /** per-session 工具级"始终允许"缓存：key = `${sessionPath}::${toolName.toLowerCase()}`，命中即自动放行。
   *  仅 confirm 类请求生效；值恒为 true（拒绝不缓存，避免误伤）。见 handleUiRequest 自动放行逻辑。 */
  permAllow: Record<string, boolean>;
  stderrTail: string[];

  // M4: 增强状态
  todoPhases: TodoPhase[];
  /** 右栏"子智能体"面板数据：omp `task` 工具派生的后台 agent 作业。
   *  只收 task 型（不含 bash 型后台 job）；由 tool_execution_update / async-result 累积，
   *  单调合并（终态不被运行态覆盖）。切会话或新建会话时清空。 */
  subagents: SubagentJob[];
  /** subagents 最后一次被 omp 帧刷新的时间（Date.now()）。主 agent 空闲时 omp 不再推子智能体
   *  进度，面板据此提示数据滞后，避免"运行中"数字被误读。 */
  subagentsAt: number;
  isCompacting: boolean;
  isRetrying: boolean;
  retryInfo: string;
  /** `isRetrying` 归属的会话 path（null = 没有进行中的重试气泡）。见 RETRY_WORK_FRAME_TYPES 注释。 */
  retrySessionPath: string | null;
  /** 最近一次 `auto_retry_start` 的时间戳（兜底过期判定用，0=无）。 */
  retryStartedAt: number;
  compactionInfo: string;
  sessionStats?: { totalTokens?: number; totalCost?: number; messageCount?: number };
  /** 右栏 Diff 面板内容：从 tool_execution_end 结果中提取的 unified diff 列表。 */
  diffs: Array<{ toolName: string; diff: string }>;
  /** 右栏标签：off|files|diff|todo|jobs|preview */
  rightPanel: 'off' | 'files' | 'todo' | 'diff' | 'jobs' | 'preview';
  /** 预览面板当前展示的文件路径（可为相对路径，配合 previewBaseDir 解析） */
  previewPath: string | null;
  /** 解析相对 previewPath 时的工作目录基准 */
  previewBaseDir: string | null;
  setPreviewPath(p: string | null, baseDir?: string | null): void;
  /** 右栏宽度（px）：可由分隔条拖拽调整，持久化到 localStorage */
  rightPanelWidth: number;
  setRightPanelWidth(w: number): void;
  /** 主工作区视图：chat=对话，skills=技能/插件面板，automation=定时任务面板 */
  mainView: 'chat' | 'skills' | 'automation';
  setMainView(v: 'chat' | 'skills' | 'automation'): void;

  // ---- 定时任务（automations）----
  /** 任务列表（主进程 automations.json 的 tasks，触发/扣账后由事件刷新） */
  automations: AutomationTask[];
  setAutomations(tasks: AutomationTask[]): void;

  // ---- 配置页 ----
  /** 配置页是否打开（全屏 overlay） */
  settingsOpen: boolean;
  /** 配置页左侧当前选中标签 */
  settingsTab: 'system' | 'agent' | 'context' | 'model' | 'wecom' | 'feishu' | 'local-bridge' | 'remote';
  setSettingsOpen(v: boolean): void;
  setSettingsTab(tab: 'system' | 'agent' | 'context' | 'model' | 'wecom' | 'feishu' | 'local-bridge' | 'remote'): void;
  /** 远程访问状态（桌面端状态栏徽标 & 设置页共享） */
  remoteStatus: RemoteStatusSnapshot | null;
  /** workpaces.json 乐观并发版本号 */
  workspacesVersion?: number;
  /** 模型启用白名单（key = `${provider}/${modelId}`）。
   *  undefined/空 = 未配置 → ModelPicker 显示全部；非空 = 只显示白名单内的。 */
  enabledModels?: string[];
  /** 整体替换白名单并持久化 */
  setEnabledModels(list: string[] | undefined): void;
  /** 勾/取消勾一个模型（allKeys = 当前全部模型 key，用于"首次取消勾选"时把白名单初始化为全集再剔除） */
  toggleEnabledModel(key: string, allKeys: string[]): void;

  // ---- 系统提示词 / 外观 ----
  /** 系统提示词：新建会话时注入。改了即持久化。 */
  systemPrompt?: string;
  setSystemPrompt(v: string): void;

  // ---- 输入行为 ----
  /** 输入框 Enter 默认行为（系统配置 → 输入行为）：
   *  - 'guide'（默认）= 引导（steer）：生成中途按 Enter → mid-run 介入，当前 tool 完成后立即按新方向继续
   *    （OMP 源码注释：\`Delivered after current tool execution, skips remaining tools.\`）。
   *  - 'queue'         = 排队（follow_up）：等当前 agent turn 跑完再处理，不打断当前 tool/t。
   *  Ctrl+Enter 自动取反，Shift+Enter 换行。 */
  inputBehavior: 'queue' | 'guide';
  setInputBehavior(v: 'queue' | 'guide'): void;
  /** omp 19.0.0+：是否注入 PI_INTENT_TRACING=1 开启工具调用意图追踪（默认关闭以省 token） */
  intentTracing: boolean;
  setIntentTracing(v: boolean): void;
  /** 是否在正文直接展示智能体调用工具前的中间对话（true=显示中间对话，false=折叠中间对话）。 */
  showIntermediateText: boolean;
  setShowIntermediateText(v: boolean): void;
  /** 外观（系统风格）配置。改了即持久化并实时应用。 */
  appearance?: AppearanceConfig;
  setAppearance(v: AppearanceConfig): void;
  /** 钩子（Hooks）配置：导入的 .ts 钩子文件列表 + 启用状态。改了即持久化。 */
  hooks?: HookFileConfig[];
  setHooks(v: HookFileConfig[]): void;

  setReady(v: boolean): void;
  setOmpExited(code: number | null): void;
  setStreaming(v: boolean): void;
  setAborting(v: boolean): void;
  setState(partial: Partial<AppState>): void;
  pushStderr(line: string): void;

  // message / event 处理
  applyAgentEvent(frame: Record<string, unknown>): void;
  enqueueUi(req: UiRequest): void;
  dequeueUi(id: string): void;
  /** 写入/读取 per-session 工具级"始终允许"缓存（自动放行用） */
  setPermAllow(sessionPath: string, toolName: string): void;
  isPermAllowed(sessionPath: string, toolName: string): boolean;

  setSessions(list: SessionSummary[]): void;
  /** 乐观插入临时会话占位（__new_ 开头）：新会话首条消息 agent_end 才落盘 .jsonl，
   *  在此之前先在侧栏显示占位条目，避免"等 LLM 回复完才出现"。 */
  upsertSessionPlaceholder(path: string, cwd: string): void;
  setSkills(list: SkillInfo[]): void;
  setCurrentSessionPath(p?: string): void;

  // M5: 工作空间
  workspaces: Workspace[];
  /** 归档区（收起在侧栏底部，默认折叠） */
  archived: Workspace[];
  currentWorkspaceId: string | null;
  /** 工作空间持久化是否已从主进程加载完成（避免渲染前闪烁） */
  workspacesLoaded: boolean;
  /** 用户主动彻底删除过的 cwd（小写形式）。启动补全时跳过这些路径，避免"删了又复活"。 */
  removedCwds: string[];
  /** 全局兜底模型：新会话（lastModelMap 无记录）进程拉起时按此恢复。
   *  会话自身的选择以 lastModelMap 为准（会话间隔离）。 */
  lastModel?: { provider: string; id: string; name?: string };
  /** 各会话用户最后选中的模型（key = sessionPath）。会话间互相隔离，
   *  B 会话切模型不影响 A 会话。持久化到 workspaces.json。 */
  lastModelMap: Record<string, { provider: string; id: string; name?: string }>;
  /** 侧栏状态点「有结果未查看」：后台会话 agent_end 时打标，选中查看后清除。
   *  运行时态，不持久化（重启后从干净状态开始）。 */
  unreadSessions: Record<string, boolean>;
  /** 侧栏状态点「出错」：后台会话 message_end 带 stopReason==='error' 时记录错误文本。
   *  运行时态，不持久化；选中查看后清除。 */
  sessionErrors: Record<string, string>;
  /** omp 子进程**实际** cwd（来自主进程 OmpCwd 事件）。
   *  这是"是否需要 restart"的唯一可信来源——别用 currentWorkspace() 推断（启动时序错位）。 */
  ompCwd: string | null;
  /** 一次性输入回填文本：非空时 InputBox 消费一次后自动置空。
   *  典型场景：分叉（branch）后 selectedText 回填到输入框让用户编辑后重发。 */
  draftInput?: string;
  setDraftInput(v: string): void;
  /** 每会话输入草稿（未发送的文本 + 待发附件，key = sessionPath）。**会话间互相隔离**：
   *  A 会话打到一半的文字切到 B 不会被带过去，切回 A 原样还在（2026-10-25 修复）。
   *  运行时态，不持久化（重启后从空草稿开始；tempKey 的草稿在迁移/丢弃时同步清理）。 */
  composerDrafts: Record<string, { text: string; attachments: Attachment[] }>;
  /** 写某会话草稿文本。sessionPath 必须显式传（调用点持有快照，禁内部重读指针）。 */
  setComposerText(sessionPath: string, text: string): void;
  /** 写某会话待发附件。 */
  setComposerAttachments(sessionPath: string, attachments: Attachment[]): void;
  /** 清空某会话草稿（发送成功 / 丢弃 temp 会话 / 删除会话时调用）。 */
  clearComposerDraft(sessionPath: string): void;
  /** tempKey→realPath 迁移时草稿跟随迁移（同 sessionNames 语义）。 */
  migrateComposerDraft(from: string, to: string): void;
  /** 各会话**进程实际**的模型快照（key = sessionPath）：切会话时立即回显该会话自己的模型，
   *  不再出现「先显示上一个会话的模型 / 空白」再被 refreshState 纠正的串台观感。
   *  运行时态，权威记录仍是 lastModelMap（持久化）。 */
  sessionModels: Record<string, { provider: string; id: string; name?: string }>;
  /** 写某会话的进程模型快照（展示层缓存，不持久化）。 */
  setSessionModel(sessionPath: string, m: { provider: string; id: string; name?: string }): void;
  /** tempKey（`__new_…`）→ omp 进程自报的真实 sessionFile（`get_state.sessionFile`）。
   *
   *  探针实证（omp 18.3.2，2026-10-25）：进程 ready 后 `get_state` 立刻返回真实
   *  `sessionFile`/`sessionId`，但磁盘 .jsonl 要等**首条消息**才创建。这是 tempKey 与
   *  真实会话之间唯一可靠的绑定，解决三个连带故障：
   *   ① 侧栏去重——不能同时显示「假占位 `__new_x`」和「它自己的真文件」两条；
   *   ② 迁移不必靠扫盘猜（进程已死时扫盘候选并不可靠，会认领错会话）；
   *   ③ 进程被 LRU 淘汰后重新拉起能 `-r` 续接到自己的文件，而不是裂出第二个 .jsonl。
   *  运行时态，不持久化（tempKey 本身重启即失效）。 */
  tempRealPath: Record<string, string>;
  /** 记录 tempKey → 真实 sessionFile 绑定（幂等；realPath 为空/仍是 tempKey 时忽略）。 */
  bindTempRealPath(tempKey: string, realPath: string): void;
  /** tempKey → 真实 path 迁移后，绑定跟着换 key（或清掉）。 */
  migrateTempRealPath(from: string, to: string): void;
  /** 丢弃 temp 会话时解除绑定（否则它绑定的真实条目会被永久隐藏）。 */
  unbindTempRealPath(tempKey: string): void;
  /** 刚迁移到「扫盘结果里还没有」的真实 path：短时保留侧栏条目，避免条目闪没。
   *  值 = 过期时间戳；过期后交给扫盘结果决定，防陈旧条目永久滞留。 */
  pendingLocalSessions: Record<string, number>;
  markPendingLocalSession(path: string, ttlMs?: number): void;
  /** 已删除会话的"墓碑"（path → 过期时间戳）。删除后立即扫盘可能又把旧条目扫回来
   *  （文件删除是异步的 / 进程退出前 flush），表现为"右键删了但条目还在"。
   *  在过期前，扫盘结果里出现这些 path 一律忽略。运行时态，不持久化。 */
  suppressedSessions: Record<string, number>;
  /** 给某 path 立墓碑（默认 5 分钟；期间 setSessions 忽略它）。 */
  suppressSession(path: string, ttlMs?: number): void;
  /** 新建后**从未提交过消息**的会话（key = 当前 key，spawn 后立刻变成真实 sessionFile）。
   *  两个用途：
   *   ① 侧栏条目在扫盘看到该文件之前一直保留（omo 要等首条消息才创建 .jsonl）；
   *   ② 用户走开时判断"这是个空的新会话"→ 丢弃（连同磁盘上可能已创建的空文件）。
   *  提交首条消息成功后 commitSession 移除；丢弃时一并清掉。运行时态，不持久化。 */
  uncommittedSessions: Record<string, true>;
  markUncommitted(path: string): void;
  /** 提交过消息 → 不再算"空的新会话"。 */
  commitSession(path: string): void;
  /** key 变化时迁移该标记。 */
  migrateUncommitted(from: string, to: string): void;
  setWorkspacesFile(file: WorkspacesFile): void;
  setCurrentWorkspaceId(id: string | null): void;
  /** 记录 omp 实际 cwd（主进程 OmpCwd 事件推过来） */
  setOmpCwd(cwd: string | null): void;
  /** 记录某会话用户选的 model：写 lastModelMap[sessionPath]（会话隔离）+ 全局 lastModel 兜底，
   *  同时触发持久化。sessionPath 必须显式传入（调用点持有快照，禁内部重读指针）。 */
  setLastModelForSession(sessionPath: string, m: { provider: string; id: string; name?: string }): void;
  /** 只写 lastModelMap[sessionPath]，**不动**全局 lastModel 兜底。
   *  用途：自动化任务 spawn 前预播种任务指定模型——否则新会话无 map 记录，
   *  onReady 的 restoreSessionModel 会回退全局 lastModel 把任务模型覆盖掉（2026-09-23 hy3 串模型）。 */
  seedSessionModel(sessionPath: string, m: { provider: string; id: string; name?: string }): void;
  /** tempKey→realPath 迁移时同步迁移该会话的模型记录（同 sessionNames 的迁移语义）。 */
  migrateLastModelKey(from: string, to: string): void;
  /** 删除会话时清理其模型记录，防 workspaces.json 无限膨胀。 */
  removeLastModelKey(sessionPath: string): void;
  /** 清除某会话的侧栏状态点标记（选中查看 / 删除会话时调用）。 */
  clearSessionStatus(sessionPath: string): void;
  /** 标记某会话出错（红点 + sessionErrors）：omp 18.2.1+ 写盘失败等致命 error notice 用（§2.3）。 */
  markSessionError(sessionPath: string, message: string): void;
  /** tempKey→realPath 迁移时同步迁移侧栏状态点标记（同 migrateLastModelKey 语义）。 */
  migrateSessionStatus(from: string, to: string): void;
  /** 新增/更新工作空间。**不改变当前选中** —— 「发现/更新一个工作区」与「聚焦它」是两件事
   *  （2026-09-12 幽灵工作区事故：reconcile 自动补全会走到这里，隐式切换会劫持用户的当前焦点）。
   *  需要聚焦请显式调 setCurrentWorkspaceId（用户主动入口 onAddWorkspace 已补）。 */
  upsertWorkspace(ws: Workspace): void;
  /** 归档：从任务区移到归档区（保留 cwd/displayName） */
  archiveWorkspace(id: string): void;
  /** 恢复：从归档区移回任务区 */
  restoreWorkspace(id: string): void;
  /** 彻底删除归档项：从归档区移除，并记录 cwd 到 removedCwds（防自动补全复活） */
  deleteArchivedWorkspace(id: string): void;
  renameWorkspace(id: string, displayName: string): void;
  /** 会话重命名（host 侧覆盖层，不依赖 omp 写盘）：写入 sessionNames 并持久化。 */
  renameSession(path: string, name: string): void;
  toggleWorkspaceCollapsed(id: string): void;
  /** 设置某工作空间的 omp 权限模式（同时持久化到 workspaces.json） */
  setWorkspaceApprovalMode(id: string, mode: ApprovalMode): void;
  /** 读取当前工作空间对象（无 currentId 时返回 null） */
  currentWorkspace(): Workspace | null;
  /** 把当前状态写回主进程（防抖由调用方处理） */
  persistWorkspaces(): void;

  // 会话消息：per-session 缓冲
  /** 从磁盘读某会话历史并缓冲 */
  loadSessionMessages(path: string, opts?: { force?: boolean }): void;
  /** 往当前显示会话追加一条 user 消息（onSend 用），返回新建气泡 id。opts.steered=true 标记为 steer（改写方向）。 */
  /** 追加用户消息气泡。sessionPath 显式传入（2026-09-14 修复：内部重读 currentSessionPath
   *  会与 onSend 持有的快照失配——两次 await 之间指针切换会让气泡与 prompt 进不同会话）。 */
  appendUserMessage(text: string, opts?: { steered?: boolean; queued?: boolean; attachments?: Attachment[] }, sessionPath?: string): string;
  /** RPC 发送失败时回滚仍未回显（awaitingEcho）的乐观用户气泡，同步更新 sessionsMap 与 messages。 */
  removePendingUserMessage(sessionPath: string, id: string): void;
  /** 本地斜杠命令等不触发 agent 回合（agentInvoked=false）时清除待回显标记（保留气泡）。 */
  clearUserMessageAwaitingEcho(sessionPath: string, id: string): void;
  /** 进程权威退出/失联时清空残留的 awaitingEcho 与 echoPendingEnd，解除水合与 FIFO 阻塞。 */
  clearPendingEchoes(sessionPath: string, opts?: { onlyPendingEnd?: boolean }): void;
  /** abort_and_restore_queue 成功退回草稿时，按实际退回文本精确移除对应的未回显排队/引导气泡。 */
  removeRestoredQueuedMessages(sessionPath: string, restoredTexts: string[], opts?: { splitMergedText?: boolean }): void;
  resetChat(): void;
  // 进程池状态
  /** 部分更新某会话的进程状态（合并写入） */
  setProcState(sessionPath: string, partial: Partial<ProcState>): void;
  /** 确保某会话的 omp 进程在线：已在线直接返回 true；否则按需懒拉起（静默失败返回 false）。
   *  用于"仅浏览历史不拉起进程"后，需要进程能力（输入/模型列表/思考档位等）时再拉起。 */
  ensureOnline(sessionPath: string, opts?: AcquireOptions): Promise<boolean>;

  /** omp 进程崩溃导致上一轮中断的会话（运行时态，key=sessionPath）。
   *  0.5.40：侧栏红点 / 右下角红色 toast「重发上一条」的数据源；用户重发或发新消息后清除。 */
  crashInterrupted: Record<string, CrashInterruptInfo>;
  /** 用户手动关掉过崩溃 toast 的会话（运行时态，key=sessionPath，value=关闭时刻）。
   *  只抑制「再次弹 toast」，红点仍在；防止切走再切回时读盘又弹一条。 */
  crashDismissed: Record<string, number>;
  /** 标记崩溃中断。返回 true=本次是新增（调用方据此决定是否弹 toast，避免同一次崩溃连弹）。 */
  markCrashInterrupted(sessionPath: string, info: Omit<CrashInterruptInfo, 'at'>): boolean;
  /** 清除提醒（重发/发新消息时调用），同时解除 toast 抑制，之后的新崩溃仍可提醒。 */
  clearCrashInterrupted(sessionPath: string): void;
  /** 关掉某会话的崩溃 toast：清 toast + 记录抑制，但保留 crashInterrupted（红点继续显示）。 */
  dismissCrashToast(sessionPath: string): void;

  // ---- 轻量全局 toast（供 RPC 失败等场景在任意组件里弹提示）----
  toasts: ToastItem[];
  pushToast(text: string, level?: string, opts?: ToastOptions): void;
  dismissToast(id: number): void;
}

let seq = 0;
const nid = () => `m${Date.now()}_${seq++}`;
let userSeq = 0;
/**
 * loadSessionMessages 的 epoch（按会话 path 记录）：每次调用都分配一个新序号；callback 拿到结果时
 * 若发现该 path 的最新序号已不是自己的（说明等待期间同一会话又触发了新的加载），就丢弃本次结果，
 * 避免旧回调覆盖新数据。必须按 path 区分——全局单值会让「别的会话的读盘」（如看门狗对后台会话的
 * healFromDisk）把当前会话正在进行的读盘结果整个丢掉，当前会话一直空白。
 */
let loadSeq = 0;
const loadEpochs = new Map<string, number>();
/** toast 自增 id 计数器：避免 Date.now()+Math.random() 可能的碰撞，且手动关闭后超时回调按 id 过滤无副作用。 */
let toastSeq = 0;

/** 给旧版 customCss 条目生成稳定 id。
 *  使用 FNV-1a 32-bit 哈希 + 多轮混合，碰撞率远低于原先的 h*31。纯函数。 */
function cssId(path: string, mode: string): string {
  const s = `${mode}:${path}`;
  let h = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193); // FNV prime
  }
  // 多轮混合进一步降低碰撞
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return `css-${(h >>> 0).toString(16)}`;
}


/** AgentMessage.usage → UI usage。原始 Usage 里 totalTokens 是「上下文总量」（逐请求重复计数），
 *  output/reasoningTokens 才是可累加的生成量 —— 回合摘要按后者求和（见 utils/turn-view.ts）。 */
function toUsage(msg: AgentMessage): ChatMessage['usage'] {
  const u = msg.usage;
  if (!u) return undefined;
  return {
    totalTokens: u.totalTokens,
    inputTokens: u.input,
    outputTokens: u.output,
    reasoningTokens: u.reasoningTokens,
    duration: msg.duration,
  };
}

/** 把 omp 的全量 content[] 映射为 UI parts（text/thinking）。
 *  实测 content type 有：text / output_text（assistant 正文）/ thinking / toolCall。
 *  output_text 与 text 同义，toolCall 由 tool_execution_* 事件单独建卡，此处跳过。
 *  相邻 thinking 合并为一个 part，避免渲染出多个"思考过程"折叠块。 */
function contentToParts(msg: AgentMessage): MessagePart[] {
  if (typeof (msg.content as unknown) === 'string') {
    const t = msg.content as unknown as string;
    return t ? [{ kind: 'text', text: t }] : [];
  }
  const content = Array.isArray(msg.content) ? msg.content : [];
  // 元信息标记：该消息是否含 toolCall（保留源结构信息；渲染层所有正文 text 均按时间线直接展示，不再折叠）。
  const hasToolCall = content.some((c) => (c as { type?: string }).type === 'toolCall');
  const parts: MessagePart[] = [];
  for (const c of content) {
    const cc = c as { type?: string; text?: string; thinking?: string; duration?: unknown };
    const t = cc.type;
    if (t === 'text' || t === 'output_text') {
      if (cc.text) parts.push({ kind: 'text', text: cc.text, narration: hasToolCall || undefined });
    } else if (t === 'thinking') {
      if (cc.thinking) {
        const dur = typeof cc.duration === 'number' && Number.isFinite(cc.duration) && cc.duration > 0 ? cc.duration : undefined;
        const last = parts[parts.length - 1];
        if (last && last.kind === 'thinking') {
          last.text += '\n' + cc.thinking;
          if (dur !== undefined) last.duration = (last.duration ?? 0) + dur;
        } else {
          parts.push(dur !== undefined ? { kind: 'thinking', text: cc.thinking, duration: dur } : { kind: 'thinking', text: cc.thinking });
        }
      }
    }
  }
  return parts;
}

/** 将 content-derived parts 与已存在的 tool parts 合并，保持真实时间线顺序：
 *  thinking 在前 → text（计划/中间结论）在中 → tool 卡在后（与历史回放及 tool_execution_start 追加顺序一致）。
 *  避免 message_update / message_end 重建 parts 时把 tool 卡弄丢或把工具排到计划之前。 */
function mergeContentAndTools(contentParts: MessagePart[], toolParts: ToolPart[]): MessagePart[] {
  if (toolParts.length === 0) return contentParts;
  const thinking: MessagePart[] = [];
  const text: MessagePart[] = [];
  for (const p of contentParts) {
    if (p.kind === 'thinking') thinking.push(p);
    else text.push(p);
  }
  return [...thinking, ...text, ...toolParts];
}

/**
 * omp 18.4.5+ / 18.13.2+ `set_event_filter({ messageUpdates: "delta" })` 增量合并。
 * delta 模式下 `message_update.message` 仅含 `{ role: "assistant" }`（无 `content[]`），
 * 增量片段落在 `frame.assistantMessageEvent`（`thinking_delta` / `text_delta` 等）。
 * 返回新 parts（保持 thinking → text → tool 时间线顺序）；若事件不含可渲染文本增量则返回 null（跳过更新）。
 */
function applyDeltaToParts(
  parts: MessagePart[],
  ev: unknown,
): MessagePart[] | null {
  if (!ev || typeof ev !== 'object') return null;
  const e = ev as { type?: string; delta?: unknown; block?: { duration?: unknown } };

  // P2-3（omp 19.4.1+）：delta 模式下 thinking_end 无 delta 字段，携带 block.duration（ms）
  if (e.type === 'thinking_end') {
    const dur = e.block && typeof e.block.duration === 'number' && Number.isFinite(e.block.duration) && e.block.duration > 0
      ? e.block.duration
      : undefined;
    if (dur === undefined) return null;
    const thinking: ThinkingPart[] = [];
    const tools: ToolPart[] = [];
    const texts: TextPart[] = [];
    for (const p of parts) {
      if (p.kind === 'thinking') thinking.push(p);
      else if (p.kind === 'tool') tools.push(p);
      else texts.push(p);
    }
    if (thinking.length === 0) return null;
    const last = thinking[thinking.length - 1]!;
    thinking[thinking.length - 1] = { ...last, duration: dur };
    return [...thinking, ...texts, ...tools];
  }

  const delta = typeof e.delta === 'string' ? e.delta : '';
  if (!delta) return null;

  const thinking: ThinkingPart[] = [];
  const tools: ToolPart[] = [];
  const texts: TextPart[] = [];
  for (const p of parts) {
    if (p.kind === 'thinking') thinking.push(p);
    else if (p.kind === 'tool') tools.push(p);
    else texts.push(p);
  }

  if (e.type === 'thinking_delta') {
    if (thinking.length > 0) {
      const last = thinking[thinking.length - 1]!;
      thinking[thinking.length - 1] = { ...last, text: last.text + delta };
    } else {
      thinking.push({ kind: 'thinking', text: delta });
    }
    return [...thinking, ...texts, ...tools];
  }

  if (e.type === 'text_delta') {
    if (texts.length > 0) {
      const last = texts[texts.length - 1]!;
      texts[texts.length - 1] = { ...last, text: last.text + delta };
    } else {
      texts.push({ kind: 'text', text: delta });
    }
    return [...thinking, ...texts, ...tools];
  }

  return null;
}

function textOfParts(parts: MessagePart[]): string {
  return parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
}

const ATTACHED_FILES_HEADER = 'Attached files (absolute paths, read them as needed):\n';

function countImageBlocks(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const c of content) {
    if (c && typeof c === 'object' && (c as { type?: string }).type === 'image') n++;
  }
  return n;
}

function imagePlaceholderParts(count: number): MessagePart[] {
  return [{ kind: 'text', text: count > 1 ? `[${count} 张图片]` : '[图片]' }];
}

/** omp 的 user 回显（message_start / message_end）是否对应本地这条气泡：omp 实发文本 = 本地文本，
 *  或本地文本 + 附件路径块（含空文本 + 非图片附件）。 */
function isUserEcho(local: ChatMessage, ompText: string): boolean {
  const localText = textOfParts(local.parts);
  if (localText !== '') {
    return ompText === localText || ompText.startsWith(`${localText}\n\n`);
  }
  if (ompText === '') return true;
  const fileAtts = (local.attachments ?? []).filter((a) => a.kind !== 'image' && !isImageFile(a.name));
  if (fileAtts.length > 0) {
    const expected = `${ATTACHED_FILES_HEADER}${fileAtts.map((a) => `- ${a.path}`).join('\n')}`;
    if (ompText === expected) return true;
  }
  return false;
}

/** get_state 是否明确表明 omp 当前完全空闲且不存在任何待消费排队/引导消息。
 *  注意：queuedMessages === undefined 代表旧版 omp 未提供队列快照，必须保守返回 false。 */
export function isAuthoritativeIdleEmptyQueue(
  state: Pick<RpcSessionState, 'isStreaming' | 'queuedMessageCount' | 'queuedMessages'> | undefined,
): boolean {
  if (!state || state.isStreaming !== false) return false;
  if ((state.queuedMessageCount ?? 0) > 0) return false;
  const qm = state.queuedMessages;
  if (!qm) return false;
  return Array.isArray(qm.steering) && qm.steering.length === 0
    && Array.isArray(qm.followUp) && qm.followUp.length === 0;
}

/** 30s 看门狗空闲清扫两阶段判别：同一 awaitingEcho 气泡连续两次被观测到权威空闲后才清标，
 *  避免「prompt 已 ack、message_start(user) 尚在 60ms 帧在途」窗口被误清。 */
export function nextIdleEchoSweep(
  prevIds: ReadonlySet<string> | undefined,
  currentAwaitingIds: readonly string[],
): { toClear: string[]; nextObserved: Set<string> } {
  const toClear: string[] = [];
  const nextObserved = new Set<string>();
  for (const id of currentAwaitingIds) {
    if (prevIds?.has(id)) toClear.push(id);
    else nextObserved.add(id);
  }
  return { toClear, nextObserved };
}


/** 连接状态三色：红=未连接/已退出，绿=就绪，黄=进行中。
 *  输入框权限按钮旁的大号状态胶囊与底部状态栏共用同一份判定，避免两处逻辑漂移。 */
export type ConnTone = 'red' | 'green' | 'yellow';

/** 判定连接状态所需的最小状态切片。 */
export type ConnSnapshot = Pick<
  AppState,
  | 'ready'
  | 'ompExited'
  | 'isStreaming'
  | 'isCompacting'
  | 'isRetrying'
  | 'currentSessionPath'
  | 'procStateMap'
>;

/** 统一按规范化路径查找字典项：先 O(1) 精确命中，未命中再退化为 pathsEqual 匹配（Windows 大小写/分隔符兼容）。 */
export function findByNormalizedKey<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map || !key) return undefined;
  if (key in map) return map[key];
  for (const [k, v] of Object.entries(map)) {
    if (pathsEqual(k, key)) return v;
  }
  return undefined;
}

/** 统一按规范化路径写入字典项：若已有仅大小写/分隔符不同的旧键，顺手合并替换，
 *  杜绝 workspaces.json 里同时长出 `--d--` 与 `--D--` 两份重复记录。 */
function upsertByNormalizedKey<T>(map: Record<string, T>, targetKey: string, value: T): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (k !== targetKey && pathsEqual(k, targetKey)) continue;
    next[k] = v;
  }
  next[targetKey] = value;
  return next;
}

/** 合并仅大小写/分隔符不同的重复路径键（加载 workspaces.json 时清洗历史脏数据）。 */
function dedupeRecordByPath<T>(rec: Record<string, T> | undefined): { record: Record<string, T>; changed: boolean } {
  if (!rec) return { record: {}, changed: false };
  const out: Record<string, T> = {};
  const seen = new Map<string, string>(); // cwdKey -> kept raw key
  let changed = false;
  for (const [k, v] of Object.entries(rec)) {
    const norm = k.startsWith(TEMP_KEY_PREFIX) ? k : cwdKey(k);
    const prevKey = seen.get(norm);
    if (prevKey !== undefined && prevKey !== k) {
      delete out[prevKey];
      changed = true;
    }
    seen.set(norm, k);
    out[k] = v;
  }
  return { record: changed ? out : rec, changed };
}

/** 把外部传入的 sessionPath 对齐到渲染层 store 当前正在使用的键（O(1) 精确命中，未命中再走 pathsEqual）。 */
export function resolveStoreSessionKey(
  s: Pick<AppState, 'currentSessionPath' | 'sessions' | 'sessionsMap' | 'procStateMap'>,
  incoming: string,
): string {
  if (!incoming) return '';
  if (
    s.currentSessionPath === incoming ||
    incoming in s.sessionsMap ||
    incoming in s.procStateMap ||
    s.sessions.some((x) => x.path === incoming)
  ) {
    return incoming;
  }
  if (s.currentSessionPath && pathsEqual(s.currentSessionPath, incoming)) {
    return s.currentSessionPath;
  }
  const listed = s.sessions.find((x) => pathsEqual(x.path, incoming));
  if (listed) return listed.path;
  for (const k of Object.keys(s.procStateMap)) {
    if (pathsEqual(k, incoming)) return k;
  }
  for (const k of Object.keys(s.sessionsMap)) {
    if (pathsEqual(k, incoming)) return k;
  }
  return incoming;
}

/** 当前会话绑定的 omp 进程状态（无会话/尚未拉起时为 undefined）。 */
export function connProc(s: ConnSnapshot): ProcState | undefined {
  return s.currentSessionPath ? findByNormalizedKey(s.procStateMap, s.currentSessionPath) : undefined;
}

/** omp 退出码：number=已退出（0 也是退出，不可用 truthy 判断）、null=未退出。 */
export function connExitCode(s: ConnSnapshot): number | null {
  return typeof s.ompExited === 'number' ? s.ompExited : null;
}

/** 疑似卡死分钟数，0=正常（stuckSince 由 App 定时扫描写入，任意新帧清除）。 */
export function connStuckMinutes(s: ConnSnapshot): number {
  const ps = connProc(s);
  return s.currentSessionPath && ps?.isStreaming && ps.stuckSince
    ? Math.max(1, Math.round((Date.now() - ps.stuckSince) / 60000))
    : 0;
}

/** 连接状态三色（喂给输入框状态胶囊与状态栏圆点）。 */
export function connTone(s: ConnSnapshot): ConnTone {
  const ps = connProc(s);
  if (!s.currentSessionPath) return 'red';
  if (connExitCode(s) !== null) return 'red';
  if (!ps || ps.status === 'offline' || ps.status === 'evicted') return 'red';
  if (ps.status === 'spawning') return 'yellow';
  const busy = s.isStreaming || s.isCompacting || s.isRetrying || connStuckMinutes(s) > 0;
  return s.ready && !busy ? 'green' : 'yellow';
}

/** 状态一句话说明（状态胶囊文字与 title）。 */
export function connDetail(s: ConnSnapshot): string {
  const ps = connProc(s);
  const exit = connExitCode(s);
  if (!s.currentSessionPath) return '未连接（发送时自动连接）';
  if (exit !== null) return `omp 已退出 (${exit})`;
  if (!ps || ps.status === 'offline' || ps.status === 'evicted') return '未连接（输入时自动连接）';
  if (ps.status === 'spawning') return '连接中';
  if (s.isCompacting) return '压缩中';
  if (s.isRetrying) return '重试中';
  const stuck = connStuckMinutes(s);
  if (stuck > 0) return `疑似卡死（${stuck} 分钟无响应）`;
  if (s.isStreaming) return '运行中（生成中）';
  return s.ready ? '就绪' : '连接中';
}

// ---- 侧栏会话状态点（2026-09-16）----
// 橙=运行中（该会话进程正在流式生成）；红=出错或等待用户确认；绿=有结果未查看；
// 灰橙（0.5.21）=运行中但静默超阈值（疑似卡死/进程失联——让用户别对着假"运行中"干等）。
export type SessionDot = 'red' | 'stalled' | 'orange' | 'green';

/** 状态点「静默」阈值：与看门狗 STUCK_AFTER_MS 一致。 */
export const SESSION_STALL_MS = 10 * 60 * 1000;

/** 判定状态点所需的最小状态切片。 */
export interface SessionDotSnapshot {
  procStateMap: Record<string, ProcState>;
  unreadSessions: Record<string, boolean>;
  sessionErrors: Record<string, string>;
  uiQueue: UiRequest[];
  /** 0.5.40：omp 进程崩溃中断的会话 → 红点（覆盖「运行中」的橙点）。 */
  crashInterrupted?: Record<string, CrashInterruptInfo>;
}

/** 会话状态点标题（侧栏 tooltip）。 */
export const SESSION_DOT_TITLES: Record<SessionDot, string> = {
  red: '出错 / 进程崩溃中断 / 等待确认',
  stalled: '运行中但长时间无响应（疑似卡死）',
  orange: '运行中',
  green: '有新结果未查看',
};

/** 纯函数：给定会话 path 与状态切片，返回应显示的状态点颜色（无则 null）。
 *  优先级：红（出错/待确认/进程崩溃中断）> 灰橙（运行中但静默）> 橙（运行中）> 绿（未读结果）。
 *  等待确认 = uiQueue 里有 sessionPath 指向该会话的待应答请求（confirm/select/input/editor）。
 *  判据用 lastFrameAt 而非 stuckSince——stuckSince 只在 get_state 对账成功路径写入，
 *  进程失联时永远写不进去（判据自依赖失效，01a0cc6c 事故教训）。 */
export function sessionDotStatus(sessionPath: string, snap: SessionDotSnapshot, now: number = Date.now()): SessionDot | null {
  // 0.5.40：崩溃中断优先于一切——进程退出后 isStreaming 可能还残留在镜像里，
  // 侧栏会继续亮「运行中」橙点，实际那一轮已经死了，必须改成红点。
  if (snap.crashInterrupted?.[sessionPath]) return 'red';
  if (snap.sessionErrors[sessionPath]) return 'red';
  if (snap.uiQueue.some((q) => q.sessionPath === sessionPath)) return 'red';
  const ps = snap.procStateMap[sessionPath];
  if (ps?.isStreaming) {
    // lastFrameAt 未知（理论上 streaming 必有 agent_start 先行写入）时保守显示橙
    if (ps.lastFrameAt !== undefined && now - ps.lastFrameAt >= SESSION_STALL_MS) return 'stalled';
    return 'orange';
  }
  if (snap.unreadSessions[sessionPath]) return 'green';
  return null;
}

/** 流式状态对账判定（纯函数，2026-09-16 橙点常亮修复）。
 *  背景：omp 的 agent 循环异常/中止路径（帧收集器 FG.fail）**不补发 agent_end 帧**，
 *  帧流戛然而止 → 渲染层 procStateMap.isStreaming 永久卡 true（实证 session 01a0a638
 *  工作早已完成但侧栏橙点常亮，直到用户点回该会话）。
 *  omp 内部 isStreaming（rpc get_state 返回）是权威真值。当满足：
 *    1) 本侧镜像仍标记 streaming；2) omp 报已结束（isStreaming === false，严格判 false，
 *    undefined 视为未知不动）；3) RPC 往返期间无新帧到达（lastFrameAt <= sentAt——
 *    有新帧说明帧流是权威，可能已 agent_end 或新回合已 agent_start，不覆写）
 *  时，应以 omp 为准重置本侧镜像。 */
export function shouldHealStuckStreaming(
  ps: ProcState | undefined,
  ompIsStreaming: boolean | undefined,
  sentAt: number,
): boolean {
  return !!ps?.isStreaming && ompIsStreaming === false && (ps.lastFrameAt ?? 0) <= sentAt;
}

// ---- P1 磁盘对账判定（0.5.21，01a0cc6c 事故：exit 丢失 + RPC 失败双向盲区兜底）----
// 不依赖 omp RPC 的终极兜底：omp **只在 agent_end flush JSONL**（store.ts 读盘竞态注释、
// App.tsx agent_end 自愈注释均为实证），因此「jsonl 尾部最后一条 assistant 消息带
// stopReason==='stop'」⟹ turn 在服务端必然已完结——无论 exit 帧是否到达、RPC 是否可用。
// 覆盖边界（评审修正）：只覆盖「omp 端已完成落盘、帧没送到/状态没复位」这一类；
// 若 omp 进程僵死在收尾前（jsonl 无 stop 收尾），本判据不触发——那是 P0 失败计数清理的辖区。
// （SessionTailInfo 类型统一定义在 shared/ipc-channels.ts，此处 re-export 供 renderer 侧引用。）

/** 纯函数：磁盘对账自愈判定。全部满足才自愈：
 *  1) 本侧镜像仍 streaming；2) 尾部 stopReason==='stop'；
 *  3) 渲染层静默 >= stallMs（最后帧距今）；4) 文件 mtime 也已停滞 >= stallMs
 *     （排除「omp 还在分批 flush」的窗口——10min 阈值远大于任何合理 flush 延迟）。 */
export function shouldHealFromDisk(
  ps: ProcState | undefined,
  tail: SessionTailInfo | undefined,
  now: number = Date.now(),
  stallMs: number = SESSION_STALL_MS,
): boolean {
  if (!ps?.isStreaming || !tail) return false;
  if (tail.lastStopReason !== 'stop') return false;
  if (now - (ps.lastFrameAt ?? 0) < stallMs) return false;
  return now - tail.mtimeMs >= stallMs;
}

// ---- 重试气泡终结判定（2026-09-17「重试中 (1/10)… 常亮」修复）----
// 背景：omp 的 `auto_retry_end` **不保证送达** —— 与 agent_end 属同一类契约缺口
// （对照上方 shouldHealStuckStreaming 的取证结论）。grep omp 18.0.4 内嵌源码（bun --compile 产物）实证：
//   成功路径：auto_retry_end 只从 onAssistantSettledSuccessfully 发出，前置两道门
//             `if (!IX(e)) return;`（IX 要求 stopReason 非 error/aborted 且 content 含可见块）
//             和 `if (this.#s === 0) return;`；任一不满足就直接返回，**不补发**。
//   失败路径：多处 `if (this.#s > 1) { emit }` 之后才 `#s = 0` —— 首次重试（#s===1）失败时
//             同样静默归零，**不补发**。
// 实测（session 01a0ab4b-66c0-750d-b8e0-0e3a01775714，omp 18.0.4，用户断网触发）：
//   omp 日志 01:39:36 `agent turn ended with provider error`（socket closed）→ UI 显示
//   「重试中 (1/10)…」→ 01:39:55 起同一回合正常恢复、后续多轮对话全部 stopReason=stop，
//   但结束帧始终没到 → 气泡永久常亮。
//
// 判定原则：**重试只发生在"静默退避等待"期**。因此该会话一旦出现任何「正在干活」的帧，
// 就说明 omp 已经越过退避阶段（成功续跑或被新的 auto_retry_start 重新点亮），重试已终结。
// 刻意排除 message_end / agent_end：失败那一次尝试的收尾帧可能晚于 auto_retry_start 到达，
// 把它们算作"干活"会在正常退避期间误清气泡。
export const RETRY_WORK_FRAME_TYPES: ReadonlySet<string> = new Set([
  'agent_start', // 新回合（含重试续跑）开始
  'message_start', // 新的 assistant 消息开始流式
  'message_update', // 模型正在产出 token
  'tool_execution_start', // 工具开始执行
  'tool_execution_end', // 工具执行结束
]);

/** 兜底过期阈值：连续这么久没收到任何「干活」帧也没收到新的 auto_retry_start，认定结束帧丢失。 */
export const RETRY_STALE_MS = 10 * 60 * 1000;

/** 重试气泡过期判定（纯函数）：超阈值仍未收到终结信号 → 强制清除。
 *  lastStartAt 每次 `auto_retry_start` 刷新，所以正常的多轮退避重试不会被误清。 */
export function shouldClearStaleRetry(
  isRetrying: boolean,
  lastStartAt: number,
  now: number,
): boolean {
  return isRetrying && lastStartAt > 0 && now - lastStartAt >= RETRY_STALE_MS;
}

// ---- 帧诊断环形日志（2026-09-13「回复不显示」排查配套）----
// 每帧记一条：type / sessionPath / isDisplay / 缓冲与显示长度；帧处理抛错时记 err。
// 再次复现「agent 已回复但 UI 不显示」时，DevTools Console 读 window.__ompDiag：
//   - display=false 连片出现 → 帧路由键与 currentSessionPath 失配（08-02 同类 bug）
//   - 有 err → 帧处理抛异常，该帧丢失
//   - buf 前进而 msgs 不变 → 显示数组失步（agent_end 自愈应已兜住，若仍现说明自愈失效）
export interface FrameDiagEntry {
  t: number;
  type: string;
  sp: string;
  display: boolean;
  buf?: number;
  msgs?: number;
  err?: string;
}
const FRAME_DIAG_CAP = 600;
const frameDiag: FrameDiagEntry[] = [];
(globalThis as { __ompDiag?: FrameDiagEntry[] }).__ompDiag = frameDiag;
function pushFrameDiag(e: FrameDiagEntry): void {
  // 帧计数供诊断模块对照 renders 使用（区分「帧太多」与「render 自己空转」）
  ompStat.frames++;
  frameDiag.push(e);
  if (frameDiag.length > FRAME_DIAG_CAP) frameDiag.splice(0, frameDiag.length - FRAME_DIAG_CAP);
}
/** 帧处理异常落盘节流（0.5.21）：30s 内只写第一笔，防坏帧风暴刷爆日志。 */
let lastFrameErrLoggedAt = 0;

// issue 10：persistWorkspaces 去抖。多次高频触发时只在静默窗口后写一次，
// 且 flush 时读取最新 store 状态，避免用旧数据覆盖新数据。
let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 进程 ready 后该恢复成哪个模型（restoreSessionModel 的唯一判据，纯函数可单测）。
 *
 *  2026-10-25 修复「会话1的模型被别的会话改掉」：
 *  旧实现 `lastModelMap[sp] ?? lastModel` 无条件回退全局兜底 —— 任何**没有 per-session
 *  记录**的老会话（升级前建的、记录丢失的）在进程重起时都会拿「最近在别的会话里选的模型」
 *  去 setModel，把 omp 从会话文件里恢复出来的正确模型覆盖掉。
 *
 *  现在的规则：
 *  - 有记录 → 用记录（会话自己选的，最权威）；
 *  - 无记录的**新会话**（tempKey，还没落盘、omp 里只有默认模型）→ 用全局 lastModel，
 *    满足「新开会话跟最后一次选的模型 / 默认模型走」；
 *  - 无记录的**老会话** → 返回 undefined，**不碰**进程模型：omp -c/-r 续接时会话文件里
 *    model_change 已经是它自己的模型，谁也别覆盖。 */
export function resolveDesiredSessionModel(
  sessionPath: string,
  lastModelMap: Record<string, { provider: string; id: string; name?: string }>,
  lastModel?: { provider: string; id: string; name?: string },
  /** 是否是"新建会话"（还没有自己的模型记录，应当沿用最后一次选的模型）。
   *  默认按 tempKey 判定——2026-10-25 起新会话 spawn 后会立刻换成真实 sessionFile，
   *  调用点必须显式传 uncommittedSessions 的判定结果。 */
  isNewSession: boolean = sessionPath.startsWith(TEMP_KEY_PREFIX),
): { provider: string; id: string; name?: string } | undefined {
  const recorded = findByNormalizedKey(lastModelMap, sessionPath);
  if (recorded) return recorded;
  if (isNewSession) return lastModel;
  return undefined;
}

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  ompExited: false,
  isStreaming: false,
  isAborting: false,
  creatingSession: false,
  messages: [],
  sessionsMap: {},
  hydratedSessions: {},
  procStateMap: {},
  toasts: [],
  crashInterrupted: {},
  crashDismissed: {},
  slashCommands: [],
  skills: [],
  sessions: [],
  sessionNames: {},
  uiQueue: [],
  permAllow: {},
  stderrTail: [],
  todoPhases: [],
  subagents: [],
  subagentsAt: 0,
  isCompacting: false,
  isRetrying: false,
  retryInfo: '',
  retrySessionPath: null,
  retryStartedAt: 0,
  compactionInfo: '',
  rightPanel: 'off',
  previewPath: null,
  previewBaseDir: null,
  rightPanelWidth: (() => {
    try {
      const v = Number(localStorage.getItem('omp-ui:rightPanelWidth'));
      return Number.isFinite(v) && v >= 240 ? v : 280;
    } catch { return 280; }
  })(),
  diffs: [],
  mainView: 'chat',
  automations: [],
  settingsOpen: false,
  settingsTab: 'model',
  remoteStatus: null,
  workspacesVersion: undefined,
  enabledModels: undefined,
  systemPrompt: undefined,
  appearance: undefined,
  inputBehavior: 'guide',
  intentTracing: false,
  showIntermediateText: true,
  queuedMessagesMap: {},
  modelRestorePrompt: null,
  btwPanel: null,

  setReady: (v) => set({ ready: v }),
  setMainView: (v) => set({ mainView: v }),
  setPreviewPath: (p, baseDir) => {
    if (!p) {
      set({ previewPath: null, previewBaseDir: null });
      return;
    }
    const st = get();
    const resolvedBase =
      baseDir !== undefined
        ? baseDir
        : (st.sessions.find((x) => pathsEqual(x.path, st.currentSessionPath ?? ''))?.cwd ??
          st.currentWorkspace()?.cwd ??
          st.ompCwd ??
          null);
    set({ previewPath: p, previewBaseDir: resolvedBase, rightPanel: 'preview' });
  },
  setRightPanelWidth: (w) => {
    const clamped = clampPanelWidth(w);
    set({ rightPanelWidth: clamped });
    try { localStorage.setItem('omp-ui:rightPanelWidth', String(clamped)); } catch { /* 忽略隐私模式写入失败 */ }
  },
  setAutomations: (tasks) => set({ automations: tasks }),
  setSettingsOpen: (v) => set({ settingsOpen: v }),
  setSettingsTab: (tab) => set({ settingsTab: tab }),
  setQueuedMessages: (sessionPath, q) =>
    set((s) => {
      const liveSteered = typeof q.liveSteered === 'number' && Number.isFinite(q.liveSteered) && q.liveSteered > 0
        ? Math.floor(q.liveSteered)
        : undefined;
      return {
        queuedMessagesMap: {
          ...s.queuedMessagesMap,
          [sessionPath]: {
            steering: Array.isArray(q.steering) ? q.steering : [],
            followUp: Array.isArray(q.followUp) ? q.followUp : [],
            ...(liveSteered !== undefined ? { liveSteered } : {}),
          },
        },
      };
    }),
  setModelRestorePrompt: (p) => set({ modelRestorePrompt: p }),
  setBtwPanel: (p) => set({ btwPanel: p }),

  /**
   * 白名单语义（v2）：
   *   enabledModels === undefined → 未配置，显示全部模型
   *   enabledModels 为 string[] → 白名单已激活，仅显示数组内的模型（key = provider/id）
   *
   * 注意：从 undefined 首次操作时，不要用 allKeys 初始化巨型数组。
   * 单个 checkbox 取消勾选时设为空数组 []（全部不选），用户再逐个勾选需要的。
   */
  setEnabledModels: (list) => {
    set({ enabledModels: list });
    get().persistWorkspaces();
  },

  toggleEnabledModel: (key, allKeys) => {
    const cur = get().enabledModels;
    let next: string[] | undefined;
    if (cur === undefined) {
      // 首次操作：从"显示全部"切换到白名单模式。
      // 必须用真实的全部模型 key 初始化、再剔除本次取消的 key（只禁用那一个），
      // 否则若 allKeys 为空会把白名单初始化成 [] → 所有模型被禁用且 UI 上像"全消失"（issue #4）。
      // 当 allKeys 为空（如模型尚在加载、调用方未传入）时跳过本次操作，保持"显示全部"，避免误伤。
      if (!allKeys || allKeys.length === 0) return;
      next = allKeys.filter((k) => k !== key);
    } else {
      // 已在白名单模式：toggle 该 key
      const has = cur.includes(key);
      next = has ? cur.filter((k) => k !== key) : [...cur, key];
    }
    set({ enabledModels: next });
    get().persistWorkspaces();
  },

  // ---- 系统提示词 / 外观 ----
  setSystemPrompt: (v) => {
    set({ systemPrompt: v });
    get().persistWorkspaces();
  },
  setAppearance: (v) => {
    set({ appearance: v });
    applyAppearance(v);
    get().persistWorkspaces();
  },
  setInputBehavior: (v) => {
    set({ inputBehavior: v });
    get().persistWorkspaces();
  },
  setIntentTracing: (v) => {
    set({ intentTracing: v });
    get().persistWorkspaces();
  },
  setShowIntermediateText: (v) => {
    set({ showIntermediateText: v });
    get().persistWorkspaces();
  },
  setHooks: (v) => {
    set({ hooks: v });
    get().persistWorkspaces();
  },
  setOmpExited: (code) =>
    set((s) => {
      const cur = s.currentSessionPath ? s.procStateMap[s.currentSessionPath] : undefined;
      // code === null 表示 omp 已上线/恢复，不动 per-session 状态。
      // 多进程：onReady 对任意会话进程都会调到这里——全局流式标志须派生自当前显示会话的
      // ProcState，不能一律清零（否则后台进程 ready 会把当前会话的「生成中」/停止按钮抹掉）。
      if (code === null) {
        return { ompExited: null, isStreaming: cur?.isStreaming ?? false, isAborting: cur?.isAborting ?? false };
      }
      // issue 20: 当前显示会话的 omp 进程已退出。多进程下每会话独立进程，只重置该会话的
      // procState；其它会话的进程仍在运行，不能一并标 offline（会抹掉后台会话的流式状态）。
      const procStateMap = s.currentSessionPath && cur
        ? { ...s.procStateMap, [s.currentSessionPath]: { ...cur, status: 'offline' as const, isStreaming: false, isAborting: false } }
        : s.procStateMap;
      return { ompExited: code, isStreaming: false, isAborting: false, procStateMap };
    }),
  setStreaming: (v) => set({ isStreaming: v }),
  setAborting: (v) => set({ isAborting: v }),
  setState: (partial) => set(partial),
  pushStderr: (line) =>
    set((s) => ({ stderrTail: [...s.stderrTail.slice(-199), line] })),

  setSessions: (list) =>
    set((s) => {
      // ① 去重（2026-10-25）：被某个 tempKey 绑定过的真实 path 不再单独显示 ——
      //    否则新会话会同时出现「假占位 __new_x」和「它自己的真文件」两条（用户实证）。
      //    绑定只对「tempKey 仍然存活」的生效：temp 会话被丢弃后必须解除绑定，
      //    但万一漏了，这里再兜一层（tempKey 既不在列表也不在进程表 → 视为陈旧绑定）。
      const liveTempKeys = new Set([
        ...s.sessions.filter((x) => x.path.startsWith(TEMP_KEY_PREFIX)).map((x) => x.path),
        ...Object.keys(s.procStateMap).filter((k) => k.startsWith(TEMP_KEY_PREFIX)),
      ]);
      const hidden = new Set(
        Object.entries(s.tempRealPath)
          .filter(([k]) => liveTempKeys.has(k))
          .map(([, v]) => cwdKey(v)),
      );
      // 墓碑（已删除的会话）：扫盘可能又把它们扫回来（文件删除是异步的），忽略之并按需清理过期项。
      const nowTs = Date.now();
      let suppressedSessions = s.suppressedSessions;
      const liveSuppressed = new Set<string>();
      for (const [k, exp] of Object.entries(s.suppressedSessions)) {
        if (exp > nowTs) liveSuppressed.add(k.startsWith(TEMP_KEY_PREFIX) ? k : cwdKey(k));
        else if (suppressedSessions === s.suppressedSessions) {
          suppressedSessions = { ...s.suppressedSessions };
        }
        if (exp <= nowTs && suppressedSessions !== s.suppressedSessions) delete suppressedSessions[k];
      }
      const matchKey = (p: string) => (p.startsWith(TEMP_KEY_PREFIX) ? p : cwdKey(p));
      const visible = liveSuppressed.size ? list.filter((x) => !liveSuppressed.has(matchKey(x.path))) : list;
      const base = hidden.size ? visible.filter((x) => !hidden.has(cwdKey(x.path))) : visible;
      // ② 保留本地独有条目（扫盘还看不到的）：
      //    - 尚未落盘的 temp 占位（__new_）——首条消息提交后才会落盘；
      //    - 刚迁移到真实 path、但 .jsonl 还没被扫盘看到的条目（pendingLocalSessions）。
      //    否则侧栏条目会闪一下消失。pending 有过期时间，过期后交给扫盘结果，防滞留。
      const now = nowTs;
      const keep = s.sessions.filter((x) => {
        if (liveSuppressed.has(matchKey(x.path))) return false;
        if (base.some((y) => pathsEqual(y.path, x.path))) return false;
        if (x.path.startsWith(TEMP_KEY_PREFIX)) return true;
        if (s.uncommittedSessions[x.path]) return true; // 空的新会话：还没落盘也要留在侧栏
        const exp = s.pendingLocalSessions[x.path];
        return exp !== undefined && exp > now;
      });
      const next = keep.length === 0 ? { sessions: base } : { sessions: [...base, ...keep] };
      return suppressedSessions === s.suppressedSessions
        ? next
        : { ...next, suppressedSessions };
    }),
  upsertSessionPlaceholder: (path, cwd) =>
    set((s) => {
      if (!path) return {};
      // 已存在（如重入或仅大小写不同）则不重复插入
      if (s.sessions.some((x) => pathsEqual(x.path, path))) return {};
      const placeholder: SessionSummary = {
        path,
        id: path,
        cwd,
        // 2026-09-17 起本方法只在「首条消息提交」时被调用（App.tsx autoNameTempSession），
        // 调用方保证 sessionNames[path] 已经写好名字；兜底值也不再是「新会话」——
        // 侧栏不允许出现任何形式的临时标题。
        title: s.sessionNames[path] ?? '（未命名会话）',
        mtime: Date.now(),
        cwdExists: true, // 占位会话的 cwd 刚由用户选定/当前工作区给出，必然有效
      };
      return {
        sessions: [...s.sessions, placeholder],
        pendingLocalSessions: { ...s.pendingLocalSessions, [path]: Date.now() + 120_000 },
      };
    }),
  setSkills: (list) => set({ skills: list }),
  setCurrentSessionPath: (p) => {
    // 选中即视为「已查看」：清掉该会话的侧栏未读/错误标记（绿/红点）
    const cleared: Partial<AppState> = {};
    if (p) {
      const s = get();
      if (s.unreadSessions[p] || s.sessionErrors[p]) {
        const unreadSessions = { ...s.unreadSessions };
        const sessionErrors = { ...s.sessionErrors };
        delete unreadSessions[p];
        delete sessionErrors[p];
        cleared.unreadSessions = unreadSessions;
        cleared.sessionErrors = sessionErrors;
      }
    }
    set({
      currentSessionPath: p,
      todoPhases: [],
      diffs: [],
      subagents: [],
      subagentsAt: 0,
      // 重试气泡是「切走前那个会话」的临时进度提示：切会话即清。
      // 否则 omp 漏发结束帧时会串到新会话上常亮（气泡归属只对当前显示会话记录，
      // 回到原会话时若重试仍在进行，omp 每轮退避都会重发 start 帧，气泡会自然恢复）。
      isRetrying: false,
      retryInfo: '',
      retrySessionPath: null,
      retryStartedAt: 0,
      // 压缩提示同理：auto_compaction_end 只对当前显示会话生效，切走后原会话的结束帧
      // 不会再清它，不清就会串到新会话上常亮「压缩中」（在线会话由 refreshState 按 omp 真值回填）。
      isCompacting: false,
      compactionInfo: '',
      availableThinkingLevels: undefined,
      fastModeEnabled: undefined,
      fastModeActive: undefined,
      slowModeSupported: undefined,
      slowModeEnabled: undefined,
      usageLimit: undefined,
      btwPanel: null,
      ...cleared,
    });
  },

  // M5: 工作空间
  workspaces: [],
  archived: [],
  currentWorkspaceId: null,
  workspacesLoaded: false,
  removedCwds: [],
  lastModel: undefined,
  lastModelMap: {},
  sessionModels: {},
  composerDrafts: {},
  tempRealPath: {},
  pendingLocalSessions: {},
  uncommittedSessions: {},
  suppressedSessions: {},
  unreadSessions: {},
  sessionErrors: {},
  ompCwd: null,
  draftInput: undefined,

  setWorkspacesFile: (file) => {
    // ---- 迁移：早期 d4bea22 版本的 workspace.id 是 cwd.toLowerCase() 形式
    // （反斜杠 + 小写，如 d:\code\omp-tauri）。后续 makeWorkspaceId 改成 cwdKey()
    // （正斜杠 + 小写，如 d:/code/omp-tauri），但**没迁移老数据**。
    // 直接后果：WorkspaceList 渲染 sessionsByWs.get(ws.id) 用新 key，老 ws 永远
    // 命中不到自己下面的 session（"该工作空间下暂无会话"）。
    // 这里把所有 ws.id / archived ws.id / currentId 都重算一次，存盘时自然就一致了。
    const migrateWs = (w: Workspace): Workspace =>
      w.id === cwdKey(w.cwd) ? w : { ...w, id: cwdKey(w.cwd) };
    const migratedWorkspaces: Workspace[] = (() => {
      const out: Workspace[] = [];
      const seen = new Set<string>();
      for (const w of file.workspaces.map(migrateWs)) {
        if (seen.has(w.id)) continue; // 迁移后撞 id（极端）就保留第一个
        seen.add(w.id);
        out.push(w);
      }
      return out;
    })();
    const migratedArchived: Workspace[] = (() => {
      const out: Workspace[] = [];
      const seen = new Set<string>();
      for (const w of (file.archived ?? []).map(migrateWs)) {
        if (seen.has(w.id)) continue;
        seen.add(w.id);
        out.push(w);
      }
      return out;
    })();
    // currentId 也要按"新 id"重定位：可能是老 id、也可能是 cwd 本身
    let migratedCurrentId: string | null = file.currentId;
    if (migratedCurrentId) {
      const cur = migratedCurrentId; // 类型收窄
      const matched = migratedWorkspaces.find(
        (w) => w.id === cur || pathsEqual(w.id, cur),
      );
      migratedCurrentId = matched?.id ?? null;
    }
    // 旧版 customCss 没有 id 字段，补上稳定 id，便于 styles.css 区块管理
    const normalizedCustomCss: CustomCssConfig[] | undefined = (() => {
      const list = file.appearance?.customCss;
      if (!list || list.length === 0) return undefined;
      let changed = false;
      const out = list.map((c) => {
        if (c.id) return c;
        changed = true;
        return { ...c, id: cssId(c.path, c.mode) };
      });
      return changed ? out : list;
    })();
    const migratedAppearance: AppearanceConfig | undefined = normalizedCustomCss
      ? { ...file.appearance, customCss: normalizedCustomCss }
      : file.appearance;
    // 旧版 enabledModels 用 provider/id 的 '/' 分隔（modelKey 改版前写法），
    // 新 modelKey 用 \u0000 分隔；把老 key 规整成新格式，避免升级后白名单“整体消失”。
    const migratedEnabledModels: string[] | undefined = (() => {
      const list = file.enabledModels;
      if (!list) return undefined;
      let changed = false;
      const out = list.map((k) => {
        if (k.includes('\u0000')) return k; // 已是新格式
        const slash = k.indexOf('/');
        if (slash < 0) return k; // 无法识别，保留原值
        changed = true;
        return modelKey({ provider: k.slice(0, slash), id: k.slice(slash + 1) });
      });
      return changed ? out : list;
    })();
    const dedupedLastModel = dedupeRecordByPath(file.lastModelMap);
    const dedupedSessionNames = dedupeRecordByPath(file.sessionNames);
    set({
      workspaces: migratedWorkspaces,
      archived: migratedArchived,
      currentWorkspaceId: migratedCurrentId,
      workspacesLoaded: true,
      removedCwds: file.removedCwds ?? [],
      lastModel: file.lastModel,
      lastModelMap: dedupedLastModel.record,
      enabledModels: migratedEnabledModels,
      systemPrompt: file.systemPrompt,
      appearance: migratedAppearance,
      hooks: file.hooks,
      inputBehavior: file.inputBehavior ?? 'guide',
      intentTracing: Boolean(file.intentTracing),
      showIntermediateText: file.showIntermediateText ?? true,
      sessionNames: dedupedSessionNames.record,
    });
    // 若发生过迁移（任何 id 改了格式）、customCss 补上 id 或清洗了大小写重复键，立即写回磁盘
    const dirty =
      migratedWorkspaces.some((w, i) => w.id !== file.workspaces[i]?.id) ||
      migratedArchived.some((w, i) => w.id !== (file.archived ?? [])[i]?.id) ||
      migratedCurrentId !== file.currentId ||
      normalizedCustomCss !== file.appearance?.customCss ||
      migratedEnabledModels !== file.enabledModels ||
      dedupedLastModel.changed ||
      dedupedSessionNames.changed;
    if (dirty) get().persistWorkspaces();
  },

  setCurrentWorkspaceId: (id) => set({ currentWorkspaceId: id }),

  setOmpCwd: (cwd) => set({ ompCwd: cwd }),
  setDraftInput: (v) => set({ draftInput: v }),

  // ---- 每会话草稿（会话间隔离，2026-10-25）----
  setComposerText: (sessionPath, text) => {
    if (!sessionPath) return;
    set((s) => {
      const cur = s.composerDrafts[sessionPath];
      if (cur && cur.text === text) return s;
      return {
        composerDrafts: {
          ...s.composerDrafts,
          [sessionPath]: { text, attachments: cur?.attachments ?? [] },
        },
      };
    });
  },
  setComposerAttachments: (sessionPath, attachments) => {
    if (!sessionPath) return;
    set((s) => {
      const cur = s.composerDrafts[sessionPath];
      if (cur && cur.attachments === attachments) return s;
      return {
        composerDrafts: {
          ...s.composerDrafts,
          [sessionPath]: { text: cur?.text ?? '', attachments },
        },
      };
    });
  },
  clearComposerDraft: (sessionPath) => {
    if (!sessionPath) return;
    set((s) => {
      if (!s.composerDrafts[sessionPath]) return s;
      const composerDrafts = { ...s.composerDrafts };
      delete composerDrafts[sessionPath];
      return { composerDrafts };
    });
  },
  migrateComposerDraft: (from, to) => {
    if (!from || !to || from === to) return;
    set((s) => {
      const cur = s.composerDrafts[from];
      if (!cur) return s;
      const composerDrafts = { ...s.composerDrafts };
      delete composerDrafts[from];
      // 目标已有草稿时以目标为准（用户已经在那边打了新的），不覆盖
      if (!composerDrafts[to]) composerDrafts[to] = cur;
      return { composerDrafts };
    });
  },

  // ---- 每会话模型快照（展示层，运行时态）----
  setSessionModel: (sessionPath, m) => {
    if (!sessionPath) return;
    set((s) => {
      const key = resolveStoreSessionKey(s, sessionPath);
      return { sessionModels: upsertByNormalizedKey(s.sessionModels, key, m) };
    });
  },

  // ---- tempKey → 真实 sessionFile 绑定（2026-10-25）----
  bindTempRealPath: (tempKey, realPath) => {
    if (!tempKey.startsWith(TEMP_KEY_PREFIX) || !realPath) return;
    if (realPath.startsWith(TEMP_KEY_PREFIX)) return; // 仍是假 key，没意义
    set((s) => {
      if (s.tempRealPath[tempKey] === realPath) return s;
      // 同一个真实 path 只允许被一个 tempKey 绑定（后来的不覆盖先来的）
      for (const [k, v] of Object.entries(s.tempRealPath)) {
        if (v === realPath && k !== tempKey) return s;
      }
      return { tempRealPath: { ...s.tempRealPath, [tempKey]: realPath } };
    });
  },
  migrateTempRealPath: (from, to) => {
    set((s) => {
      const bound = s.tempRealPath[from];
      if (!bound) return s;
      const tempRealPath = { ...s.tempRealPath };
      delete tempRealPath[from];
      return { tempRealPath };
    });
  },
  unbindTempRealPath: (tempKey) => {
    set((s) => {
      if (!(tempKey in s.tempRealPath)) return s;
      const tempRealPath = { ...s.tempRealPath };
      delete tempRealPath[tempKey];
      return { tempRealPath };
    });
  },
  markPendingLocalSession: (path, ttlMs = 120_000) => {
    if (!path) return;
    set((s) => ({ pendingLocalSessions: { ...s.pendingLocalSessions, [path]: Date.now() + ttlMs } }));
  },
  suppressSession: (path, ttlMs = 5 * 60_000) => {
    if (!path) return;
    set((s) => ({ suppressedSessions: { ...s.suppressedSessions, [path]: Date.now() + ttlMs } }));
  },
  markUncommitted: (path) => {
    if (!path) return;
    set((s) => {
      if (s.uncommittedSessions[path]) return s;
      return { uncommittedSessions: { ...s.uncommittedSessions, [path]: true } };
    });
  },
  commitSession: (path) => {
    if (!path) return;
    set((s) => {
      if (!s.uncommittedSessions[path]) return s;
      const uncommittedSessions = { ...s.uncommittedSessions };
      delete uncommittedSessions[path];
      // 提交后条目的保留权从 uncommitted 交给 pendingLocal（再给 2 分钟）：
      // omp 只在 turn 结束时才 flush .jsonl，提交瞬间扫盘还看不到它，给足落盘时间。
      return {
        uncommittedSessions,
        pendingLocalSessions: { ...s.pendingLocalSessions, [path]: Date.now() + 120_000 },
      };
    });
  },
  migrateUncommitted: (from, to) => {
    if (!from || !to || from === to) return;
    set((s) => {
      if (!s.uncommittedSessions[from]) return s;
      const uncommittedSessions = { ...s.uncommittedSessions };
      delete uncommittedSessions[from];
      uncommittedSessions[to] = true;
      return { uncommittedSessions };
    });
  },

  setLastModelForSession: (sessionPath, m) => {
    set((s) => {
      const key = resolveStoreSessionKey(s, sessionPath);
      return {
        lastModel: m,
        lastModelMap: upsertByNormalizedKey(s.lastModelMap, key, m),
        sessionModels: upsertByNormalizedKey(s.sessionModels, key, m),
      };
    });
    // 写回磁盘
    get().persistWorkspaces();
  },

  seedSessionModel: (sessionPath, m) => {
    set((s) => {
      const key = resolveStoreSessionKey(s, sessionPath);
      return {
        lastModelMap: upsertByNormalizedKey(s.lastModelMap, key, m),
        sessionModels: upsertByNormalizedKey(s.sessionModels, key, m),
      };
    });
    get().persistWorkspaces();
  },

  migrateLastModelKey: (from, to) => {
    const s = get();
    const m = s.lastModelMap[from];
    // 展示层快照同样跟随迁移（key 变了，缓存也要跟着换，否则切回来拿不到自己的模型）
    const sessionModels = { ...s.sessionModels };
    const sm = sessionModels[from];
    if (sm) {
      delete sessionModels[from];
      if (!sessionModels[to]) sessionModels[to] = sm;
    }
    if (!m) {
      if (sm) set({ sessionModels });
      return;
    }
    const next = { ...s.lastModelMap };
    delete next[from];
    if (!next[to]) next[to] = m;
    set({ lastModelMap: next, sessionModels });
    get().persistWorkspaces();
  },

  removeLastModelKey: (sessionPath) => {
    const s = get();
    const hasSm = !!s.sessionModels[sessionPath];
    const sessionModels = { ...s.sessionModels };
    if (hasSm) delete sessionModels[sessionPath];
    if (!s.lastModelMap[sessionPath]) {
      if (hasSm) set({ sessionModels });
      return;
    }
    const next = { ...s.lastModelMap };
    delete next[sessionPath];
    set({ lastModelMap: next, sessionModels });
    get().persistWorkspaces();
  },

  clearSessionStatus: (sessionPath) =>
    set((s) => {
      if (!s.unreadSessions[sessionPath] && !s.sessionErrors[sessionPath]) return s;
      const unreadSessions = { ...s.unreadSessions };
      const sessionErrors = { ...s.sessionErrors };
      delete unreadSessions[sessionPath];
      delete sessionErrors[sessionPath];
      return { unreadSessions, sessionErrors };
    }),

  markSessionError: (sessionPath, message) =>
    set((s) => {
      // 幂等：同会话重复出错不覆盖首条（首条通常是根因）
      if (s.sessionErrors[sessionPath]) return s;
      return { sessionErrors: { ...s.sessionErrors, [sessionPath]: message } };
    }),

  migrateSessionStatus: (from, to) =>
    set((s) => {
      const unread = s.unreadSessions[from];
      const err = s.sessionErrors[from];
      if (unread === undefined && err === undefined) return s;
      const unreadSessions = { ...s.unreadSessions };
      const sessionErrors = { ...s.sessionErrors };
      delete unreadSessions[from];
      delete sessionErrors[from];
      if (unread) unreadSessions[to] = true;
      if (err) sessionErrors[to] = err;
      return { unreadSessions, sessionErrors };
    }),

  upsertWorkspace: (ws) =>
    set((s) => {
      const idx = s.workspaces.findIndex((w) => w.id === ws.id);
      const next = idx >= 0
        ? s.workspaces.map((w, i) => (i === idx ? { ...w, ...ws } : w))
        : [...s.workspaces, ws];
      // 不再隐式改 currentWorkspaceId —— 「发现/更新一个工作区」与「聚焦它」是两件事。
      // 需要聚焦的入口（onAddWorkspace）已显式调 setCurrentWorkspaceId。
      return { workspaces: next };
    }),

  archiveWorkspace: (id) =>
    set((s) => {
      const ws = s.workspaces.find((w) => w.id === id);
      if (!ws) return s;
      const next = s.workspaces.filter((w) => w.id !== id);
      const newCurrent = s.currentWorkspaceId === id
        ? (next[0]?.id ?? null)
        : s.currentWorkspaceId;
      return {
        workspaces: next,
        archived: [...s.archived, ws],
        currentWorkspaceId: newCurrent,
      };
    }),

  restoreWorkspace: (id) =>
    set((s) => {
      const ws = s.archived.find((w) => w.id === id);
      if (!ws) return s;
      // 从 removedCwds 摘掉（若该 cwd 之前被彻底删过，恢复时重新允许补全/显示）
      const removedCwds = s.removedCwds.filter((c) => c !== ws.cwd.toLowerCase());
      return {
        archived: s.archived.filter((w) => w.id !== id),
        workspaces: [...s.workspaces, ws],
        currentWorkspaceId: ws.id,
        removedCwds,
      };
    }),

  deleteArchivedWorkspace: (id) =>
    set((s) => {
      const ws = s.archived.find((w) => w.id === id);
      if (!ws) return s;
      // 记录"用户主动彻底删过的 cwd"，启动补全时跳过，避免删了又自动复活
      const removedCwds = Array.from(new Set([...s.removedCwds, ws.cwd.toLowerCase()]));
      return {
        archived: s.archived.filter((w) => w.id !== id),
        removedCwds,
      };
    }),

  renameWorkspace: (id, displayName) =>
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, displayName } : w)),
    })),

  renameSession: (path, name) => {
    set((s) => {
      const key = resolveStoreSessionKey(s, path);
      return { sessionNames: upsertByNormalizedKey(s.sessionNames, key, name) };
    });
    // 持久化到 workspaces.json（迁移 __new_ 临时 key 时 store 也会同步 key）
    get().persistWorkspaces();
  },

  toggleWorkspaceCollapsed: (id) =>
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, collapsed: !w.collapsed } : w)),
    })),

  setWorkspaceApprovalMode: (id, mode) => {
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, approvalMode: mode } : w)),
      archived: s.archived.map((w) => (w.id === id ? { ...w, approvalMode: mode } : w)),
    }));
    get().persistWorkspaces();
  },

  currentWorkspace: () => {
    const s = get();
    return s.workspaces.find((w) => w.id === s.currentWorkspaceId) ?? null;
  },

  persistWorkspaces: () => {
    // issue 10：并发/高频写入去抖。多次触发时仅在静默 120ms 后写一次，
    // 且 flush 时读取最新 store 状态构建 file，避免用旧数据覆盖新数据。
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      // 测试环境（node）无 window：防抖定时器可能在测试文件结束后才触发，
      // 此时 rpc-client 的 window.omp 不存在，静默跳过持久化（避免 unhandled rejection）
      if (typeof window === 'undefined') return;
      const s = get();
      const file: WorkspacesFile = {
        version: 1,
        workspaces: s.workspaces,
        currentId: s.currentWorkspaceId,
        archived: s.archived,
        removedCwds: s.removedCwds,
        lastModel: s.lastModel,
        lastModelMap: s.lastModelMap,
        enabledModels: s.enabledModels,
        systemPrompt: s.systemPrompt,
        appearance: s.appearance,
        hooks: s.hooks,
        inputBehavior: s.inputBehavior,
        intentTracing: s.intentTracing,
        showIntermediateText: s.showIntermediateText,
        sessionNames: s.sessionNames,
      };
      // 动态 import 避免循环依赖（rpc-client 也 import store）
      void import('./rpc-client').then(({ rpc }) => {
        void rpc.saveWorkspaces(file, s.workspacesVersion).then((res) => {
          if (res && typeof res === 'object' && typeof res.workspacesVersion === 'number') {
            set({ workspacesVersion: res.workspacesVersion });
          }
        }).catch((e) => {
          const ce = e as { code?: string; latestFile?: WorkspacesFile; workspacesVersion?: number };
          if (ce?.code === 'WORKSPACES_CONFLICT' && ce.latestFile) {
            const lf = ce.latestFile;
            set({
              workspaces: lf.workspaces,
              archived: lf.archived ?? [],
              removedCwds: lf.removedCwds ?? [],
              currentWorkspaceId: lf.currentId ?? null,
              systemPrompt: lf.systemPrompt,
              appearance: lf.appearance,
              hooks: lf.hooks,
              inputBehavior: lf.inputBehavior ?? 'guide',
              intentTracing: lf.intentTracing ?? false,
              showIntermediateText: lf.showIntermediateText ?? true,
              sessionNames: lf.sessionNames ?? {},
              enabledModels: lf.enabledModels,
              workspacesVersion: ce.workspacesVersion,
            });
            get().pushToast('工作空间配置已被其他客户端修改，已同步最新状态', 'warning');
            return;
          }
          get().pushToast(`保存工作空间配置失败：${e instanceof Error ? e.message : String(e)}`, 'error');
        });
      });
    }, 120);
  },

  enqueueUi: (req) =>
    set((s) => (s.uiQueue.some((q) => q.id === req.id) ? s : { uiQueue: [...s.uiQueue, req] })),
  dequeueUi: (id) => set((s) => ({ uiQueue: s.uiQueue.filter((q) => q.id !== id) })),

  setPermAllow: (sessionPath, toolName) => {
    const key = `${sessionPath}::${toolName.toLowerCase()}`;
    set((s) => ({ permAllow: { ...s.permAllow, [key]: true } }));
  },
  isPermAllowed: (sessionPath, toolName) => {
    const key = `${sessionPath}::${toolName.toLowerCase()}`;
    return get().permAllow[key] === true;
  },

  resetChat: () => {
    const st = get();
    const path = st.currentSessionPath ?? '';
    // 没有当前会话时不创建 key='' 的幽灵条目（issue 12）
    if (!path) return;
    const sessionsMap = { ...st.sessionsMap, [path]: [] };
    const procStateMap = {
      ...st.procStateMap,
      [path]: { status: 'online' as const, isStreaming: false, isAborting: false },
    };
    const hydratedSessions = { ...st.hydratedSessions, [path]: true as const };
    set({ sessionsMap, hydratedSessions, procStateMap, messages: [], isStreaming: false, isAborting: false, subagents: [], subagentsAt: 0 });
  },

  ensureOnline: async (sessionPath, opts) => {
    const s = get();
    if (!sessionPath) return false;
    const resolvedKey = resolveStoreSessionKey(s, sessionPath);
    const ps = findByNormalizedKey(s.procStateMap, resolvedKey);
    if (ps?.status === 'online' && !opts?.model && !opts?.restore) return true;
    // temp 会话进程离线（被杀/淘汰/退出）时绝不直接 acquire：
    // tempKey 在磁盘上不存在，acquire 会全新 spawn 出第二个 .jsonl
    // （实证 2026-09-14 bet_zp：输入框聚焦 ensureOnline(tempKey) 裂出 01a0a048）。
    // 留给 onSend 的 resolveSessionKey 先迁移到落盘 realPath 再 acquire。
    if (resolvedKey.startsWith('__new_')) return false;
    const session = s.sessions.find((x) => pathsEqual(x.path, resolvedKey));
    const ws = session && s.workspaces.find((w) => cwdKey(w.cwd) === cwdKey(session.cwd));
    const cwd = ws?.cwd ?? session?.cwd;
    if (!cwd) return false;
    const mode = ws?.approvalMode ?? 'yolo';
    try {
      const acq = await window.omp.acquire(resolvedKey, cwd, mode, opts);
      const effectivePath = acq?.sessionPath || resolvedKey;
      get().setReady(true);
      get().setProcState(effectivePath, { status: 'online' });
      return true;
    } catch (err) {
      const missingModel = parseModelRestoreError(err);
      if (missingModel) {
        get().setModelRestorePrompt({
          sessionPath: resolvedKey,
          cwd,
          approvalMode: mode,
          missingModel,
          restore: opts?.restore,
        });
      }
      return false;
    }
  },
  setProcState: (sessionPath, partial) =>
    set((s) => {
      const key = resolveStoreSessionKey(s, sessionPath);
      const prev = s.procStateMap[key] ?? findByNormalizedKey(s.procStateMap, key);
      return {
        procStateMap: upsertByNormalizedKey(s.procStateMap, key, {
          ...(prev ?? { status: 'online', isStreaming: false, isAborting: false }),
          ...partial,
        } as ProcState),
      };
    }),

  pushToast: (text, level = 'info', opts) => {
    const id = ++toastSeq;
    set((s) => {
      // 0.5.40：同一会话的崩溃提醒只保留一条——重连成功时把「已断开」那条
      // 原地换成「已重连但不会自动继续」，避免右下角叠两条。
      const base = opts?.action === 'resend' && opts.sessionPath
        ? s.toasts.filter((t) => !(t.action === 'resend' && t.sessionPath === opts.sessionPath))
        : s.toasts;
      return { toasts: [...base, { id, text, level, ...opts }] };
    });
    // 0.5.39：带动作/需用户注意的红色提醒不自动消失，必须点按钮或 × 才关。
    if (opts?.sticky) return;
    setTimeout(() => {
      // 按 id 精确过滤：手动关闭后此处仍为 no-op，无重复删除副作用
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 5000);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  markCrashInterrupted: (sessionPath, info) => {
    const s = get();
    const prev = s.crashInterrupted[sessionPath];
    const now = Date.now();
    // 同一次崩溃会同时触发 onExit / resume 帧 / 读盘历史三处判据：
    // 5 分钟内只算一次，不重复弹 toast；后到的判据可以补齐缺失的 lastUserText。
    if (prev && now - prev.at < 5 * 60 * 1000) {
      if (!prev.lastUserText && info.lastUserText) {
        set({ crashInterrupted: { ...s.crashInterrupted, [sessionPath]: { ...prev, lastUserText: info.lastUserText } } });
      }
      return false;
    }
    set({ crashInterrupted: { ...s.crashInterrupted, [sessionPath]: { ...info, at: now } } });
    return true;
  },
  clearCrashInterrupted: (sessionPath) => set((s) => {
    if (!s.crashInterrupted[sessionPath] && !s.crashDismissed[sessionPath]) return {};
    const crashInterrupted = { ...s.crashInterrupted };
    const crashDismissed = { ...s.crashDismissed };
    delete crashInterrupted[sessionPath];
    delete crashDismissed[sessionPath]; // 用户重发了 → 之后的新崩溃要能再提醒
    return { crashInterrupted, crashDismissed };
  }),
  dismissCrashToast: (sessionPath) => set((s) => ({
    toasts: s.toasts.filter((t) => !(t.action === 'resend' && t.sessionPath === sessionPath)),
    crashDismissed: { ...s.crashDismissed, [sessionPath]: Date.now() },
  })),

  loadSessionMessages: (path, opts) => {
    // 从磁盘读历史（进程未拉起时显示磁盘内容）
    // 每次调用递增 epoch；callback 拿到结果时若发现 epoch 已变（说明等待期间又有新加载），
    // 就丢弃，避免把旧结果覆盖到新的 sessionsMap 上（rapid switch 时尤其重要）。
    const epoch = ++loadSeq;
    loadEpochs.set(path, epoch);
    // 竞态守卫（2026-09-13「回复不显示」排查配套）：记下读盘起始时刻的帧活跃时间。
    // 读盘期间若该会话有新帧落地，磁盘快照必然过时（omp 在 agent_end 才 flush JSONL），
    // 此时用快照覆盖 buffer 会把已流式显示的内容回滚/抹掉。配合下方 buffer 非空检查：
    //   - buffer 已有内容（实时流已写入）且读盘期间有新帧 / 仍在流式 → 放弃覆盖，buffer 为准
    //   - buffer 为空（首览/冷启动）→ 照常落盘快照（否则无历史可显示）
    const readStartFrameAt = get().procStateMap[path]?.lastFrameAt ?? 0;
    void import('./rpc-client').then(({ rpc }) => {
      return rpc.readSessionMessages(path).then((msgs) => {
        if (epoch !== loadEpochs.get(path)) return; // 已被同会话更新的加载取代，丢弃旧结果
        // 0.5.39：磁盘历史尾部若有 session_exit / aborted 终止帧，说明这个会话停在
        // 「进程崩溃、turn 被中断」的状态。用户在崩溃后重启 App 再打开会话也要看到红色提醒，
        // 所以判据落在读盘结果上，不依赖崩溃当时的帧流（omp 崩溃前不发结束帧）。
        const crash = detectCrashInterrupt(msgs);
        if (crash) reportCrashInterrupt(path, crash);
        const stNow = get();
        const psNow = stNow.procStateMap[path];
        const existing = stNow.sessionsMap[path];
        const framesArrivedDuringRead = (psNow?.lastFrameAt ?? 0) > readStartFrameAt || Boolean(psNow?.isStreaming);
        const hasAwaitingEcho = Boolean(existing?.some((m) => m.awaitingEcho));
        if (!opts?.force && existing && existing.length > 0 && (framesArrivedDuringRead || hasAwaitingEcho)) {
          pushFrameDiag({ t: Date.now(), type: 'loadSessionMessages.skipStale', sp: path, display: path === stNow.currentSessionPath, buf: existing.length });
          return; // 快照已过时或仍有待回显乐观气泡：放弃覆盖（不置 hydratedSessions）
        }
        // 重建消息列表：toolResult 不再混入正文（会被 ReactMarkdown 当成大标题），
        // 而是重建为 ToolPart 走 ToolCard（自带折叠）。其余走 contentToParts。
        const chat: ChatMessage[] = [];
        for (const m of msgs) {
          // 0.5.39：session_exit 等 role='custom' 帧是判据不是聊天内容，跳过避免生成空气泡。
          if (m.role === 'custom') continue;
          if (m.role === 'toolResult') {
            // 工具返回结果：构建 ToolPart，追加到最近一条 assistant 消息（与实时流一致）。
            const toolPart: ToolPart = {
              kind: 'tool',
              toolCallId: (m as { toolCallId?: string }).toolCallId ?? nid(),
              toolName: (m as { toolName?: string }).toolName ?? 'tool',
              status: 'done',
              args: (m as { replayArgs?: unknown }).replayArgs,
              result: (m.content ?? [])
                .map((c) => (c as { text?: string }).text ?? '')
                .join(''),
            };
            const last = chat[chat.length - 1];
            if (last && last.role === 'assistant' && !last.streaming) {
              last.parts = [...last.parts, toolPart];
            } else {
              chat.push({ id: nid(), role: 'assistant', parts: [toolPart], streaming: false });
            }
            continue;
          }
          const isError = m.stopReason === 'error';
          const errorText = isError ? (m.errorMessage ?? '请求失败') : undefined;
          let parts = contentToParts(m);
          if (parts.length === 0 && errorText) {
            parts = [{ kind: 'text', text: `⚠️ **模型请求失败**\n\n${errorText}` }];
          } else if (parts.length === 0 && m.role === 'user') {
            const imgCount = countImageBlocks(m.content);
            if (imgCount > 0) parts = imagePlaceholderParts(imgCount);
          }
          chat.push({
            id: nid(),
            role: m.role,
            parts,
            streaming: false,
            usage: toUsage(m),
            error: errorText,
            timestamp: m.timestamp,
            // 历史回放标记重建（2026-07-27 probe-followup.mjs v3 实测确认）：
            //   - steer（引导）：omp 在 JSONL 内层 message 持久化 "steering":true → 可重建 steered。
            //   - follow_up（排队）：omp 在 JSONL 上**不打任何标记**（message 与普通 prompt 逐字节相同），
            //     故 queued 无法仅从磁盘重建；重载后排队消息会渲染成普通"你"消息（仅丢小标签，内容无损）。
            //     这是 omp 的落盘限制，非本映射遗漏——有意不映射 queued（详见 MEMORY.md 关键约束 #4）。
            steered: m.role === 'user' ? Boolean((m as { steering?: boolean }).steering) : undefined,
          });
        }
        const st = get();
        const latestExisting = st.sessionsMap[path];
        if (!opts?.force && latestExisting && latestExisting.length > 0 && chat.length < latestExisting.length) {
          pushFrameDiag({ t: Date.now(), type: 'loadSessionMessages.skipShorterDisk', sp: path, display: path === st.currentSessionPath, buf: latestExisting.length });
          return; // 磁盘未 flush 导致快照短于内存 buffer：放弃覆盖（不置 hydratedSessions）
        }
        const sessionsMap = { ...st.sessionsMap, [path]: chat };
        const hydratedSessions = { ...st.hydratedSessions, [path]: true as const };
        if (path === (st.currentSessionPath ?? '')) {
          set({ sessionsMap, hydratedSessions, messages: chat });
        } else {
          set({ sessionsMap, hydratedSessions });
        }
      });
    }).catch((e) =>
      get().pushToast(`读取会话消息失败：${e instanceof Error ? e.message : String(e)}`, 'error'),
    );
  },

  appendUserMessage: (text, opts, sessionPath) => {
    const st = get();
    // 优先用调用方显式传入的 sessionPath（onSend/onGuide/onQueue 的快照）；
    // 未传时才退回 currentSessionPath（兼容旧调用点）。
    const path = sessionPath ?? st.currentSessionPath ?? '';
    // 0.5.39：用户发了新消息（onSend / steer / 排队 / 重发）＝ 已处理这次中断，红色提醒撤掉。
    get().clearCrashInterrupted(path);
    const userMsg: ChatMessage = {
      id: `u${Date.now()}_${userSeq++}`,
      role: 'user',
      timestamp: Date.now(),
      parts: [{ kind: 'text', text }],
      streaming: false,
      steered: opts?.steered ?? false,
      queued: opts?.queued ?? false,
      attachments: opts?.attachments ?? [],
      awaitingEcho: true,
    };
    const buf = st.sessionsMap[path] ? [...st.sessionsMap[path], userMsg] : [userMsg];
    const sessionsMap = { ...st.sessionsMap, [path]: buf };
    if (pathsEqual(path, st.currentSessionPath ?? '')) {
      set({ sessionsMap, messages: buf });
    } else {
      set({ sessionsMap });
    }
    return userMsg.id;
  },

  removePendingUserMessage: (sessionPath, id) => {
    const st = get();
    const buf = st.sessionsMap[sessionPath];
    if (!buf?.length) return;
    const idx = buf.findIndex((m) => m.id === id && m.awaitingEcho);
    if (idx < 0) return;
    const next = buf.filter((_, i) => i !== idx);
    const sessionsMap = { ...st.sessionsMap, [sessionPath]: next };
    set(pathsEqual(sessionPath, st.currentSessionPath ?? '') ? { sessionsMap, messages: next } : { sessionsMap });
  },

  clearUserMessageAwaitingEcho: (sessionPath, id) => {
    const st = get();
    const buf = st.sessionsMap[sessionPath];
    if (!buf?.length) return;
    const idx = buf.findIndex((m) => m.id === id && m.awaitingEcho);
    if (idx < 0) return;
    const next = [...buf];
    next[idx] = { ...next[idx]!, awaitingEcho: false };
    const sessionsMap = { ...st.sessionsMap, [sessionPath]: next };
    set(pathsEqual(sessionPath, st.currentSessionPath ?? '') ? { sessionsMap, messages: next } : { sessionsMap });
  },

  clearPendingEchoes: (sessionPath, opts) => {
    const st = get();
    const buf = st.sessionsMap[sessionPath];
    const onlyEnd = Boolean(opts?.onlyPendingEnd);
    const hasStale = onlyEnd
      ? buf?.some((m) => m.echoPendingEnd)
      : buf?.some((m) => m.awaitingEcho || m.echoPendingEnd);
    if (!buf || !hasStale) return;
    const next = buf.map((m) => {
      if (onlyEnd) return m.echoPendingEnd ? { ...m, echoPendingEnd: false } : m;
      return m.awaitingEcho || m.echoPendingEnd ? { ...m, awaitingEcho: false, echoPendingEnd: false } : m;
    });
    const sessionsMap = { ...st.sessionsMap, [sessionPath]: next };
    set(pathsEqual(sessionPath, st.currentSessionPath ?? '') ? { sessionsMap, messages: next } : { sessionsMap });
  },

  removeRestoredQueuedMessages: (sessionPath, restoredTexts, opts) => {
    const st = get();
    const buf = st.sessionsMap[sessionPath];
    let items = restoredTexts.filter((t) => t.trim() !== '');
    if (!buf?.length || items.length === 0) return;
    if (opts?.splitMergedText && items.length === 1 && items[0]!.includes('\n\n')) {
      const mergedTrim = items[0]!.trim();
      const hasExactSingle = buf.some(
        (m) => m.role === 'user' && m.awaitingEcho && (m.queued || m.steered) && textOfParts(m.parts).trim() === mergedTrim,
      );
      if (!hasExactSingle) {
        items = items[0]!.split(/\n\n+/).map((s) => s.trim()).filter(Boolean);
      }
    }
    const removed = new Set<number>();
    for (const rt of items) {
      const rtTrim = rt.trim();
      for (let i = 0; i < buf.length; i++) {
        if (removed.has(i)) continue;
        const m = buf[i];
        if (
          m
          && m.role === 'user'
          && m.awaitingEcho
          && (m.queued || m.steered)
          && (isUserEcho(m, rt) || isUserEcho(m, rtTrim) || textOfParts(m.parts).trim() === rtTrim)
        ) {
          removed.add(i);
          break;
        }
      }
    }
    if (removed.size === 0) return;
    const next = buf.filter((_, i) => !removed.has(i));
    const sessionsMap = { ...st.sessionsMap, [sessionPath]: next };
    set(pathsEqual(sessionPath, st.currentSessionPath ?? '') ? { sessionsMap, messages: next } : { sessionsMap });
  },

  applyAgentEvent: (frame) => {
    const s = get();
    // 流式看门狗：任何经此分发的帧都算"进程活跃"信号（高频帧如 message_update 足以覆盖正常生成期）
    const now = Date.now();    // 多进程：每帧带 __sessionPath 标记属于哪个会话，直接按此路由到对应缓冲槽。
    // 不再依赖 ompCurrentPath 猜测（那是单进程时代的 hack）。
    const rawTargetPath = resolveStoreSessionKey(s, (frame.__sessionPath as string | undefined) ?? '');
    if (!rawTargetPath) return; // 无会话标记的帧丢弃（不应发生）
    // sessionsMap 的 key 始终用原始格式（与 loadSessionMessages/appendUserMessage 一致），
    // 仅在 isDisplay 比较时归一化（__sessionPath 可能含 \ 而 currentSessionPath 含 /）。
    const isDisplay = pathsEqual(rawTargetPath, s.currentSessionPath ?? '');
    // 该帧是否属于"正在显示重试气泡的那个会话"（重试终结信号按会话判定，避免串台）
    const retryOwned = !!s.retrySessionPath && pathsEqual(s.retrySessionPath, rawTargetPath);
    // 兜底：重试气泡超期未收到任何终结信号（omp 结束帧丢失）→ 强制清除，防止永久常亮
    if (shouldClearStaleRetry(s.isRetrying, s.retryStartedAt, now)) {
      set({ isRetrying: false, retryInfo: '', retrySessionPath: null, retryStartedAt: 0 });
      pushFrameDiag({ t: now, type: 'retry-stale-cleared', sp: s.retrySessionPath ?? '', display: false });
    }
    // per-session 流式状态（后台会话独立维护，不污染全局 isStreaming）
    let procStreaming = s.procStateMap[rawTargetPath]?.isStreaming ?? false;
    let procAborting = s.procStateMap[rawTargetPath]?.isAborting ?? false;
    const type = frame.type as string;

    // 惰性复制：仅当真正要修改 buffer 时才复制原数组，避免每个事件都复制。
    let buffer: ChatMessage[] | null = null;
    const getBuf = (): ChatMessage[] =>
      (buffer ??= s.sessionsMap[rawTargetPath] ? [...s.sessionsMap[rawTargetPath]] : []);
    let bufferTouched = false;
    // 侧栏状态点（2026-09-16）：后台会话回合结束 → 绿点「有结果未查看」；
    // 后台会话模型请求失败 → 红点「出错」（错误文本存 sessionErrors）。
    // 当前正在显示的会话不打标（用户正看着，无需提醒）。
    let markUnread = false;
    let markErrorText: string | undefined;

    try {
    switch (type) {
      case 'agent_start': {
        procStreaming = true;
        // 新一轮任务开始：清空上一轮残留的待办列表（仅当前显示会话）
        if (isDisplay) set({ todoPhases: [] });
        break;
      }
      case 'agent_end': {
        procStreaming = false;
        procAborting = false;
        // turn 边界收尾：清掉本轮可能残留的 echoPendingEnd（例如 message_end(user) 丢失），
        // 避免后续 user message_end 正向 FIFO 误命中旧气泡；保留 awaitingEcho（queued 消息仍待回显）。
        if (s.sessionsMap[rawTargetPath]?.some((m) => m.echoPendingEnd)) {
          const buf = getBuf();
          for (let i = 0; i < buf.length; i++) {
            const m = buf[i];
            if (m?.echoPendingEnd) buf[i] = { ...m, echoPendingEnd: false };
          }
          bufferTouched = true;
        }
        // 后台会话回合完成 → 未读绿点；当前显示会话不标（用户正在看）
        if (!isDisplay) markUnread = true;
        break;
      }
      case 'message_start': {
        const msg = frame.message as AgentMessage;
        if (!msg) break;
        if (msg.role === 'user') {
          const parts = contentToParts(msg);
          const ompUserText = textOfParts(parts);
          const imgCount = countImageBlocks(msg.content);
          const buf = getBuf();
          let matchedIdx = -1;
          for (let i = 0; i < buf.length; i++) {
            const m = buf[i];
            if (m && m.role === 'user' && m.awaitingEcho && isUserEcho(m, ompUserText)) {
              matchedIdx = i;
              break;
            }
          }
          if (matchedIdx >= 0) {
            buf[matchedIdx] = { ...buf[matchedIdx]!, awaitingEcho: false, echoPendingEnd: true };
            bufferTouched = true;
          } else if (parts.length > 0 || imgCount > 0) {
            buf.push({
              id: nid(),
              role: 'user',
              parts: parts.length > 0 ? parts : imagePlaceholderParts(imgCount),
              streaming: false,
              steered: Boolean((msg as { steering?: boolean }).steering),
              timestamp: msg.timestamp ?? now,
              awaitingEcho: false,
              echoPendingEnd: true,
            });
            bufferTouched = true;
          }
          break;
        }
        if (msg.role === 'toolResult') break; // 工具输出由 tool_execution_* 建折叠 ToolCard，这里跳过避免整段文本刷屏
        // omp 的系统通知（async-result 等）以 role='custom' 落地：不进气泡，
        // 只把后台 task job 的终态同步到子智能体面板（message_end 同样跳过）
        if (msg.role === 'custom') {
          if (isDisplay && msg.customType === 'async-result') {
            const merged = syncSubagentsFromAsyncResult(msg, get().subagents);
            if (merged) set({ subagents: merged, subagentsAt: now });
          }
          break;
        }
        getBuf().push({ id: nid(), role: msg.role, parts: contentToParts(msg), streaming: true, timestamp: msg.timestamp ?? now });
        bufferTouched = true;
        break;
      }
      case 'message_update': {
        const msg = frame.message as AgentMessage | undefined;
        if (!msg || msg.role !== 'assistant') break;
        const buf = getBuf();
        for (let i = buf.length - 1; i >= 0; i--) {
          const m = buf[i];
          if (m && m.role === 'assistant' && m.streaming) {
            if (Array.isArray(msg.content)) {
              const toolParts = m.parts.filter((p): p is ToolPart => p.kind === 'tool');
              buf[i] = { ...m, parts: mergeContentAndTools(contentToParts(msg), toolParts) };
              bufferTouched = true;
            } else {
              // delta 模式（set_event_filter({ messageUpdates: "delta" })）
              const nextParts = applyDeltaToParts(m.parts, frame.assistantMessageEvent);
              if (nextParts) {
                buf[i] = { ...m, parts: nextParts };
                bufferTouched = true;
              }
            }
            break;
          }
        }
        break;
      }
      case 'message_end': {
        const msg = frame.message as AgentMessage;
        if (!msg || msg.role === 'toolResult' || msg.role === 'custom') break; // 同上：系统通知/工具输出都不落文本消息
        const isError = msg.stopReason === 'error';
        const errorText = isError
          ? (msg.errorMessage ?? `请求失败${msg.errorStatus ? ` (${msg.errorStatus})` : ''}`)
          : undefined;
        // 后台会话模型请求失败 → 红点标记（错误文本入 sessionErrors）；当前显示会话不打标
        if (errorText && !isDisplay) markErrorText = errorText;
        const buf = getBuf();
        let matched = false;
        const ompUserText = msg.role === 'user' ? textOfParts(contentToParts(msg)) : '';
        const ompUserImgCount = msg.role === 'user' ? countImageBlocks(msg.content) : 0;
        let matchIdx = -1;
        if (msg.role === 'user') {
          for (let i = 0; i < buf.length; i++) {
            const m = buf[i];
            if (
              m && m.role === 'user' && m.echoPendingEnd
              && (isUserEcho(m, ompUserText) || (ompUserText === '' && ompUserImgCount > 0 && !(m.attachments?.length)))
            ) {
              matchIdx = i;
              break;
            }
          }
        }
        if (matchIdx < 0) {
          for (let i = buf.length - 1; i >= 0; i--) {
            const m = buf[i];
            if (m && m.role === msg.role && (m.streaming || (msg.role === 'user' && isUserEcho(m, ompUserText)))) {
              matchIdx = i;
              break;
            }
          }
        }
        if (matchIdx >= 0) {
          const m = buf[matchIdx]!;
          const toolParts = m.parts.filter((p): p is ToolPart => p.kind === 'tool');
          let parts = mergeContentAndTools(contentToParts(msg), toolParts);
          if (parts.length === 0 && errorText) {
            parts = [{ kind: 'text', text: `⚠️ **模型请求失败**\n\n${errorText}\n\n请检查模型是否可用（右上角切换模型），或查看 .temp/omp-stderr-*.log。` }];
          } else if (parts.length === 0 && msg.role === 'user' && ompUserImgCount > 0 && !(m.attachments?.length)) {
            parts = imagePlaceholderParts(ompUserImgCount);
          }
          buf[matchIdx] = {
            ...m,
            parts,
            streaming: false,
            usage: toUsage(msg),
            error: errorText,
            timestamp: m.timestamp ?? msg.timestamp ?? now,
            ...(msg.role === 'user' ? { awaitingEcho: false, echoPendingEnd: false } : {}),
          };
          matched = true;
          bufferTouched = true;
        }
        // 兜底（2026-09-13）：正常流中 assistant 消息必有 message_start 建卡（streaming=true）。
        // 若 message_start 丢失/被跳过，这里原本会静默丢弃整条回复（最终回答直接消失）。
        // 改为按 finalized 消息直接追加 —— 宁可罕见场景多一条消息，也不丢最终回答。
        // 只对 assistant 兜底：user 消息由本地输入先建，omp 的回显帧再追加会重复。
        if (!matched && msg.role === 'assistant') {
          const parts = mergeContentAndTools(contentToParts(msg), []);
          if (parts.length > 0 || errorText) {
            buf.push({
              id: nid(),
              role: msg.role,
              parts: parts.length > 0
                ? parts
                : [{ kind: 'text', text: `⚠️ **模型请求失败**\n\n${errorText}` }],
              streaming: false,
              usage: toUsage(msg),
              error: errorText,
              timestamp: msg.timestamp ?? now,
            });
            bufferTouched = true;
          }
        }
        break;
      }
      case 'tool_execution_start': {
        const toolCallId = (frame.toolCallId as string) ?? nid();
        const toolName = (frame.toolName as string) ?? (frame.name as string) ?? 'tool';
        const args = frame.args;
        const intent = asStr(frame.intent);
        const part = { kind: 'tool', toolCallId, toolName, status: 'running', args, intent } as ToolPart;
        const buf = getBuf();
        let appended = false;
        for (let i = buf.length - 1; i >= 0; i--) {
          const m = buf[i];
          if (m && m.role === 'assistant') {
            buf[i] = { ...m, parts: [...m.parts, part] };
            appended = true;
            break;
          }
        }
        if (!appended) buf.push({ id: nid(), role: 'assistant', parts: [part] });
        bufferTouched = true;
        // 新一批 task 派发：用 agent 指定的 name 预建条目（含 intent），让面板在首个 progress
        // 帧之前就有内容。只补空缺、绝不改既有条目 —— omp 的 job id 全局唯一且永不重用
        // （实测重派同名 job 会被改名为 `X-2`），故撞名即意味这里的 name 是错的，
        // 真正的条目稍后由 progress 帧带来；覆盖只会毁掉既有条目的 startedAt/intent。
        if (isDisplay && toolName === 'task') {
          const known = new Set(get().subagents.map((j) => j.id));
          const fresh = primeSubagentsFromTaskArgs(args, intent).filter((j) => !known.has(j.id));
          if (fresh.length) set({ subagents: [...get().subagents, ...fresh], subagentsAt: now });
        }
        break;
      }
      case 'tool_execution_update': {
        const toolCallId = frame.toolCallId as string;
        const toolName = (frame.toolName as string) ?? (frame.name as string) ?? 'tool';
        const partialResult = frame.partialResult;
        const buf = getBuf();
        buffer = updateToolInBuffer(buf, toolCallId, (p) => ({
          ...p,
          // partialResult 实测恒为 object（文本在 content[] 里），旧代码按 string 拼接 → partial 恒为空
          partial: partialTextOf(partialResult) || p.partial,
        }));
        bufferTouched = true;
        // 子智能体进度：task 推 details.progress[]，hub/wait 推 details.jobs[]（后者带真实 status；omp 18.8+ 以 wait 取代 hub）
        if (isDisplay) {
          const incoming = toolName === 'task'
            ? subagentsFromProgress(partialResult)
            : (toolName === 'hub' || toolName === 'wait')
              ? (() => {
                  const byJobs = subagentsFromJobs(asObj(partialResult)?.details);
                  return byJobs.length ? byJobs : subagentsFromProgress(partialResult);
                })()
              : [];
          if (incoming.length) set({ subagents: mergeSubagents(get().subagents, incoming), subagentsAt: now });
        }
        break;
      }
      case 'tool_execution_end': {
        const toolCallId = frame.toolCallId as string;
        const isError = Boolean(frame.isError);
        const result = frame.result;
        const buf = getBuf();
        buffer = updateToolInBuffer(buf, toolCallId, (p) => ({
          ...p,
          status: isError ? 'error' : 'done',
          result,
        }));
        bufferTouched = true;
        // 提取 diff 到右栏面板（仅当前显示会话）
        if (isDisplay && !isError) {
          const toolName = (frame.toolName as string) ?? (frame.name as string) ?? 'tool';
          let diffText = extractDiff(result);
          // 兜底：Write 等工具的 result 不是 unified diff 格式时，
          // 从 result + args 生成变更摘要（至少显示"改了哪个文件"）
          if (!diffText) {
            // 从 buffer 中找该工具的 args（tool_execution_start 时存入）
            const toolPart = buf.flatMap((m) => m.parts).find(
              (p) => p.kind === 'tool' && p.toolCallId === toolCallId,
            ) as ToolPart | undefined;
            diffText = extractChangeSummary(result, toolName, toolPart?.args);
          }
          if (diffText) {
            const curDiffs = get().diffs;
            set({ diffs: [...curDiffs.slice(-19), { toolName, diff: diffText }] });
          }
        }
        // omp 把待办建模成 "todo" 工具：当前显示会话时，把结构化结果同步到全局 Todo 面板
        if (isDisplay && (frame.toolName === 'todo' || frame.name === 'todo')) {
          const phases = normalizeTodoPhases(result);
          if (phases) set({ todoPhases: phases });
        }
        // 子智能体终态：采信 hub / wait 的 result.details.jobs[]（带 status/durationMs/resolvedModel）。
        // task 自身的 end 帧是派发瞬间的启动快照（progress 全 pending、results 为空）→ 必须忽略。
        if (
          isDisplay &&
          (frame.toolName === 'hub' || frame.name === 'hub' || frame.toolName === 'wait' || frame.name === 'wait')
        ) {
          const jobs = subagentsFromJobs(asObj(result)?.details);
          if (jobs.length) set({ subagents: mergeSubagents(get().subagents, jobs), subagentsAt: now });
        }
        break;
      }
      // ---- M4: 压缩 / 重试 / Todo：仅当前显示会话才更新全局 UI 状态（后台会话不污染）----
      case 'auto_compaction_start': {
        if (isDisplay) set({ isCompacting: true, compactionInfo: '压缩上下文中…' });
        return;
      }
      case 'manual_compaction_start': {
        if (isDisplay) set({ isCompacting: true, compactionInfo: '手动压缩上下文中…' });
        return;
      }
      case 'auto_compaction_end':
      case 'manual_compaction_end': {
        if (isDisplay) set({ isCompacting: false, compactionInfo: '' });
        return;
      }
      case 'queue_update': {
        // omp 18.4+ / 18.10+ / 19.x：原生排队消息变更（steering / followUp / liveSteered）
        const src = (asObj(frame.queuedMessages) ?? frame) as { steering?: unknown; followUp?: unknown; liveSteered?: unknown };
        const steering = Array.isArray(src.steering) ? src.steering.filter((x): x is string => typeof x === 'string') : [];
        const followUp = Array.isArray(src.followUp) ? src.followUp.filter((x): x is string => typeof x === 'string') : [];
        const liveSteered = typeof src.liveSteered === 'number' && Number.isFinite(src.liveSteered) && src.liveSteered > 0
          ? Math.floor(src.liveSteered)
          : undefined;
        set((st) => ({
          queuedMessagesMap: {
            ...st.queuedMessagesMap,
            [rawTargetPath]: {
              steering,
              followUp,
              ...(liveSteered !== undefined ? { liveSteered } : {}),
            },
          },
        }));
        return;
      }
      case 'btw_delta': {
        if (!isDisplay) return;
        const delta = typeof frame.delta === 'string' ? frame.delta : '';
        const topicId = asStr(frame.recordId) ?? asStr(frame.topicId);
        if (!delta) return;
        set((st) => {
          const prev = st.btwPanel && pathsEqual(st.btwPanel.sessionPath, rawTargetPath)
            ? st.btwPanel
            : { open: true, sessionPath: rawTargetPath, question: '', answer: '', streaming: true, topicId };
          return {
            btwPanel: {
              ...prev,
              open: true,
              streaming: true,
              topicId: topicId ?? prev.topicId,
              answer: prev.answer + delta,
            },
          };
        });
        return;
      }
      case 'btw_record': {
        if (!isDisplay) return;
        const rec = asObj(frame.record);
        const followUps = Array.isArray(rec?.followUps) ? rec.followUps : [];
        const lastTurn = followUps.length > 0 ? asObj(followUps[followUps.length - 1]) : undefined;
        const answer = asStr(lastTurn?.answer) ?? asStr(frame.answer) ?? asStr(rec?.answer);
        const question = asStr(lastTurn?.question) ?? asStr(frame.question) ?? asStr(rec?.question);
        const topicId = asStr(frame.recordId) ?? asStr(rec?.id) ?? asStr(frame.topicId) ?? asStr(rec?.topicId);
        const status = asStr(rec?.status);
        const stillStreaming = status === 'running' || status === 'starting';
        set((st) => {
          const prev = st.btwPanel && pathsEqual(st.btwPanel.sessionPath, rawTargetPath)
            ? st.btwPanel
            : { open: true, sessionPath: rawTargetPath, question: '', answer: '', streaming: stillStreaming, topicId };
          return {
            btwPanel: {
              ...prev,
              open: true,
              streaming: stillStreaming,
              topicId: topicId ?? prev.topicId,
              question: question ?? prev.question,
              answer: (answer !== undefined && (answer !== '' || !stillStreaming)) ? answer : prev.answer,
            },
          };
        });
        return;
      }
      case 'auto_retry_start': {
        if (isDisplay) {
          const attempt = (frame.attempt ?? frame.retryCount ?? '?') as number | string;
          const max = (frame.maxAttempts ?? frame.maxRetries ?? '?') as number | string;
          set({
            isRetrying: true,
            retryInfo: `重试中 (${attempt}/${max})…`,
            retrySessionPath: rawTargetPath,
            retryStartedAt: now,
          });
        }
        return;
      }
      case 'auto_retry_end': {
        // 只终结归属自己的那一份（多会话并发时不会误清别人的气泡）
        if (!s.retrySessionPath || pathsEqual(s.retrySessionPath, rawTargetPath)) {
          set({ isRetrying: false, retryInfo: '', retrySessionPath: null, retryStartedAt: 0 });
        }
        return;
      }
      case 'todo_reminder': {
        if (isDisplay) {
          const todoPhases = (frame.todoPhases ?? frame.phases) as TodoPhase[] | undefined;
          if (todoPhases) set({ todoPhases });
        }
        return;
      }
      case 'todo_auto_clear': {
        if (isDisplay) set({ todoPhases: [] });
        return;
      }
      default:
        // 未知类型：不复制、不写入，直接返回原引用，避免无谓的 set / 渲染
        return;
    }

    const updates: Partial<AppState> = {
      // 更新该会话的 per-session 进程状态（agent_start/agent_end 会用到）
      procStateMap: {
        ...s.procStateMap,
        [rawTargetPath]: {
          ...(s.procStateMap[rawTargetPath] ?? { status: 'online' as const, isStreaming: false, isAborting: false }),
          status: 'online' as const,
          isStreaming: procStreaming,
          isAborting: procAborting,
          // 看门狗：刷新活跃时间；有新帧即解除卡死标记（恢复活跃 = 警报自动消除）
          lastFrameAt: now,
          stuckSince: undefined,
        } as ProcState,
      },
    };
    if (markUnread) {
      updates.unreadSessions = { ...s.unreadSessions, [rawTargetPath]: true };
    }
    if (markErrorText) {
      updates.sessionErrors = { ...s.sessionErrors, [rawTargetPath]: markErrorText };
    }
    // 重试气泡终结：该会话出现了「正在干活」的帧 → omp 已越过退避重试阶段（见 RETRY_WORK_FRAME_TYPES）。
    // 这是 auto_retry_end 丢失时的主要兜底，保证气泡不会跨回合常亮。
    if (retryOwned && RETRY_WORK_FRAME_TYPES.has(type)) {
      updates.isRetrying = false;
      updates.retryInfo = '';
      updates.retrySessionPath = null;
      updates.retryStartedAt = 0;
    }
    if (bufferTouched) {
      updates.sessionsMap = { ...s.sessionsMap, [rawTargetPath]: buffer! };
      if (isDisplay) updates.messages = buffer!;
    }
    if (isDisplay) {
      // 显示的就是在跑的会话：同步全局 isStreaming/isAborting 供 ChatView/InputBox
      updates.isStreaming = procStreaming;
      updates.isAborting = procAborting;
    }
    // 自愈（2026-09-13「agent 已回复但 UI 不显示」bug）：回合终点强制把显示数组对齐到会话缓冲。
    // 无论中间哪个环节（路由失配 / 异步读盘覆盖 / 丢失更新）导致 messages 落后于 sessionsMap，
    // agent_end 时 omp 已 flush JSONL、buffer 必含完整回合 —— 以 buffer 为准同步显示，
    // 用户不再需要"再发一条消息才能看到上一条回复"。
    if (type === 'agent_end' && isDisplay) {
      const finalBuf = updates.sessionsMap?.[rawTargetPath] ?? s.sessionsMap[rawTargetPath];
      if (finalBuf) updates.messages = finalBuf;
    }
    set(updates);
    pushFrameDiag({
      t: now,
      type,
      sp: rawTargetPath,
      display: isDisplay,
      buf: (updates.sessionsMap?.[rawTargetPath] ?? s.sessionsMap[rawTargetPath])?.length,
      msgs: isDisplay ? get().messages.length : undefined,
    });
    } catch (err) {
      // 帧处理抛异常：记入诊断日志（该帧丢失可见化），不中断后续帧处理。
      const errMsg = err instanceof Error ? err.message : String(err);
      pushFrameDiag({
        t: now,
        type,
        sp: rawTargetPath,
        display: isDisplay,
        err: errMsg,
      });
      // 0.5.21：err 同时落盘（节流 30s，避免刷爆日志文件）。内存环形缓冲只有 600 条，
      // 长时间卡死会被滚动吞掉——01a0cc6c 事故就是事后无从查起。
      if (now - lastFrameErrLoggedAt > 30_000) {
        lastFrameErrLoggedAt = now;
        exportDiagLines([`!! frame-error type=${type} sp=${rawTargetPath} display=${isDisplay} err=${errMsg}`]);
      }
      console.error('[omp-frame-error]', type, err);
    }
  },
}));

function updateToolInBuffer(
  buffer: ChatMessage[],
  toolCallId: string,
  fn: (p: ToolPart) => ToolPart,
): ChatMessage[] {
  // 只替换真正含该工具卡的消息，其余保持原引用——否则每个 tool_execution_update 帧
  // （task 进度约 150ms 一帧）都会让全部消息换新身份，stabilizeTurns / AssistantTurn 的
  // memo 全部失效、窗口内所有回合每帧重解析 markdown（2026-09-27 流式卡死同一根因）。
  return buffer.map((m) =>
    m.parts.some((p) => p.kind === 'tool' && p.toolCallId === toolCallId)
      ? {
          ...m,
          parts: m.parts.map((p) =>
            p.kind === 'tool' && p.toolCallId === toolCallId ? fn(p) : p,
          ),
        }
      : m,
  );
}

// ---- 子智能体（omp `task` 工具派生的 agent 作业）归一化 ----
// 三个数据源形状各异，全部逐字段 typeof 守卫（strict + noUncheckedIndexedAccess）：
//  1) tool_execution_update|task 的 partialResult.details.progress[]：约 150ms 一帧，运行中主力
//  2) hub 的 details.jobs[]（update / end 都有）：带真实 status/durationMs
//  3) async-result（custom 消息）的 details.jobs[]（键名是 jobId）+ content 里的 <task-result status>
// 注：task 自己的 tool_execution_end 在派发瞬间就到达，progress 全是启动快照，终态不能从那里取。

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}
function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}
function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** omp 的 partialResult 恒为 object（实测 150/150 帧），进度文本在 content[] 里。
 *  content 是**累积**语义（非增量）→ 调用方直接整体替换，不要字符串拼接。 */
function partialTextOf(partialResult: unknown): string {
  const content = asObj(partialResult)?.content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const c of content) {
    const cc = asObj(c);
    if (cc && cc.type === 'text') out += asStr(cc.text) ?? '';
  }
  return out;
}

/** omp 的真实状态词表 —— `<task-result status>` 只取 4 值：completed / `failed (exit N)` /
 *  cancelled / merge failed（omp 源码 `#X` 实测），progress 另见 aborted。全部覆盖，
 *  未知值才退 pending（hub 的 jobs 项有实测无 status 的情况）。 */
function subagentStatus(v: unknown): SubagentJob['status'] {
  if (v === 'pending' || v === 'running' || v === 'completed' || v === 'failed' || v === 'cancelled') return v;
  if (v === 'done') return 'completed';
  if (typeof v === 'string') {
    if (/^(failed|error|merge failed)/i.test(v)) return 'failed';
    if (/^(aborted|cancel)/i.test(v)) return 'cancelled';
  }
  return 'pending';
}

/** 状态单调推进用：终态不可被回退（hub 快照可能仍是 running，而本地已知 completed）。 */
const SUBAGENT_RANK: Record<SubagentJob['status'], number> = {
  pending: 0, running: 1, completed: 2, failed: 2, cancelled: 2,
};

/** 归一化单条 job/progress 记录。id 取 `id`（progress/hub）或 `jobId`（async-result）；无 id 的直接丢弃。 */
function toSubagentJob(raw: unknown): SubagentJob | null {
  const o = asObj(raw);
  if (!o) return null;
  const id = asStr(o.id) ?? asStr(o.jobId);
  if (!id) return null;
  return {
    id,
    status: subagentStatus(o.status),
    agent: asStr(o.agent),
    agentSource: asStr(o.agentSource),
    assignment: asStr(o.assignment),
    startedAt: Date.now(),
    durationMs: asNum(o.durationMs),
    resolvedModel: asStr(o.resolvedModel),
    modelRole: asStr(o.modelRole),
    toolCount: asNum(o.toolCount),
    tokens: asNum(o.tokens),
    contextTokens: asNum(o.contextTokens),
    contextWindow: asNum(o.contextWindow),
    errorText: asStr(o.errorText),
  };
}

/** tool_execution_update|task：progress[] 本身就是 task 专用（项里没有 type 字段）。 */
function subagentsFromProgress(partialResult: unknown): SubagentJob[] {
  const progress = asObj(asObj(partialResult)?.details)?.progress;
  if (!Array.isArray(progress)) return [];
  const out: SubagentJob[] = [];
  for (const p of progress) {
    const job = toSubagentJob(p);
    if (job) out.push(job);
  }
  return out;
}

/** hub / async-result 的 details.jobs[]：混有 bash 型后台 job → 必须筛 type==='task'（用户决策：只报子智能体）。 */
function subagentsFromJobs(details: unknown): SubagentJob[] {
  const jobs = asObj(details)?.jobs;
  if (!Array.isArray(jobs)) return [];
  const out: SubagentJob[] = [];
  for (const j of jobs) {
    if (asObj(j)?.type !== 'task') continue;
    const job = toSubagentJob(j);
    if (job) out.push(job);
  }
  return out;
}

/** `task` 工具的 args.tasks[]（{agent,name,task}）→ 预建 pending 条目。
 *  顺带把本次派发的 intent 写进条目（回答用户"在等什么"的直接信号，语言不固定，原样展示）。 */
function primeSubagentsFromTaskArgs(args: unknown, intent?: string): SubagentJob[] {
  const tasks = asObj(args)?.tasks;
  if (!Array.isArray(tasks)) return [];
  const out: SubagentJob[] = [];
  for (const t of tasks) {
    const o = asObj(t);
    const id = asStr(o?.name);
    if (!id) continue;
    out.push({
      id,
      status: 'pending',
      agent: asStr(o?.agent),
      assignment: asStr(o?.task),
      intent,
      startedAt: Date.now(),
      provisional: true,
    });
  }
  return out;
}

/** async-result 的 content 里每个 job 一段 `<task-result id="X" agent="Y" status="Z">`。
 *  jobs[] 项不带 status（实测），真实终态只能从这里取。 */
const TASK_RESULT_RE = /<task-result\s+id="([^"]+)"\s+agent="([^"]*)"\s+status="([^"]*)"/g;

function taskResultStatuses(msg: AgentMessage): Map<string, { agent?: string; raw: string }> {
  const out = new Map<string, { agent?: string; raw: string }>();
  const raw: unknown = msg.content;
  const text = typeof raw === 'string'
    ? raw
    : Array.isArray(raw)
      ? raw.map((c) => asStr(asObj(c)?.text) ?? '').join('\n')
      : '';
  if (!text) return out;
  for (const m of text.matchAll(TASK_RESULT_RE)) {
    const id = m[1];
    if (!id) continue;
    out.set(id, { agent: m[2] || undefined, raw: m[3] ?? '' });
  }
  return out;
}

/** async-result：后台 task job 真正完成时才推的一条 custom 消息（落在下一个 agent_start 之后）。
 *  返回合并后的完整列表；无可用内容时返回 null（调用方据此跳过 set）。 */
function syncSubagentsFromAsyncResult(msg: AgentMessage, prev: SubagentJob[]): SubagentJob[] | null {
  const incoming = subagentsFromJobs(msg.details);
  if (!incoming.length) return null;
  const statuses = taskResultStatuses(msg);
  for (const j of incoming) {
    const st = statuses.get(j.id);
    if (!st) continue;
    j.agent ??= st.agent;
    j.status = subagentStatus(st.raw);
    // 非完成态都留原文："failed (exit 1)" / "cancelled" / "merge failed"，比裸状态有信息量
    if (j.status !== 'completed') j.errorText = st.raw;
  }
  return mergeSubagents(prev, incoming);
}

/** 按 id 合并：状态单调推进（终态不被回退），缺失字段保留旧值，已有条目保留原 startedAt。
 *  入参恒为帧数据（真实 id），据此淘汰被改名的占位条目。 */
function mergeSubagents(prev: SubagentJob[], incoming: SubagentJob[]): SubagentJob[] {
  const byId = new Map(prev.map((j) => [j.id, j]));
  const incomingIds = new Set(incoming.map((j) => j.id));
  const superseded = new Set<string>();
  for (const inc of incoming) {
    for (const old of prev) {
      // 占位 id 本身也出现在帧里 = 它就是真 id（只是有个同前缀兄弟，如 Review 与 Review-UI），不能淘汰
      if (incomingIds.has(old.id)) continue;
      if (old.provisional && old.status === 'pending' && inc.id.startsWith(`${old.id}-`)) superseded.add(old.id);
    }
  }
  for (const inc of incoming) {
    const old = byId.get(inc.id);
    if (!old) {
      byId.set(inc.id, inc);
      continue;
    }
    byId.set(inc.id, {
      id: inc.id,
      status: SUBAGENT_RANK[inc.status] >= SUBAGENT_RANK[old.status] ? inc.status : old.status,
      agent: inc.agent ?? old.agent,
      agentSource: inc.agentSource ?? old.agentSource,
      assignment: inc.assignment ?? old.assignment,
      intent: inc.intent ?? old.intent,
      startedAt: old.startedAt,
      durationMs: inc.durationMs || old.durationMs, // 运行中恒为 0，取有值的一侧
      resolvedModel: inc.resolvedModel ?? old.resolvedModel,
      modelRole: inc.modelRole ?? old.modelRole,
      toolCount: inc.toolCount ?? old.toolCount,
      tokens: inc.tokens ?? old.tokens,
      contextTokens: inc.contextTokens ?? old.contextTokens,
      contextWindow: inc.contextWindow ?? old.contextWindow,
      errorText: inc.errorText ?? old.errorText,
      provisional: undefined,
    });
  }
  for (const id of superseded) byId.delete(id);
  return [...byId.values()];
}

/**
 * 从 omp `todo` 工具的 tool_execution_end.result 里提取结构化待办。
 * omp 不吐 todo_reminder 帧（2026-07-26 probe 确认），待办藏在名为 "todo" 的工具里：
 *   result.details = { op, phases: [{ name, tasks: [{ content, status }] }], storage }
 * 归一化成 UI 的 TodoPhase[]（phase<-name, items<-tasks）。无有效数据时返回 null。
 */
function normalizeTodoPhases(result: unknown): TodoPhase[] | null {
  if (!result || typeof result !== 'object') return null;
  const details = (result as Record<string, unknown>).details;
  if (!details || typeof details !== 'object') return null;
  const phases = (details as Record<string, unknown>).phases;
  if (!Array.isArray(phases) || phases.length === 0) return null;
  const out: TodoPhase[] = [];
  for (const ph of phases) {
    if (!ph || typeof ph !== 'object') continue;
    const p = ph as Record<string, unknown>;
    const phaseName = typeof p.name === 'string' ? p.name : '';
    const tasks = Array.isArray(p.tasks) ? (p.tasks as unknown[]) : [];
    const items: TodoItem[] = tasks
      .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
      .map((t) => ({
        content: typeof t.content === 'string' ? t.content : String(t.content ?? ''),
        status: typeof t.status === 'string' ? t.status : undefined,
      }));
    out.push({ phase: phaseName, items });
  }
  return out.length ? out : null;
}

/**
 * 把外观配置应用到 :root 上的内联 CSS 变量（最高优先级，覆盖样式表里的主题 token）。
 * 设置页每次改动都会调用；App 启动时也调用一次以恢复上次配置。
 *  - mode：system=移除 data-mode（跟随系统媒体查询）；light/dark=设置 data-mode 属性。
 *  - fontFamily / fontSize / bgColor / accentColor：留空则清除对应变量，回退主题默认。
 */
/**
 * 把选中的主题预设注入到 <head> 的一个专用 <style> 里（覆盖 styles.css 默认 token）。
 * 未选主题（空 id）时移除该 style，回退到 styles.css 内置的默认 Apple 蓝主题。
 * 只注入当前选中的一份，切换主题即整体替换，避免多份堆积。
 */
function applyThemePreset(themeId?: string): void {
  if (typeof document === 'undefined') return;
  const STYLE_ID = 'omp-theme-preset';
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  const preset = themeId ? getThemePreset(themeId) : undefined;
  if (!preset) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    document.head.appendChild(el);
  }
  el.textContent = buildThemeCSS(preset);
}

/** '#rrggbb' / '#rgb' → 'H S% L%'；非法输入返回 null。 */
export function hexToHslTriplet(hex: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h6 = m[1]!;
  if (h6.length === 3) h6 = h6.split('').map((c) => c + c).join('');
  const r = parseInt(h6.slice(0, 2), 16) / 255;
  const g = parseInt(h6.slice(2, 4), 16) / 255;
  const b = parseInt(h6.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return `${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

export function applyAppearance(a?: AppearanceConfig | null): void {
  const root = document.documentElement;
  if (!root) return;

  // 主题预设：注入选中主题的 CSS 变量（覆盖 styles.css 默认 token），并设 data-theme
  applyThemePreset(a?.theme);
  if (a?.theme) root.setAttribute('data-theme', a.theme);
  else root.removeAttribute('data-theme');

  if (a?.mode && a.mode !== 'system') root.setAttribute('data-mode', a.mode);
  else root.removeAttribute('data-mode');

  if (a?.fontFamily) root.style.setProperty('--app-font-family', a.fontFamily);
  else root.style.removeProperty('--app-font-family');

  if (a?.fontSize && a.fontSize > 0) {
    root.style.setProperty('--app-font-size', `${a.fontSize}px`);
    root.style.setProperty('--msg-font-size', `${a.fontSize}px`);
  } else {
    root.style.removeProperty('--app-font-size');
    root.style.removeProperty('--msg-font-size');
  }

  if (a?.bgColor) {
    root.style.setProperty('--app-bg', a.bgColor);
    root.style.setProperty('--bg', a.bgColor);
  } else {
    root.style.removeProperty('--app-bg');
    root.style.removeProperty('--bg');
  }

  const accentHsl = a?.accentColor ? hexToHslTriplet(a.accentColor) : null;
  if (a?.accentColor && accentHsl) {
    root.style.setProperty('--accent', a.accentColor);
    // styles.css 的 --accent-* 存的是 HSL 分量（供 hsl(var(--x) / α) 使用），不能直接写 hex
    root.style.setProperty('--accent-brand', accentHsl);
    root.style.setProperty('--accent-main-000', accentHsl);
    root.style.setProperty('--accent-main-100', accentHsl);
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-brand');
    root.style.removeProperty('--accent-main-000');
    root.style.removeProperty('--accent-main-100');
  }
}

/**
 * 把用户导入的自定义 CSS 列表同步到 styles.css 源文件。
 * - embed：主进程把源文件内容写入 styles.css 尾部；
 * - link：主进程在 styles.css 顶部插入 @import url("file://...")；
 * - 禁用/不存在的条目会被移除。
 * 启动时调用一次，确保旧数据（或外部改动）与 styles.css 保持一致。
 */
export async function syncCustomCss(list?: CustomCssConfig[] | null): Promise<void> {
  if (typeof window === 'undefined' || !window.omp?.syncCustomCss) return;
  try {
    const r = await window.omp.syncCustomCss(list ?? []);
    if (r?.error) {
      console.error('[syncCustomCss]', r.error);
    }
  } catch (e) {
    console.error('[syncCustomCss]', e);
  }
}

/** 手动关掉崩溃 toast 后的抑制窗口：窗口内切走/切回读盘不再弹，但侧栏红点仍在。 */
const CRASH_TOAST_DISMISS_MS = 24 * 60 * 60 * 1000;

/** 0.5.39 / 0.5.40：右下角红色常驻 toast（带「重发上一条」按钮）。
 *  sticky —— 5 秒自动消失根本来不及点；同会话只保留一条（重连时换文案）。
 *  用户手动关掉后 24h 内不再弹，避免切会话读盘反复骚扰。 */
export function pushCrashInterruptToast(sessionPath: string, text: string = CRASH_INTERRUPT_TOAST): void {
  const st = useApp.getState();
  const dismissedAt = st.crashDismissed[sessionPath];
  if (dismissedAt && Date.now() - dismissedAt < CRASH_TOAST_DISMISS_MS) return;
  st.pushToast(text, 'error', { action: 'resend', sessionPath, sticky: true });
}

/**
 * 0.5.39 / 0.5.40：崩溃中断的统一上报入口。
 * 三个来源都走这里：① onExit 进程非正常退出；② 帧流里的 aborted 终止帧；③ 读盘历史尾部。
 * markCrashInterrupted 负责「同一次崩溃只弹一次 toast」；无论是否被抑制，状态都会标记
 * （侧栏红点的数据源），silent 用于调用方稍后自己弹重连提示。
 */
export function reportCrashInterrupt(
  sessionPath: string,
  info: Omit<CrashInterruptInfo, 'at'>,
  opts?: { silent?: boolean },
): boolean {
  if (!sessionPath) return false;
  const st = useApp.getState();
  // 进程退出时磁盘可能还没 flush 终止帧，直接从当前消息缓冲兜底取「上一条」。
  const lastUserText = info.lastUserText
    || lastUserTextFromChat(st.sessionsMap[sessionPath] ?? [])
    || undefined;
  const isNew = st.markCrashInterrupted(sessionPath, { ...info, lastUserText });
  if (isNew && !opts?.silent) pushCrashInterruptToast(sessionPath);
  return isNew;
}
