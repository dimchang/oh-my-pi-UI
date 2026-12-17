/**
 * frame-router.ts — 按 id 关联请求/响应，按 type 分发 omp 输出帧。
 */

import { randomUUID } from 'crypto';
import type { OmpFrame, RpcCommand, RpcResponse } from '../shared/rpc-types';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

interface Pending {
  resolve: (resp: RpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  command: string;
}

export interface FrameRouterDeps {
  write(cmd: RpcCommand): void;
  /** 非 response 帧推给渲染进程 */
  pushEvent(frame: OmpFrame): void;
  onLog(line: string): void;
}

export class FrameRouter {
  private pending = new Map<string, Pending>();

  constructor(private deps: FrameRouterDeps) {}

  /** 发送命令并等待响应。自动赋 id。timeoutMs 可覆盖默认 5 分钟超时（issue 19）。 */
  send<T = unknown>(cmd: RpcCommand, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<RpcResponse<T>> {
    // issue 38: 空字符串 id 会被 ?? 放行，导致空 key；改用 || 同时兜底 undefined 与 ''
    const id = cmd.id || randomUUID();
    const withId = { ...cmd, id } as RpcCommand;
    return new Promise<RpcResponse<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // omp 18.1.3+（§2.4）：/skill:* 等 prompt 先应答后派发，但 provider 压力大时
        // 仍可能超时。超时 ≠ 被拒绝——回合可能仍在运行，文案里点明，避免用户重发导致
        // 双回合。仅回合类命令适用（审查 P3-B）：get_state 等查询超时没有"仍在运行"语义。
        const turnCommand = withId.type === 'prompt' || withId.type === 'steer' || withId.type === 'follow_up';
        reject(new Error(`rpc timeout: ${withId.type}${turnCommand ? '（超时；回合可能仍在运行，请勿重复发送）' : ''}`));
      }, timeoutMs);
      // issue 4: 重复 id 静默覆盖 pending 会丢失旧 promise，先 reject 旧的
      const existing = this.pending.get(id);
      if (existing) {
        clearTimeout(existing.timer);
        existing.reject(new Error(`rpc id collision, superseded: ${id}`));
      }
      // issue 92: 用 as unknown as 透传泛型，而非 as never（更安全的断言）
      this.pending.set(id, {
        resolve: resolve as unknown as (resp: RpcResponse) => void,
        reject,
        timer,
        command: withId.type,
      });
      try {
        this.deps.write(withId);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 分发 omp 输出帧。response 解 pending，其余推事件。 */
  dispatch(frame: OmpFrame): void {
    const f = frame as { type?: string; id?: string; command?: string };
    if (f.type === 'response') {
      const resp = frame as RpcResponse;
      // 未知命令 / 解析异常的响应 id 可能为 undefined，无法关联则记日志
      if (resp.id && this.pending.has(resp.id)) {
        const p = this.pending.get(resp.id)!;
        clearTimeout(p.timer);
        this.pending.delete(resp.id);
        if (resp.success) {
          p.resolve(resp);
        } else {
          p.reject(new Error(`${resp.command ?? '(unknown)'}: ${resp.error ?? 'unknown error'}`));
        }
      } else {
        this.deps.onLog(`[unmatched-response] command=${resp.command} success=${resp.success} ${resp.error ?? ''}`);
        // R4/C1：omp 对 resume / prompt / abort_and_prompt 的异步失败会在原 success 后补发同 id 的迟到 error 帧，
        // 此时 id 已出 pending；透传给渲染层以便展示错误提示而非静默吞掉。
        if (!resp.success && resp.error) {
          this.deps.pushEvent(frame);
        }
      }
      return;
    }
    // 其余全部推给渲染层
    this.deps.pushEvent(frame);
  }

  /** 进程退出时拒绝所有 pending */
  rejectAll(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }
}
