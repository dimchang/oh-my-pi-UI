/**
 * 预览相关的前端小工具：判断路径是否可被 PreviewPanel 渲染。
 * 与主进程 ReadFilePreview 的扩展名分类保持一致（见 electron/main.ts）。
 */
const PREVIEWABLE_EXT = /\.(html?|md|markdown|png|jpe?g|gif|webp|bmp|ico|svg|avif|txt|log|csv|tsv|json|ya?ml|toml|ini|xml|css|scss|less|mjs|cjs|tsx?|jsx|py|go|rs|c|h|cpp|hpp|java|sh|bat|cmd|ps1)$/i;

export function isPreviewable(path: string): boolean {
  return !!path && PREVIEWABLE_EXT.test(path);
}

export function previewFileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
