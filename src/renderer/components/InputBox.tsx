import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useApp, isImageFile, connTone, connDetail, type Attachment, type ConnTone } from '../store';
import { rpc } from '../rpc-client';
import { ModelPicker } from './ModelPicker';
import { ThinkingPicker } from './ThinkingPicker';
import { PermissionPicker } from './PermissionPicker';
import { Icon } from './Icon';
import type { ApprovalMode } from '../../shared/ipc-channels';
import type { SlashCommand } from '../../shared/rpc-types';

/** 单条附件芯片：图片附件懒加载缩略图，文件附件走原 file 芯片。
 *  缩略图加载失败（文件被清理/无权限）自动回退为文件芯片，绝不白屏。 */
const AttachmentChip: React.FC<{
  att: Attachment;
  onRemove: (p: string) => void;
  onOpen: (p: string) => void;
}> = ({ att, onRemove, onOpen }) => {
  const [thumb, setThumb] = useState<string | null>(null);
  const [thumbErr, setThumbErr] = useState(false);
  const isImg = isImageFile(att.name);
  useEffect(() => {
    if (!isImg) return;
    let cancelled = false;
    window.omp.readImageAsDataUrl(att.path)
      .then((r) => { if (!cancelled) setThumb(r.dataUrl); })
      .catch(() => { if (!cancelled) setThumbErr(true); });
    return () => { cancelled = true; };
  }, [att.path, isImg]);

  if (isImg && thumb && !thumbErr) {
    return (
      <span className="attachment-chip attachment-chip-img" title={att.path}>
        <img className="attachment-thumb" src={thumb} alt={att.name} onClick={() => onOpen(att.path)} />
        <button type="button" className="attachment-remove" title="移除附件" onClick={() => onRemove(att.path)}>
          <Icon name="close" size={12} />
        </button>
      </span>
    );
  }
  return (
    <span className="attachment-chip" title={att.path}>
      <Icon name="file" size={13} />
      <span
        className="attachment-name"
        role="button"
        tabIndex={0}
        onClick={() => onOpen(att.path)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') onOpen(att.path); }}
      >{att.name}</span>
      <button type="button" className="attachment-remove" title="移除附件" onClick={() => onRemove(att.path)}>
        <Icon name="close" size={12} />
      </button>
    </span>
  );
};

/** 输入框工具栏里的醒目连接状态胶囊：红=未连接/已退出、绿=就绪、黄=运行中。
 *  判定与文案复用 store 的 connTone/connDetail（与底部状态栏同源），此处只负责渲染。 */
const TONE_LABEL: Record<ConnTone, string> = { red: '未连接', green: '就绪', yellow: '运行中' };

const ConnStatusPill: React.FC = () => {
  const tone = useApp(connTone);
  const detail = useApp(connDetail);
  return (
    <span className={`conn-pill ${tone}`} role="status" title={detail}>
      <span className="conn-dot" />
      {TONE_LABEL[tone]}
    </span>
  );
};

/** 空附件数组常量：store 无草稿时返回同一引用，避免每次 selector 求值产生新数组导致重渲染风暴。 */
const EMPTY_ATTACHMENTS: Attachment[] = [];

export type InputEnterAction = 'newline' | 'send' | 'guide' | 'queue' | 'ignore';

/**
 * 解析输入框 Enter 快捷键动作：
 * - Shift+Enter：统一返回 'newline'（不拦截，交由原生 <textarea> 换行）
 * - Ctrl+Enter（含 macOS Cmd+Enter）：生成中对 inputBehavior 取反（guide ↔ queue），空闲时退化为 'send'
 * - Enter（无修饰键）：生成中走 inputBehavior，空闲时走 'send'
 */
export function resolveInputEnterAction(
  e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey?: boolean },
  isStreaming: boolean,
  inputBehavior: 'guide' | 'queue',
): InputEnterAction {
  if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) return 'newline';
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    if (!isStreaming) return 'send';
    return inputBehavior === 'guide' ? 'queue' : 'guide';
  }
  if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    return isStreaming ? inputBehavior : 'send';
  }
  return 'ignore';
}

/** 将各类换行/软换行控制符（CRLF、CR、Word/Excel/PDF 常见 VT/LS/PS/NEL/FF）统一规整为 \n。 */
export function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n|\r|[\u000b\u000c\u0085\u2028\u2029]/g, '\n');
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    });
}

/** 从剪贴板 HTML（表格 <tr><td>、<br>、<p>/<div>/<li>）提取保留换行与列分隔的纯文本。 */
export function htmlToPlainMultiline(html: string): string {
  if (!html) return '';
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:head|style|script|title|meta|link)\b[^>]*>[\s\S]*?<\/(?:head|style|script|title)>/gi, '')
    .replace(/<(?:meta|link)\b[^>]*\/?>/gi, '');

  // HTML 源码自身的排版换行/缩进不应产生多余换行（保留 <pre> 内的真实换行）
  const preBlocks: string[] = [];
  s = s.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, (m) => {
    const idx = preBlocks.length;
    preBlocks.push(m.replace(/^<pre\b[^>]*>|<\/pre>$/gi, ''));
    return `\n__OMP_PRE_${idx}__\n`;
  });

  s = s
    .replace(/\r\n|\r|\n/g, ' ')
    // 表格单元格内末尾包裹的 </p>/</div> 不应叠加额外换行
    .replace(/<\/(?:p|div)>\s*(?=<\/t[dh]>)/gi, '')
    // 表格单元格之间用 \t 分隔，行尾用 \n 分隔（避免 </tr> 与 <tr> 叠加产生多余空行）
    .replace(/<\/t[dh]>\s*<t[dh]\b[^>]*>/gi, '\t')
    .replace(/<\/tr>\s*/gi, '\n')
    // 显式换行与块级元素闭合边界转 \n
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote|section|article|header|footer|table)>/gi, '\n')
    // 去掉其余标签
    .replace(/<[^>]+>/g, '');

  s = decodeHtmlEntities(s);
  s = normalizeLineBreaks(s);
  // 单元格内嵌 <p>/<div> 闭合产生的换行紧贴 \t 时，还原为同行制表符分隔
  s = s.replace(/[ \f]*\n+[ \f]*\t/g, '\t').replace(/\t[ \f]*\n+[ \f]*/g, '\t');
  s = s.replace(/__OMP_PRE_(\d+)__/g, (_m, idx: string) => {
    const raw = preBlocks[Number(idx)] ?? '';
    return normalizeLineBreaks(decodeHtmlEntities(raw.replace(/<[^>]+>/g, '')));
  });

  const lines = s.split('\n').map((line) => line.replace(/[ \f]+/g, ' ').replace(/^ | $/g, ''));
  // 去掉首尾因包裹标签产生的空行，压缩连续超过 2 个空行
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const compacted: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line === '') {
      blankRun += 1;
      if (blankRun <= 1) compacted.push('');
    } else {
      blankRun = 0;
      compacted.push(line);
    }
  }
  return compacted.join('\n');
}

/** 判断剪贴板是否应按图片附件处理：仅当含图片且没有有效纯文本时拦为图片，
 *  避免 Excel / WPS / Word 复制表格时附带的预览位图把表格文本顶掉。 */
export function shouldHandleAsImagePaste(hasImageItem: boolean, plainText: string): boolean {
  return hasImageItem && plainText.trim() === '';
}

/** 规整粘贴文本并恢复丢失的换行（如软件写入非标准换行符，或 text/plain 被压成单行但 text/html 保留了表格/换行）。 */
export function resolvePastedText(
  plain: string,
  html: string,
): { text: string; needsManualInsert: boolean } {
  const normalizedPlain = normalizeLineBreaks(plain);
  const standardPlain = plain.replace(/\r\n/g, '\n');

  if (normalizedPlain.includes('\n')) {
    return {
      text: normalizedPlain,
      needsManualInsert: normalizedPlain !== standardPlain,
    };
  }

  // plain 被压成单行，但 HTML 剪贴板包含表格行/换行/块级标签 → 从 HTML 还原多行结构
  if (html && /<(?:tr|br|p|div|li|h[1-6]|blockquote)\b/i.test(html)) {
    const fromHtml = htmlToPlainMultiline(html);
    if (fromHtml.includes('\n')) {
      return { text: fromHtml, needsManualInsert: true };
    }
  }

  return { text: normalizedPlain, needsManualInsert: false };
}

export const InputBox: React.FC<{
  onSend: (text: string, attachments?: Attachment[]) => void;
  onGuide: (text: string, attachments?: Attachment[]) => void;
  onQueue: (text: string, attachments?: Attachment[]) => void;
  onAbort: () => void;
  onAbortAndRestoreQueue?: () => void;
  onChangeApprovalMode: (mode: ApprovalMode) => void;
}> = ({ onSend, onGuide, onQueue, onAbort, onAbortAndRestoreQueue, onChangeApprovalMode }) => {
  // 草稿（文本 + 待发附件）**按会话隔离**，存在 store 里而不是组件本地 state：
  // InputBox 在整个应用生命周期只挂载一次，本地 state 会在切会话时把 A 会话没发出去的文字
  // 带进 B 会话（2026-10-25 bug）。sessionPath 为 key，切回 A 时原样恢复。
  const sessionPath = useApp((s) => s.currentSessionPath ?? '');
  const queued = useApp((s) => (sessionPath ? s.queuedMessagesMap[sessionPath] : undefined));
  const btwPanel = useApp((s) => s.btwPanel);
  const draft = useApp((s) => (sessionPath ? s.composerDrafts[sessionPath]?.text ?? '' : ''));
  const attachments = useApp((s) =>
    sessionPath ? s.composerDrafts[sessionPath]?.attachments : undefined,
  ) ?? EMPTY_ATTACHMENTS;
  const setDraft = React.useCallback((v: string) => {
    // 写入点一律取 store 里的当前会话指针（事件触发时用户看到的就是它），
    // 不用闭包里的 sessionPath —— 避免切会话瞬间的写串。
    const sp = useApp.getState().currentSessionPath;
    if (sp) useApp.getState().setComposerText(sp, v);
  }, []);
  const setAttachments = React.useCallback(
    (updater: Attachment[] | ((prev: Attachment[]) => Attachment[])) => {
      const st = useApp.getState();
      const sp = st.currentSessionPath;
      if (!sp) return;
      const prev = st.composerDrafts[sp]?.attachments ?? EMPTY_ATTACHMENTS;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      st.setComposerAttachments(sp, next);
    },
    [],
  );
  const [selIdx, setSelIdx] = useState(0);
  const [focused, setFocused] = useState(false);
  const isStreaming = useApp((s) => s.isStreaming);
  const isAborting = useApp((s) => s.isAborting);
  const ready = useApp((s) => s.ready);
  const slashCommands = useApp((s) => s.slashCommands);
  const draftInput = useApp((s) => s.draftInput);
  const setDraftInput = useApp((s) => s.setDraftInput);
  // Enter 默认行为：'guide'（默认，mid-run 介入）/ 'queue'（等当前轮跑完）
  // Ctrl+Enter 自动取反；Shift+Enter 输入框内换行
  const inputBehavior = useApp((s) => s.inputBehavior ?? 'guide');
  const cwd = useApp((s) => s.currentWorkspace()?.cwd ?? '');
  const taRef = useRef<HTMLTextAreaElement>(null);
  // 拖拽高亮状态：dragDepth 计数器避免子元素触发 dragleave 导致高亮闪烁/误复位
  const dragDepthRef = useRef(0);
  const [isDragOver, setIsDragOver] = useState(false);
  // 提交防重复：onSend 把状态切到 streaming 有一帧延迟，期间按两次 Enter 会重复发送
  const submittingRef = useRef(false);

  // 一次性输入回填（分叉等场景）：draftInput 非空时填入 textarea 并立即消费。
  // 高度由 useEffect([draft]) 的 autoGrow 统一处理，这里只负责 focus。
  useEffect(() => {
    if (draftInput !== undefined && draftInput !== '') {
      setDraft(draftInput);
      setDraftInput(''); // consume — 置空避免重复填入
      requestAnimationFrame(() => taRef.current?.focus());
    }
  }, [draftInput, setDraftInput, setDraft]);

  // 兜底：用户输入 / 但命令列表为空时，主动拉取一次（防止 onReady 时拉取失败导致永远无命令）
  const cmdFetchedRef = useRef(false);
  useEffect(() => {
    if (draft.startsWith('/') && slashCommands.length === 0 && !cmdFetchedRef.current) {
      cmdFetchedRef.current = true;
      const sp = useApp.getState().currentSessionPath;
      if (sp) {
        // 会话可能只是浏览（未拉起进程）：先按需拉起，再拉命令列表
        void useApp.getState().ensureOnline(sp).then((ok) => {
          if (!ok) return;
          void rpc.getAvailableCommands(sp).then((r) => {
            if (r.success && r.data) {
              const cmds = r.data.commands;
              if (Array.isArray(cmds) && cmds.length > 0) {
                useApp.getState().setState({ slashCommands: cmds as SlashCommand[] });
              }
            }
          }).catch(() => undefined);
        });
      }
      // 5秒后允许再次尝试（避免永久锁死）
      setTimeout(() => { cmdFetchedRef.current = false; }, 5000);
    }
  }, [draft, slashCommands]);

  const slashMatch = useMemo(() => {
    if (!focused) return null; // 失焦时关闭弹窗
    if (!draft.startsWith('/')) return null;
    const afterSlash = draft.slice(1);
    // 命令名后出现空格 → 用户正在输入参数，关闭弹窗让 Enter 正常提交
    if (/\s/.test(afterSlash)) return null;
    const q = afterSlash.toLowerCase();
    const list = slashCommands.filter(
      (c) => c.name.toLowerCase().startsWith(q) || c.aliases?.some((a) => a.toLowerCase().startsWith(q)),
    );
    return { q, list };
  }, [draft, slashCommands, focused]);

  // 输入框动态高度：初始 2 行，随内容向上扩展；上限 = min(12 行, 屏幕高度 1/3)，超出后内部滚动
  const maxInputHeight = () => {
    const lineH = 21; // 14px 字号 × 1.5 行高，与 styles.css 保持一致
    return Math.min(lineH * 12, Math.floor(window.innerHeight / 3));
  };  const autoGrow = () => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, maxInputHeight()) + 'px';
  };
  // 高度跟随 draft 值驱动（useLayoutEffect 在绘制前同步测量，避免粘贴多行文本时出现单行闪烁）。
  // 副作用：提交清空 draft 后也走这里，自动缩回初始 2 行。
  useLayoutEffect(() => {
    autoGrow();
  }, [draft]);

  // 附件：从文件选择框添加（项目内或任意外部文件），按路径去重
  const onPickFiles = async () => {
    try {
      const picked = await window.omp.pickFiles(cwd || undefined);
      if (!picked || picked.length === 0) return;
      setAttachments((prev) => {
        const existing = new Set(prev.map((a) => a.path));
        const added = picked.filter((p) => !existing.has(p.path));
        return added.length ? [...prev, ...added] : prev;
      });
    } catch (err) {
      console.error('pickFiles 失败', err);
    }
  };

  const removeAttachment = (path: string) => {
    setAttachments((prev) => prev.filter((a) => a.path !== path));
  };

  // 打开附件：本地文件走 shell.showItemInFolder（在文件管理器中定位并高亮）
  const openAttachment = (path: string) => {
    void window.omp.showItemInFolder(path).catch((err) => console.error('openAttachment 失败', err));
  };

  // 把一张图片存盘并加入待发送附件（粘贴 / 拖拽共用）。渲染侧先做大小前置校验（避免大图白序列化跨进程）。
  const addImageAttachment = async (buf: ArrayBuffer, ext: string) => {
    try {
      const res = await window.omp.savePastedImage(buf, ext);
      if (res) {
        setAttachments((prev) =>
          prev.some((x) => x.path === res.path) ? prev : [...prev, { path: res.path, name: res.name, size: res.size, kind: 'image' }],
        );
      }
    } catch (err) {
      console.error('保存图片附件失败', err);
    }
  };

  // 在光标处插入规整后的多行文本并同步草稿与光标位置
  const insertTextAtSelection = (ta: HTMLTextAreaElement, text: string) => {
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const next = ta.value.slice(0, start) + text + ta.value.slice(end);
    const caret = start + text.length;
    setDraft(next);
    setSelIdx(0);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.selectionStart = caret;
      el.selectionEnd = caret;
      autoGrow();
    });
  };

  // 粘贴：
  // 1) 纯图片（无有效纯文本）→ 拦截并保存为图片附件；Excel/WPS/Word 复制表格同时带 text/plain 与 image/* 时优先粘贴文本；
  // 2) 非标准换行符（VT/LS/PS/NEL/CR）或 text/plain 丢失换行而 text/html 保留表格/换行 → 规整为 \n 后手动插入；
  // 3) 常规纯文本不拦截，保持原生撤销栈与粘贴行为。
  const onPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const items = cd.items;
    const plain = cd.getData('text/plain') || '';
    const html = cd.getData('text/html') || '';
    const imageItems = items ? Array.from(items).filter((it) => it.type.startsWith('image/')) : [];

    if (shouldHandleAsImagePaste(imageItems.length > 0, plain)) {
      e.preventDefault(); // 同步拦截，避免图片被塞进文本框
      // DataTransferItem 只在事件同步派发期间可读：首个 await 之后 getAsFile() 返回 null、
      // type 变空串，必须先同步取出全部文件与类型（否则多图只存第一张、扩展名恒为 png）
      const files = imageItems.map((it) => ({ blob: it.getAsFile(), type: it.type }));
      const MAX = 10 * 1024 * 1024;
      for (const { blob, type } of files) {
        if (!blob) continue;
        if (blob.size > MAX) { console.warn('粘贴的图片超过 10MB，已忽略'); continue; }
        const buf = await blob.arrayBuffer();
        const ext = (type.split('/')[1] || 'png').toLowerCase().replace(/[^a-z0-9]/g, '');
        await addImageAttachment(buf, ext);
      }
      return;
    }

    const resolved = resolvePastedText(plain, html);
    if (resolved.needsManualInsert && resolved.text) {
      e.preventDefault();
      insertTextAtSelection(e.currentTarget, resolved.text);
    }
  };

  // 拖拽：仅对 Files 类型生效；onDragOver 必须 preventDefault 否则 drop 不触发
  const isFileDrag = (e: React.DragEvent) => !!e.dataTransfer?.types?.includes('Files');
  const onDragEnter = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    dragDepthRef.current -= 1;
    if (dragDepthRef.current <= 0) { dragDepthRef.current = 0; setIsDragOver(false); }
  };
  const onDrop = async (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const MAX = 10 * 1024 * 1024;
    const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'));
    for (const f of files) {
      if (f.size > MAX) { console.warn('拖入的图片超过 10MB，已忽略'); continue; }
      const buf = await f.arrayBuffer();
      const ext = (f.name.split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '');
      await addImageAttachment(buf, ext);
    }
  };

  /**
   * 提交并按用户设置选择模式：
   *   - draft 为空：按了也无效
   *   - 生成空闲：onSend（普通 prompt）
   *   - 生成中：按 `inputBehavior` 决定 onGuide（mid-run 介入）或 onQueue（等当前轮跑完）
   *   Ctrl+Enter 走相反模式；Shift+Enter 换行
   */
  const submit = (modeOverride?: 'send' | 'guide' | 'queue') => {
    const text = draft.trim();
    // 纯附件（正文为空）也允许发送，与发送按钮的 hasInput 判定一致
    if ((!text && attachments.length === 0) || !ready || isAborting || submittingRef.current) return;
    // P0-2 双保险（2026-09-14）：新建会话 spawn 在途期间冻结输入，防止消息在指针
    // 切换的任何遗漏时序分支里被投给旧会话。草稿保留在输入框，稍后可直接重发。
    if (useApp.getState().creatingSession) {
      useApp.getState().pushToast('正在新建会话，请稍候…', 'info');
      return;
    }
    let mode: 'send' | 'guide' | 'queue' | null = null;
    if (modeOverride) {
      mode = modeOverride;
    } else if (!isStreaming) {
      mode = 'send';
    } else {
      mode = inputBehavior;
    }
    submittingRef.current = true;
    // 清空的是**本会话**草稿（已随消息一并发出）；其它会话的草稿不受影响
    const spAtSubmit = useApp.getState().currentSessionPath;
    if (spAtSubmit) useApp.getState().clearComposerDraft(spAtSubmit);
    if (mode === 'guide') onGuide(text, attachments);
    else if (mode === 'queue') onQueue(text, attachments);
    else onSend(text, attachments);
    // 释放：等状态切到 streaming 或超时后允许再次发送（避免异常时永久锁死）
    setTimeout(() => { submittingRef.current = false; }, 500);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 输入法组字中（中文输入法按 Enter 上屏 / Esc 取消组字）不能触发发送、补全或中止
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (slashMatch && slashMatch.list.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSelIdx((i) => (i + 1) % slashMatch.list.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSelIdx((i) => (i - 1 + slashMatch.list.length) % slashMatch.list.length); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)) {
        e.preventDefault();
        const c = slashMatch.list[selIdx];
        if (c) {
          const takesArgs = !!(c.input?.hint || (c.subcommands && c.subcommands.length > 0));
          if (takesArgs) {
            // 需要参数的命令：补全名称 + 空格，让用户继续输入参数
            setDraft('/' + c.name + ' ');
          } else {
            // 无参数命令：补全后直接提交
            setDraft('');
            onSend('/' + c.name);
          }
        }
        return;
      }
    }
    if (e.key === 'Enter') {
      const action = resolveInputEnterAction(e, isStreaming, inputBehavior);
      if (action === 'send' || action === 'guide' || action === 'queue') {
        e.preventDefault();
        submit(action);
      }
      // Shift+Enter 返回 'newline'：不拦截，由原生 <textarea> 换行并触发 autoGrow
      return;
    }
    if (e.key === 'Escape' && isStreaming) {
      onAbort();
    }
  };

  // placeholder 根据当前模式 + 设置变化
  //   引导 (guide) = steer mid-run：当前 tool 完成后立即按新方向继续（跳过剩余 tool 队列）
  //   排队 (queue) = follow_up：等当前 agent turn 跑完再处理，不打断当前 tool/t
  // 有附件也算有输入（即使正文为空也能发送）
  const hasInput = draft.trim() !== '' || attachments.length > 0;
  const isMobile = typeof window !== 'undefined' && (window.omp?.platform === 'android-web' || window.omp?.platform === 'mobile-web');
  const placeholder = !ready
    ? '正在连接 omp…'
    : isMobile
      ? (isStreaming
          ? (inputBehavior === 'guide' ? '正在生成…发送可引导' : '正在生成…发送将排队')
          : '给 MyPi 发消息，或输入 / 命令…')
      : isStreaming
        ? (inputBehavior === 'guide'
            ? '正在生成…Enter 引导（mid-run：当前 tool 完成后立即按新方向继续），Ctrl+Enter 排队，Shift+Enter 换行'
            : '正在生成…Enter 排队（等当前轮跑完再处理），Ctrl+Enter 引导，Shift+Enter 换行')
        : '给 MyPi 派个任务…（Shift+Enter 换行，/ 打开命令，Esc 中止）';

  const queuedSteering = queued?.steering ?? [];
  const queuedFollowUp = queued?.followUp ?? [];
  const liveSteeredCount = Math.max(0, queued?.liveSteered ?? 0);
  const hasQueued = queuedSteering.length > 0 || queuedFollowUp.length > 0;

  const removeQueued = (kind: 'steering' | 'followUp', message: string) => {
    if (!sessionPath) return;
    void rpc.removeQueuedMessage(sessionPath, { queue: kind, message }).catch(() => undefined);
  };

  const cancelBtw = () => {
    if (btwPanel?.streaming && btwPanel.sessionPath) {
      void rpc.btwCancel(btwPanel.sessionPath, btwPanel.topicId).catch(() => undefined);
    }
    useApp.getState().setBtwPanel(null);
  };

  return (
    <div className="input-area">
      <div className="input-inner">
        {btwPanel?.open && (
          <div className="btw-card" role="region" aria-label="/btw 旁路回答">
            <div className="btw-card-head">
              <span className="btw-card-tag">/btw</span>
              <span className="btw-card-q" title={btwPanel.question}>{btwPanel.question || '旁路问答'}</span>
              <button
                type="button"
                className="btw-card-close"
                onClick={cancelBtw}
                title={btwPanel.streaming ? '取消并关闭' : '关闭'}
              >
                {btwPanel.streaming ? '取消' : '×'}
              </button>
            </div>
            <div className="btw-card-body">
              {btwPanel.answer || (btwPanel.streaming ? '正在思考…' : '（无内容）')}
            </div>
          </div>
        )}
        {hasQueued && (
          <div className="queued-bar" role="region" aria-label="排队中的消息">
            <div className="queued-chips">
              {queuedSteering.map((msg, i) => {
                const isLive = i < liveSteeredCount;
                return (
                  <span
                    key={`s-${i}`}
                    className={`queued-chip steering${isLive ? ' live-steered' : ''}`}
                    title={isLive ? `${msg}（已送入当前流式回合，无法撤销）` : msg}
                  >
                    <span className="queued-chip-tag">{isLive ? '引导中' : '引导'}</span>
                    <span className="queued-chip-text">{msg}</span>
                    {!isLive && (
                      <button
                        type="button"
                        className="queued-chip-remove"
                        title="移除该排队消息"
                        onClick={() => removeQueued('steering', msg)}
                      >×</button>
                    )}
                  </span>
                );
              })}
              {queuedFollowUp.map((msg, i) => (
                <span key={`f-${i}`} className="queued-chip followup" title={msg}>
                  <span className="queued-chip-tag">排队</span>
                  <span className="queued-chip-text">{msg}</span>
                  <button
                    type="button"
                    className="queued-chip-remove"
                    title="移除该排队消息"
                    onClick={() => removeQueued('followUp', msg)}
                  >×</button>
                </span>
              ))}
            </div>
            {isStreaming && onAbortAndRestoreQueue && (
              <button
                type="button"
                className="queued-restore-btn"
                onClick={onAbortAndRestoreQueue}
                title="中止当前生成并将排队消息退回输入框"
              >
                中止并退回草稿
              </button>
            )}
          </div>
        )}
        {slashMatch && slashMatch.list.length > 0 && (
          <div className="slash-popup">
            {slashMatch.list.map((c, i) => (
              <div
                key={c.name}
                className={`slash-item ${i === selIdx ? 'sel' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  const takesArgs = !!(c.input?.hint || (c.subcommands && c.subcommands.length > 0));
                  if (takesArgs) {
                    setDraft('/' + c.name + ' ');
                    taRef.current?.focus();
                  } else {
                    setDraft('');
                    onSend('/' + c.name);
                  }
                }}
              >
                <span className="slash-name">/{c.name}</span>
                {c.input?.hint && <span className="slash-hint">{c.input.hint}</span>}
                <span className="slash-desc">{c.description ?? ''}</span>
              </div>
            ))}
          </div>
        )}
        <div
          className={`input-box${isDragOver ? ' drag-over' : ''}`}
          onDragEnter={onDragEnter}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          {attachments.length > 0 && (
            <div className="attachment-chips">
              {attachments.map((a) => (
                <AttachmentChip key={a.path} att={a} onRemove={removeAttachment} onOpen={openAttachment} />
              ))}
            </div>
          )}
          <textarea
            ref={taRef}
            rows={2}
            value={draft}
            placeholder={placeholder}
            onChange={(e) => { setDraft(e.target.value); setSelIdx(0); }}
            onFocus={() => {
              setFocused(true);
              // 仅浏览会话时进程未拉起：聚焦输入框即表示要开始对话，按需懒拉起
              const sp = useApp.getState().currentSessionPath;
              if (sp) void useApp.getState().ensureOnline(sp);
            }}
            onBlur={() => setFocused(false)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <div className="input-toolbar">
            <div className="input-toolbar-left">
              <button className="input-tool-btn icon-only" type="button" title="添加附件（项目内或任意外部文件）" onClick={onPickFiles}>
                <Icon name="attach" size={16} />
              </button>
              {/* 醒目连接状态：红=未连接/已退出、绿=就绪、黄=运行中。
                  与底部状态栏共用 store 的 connTone/connDetail，避免两处判定漂移。 */}
              <ConnStatusPill />
              <PermissionPicker onChange={onChangeApprovalMode} />
            </div>
            <div className="input-toolbar-right">
              <ThinkingPicker />
              <ModelPicker />
              {/* 单按钮：
                  - draft 为空：灰色 STOP（onAbort，仅生成中可点）
                  - draft 有内容 + 生成中：按 inputBehavior 显示琥珀「引导」或灰色「排队」
                  - draft 有内容 + 空闲：蓝色 SEND */}
              {!hasInput ? (
                <button
                  className="stop-btn-round"
                  onClick={onAbort}
                  disabled={!isStreaming || isAborting}
                  title={isStreaming ? '停止当前轮' : '（无输入时此按钮用于停止正在生成的内容）'}
                >
                  <Icon name="stop" size={14} />
                </button>
              ) : isStreaming ? (
                inputBehavior === 'guide' ? (
                  <button
                    className="guide-btn-round"
                    onClick={() => submit('guide')}
                    disabled={!ready}
                    title="Enter 引导（mid-run）：当前 tool 完成后立即按新方向继续（omp 会跳过剩余 tool 队列）。Ctrl+Enter = 排队，Shift+Enter = 换行。"
                  >
                    <Icon name="guide" size={14} />
                  </button>
                ) : (
                  <button
                    className="queue-btn-round"
                    onClick={() => submit('queue')}
                    disabled={!ready}
                    title="Enter 排队：等当前 agent turn 跑完再处理，不打断当前 tool/t。Ctrl+Enter = 引导，Shift+Enter = 换行。"
                  >
                    <Icon name="queue" size={14} />
                  </button>
                )
              ) : (
                <button
                  className="send-btn-round"
                  onClick={() => submit('send')}
                  disabled={!ready}
                  title="发送（Enter 发送，Shift+Enter 换行）"
                >
                  <Icon name="send" size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
