/**
 * RemoteFsModal — 远程目录/文件浏览选择器。
 *
 * 在远程浏览器 / Android WebView 下替代桌面 dialog.showOpenDialog，
 * 用于添加工作空间目录、导入 .ts 钩子或 .css 样式文件。
 */

import React, { useCallback, useEffect, useState } from 'react';
import { subscribeRemoteFsRequest, type RemoteFsRequest } from '../omp-bridge';
import type { FileEntry } from '../../shared/ipc-channels';

export const RemoteFsModal: React.FC = () => {
  const [req, setReq] = useState<RemoteFsRequest | null>(null);
  const [dirPath, setDirPath] = useState('');
  const [pathInput, setPathInput] = useState('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => subscribeRemoteFsRequest((next) => {
    setReq(next);
    setSelected(new Set());
    setError('');
  }), []);

  const loadDir = useCallback(async (targetPath?: string) => {
    if (!req || !window.omp.browseRemoteFs) return;
    setLoading(true);
    setError('');
    try {
      const res = await window.omp.browseRemoteFs(targetPath, {
        mode: req.mode,
        extensions: req.extensions,
      });
      setDirPath(res.dirPath);
      setPathInput(res.dirPath);
      setParentPath(res.parentPath);
      setRoots(res.roots);
      setEntries(res.entries);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [req]);

  useEffect(() => {
    if (req) void loadDir(req.initialPath);
  }, [req, loadDir]);

  if (!req) return null;

  const toggleSelect = (p: string) => {
    setSelected((prev) => {
      const next = new Set(req.multiSelect ? prev : []);
      if (prev.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const confirm = () => {
    if (req.mode === 'dir') {
      const picked = [...selected][0] ?? dirPath;
      req.resolve(picked || null);
      return;
    }
    const list = [...selected];
    if (list.length === 0) return;
    req.resolve(req.multiSelect ? list : list[0]!);
  };

  return (
    <div className="modal-overlay" onMouseDown={() => req.resolve(null)}>
      <div className="modal remote-fs-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-title">{req.title}</div>

        {roots.length > 0 && (
          <div className="remote-fs-roots">
            {roots.map((r) => (
              <button
                key={r}
                type="button"
                className={`btn btn-sm ${dirPath.toLowerCase().startsWith(r.toLowerCase()) ? 'btn-primary' : ''}`}
                onClick={() => void loadDir(r)}
              >
                {r}
              </button>
            ))}
          </div>
        )}

        <form
          className="remote-fs-pathbar"
          onSubmit={(e) => {
            e.preventDefault();
            void loadDir(pathInput);
          }}
        >
          <button
            type="button"
            className="btn btn-sm"
            disabled={!parentPath || loading}
            onClick={() => parentPath && void loadDir(parentPath)}
            title="上级目录"
          >
            ↑
          </button>
          <input
            className="form-input"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="输入 PC 路径后回车跳转…"
          />
          <button type="submit" className="btn btn-sm" disabled={loading}>跳转</button>
        </form>

        {error && <div className="settings-error">{error}</div>}

        <div className="remote-fs-list">
          {loading && <div className="settings-placeholder">正在读取 PC 目录…</div>}
          {!loading && entries.length === 0 && <div className="settings-placeholder">目录为空</div>}
          {!loading && entries.map((en) => {
            const isSel = selected.has(en.path);
            return (
              <div
                key={en.path}
                className={`remote-fs-item ${isSel ? 'selected' : ''}`}
                onClick={() => {
                  if (en.isDir) {
                    if (req.mode === 'dir') {
                      if (isSel) void loadDir(en.path);
                      else toggleSelect(en.path);
                    } else {
                      void loadDir(en.path);
                    }
                  } else {
                    toggleSelect(en.path);
                  }
                }}
                onDoubleClick={() => {
                  if (en.isDir) void loadDir(en.path);
                }}
              >
                <span className="remote-fs-icon">{en.isDir ? '📁' : '📄'}</span>
                <span className="remote-fs-name">{en.name}</span>
                {en.isDir && req.mode === 'dir' && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      void loadDir(en.path);
                    }}
                  >
                    打开
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => req.resolve(null)}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={req.mode === 'file' ? selected.size === 0 : !dirPath}
            onClick={confirm}
          >
            {req.mode === 'dir'
              ? (selected.size > 0 ? '选择所选文件夹' : '选择当前目录')
              : `确定 (${selected.size})`}
          </button>
        </div>
      </div>
    </div>
  );
};
