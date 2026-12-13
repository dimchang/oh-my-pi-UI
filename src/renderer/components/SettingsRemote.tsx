/**
 * SettingsRemote — 设置页「远程访问」Tab（仅桌面端可用）。
 *
 * 功能：总开关 / Kill Switch 一键全部吊销并停服、Tailscale/LAN 网卡显式绑定、
 * 配对二维码与 60s 倒计时文本码、已配对设备管理、TLS 证书指纹/SAN 续签/换密钥与自定义证书热重载。
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useApp } from '../store';
import type {
  RemoteBindMode,
  RemotePairingInfo,
  RemoteStatusSnapshot,
} from '../../shared/remote-types';

export const SettingsRemote: React.FC = () => {
  const remoteSupported = typeof window.omp.getRemoteStatus === 'function';
  const [status, setStatus] = useState<RemoteStatusSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pairing, setPairing] = useState<RemotePairingInfo | null>(null);
  const [countdownSec, setCountdownSec] = useState(0);
  const [confirmAction, setConfirmAction] = useState<'kill' | 'regen-cert' | null>(null);

  const [portDraft, setPortDraft] = useState('17580');
  const [customCertPath, setCustomCertPath] = useState('');
  const [customKeyPath, setCustomKeyPath] = useState('');
  const [customDomain, setCustomDomain] = useState('');

  const applySnap = useCallback((snap: RemoteStatusSnapshot) => {
    setStatus(snap);
    useApp.getState().setState({ remoteStatus: snap });
    setPortDraft(String(snap.config.port));
    setCustomCertPath(snap.config.customCert?.certPath ?? '');
    setCustomKeyPath(snap.config.customCert?.keyPath ?? '');
    setCustomDomain(snap.config.customCert?.domain ?? '');
    setError(snap.lastError ?? '');
  }, []);

  const refresh = useCallback(async () => {
    if (!window.omp.getRemoteStatus) return;
    try {
      const snap = await window.omp.getRemoteStatus();
      applySnap(snap);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [applySnap]);

  useEffect(() => {
    if (!remoteSupported) return;
    void refresh();
    const off = window.omp.onRemoteStatusChanged?.((snap) => applySnap(snap));
    return () => off?.();
  }, [remoteSupported, refresh, applySnap]);

  useEffect(() => {
    if (!pairing) {
      setCountdownSec(0);
      return;
    }
    const tick = () => {
      const rem = Math.max(0, Math.ceil((pairing.expiresAt - Date.now()) / 1000));
      setCountdownSec(rem);
      if (rem === 0) setPairing(null);
    };
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [pairing]);

  if (!remoteSupported) {
    return (
      <div className="settings-scroll">
        <section className="settings-section">
          <h3 className="settings-section-title">远程访问管理</h3>
          <p className="settings-section-desc">
            当前正在远程客户端中使用。远程服务的开关、网卡绑定与设备配对吊销仅可在 PC 端桌面窗口中操作。
          </p>
        </section>
      </div>
    );
  }

  const savePatch = async (patch: Parameters<NonNullable<typeof window.omp.saveRemoteConfig>>[0]) => {
    if (!window.omp.saveRemoteConfig) return;
    setBusy(true);
    setError('');
    try {
      const snap = await window.omp.saveRemoteConfig(patch);
      applySnap(snap);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleGeneratePairing = async () => {
    if (!window.omp.createRemotePairing) return;
    setBusy(true);
    setError('');
    try {
      const info = await window.omp.createRemotePairing();
      setPairing(info);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cfg = status?.config;
  const tsCandidates = status?.candidates.filter((c) => c.kind === 'tailscale') ?? [];
  const lanCandidates = status?.candidates.filter((c) => c.kind === 'lan') ?? [];

  return (
    <div className="settings-scroll">
      <section className="settings-section">
        <h3 className="settings-section-title">远程服务状态（HTTPS + WSS · IPv4-only）</h3>
        <p className="settings-section-desc">
          默认关闭。开启后仅监听选定的 Tailscale / 局域网 IPv4 地址（严禁 0.0.0.0 泛监听，不占用本机 127.0.0.1），供手机 App 与手机浏览器远程访问。本机外部智能体 / MCP 请前往左侧「本地控制桥」。
        </p>

        {error && <div className="settings-error" style={{ marginBottom: 12 }}>{error}</div>}
        {status?.lastWarning && (
          <div className="remote-warning-banner" style={{ marginBottom: 12 }}>⚠ {status.lastWarning}</div>
        )}

        <div className="remote-status-bar">
          <div>
            <span className={`status-dot ${status?.running ? 'on' : 'off'}`} style={{ marginRight: 8 }} />
            <strong>{status?.running ? '运行中' : '已停止'}</strong>
            {status?.running && status.listeningAddresses.length > 0 && (
              <span className="settings-hint" style={{ marginLeft: 10 }}>
                监听：{status.listeningAddresses.join(' , ')}
                {` · 在线设备 ${status.onlineCount} 台`}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className={`btn ${cfg?.enabled ? '' : 'btn-primary'}`}
              disabled={busy}
              onClick={() => void savePatch({ enabled: !cfg?.enabled })}
            >
              {cfg?.enabled ? '关闭服务' : '开启远程服务'}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => setConfirmAction('kill')}
              title="立即停服、踢掉全部已连接远程设备并清空远程设备凭据（不影响本地控制桥）"
            >
              Kill Switch（全部吊销并停服）
            </button>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <h3 className="settings-section-title">网络与网卡绑定</h3>
        <div className="remote-form">
          <div className="remote-field">
            <label className="remote-field-label">远程网络暴露</label>
            <div className="remote-field-control">
              <div className="segmented">
                {([
                  { value: 'tailscale-only', label: '仅 Tailscale（最安全）' },
                  { value: 'lan-and-tailscale', label: '局域网 + Tailscale' },
                ] as Array<{ value: RemoteBindMode; label: string }>).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`segmented-item ${cfg?.bindMode === opt.value ? 'active' : ''}`}
                    disabled={busy}
                    onClick={() => void savePatch({ bindMode: opt.value })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <p className="remote-field-hint">
                仅监听下方选定的具体 IPv4 网卡地址，不绑定 0.0.0.0 或本机 127.0.0.1。
              </p>
            </div>
          </div>

          <div className="remote-field">
            <label className="remote-field-label">Tailscale 地址</label>
            <div className="remote-field-control">
              <select
                className="settings-select"
                value={cfg?.selectedTailscaleIp ?? tsCandidates[0]?.ip ?? ''}
                onChange={(e) => void savePatch({ selectedTailscaleIp: e.target.value || undefined })}
              >
                {tsCandidates.length === 0 && <option value="">未检测到 Tailscale 接口（100.64/10）</option>}
                {tsCandidates.map((c) => (
                  <option key={c.ip} value={c.ip}>
                    {c.ip}（{c.name}{c.verified ? ' · 已核实' : ''}）
                  </option>
                ))}
              </select>
            </div>
          </div>

          {cfg?.bindMode === 'lan-and-tailscale' && (
            <div className="remote-field">
              <label className="remote-field-label">局域网地址</label>
              <div className="remote-field-control">
                <select
                  className="settings-select"
                  value={cfg?.selectedLanIp ?? lanCandidates[0]?.ip ?? ''}
                  onChange={(e) => void savePatch({ selectedLanIp: e.target.value || undefined })}
                >
                  {lanCandidates.length === 0 && <option value="">未检测到物理局域网 IPv4</option>}
                  {lanCandidates.map((c) => (
                    <option key={c.ip} value={c.ip}>{c.ip}（{c.name}）</option>
                  ))}
                </select>
              </div>
            </div>
          )}

          <div className="remote-field">
            <label className="remote-field-label">监听端口</label>
            <div className="remote-field-control">
              <div className="remote-field-row">
                <input
                  className="form-input"
                  style={{ width: 110 }}
                  placeholder="17580"
                  value={portDraft}
                  onChange={(e) => setPortDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => {
                    const n = Number(portDraft);
                    if (Number.isInteger(n) && n >= 1024 && n <= 65535) {
                      void savePatch({ port: n });
                    } else {
                      setError('端口必须为 1024–65535 之间的整数');
                    }
                  }}
                >
                  应用端口
                </button>
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void refresh()}>
                  刷新网卡探测
                </button>
                <span className="remote-field-hint">默认 17580</span>
              </div>
            </div>
          </div>

          <div className="remote-field">
            <label className="remote-field-label">后台运行</label>
            <div className="remote-field-control">
              <div className="remote-checks-row">
                <label className="remote-check">
                  <input
                    type="checkbox"
                    checked={cfg?.minimizeToTray ?? true}
                    onChange={(e) => void savePatch({ minimizeToTray: e.target.checked })}
                  />
                  <span>关闭窗口时最小化到系统托盘（保活定时任务）</span>
                </label>
                <label className="remote-check">
                  <input
                    type="checkbox"
                    checked={cfg?.preventSleep ?? true}
                    onChange={(e) => void savePatch({ preventSleep: e.target.checked })}
                  />
                  <span>远程服务运行时阻止电脑休眠</span>
                </label>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <h3 className="settings-section-title">配对新设备 & 已配对远程设备</h3>
        <div className="remote-field-row" style={{ marginBottom: 12 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !status?.running}
            onClick={() => void handleGeneratePairing()}
          >
            生成配对二维码（60 秒有效）
          </button>
          {status?.endpoints?.[0] && (
            <span className="settings-hint">
              手机浏览器配对页：<code>{status.endpoints[0].origin}/pair</code>
            </span>
          )}
        </div>

        {pairing && (
          <div className="remote-pairing-box">
            <img src={pairing.qrDataUrl} alt="配对二维码" className="remote-qr-img" />
            <div className="remote-pairing-meta">
              <div><strong>剩余有效时间：{countdownSec} 秒</strong></div>
              <div className="settings-hint">Android App 直接扫码；手机浏览器可访问 <code>/pair</code> 输入下方配对码：</div>
              <div className="remote-pair-code">
                <code>{pairing.pairCode}</code>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void window.omp.copyText(pairing.pairCode)}
                >
                  复制配对码
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="remote-device-list">
          {(status?.devices.length ?? 0) === 0 && (
            <div className="settings-placeholder">暂无已配对设备</div>
          )}
          {status?.devices.map((d) => (
            <div key={d.id} className="remote-device-row">
              <div>
                <div className="remote-device-name">
                  <span className={`status-dot ${d.online ? 'on' : 'off'}`} style={{ marginRight: 6 }} />
                  <strong>{d.name}</strong>
                  <span className="provider-badge" style={{ marginLeft: 8 }}>{d.platform}</span>
                </div>
                <div className="settings-hint">
                  最近 IP：{d.lastIp || '-'} · 最近活跃：{new Date(d.lastSeenAt).toLocaleString()}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={busy}
                onClick={() => void window.omp.revokeRemoteDevice?.(d.id).then(applySnap)}
              >
                踢出/吊销
              </button>
            </div>
          ))}
        </div>
      </section>

      <section className="settings-section">
        <h3 className="settings-section-title">TLS 证书（叶证书 SPKI SHA-256）</h3>
        <div className="settings-hint" style={{ marginBottom: 8, wordBreak: 'break-all' }}>
          当前模式：<strong>{status?.certMode === 'custom' ? '自定义 / .ts.net 证书' : '内置自签名'}</strong>
          <br />
          当前指纹：<code>{status?.certPin || '未初始化'}</code>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || !status?.running}
            onClick={() => void window.omp.renewRemoteCertSan?.().then(applySnap)}
            title="保留现有私钥，仅按当前网卡 IP 重新签发 SAN（已配对设备免重配）"
          >
            续签 IP SAN（免重配）
          </button>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            disabled={busy}
            onClick={() => setConfirmAction('regen-cert')}
          >
            重新生成证书与密钥
          </button>
        </div>

        <div className="remote-field">
          <label className="remote-field-label">自定义证书</label>
          <div className="remote-field-control">
            <p className="remote-field-hint">可选，例如 Tailscale `.ts.net` 证书</p>
            <div className="remote-cert-stack">
              <input
                className="form-input"
                placeholder="证书文件路径（例如 C:\certs\my-pc.ts.net.crt）"
                value={customCertPath}
                onChange={(e) => setCustomCertPath(e.target.value)}
              />
              <input
                className="form-input"
                placeholder="私钥文件路径（例如 C:\certs\my-pc.ts.net.key）"
                value={customKeyPath}
                onChange={(e) => setCustomKeyPath(e.target.value)}
              />
              <input
                className="form-input"
                placeholder="域名（例如 my-pc.tailnet-abc.ts.net）"
                value={customDomain}
                onChange={(e) => setCustomDomain(e.target.value)}
              />
              <div className="remote-field-row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() =>
                    void savePatch({
                      customCert:
                        customCertPath.trim() && customKeyPath.trim()
                          ? {
                              certPath: customCertPath.trim(),
                              keyPath: customKeyPath.trim(),
                              domain: customDomain.trim() || undefined,
                            }
                          : undefined,
                    })
                  }
                >
                  保存自定义证书
                </button>
                {cfg?.customCert && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void window.omp.reloadCustomRemoteCert?.().then(applySnap)}
                  >
                    热重载证书文件
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {confirmAction && (
        <div className="modal-overlay" onMouseDown={() => setConfirmAction(null)}>
          <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-title">
              {confirmAction === 'kill' ? '确认执行 Kill Switch？' : '确认重新生成 TLS 证书与密钥？'}
            </div>
            <div className="modal-message">
              {confirmAction === 'kill'
                ? '此操作将立即停止远程服务、强断全部在途连接与 WebSocket，并吊销所有已配对远程设备。本地控制桥与本机已运行的 OMP 会话任务不受影响。'
                : '重新生成密钥会改变证书 SPKI 指纹，将立即断开并吊销所有已配对远程设备（不影响本地控制桥），所有手机均需重新扫码配对。'}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setConfirmAction(null)}>取消</button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  const act = confirmAction;
                  setConfirmAction(null);
                  if (act === 'kill') void window.omp.revokeAllRemoteDevices?.().then(applySnap);
                  else void window.omp.regenerateRemoteCert?.().then(applySnap);
                }}
              >
                确认执行
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
