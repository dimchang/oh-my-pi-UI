/**
 * SettingsLocalApi — 本地控制桥（127.0.0.1 HTTP + SSE）配置页。
 *
 * 复用 SettingsWecom 同套样式类（无额外 CSS），提供：
 * - 启用开关与实时监听状态
 * - 端口（1024..65535）、默认工作空间、默认权限模式、Raw RPC 开关
 * - Bearer Token 脱敏展示、复制与重置
 */

import React, { useEffect, useRef, useState } from 'react';
import { useApp } from '../store';
import { cwdKey, basename } from '../utils/path-key';
import type { ApprovalMode, LocalApiBridgeConfig, LocalApiBridgeStatus, Workspace } from '../../shared/ipc-channels';

export const SettingsLocalApi: React.FC = () => {
  const workspaces = useApp((s) => s.workspaces) ?? [];
  const upsertWorkspace = useApp((s) => s.upsertWorkspace);
  const setCurrentWorkspaceId = useApp((s) => s.setCurrentWorkspaceId);
  const persistWorkspaces = useApp((s) => s.persistWorkspaces);

  const [status, setStatus] = useState<LocalApiBridgeStatus | null>(null);
  const [portText, setPortText] = useState('17890');
  const [cwd, setCwd] = useState('');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('write');
  const [allowRawRpc, setAllowRawRpc] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seededRef = useRef(false);

  const desktopSupported =
    typeof window.omp.getLocalApiStatus === 'function' &&
    typeof window.omp.saveLocalApiConfig === 'function';

  useEffect(() => {
    if (!desktopSupported) return;
    const applyStatus = (s: LocalApiBridgeStatus | null) => {
      setStatus(s);
      if (!s || seededRef.current) return;
      seededRef.current = true;
      setPortText(String(s.port || 17890));
      setCwd(s.cwd || workspaces[0]?.cwd || '');
      setApprovalMode(s.approvalMode);
      setAllowRawRpc(s.allowRawRpc);
    };
    void window.omp.getLocalApiStatus?.().then(applyStatus).catch(() => undefined);
    const off = window.omp.onLocalApiChanged?.((s) => setStatus(s));
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktopSupported]);

  const buildConfig = (enabledOverride?: boolean): LocalApiBridgeConfig => {
    const parsedPort = Number(portText.trim());
    const port = Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : status?.port ?? 17890;
    return {
      enabled: enabledOverride ?? status?.enabled ?? false,
      port,
      token: '', // 留空由主进程保留已存 token
      cwd: cwd || workspaces[0]?.cwd || '',
      approvalMode,
      allowRawRpc,
    };
  };

  const onSave = async (): Promise<void> => {
    if (!window.omp.saveLocalApiConfig) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await window.omp.saveLocalApiConfig(buildConfig());
      setStatus(next);
      setPortText(String(next.port));
      setNotice(next.lastError ? null : '配置已保存');
      if (next.lastError) setError(next.lastError);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onToggle = async (): Promise<void> => {
    if (!status || !window.omp.saveLocalApiConfig) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await window.omp.saveLocalApiConfig(buildConfig(!status.enabled));
      setStatus(next);
      if (next.lastError) setError(next.lastError);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onCopyToken = async (): Promise<void> => {
    if (!window.omp.getLocalApiToken) return;
    setError(null);
    setNotice(null);
    try {
      const token = await window.omp.getLocalApiToken();
      if (!token) {
        setError('当前没有可用 Token');
        return;
      }
      await window.omp.copyText(token);
      setNotice('已复制 Bearer Token 到剪贴板');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onRegenerateToken = async (): Promise<void> => {
    if (!window.omp.regenerateLocalApiToken) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await window.omp.regenerateLocalApiToken();
      setStatus(next);
      setNotice('已生成新 Token（旧 Token 立即失效）');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onAddWorkspace = async (): Promise<void> => {
    const dir = await window.omp.openDirDialog();
    if (!dir) return;
    const id = cwdKey(dir);
    const existing = workspaces.find((w) => w.id === id);
    if (!existing) {
      const ws: Workspace = {
        id,
        cwd: dir,
        displayName: basename(dir),
        collapsed: false,
        createdAt: Date.now(),
        approvalMode: 'write',
      };
      upsertWorkspace(ws);
      setCurrentWorkspaceId(id);
      persistWorkspaces();
    }
    setCwd(existing?.cwd ?? dir);
  };

  const listening = status?.listening ?? false;

  if (!desktopSupported) {
    return (
      <div className="settings-scroll">
        <section className="settings-section">
          <h3 className="settings-section-title">本地控制桥（HTTP + SSE）</h3>
          <div className="hook-empty">本地控制桥仅支持在桌面端配置。</div>
        </section>
      </div>
    );
  }

  return (
    <div className="settings-scroll">
      <section className="settings-section">
        <h3 className="settings-section-title">本地控制桥（HTTP + SSE）</h3>
        <p className="settings-section-desc">
          仅监听 <code>127.0.0.1</code> 并强制 Bearer Token 与 Host 校验，供外部智能体或 CLI 编排驱动{' '}
          OMP 会话，同时在桌面窗口实时渲染执行过程。
        </p>

        <div className="settings-row-end">
          <span className={`wecom-conn-dot ${listening ? 'on' : 'off'}`} />
          <span className="settings-hint">
            {listening ? `监听中 127.0.0.1:${status?.actualPort}` : status?.enabled ? '未监听' : '未启用'}
          </span>
          <label className="settings-checkbox">
            <input
              type="checkbox"
              checked={status?.enabled ?? false}
              onChange={() => void onToggle()}
              disabled={busy}
            />
            <span>启用本地控制桥</span>
          </label>
        </div>

        {(error || status?.lastError) && (
          <div className="hook-error">⚠ {error || status?.lastError}</div>
        )}
        {notice && <div className="settings-hint" style={{ marginBottom: 8 }}>{notice}</div>}

        <div className="settings-field">
          <label className="settings-field-label">监听端口（1024–65535）</label>
          <input
            className="settings-select"
            value={portText}
            onChange={(e) => setPortText(e.target.value)}
            placeholder="17890"
            spellCheck={false}
          />
        </div>

        <div className="settings-field">
          <label className="settings-field-label">默认工作目录</label>
          <select
            className="settings-select"
            value={cwd || workspaces[0]?.cwd || ''}
            onChange={(e) => setCwd(e.target.value)}
          >
            {workspaces.length === 0 && <option value="">（无工作空间）</option>}
            {cwd && !workspaces.some((w) => w.cwd === cwd) && <option value={cwd}>{cwd}</option>}
            {workspaces.map((w) => (
              <option key={w.id} value={w.cwd}>
                {w.displayName || w.cwd}
              </option>
            ))}
          </select>
          <button className="hook-link" onClick={() => void onAddWorkspace()} disabled={busy}>
            + 新建工作空间
          </button>
        </div>

        <div className="settings-field">
          <label className="settings-field-label">默认权限模式</label>
          <select
            className="settings-select"
            value={approvalMode}
            onChange={(e) => setApprovalMode(e.target.value as ApprovalMode)}
          >
            <option value="write">write — 读写自动，执行类弹窗（推荐）</option>
            <option value="yolo">yolo — 全自动（外部编排无人值守常用）</option>
            <option value="always-ask">always-ask — 每次都弹窗</option>
            <option value="always-ask-cached">always-ask-cached — 首次询问并记住（omp 19+）</option>
          </select>
        </div>

        <div className="settings-field">
          <label className="settings-checkbox">
            <input
              type="checkbox"
              checked={allowRawRpc}
              onChange={(e) => setAllowRawRpc(e.target.checked)}
              disabled={busy}
            />
            <span>允许原始 RPC 透传（POST /api/rpc）</span>
          </label>
        </div>

        <div className="settings-field">
          <label className="settings-field-label">Bearer Token</label>
          <div className="settings-row-end" style={{ justifyContent: 'flex-start', gap: 8 }}>
            <code>{status?.tokenPreview || '（未生成）'}</code>
            <button className="settings-btn" onClick={() => void onCopyToken()} disabled={busy}>
              复制 Token
            </button>
            <button className="settings-btn" onClick={() => void onRegenerateToken()} disabled={busy}>
              重置 Token
            </button>
          </div>
        </div>

        <div className="settings-row-end">
          <button className="settings-btn" onClick={() => void onSave()} disabled={busy}>
            {busy ? '保存中…' : '保存配置'}
          </button>
        </div>

        <div className="hook-empty" style={{ marginTop: 14 }}>
          <div>CLI 快速验证：</div>
          <code>node scripts/omp-bridge-cli.mjs health</code>
          <div style={{ marginTop: 6 }}>
            实时指标：SSE 连接 {status?.sseClients ?? 0} · 待应答交互 {status?.pendingRequests ?? 0}
          </div>
        </div>
      </section>
    </div>
  );
};
