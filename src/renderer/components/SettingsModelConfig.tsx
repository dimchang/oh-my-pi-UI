/**
 * SettingsModelConfig — 配置页「模型配置」内容区。
 * - 展示 omp 当前所有可用模型（get_available_models 按 provider 分组）
 * - 每个模型 checkbox：勾选 = 进入 ModelPicker 白名单（enabledModels，存 workspaces.json）
 * - 所有 provider（自定义 / omp 内置但未在 models.yml 里的）都支持编辑：修改 baseUrl / API Key 等 → 写到 models.yml
 * - [+ 添加模型] 弹出 AddModelModal（写 models.yml + 重启 omp + 二步勾选模型）
 *
 * 顶部搜索框：按 provider 名 / 模型名 / id 过滤（issue 156：模型多到难找）。
 *
 * 白名单语义：
 *   enabledModels === undefined → 未配置白名单 → 显示全部模型
 *   enabledModels 为数组（含空数组 []）→ 白名单已激活 → 只显示数组内的模型
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../store';
import { AddModelModal } from './AddModelModal';
import { ModelLimitsModal } from './ModelLimitsModal';
import { modelKey } from '../utils/path-key';
import { reloadCurrentSession } from '../utils/reload-session';
import { dropProviderFromCache, fetchAvailableModels } from '../utils/available-models';
import { syncProviderThinking } from '../utils/model-thinking';
import { hasRuntimeThinking } from '../../shared/model-thinking';
import { formatCredits, modelDisplayNames } from '../utils/model-display';
import type { ModelInfo } from '../../shared/rpc-types';
import type { OmpModelsConfig } from '../../shared/ipc-channels';

export const SettingsModelConfig: React.FC = () => {
  const ready = useApp((s) => s.ready);
  const enabledModels = useApp((s) => s.enabledModels);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [ymlConfig, setYmlConfig] = useState<OmpModelsConfig>({ providers: {} });
  const [loading, setLoading] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  /** 编辑模式：editingId 设置后 AddModelModal 进入编辑模式 */
  const [editingId, setEditingId] = useState<string | null>(null);
  /** 单模型参数编辑（上下文/最大输出）：与 provider 级编辑分离，每个模型一份 */
  const [limitsModel, setLimitsModel] = useState<{ pid: string; model: ModelInfo } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  /** get_available_models 因 omp 目录过大失败、已回退到本地缓存/配置时的提示 */
  const [fallback, setFallback] = useState<{ reason?: string } | null>(null);
  /** 模型列表搜索（issue 156）：按 provider 名 / 模型名 / id 过滤 */
  const [search, setSearch] = useState('');

  // 递增请求序号：并发 refresh 时，只有最新一次请求能落下 loading=false / 数据，
  // 避免旧请求晚到时把新数据覆盖掉（并发 loading 错乱）。
  const refreshSeq = React.useRef(0);

  const refresh = useCallback(() => {
    const mySeq = ++refreshSeq.current;
    setLoading(true);
    setError('');
    setFallback(null);
    const sp = useApp.getState().currentSessionPath ?? '';
    void Promise.allSettled([
      fetchAvailableModels(sp),
      window.omp.readModelsConfig(),
    ]).then(([modelsRes, ymlRes]) => {
      // 不是最新请求：丢弃结果，避免覆盖新数据
      if (mySeq !== refreshSeq.current) return;
      const res = modelsRes.status === 'fulfilled' ? (modelsRes.value as { models: ModelInfo[]; fallback: boolean; reason?: string } | null) : null;
      const modelsList = res?.models ?? [];
      const yml = ymlRes.status === 'fulfilled' ? (ymlRes.value as OmpModelsConfig) : { providers: {} };
      setModels(modelsList);
      setYmlConfig(yml);
      setFallback(res?.fallback ? { reason: res.reason } : null);
      setLoading(false);
    }).catch(() => {
      if (mySeq === refreshSeq.current) setLoading(false);
    });
  }, []);

  useEffect(() => {
    if (ready) refresh();
  }, [ready, refresh]);

  // provider 分组；models.yml 里定义了但（还）没有模型的 provider 也要显示出来
  const groups = useMemo(() => {
    const acc: Record<string, ModelInfo[]> = {};
    for (const m of models) (acc[m.provider] ??= []).push(m);
    for (const pid of Object.keys(ymlConfig.providers ?? {})) {
      acc[pid] ??= [];
    }
    return acc;
  }, [models, ymlConfig]);

  const customProviders = useMemo(
    () => new Set(Object.keys(ymlConfig.providers ?? {})),
    [ymlConfig],
  );

  // issue #4: 传入全部可用模型 key（而非 []），确保首次切换白名单时初始化为"全集-本项"，
  // 而不是空数组导致所有模型被禁用。
  const allModelKeys = useMemo(() => models.map(modelKey), [models]);

  // 同名消歧（真实上游：Hy3 有 4 个 id、Hy4 preview 有 3 个、Hy4 有 2 个，name 全相同）。
  // 按 provider 分组计算，只影响显示文本，白名单 key 仍是完整 provider\0id。
  const displayNames = useMemo(() => {
    const acc: Record<string, Map<string, string>> = {};
    for (const [pid, list] of Object.entries(groups)) acc[pid] = modelDisplayNames(list);
    return acc;
  }, [groups]);

  // 搜索过滤（issue 156）：provider 名 / 模型名 / 模型 id 任一匹配即可；空查询显示全部
  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return groups;
    const out: Record<string, ModelInfo[]> = {};
    for (const [pid, list] of Object.entries(groups)) {
      const providerName = ymlConfig.providers?.[pid]?.name ?? pid;
      const providerHit = `${pid} ${providerName}`.toLowerCase().includes(q);
      const matchedModels = list.filter((m) => {
        const modelText = `${m.id} ${m.name ?? ''}`.toLowerCase();
        return providerHit || modelText.includes(q);
      });
      // provider 名命中：整组保留（即便模型列表不全匹配，方便找同 provider 下其他模型）
      // 只模型命中：只显示命中的模型
      if (providerHit) {
        out[pid] = list;
      } else if (matchedModels.length > 0) {
        out[pid] = matchedModels;
      }
    }
    return out;
  }, [groups, ymlConfig, search]);

  // 新语义：undefined = 未配置白名单（显示全部）；任何数组（含空数组 []）= 白名单已激活
  const whitelistActive = enabledModels !== undefined;
  const isEnabled = useCallback(
    (key: string) => !whitelistActive || (enabledModels?.includes(key) ?? false),
    [whitelistActive, enabledModels],
  );

  /** provider 级全选/全不选 */
  const toggleProvider = useCallback((_pid: string, list: ModelInfo[]) => {
    const keys = list.map(modelKey);
    const cur = useApp.getState().enabledModels;

    // 判断该 provider 下是否全部已勾选（undefined = 全部视为已勾选）
    const allOn = cur === undefined || keys.every((k) => cur.includes(k));

    let next: string[] | undefined;
    if (allOn) {
      // 全部已勾选 → 全不选
      if (cur === undefined) {
        // 首次操作：用全部模型 key 初始化白名单再剔除本 provider（与 toggleEnabledModel 同理，issue #4）；
        // 初始化成 [] 会把其它 provider 的模型也一并取消勾选
        next = allModelKeys.filter((k) => !keys.includes(k));
      } else {
        next = cur.filter((k) => !keys.includes(k));
      }
    } else {
      // 未全选 → 全选：合并入白名单
      next = Array.from(new Set([...cur, ...keys]));
    }

    useApp.getState().setEnabledModels(next);
  }, [allModelKeys]);

  /** 一次补齐该 provider 下所有「上游声明支持思考、但 omp 不认」的模型（写 models.yml + 重启进程） */
  const doSyncThinking = useCallback(async (pid: string) => {
    setBusy(`正在补齐 ${pid} 的思考能力…`);
    setError('');
    try {
      const res = await syncProviderThinking(pid);
      const n = res.added + res.updated;
      if (n === 0) {
        useApp.getState().pushToast(`${pid}：没有需要补齐的模型（上游未声明支持思考，或已是最新）`, 'info');
      } else {
        const levels = Array.from(new Set(Object.values(res.changed).flat()));
        useApp.getState().pushToast(
          `已为 ${pid} 补齐 ${n} 个模型的思考能力（档位 ${levels.join(' / ')}）` +
            (res.reloaded ? '，进程已重载' : '；当前会话无法自动重载，切换会话或重启应用后生效'),
          res.reloaded ? 'success' : 'warn',
        );
      }
    } catch (e) {
      setError(`补齐思考能力失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy('');
      refresh();
    }
  }, [refresh]);

  /** 删除自定义 provider：删 models.yml 条目 → 重载会话进程 → 刷新；白名单里该 provider 的 key 一并清理 */
  const doDeleteProvider = useCallback(async (pid: string) => {
    setConfirmDelete(null);
    setBusy(`正在删除 ${pid} 并重启 omp…`);
    setError('');
    let reloadFailed = false;
    let reloadError = '';
    let deleted = false;
    try {
      await window.omp.deleteOmpProvider(pid);
      deleted = true;
      // 同步清掉模型缓存：RPC 失败是本机常态，旧缓存是唯一数据源，
      // 不清的话「已删除的 provider」会继续出现在列表里（本次改动新增的坑）。
      await dropProviderFromCache(pid);
      const st = useApp.getState();
      if (st.enabledModels?.some((k) => k.startsWith(`${pid}\u0000`))) {
        st.setEnabledModels(st.enabledModels.filter((k) => !k.startsWith(`${pid}\u0000`)));
      }
      // 已在线的进程不重读 models.yml（omp 启动时加载），需 reload 当前会话进程，
      // 让 getAvailableModels 反映删除后的 provider 列表（issue 110）。
      try {
        await reloadCurrentSession();
      } catch (re) {
        reloadFailed = true;
        reloadError = re instanceof Error ? re.message : String(re);
      }
    } catch (e) {
      setError(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy('');
    }
    if (!deleted) return; // 删除失败：错误已显示，不再 refresh（避免清掉错误信息）
    refresh(); // 放在 reload 之后，确保 getAvailableModels 命中新进程
    if (reloadFailed) {
      setError(`已删除 ${pid}，但重载会话进程失败：${reloadError}（可切换会话后重试）`);
    }
  }, [refresh]);

  return (
    <div className="model-config">
      <div className="model-config-head">
        <div>
          <div className="model-config-title">已配置的提供商与模型</div>
          <div className="model-config-hint">
            勾选的模型才会出现在工作窗口的模型切换列表中
            {!whitelistActive && '（当前未配置白名单，全部显示）'}
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => setAddOpen(true)}>+ 添加模型</button>
      </div>

      {/* 搜索框（issue 156）：provider 名 / 模型名 / id 任一匹配即可；空查询显示全部 */}
      <div className="model-config-search">
        <input
          className="form-input"
          placeholder="🔍 搜索提供商 / 模型名 / ID…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {search && (
          <button className="btn btn-sm model-config-search-clear" onClick={() => setSearch('')} title="清空">
            ✕
          </button>
        )}
      </div>

      {error && <div className="model-config-error">{error}</div>}
      {busy && <div className="model-config-busy">{busy}</div>}
      {fallback && (
        <div className="model-config-fallback" title={fallback.reason}>
          模型列表为本地缓存/配置回退（omp 的 get_available_models 因目录过大超出传输上限失败），部分模型可能缺失。
          建议在「添加模型」时用「手动模型 ID」而非自动发现，避免目录过大。
        </div>
      )}
      {loading && <div className="settings-placeholder">加载中…</div>}

      {!loading && Object.keys(filteredGroups).length === 0 && search && (
        <div className="settings-placeholder">没有匹配「{search}」的提供商或模型</div>
      )}

      {!loading && Object.keys(filteredGroups).length === 0 && !search && Object.keys(groups).length === 0 && (
        <div className="settings-placeholder">暂无可用模型（omp 未就绪或没有已配置的提供商）</div>
      )}

      <div className="provider-list">
        {Object.entries(filteredGroups).map(([pid, list]) => {
          const isCustom = customProviders.has(pid);
          const cfg = ymlConfig.providers?.[pid];
          const enabledCount = list.filter((m) => isEnabled(modelKey(m))).length;
          // 「上游说支持思考、但 omp 还不认」的模型数：>0 才显示批量补齐入口。
          // 判据必须落在 models.yml（我们写入的地方）——不能用 m.reasoning：
          // 直拉/缓存来的条目没有运行时字段，否则按钮永远消不掉。
          const ymlModels = cfg?.models ?? [];
          const thinkingGaps = list.filter((m) => {
            if (m.upstreamReasoning !== true || hasRuntimeThinking(m)) return false;
            const y = ymlModels.find((x) => x.id === m.id);
            return !(y?.reasoning === true && (y.thinking?.efforts?.length ?? 0) > 0);
          }).length;
          // 用 discovered models 里的第一个 sample 提供 baseUrl/api 兜底（issue 156：omp 内置但 yml 里没有的 provider 编辑时）
          const discoveredSample = list[0];
          return (
            <div key={pid} className="provider-card">
              <div className="provider-card-head">
                <div className="provider-card-info">
                  <span className="provider-card-name">{cfg?.name ?? pid}</span>
                  {isCustom && <span className="provider-badge custom">已配置</span>}
                  {!isCustom && <span className="provider-badge">omp 内置</span>}
                  <span className="provider-count">{enabledCount}/{list.length} 启用</span>
                </div>
                <div className="provider-card-actions">
                  {thinkingGaps > 0 && (
                    <button
                      className="btn btn-sm"
                      onClick={() => void doSyncThinking(pid)}
                      disabled={!!busy}
                      title="把上游声明的思考档位一次性写入 models.yml（该提供商下全部模型），并重启 omp 生效"
                    >
                      补齐思考（{thinkingGaps}）
                    </button>
                  )}
                  {list.length > 0 && (
                    <button className="btn btn-sm" onClick={() => toggleProvider(pid, list)}>
                      {list.every((m) => isEnabled(modelKey(m))) ? '全不选' : '全选'}
                    </button>
                  )}
                  {/* 编辑：所有 provider 都允许（issue 156：omp 内置也能编辑）→ 写到 models.yml 覆盖 */}
                  <button
                    className="btn btn-sm"
                    onClick={() => setEditingId(pid)}
                    title={isCustom ? '编辑该 provider（baseUrl / API Key / 模型）' : '把配置写入 models.yml 覆盖 omp 内置默认'}
                  >
                    编辑
                  </button>
                  {isCustom && (
                    <button className="btn btn-sm btn-danger" onClick={() => setConfirmDelete(pid)}>
                      删除
                    </button>
                  )}
                </div>
              </div>
              {cfg?.baseUrl && <div className="provider-card-url">{cfg.baseUrl}</div>}
              {list.length === 0 ? (
                <div className="provider-empty">
                  该提供商暂无已发现的模型（可能需要重启 omp 或检查 API Key / baseUrl）
                </div>
              ) : (
                <div className="provider-models">
                  {list.map((m) => {
                    const key = modelKey(m);
                    const credits = formatCredits(m.credits);
                    return (
                      <label key={key} className="provider-model-row" title={key}>
                        <input
                          type="checkbox"
                          checked={isEnabled(key)}
                          onChange={() => useApp.getState().toggleEnabledModel(key, allModelKeys)}
                        />
                        <span className="provider-model-name">
                          {displayNames[pid]?.get(m.id) ?? m.name ?? m.id}
                        </span>
                        {/* 倍率只在「免费」时强调：这是同族多通道里唯一能一眼定取舍的信息 */}
                        {credits && (
                          <span className={`provider-model-meta${credits === '免费' ? ' free' : ''}`}>
                            {credits}
                          </span>
                        )}
                        {m.contextWindow ? (
                          <span className="provider-model-meta">{formatCtx(m.contextWindow)}</span>
                        ) : null}
                        {/* 每个模型独立的参数入口：不能和 provider 级「编辑」混用（同 provider 多模型需分开设置） */}
                        <button
                          type="button"
                          className="model-edit-btn"
                          title="设置该模型的上下文大小 / 最大输出（写入 models.yml）"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setLimitsModel({ pid, model: m });
                          }}
                        >
                          参数
                        </button>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {confirmDelete && (
        <div className="modal-overlay inner">
          <div className="modal">
            <div className="modal-title">删除提供商「{confirmDelete}」？</div>
            <div className="modal-message">
              将从 ~/.omp/agent/models.yml 中移除该提供商（含其 API Key 配置），并重启 omp 生效。此操作不可恢复。
            </div>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmDelete(null)}>取消</button>
              <button className="btn btn-danger" onClick={() => void doDeleteProvider(confirmDelete)}>
                删除
              </button>
            </div>
          </div>
        </div>
      )}

      {addOpen && (
        <AddModelModal
          onClose={() => setAddOpen(false)}
          onSaved={() => {
            setAddOpen(false);
            refresh();
          }}
        />
      )}

      {limitsModel && (
        <ModelLimitsModal
          key={`limits-${limitsModel.pid}-${limitsModel.model.id}`}
          providerId={limitsModel.pid}
          model={limitsModel.model}
          onClose={() => setLimitsModel(null)}
          onSaved={() => {
            setLimitsModel(null);
            refresh();
          }}
        />
      )}

      {editingId && (
        <AddModelModal
          key={`edit-${editingId}`}
          editingProviderId={editingId}
          existingConfig={ymlConfig.providers?.[editingId] ?? null}
          discoveredSample={models.find((m) => m.provider === editingId)}
          onClose={() => setEditingId(null)}
          onSaved={() => {
            setEditingId(null);
            refresh();
          }}
        />
      )}
    </div>
  );
};

function formatCtx(n: number): string {
  if (n >= 1000000) return `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M ctx`;
  if (n >= 1000) return `${Math.round(n / 1000)}K ctx`;
  return `${n} ctx`;
}
