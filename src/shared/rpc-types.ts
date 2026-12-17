/**
 * rpc-types.ts — oh-my-pi RPC 协议类型（NDJSON over stdio）
 *
 * 来源：本机实测抓帧（见 kimi_plan.md §0.3 / M1.0）+ omp 仓库 rpc-types.ts。
 * 同步版本：omp v17（bun shim，C:\Users\<user>\.bun\bin\omp.exe）。
 *
 * 实测要点（2026-07-21，<REPO_ROOT>）：
 * - prompt 的用户文本字段是 `message`，不是 `text`/`content`/`input`（实测 text/content/input 均报
 *   "undefined is not an object (evaluating 'W.trimStart')"，唯 `message` success:true）。
 * - message_update 每帧都携带全量 message（content[] 已是累计结果），UI 直接取全量渲染即可，
 *   不必自己累加 delta；assistantMessageEvent.delta 仅作可选的打字机效果。
 * - 未知帧 type / 未知 extension_ui_request.method 必须容忍，不得抛错（启动即推 setWidget）。
 */

// ---------------------------------------------------------------------------
// 基础：内容块（message.content[] 的元素）
// ---------------------------------------------------------------------------

export interface TextContent {
  type: 'text';
  text: string;
  textSignature?: string;
}

export interface ThinkingContent {
  type: 'thinking';
  thinking: string;
  /** omp 19.4.1+：该思考块耗时（毫秒） */
  duration?: number;
  summary?: boolean;
  narration?: boolean;
}

export interface ToolCallContent {
  type: 'tool_call';
  id?: string;
  name?: string;
  arguments?: unknown;
  [k: string]: unknown;
}

/** 工具结果块（历史消息里 tool 角色消息的 content） */
export interface ToolResultContent {
  type: 'tool_result';
  toolCallId?: string;
  content?: unknown;
  isError?: boolean;
  [k: string]: unknown;
}

export type MessageContent =
  | TextContent
  | ThinkingContent
  | ToolCallContent
  | ToolResultContent
  | { type: string; [k: string]: unknown }; // 兜底：未知 content 类型不崩

// ---------------------------------------------------------------------------
// 消息
// ---------------------------------------------------------------------------

export interface UsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  reasoningTokens?: number;
  cost: UsageCost;
}

export interface AgentMessage {
  role: 'user' | 'assistant' | 'tool' | (string & {});
  content: MessageContent[];
  attribution?: string;
  timestamp?: number;
  // assistant 附加
  api?: string;
  provider?: string;
  model?: string;
  usage?: Usage;
  stopReason?: string;
  responseId?: string;
  duration?: number;
  ttft?: number;
  // 模型/请求错误（实测：stopReason:'error' 时 content 为空，错误信息在这些字段）
  errorStatus?: number;
  errorId?: number | string;
  errorMessage?: string;
  /** omp 把系统通知（async-result 等）以 role='custom' 的消息下发，
   *  类型放在 customType，结构化数据放在 details。UI 据此跳过气泡渲染并同步子智能体面板。 */
  customType?: string;
  details?: unknown;
  // issue 91: 未知字段收进显式 extra，替代宽松索引签名（避免所有属性访问退化为 unknown）
  extra?: Record<string, unknown>;
  /** 由 steer 命令产生的用户消息会带此标记（message_start / agent_end.messages 均可见）。
   *  UI 据此把"改写方向"与普通 prompt 区分渲染。 */
  steering?: boolean;
}

/** 历史回放消息：AgentMessage 基础上，由 readSessionMessages 附加工具调用参数，
 *  使磁盘加载的 toolResult 能重建出带参数摘要的 ToolCard（而非混入正文当大标题）。 */
export interface ReplayMessage extends AgentMessage {
  /** 来自匹配到的 tool_execution_start 帧的 args（如 read 的 path） */
  replayArgs?: unknown;
  // issue 91: 收紧索引签名后，回放 toolResult 需显式声明这两个字段（原先靠 [k:string]:unknown 隐式携带）
  toolCallId?: string;
  toolName?: string;
}

// ---------------------------------------------------------------------------
// client → omp：命令帧
// ---------------------------------------------------------------------------

export interface RpcCommandBase {
  id?: string;
  // issue 40: branded 写法，避免 `string` 吸收字面量联合导致 RpcCommand 判别联合失效
  type: string & {};
}

/** 内联图片引用。rpc-ui 要求图片以「对象」形式给出：
 *  - 裸字符串会被 OMP 当普通文本追加进 content（模型看不到图，deepseek 还会说 "image omitted"）；
 *  - 对象形式（type:'image' + data 或 path + mimeType）才会被 OMP 内联为真正的 {type:'image'} 图片块。
 *  契约：data 必须是「裸 base64」（不带 data: 前缀），与原生 OMP 的 ImageContent.data 完全一致。
 *  切勿传 readImageAsDataUrl 返回的完整 data:image/...;base64,... URL——OMP 侧
 *  Buffer.from(data,'base64') 会把前缀一并解码（'/' 是合法 base64 字符），
 *  得到损坏字节，导致 blob 入库为垃圾、vision 描述失败、inspect_image 无法识别
 *  （实证 session 019fc31c）。发送前用 stripDataUrlPrefix（src/renderer/utils/image-data-url.ts）去掉前缀。
 *  path 字段 0.5.27 起已停用：omp 18.3.2 的 rpc 层对 {type:'image',path} 不加载文件、
 *  直接透传进 content，请求构建时在图片处理缓存键处崩（"undefined is not an object
 *  (evaluating 'e.data.length')"，实证 session 01a10c7a）。图片必须内联 data（裸 base64），
 *  读取失败就跳过（collectImageRefs 的 onSkipped），绝不发 path 形式。 */
export interface RpcImage {
  type: 'image';
  /** 图片内容：裸 base64（不带 data: 前缀），OMP 据此内联为 {type:'image'} 块并触发 vision 路由 */
  data?: string;
  /** ⚠️ 已停用（omp 18.3.2 对 path 形式会崩 e.data.length），勿再使用 */
  path?: string;
  /** 图片 MIME，必须提供（image/png、image/jpeg、image/webp…），OMP 据此识别类型 */
  mimeType: string;
}

export interface PromptCommand extends RpcCommandBase {
  type: 'prompt';
  /** 用户输入文本（实测字段名为 message） */
  message: string;
  /** 内联图片：图片对象数组（RpcImage）。带此字段时 OMP 把图内联为 {type:'image'} 块、
   *  直接喂给模型（原生多模态走内联、快），而非把路径当文本（慢且模型看不到图）。
   *  注意：必须是对象数组，裸字符串数组会被当文本透传！ */
  images?: RpcImage[];
}

/** steer：引导当前 agent 轮次（mid-run 中断）。
 *  实测（probe-steer.mjs / probe-steer-v5.mjs）：
 *  - 字段名同 prompt 用 `message`（`text` 报 "i.startsWith" 错误）。
 *  - omp 源码注释：\"Queue a steering message to interrupt the agent mid-run.
 *    Delivered after current tool execution, skips remaining tools.\"
 *  - 生成中途发送：当前 tool 完成后立即投递 + 跳过剩余 tool + 走一次模型处理，**不打断当前 tool**。
 *  - 空闲时发送：起一个新 user 轮，消息带 `steering:true` 标记（区别于普通 prompt）。
 *  帧流里 user 消息会带 `steering:true`（message_start / agent_end.messages），UI 据此区分渲染。 */
export interface SteerCommand extends RpcCommandBase {
  type: 'steer';
  /** 引导文本（字段名同 prompt：message） */
  message: string;
  /** 内联图片（同 PromptCommand.images，图片对象数组） */
  images?: RpcImage[];
}

/** follow_up：把消息追加到当前会话末尾，等当前 agent turn 跑完后处理（不打断、不 mid-run 介入）。
 *  字段名同 prompt：message。空闲时等价于普通 prompt。 */
export interface FollowUpCommand extends RpcCommandBase {
  type: 'follow_up';
  message: string;
  /** 内联图片（同 PromptCommand.images，图片对象数组） */
  images?: RpcImage[];
}

export interface SetModelCommand extends RpcCommandBase {
  type: 'set_model';
  provider: string;
  modelId: string;
}

export interface SwitchSessionCommand extends RpcCommandBase {
  type: 'switch_session';
  /** 实测 + 源码权威（rpc-types.ts L75）：字段名是 sessionPath。
   *  值可为 .jsonl 绝对路径（正/反斜杠均可）或裸 sessionId，均 success。 */
  sessionPath: string;
  /** omp 18.6.3+：可选覆盖目标会话模型（原模型不可恢复时用） */
  provider?: string;
  modelId?: string;
}

export interface OpenSessionCommand extends RpcCommandBase {
  type: 'open_session';
  sessionPath: string;
  provider?: string;
  modelId?: string;
}

export interface SetSessionNameCommand extends RpcCommandBase {
  type: 'set_session_name';
  name: string;
}

export interface LoginCommand extends RpcCommandBase {
  type: 'login';
  providerId: string;
}

export interface SetTodosCommand extends RpcCommandBase {
  type: 'set_todos';
  phases: Array<{ name: string; tasks: TodoItem[] }>;
}

export interface GetLogoutAccountsCommand extends RpcCommandBase {
  type: 'get_logout_accounts';
  providerId: string;
}

export interface LogoutCommand extends RpcCommandBase {
  type: 'logout';
  providerId: string;
  credentialId?: number;
}

export interface LogoutResponseData {
  remainingSource?: string;
  /** omp 19.3.0+：本地凭证已清除，但上游 OAuth revoke 失败时附带的非致命错误 */
  signOutError?: string;
}

export interface SetThinkingLevelCommand extends RpcCommandBase {
  type: 'set_thinking_level';
  level: ThinkingLevel;
}

export interface SetFastModeCommand extends RpcCommandBase {
  type: 'set_fast_mode';
  enabled: boolean;
}

export interface SetSlowModeCommand extends RpcCommandBase {
  type: 'set_slow_mode';
  enabled: boolean;
}

export interface SetEventFilterCommand extends RpcCommandBase {
  type: 'set_event_filter';
  messageUpdates?: 'full' | 'delta';
  includeSubagentEvents?: boolean;
  [k: string]: unknown;
}

export interface RemoveQueuedMessageCommand extends RpcCommandBase {
  type: 'remove_queued_message';
  message: string;
  queue: 'steering' | 'followUp';
}

export interface PromoteQueuedMessageCommand extends RpcCommandBase {
  type: 'promote_queued_message';
  message: string;
}

export interface ResumeCommand extends RpcCommandBase {
  type: 'resume';
}

export interface ExportHtmlCommand extends RpcCommandBase {
  type: 'export_html';
  outputPath?: string;
}

export interface AbortAndRestoreQueueCommand extends RpcCommandBase {
  type: 'abort_and_restore_queue';
}

export interface GetSessionLeaseCommand extends RpcCommandBase {
  type: 'get_session_lease';
  sessionIds: string[];
}

export interface NavigateTreeCommand extends RpcCommandBase {
  type: 'navigate_tree';
  entryId: string;
  summarize?: boolean;
}

export interface ForkCommand extends RpcCommandBase {
  type: 'fork';
  entryId?: string;
}

export interface SetLabelCommand extends RpcCommandBase {
  type: 'set_label';
  entryId: string;
  label?: string;
}

export interface BtwCommand extends RpcCommandBase {
  type: 'btw';
  question: string;
  recordId?: string;
  inject?: boolean;
}

export interface BtwCancelCommand extends RpcCommandBase {
  type: 'btw_cancel';
  recordId?: string;
}

export interface ExtensionUIResponseCommand extends RpcCommandBase {
  type: 'extension_ui_response';
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
  timedOut?: boolean;
  always?: boolean;
  /** omp 19.1.0+：`ask` 整页 HTML 表单（method:'form'）提交数据 */
  data?: Record<string, string | number | boolean | string[]>;
}

export type RpcCommand =
  | PromptCommand
  | SteerCommand
  | FollowUpCommand
  | SetModelCommand
  | SwitchSessionCommand
  | OpenSessionCommand
  | SetSessionNameCommand
  | LoginCommand
  | SetTodosCommand
  | GetLogoutAccountsCommand
  | LogoutCommand
  | SetThinkingLevelCommand
  | SetFastModeCommand
  | SetSlowModeCommand
  | SetEventFilterCommand
  | RemoveQueuedMessageCommand
  | PromoteQueuedMessageCommand
  | ResumeCommand
  | ExportHtmlCommand
  | AbortAndRestoreQueueCommand
  | GetSessionLeaseCommand
  | NavigateTreeCommand
  | ForkCommand
  | SetLabelCommand
  | BtwCommand
  | BtwCancelCommand
  | ExtensionUIResponseCommand
  | RpcCommandBase; // 其余简单命令：{type:'get_state'|'abort'|'new_session'|'get_entries'|'get_tree'|...}

// ---------------------------------------------------------------------------
// omp → client：响应帧
// ---------------------------------------------------------------------------

export interface RpcResponse<T = unknown> {
  id?: string;
  type: 'response';
  command: string;
  success: boolean;
  data?: T;
  error?: string;
}

// ---------------------------------------------------------------------------
// omp → client：AgentSessionEvent（驱动聊天流）
// ---------------------------------------------------------------------------

/** message_update 里的流式增量事件（可选，用于打字机效果） */
export interface AssistantMessageEvent {
  type:
    | 'thinking_start' | 'thinking_delta' | 'thinking_end'
    | 'text_start' | 'text_delta' | 'text_end'
    | 'toolcall_start' | 'toolcall_delta' | 'toolcall_end'
    | string;
  contentIndex: number;
  delta?: string;
  content?: string;
  partial?: AgentMessage;
}

export interface AgentStartEvent { type: 'agent_start'; }
export interface AgentEndEvent { type: 'agent_end'; messages: AgentMessage[]; }
export interface TurnStartEvent { type: 'turn_start'; }
export interface TurnEndEvent { type: 'turn_end'; message: AgentMessage; toolResults?: unknown[]; }

export interface MessageStartEvent { type: 'message_start'; message: AgentMessage; }
export interface MessageUpdateEvent {
  type: 'message_update';
  assistantMessageEvent?: AssistantMessageEvent;
  message: AgentMessage; // 全量累计消息（渲染以此为准）
}
export interface MessageEndEvent { type: 'message_end'; message: AgentMessage; }

/** 工具执行事件（M2 实测补全字段） */
export interface ToolExecutionStartEvent {
  type: 'tool_execution_start';
  toolCallId: string;
  toolName?: string;
  name?: string;
  args?: unknown;
  /** omp 对该次工具调用的一句话意图（omp 19.0.0+ 在 RPC 模式默认关闭，开启 PI_INTENT_TRACING=1 时下发）。 */
  intent?: string;
  [k: string]: unknown;
}
export interface ToolExecutionUpdateEvent {
  type: 'tool_execution_update';
  toolCallId: string;
  toolName?: string;
  name?: string;
  partialResult?: unknown;
  [k: string]: unknown;
}
export interface ToolExecutionEndEvent {
  type: 'tool_execution_end';
  toolCallId: string;
  toolName?: string;
  result?: unknown;
  isError?: boolean;
  [k: string]: unknown;
}

export interface NoticeEvent { type: 'notice'; message?: string; level?: string; [k: string]: unknown; }
/** 实测帧：{"type":"thinking_level_changed","thinkingLevel":"low","configured":"auto","resolved":"medium"} */
export interface ThinkingLevelChangedEvent {
  type: 'thinking_level_changed';
  thinkingLevel?: ThinkingLevel;
  configured?: ThinkingLevel;
  resolved?: ThinkingLevel;
  [k: string]: unknown;
}

/** 内置命令或扩展修改模型/思考等级后的配置更新推送 */
export interface ConfigUpdateEvent {
  type: 'config_update';
  model?: ModelInfo;
  thinkingLevel?: ThinkingLevel;
  [k: string]: unknown;
}

/** omp 18.13.3+：手动压缩（/compact、RPC compact）进度事件 */
export interface ManualCompactionStartEvent { type: 'manual_compaction_start'; [k: string]: unknown; }
export interface ManualCompactionEndEvent { type: 'manual_compaction_end'; [k: string]: unknown; }

/** omp 18.4.4+：排队消息实时快照 */
export interface QueuedMessagesSnapshot {
  steering?: string[];
  followUp?: string[];
  /** 已进入流式响应或即将送出、remove_queued_message 无法触达的前导 steering 数量 */
  liveSteered?: number;
  [k: string]: unknown;
}
export interface QueueUpdateEvent {
  type: 'queue_update';
  steering?: string[];
  followUp?: string[];
  queuedMessages?: QueuedMessagesSnapshot;
  [k: string]: unknown;
}

/** omp 18.6.3+：/btw 侧边问答流事件 */
export interface BtwDeltaEvent { type: 'btw_delta'; topicId?: string; delta?: string; [k: string]: unknown; }
export interface BtwRecordEvent { type: 'btw_record'; topicId?: string; question?: string; answer?: string; status?: string; [k: string]: unknown; }

export type AgentSessionEvent =
  | AgentStartEvent | AgentEndEvent | TurnStartEvent | TurnEndEvent
  | MessageStartEvent | MessageUpdateEvent | MessageEndEvent
  | ToolExecutionStartEvent | ToolExecutionUpdateEvent | ToolExecutionEndEvent
  | NoticeEvent | ThinkingLevelChangedEvent | ConfigUpdateEvent
  | ManualCompactionStartEvent | ManualCompactionEndEvent
  | QueueUpdateEvent | BtwDeltaEvent | BtwRecordEvent
  | { type: string; [k: string]: unknown }; // 兜底：auto_compaction_*/auto_retry_*/todo_* 等

// ---------------------------------------------------------------------------
// omp → client：extension_ui_request（权限/选项/表单/OAuth/通知）
// ---------------------------------------------------------------------------

export type ExtensionUIMethod =
  | 'confirm' | 'select' | 'input' | 'editor' | 'form' | 'cancel'   // 需应答（form: omp 19.1.0+ ask 整页 HTML 表单）
  | 'notify' | 'setStatus' | 'setWidget' | 'setTitle' | 'set_editor_text' // 单向
  | 'open_url'                                            // OAuth
  | string;                                               // 兜底

export interface ExtensionUIOption {
  value: string;
  label?: string;
  description?: string;
}

/** omp 的 extension_ui_request.options 实际是字符串数组（"Approve" / "Deny"），
 *  但 type schema 早期定义成了对象。兼容两种形态：碰到 string 就当作 label=value。 */
export type ExtensionUIOptionItem = string | ExtensionUIOption;

export interface RpcSelectOptionDetail {
  description?: string;
}

export interface RpcExtensionUIRequest {
  type: 'extension_ui_request';
  id: string;
  method: ExtensionUIMethod;
  title?: string;
  message?: string;
  prompt?: string;
  options?: ExtensionUIOptionItem[];
  defaultValue?: string;
  placeholder?: string;
  /** omp 18.13.2+：input 敏感输入掩码提示（密码/Token） */
  secret?: boolean;
  /** omp 18.20.0+：select 初始高亮项及复选元数据 */
  initialIndex?: number;
  selectionMarker?: string;
  checkedIndices?: number[];
  markableCount?: number;
  /** omp 19.5.1+：select 审阅确认语义（approval: true）及每项补充详情（上游为 { description?: string }[]） */
  approval?: boolean;
  optionDetails?: Array<string | RpcSelectOptionDetail>;
  /** omp 19.1.0+：method === 'form' 整页 HTML 表单 */
  html?: string;
  timeout?: number;
  // open_url
  url?: string;
  launchUrl?: string;
  // notify / setStatus / setWidget / setTitle
  text?: string;
  level?: 'info' | 'warning' | 'error' | string;
  statusKey?: string;
  widgetKey?: string;
  // cancel
  targetId?: string;
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------
// omp → client：其他系统帧
// ---------------------------------------------------------------------------

export interface ReadyFrame {
  type: 'ready';
  /** omp 18.18.1+：是否支持 bash 命令的 excludeFromContext */
  supportsBashExcludeFromContext?: boolean;
  [k: string]: unknown;
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description?: string;
  source?: string;
  input?: { hint?: string };
  subcommands?: SlashCommand[];
}
export interface AvailableCommandsUpdateFrame {
  type: 'available_commands_update';
  commands: SlashCommand[];
}

/** 任意 omp→client 帧的联合兜底 */
export type OmpFrame =
  | ReadyFrame
  | RpcResponse
  | AgentSessionEvent
  | RpcExtensionUIRequest
  | AvailableCommandsUpdateFrame
  // issue 40: 兜底成员的 type 用 branded 写法，避免 `string` 吸收字面量联合导致判别失效
  | { type: string & {}; [k: string]: unknown };

// ---------------------------------------------------------------------------
// get_state 的 data（实测字段）
// ---------------------------------------------------------------------------

/** omp 19.1.0+ 新增 'auto'，omp 19.6.0+ 新增 'persistent'（不含 'inherit'，该值不会出现在 wire 上） */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto' | 'persistent';

export interface ModelInfo {
  id: string;
  name?: string;
  provider: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** 上游 /v1/models 的计费倍率字符串，如 "x0.00"/"x0.29"（workbuddy 网关私有字段）。
   *  仅用于 UI 展示（"免费"/"x0.29"）；非标准 OpenAI 字段，缺失即 undefined，不做默认值兜底。 */
  credits?: string;
  /** 上游 /v1/models 声明的思考能力（supports_reasoning / only_reasoning）。
   *  **只反映上游说法**，与 omp 运行时结论 `reasoning` 分开存：omp 的 discovery 不解析
   *  这两个字段，会把自定义 provider 的思考模型标成 reasoning:false，
   *  导致 set_thinking_level 永远被 clamp 回 off。修复动作靠这对字段做依据。 */
  upstreamReasoning?: boolean;
  /** 上游声明的可用思考档位（reasoning_supported_efforts），用于写 models.yml 的 thinking.efforts */
  upstreamEfforts?: ThinkingLevel[];
  /** 实测：{mode:'effort', efforts:['minimal','low','medium','high']}。
   *  efforts 是该模型实际支持的 thinking 档位——UI 只应让用户选这些，
   *  否则 omp 会 clamp 回有效值（表现为"切高档自动弹回"）。 */
  thinking?: { mode?: string; efforts?: ThinkingLevel[]; [k: string]: unknown };
  [k: string]: unknown;
}

export interface ContextUsage {
  tokens: number;
  contextWindow: number;
  percent: number;
}

export interface TodoItem { content: string; status?: string; [k: string]: unknown; }
export interface TodoPhase { phase: string; items?: TodoItem[]; [k: string]: unknown; }

export interface RpcSessionState {
  model?: ModelInfo;
  thinkingLevel?: ThinkingLevel;
  /** omp 19.x：用户配置的选择器档位（如 auto / persistent），与解析后生效的 thinkingLevel 区分 */
  configuredThinkingLevel?: ThinkingLevel;
  /** omp 19.x：当前模型实际可选的思考档位列表 */
  thinkingLevels?: ThinkingLevel[];
  /** omp 19.4.8+：续跑快捷键集合（如 ['.', 'c']） */
  continueShortcuts?: string[];
  isStreaming: boolean;
  isCompacting?: boolean;
  sessionId?: string;
  messageCount?: number;
  queuedMessageCount?: number;
  /** omp 18.4.4+：实际待发送队列快照（steering / followUp） */
  queuedMessages?: QueuedMessagesSnapshot;
  todoPhases?: TodoPhase[];
  contextUsage?: ContextUsage;
  /** omp 18.2.1+：非 TUI 客户端可用的生成吞吐（tok/s） */
  tokensPerSecond?: number;
  /** omp 18.2.1+：fast mode 可用/生效状态 */
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  /** omp 18.6.3+：slow mode（低优先级 / flex tier）状态与额度提示 */
  slowModeSupported?: boolean;
  slowModeEnabled?: boolean;
  usageLimit?: { stage?: string; resetAt?: string; [k: string]: unknown };
  /** omp 18.3.1+：RPC prompt 生命周期标识与结算状态 */
  promptId?: string;
  isSettled?: boolean;
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------
// get_available_models / get_login_providers 的 data
// ---------------------------------------------------------------------------

export interface AvailableModelsData {
  models: ModelInfo[];
  [k: string]: unknown;
}

export interface LoginProvider {
  id: string;
  name?: string;
  type?: string;
  loggedIn?: boolean;
  [k: string]: unknown;
}
export interface LoginProvidersData {
  providers: LoginProvider[];
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------
// SessionHeader（会话 JSONL 首行，M3 扫盘只读这一行）
// ---------------------------------------------------------------------------

export interface SessionHeader {
  type?: string; // 通常 'session_header' 或缺省
  id: string;
  cwd: string;
  title?: string;
  parentSession?: string;
  timestamp?: number;
  version?: number;
  [k: string]: unknown;
}
