/**
 * ModelLimitsModal — 单模型「上下文大小 / 最大输出」编辑。
 *
 * 与 AddModelModal（provider 级）分离：同一个 provider 下每个模型各自一份参数，
 * 写入目标：models.yml → providers[pid].models[id].contextWindow / maxTokens。
 * 保存后重载当前会话进程，让 omp 重新加载模型定义。
 */
import React, { useEffect, useState } from 'react';
import { useApp } from '../store';
import { reloadCurrentSession } from '../utils/reload-session';
import type { ModelInfo } from '../../shared/rpc-types';

interface Props {
  providerId: string;
  model: ModelInfo;
  onClose: () => void;
  onSaved: () => void;
}

/** 严格解析正整数：留空 → undefined；非法（含小数、科学计数法、0/负数） → NaN */
export function parsePositiveIntInput(raw: string): number | undefined {
  const t = raw.trim().replace(/[_,\s]/g, '');
  if (!t) return undefined;
  if (!/^\d+$/.test(t)) return Number.NaN;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : Number.NaN;
}

export const ModelLimitsModal: React.FC<Props> = ({ providerId, model, onClose, onSaved }) => {
  const [ctx, setCtx] = useState('');
  const [maxTok, setMaxTok] = useState('');
  const [missingProvider, setMissingProvider] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 初值优先取 models.yml 中的显式值，其次是运行时/发现的模型信息
  useEffect(() => {
    let cancelled = false;
    void window.omp
      .readModelsConfig()
      .then((cfg) => {
        if (cancelled) return;
        const prov = cfg.providers?.[providerId];
        setMissingProvider(!prov);
        const m = prov?.models?.find((x) => x.id === model.id);
        const c = m?.contextWindow ?? model.contextWindow;
        const t = m?.maxTokens ?? model.maxTokens;
        setCtx(c != null ? String(c) : '');
        setMaxTok(t != null ? String(t) : '');
      })
      .catch(() => {
        if (cancelled) return;
        setCtx(model.contextWindow != null ? String(model.contextWindow) : '');
        setMaxTok(model.maxTokens != null ? String(model.maxTokens) : '');
      });
    return () => {
      cancelled = true;
    };
  }, [providerId, model]);

  const save = async () => {
    setError('');
    const c = parsePositiveIntInput(ctx);
    const mt = parsePositiveIntInput(maxTok);
    if (Number.isNaN(c)) {
      setError('上下文大小需为正整数（留空表示不设置）');
      return;
    }
    if (Number.isNaN(mt)) {
      setError('最大输出需为正整数（留空表示不设置）');
      return;
    }
    if (c !== undefined && mt !== undefined && mt > c) {
      setError('最大输出不能大于上下文大小');
      return;
    }
    setBusy(true);
    try {
      const cfg = await window.omp.readModelsConfig();
      const prov = cfg.providers?.[providerId];
      if (!prov) {
        setMissingProvider(true);
        throw new Error(
          `「${providerId}」尚未写入 models.yml（omp 内置提供商）。请先点该提供商的「编辑」将其写入配置，再单独设置模型参数。`,
        );
      }
      const models = Array.isArray(prov.models) ? [...prov.models] : [];
      const idx = models.findIndex((x) => x.id === model.id);
      const base: Record<string, unknown> =
        idx >= 0
          ? { ...models[idx] }
          : { id: model.id, name: model.name ?? model.id, ...(model.reasoning ? { reasoning: true } : {}) };
      if (c !== undefined) base.contextWindow = c;
      else delete base.contextWindow;
      if (mt !== undefined) base.maxTokens = mt;
      else delete base.maxTokens;
      if (idx >= 0) models[idx] = base as never;
      else models.push(base as never);

      await window.omp.writeOmpProvider(providerId, { ...prov, models });

      let reloaded = false;
      try {
        reloaded = await reloadCurrentSession();
      } catch {
        reloaded = false;
      }
      useApp.getState().pushToast(
        reloaded
          ? `已更新 ${model.id} 的参数，omp 已重载`
          : `已更新 ${model.id} 的参数；当前会话未自动重载（空闲/已落盘会话可切换或重启应用生效）`,
        reloaded ? 'success' : 'warn',
      );
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay inner" onClick={busy ? undefined : onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">模型参数 · {model.name ?? model.id}</div>
        <div className="model-limits-sub">{providerId} / {model.id}</div>

        {missingProvider && (
          <div className="model-config-error" style={{ marginBottom: 10 }}>
            「{providerId}」尚未写入 models.yml（内置提供商）。请先点击该提供商卡片上的「编辑」保存一次配置，再单独调整模型参数。
          </div>
        )}

        <label className="form-field">
          <span>上下文大小（tokens）</span>
          <input
            className="form-input"
            value={ctx}
            onChange={(e) => setCtx(e.target.value)}
            placeholder="如 200000"
            inputMode="numeric"
            autoFocus
            disabled={busy || missingProvider}
          />
        </label>
        <label className="form-field">
          <span>最大输出（tokens）</span>
          <input
            className="form-input"
            value={maxTok}
            onChange={(e) => setMaxTok(e.target.value)}
            placeholder="如 64000"
            inputMode="numeric"
            disabled={busy || missingProvider}
          />
        </label>

        <div className="model-limits-hint">留空表示不设置（沿用 omp 默认/上游声明）。保存后写入 models.yml 并尝试重载当前会话进程。</div>
        {error && <div className="model-config-error">{error}</div>}

        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void save()}
            disabled={busy || missingProvider}
          >
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
};
