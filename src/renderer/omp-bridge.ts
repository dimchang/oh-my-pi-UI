/**
 * omp-bridge.ts — 非 Electron 环境下注入 window.omp (WebOmpApi) 的传输层垫片。
 *
 * 支持双环境：
 * 1) OMP-Android 壳（WebViewCompat.addWebMessageListener 注入 window.ompNative）：
 *    所有 HTTP / Upload / Image / WS 全部由原生 OkHttp 承载（Bearer Token 永不进网页）。
 * 2) 普通手机浏览器：直连同源 fetch + WSS /api/ws（Cookie + Origin 校验），鉴权失效跳转 /pair。
 *
 * 同时导出可独立单测的 OrderedEventSync（WS buffering -> snapshot -> seq 增量回放）
 * 与 createOmpNativeClient（WebMessageListener 异步 reqId 协议）。
 */

import { IPC, type OmpApi, type PickedFile, type PastedImageResult, type WorkspacesFile, type CustomCssConfig, type SessionForkedPayload } from '../shared/ipc-channels';
import type {
  OmpNativePush,
  OmpNativeRequest,
  OmpNativeResponse,
  OmpNativeWsState,
  RemoteBrowseFsOptions,
  RemoteEventEnvelope,
  RemoteStateSnapshot,
} from '../shared/remote-types';
import type { OmpFrame } from '../shared/rpc-types';

export interface OrderedEventSyncHandlers {
  onApplySnapshot: (snap: RemoteStateSnapshot) => void;
  onDispatchEvent: (envelope: RemoteEventEnvelope) => void;
  onServerReboot?: (newBootId: string) => void;
}

/**
 * 有序快照与 WS 事件对账器（solution-omp-ui-remote.md §6.1(2)）：
 * 1. 先 beginSync() 进入 buffering；
 * 2. 拉取快照后调 applySnapshot(snap)：若 serverBootId 变更先通知重置，应用快照；
 * 3. 丢弃 buffer 中 seq <= snapshotSeq 的事件，按 seq 升序回放 seq > snapshotSeq；
 * 4. 切换回实时模式。
 */
export class OrderedEventSync {
  private buffering = false;
  private buffer: RemoteEventEnvelope[] = [];
  private serverBootId: string | null = null;
  private lastAppliedSeq = 0;

  constructor(private readonly handlers: OrderedEventSyncHandlers) {}

  isBuffering(): boolean {
    return this.buffering;
  }

  getLastAppliedSeq(): number {
    return this.lastAppliedSeq;
  }

  getServerBootId(): string | null {
    return this.serverBootId;
  }

  beginSync(): void {
    this.buffering = true;
    this.buffer = [];
  }

  onEnvelope(env: RemoteEventEnvelope): void {
    if (this.buffering) {
      this.buffer.push(env);
      return;
    }
    if (this.serverBootId !== null && env.serverBootId !== this.serverBootId) {
      this.serverBootId = env.serverBootId;
      this.lastAppliedSeq = 0;
      this.handlers.onServerReboot?.(env.serverBootId);
    }
    if (env.seq <= this.lastAppliedSeq) return;
    this.lastAppliedSeq = env.seq;
    this.handlers.onDispatchEvent(env);
  }

  applySnapshot(snap: RemoteStateSnapshot): void {
    if (this.serverBootId !== null && snap.serverBootId !== this.serverBootId) {
      this.handlers.onServerReboot?.(snap.serverBootId);
    }
    this.serverBootId = snap.serverBootId;
    this.lastAppliedSeq = snap.snapshotSeq;
    this.handlers.onApplySnapshot(snap);

    const pending = this.buffer
      .filter((e) => e.serverBootId === snap.serverBootId && e.seq > snap.snapshotSeq)
      .sort((a, b) => a.seq - b.seq);

    this.buffer = [];
    this.buffering = false;

    for (const env of pending) {
      if (env.seq > this.lastAppliedSeq) {
        this.lastAppliedSeq = env.seq;
        this.handlers.onDispatchEvent(env);
      }
    }
  }

  /** 快照拉取失败时退出缓冲模式并释放暂存事件，避免伪造空快照覆盖本地在线状态或永久阻塞帧流。 */
  abortSync(): void {
    if (!this.buffering) return;
    const pending = this.buffer;
    this.buffer = [];
    this.buffering = false;
    for (const env of pending) {
      this.onEnvelope(env);
    }
  }
}

export interface OmpNativePortLike {
  postMessage(message: string): void;
  addEventListener?(type: 'message', listener: (ev: { data: string }) => void): void;
  removeEventListener?(type: 'message', listener: (ev: { data: string }) => void): void;
  onmessage?: ((ev: { data: string }) => void) | null;
}

export class OmpNativeRpcError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly extra?: { latestFile?: WorkspacesFile; workspacesVersion?: number },
  ) {
    super(message);
    this.name = 'OmpNativeRpcError';
  }
}

export interface OmpNativeClient {
  request<T = unknown>(type: OmpNativeRequest['type'], payload?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  onEvent(cb: (env: RemoteEventEnvelope) => void): () => void;
  onWsState(cb: (payload: { state: OmpNativeWsState; endpointKind?: string; error?: string }) => void): () => void;
  dispose(): void;
}

/** 封装 WebViewCompat.addWebMessageListener ("ompNative") 异步双向通道。 */
export function createOmpNativeClient(
  port: OmpNativePortLike,
  onBackPressed?: () => boolean,
): OmpNativeClient {
  let seq = 0;
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const eventSubs = new Set<(env: RemoteEventEnvelope) => void>();
  const stateSubs = new Set<(payload: { state: OmpNativeWsState; endpointKind?: string; error?: string }) => void>();

  const handleMessage = (ev: { data: string }) => {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
    } catch {
      return;
    }

    // 1) 原生主动推送（ws_event / ws_state / back_pressed）
    if (typeof parsed.type === 'string' && !('ok' in parsed)) {
      const push = parsed as unknown as OmpNativePush;
      if (push.type === 'ws_event' && push.payload) {
        const env = push.payload as RemoteEventEnvelope;
        for (const cb of eventSubs) cb(env);
      } else if (push.type === 'ws_state' && push.payload) {
        const st = push.payload as { state: OmpNativeWsState; endpointKind?: string; error?: string };
        for (const cb of stateSubs) cb(st);
      } else if (push.type === 'back_pressed') {
        const consumed = Boolean(onBackPressed?.() ?? false);
        port.postMessage(
          JSON.stringify({
            reqId: push.reqId ?? '',
            type: 'back_result',
            consumed,
          }),
        );
      }
      return;
    }

    // 2) 请求响应（带 reqId）
    const resp = parsed as unknown as OmpNativeResponse;
    if (typeof resp.reqId !== 'string') return;
    const item = pending.get(resp.reqId);
    if (!item) return;
    pending.delete(resp.reqId);
    clearTimeout(item.timer);
    if (resp.ok) {
      item.resolve(resp.data);
    } else {
      item.reject(
        new OmpNativeRpcError(resp.error || '原生调用失败', resp.code, {
          latestFile: resp.latestFile,
          workspacesVersion: resp.workspacesVersion,
        }),
      );
    }
  };

  if (typeof port.addEventListener === 'function') {
    port.addEventListener('message', handleMessage);
  } else {
    port.onmessage = handleMessage;
  }

  return {
    request<T = unknown>(
      type: OmpNativeRequest['type'],
      payload: Record<string, unknown> = {},
      timeoutMs = 310_000,
    ): Promise<T> {
      const reqId = `nr-${Date.now().toString(36)}-${++seq}`;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(reqId);
          reject(new Error(`原生桥接请求超时 (${type})`));
        }, timeoutMs);
        pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer });
        const req: OmpNativeRequest = { reqId, type, payload };
        port.postMessage(JSON.stringify(req));
      });
    },
    onEvent(cb) {
      eventSubs.add(cb);
      return () => eventSubs.delete(cb);
    },
    onWsState(cb) {
      stateSubs.add(cb);
      return () => stateSubs.delete(cb);
    },
    dispose() {
      if (typeof port.removeEventListener === 'function') {
        port.removeEventListener('message', handleMessage);
      } else if (port.onmessage === handleMessage) {
        port.onmessage = null;
      }
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error('bridge disposed'));
      }
      pending.clear();
    },
  };
}

// ---- RemoteFsModal 桥接控制器 ----

export interface RemoteFsRequest {
  id: string;
  title: string;
  mode: 'dir' | 'file';
  extensions?: string[];
  multiSelect?: boolean;
  initialPath?: string;
  resolve: (result: string | string[] | null) => void;
}

type FsListener = (req: RemoteFsRequest | null) => void;
let currentFsReq: RemoteFsRequest | null = null;
const fsListeners = new Set<FsListener>();

export function subscribeRemoteFsRequest(cb: FsListener): () => void {
  fsListeners.add(cb);
  cb(currentFsReq);
  return () => fsListeners.delete(cb);
}

function openRemoteFsPrompt(opts: Omit<RemoteFsRequest, 'id' | 'resolve'>): Promise<string | string[] | null> {
  return new Promise((resolve) => {
    if (currentFsReq) {
      currentFsReq.resolve(null);
    }
    currentFsReq = {
      ...opts,
      id: `rfs-${Date.now()}`,
      resolve: (val) => {
        currentFsReq = null;
        for (const l of fsListeners) l(null);
        resolve(val);
      },
    };
    for (const l of fsListeners) l(currentFsReq);
  });
}

// ---- 浏览器文件选择兜底 ----

function pickBrowserFiles(accept?: string, multiple = true): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    if (accept) input.accept = accept;
    input.style.display = 'none';
    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result ?? ''));
    fr.onerror = () => reject(new Error('读取图片失败'));
    fr.readAsDataURL(blob);
  });
}

/** 同步自定义 CSS 到 Web 页面 <style id="omp-custom-css"> */
async function applyWebCustomCss(list: CustomCssConfig[]): Promise<void> {
  const styleId = 'omp-custom-css';
  let el = document.getElementById(styleId) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = styleId;
    document.head.appendChild(el);
  }
  const chunks: string[] = [];
  for (const item of list ?? []) {
    if (!item?.enabled) continue;
    if (item.content) {
      chunks.push(item.content);
    } else if (item.path) {
      try {
        const res = await window.omp.readCssFile(item.path);
        if (res?.content) chunks.push(res.content);
      } catch {
        /* ignore */
      }
    }
  }
  el.textContent = chunks.join('\n\n');
}

export interface SnapshotSyncBridgeHook {
  onApplySnapshot?: (snap: RemoteStateSnapshot) => void;
  onServerReboot?: () => void;
}

let bridgeInstalled = false;
let snapshotHook: SnapshotSyncBridgeHook | null = null;
let lastAppliedSnapshot: RemoteStateSnapshot | null = null;
let triggerSyncNow: (() => Promise<void>) | null = null;

export function registerBridgeSnapshotHook(hook: SnapshotSyncBridgeHook): () => void {
  snapshotHook = hook;
  if (lastAppliedSnapshot) {
    hook.onApplySnapshot?.(lastAppliedSnapshot);
  }
  return () => {
    if (snapshotHook === hook) snapshotHook = null;
  };
}

export function requestBridgeResync(): Promise<void> {
  return triggerSyncNow ? triggerSyncNow() : Promise.resolve();
}

/** 判断当前网页是否运行在 OMP-Android 原生壳 WebView 中（只要注入了 window.ompNative.postMessage 即成立）。 */
export function detectAndroidNativeBridge(win: {
  ompNative?: Partial<OmpNativePortLike>;
  __OMP_ANDROID_SHELL__?: boolean;
}): boolean {
  const hasNativePort = Boolean(win.ompNative && typeof win.ompNative.postMessage === 'function');
  return Boolean(hasNativePort || (win.__OMP_ANDROID_SHELL__ && win.ompNative));
}

/** 在渲染层启动前调用；Electron 环境下因 window.omp 已存在而直接跳过。 */
export function ensureOmpBridge(): void {
  if (typeof window === 'undefined') return;
  if (window.omp) return;
  if (bridgeInstalled) return;
  bridgeInstalled = true;

  document.documentElement.dataset.mobile = 'true';

  const isAndroid = detectAndroidNativeBridge(window);
  const nativeClient = isAndroid && window.ompNative
    ? createOmpNativeClient(window.ompNative, () => window.__ompOnBackPressed?.() ?? false)
    : null;

  // 订阅映射表（channel -> listeners）
  const channelSubs = new Map<string, Set<(payload: unknown) => void>>();
  const subscribeChannel = <T>(channel: string, cb: (payload: T) => void): (() => void) => {
    let set = channelSubs.get(channel);
    if (!set) {
      set = new Set();
      channelSubs.set(channel, set);
    }
    const fn = cb as (p: unknown) => void;
    set.add(fn);
    return () => set!.delete(fn);
  };
  const emitChannel = (channel: string, payload: unknown) => {
    const set = channelSubs.get(channel);
    if (!set) return;
    for (const cb of set) cb(payload);
  };

  // 有序事件同步器
  const eventSync = new OrderedEventSync({
    onApplySnapshot: (snap) => {
      lastAppliedSnapshot = snap;
      snapshotHook?.onApplySnapshot?.(snap);
    },
    onDispatchEvent: (env) => {
      emitChannel(env.channel, env.payload);
    },
    onServerReboot: () => {
      lastAppliedSnapshot = null;
      snapshotHook?.onServerReboot?.();
    },
  });

  // ---- HTTP / Native 调用实现 ----

  const fetchSnapshot = async (): Promise<RemoteStateSnapshot> => {
    if (nativeClient) {
      return nativeClient.request<RemoteStateSnapshot>('snapshot', {});
    }
    const res = await fetch('/api/state/snapshot', { credentials: 'same-origin' });
    if (res.status === 401) {
      window.location.replace('/pair');
      throw new Error('会话已失效');
    }
    if (!res.ok) throw new Error(`快照获取失败 (${res.status})`);
    return (await res.json()) as RemoteStateSnapshot;
  };

  const syncWithSnapshot = async (): Promise<void> => {
    eventSync.beginSync();
    try {
      const snap = await fetchSnapshot();
      eventSync.applySnapshot(snap);
    } catch (e) {
      // 拉取失败时只退出 buffering 释放积压事件，不伪造空快照覆盖已在线会话状态
      eventSync.abortSync();
      throw e;
    }
  };
  triggerSyncNow = syncWithSnapshot;

  const invokeChannel = async <T = unknown>(
    channel: string,
    args: unknown[],
    baseVersion?: number,
  ): Promise<T> => {
    if (nativeClient) {
      try {
        return await nativeClient.request<T>('invoke', {
          channel,
          args,
          ...(baseVersion !== undefined ? { baseVersion } : {}),
        });
      } catch (e) {
        if (e instanceof OmpNativeRpcError && e.code === 'WORKSPACES_CONFLICT' && e.extra) {
          const err = new Error(e.message) as Error & {
            code?: string;
            latestFile?: WorkspacesFile;
            workspacesVersion?: number;
          };
          err.code = e.code;
          err.latestFile = e.extra.latestFile;
          err.workspacesVersion = e.extra.workspacesVersion;
          throw err;
        }
        throw e;
      }
    }

    const res = await fetch(`/api/invoke/${encodeURIComponent(channel)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        args,
        ...(baseVersion !== undefined ? { baseVersion } : {}),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      data?: T;
      error?: string;
      code?: string;
      latestFile?: WorkspacesFile;
      workspacesVersion?: number;
    };
    if (res.status === 401) {
      window.location.replace('/pair');
      throw new Error('会话已过期，请重新配对');
    }
    if (res.status === 409 && json.code === 'WORKSPACES_CONFLICT') {
      const err = new Error(json.error || '工作空间冲突') as Error & {
        code?: string;
        latestFile?: WorkspacesFile;
        workspacesVersion?: number;
      };
      err.code = 'WORKSPACES_CONFLICT';
      err.latestFile = json.latestFile;
      err.workspacesVersion = json.workspacesVersion;
      throw err;
    }
    if (!res.ok || !json.ok) {
      throw new Error(json.error || `请求失败 (${res.status})`);
    }
    return json.data as T;
  };

  // ---- 事件连接（Android 走原生下推；手机浏览器自建 WSS /api/ws + 20s 应用层 ping/pong） ----

  if (nativeClient) {
    nativeClient.onEvent((env) => eventSync.onEnvelope(env));
    nativeClient.onWsState((st) => {
      if (st.state === 'CONNECTED') {
        void syncWithSnapshot().catch(() => undefined);
      }
    });
    void syncWithSnapshot().catch(() => undefined);
  } else {
    let ws: WebSocket | null = null;
    let backoffMs = 1000;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let pongTimeout: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    const clearTimers = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (pongTimeout) {
        clearTimeout(pongTimeout);
        pongTimeout = null;
      }
    };

    const connectWs = () => {
      if (stopped) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/api/ws`);
      eventSync.beginSync();

      ws.onopen = () => {
        backoffMs = 1000;
        clearTimers();
        pingTimer = setInterval(() => {
          if (!ws || ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({ type: 'ping' }));
          if (pongTimeout) clearTimeout(pongTimeout);
          pongTimeout = setTimeout(() => {
            ws?.close(4000, 'ping_timeout');
          }, 10_000);
        }, 20_000);
      };

      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'pong') {
          if (pongTimeout) {
            clearTimeout(pongTimeout);
            pongTimeout = null;
          }
          return;
        }
        if (msg.type === 'auth_ok') {
          void syncWithSnapshot().catch(() => undefined);
          return;
        }
        if (msg.type === 'event') {
          eventSync.onEnvelope(msg as unknown as RemoteEventEnvelope);
        }
      };

      ws.onclose = (ev) => {
        clearTimers();
        if (ev.code === 4401 || ev.code === 4403) {
          stopped = true;
          window.location.replace('/pair');
          return;
        }
        const delay = backoffMs;
        backoffMs = Math.min(backoffMs * 2, 15_000);
        setTimeout(connectWs, delay);
      };
    };

    connectWs();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (!ws || ws.readyState !== WebSocket.OPEN) connectWs();
        else void syncWithSnapshot().catch(() => undefined);
      }
    });
  }

  // ---- 注入 window.omp (OmpApi) ----

  const api: OmpApi = {
    platform: isAndroid ? 'android-web' : 'mobile-web',
    diagLog: (lines) => {
      void invokeChannel(IPC.DiagLog, [lines]).catch(() => undefined);
    },
    send: <T = unknown>(sessionPath: string, cmd: unknown, timeoutMs?: number) =>
      invokeChannel<T>(IPC.RpcSend, [sessionPath, cmd, timeoutMs]),
    acquire: (sessionPath, cwd, approvalMode, opts) =>
      invokeChannel(IPC.OmpAcquire, [sessionPath, cwd, approvalMode, opts]),
    newSessionForCwd: (tempKey, cwd, approvalMode) =>
      invokeChannel<{ sessionPath: string }>(IPC.OmpNewSession, [tempKey, cwd, approvalMode]),
    release: (sessionPath) => invokeChannel(IPC.OmpRelease, [sessionPath]),
    renameKey: (oldKey, newKey) => invokeChannel(IPC.OmpRenameKey, [oldKey, newKey]),
    listSessions: (cwd) => invokeChannel(IPC.SessionList, [cwd]),
    deleteSession: (p) => invokeChannel(IPC.SessionDelete, [p]),
    readSessionMessages: (p) => invokeChannel(IPC.SessionMessages, [p]),
    sessionTail: (p) => invokeChannel(IPC.SessionTail, [p]),
    getSessionUserEntries: (p) => invokeChannel(IPC.SessionUserEntries, [p]),
    getOmpInfo: () => invokeChannel(IPC.GetOmpInfo, []),

    openExternal: async (url) => {
      if (!/^https?:\/\//i.test(url)) return;
      if (nativeClient) {
        await nativeClient.request('openExternal', { url });
        return;
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    openPath: async (dirPath) => {
      await api.copyText(dirPath);
      const { useApp } = await import('./store');
      useApp.getState().pushToast(`该路径位于 PC 端，已复制：${dirPath}`, 'info');
    },
    openInBrowser: async (_browser, url) => {
      await api.openExternal(url);
    },
    copyText: async (text) => {
      if (nativeClient) {
        await nativeClient.request('copyText', { text });
        return;
      }
      await navigator.clipboard?.writeText(text);
    },
    showItemInFolder: async (fullPath) => {
      await api.openPath(fullPath);
    },
    showSaveDialog: async () => null,
    listFiles: (dirPath) => invokeChannel(IPC.ListFiles, [dirPath]),
    readFilePreview: async (filePath) => ({
      ok: false,
      kind: 'binary',
      name: filePath.split(/[\\/]/).pop() || filePath,
      path: filePath,
      error: '远程/移动端模式暂不支持本地文件预览，请在 PC 端打开',
    }),

    onEvent: (cb) => subscribeChannel<OmpFrame & { __sessionPath?: string }>(IPC.RpcEvent, cb),
    onReady: (cb) => subscribeChannel<string>(IPC.RpcReady, cb),
    onExit: (cb) => subscribeChannel<{ sessionPath: string; code: number | null }>(IPC.OmpExit, cb),
    onStderr: (cb) => subscribeChannel<{ sessionPath: string; line: string }>(IPC.OmpStderr, cb),
    onNotFound: (cb) => subscribeChannel<string>(IPC.OmpNotFound, cb),
    onSessionForked: (cb) => subscribeChannel<SessionForkedPayload>(IPC.OmpSessionForked, cb),
    notifyReady: () => invokeChannel<{ onlinePaths?: string[] }>(IPC.RendererReady, []),

    getWecomStatus: () => invokeChannel(IPC.WecomGet, []),
    saveWecomConfig: (cfg) => invokeChannel(IPC.WecomSave, [cfg]),
    testWecom: (botId, secret) => invokeChannel(IPC.WecomTest, [botId, secret]),
    onWecomChanged: (cb) => subscribeChannel(IPC.WecomChanged, cb),
    getFeishuStatus: () => invokeChannel(IPC.FeishuGet, []),
    saveFeishuConfig: (cfg) => invokeChannel(IPC.FeishuSave, [cfg]),
    testFeishu: (appId, appSecret) => invokeChannel(IPC.FeishuTest, [appId, appSecret]),
    onFeishuChanged: (cb) => subscribeChannel(IPC.FeishuChanged, cb),

    getWorkspaces: () => invokeChannel(IPC.WorkspacesGet, []),
    saveWorkspaces: (file, baseVersion) => invokeChannel(IPC.WorkspacesSave, [file], baseVersion),
    openDirDialog: async (defaultPath) => {
      const res = await openRemoteFsPrompt({
        title: '选择 PC 工作目录',
        mode: 'dir',
        initialPath: defaultPath,
      });
      return typeof res === 'string' ? res : null;
    },
    pickFiles: async () => {
      if (nativeClient) {
        const res = await nativeClient.request<PickedFile[]>('pickAndUpload', { multiple: true });
        return res.length > 0 ? res : null;
      }
      const files = await pickBrowserFiles(undefined, true);
      if (files.length === 0) return null;
      const uploaded: PickedFile[] = [];
      for (const f of files) {
        const fd = new FormData();
        fd.append('purpose', f.type.startsWith('image/') ? 'image' : 'file');
        fd.append('file', f);
        const r = await fetch('/api/upload', { method: 'POST', credentials: 'same-origin', body: fd });
        const j = (await r.json()) as { ok?: boolean; path?: string; name?: string; size?: number; error?: string };
        if (!r.ok || !j.ok || !j.path) throw new Error(j.error || '上传失败');
        uploaded.push({ path: j.path, name: j.name ?? f.name, size: j.size ?? f.size });
      }
      return uploaded;
    },

    readModelsConfig: () => invokeChannel(IPC.OmpModelsRead, []),
    writeOmpProvider: (id, cfg) => invokeChannel(IPC.OmpModelsWriteProvider, [id, cfg]),
    deleteOmpProvider: (id) => invokeChannel(IPC.OmpModelsDeleteProvider, [id]),
    loadModelsCache: () => invokeChannel(IPC.OmpModelsCacheGet, []),
    saveModelsCache: (models) => invokeChannel(IPC.OmpModelsCacheSet, [models]),
    fetchProviderModels: (providerId) => invokeChannel(IPC.OmpFetchProviderModels, [providerId]),

    skillsList: () => invokeChannel(IPC.SkillsList, []),
    skillsDetail: (name) => invokeChannel(IPC.SkillsDetail, [name]),
    skillsSetEnabled: (name, enabled) => invokeChannel(IPC.SkillsSetEnabled, [name, enabled]),
    skillsUninstall: (name) => invokeChannel(IPC.SkillsUninstall, [name]),

    getAutomations: () => invokeChannel(IPC.AutomationGet, []),
    saveAutomations: (file) => invokeChannel(IPC.AutomationSave, [file]),
    recordAutomationRun: (run) => invokeChannel(IPC.AutomationRecordRun, [run]),
    // 定时任务仅由桌面端执行，远程端仅接收执行结果更新
    onAutomationTrigger: () => () => undefined,
    onAutomationChanged: (cb) => subscribeChannel(IPC.AutomationChanged, cb),

    minimizeWindow: async () => undefined,
    maximizeWindow: async () => undefined,
    closeWindow: async () => undefined,
    isWindowMaximized: async () => false,
    onWindowMaximizedChange: () => () => undefined,
    flashWindow: async () => undefined,
    menuReload: async () => window.location.reload(),
    menuForceReload: async () => window.location.reload(),
    menuToggleDevTools: async () => undefined,
    menuResetZoom: async () => undefined,
    menuZoomIn: async () => undefined,
    menuZoomOut: async () => undefined,
    menuToggleFullscreen: async () => undefined,
    menuShowAbout: async () => undefined,
    menuStats: async () => undefined,
    onMenuStats: () => () => undefined,

    pickHookFiles: async () => {
      const res = await openRemoteFsPrompt({
        title: '选择 PC 钩子文件（.ts）',
        mode: 'file',
        extensions: ['.ts'],
        multiSelect: true,
      });
      return Array.isArray(res) ? res : res ? [res] : null;
    },
    parseHookFiles: (paths) => invokeChannel(IPC.OmpParseHookFiles, [paths]),

    pickCssFile: async () => {
      const res = await openRemoteFsPrompt({
        title: '选择 PC CSS 文件（.css）',
        mode: 'file',
        extensions: ['.css'],
        multiSelect: false,
      });
      return typeof res === 'string' ? res : null;
    },
    readCssFile: (p) => invokeChannel(IPC.OmpReadCssFile, [p]),
    syncCustomCss: async (list) => {
      const r = await invokeChannel<{ error?: string }>(IPC.OmpSyncCustomCss, [list]);
      await applyWebCustomCss(list);
      return r;
    },

    readContextFile: (p) => invokeChannel(IPC.ContextFileRead, [p]),
    writeContextFile: (p, c) => invokeChannel(IPC.ContextFileWrite, [p, c]),

    savePastedImage: async (data, ext) => {
      if (nativeClient) {
        return nativeClient.request<PastedImageResult>('savePastedImage', {
          base64: arrayBufferToBase64(data),
          ext,
        });
      }
      const fd = new FormData();
      fd.append('purpose', 'image');
      fd.append('file', new Blob([data], { type: `image/${ext || 'png'}` }), `paste.${ext || 'png'}`);
      const r = await fetch('/api/upload', { method: 'POST', credentials: 'same-origin', body: fd });
      const j = (await r.json()) as { ok?: boolean; path?: string; name?: string; size?: number; error?: string };
      if (!r.ok || !j.ok || !j.path) throw new Error(j.error || '图片上传失败');
      return { path: j.path, name: j.name ?? `paste.${ext}`, size: j.size ?? data.byteLength };
    },
    readImageAsDataUrl: async (filePath) => {
      if (nativeClient) {
        return nativeClient.request('readImage', { path: filePath });
      }
      const r = await fetch('/api/image', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      if (!r.ok) throw new Error('读取图片失败');
      const dataUrl = await blobToDataUrl(await r.blob());
      return { dataUrl };
    },

    browseRemoteFs: (dirPath?: string, opts?: RemoteBrowseFsOptions) =>
      invokeChannel(IPC.RemoteBrowseFs, [dirPath, opts]),
    onRemoteUiResolved: (cb) => subscribeChannel(IPC.RemoteUiResolved, cb),
    onRemoteWorkspacesChanged: (cb) => subscribeChannel(IPC.RemoteWorkspacesChanged, cb),
    onRemoteSessionsChanged: (cb) => subscribeChannel(IPC.RemoteSessionsChanged, cb),
    onRemotePromptSent: (cb) => subscribeChannel(IPC.RemotePromptSent, cb),
  };

  window.omp = api;
}
