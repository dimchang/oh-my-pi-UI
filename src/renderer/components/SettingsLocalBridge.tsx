/**
 * SettingsLocalBridge — 设置页「本地控制桥」Tab（仅桌面端可用）。
 *
 * 与「远程访问」彻底解耦：
 * - 独立开关与独立端口（默认 17581，仅监听 127.0.0.1），不依赖远程服务；
 * - 独立已配对 Agent 令牌管理与独立 Kill Switch（不触碰远程设备）；
 * - 支持为每个已配对 Agent 独立配置默认权限模式、默认模型与默认工作目录，
 *   修改立即生效、无需重新配对或更换令牌。
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../store';
import { fetchAvailableModels } from '../utils/available-models';
import { modelKey } from '../utils/path-key';
import type { ApprovalMode } from '../../shared/ipc-channels';
import type { ModelInfo } from '../../shared/rpc-types';
import type {
  LocalBridgeAgentInfo,
  LocalBridgeAgentInput,
  LocalBridgeStatusSnapshot,
  LocalBridgeTokenResult,
} from '../../shared/remote-types';

const APPROVAL_OPTIONS: Array<{ value: ApprovalMode; label: string; shortLabel: string }> = [
  { value: 'yolo', label: 'yolo — 全自动批准（无人值守）', shortLabel: 'YOLO' },
  { value: 'write', label: 'write — 读写自动，执行类弹窗', shortLabel: 'Write' },
  { value: 'always-ask', label: 'always-ask — 每次工具调用都弹窗', shortLabel: 'Always Ask' },
  { value: 'always-ask-cached', label: 'always-ask-cached — 首次询问并记住（omp 19+）', shortLabel: 'Ask & Remember' },
];

function approvalShortLabel(mode: ApprovalMode): string {
  return APPROVAL_OPTIONS.find((o) => o.value === mode)?.shortLabel ?? mode;
}

interface AgentDraft {
  name: string;
  approvalMode: ApprovalMode;
  model: string;
  defaultCwd: string;
}

const EMPTY_CREATE_DRAFT: AgentDraft = {
  name: 'Antigravity',
  approvalMode: 'yolo',
  model: '',
  defaultCwd: '',
};

export const SettingsLocalBridge: React.FC = () => {
  const supported = typeof window.omp.getLocalBridgeStatus === 'function';
  const workspaces = useApp((s) => s.workspaces) ?? [];
  const enabledModels = useApp((s) => s.enabledModels);

  const [status, setStatus] = useState<LocalBridgeStatusSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [portDraft, setPortDraft] = useState('17581');

  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);

  const [creatorOpen, setCreatorOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<AgentDraft>(EMPTY_CREATE_DRAFT);
  const [createdToken, setCreatedToken] = useState<LocalBridgeTokenResult | null>(null);
  const [copiedHint, setCopiedHint] = useState('');

  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<AgentDraft>(EMPTY_CREATE_DRAFT);
  const [confirmKill, setConfirmKill] = useState(false);

  const applySnap = useCallback((snap: LocalBridgeStatusSnapshot) => {
    setStatus(snap);
    setPortDraft(String(snap.config.port));
    setError(snap.lastError ?? '');
  }, []);

  const refreshStatus = useCallback(async () => {
    if (!window.omp.getLocalBridgeStatus) return;
    try {
      const snap = await window.omp.getLocalBridgeStatus();
      applySnap(snap);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [applySnap]);

  const loadModels = useCallback(async (cacheOnly: boolean) => {
    const sp = useApp.getState().currentSessionPath ?? '';
    if (!cacheOnly) setModelsLoading(true);
    try {
      const res = await fetchAvailableModels(sp, { cacheOnly });
      setModels(res.models);
    } catch {
      /* 忽略模型列表拉取失败 */
    } finally {
      if (!cacheOnly) setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!supported) return;
    void refreshStatus();
    void loadModels(true);
    const off = window.omp.onLocalBridgeStatusChanged?.((snap) => applySnap(snap));
    return () => off?.();
  }, [supported, refreshStatus, loadModels, applySnap]);

  const visibleModels = useMemo(() => {
    if (!enabledModels || enabledModels.length === 0) return models;
    const set = new Set(enabledModels);
    return models.filter((m) => set.has(modelKey(m)));
  }, [models, enabledModels]);

  if (!supported) {
    return (
      <div className="settings-scroll">
        <section className="settings-section">
          <h3 className="settings-section-title">本地控制桥</h3>
          <p className="settings-section-desc">
            当前正在远程客户端中使用。本地控制桥的开关、端口与已配对 Agent 管理仅可在 PC 端桌面窗口中操作。
          </p>
        </section>
      </div>
    );
  }

  const saveConfigPatch = async (patch: Parameters<NonNullable<typeof window.omp.saveLocalBridgeConfig>>[0]) => {
    if (!window.omp.saveLocalBridgeConfig) return;
    setBusy(true);
    setError('');
    try {
      const snap = await window.omp.saveLocalBridgeConfig(patch);
      applySnap(snap);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await refreshStatus();
    } finally {
      setBusy(false);
    }
  };

  const copyWithFeedback = async (text: string, label: string) => {
    await window.omp.copyText(text);
    setCopiedHint(`已复制${label}`);
    window.setTimeout(() => setCopiedHint(''), 2000);
  };

  const pickDirectory = async (current: string, onPicked: (dir: string) => void) => {
    const dir = await window.omp.openDirDialog(current || workspaces[0]?.cwd || undefined);
    if (dir) onPicked(dir);
  };

  const handleCreateAgent = async () => {
    if (!window.omp.createLocalBridgeAgent) return;
    setBusy(true);
    setError('');
    setCopiedHint('');
    try {
      const input: LocalBridgeAgentInput = {
        name: createDraft.name.trim() || 'Antigravity',
        approvalMode: createDraft.approvalMode,
        model: createDraft.model.trim() || undefined,
        defaultCwd: createDraft.defaultCwd.trim() || undefined,
      };
      const res = await window.omp.createLocalBridgeAgent(input);
      setCreatedToken(res);
      setCreatorOpen(false);
      setCreateDraft(EMPTY_CREATE_DRAFT);
      await refreshStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const beginEditAgent = (agent: LocalBridgeAgentInfo) => {
    setEditingAgentId(agent.id);
    setEditDraft({
      name: agent.name,
      approvalMode: agent.approvalMode,
      model: agent.model ?? '',
      defaultCwd: agent.defaultCwd ?? '',
    });
  };

  const handleSaveEditAgent = async () => {
    if (!editingAgentId || !window.omp.updateLocalBridgeAgent) return;
    setBusy(true);
    setError('');
    try {
      const snap = await window.omp.updateLocalBridgeAgent(editingAgentId, {
        name: editDraft.name.trim() || '外部智能体',
        approvalMode: editDraft.approvalMode,
        model: editDraft.model.trim(),
        defaultCwd: editDraft.defaultCwd.trim(),
      });
      applySnap(snap);
      setEditingAgentId(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAgent = async (agentId: string) => {
    if (!window.omp.revokeLocalBridgeAgent) return;
    setBusy(true);
    setError('');
    try {
      const snap = await window.omp.revokeLocalBridgeAgent(agentId);
      applySnap(snap);
      if (editingAgentId === agentId) setEditingAgentId(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cfg = status?.config;
  const effectiveMcpUrl = status?.mcpUrl || `http://127.0.0.1:${cfg?.port ?? 17581}/mcp`;
  const createdMcpUrl = createdToken?.mcpUrl || effectiveMcpUrl;
  const mcpSnippet = createdToken
    ? JSON.stringify(
        {
          mcpServers: {
            'omp-ui': {
              url: createdMcpUrl,
              headers: {
                Authorization: `Bearer ${createdToken.deviceToken}`,
              },
            },
          },
        },
        null,
        2,
      )
    : '';

  const renderModelSelect = (value: string, onChange: (v: string) => void) => {
    const hasCurrent = value && !visibleModels.some((m) => `${m.provider}/${m.id}` === value);
    const modelMap = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
    const currentInfo = value ? modelMap.get(value) : undefined;
    return (
      <div className="remote-field-row">
        <select
          className="settings-select"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">跟随 OMP 默认模型</option>
          {hasCurrent && (
            <option value={value}>
              {currentInfo?.name && currentInfo.name !== currentInfo.id
                ? `${currentInfo.name} (${value})`
                : value}
            </option>
          )}
          {visibleModels.map((m) => {
            const key = `${m.provider}/${m.id}`;
            return (
              <option key={key} value={key}>
                {m.name && m.name !== m.id ? `${m.name} (${key})` : key}
              </option>
            );
          })}
        </select>
        <button
          type="button"
          className="btn btn-sm"
          disabled={modelsLoading}
          onClick={() => void loadModels(false)}
          title="重新拉取可用模型列表"
        >
          {modelsLoading ? '刷新中…' : '刷新模型'}
        </button>
      </div>
    );
  };

  const renderCwdSelect = (value: string, onChange: (v: string) => void) => {
    const customSelected = value && !workspaces.some((w) => w.cwd === value);
    return (
      <div className="remote-field-row">
        <select
          className="settings-select"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">跟随首个已注册工作空间</option>
          {customSelected && <option value={value}>{value}</option>}
          {workspaces.map((w) => (
            <option key={w.id} value={w.cwd}>
              {w.displayName || w.cwd}（{w.cwd}）
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void pickDirectory(value, onChange)}
        >
          选择目录…
        </button>
      </div>
    );
  };

  return (
    <div className="settings-scroll">
      <section className="settings-section">
        <h3 className="settings-section-title">本地控制桥（HTTP MCP · 仅 127.0.0.1）</h3>
        <p className="settings-section-desc">
          默认关闭，与「远程访问」完全独立。开启后仅在 <code>127.0.0.1</code> 启动标准 Streamable HTTP MCP 服务，
          供本机 Antigravity / Claude Code / Cursor / Codex 等外部智能体安全调用本机 OMP-UI。
        </p>

        {error && <div className="settings-error" style={{ marginBottom: 12 }}>{error}</div>}

        <div className="remote-status-bar">
          <div>
            <span className={`status-dot ${status?.running ? 'on' : 'off'}`} style={{ marginRight: 8 }} />
            <strong>{status?.running ? '运行中' : '已停止'}</strong>
            <span className="settings-hint" style={{ marginLeft: 10 }}>
              {status?.running
                ? `MCP 端点：${effectiveMcpUrl} · 已配对 Agent ${status.agents.length} 个`
                : `待监听：${effectiveMcpUrl} · 已配对 Agent ${status?.agents.length ?? 0} 个`}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className={`btn ${cfg?.enabled ? '' : 'btn-primary'}`}
              disabled={busy}
              onClick={() => void saveConfigPatch({ enabled: !cfg?.enabled })}
            >
              {cfg?.enabled ? '关闭本地控制桥' : '开启本地控制桥'}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => setConfirmKill(true)}
              title="立即停止本地控制桥并吊销所有已配对 Agent 令牌（不影响远程访问设备）"
            >
              Kill Switch（全部吊销并停服）
            </button>
          </div>
        </div>

        <div className="remote-form" style={{ marginTop: 14 }}>
          <div className="remote-field">
            <label className="remote-field-label">监听端口</label>
            <div className="remote-field-control">
              <div className="remote-field-row">
                <input
                  className="form-input"
                  style={{ width: 110 }}
                  placeholder="17581"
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
                      void saveConfigPatch({ port: n });
                    } else {
                      setError('端口必须为 1024–65535 之间的整数');
                    }
                  }}
                >
                  应用端口
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void copyWithFeedback(effectiveMcpUrl, ' MCP 端点')}
                >
                  复制端点 URL
                </button>
                <span className="remote-field-hint">默认 17581，仅绑定 127.0.0.1</span>
                {copiedHint && !createdToken && <span className="remote-field-hint">{copiedHint}</span>}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <h3 className="settings-section-title">已配对 Agent & 独立运行配置</h3>
        <p className="settings-section-desc">
          每个已配对 Agent 可单独配置默认<strong>权限模式</strong>、<strong>模型</strong>与<strong>默认工作目录</strong>：
          外部未指定时按此默认执行；外部显式传参时允许覆盖，若指定的模型找不到或权限模式无效则自动回退为该 Agent 默认配置。修改后即时生效，无需重新配对。
        </p>

        <div className="remote-field-row" style={{ marginBottom: 12 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              setCreatedToken(null);
              setEditingAgentId(null);
              setCreatorOpen((v) => !v);
            }}
          >
            {creatorOpen ? '收起新建表单' : '+ 生成 Agent 令牌'}
          </button>
          {!status?.running && (
            <span className="settings-hint">提示：可先配对并设置 Agent 参数，开启上方本地控制桥后即可接入。</span>
          )}
        </div>

        {creatorOpen && (
          <div className="remote-pairing-box" style={{ marginBottom: 14 }}>
            <div className="remote-pairing-meta">
              <div><strong>签发新的本地控制桥 Agent 令牌</strong></div>
              <div className="remote-field-hint">
                令牌 90 天滑动有效，仅在创建时展示一次明文，磁盘仅保存 SHA-256 哈希；与远程访问设备彻底隔离，不可互用。
              </div>
              <div className="remote-form" style={{ marginTop: 6 }}>
                <div className="remote-field">
                  <label className="remote-field-label">Agent 名称</label>
                  <div className="remote-field-control">
                    <input
                      className="form-input"
                      style={{ width: '100%', maxWidth: 360 }}
                      placeholder="例如：Antigravity / Claude Code / Cursor"
                      value={createDraft.name}
                      onChange={(e) => setCreateDraft((d) => ({ ...d, name: e.target.value }))}
                    />
                  </div>
                </div>
                <div className="remote-field">
                  <label className="remote-field-label">默认权限模式</label>
                  <div className="remote-field-control">
                    <select
                      className="settings-select"
                      value={createDraft.approvalMode}
                      onChange={(e) =>
                        setCreateDraft((d) => ({ ...d, approvalMode: e.target.value as ApprovalMode }))
                      }
                    >
                      {APPROVAL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="remote-field">
                  <label className="remote-field-label">默认模型</label>
                  <div className="remote-field-control">
                    {renderModelSelect(createDraft.model, (v) => setCreateDraft((d) => ({ ...d, model: v })))}
                  </div>
                </div>
                <div className="remote-field">
                  <label className="remote-field-label">默认工作目录</label>
                  <div className="remote-field-control">
                    {renderCwdSelect(createDraft.defaultCwd, (v) => setCreateDraft((d) => ({ ...d, defaultCwd: v })))}
                  </div>
                </div>
                <div className="remote-field-row" style={{ marginTop: 4 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busy}
                    onClick={() => void handleCreateAgent()}
                  >
                    确认生成令牌
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => setCreatorOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {createdToken && (
          <div className="remote-pairing-box" style={{ marginBottom: 14 }}>
            <div className="remote-pairing-meta">
              <div className="remote-field-row" style={{ justifyContent: 'space-between' }}>
                <strong>已签发「{createdToken.agent.name}」访问令牌（仅展示这一次）</strong>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setCreatedToken(null)}
                >
                  关闭
                </button>
              </div>
              <div className="remote-pair-code">
                <code>{createdToken.deviceToken}</code>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void copyWithFeedback(createdToken.deviceToken, '访问令牌')}
                >
                  复制令牌
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void copyWithFeedback(mcpSnippet, ' MCP 配置 JSON')}
                >
                  复制 MCP 配置
                </button>
                {copiedHint && <span className="remote-field-hint">{copiedHint}</span>}
              </div>
              <pre className="remote-mcp-code">{mcpSnippet}</pre>
            </div>
          </div>
        )}

        <div className="remote-device-list">
          {(status?.agents.length ?? 0) === 0 && (
            <div className="settings-placeholder">暂无已配对 Agent</div>
          )}
          {status?.agents.map((agent) => {
            const isEditing = editingAgentId === agent.id;
            return (
              <div key={agent.id} className="local-bridge-agent-card">
                <div className="local-bridge-agent-head">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="remote-device-name">
                      <strong>{agent.name}</strong>
                      <span className="provider-badge" style={{ marginLeft: 8 }}>
                        权限：{approvalShortLabel(agent.approvalMode)}
                      </span>
                      <span className="provider-badge" style={{ marginLeft: 6 }}>
                        模型：{agent.model || '跟随 OMP 默认'}
                      </span>
                    </div>
                    <div className="settings-hint" style={{ marginTop: 4 }}>
                      默认目录：{agent.defaultCwd || '跟随首个已注册工作空间'}
                      {' · '}
                      最近活跃：{new Date(agent.lastSeenAt).toLocaleString()}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => (isEditing ? setEditingAgentId(null) : beginEditAgent(agent))}
                    >
                      {isEditing ? '收起' : '配置'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={busy}
                      onClick={() => void handleRevokeAgent(agent.id)}
                    >
                      吊销
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <div className="local-bridge-agent-editor">
                    <div className="remote-form">
                      <div className="remote-field">
                        <label className="remote-field-label">Agent 名称</label>
                        <div className="remote-field-control">
                          <input
                            className="form-input"
                            style={{ width: '100%', maxWidth: 360 }}
                            value={editDraft.name}
                            onChange={(e) => setEditDraft((d) => ({ ...d, name: e.target.value }))}
                          />
                        </div>
                      </div>
                      <div className="remote-field">
                        <label className="remote-field-label">默认权限模式</label>
                        <div className="remote-field-control">
                          <select
                            className="settings-select"
                            value={editDraft.approvalMode}
                            onChange={(e) =>
                              setEditDraft((d) => ({ ...d, approvalMode: e.target.value as ApprovalMode }))
                            }
                          >
                            {APPROVAL_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="remote-field">
                        <label className="remote-field-label">默认模型</label>
                        <div className="remote-field-control">
                          {renderModelSelect(editDraft.model, (v) => setEditDraft((d) => ({ ...d, model: v })))}
                        </div>
                      </div>
                      <div className="remote-field">
                        <label className="remote-field-label">默认工作目录</label>
                        <div className="remote-field-control">
                          {renderCwdSelect(editDraft.defaultCwd, (v) => setEditDraft((d) => ({ ...d, defaultCwd: v })))}
                        </div>
                      </div>
                      <div className="remote-field-row" style={{ marginTop: 4 }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void handleSaveEditAgent()}
                        >
                          保存配置
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => setEditingAgentId(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {confirmKill && (
        <div className="modal-overlay" onMouseDown={() => setConfirmKill(false)}>
          <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-title">确认执行本地控制桥 Kill Switch？</div>
            <div className="modal-message">
              此操作将立即停止本机 HTTP MCP 服务并吊销所有已配对 Agent 令牌。远程访问服务、已配对手机设备以及本机已运行的 OMP 会话不受影响。
            </div>
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setConfirmKill(false)}>取消</button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  setConfirmKill(false);
                  void window.omp.revokeAllLocalBridgeAgents?.().then(applySnap);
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
