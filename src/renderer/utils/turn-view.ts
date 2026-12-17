import type { ChatMessage, MessagePart, TextPart } from '../store';

/**
 * 回合视图（turn view）—— 用户视角的「一问一答」聚合与时间线分段。
 *
 * 背景（2026-09-13 实测本项目会话 JSONL）：omp 一次 agent run 会产出**多条** assistant 消息，
 * 每次模型响应独立成一条 —— 「思考 + 文本/计划 + 工具调用」若干条 + 最后一条「最终回答」。
 * 单条会话可含 480+ 条 assistant 消息，若逐条折叠就会出现「每次思考过程一行」；
 * 但若把所有中间文本都吞进折叠块，流式输出的计划、阶段结论与中间产物又会「一闪而过」。
 *
 * 故渲染以**回合内时间线分段**为单位：
 *
 *   [用户消息] → [折叠：连续思考/工具] → [常驻：中间计划/结论] → [折叠：后续思考/工具] → [最终回复]
 *
 * - 全部 thinking 与工具调用按连续区段合并折叠（纯工具/思考的 480 步大回合仍只有 1 条折叠条）；
 * - 全部可见正文 text（无论是否紧跟 toolCall）保留在折叠条外按原序展示，绝不闪现后消失。
 *
 * 本模块只做纯函数（不碰 React / DOM），便于用真实会话数据做单测。
 */

/** 一个回合 = 一条用户消息 + 其后连续的 assistant 消息。 */
export interface Turn {
  user?: ChatMessage;
  asst: ChatMessage[];
}

/** 按回合分组：assistant 消息并入「前面最近的回合」（即前一条用户消息所属回合）。
 *  窗口从回合中间起头（前面被裁掉）时会产生无 user 的孤立回合，此时单独渲染折叠块。 */
export function groupTurns(msgs: ChatMessage[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of msgs) {
    if (m.role === 'assistant') {
      const last = turns[turns.length - 1];
      if (last) last.asst.push(m);
      else turns.push({ asst: [m] });
    } else {
      turns.push({ user: m, asst: [] });
    }
  }
  return turns;
}

/** 回合对象身份稳定化（2026-09-27 流式卡死修复）。
 *
 *  背景：流式期间 store 的 messages 数组每帧换新引用，groupTurns 每次都产出**全新**
 *  Turn/asst 数组 → AssistantTurn 的 React.memo 浅比较每帧全部失效 → 窗口内 30 个
 *  回合的 markdown 每帧全量重解析（实测单次 commit 161~175ms，~5fps 帧流即把主线程
 *  打满，UI 卡死 312s——session 01a0c9ac，详见 .workbuddy/memory/2026-09-27.md）。
 *
 *  做法：按「同下标成员引用全等」复用旧 Turn 对象。消息只会尾部追加/流式中最后一帧
 *  被替换，同下标对齐安全；只有成员真正变化的回合换新身份，其余回合 memo 命中被跳过。
 *  会话整体切换（引用全变）时自然全部重建，行为不变。 */
export function stabilizeTurns(prev: Turn[], next: Turn[]): Turn[] {
  const out: Turn[] = new Array(next.length);
  for (let i = 0; i < next.length; i++) {
    const p = prev[i];
    const t = next[i]!;
    if (
      p
      && p.user === t.user
      && p.asst.length === t.asst.length
      && p.asst.every((m, k) => m === t.asst[k])
    ) {
      out[i] = p;
    } else {
      out[i] = t;
    }
  }
  return out;
}

/** 回合聚合统计（摘要行用）。
 *  注意 totalTokens 是**单次请求的上下文总量**（input + cacheRead + output），逐条累加会
 *  重复计数出天文数字（实测 483 条消息的回合累加得 23,391,974 —— 无意义）；
 *  只有 output / reasoningTokens 是各请求独立的生成量，才可跨请求求和。 */
export interface TurnStats {
  /** 回合内的模型响应数（= agent 步数）。omp 每次模型响应独立成一条 assistant 消息，
   *  故一"步"= 一次「思考 → 调工具」循环。摘要显示为「N 步」。 */
  steps: number;
  /** 回合内模型思考（reasoning）tokens 之和 */
  thinkingTokens: number;
  /** 回合内模型生成（输出）tokens 之和 */
  outputTokens: number;
  /** 回合内模型请求耗时之和（ms），不含工具执行时间 */
  durationMs: number;
  /** 回合起始墙钟时间（epoch ms）= 回合内最早的 assistant 消息 timestamp。
   *  omp 的 assistant 消息 timestamp 即该次模型请求的开始时刻（JSONL 实测）。 */
  startAt?: number;
  /** 回合结束墙钟时间（epoch ms）= 最晚的（timestamp + duration）。
   *  仅统计已完成的请求：流式中最后一条消息无 duration，其 endAt 取其开始时刻，摘要照常随帧刷新。 */
  endAt?: number;
}

export function computeTurnStats(msgs: ChatMessage[]): TurnStats {
  let thinkingTokens = 0;
  let outputTokens = 0;
  let durationMs = 0;
  let startAt: number | undefined;
  let endAt: number | undefined;
  for (const m of msgs) {
    thinkingTokens += m.usage?.reasoningTokens ?? 0;
    outputTokens += m.usage?.outputTokens ?? 0;
    durationMs += m.usage?.duration ?? 0;
    if (m.role === 'assistant' && typeof m.timestamp === 'number' && m.timestamp > 0) {
      if (startAt === undefined || m.timestamp < startAt) startAt = m.timestamp;
      const e = m.timestamp + (m.usage?.duration ?? 0);
      if (endAt === undefined || e > endAt) endAt = e;
    }
  }
  return { steps: msgs.length, thinkingTokens, outputTokens, durationMs, startAt, endAt };
}

/** 折叠段：一段连续的 thinking / tool 调用，在 UI 中收敛为单条可展开的「思考过程」。 */
export interface TurnFoldBlock {
  kind: 'fold';
  /** 稳定 React key（基于首个贡献 part 的稳定标识：toolCallId 或消息内同类序号，不受前置段增删影响） */
  key: string;
  parts: MessagePart[];
  stats: TurnStats;
  /** 是否显示流式态（⏳ 与实时进度）：段内含运行中工具时恒为 true；纯思考段仅在回合末尾且流式中为 true */
  streaming: boolean;
}

/** 正文段：一段连续的可见文本输出（中间计划、阶段结论、或最终回复），永不折叠。 */
export interface TurnTextBlock {
  kind: 'text';
  /** 稳定 React key（基于首个贡献 text part 的消息 id + 消息内文本序号，不受前置段增删影响） */
  key: string;
  parts: TextPart[];
  /** 来源消息仍在流式输出时为 true（不以 isLast 门控，保证非末尾流式正文仍受 300ms Markdown 节流保护） */
  streaming: boolean;
}

export type TurnBlock = TurnFoldBlock | TurnTextBlock;

export interface BuildTurnBlocksOptions {
  /** 是否在正文直接展示中间对话（与 toolCall 同条的 narration 文本）。
   *  - true（默认）：显示中间对话，仅折叠 thinking 与 tool 调用；
   *  - false：折叠中间对话，将 narration 文本一并收进折叠段，仅在折叠外保留最终回复
   *    （回合已结束且无最终回复时兜底提升末条文本）。 */
  showIntermediateText?: boolean;
}

/** 把回合内所有 assistant 消息按时间线切成交替的「折叠段」与「正文段」。
 *
 *  规则：
 *  - 连续的 thinking / tool（以及 showIntermediateText=false 时的 narration 文本）合并进同一条折叠段，
 *    避免大回合拆出上百条折叠行；
 *  - showIntermediateText=true（默认）时，任意非空白 text 均独立成正文段常驻展示，
 *    彻底杜绝「流式出来后触发 toolCall 一闪而过」的问题；
 *  - showIntermediateText=false 时，带 narration 标记的中间文本收进折叠段，正文仅留最终回复；
 *    若回合已结束却无非 narration 正文（被打断/停止），兜底提升最后一条含文本消息的正文；
 *  - 纯空白 text 不切分折叠段，避免视觉空白把相邻思考过程拆成两行；
 *  - 每条 assistant 消息的用量/步数仅计入其首次贡献的折叠段，避免同一条 `[thinking, text, tool]`
 *    消息在前后两段重复统计 tokens 与步数。 */
export function buildTurnBlocks(
  msgs: ChatMessage[],
  opts?: BuildTurnBlocksOptions,
): TurnBlock[] {
  const showIntermediate = opts?.showIntermediateText ?? true;

  // showIntermediate=false 时的被打断兜底：回合已结束且无任何非 narration 文本时，
  // 提升最后一条含非空白文本的消息的 text part，避免整轮只剩一条折叠条、正文为空。
  const promotedTexts = new Set<TextPart>();
  if (!showIntermediate) {
    const turnStreaming = msgs.some(
      (m) => m.streaming || m.parts.some((p) => p.kind === 'tool' && p.status === 'running'),
    );
    const hasFinalText = msgs.some((m) =>
      m.parts.some((p) => p.kind === 'text' && !p.narration && p.text.trim() !== ''),
    );
    if (!hasFinalText && !turnStreaming) {
      for (let i = msgs.length - 1; i >= 0; i--) {
        const texts = msgs[i]!.parts.filter(
          (p): p is TextPart => p.kind === 'text' && p.text.trim() !== '',
        );
        if (texts.length === 0) continue;
        for (const t of texts) promotedTexts.add(t);
        break;
      }
    }
  }

  type RawFold = {
    kind: 'fold';
    key: string;
    parts: MessagePart[];
    statsMsgs: ChatMessage[];
    hasStreamingMsg: boolean;
    hasRunningTool: boolean;
  };
  type RawText = {
    kind: 'text';
    key: string;
    parts: TextPart[];
    hasStreamingMsg: boolean;
  };

  const raw: (RawFold | RawText)[] = [];
  const countedForStats = new Set<ChatMessage>();

  const pushFold = (m: ChatMessage, p: MessagePart, partKey: string) => {
    const last = raw[raw.length - 1];
    let fold: RawFold;
    if (last && last.kind === 'fold') {
      fold = last;
    } else {
      fold = {
        kind: 'fold',
        key: partKey,
        parts: [],
        statsMsgs: [],
        hasStreamingMsg: false,
        hasRunningTool: false,
      };
      raw.push(fold);
    }
    fold.parts.push(p);
    if (!countedForStats.has(m)) {
      countedForStats.add(m);
      fold.statsMsgs.push(m);
    }
    if (m.streaming) fold.hasStreamingMsg = true;
    if (p.kind === 'tool' && p.status === 'running') fold.hasRunningTool = true;
  };

  for (const m of msgs) {
    let textOrd = 0;
    let thinkOrd = 0;
    for (const p of m.parts) {
      if (p.kind === 'text') {
        const ord = textOrd++;
        if (p.text.trim() === '') continue;
        const shouldFold = !showIntermediate && Boolean(p.narration) && !promotedTexts.has(p);
        if (shouldFold) {
          pushFold(m, p, `fold-text-${m.id}-${ord}`);
          continue;
        }
        const last = raw[raw.length - 1];
        if (last && last.kind === 'text') {
          last.parts.push(p);
          if (m.streaming) last.hasStreamingMsg = true;
        } else {
          raw.push({
            kind: 'text',
            key: `text-${m.id}-${ord}`,
            parts: [p],
            hasStreamingMsg: Boolean(m.streaming),
          });
        }
      } else {
        const partKey = p.kind === 'tool'
          ? `fold-tool-${m.id}-${p.toolCallId}`
          : `fold-think-${m.id}-${thinkOrd++}`;
        pushFold(m, p, partKey);
      }
    }
  }

  return raw.map((b, idx): TurnBlock => {
    const isLast = idx === raw.length - 1;
    if (b.kind === 'text') {
      return {
        kind: 'text',
        key: b.key,
        parts: b.parts,
        // 节流只看来源消息是否仍在流式输出（不以 isLast 门控）：
        // 即使同条消息已存在 tool 卡使该 text 段不在末尾，流式增量仍须走 300ms 节流，
        // 避免退化为每帧全量重解析 markdown。
        streaming: b.hasStreamingMsg,
      };
    }
    return {
      kind: 'fold',
      key: b.key,
      parts: b.parts,
      stats: computeTurnStats(b.statsMsgs),
      // 含运行中工具的折叠段无论是否末尾都保持 streaming（显示 ⏳ 与实时进度）；
      // 纯思考段仅在末尾时跟随 hasStreamingMsg，一旦同消息进入后续 text 段即收尾。
      streaming: b.hasRunningTool || (isLast && b.hasStreamingMsg),
    };
  });
}

/** tokens 紧凑格式：<1k 原样，<10k 一位小数 k，<1M 整数 k，≥1M 两位小数 M。 */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1000000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1000000).toFixed(2)}M`;
}

/** 墙钟时间 HH:MM:SS（本地时区），回合摘要里的开始/结束时刻用。 */
export function formatClock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 总用时紧凑格式：<60s 一位小数秒，≥60s 分秒（8m33s）。 */
export function formatElapsed(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s`;
}

/** 摘要行文案：`思考过程 · 39 步 · 思考 3.4k tokens · 生成 1.2k tokens · 45.3s · 19:30:12 → 19:38:45 · 总用时 8m33s`
 *  各项缺省则省略（如非推理模型无 thinkingTokens；旧会话消息无 timestamp 时无时间线段）。 */
export function formatTurnSummary(s: TurnStats): string {
  const out = s.steps > 0 ? [`思考过程 · ${s.steps} 步`] : ['思考过程'];
  if (s.thinkingTokens > 0) out.push(`思考 ${formatTokens(s.thinkingTokens)} tokens`);
  if (s.outputTokens > 0) out.push(`生成 ${formatTokens(s.outputTokens)} tokens`);
  if (s.durationMs > 0) out.push(`${(s.durationMs / 1000).toFixed(1)}s`);
  // 时间线段：开始（模型开始思考）→ 结束（回答完成），总用时为墙钟差（含工具执行时间）
  if (s.startAt !== undefined && s.endAt !== undefined && s.endAt >= s.startAt) {
    out.push(`${formatClock(s.startAt)} → ${formatClock(s.endAt)}`);
    out.push(`总用时 ${formatElapsed(s.endAt - s.startAt)}`);
  }
  return out.join(' · ');
}
