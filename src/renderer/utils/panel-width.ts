/**
 * 右栏面板宽度约束：
 * 集中定义面板最小宽、主区最小宽与分隔条宽，store 与 App 共用同一套计算，
 * 避免落库值与显示值不一致，同时防止缩窗或拖拽过度把主区压成不可用宽度。
 */

/** 面板自身最小宽度 */
export const PANEL_MIN_WIDTH = 240;
/** 主区（ChatView + InputBox + StatusBar）最小可用宽度 */
export const MAIN_MIN_WIDTH = 480;
/** 分隔条命中区宽度（视觉仍是 1px 细线，靠伪元素画） */
export const PANEL_RESIZER_W = 10;
/** 侧栏默认宽度（取不到 DOM 时的兜底） */
const SIDEBAR_FALLBACK = 268;

/** 侧栏实测宽度（折叠/展开不同） */
export function sidebarWidth(): number {
  const el = typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.sidebar') : null;
  return el ? el.offsetWidth : SIDEBAR_FALLBACK;
}

/** 视口宽度：统一用 clientWidth（不含滚动条），与 flex 布局实际可用宽一致 */
function viewportWidth(): number {
  if (typeof document === 'undefined') return 1280;
  return document.documentElement.clientWidth || window.innerWidth || 1280;
}

/** 右栏可达的最大宽度：保证主区至少 MAIN_MIN_WIDTH，面板自身不小于 PANEL_MIN_WIDTH */
export function maxPanelWidth(): number {
  const avail = viewportWidth() - sidebarWidth() - MAIN_MIN_WIDTH - PANEL_RESIZER_W;
  return Math.max(PANEL_MIN_WIDTH, Math.floor(avail));
}

/** 把任意宽度夹到合法区间 */
export function clampPanelWidth(w: number): number {
  if (!Number.isFinite(w)) return PANEL_MIN_WIDTH;
  return Math.max(PANEL_MIN_WIDTH, Math.min(maxPanelWidth(), Math.round(w)));
}
