import { describe, it, expect } from 'vitest';
import type { ChatMessage, MessagePart } from '../store';
import {
  groupTurns,
  stabilizeTurns,
  buildTurnBlocks,
  computeTurnStats,
  formatTurnSummary,
  formatTokens,
  formatClock,
  formatElapsed,
} from './turn-view';

/** 便捷构造：assistant 消息，parts 由简写生成。't'=thinking, 'n'=narration 过程说明, 'x'=工具卡, 'r'=最终回答 */
function asst(parts: string, usage?: ChatMessage['usage']): ChatMessage {
  const built: MessagePart[] = parts.split('').map((c) => {
    if (c === 't') return { kind: 'thinking', text: 'think' };
    if (c === 'x') return { kind: 'tool', toolCallId: `call_${Math.random().toString(36).slice(2, 8)}`, toolName: 'read', status: 'done' } as MessagePart;
    if (c === 'n') return { kind: 'text', text: 'narration', narration: true };
    return { kind: 'text', text: 'final answer' };
  });
  return { id: `a${Math.random().toString(36).slice(2, 9)}`, role: 'assistant', parts: built, usage };
}

function user(text = 'hi'): ChatMessage {
  return { id: `u${Math.random().toString(36).slice(2, 9)}`, role: 'user', parts: [{ kind: 'text', text }] };
}

describe('groupTurns', () => {
  it('回合 = 用户消息 + 其后连续 assistant 消息（真实会话里一次 run 会有成百条）', () => {
    const msgs = [user('问题A'), asst('tx'), asst('x'), asst('r'), user('问题B'), asst('tr')];
    const turns = groupTurns(msgs);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.user!.parts[0]).toMatchObject({ text: '问题A' });
    expect(turns[0]!.asst).toHaveLength(3);
    expect(turns[1]!.user!.parts[0]).toMatchObject({ text: '问题B' });
    expect(turns[1]!.asst).toHaveLength(1);
  });

  it('回归（2026-09-13「看不到回复」）：有用户的回合必须同时带 assistant 消息', () => {
    // 曾经渲染层写成 `t.user ? 只渲用户 : 只渲 assistant`，导致所有回复被吞掉。
    // 这里守护「分组结果」这一层契约：带了用户的回合，asst 不能是空的被丢弃状态。
    const msgs = [user('1'), asst('r'), user('2'), asst('tt'), asst('tx'), asst('r')];
    const turns = groupTurns(msgs);
    const withUser = turns.filter((t) => t.user);
    expect(withUser).toHaveLength(2);
    expect(withUser.map((t) => t.asst.length)).toEqual([1, 3]);
    // 渲染层两个分支都要产出：用户消息 + assistant 回合
    const rendered = turns.flatMap((t) => [
      ...(t.user ? ['user'] : []),
      ...(t.asst.length > 0 ? ['asst'] : []),
    ]);
    expect(rendered).toEqual(['user', 'asst', 'user', 'asst']);
  });

  it('窗口从回合中间起头（前面被裁掉）→ 无用户的孤立回合，不崩', () => {
    const turns = groupTurns([asst('tx'), asst('r')]);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.user).toBeUndefined();
    expect(turns[0]!.asst).toHaveLength(2);
  });
});

describe('stabilizeTurns（2026-09-27 流式卡死修复）', () => {
  it('流式更新（仅流式回合内消息被替换）→ 未变化回合复用旧对象，流式回合换新', () => {
    const u1 = user('q1');
    const a1 = asst('r');
    const prev = stabilizeTurns([], groupTurns([u1, a1]));
    const u2 = user('q2');
    const a2 = asst('t');
    const mid = stabilizeTurns(prev, groupTurns([u1, a1, u2, a2]));
    expect(mid[0]).toBe(prev[0]); // 回合1 未变化 → 复用（memo 生效的前提是同一引用）
    // 模拟 message_update：只替换流式消息的引用（store 里 buf[i] = {...m, ...}）
    const a2b = { ...a2, parts: [...a2.parts] };
    const next = stabilizeTurns(mid, groupTurns([u1, a1, u2, a2b]));
    expect(next).toHaveLength(2);
    expect(next[0]).toBe(mid[0]);     // 未变化回合复用
    expect(next[1]).not.toBe(mid[1]); // 流式回合换新身份
  });

  it('新回合追加（新用户消息）→ 旧回合引用保持，新回合是新对象', () => {
    const u1 = user('q1');
    const a1 = asst('r');
    const prev = stabilizeTurns([], groupTurns([u1, a1]));
    const u2 = user('q2');
    const next = stabilizeTurns(prev, groupTurns([u1, a1, u2]));
    expect(next).toHaveLength(2);
    expect(next[0]).toBe(prev[0]);
    expect(next[1]).not.toBe(prev[0]);
    expect(next[1]!.user).toBe(u2);
  });

  it('会话整体切换（引用全变）→ 全部重建，不误复用', () => {
    const prev = stabilizeTurns([], groupTurns([user('a'), asst('r')]));
    const next = stabilizeTurns(prev, groupTurns([user('b'), asst('r')]));
    expect(next).toHaveLength(1);
    expect(next[0]).not.toBe(prev[0]);
    expect(next[0]!.user!.id).not.toBe(prev[0]!.user!.id);
  });

  it('回合内新增 assistant 消息（agent 步进）→ 该回合换新，其余复用', () => {
    const u = user('q');
    const m1 = asst('t');
    const prev = stabilizeTurns([], groupTurns([u, m1]));
    const m2 = asst('x');
    const next = stabilizeTurns(prev, groupTurns([u, m1, m2]));
    expect(next).toHaveLength(1);
    expect(next[0]).not.toBe(prev[0]);
    expect(next[0]!.asst).toHaveLength(2);
  });
});

describe('buildTurnBlocks（时间线分段折叠：只折叠思考与工具，全部 text 常驻）', () => {
  it('中间计划/结论（含 narration 标记）不被折叠，按时间线与思考/工具分段交替展示', () => {
    const m1 = asst('tnx', { outputTokens: 120, reasoningTokens: 40, duration: 1000 });
    const m2 = asst('xx', { outputTokens: 60, duration: 500 });
    const m3 = asst('tr', { outputTokens: 200, reasoningTokens: 80, duration: 1500 });
    const blocks = buildTurnBlocks([m1, m2, m3]);

    expect(blocks.map((b) => b.kind)).toEqual(['fold', 'text', 'fold', 'text']);
    // Fold #1: m1 的 thinking（计入 m1 统计）
    expect(blocks[0]!.kind).toBe('fold');
    if (blocks[0]!.kind === 'fold') {
      expect(blocks[0]!.parts.map((p) => p.kind)).toEqual(['thinking']);
      expect(blocks[0]!.stats.steps).toBe(1);
      expect(blocks[0]!.stats.thinkingTokens).toBe(40);
    }
    // Text #1: m1 的中间计划/结论，不折叠
    expect(blocks[1]!.kind).toBe('text');
    if (blocks[1]!.kind === 'text') {
      expect(blocks[1]!.parts.map((p) => p.text)).toEqual(['narration']);
    }
    // Fold #2: m1 的 tool + m2 的两个 tool + m3 的 thinking（m1 不重复计步，只计 m2 + m3）
    expect(blocks[2]!.kind).toBe('fold');
    if (blocks[2]!.kind === 'fold') {
      expect(blocks[2]!.parts.map((p) => p.kind)).toEqual(['tool', 'tool', 'tool', 'thinking']);
      expect(blocks[2]!.stats.steps).toBe(2);
      expect(blocks[2]!.stats.thinkingTokens).toBe(80);
      expect(blocks[2]!.stats.outputTokens).toBe(260);
    }
    // Text #2: 最终回答
    expect(blocks[3]!.kind).toBe('text');
    if (blocks[3]!.kind === 'text') {
      expect(blocks[3]!.parts.map((p) => p.text)).toEqual(['final answer']);
    }
  });

  it('一个 483 条消息的纯工具/思考回合 → 依然只收敛为 1 条折叠块 + 1 段最终回复', () => {
    const msgs: ChatMessage[] = [];
    for (let i = 0; i < 480; i++) msgs.push(asst(i % 3 === 0 ? 'tx' : 'xx'));
    msgs.push(asst('t'));
    msgs.push(asst('r')); // 最终回答
    const blocks = buildTurnBlocks(msgs);
    expect(blocks.map((b) => b.kind)).toEqual(['fold', 'text']);
    if (blocks[0]!.kind === 'fold') {
      expect(blocks[0]!.parts.length).toBe(961);
      expect(blocks[0]!.stats.steps).toBe(481);
    }
    if (blocks[1]!.kind === 'text') {
      expect(blocks[1]!.parts.map((p) => p.text)).toEqual(['final answer']);
    }
  });

  it('流式生命周期：计划输出后开始执行工具，计划常驻不消失且前置折叠段稳定收尾', () => {
    const runningTool: MessagePart = { kind: 'tool', toolCallId: 'c1', toolName: 'read', status: 'running' };
    const m1: ChatMessage = {
      id: 'm1',
      role: 'assistant',
      streaming: false,
      parts: [
        { kind: 'thinking', text: '先想想' },
        { kind: 'text', text: '修改计划：\n1. 改 A\n2. 改 B', narration: true },
        runningTool,
      ],
    };
    const blocks = buildTurnBlocks([m1]);
    expect(blocks.map((b) => b.kind)).toEqual(['fold', 'text', 'fold']);
    // 前置折叠段已结束（不再 streaming），中间计划段不消失，尾段因工具运行中保持 streaming
    expect(blocks[0]!.streaming).toBe(false);
    expect(blocks[1]!.streaming).toBe(false);
    expect(blocks[2]!.streaming).toBe(true);
    // 尾段仅含已计步消息 m1 的工具 → 摘要省略「0 步」
    if (blocks[2]!.kind === 'fold') {
      expect(formatTurnSummary(blocks[2]!.stats)).toBe('思考过程');
    }
  });

  it('纯空白文本不切分相邻折叠块', () => {
    const m1: ChatMessage = {
      id: 'm1',
      role: 'assistant',
      parts: [{ kind: 'thinking', text: 'a' }, { kind: 'text', text: '   \n\t  ' }],
    };
    const m2: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      parts: [{ kind: 'thinking', text: 'b' }, { kind: 'text', text: '有效正文' }],
    };
    const blocks = buildTurnBlocks([m1, m2]);
    expect(blocks.map((b) => b.kind)).toEqual(['fold', 'text']);
    if (blocks[0]!.kind === 'fold') expect(blocks[0]!.parts).toHaveLength(2);
  });

  it('无中间过程（简单问答）→ 无折叠块，只产出 1 段正文', () => {
    const blocks = buildTurnBlocks([asst('r')]);
    expect(blocks.map((b) => b.kind)).toEqual(['text']);
    if (blocks[0]!.kind === 'text') expect(blocks[0]!.parts).toHaveLength(1);
  });

  it('回归（review ①）：前面插入新 text 段时，后续 fold/text 段的 key 保持稳定不漂移', () => {
    const tool1: MessagePart = { kind: 'tool', toolCallId: 'tc_1', toolName: 'read', status: 'done' };
    const m2: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      parts: [
        { kind: 'thinking', text: 't2' },
        { kind: 'text', text: '第二段结论' },
      ],
    };
    // 场景 A：m1 仅有 tool，随后 text_delta 重排插到 tool 前面 → tool 所在 fold 与后续 m2 段 key 全不变
    const beforeA = buildTurnBlocks([
      { id: 'm1', role: 'assistant', streaming: true, parts: [tool1] },
      m2,
    ]);
    const afterA = buildTurnBlocks([
      { id: 'm1', role: 'assistant', streaming: true, parts: [{ kind: 'text', text: '计划' }, tool1] },
      m2,
    ]);
    expect(beforeA.map((b) => b.kind)).toEqual(['fold', 'text']);
    expect(afterA.map((b) => b.kind)).toEqual(['text', 'fold', 'text']);
    expect(afterA[1]!.key).toBe(beforeA[0]!.key); // tool 所在 fold key 不漂移
    expect(afterA[2]!.key).toBe(beforeA[1]!.key); // m2 的 text key 不漂移

    // 场景 B：前面消息的纯空白 text 变为可见正文导致中间多出一段 → 后续所有段 key 仍不变
    const m3: ChatMessage = {
      id: 'm3',
      role: 'assistant',
      parts: [{ kind: 'thinking', text: 't3' }, { kind: 'text', text: '第三段' }],
    };
    const beforeB = buildTurnBlocks([
      { id: 'm1', role: 'assistant', parts: [{ kind: 'text', text: '   ' }] },
      m2,
      m3,
    ]);
    const afterB = buildTurnBlocks([
      { id: 'm1', role: 'assistant', parts: [{ kind: 'text', text: '冒出的正文' }] },
      m2,
      m3,
    ]);
    expect(afterB.slice(1).map((b) => b.key)).toEqual(beforeB.map((b) => b.key));
  });

  it('回归（review ②）：非末尾段仍保留正确的流式节流与运行中工具状态', () => {
    // 1) 同条消息已存在 tool 卡但仍在流式吐 text：中间 text 段必须保持 streaming=true（不失节流）
    const mStreaming: ChatMessage = {
      id: 'm1',
      role: 'assistant',
      streaming: true,
      parts: [
        { kind: 'thinking', text: '分析中' },
        { kind: 'text', text: '正在流式输出的计划…' },
        { kind: 'tool', toolCallId: 'tc_run', toolName: 'bash', status: 'running' },
      ],
    };
    const blocks1 = buildTurnBlocks([mStreaming]);
    expect(blocks1.map((b) => b.kind)).toEqual(['fold', 'text', 'fold']);
    expect(blocks1[0]!.streaming).toBe(false); // 前置纯思考段已进入后续 text 段，收尾不显示 ⏳
    expect(blocks1[1]!.streaming).toBe(true);  // 中间 text 段虽非末尾，仍必须保持 streaming=true 走节流
    expect(blocks1[2]!.streaming).toBe(true);  // 末尾运行中工具段显示 ⏳

    // 2) 中间 fold 段含运行中工具（后续已有其他段）：仍必须保持 streaming=true 显示 ⏳ 与 liveFoldStatus
    const blocks2 = buildTurnBlocks([
      { id: 'm1', role: 'assistant', streaming: false, parts: [{ kind: 'tool', toolCallId: 'tc_bg', toolName: 'bash', status: 'running' }] },
      { id: 'm2', role: 'assistant', streaming: false, parts: [{ kind: 'text', text: '后续回复' }] },
    ]);
    expect(blocks2.map((b) => b.kind)).toEqual(['fold', 'text']);
    expect(blocks2[0]!.streaming).toBe(true);
    expect(blocks2[1]!.streaming).toBe(false);
  });

  it('showIntermediateText=false（折叠中间对话）：narration 文本一并收进折叠段，正文仅留最终回复', () => {
    const m1 = asst('tnx', { outputTokens: 120, reasoningTokens: 40, duration: 1000 });
    const m2 = asst('nx', { outputTokens: 60, duration: 500 });
    const m3 = asst('tr', { outputTokens: 200, reasoningTokens: 80, duration: 1500 });
    const blocks = buildTurnBlocks([m1, m2, m3], { showIntermediateText: false });

    // 所有 thinking / narration / tool 合并进单个折叠段，仅最终回答在折叠外
    expect(blocks.map((b) => b.kind)).toEqual(['fold', 'text']);
    if (blocks[0]!.kind === 'fold') {
      expect(blocks[0]!.parts.map((p) => p.kind)).toEqual(['thinking', 'text', 'tool', 'text', 'tool', 'thinking']);
      expect(blocks[0]!.stats.steps).toBe(3);
    }
    if (blocks[1]!.kind === 'text') {
      expect(blocks[1]!.parts.map((p) => p.text)).toEqual(['final answer']);
    }
  });

  it('showIntermediateText=false：回合结束但被打断无最终回复 → 兜底提升末条含文本消息；流式中不提升', () => {
    const interrupted = [asst('tx'), asst('nx')];
    const finished = buildTurnBlocks(interrupted, { showIntermediateText: false });
    expect(finished.map((b) => b.kind)).toEqual(['fold', 'text', 'fold']);
    if (finished[1]!.kind === 'text') {
      expect(finished[1]!.parts.map((p) => p.text)).toEqual(['narration']);
    }

    const stillRunning = [asst('tx'), { ...asst('nx'), streaming: true }];
    const runningBlocks = buildTurnBlocks(stillRunning, { showIntermediateText: false });
    expect(runningBlocks.map((b) => b.kind)).toEqual(['fold']);
  });
});

describe('computeTurnStats / formatTurnSummary', () => {
  // 真实会话实测（483 条消息的回合）：逐条累加 totalTokens 得 23,391,974（上下文重复计数，无意义）；
  // output=731,059 / reasoning=621,765 才是可累加的生成量。
  const msgs = [
    asst('tx', { totalTokens: 21_391, outputTokens: 155, reasoningTokens: 37, duration: 1800 }),
    asst('xx', { totalTokens: 22_935, outputTokens: 151, reasoningTokens: 10, duration: 1959 }),
    asst('r', { totalTokens: 26_266, outputTokens: 271, reasoningTokens: 98, duration: 2108 }),
  ];

  it('tokens 用可累加的生成量，绝不累加 totalTokens（上下文量）', () => {
    const s = computeTurnStats(msgs);
    expect(s.outputTokens).toBe(577);
    expect(s.thinkingTokens).toBe(145);
    expect(s.durationMs).toBe(5867);
    expect(s.steps).toBe(3);
    // 累加 totalTokens 会得到 70,592 —— 必须不出现在任何统计里
    expect(Object.values(s)).not.toContain(70_592);
  });

  it('摘要一行：步数 · 思考 tokens · 生成 tokens · 耗时', () => {
    expect(formatTurnSummary(computeTurnStats(msgs))).toBe(
      '思考过程 · 3 步 · 思考 145 tokens · 生成 577 tokens · 5.9s',
    );
  });

  it('非推理模型（无 thinkingTokens）省略该段', () => {
    const s = computeTurnStats([asst('r', { totalTokens: 100, outputTokens: 12, duration: 900 })]);
    expect(formatTurnSummary(s)).toBe('思考过程 · 1 步 · 生成 12 tokens · 0.9s');
  });
});

describe('回合时间线（开始 → 结束 · 总用时）', () => {
  // omp JSONL 实测（2026-09-21 probe）：assistant 消息带 timestamp（epoch ms，请求开始）
  // 与 duration（ms）→ 结束 = timestamp + duration。相邻请求的 timestamp 紧跟上一条结束。
  const t0 = new Date(2026, 8, 21, 19, 30, 12).getTime();
  const msgs = [
    asst('tx', { outputTokens: 155, reasoningTokens: 37, duration: 1800 }),
    asst('xx', { outputTokens: 151, reasoningTokens: 10, duration: 1959 }),
    asst('r', { outputTokens: 271, reasoningTokens: 98, duration: 2108 }),
  ];
  msgs[0]!.timestamp = t0;
  msgs[1]!.timestamp = t0 + 1900; // 中间含工具执行间隔
  msgs[2]!.timestamp = t0 + 4000;

  it('startAt = 最早的 assistant timestamp；endAt = 最晚的 timestamp + duration（含工具执行墙钟时间）', () => {
    const s = computeTurnStats(msgs);
    expect(s.startAt).toBe(t0);
    expect(s.endAt).toBe(t0 + 4000 + 2108);
    // durationMs 仍是不含工具时间的模型请求耗时之和（既有契约不回退）
    expect(s.durationMs).toBe(5867);
  });

  it('摘要行追加「开始 → 结束 · 总用时」段', () => {
    const text = formatTurnSummary(computeTurnStats(msgs));
    expect(text).toBe(
      `思考过程 · 3 步 · 思考 145 tokens · 生成 577 tokens · 5.9s · ${formatClock(t0)} → ${formatClock(t0 + 6108)} · 总用时 6.1s`,
    );
  });

  it('消息无 timestamp（旧会话/未知来源）→ 时间线段整体省略，不崩', () => {
    const text = formatTurnSummary(computeTurnStats([asst('r', { duration: 900 })]));
    expect(text).toBe('思考过程 · 1 步 · 0.9s');
  });

  it('流式中最后一条消息无 duration → endAt 退化为该消息开始时刻，不产生负值段', () => {
    const streaming = [...msgs];
    const last = { ...asst('r', { duration: 0 }), timestamp: t0 + 60_000, streaming: true };
    streaming[2] = last;
    const s = computeTurnStats(streaming);
    expect(s.endAt).toBe(t0 + 60_000);
    expect(s.endAt! >= s.startAt!).toBe(true);
  });

  it('formatClock / formatElapsed 边界', () => {
    expect(formatClock(new Date(2026, 8, 21, 9, 5, 3).getTime())).toBe('09:05:03');
    expect(formatElapsed(45_300)).toBe('45.3s');
    expect(formatElapsed(59_900)).toBe('59.9s');
    expect(formatElapsed(60_000)).toBe('1m00s');
    expect(formatElapsed(513_000)).toBe('8m33s');
  });
});

describe('formatTokens', () => {
  it('紧凑格式', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(577)).toBe('577');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(621_765)).toBe('622k');
    expect(formatTokens(1_500_000)).toBe('1.50M');
  });
});
