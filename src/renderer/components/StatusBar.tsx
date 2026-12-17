import React from 'react';
import { useApp, connTone, connDetail, connStuckMinutes } from '../store';
import { rpc } from '../rpc-client';
import { Icon } from './Icon';

/** 暂时隐藏 Fast/Slow 状态栏按钮（部分场景下会错位，待后续定位布局后再恢复） */
const SHOW_FAST_SLOW_TOGGLES = false;

export const StatusBar: React.FC = () => {
  const usage = useApp((s) => s.contextUsage);
  const stats = useApp((s) => s.sessionStats);
  // omp 18.2.1+ get_state：生成吞吐（tok/s），refreshState 填充，这里仅展示
  const tps = useApp((s) => s.tokensPerSecond);
  // 当前会话的模型 / 思考档位（refreshState 已填充，这里仅展示）
  const model = useApp((s) => s.model);
  const thinking = useApp((s) => s.thinkingLevel);
  const sessionPath = useApp((s) => s.currentSessionPath);
  const fastModeEnabled = useApp((s) => s.fastModeEnabled);
  const fastModeActive = useApp((s) => s.fastModeActive);
  const slowModeSupported = useApp((s) => s.slowModeSupported);
  const slowModeEnabled = useApp((s) => s.slowModeEnabled);
  const usageLimit = useApp((s) => s.usageLimit);
  const remoteStatus = useApp((s) => s.remoteStatus);
  // 直接从 selector 参数 s 中 find，避免在 selector 内调用 get() 破坏响应式订阅
  const currentWorkspace = useApp((s) => s.workspaces.find((w) => w.id === s.currentWorkspaceId) ?? null);
  // 连接三色与文案统一由 store 派生（与输入框旁的 conn-pill 同源，避免判定漂移）
  const tone = useApp(connTone);
  const statusText = useApp(connDetail);
  const stuckMinutes = useApp(connStuckMinutes);

  // sessionStats 不再在这里一次性拉取：改由 App.refreshState 统一驱动
  // （onReady / agent_end / 切会话时都会刷新），本组件纯展示。

  const dot = tone === 'red' ? 'off' : tone === 'green' ? 'on' : 'busy';
  const thinkingLabel = thinking === 'auto' ? '自动' : thinking === 'persistent' ? '持久' : thinking;

  const toggleFast = () => {
    if (!sessionPath) return;
    const next = !(fastModeEnabled ?? fastModeActive);
    void rpc.setFastMode(sessionPath, next).then((r) => {
      if (r.success) {
        useApp.getState().setState({ fastModeEnabled: next, fastModeActive: next });
      }
    }).catch(() => undefined);
  };

  const toggleSlow = () => {
    if (!sessionPath) return;
    const next = !slowModeEnabled;
    void rpc.setSlowMode(sessionPath, next).then((r) => {
      if (r.success) {
        useApp.getState().setState({ slowModeEnabled: next });
      }
    }).catch(() => undefined);
  };

  return (
    <div className="statusbar">
      <span className="status-item" style={stuckMinutes > 0 ? { color: 'var(--yellow)' } : undefined}>
        <span className={`status-dot ${dot}`} />
        {statusText}
      </span>
      {currentWorkspace && (
        <span className="status-item status-workspace status-item--shrink" title={currentWorkspace.cwd}>
          <Icon name="folder" size={14} />
          <span className="status-item-text">{currentWorkspace.displayName}</span>
        </span>
      )}
      {model && (
        <span className="status-item status-item--shrink" title={model.id}>
          <span className="status-item-text">{model.name ?? model.id} · {model.provider}</span>
        </span>
      )}
      {thinkingLabel && <span className="status-item">思考: {thinkingLabel}</span>}
      {SHOW_FAST_SLOW_TOGGLES && (fastModeEnabled !== undefined || fastModeActive) && (
        <button
          type="button"
          className={`status-pill-btn${fastModeActive || fastModeEnabled ? ' active' : ''}`}
          onClick={toggleFast}
          title="切换 Fast 模式（点击开/关）"
        >
          ⚡ Fast
        </button>
      )}
      {SHOW_FAST_SLOW_TOGGLES && slowModeSupported && (
        <button
          type="button"
          className={`status-pill-btn${slowModeEnabled ? ' active' : ''}`}
          onClick={toggleSlow}
          title="切换 Slow 省额模式（点击开/关）"
        >
          🐢 Slow
        </button>
      )}
      {usageLimit?.stage && (
        <span
          className="status-item"
          style={{ color: 'var(--yellow)' }}
          title={usageLimit.resetAt ? `重置时间：${usageLimit.resetAt}` : '模型额度受限阶段'}
        >
          额度: {usageLimit.stage}
        </span>
      )}
      <span className="status-spacer" />
      {stats?.totalTokens !== undefined && Number.isFinite(stats.totalTokens) && (
        <span className="status-item" title={`${stats.messageCount ?? 0} 条消息`}>
          会话: {(stats.totalTokens / 1000).toFixed(1)}k tokens
          {stats.totalCost !== undefined && Number.isFinite(stats.totalCost) && ` · ¥${stats.totalCost.toFixed(4)}`}
        </span>
      )}
      {usage && (
        <span className="status-item" style={{ color: usage.percent > 80 ? 'var(--yellow)' : undefined }}>
          窗口: {usage.tokens.toLocaleString()} / {(usage.contextWindow / 1000).toFixed(0)}k ({usage.percent.toFixed(1)}%)
        </span>
      )}
      {tps !== undefined && Number.isFinite(tps) && tps > 0 && (
        <span className="status-item">{tps.toFixed(1)} tok/s</span>
      )}
      {remoteStatus && remoteStatus.onlineCount > 0 && (
        <button
          type="button"
          className="status-pill-btn active"
          onClick={() => useApp.getState().setState({ settingsOpen: true, settingsTab: 'remote' })}
          title="查看远程连接设备"
        >
          📱 远程已连接 ({remoteStatus.onlineCount})
        </button>
      )}
    </div>
  );
};
