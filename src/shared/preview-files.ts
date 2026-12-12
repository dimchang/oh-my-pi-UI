/**
 * preview-files.ts — 主进程与渲染层共享的文件预览类型判定与扩展名白名单。
 *
 * 集中定义在此，避免 electron/main.ts 与渲染层 ToolCard / ChatView / FileTree 各自维护导致漂移。
 */

export const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

export const PREVIEW_IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};

export const PREVIEW_HTML_EXT: ReadonlySet<string> = new Set(['.html', '.htm']);

export const PREVIEW_MARKDOWN_EXT: ReadonlySet<string> = new Set(['.md', '.markdown']);

export const PREVIEW_TEXT_EXT: ReadonlySet<string> = new Set([
  '.txt', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.css', '.scss', '.less',
  '.yml', '.yaml', '.xml', '.py', '.java', '.go', '.rs', '.c', '.h', '.cpp', '.hpp',
  '.sh', '.bat', '.cmd', '.ps1', '.log', '.csv', '.tsv', '.sql', '.ini', '.toml', '.env', '.gitignore',
]);

export type PreviewFileKind = 'html' | 'image' | 'markdown' | 'text' | 'binary';

/** 从文件路径提取小写扩展名（支持 .gitignore / .env 等点开头文件名）。 */
export function previewFileExt(filePath: string): string {
  const base = previewFileName(filePath);
  if (!base) return '';
  const dot = base.lastIndexOf('.');
  if (dot < 0) return '';
  return base.slice(dot).toLowerCase();
}

export function previewFileName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || filePath;
}

/** 根据路径扩展名判断预览分类（不访问磁盘）。 */
export function classifyPreviewKind(filePath: string): { kind: PreviewFileKind; mime?: string; ext: string } {
  const ext = previewFileExt(filePath);
  if (!ext) return { kind: 'binary', ext: '' };
  const imgMime = PREVIEW_IMAGE_MIME[ext];
  if (imgMime) return { kind: 'image', mime: imgMime, ext };
  if (PREVIEW_HTML_EXT.has(ext)) return { kind: 'html', ext };
  if (PREVIEW_MARKDOWN_EXT.has(ext)) return { kind: 'markdown', ext };
  if (PREVIEW_TEXT_EXT.has(ext)) return { kind: 'text', ext };
  return { kind: 'binary', ext };
}

export function isPreviewable(filePath: string): boolean {
  if (!filePath) return false;
  return classifyPreviewKind(filePath).kind !== 'binary';
}
