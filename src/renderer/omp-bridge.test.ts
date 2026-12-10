import { describe, it, expect } from 'vitest';
import {
  OrderedEventSync,
  createOmpNativeClient,
  detectAndroidNativeBridge,
  type OmpNativePortLike,
} from './omp-bridge';
import type { RemoteEventEnvelope, RemoteStateSnapshot } from '../shared/remote-types';

describe('OrderedEventSync', () => {
  it('buffers WS events during snapshot fetch, drops <= snapshotSeq, and replays > snapshotSeq in order', () => {
    const appliedSnapshots: RemoteStateSnapshot[] = [];
    const dispatched: RemoteEventEnvelope[] = [];
    let rebootCount = 0;

    const sync = new OrderedEventSync({
      onApplySnapshot: (s) => appliedSnapshots.push(s),
      onDispatchEvent: (e) => dispatched.push(e),
      onServerReboot: () => {
        rebootCount += 1;
      },
    });

    sync.beginSync();
    expect(sync.isBuffering()).toBe(true);

    // 拉取快照期间交错到达：旧事件 seq=4、新事件 seq=7 与 seq=6（乱序）、以及旧 bootId 事件
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-1', seq: 4, channel: 'rpc:event', payload: { seq: 4 } });
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-1', seq: 7, channel: 'rpc:event', payload: { seq: 7 } });
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-1', seq: 6, channel: 'rpc:event', payload: { seq: 6 } });
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-0', seq: 99, channel: 'rpc:event', payload: { stale: true } });

    expect(dispatched).toHaveLength(0);

    sync.applySnapshot({
      serverBootId: 'boot-1',
      snapshotSeq: 5,
      onlinePaths: ['/a'],
      pendingUiRequests: [],
      workspacesVersion: 3,
    });

    expect(sync.isBuffering()).toBe(false);
    expect(appliedSnapshots).toHaveLength(1);
    // seq=4 被丢弃，boot-0 被丢弃，seq=6,7 严格升序回放
    expect(dispatched.map((e) => e.seq)).toEqual([6, 7]);
    expect(sync.getLastAppliedSeq()).toBe(7);

    // 实时模式继续去重旧 seq 并接受新 seq
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-1', seq: 7, channel: 'rpc:event', payload: {} });
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-1', seq: 8, channel: 'rpc:event', payload: {} });
    expect(dispatched.map((e) => e.seq)).toEqual([6, 7, 8]);
    expect(rebootCount).toBe(0);

    // 检测到 serverBootId 变更触发 reboot 回调并重置序号基线
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-2', seq: 1, channel: 'rpc:event', payload: {} });
    expect(rebootCount).toBe(1);
    expect(dispatched.map((e) => e.seq)).toEqual([6, 7, 8, 1]);
  });

  it('abortSync exits buffering and flushes queued events without calling onApplySnapshot', () => {
    let applyCount = 0;
    const dispatched: RemoteEventEnvelope[] = [];
    const sync = new OrderedEventSync({
      onApplySnapshot: () => {
        applyCount += 1;
      },
      onDispatchEvent: (e) => dispatched.push(e),
    });

    sync.beginSync();
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-1', seq: 1, channel: 'rpc:ready', payload: '/a' });
    sync.onEnvelope({ type: 'event', serverBootId: 'boot-1', seq: 2, channel: 'rpc:event', payload: { ok: true } });
    expect(dispatched).toHaveLength(0);

    sync.abortSync();

    expect(sync.isBuffering()).toBe(false);
    expect(applyCount).toBe(0);
    expect(dispatched.map((e) => e.seq)).toEqual([1, 2]);
  });
});

describe('createOmpNativeClient (WebMessageListener)', () => {
  it('handles async request/response, ws_event push, and back_pressed single source of truth', async () => {
    const sentToNative: string[] = [];
    let listener: ((ev: { data: string }) => void) | null = null;

    const port: OmpNativePortLike = {
      postMessage: (msg) => sentToNative.push(msg),
      addEventListener: (_t, cb) => {
        listener = cb;
      },
      removeEventListener: () => {
        listener = null;
      },
    };

    const events: RemoteEventEnvelope[] = [];
    const client = createOmpNativeClient(port, () => true);
    client.onEvent((e) => events.push(e));

    // 1) 异步 invoke 请求/响应
    const p = client.request<{ hello: string }>('invoke', { channel: 'omp:info', args: [] }, 5000);
    const reqObj = JSON.parse(sentToNative[0]!) as { reqId: string; type: string };
    expect(reqObj.type).toBe('invoke');

    listener!({
      data: JSON.stringify({ reqId: reqObj.reqId, ok: true, data: { hello: 'world' } }),
    });
    expect(await p).toEqual({ hello: 'world' });

    // 2) 原生推送 ws_event
    listener!({
      data: JSON.stringify({
        type: 'ws_event',
        payload: { type: 'event', serverBootId: 'b1', seq: 1, channel: 'rpc:ready', payload: '/p' },
      }),
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.channel).toBe('rpc:ready');

    // 3) 原生下推 back_pressed，网页消费后回复 back_result
    listener!({ data: JSON.stringify({ type: 'back_pressed', reqId: 'bk-1' }) });
    const backReply = JSON.parse(sentToNative[1]!) as { reqId: string; type: string; consumed: boolean };
    expect(backReply).toEqual({ reqId: 'bk-1', type: 'back_result', consumed: true });

    client.dispose();
  });

  it('detectAndroidNativeBridge detects ompNative port even without __OMP_ANDROID_SHELL__', () => {
    expect(detectAndroidNativeBridge({})).toBe(false);
    expect(detectAndroidNativeBridge({ __OMP_ANDROID_SHELL__: true })).toBe(false);
    expect(
      detectAndroidNativeBridge({
        ompNative: { postMessage: () => undefined },
      }),
    ).toBe(true);
    expect(
      detectAndroidNativeBridge({
        __OMP_ANDROID_SHELL__: false,
        ompNative: { postMessage: () => undefined },
      }),
    ).toBe(true);
  });
});
