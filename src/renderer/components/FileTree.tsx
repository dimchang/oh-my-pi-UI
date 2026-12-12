import React, { useEffect, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import type { FileEntry } from '../../shared/ipc-channels';
import { Icon } from './Icon';
import { useApp } from '../store';
import { isPreviewable } from '../../shared/preview-files';

/** 把右键菜单定位 clamp 到视口内，避免溢出屏幕（估算菜单尺寸做兜底） */
function clampMenuPos(x: number, y: number): { left: number; top: number } {
  const estW = 180;
  const estH = 120;
  return {
    left: Math.max(0, Math.min(x, window.innerWidth - estW)),
    top: Math.max(0, Math.min(y, window.innerHeight - estH)),
  };
}

interface FileMenuState {
  entry: FileEntry;
  x: number;
  y: number;
}

function formatSize(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 递归节点组件（模块顶层，稳定类型引用）。
 * 之前 DirChildren 定义在 FileTree 函数体内，每次 FileTree 重渲染都会生成新的函数引用，
 * React 按组件类型比对会把它当成"新类型"，整体卸载重建其子树——已展开目录的 kids 状态
 * 丢失、重新 listFiles 拉取。提到顶层后，父级重渲染不再触发展开目录的重建。
 * expanded / onToggle 通过 props 传入，数据变化时正常重渲染但不卸载。
 */
const EntryNode: React.FC<{
  entry: FileEntry;
  depth: number;
  expanded: Set<string>;
  version: number;
  onToggle: (entry: FileEntry) => void;
  onOpenMenu: (entry: FileEntry, x: number, y: number) => void;
  onOpenFile: (entry: FileEntry) => void;
}> = ({ entry, depth, expanded, version, onToggle, onOpenMenu, onOpenFile }) => {
  const isOpen = expanded.has(entry.path);
  const iconName = entry.isDir ? (isOpen ? 'folderOpen' : 'folder') : 'file';
  return (
    <div key={entry.path}>
      <div
        className="ft-item"
        style={{ paddingLeft: 12 + depth * 16 }}
        onClick={() => (entry.isDir ? onToggle(entry) : onOpenFile(entry))}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenMenu(entry, e.clientX, e.clientY);
        }}
        title={entry.path}
      >
        <span className="ft-icon"><Icon name={iconName} size={15} /></span>
        <span className="ft-name">{entry.name}</span>
        {!entry.isDir && <span className="ft-size">{formatSize(entry.size)}</span>}
      </div>
      {entry.isDir && isOpen && (
        <DirChildren dir={entry.path} depth={depth + 1} expanded={expanded} version={version} onToggle={onToggle} onOpenMenu={onOpenMenu} onOpenFile={onOpenFile} />
      )}
    </div>
  );
};

const DirChildren: React.FC<{
  dir: string;
  depth: number;
  expanded: Set<string>;
  version: number;
  onToggle: (entry: FileEntry) => void;
  onOpenMenu: (entry: FileEntry, x: number, y: number) => void;
  onOpenFile: (entry: FileEntry) => void;
}> = ({ dir, depth, expanded, version, onToggle, onOpenMenu, onOpenFile }) => {
  const [kids, setKids] = useState<FileEntry[]>([]);
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    void window.omp.listFiles(dir).then((list) => {
      if (alive) { setKids(list); setErr(''); }
    }).catch((e) => {
      if (alive) { setKids([]); setErr(e instanceof Error ? e.message : String(e)); }
    });
    return () => {
      alive = false;
    };
    // version 变化（父级刷新）时重新拉取已展开子目录
  }, [dir, version]);
  if (err) {
    return <div className="panel-empty" style={{ paddingLeft: 12 + depth * 16 }}>{err}</div>;
  }
  return <>{kids.map((e) => <EntryNode key={e.path} entry={e} depth={depth} expanded={expanded} version={version} onToggle={onToggle} onOpenMenu={onOpenMenu} onOpenFile={onOpenFile} />)}</>;
};

export const FileTree: React.FC<{ cwd: string }> = ({ cwd }) => {
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  /** 刷新版本号：每次刷新 +1，传给 DirChildren 作为 effect 依赖，强制已展开子目录重新拉取 */
  const [version, setVersion] = useState(0);
  const [fileMenu, setFileMenu] = useState<FileMenuState | null>(null);
  const pushToast = useApp((s) => s.pushToast);
  const setPreviewPath = useApp((s) => s.setPreviewPath);
  /** 根目录加载序号：快速切换工作区时只认最后一次请求，防止慢的旧 cwd 结果覆盖新 cwd */
  const loadSeqRef = React.useRef(0);

  /** 左键点可预览文件 → 右栏应用内预览；不可预览二进制文件不切走文件树（避免丢失目录展开态）。 */
  const handleOpenFile = useCallback((entry: FileEntry) => {
    if (entry.isDir) return;
    if (!isPreviewable(entry.path)) {
      pushToast(`暂不支持应用内预览「${entry.name}」，请右键用系统应用打开`, 'info');
      return;
    }
    setPreviewPath(entry.path, cwd);
  }, [cwd, pushToast, setPreviewPath]);

  const load = useCallback((dir: string) => {
    const seq = ++loadSeqRef.current;
    void window.omp.listFiles(dir).then((list) => {
      if (seq !== loadSeqRef.current) return;
      setEntries(list);
      setError('');
    }).catch((e) => {
      if (seq !== loadSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    });
  }, []);

  useEffect(() => {
    if (cwd) load(cwd);
  }, [cwd, load]);

  const toggle = useCallback((entry: FileEntry) => {
    if (!entry.isDir) return;
    const key = entry.path;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const refresh = useCallback(() => {
    if (!cwd) return;
    load(cwd);
    setVersion((v) => v + 1); // 让已展开子目录也重新拉取
  }, [cwd, load]);

  const openMenu = useCallback((entry: FileEntry, x: number, y: number) => {
    document.dispatchEvent(new CustomEvent('omp:ctxmenu-open'));
    setFileMenu({ entry, x, y });
  }, []);

  const closeMenu = useCallback(() => setFileMenu(null), []);

  // 右键菜单关闭：click（非 mousedown，避免提前关闭吞掉 ctx-item 的 onClick）+ 其他菜单打开时互斥
  React.useEffect(() => {
    if (!fileMenu) return;
    const onDoc = () => closeMenu();
    const onOtherMenu = () => closeMenu();
    document.addEventListener('click', onDoc);
    document.addEventListener('omp:ctxmenu-open', onOtherMenu);
    return () => {
      document.removeEventListener('click', onDoc);
      document.removeEventListener('omp:ctxmenu-open', onOtherMenu);
    };
  }, [fileMenu, closeMenu]);

  /** 目录 → 资源管理器打开；文件 → 系统关联应用打开（shell.openPath）。 */
  const handleOpen = useCallback(async (entry: FileEntry) => {
    closeMenu();
    try {
      await window.omp.openPath(entry.path);
    } catch (e) {
      pushToast(`打开失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [closeMenu, pushToast]);

  /** 在文件管理器中定位并高亮该文件（仅文件项）。 */
  const handleReveal = useCallback((entry: FileEntry) => {
    closeMenu();
    void window.omp.showItemInFolder(entry.path)
      .catch((e) => pushToast(`打开目录失败：${e instanceof Error ? e.message : String(e)}`, 'error'));
  }, [closeMenu, pushToast]);

  return (
    <div className="file-tree">
      <div className="panel-header">
        <span>文件</span>
        <button className="btn" onClick={refresh} title="刷新">↻</button>
      </div>
      {error ? (
        <div className="panel-empty">{error}</div>
      ) : entries.length === 0 ? (
        <div className="panel-empty">空目录</div>
      ) : (
        <div className="ft-list">
          {entries.map((e) => <EntryNode key={e.path} entry={e} depth={1} expanded={expanded} version={version} onToggle={toggle} onOpenMenu={openMenu} onOpenFile={handleOpenFile} />)}
        </div>
      )}
      {fileMenu && createPortal(
        <div
          className="ctx-menu"
          style={{ ...clampMenuPos(fileMenu.x, fileMenu.y), position: 'fixed' }}
          onClick={(e) => e.stopPropagation()}
        >
          {!fileMenu.entry.isDir && isPreviewable(fileMenu.entry.path) && (
            <div className="ctx-item" onClick={() => { closeMenu(); setPreviewPath(fileMenu.entry.path, cwd); }}>预览</div>
          )}
          <div className="ctx-item" onClick={() => void handleOpen(fileMenu.entry)}>
            {fileMenu.entry.isDir ? '在资源管理器中打开' : '用系统应用打开'}
          </div>
          {!fileMenu.entry.isDir && (
            <div className="ctx-item" onClick={() => handleReveal(fileMenu.entry)}>在文件管理器中显示</div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
};
