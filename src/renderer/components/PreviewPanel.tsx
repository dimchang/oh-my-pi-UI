/**
 * PreviewPanel — 右栏「预览」：应用内查看 HTML / 图片 / Markdown / 文本。
 *
 * 触发：文件树点击文件 → store.setPreviewPath(path) → rightPanel='preview'。
 * 渲染：
 *   html    → iframe srcDoc（注入 <base> 指向文件所在目录，让相对图片/CSS 能加载）
 *   image   → img DataURL
 *   markdown→ react-markdown + gfm
 *   text    → <pre>
 * 不引入 webview，全部在主渲染进程内完成，零外部依赖。
 */
import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useApp } from '../store';
import type { FilePreview } from '../../shared/ipc-channels';

/** Windows/Unix 绝对路径 → 其所在目录的 file:// URL（给 iframe 的 <base> 用） */
function fileUrlDir(p: string): string {
  const s = p.replace(/\\/g, '/');
  const abs = /^[a-zA-Z]:/.test(s) ? '/' + s : s;
  return 'file://' + abs.slice(0, abs.lastIndexOf('/') + 1);
}

/** 给 HTML 注入 <base>，否则 srcDoc 里的相对资源会以 about:srcdoc 为基准而全丢 */
function withBase(html: string, filePath: string): string {
  const base = `<base href="${fileUrlDir(filePath).replace(/"/g, '&quot;')}">`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head([^>]*)>/i, `<head$1>${base}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html([^>]*)>/i, `<html$1><head>${base}</head>`);
  return base + html;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

export const PreviewPanel: React.FC = () => {
  const path = useApp((s) => s.previewPath);
  const pushToast = useApp((s) => s.pushToast);
  const [data, setData] = useState<FilePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!path) { setData(null); return; }
    let cancelled = false;
    setLoading(true);
    void window.omp.readFilePreview(path).then((r) => {
      if (cancelled) return;
      setData(r);
      setLoading(false);
    }).catch((e) => {
      if (cancelled) return;
      setData({ ok: false, kind: 'binary', name: baseName(path), path, error: e instanceof Error ? e.message : String(e) });
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [path, nonce]);

  const htmlDoc = useMemo(
    () => (data?.kind === 'html' && data.text ? withBase(data.text, data.path) : ''),
    [data],
  );

  const openExternally = () => {
    if (!path) return;
    void window.omp.openPath(path).catch((e) => pushToast(`打开失败：${e instanceof Error ? e.message : String(e)}`, 'error'));
  };

  if (!path) {
    return (
      <div className="preview-panel">
        <div className="panel-header"><span>预览</span></div>
        <div className="panel-empty">在文件树中点击文件即可预览（HTML / 图片 / Markdown / 文本）</div>
      </div>
    );
  }

  return (
    <div className="preview-panel">
      <div className="panel-header">
        <span className="preview-title" title={path}>{data?.name ?? baseName(path)}</span>
        <div className="preview-actions">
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
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
            srcDoc={htmlDoc}
          />
        )}
        {!loading && data?.ok && data.kind === 'image' && data.dataUrl && (
          <div className="preview-image-wrap">
            <img className="preview-image" src={data.dataUrl} alt={data.name} />
          </div>
        )}
        {!loading && data?.ok && data.kind === 'markdown' && (
          <div className="preview-markdown">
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
