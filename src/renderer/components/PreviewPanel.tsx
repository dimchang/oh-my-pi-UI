/**
 * PreviewPanel — 右栏「预览」：应用内查看 HTML / 图片 / Markdown / 文本。
 *
 * 触发：文件树点击文件 / 工具卡片或回合生成文件条点击「预览」 → store.setPreviewPath(path, baseDir) → rightPanel='preview'。
 * 渲染：
 *   html     → 沙箱 iframe srcDoc（隔离宿主 window.omp，注入编码后的 <base>）
 *   image    → img DataURL
 *   markdown → react-markdown + gfm（复用 .markdown 样式）
 *   text     → <pre>
 */
import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useApp } from '../store';
import { previewFileName } from '../../shared/preview-files';
import type { FilePreview } from '../../shared/ipc-channels';

/** Windows/Unix 绝对路径 → 其所在目录的已编码 file:// URL（给 iframe 的 <base> 用）。 */
export function fileUrlDir(p: string): string {
  const s = p.replace(/\\/g, '/');
  const dir = s.slice(0, s.lastIndexOf('/') + 1);
  const encoded = dir
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  const abs = /^[a-zA-Z]:/.test(encoded) ? '/' + encoded : encoded;
  return 'file://' + abs;
}

/** 给 HTML 注入 <base>，使用 replacer 函数避免路径中含 $& / $' 时触发 String.replace 特殊语义。 */
export function withBase(html: string, filePath: string): string {
  const base = `<base href="${fileUrlDir(filePath).replace(/"/g, '&quot;')}">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, (_m, attrs: string) => `<head${attrs}>${base}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, (_m, attrs: string) => `<html${attrs}><head>${base}</head>`);
  }
  return base + html;
}

export const PreviewPanel: React.FC = () => {
  const path = useApp((s) => s.previewPath);
  const baseDir = useApp((s) => s.previewBaseDir);
  const pushToast = useApp((s) => s.pushToast);
  const [data, setData] = useState<FilePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!path) {
      setData(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void window.omp
      .readFilePreview(path, baseDir ?? undefined)
      .then((r) => {
        if (cancelled) return;
        setData(r);
        setLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        setData({
          ok: false,
          kind: 'binary',
          name: previewFileName(path),
          path,
          error: e instanceof Error ? e.message : String(e),
        });
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [path, baseDir, nonce]);

  const htmlDoc = useMemo(
    () => (data?.kind === 'html' && data.text ? withBase(data.text, data.path) : ''),
    [data],
  );

  const openExternally = () => {
    const target = data?.path || path;
    if (!target) return;
    void window.omp
      .openPath(target)
      .catch((e) => pushToast(`打开失败：${e instanceof Error ? e.message : String(e)}`, 'error'));
  };

  const backToFiles = () => {
    useApp.getState().setState({ rightPanel: 'files' });
  };

  if (!path) {
    return (
      <div className="preview-panel">
        <div className="panel-header">
          <span>预览</span>
          <div className="preview-actions">
            <button className="btn" onClick={backToFiles} title="切换到文件树">← 文件树</button>
          </div>
        </div>
        <div className="panel-empty">在文件树中点击可预览文件，或点击对话中的「预览」按钮（HTML / 图片 / Markdown / 文本）</div>
      </div>
    );
  }

  return (
    <div className="preview-panel">
      <div className="panel-header">
        <span className="preview-title" title={data?.path || path}>{data?.name ?? previewFileName(path)}</span>
        <div className="preview-actions">
          <button className="btn" onClick={backToFiles} title="返回文件树">← 文件树</button>
          <button className="btn" onClick={() => setNonce((n) => n + 1)} title="重新读取">↻</button>
          <button className="btn" onClick={openExternally} title="用系统默认应用打开">打开</button>
        </div>
      </div>

      <div className="preview-body">
        {loading && <div className="panel-empty">读取中…</div>}
        {!loading && data && !data.ok && <div className="panel-empty">{data.error ?? '无法预览'}</div>}
        {!loading && data?.ok && data.kind === 'html' && (
          <iframe
            className="preview-frame"
            title={data.name}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
            srcDoc={htmlDoc}
          />
        )}
        {!loading && data?.ok && data.kind === 'image' && data.dataUrl && (
          <div className="preview-image-wrap">
            <img className="preview-image" src={data.dataUrl} alt={data.name} />
          </div>
        )}
        {!loading && data?.ok && data.kind === 'markdown' && (
          <div className="preview-markdown markdown">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{data.text ?? ''}</ReactMarkdown>
          </div>
        )}
        {!loading && data?.ok && data.kind === 'text' && (
          <pre className="preview-text">{data.text}</pre>
        )}
      </div>

      <div className="preview-foot">
        {data?.size != null ? `${(data.size / 1024).toFixed(1)} KB` : ''}
        {data?.mime ? ` · ${data.mime}` : ''}
      </div>
    </div>
  );
};
