/**
 * remote-types.ts — OMP-UI 远程服务与 OMP-Android 共享协议类型。
 *
 * 与 docs/solution-omp-ui-remote.md、docs/solution-omp-android.md 保持 100% 契约对齐。
 */

import type { FileEntry, WorkspacesFile } from './ipc-channels';

export type EndpointKind = 'lan' | 'tailscale';
export type EndpointTlsMode = 'pinned' | 'system_ca';
export type RemoteBindMode = 'tailscale-only' | 'lan-and-tailscale';

export interface EndpointSpec {
  origin: string;
  kind: EndpointKind;
  tlsMode: EndpointTlsMode;
  /** 叶证书 SPKI SHA-256 指纹，格式：sha256/<base64> */
  certPin?: string;
}

export interface PairingPayload {
  v: 1;
  serverId: string;
  name: string;
  endpoints: EndpointSpec[];
  pairToken: string;
  /** 客户端倒计时展示用；60 秒有效期单一真值源为服务端时钟 */
  expiresAt: number;
}

export interface RemoteCustomCertConfig {
  certPath: string;
  keyPath: string;
  /** 可选，如 my-pc.tailnet-abc.ts.net */
  domain?: string;
}

export interface RemoteConfig {
  enabled: boolean;
  port: number;
  bindMode: RemoteBindMode;
  selectedLanIp?: string;
  selectedTailscaleIp?: string;
  customCert?: RemoteCustomCertConfig;
  preventSleep: boolean;
  minimizeToTray: boolean;
  serverId: string;
}

export interface RemoteDeviceInfo {
  id: string;
  name: string;
  platform: 'android' | 'web';
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  lastIp: string;
  online: boolean;
}

export interface RemoteInterfaceCandidate {
  name: string;
  ip: string;
  kind: EndpointKind;
  /** Tailscale 接口是否经 tailscale ip -4 或明确接口身份核实 */
  verified?: boolean;
}

export interface RemotePairingInfo {
  payload: PairingPayload;
  qrDataUrl: string;
  pairCode: string;
  expiresAt: number;
}

export interface RemoteStatusSnapshot {
  enabled: boolean;
  running: boolean;
  port: number;
  bindMode: RemoteBindMode;
  listeningAddresses: string[];
  endpoints: EndpointSpec[];
  certPin: string;
  certMode: 'self-signed' | 'custom';
  onlineCount: number;
  devices: RemoteDeviceInfo[];
  candidates: RemoteInterfaceCandidate[];
  lastError?: string;
  config: RemoteConfig;
}

export interface PendingUiItem {
  id: string;
  sessionPath: string;
  frame: unknown;
  createdAt: number;
}

export interface RemoteStateSnapshot {
  serverBootId: string;
  snapshotSeq: number;
  onlinePaths: string[];
  pendingUiRequests: PendingUiItem[];
  workspacesVersion: number;
}

export interface RemoteBrowseFsOptions {
  mode: 'dir' | 'file';
  extensions?: string[];
}

export interface RemoteBrowseFsResult {
  dirPath: string;
  parentPath: string | null;
  roots: string[];
  entries: FileEntry[];
}

export interface WorkspacesConflictPayload {
  code: 'WORKSPACES_CONFLICT';
  message: string;
  latestFile: WorkspacesFile;
  workspacesVersion: number;
}

export interface RemoteEventEnvelope {
  type: 'event';
  serverBootId: string;
  seq: number;
  channel: string;
  payload: unknown;
}

export type RemoteAuthErrorCode = 'SESSION_EXPIRED' | 'DEVICE_REVOKED';

export interface OmpNativeRequest {
  reqId: string;
  type:
    | 'invoke'
    | 'snapshot'
    | 'pickAndUpload'
    | 'savePastedImage'
    | 'readImage'
    | 'copyText'
    | 'openExternal'
    | 'haptic'
    | 'disconnectAndSwitchHost';
  payload: Record<string, unknown>;
}

export interface OmpNativeResponse {
  reqId: string;
  ok: boolean;
  data?: unknown;
  code?: string;
  error?: string;
  latestFile?: WorkspacesFile;
  workspacesVersion?: number;
}

export type OmpNativeWsState =
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'RETRYABLE_FAILURE'
  | 'DEVICE_REVOKED';

export interface OmpNativePush {
  type: 'ws_event' | 'ws_state' | 'back_pressed';
  reqId?: string;
  payload?: unknown;
}
