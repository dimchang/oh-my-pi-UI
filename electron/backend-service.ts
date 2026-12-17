/**
 * backend-service.ts — 主进程与远程服务端共享的核心业务层。
 *
 * 设计要点（solution-omp-ui-remote.md §5.1–5.2）：
 * - 纯 Node 实现（不直接 import 'electron'），所有宿主能力通过 BackendServiceDeps 注入；
 * - 维护 serverBootId + 单调递增 eventSeq，使快照与 WS 事件共享同一时间切片；
 * - pendingUiRequests 三步 first-wins 状态机（pending -> writing -> 删除/回滚），跟随 renameKey 与 cancel.targetId；
 * - WorkspacesSave 乐观并发控制（baseVersion -> 409 Conflict）且写盘失败向外抛出；
 * - 显式 REMOTE_ALLOWED_CHANNELS 白名单 + 模型配置远程 apiKey 脱敏。
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { IPC } from '../src/shared/ipc-channels';
import type {
  AcquireOptions,
  AcquireResult,
  ApprovalMode,
  AutomationRun,
  AutomationsFile,
  CustomCssConfig,
  FileEntry,
  HookFileConfig,
  HookFileInfo,
  ImageDataUrlResult,
  OmpModelsConfig,
  OmpProviderConfig,
  PastedImageResult,
  PickedFile,
  SessionSummary,
  SessionTailInfo,
  SkillDetail,
  SkillInfo,
  WecomBridgeConfig,
  WecomBridgeStatus,
  WorkspacesFile,
  WorkspacesLoadResult,
} from '../src/shared/ipc-channels';
import type {
  ModelInfo,
  OmpFrame,
  RpcCommand,
  RpcResponse,
} from '../src/shared/rpc-types';
import type {
  PendingUiItem,
  RemoteBrowseFsOptions,
  RemoteBrowseFsResult,
  RemoteEventEnvelope,
  RemoteStateSnapshot,
  WorkspacesConflictPayload,
} from '../src/shared/remote-types';
import { sanitizeModelsConfigForRemote } from './omp-config';
import {
  isTempSessionKey,
  normalizeSessionKey,
  sessionKeysEqual,
  canonicalizeSessionPath,
} from '../src/shared/omp-paths';

export interface PoolLike {
  get(sessionPath: string): { sessionPath?: string; hooks?: string[]; cwd?: string } | undefined;
  onlinePaths(): string[];
  pin(sessionPath: string, requestId: string): void;
  unpin(sessionPath: string, requestId: string): void;
  send<T = unknown>(sessionPath: string, cmd: RpcCommand, timeoutMs?: number): Promise<RpcResponse<T>>;
  write(sessionPath: string, cmd: RpcCommand): void;
  acquire(
    sessionPath: string,
    cwd: string,
    approvalMode: ApprovalMode,
    hooks?: string[],
    opts?: AcquireOptions & { intentTracing?: boolean },
  ): Promise<{ sessionPath?: string; forkedFrom?: string } | void | unknown>;
  acquireNew(
    tempKey: string,
    cwd: string,
    approvalMode: ApprovalMode,
    systemPrompt?: string,
    hooks?: string[],
    opts?: { intentTracing?: boolean },
  ): Promise<unknown>;
  evict(sessionPath: string): void;
  renameKey(oldKey: string, newKey: string): unknown;
}

export interface BackendServiceDeps {
  userDataDir: string;
  getPool: () => PoolLike | null;
  getAgentDir: () => string;
  getOmpInfo: () => { path: string; version: string; agentDir: string };
  broadcast: (
    channel: string,
    payload: unknown,
    target: 'all' | 'desktop-only',
    envelope?: RemoteEventEnvelope,
  ) => void;
  sessions: {
    listSessions: (cwd?: string) => Promise<SessionSummary[]>;
    deleteSession: (p: string) => Promise<void>;
    readSessionMessages: (p: string) => Promise<unknown[]>;
    readUserEntries: (p: string) => Promise<{ id: string; text: string }[]>;
    readSessionTail: (p: string) => Promise<SessionTailInfo | null>;
  };
  skills: {
    listSkills: () => Promise<SkillInfo[]>;
    readSkillDetail: (name: string) => Promise<SkillDetail>;
    setSkillEnabled: (name: string, enabled: boolean) => Promise<void>;
    uninstallSkill: (name: string) => Promise<{ ok: boolean; moved: string[]; error?: string }>;
  };
  automations: {
    loadAutomations: () => Promise<AutomationsFile>;
    saveAutomations: (file: AutomationsFile) => Promise<AutomationsFile | void>;
    recordAutomationRun: (run: AutomationRun) => Promise<AutomationsFile | void>;
  };
  models: {
    readModelsConfig: () => Promise<OmpModelsConfig>;
    writeProvider: (id: string, cfg: OmpProviderConfig) => Promise<void>;
    deleteProvider: (id: string) => Promise<void>;
    fetchProviderModels: (providerId?: string) => Promise<ModelInfo[]>;
  };
  bridges: {
    getWecomStatus: () => WecomBridgeStatus | null;
    saveWecomConfig: (cfg: WecomBridgeConfig) => Promise<WecomBridgeStatus>;
    testWecom: (botId: string, secret: string) => Promise<{ ok: boolean; message: string }>;
    getFeishuStatus: () => WecomBridgeStatus | null;
    saveFeishuConfig: (cfg: WecomBridgeConfig) => Promise<WecomBridgeStatus>;
    testFeishu: (appId: string, appSecret: string) => Promise<{ ok: boolean; message: string }>;
  };
  resolveHookArgs: (
    hooks: HookFileConfig[] | undefined,
    sessionKey?: string,
    existingCacheDir?: string,
  ) => Promise<string[]>;
  parseHookFile: (filePath: string) => Promise<HookFileInfo>;
  syncCustomCss: (list: CustomCssConfig[]) => Promise<{ error?: string }>;
  resizeImageBuffer?: (bytes: Buffer, ext: string) => { data: Buffer; ext: string };
  appendDiag: (line: string) => void;
}

/** 允许远程 /api/invoke/:channel 调用的显式业务通道白名单（绝不含 remote:*、window:*、menu:*、dialog:*、shell:*）。 */
export const REMOTE_ALLOWED_CHANNELS: ReadonlySet<string> = new Set<string>([
  IPC.RpcSend,
  IPC.OmpAcquire,
  IPC.OmpNewSession,
  IPC.OmpRelease,
  IPC.OmpRenameKey,
  IPC.SessionList,
  IPC.SessionDelete,
  IPC.SessionMessages,
  IPC.SessionUserEntries,
  IPC.SessionTail,
  IPC.GetOmpInfo,
  IPC.ListFiles,
  IPC.RendererReady,
  IPC.SkillsList,
  IPC.SkillsDetail,
  IPC.SkillsSetEnabled,
  IPC.SkillsUninstall,
  IPC.WorkspacesGet,
  IPC.WorkspacesSave,
  IPC.OmpModelsRead,
  IPC.OmpModelsWriteProvider,
  IPC.OmpModelsDeleteProvider,
  IPC.OmpModelsCacheGet,
  IPC.OmpModelsCacheSet,
  IPC.OmpFetchProviderModels,
  IPC.OmpParseHookFiles,
  IPC.OmpReadCssFile,
  IPC.OmpSyncCustomCss,
  IPC.ContextFileRead,
  IPC.ContextFileWrite,
  IPC.SavePastedImage,
  IPC.ReadImageAsDataUrl,
  IPC.DiagLog,
  IPC.AutomationGet,
  IPC.AutomationSave,
  IPC.AutomationRecordRun,
  IPC.WecomGet,
  IPC.WecomSave,
  IPC.WecomTest,
  IPC.FeishuGet,
  IPC.FeishuSave,
  IPC.FeishuTest,
  IPC.RemoteBrowseFs,
]);

const INTERACTIVE_UI_METHODS = new Set(['confirm', 'select', 'input', 'editor', 'open_url', 'form']);
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};
const SAVE_IMAGE_EXT = new Set(Object.keys(IMAGE_MIME));
const PICKED_LIMIT = 200;
const REMOTE_UPLOAD_LIMIT = 500;

interface ManagedUiEntry {
  id: string;
  sessionPath: string;
  frame: unknown;
  createdAt: number;
  state: 'pending' | 'writing';
}

export class WorkspacesConflictError extends Error {
  readonly code = 'WORKSPACES_CONFLICT' as const;
  constructor(
    public readonly latestFile: WorkspacesFile,
    public readonly workspacesVersion: number,
  ) {
    super('工作空间配置已被其他客户端更新，请刷新后重试');
    this.name = 'WorkspacesConflictError';
  }
  toPayload(): WorkspacesConflictPayload {
    return {
      code: this.code,
      message: this.message,
      latestFile: this.latestFile,
      workspacesVersion: this.workspacesVersion,
    };
  }
}

export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private maxCalls: number, private windowMs: number) {}
  allow(key: string): boolean {
    const now = Date.now();
    let arr = this.hits.get(key);
    if (!arr) {
      arr = [];
      this.hits.set(key, arr);
    }
    while (arr.length > 0 && arr[0]! <= now - this.windowMs) arr.shift();
    if (arr.length >= this.maxCalls) return false;
    arr.push(now);
    return true;
  }
}

export function emptyWorkspacesFile(): WorkspacesFile {
  return { version: 1, workspaces: [], currentId: null };
}

/** 白名单式重建 WorkspacesFile（与历史逻辑一致）。 */
export function parseWorkspacesFile(raw: string): WorkspacesFile {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyWorkspacesFile();
  }
  if (!parsed || typeof parsed !== 'object') return emptyWorkspacesFile();
  if (parsed.version !== 1 || !Array.isArray(parsed.workspaces)) return emptyWorkspacesFile();
  for (const w of parsed.workspaces) {
    if (!w || typeof w !== 'object') return emptyWorkspacesFile();
    if (typeof w.id !== 'string' || typeof w.cwd !== 'string') return emptyWorkspacesFile();
  }
  return {
    version: 1,
    workspaces: parsed.workspaces,
    currentId: parsed.currentId ?? null,
    archived: Array.isArray(parsed.archived) ? parsed.archived : [],
    removedCwds: Array.isArray(parsed.removedCwds)
      ? (parsed.removedCwds as unknown[]).filter((x): x is string => typeof x === 'string')
      : [],
    lastModel:
      parsed.lastModel && typeof parsed.lastModel === 'object'
        ? {
            provider: String((parsed.lastModel as { provider?: unknown }).provider ?? ''),
            id: String((parsed.lastModel as { id?: unknown }).id ?? ''),
            name:
              typeof (parsed.lastModel as { name?: unknown }).name === 'string'
                ? (parsed.lastModel as { name: string }).name
                : undefined,
          }
        : undefined,
    enabledModels: Array.isArray(parsed.enabledModels)
      ? (parsed.enabledModels as unknown[]).filter((x): x is string => typeof x === 'string')
      : undefined,
    systemPrompt: typeof parsed.systemPrompt === 'string' ? parsed.systemPrompt : undefined,
    appearance:
      parsed.appearance && typeof parsed.appearance === 'object'
        ? (parsed.appearance as WorkspacesFile['appearance'])
        : undefined,
    hooks: Array.isArray(parsed.hooks) ? (parsed.hooks as WorkspacesFile['hooks']) : undefined,
    lastModelMap:
      parsed.lastModelMap && typeof parsed.lastModelMap === 'object' && !Array.isArray(parsed.lastModelMap)
        ? Object.fromEntries(
            Object.entries(parsed.lastModelMap as Record<string, any>).filter(
              ([, v]) => v && typeof v === 'object' && typeof v.provider === 'string' && typeof v.id === 'string',
            ),
          )
        : undefined,
    inputBehavior:
      parsed.inputBehavior === 'queue' || parsed.inputBehavior === 'guide' ? parsed.inputBehavior : undefined,
    sessionNames:
      parsed.sessionNames && typeof parsed.sessionNames === 'object' && !Array.isArray(parsed.sessionNames)
        ? Object.fromEntries(
            Object.entries(parsed.sessionNames as Record<string, unknown>).filter(
              (kv): kv is [string, string] => typeof kv[1] === 'string',
            ),
          )
        : undefined,
    intentTracing: typeof parsed.intentTracing === 'boolean' ? parsed.intentTracing : undefined,
    showIntermediateText: typeof parsed.showIntermediateText === 'boolean' ? parsed.showIntermediateText : undefined,
  };
}

export class OmpBackendService {
  readonly serverBootId = randomUUID();
  private eventSeq = 0;

  private readonly workspacesFilePath: string;
  private readonly modelsCacheFilePath: string;
  private wsCache: { mtimeMs: number; data: WorkspacesFile } | null = null;
  private workspacesVersion = 1;
  private saveWorkspacesQueue: Promise<void> = Promise.resolve();

  private readonly sensitiveLimiter = new RateLimiter(20, 10_000);
  private readonly pendingUiRequests = new Map<string, ManagedUiEntry>();
  /** renameKey 迁移旧 key -> 新 key 映射，允许迟到应答核对身份 */
  private readonly keyAliases = new Map<string, string>();
  private readonly userPickedImagePaths = new Set<string>();
  private readonly remoteUploadedPaths = new Set<string>();

  constructor(private readonly deps: BackendServiceDeps) {
    this.workspacesFilePath = path.join(deps.userDataDir, 'workspaces.json');
    this.modelsCacheFilePath = path.join(deps.userDataDir, 'available-models-cache.json');
  }

  getEventSeq(): number {
    return this.eventSeq;
  }

  getWorkspacesVersion(): number {
    return this.workspacesVersion;
  }

  /** 发送全端事件或桌面独占事件；全端事件携带 serverBootId + 单调 eventSeq。 */
  emitEvent(channel: string, payload: unknown, target: 'all' | 'desktop-only' = 'all'): void {
    if (target === 'desktop-only') {
      this.deps.broadcast(channel, payload, 'desktop-only');
      return;
    }
    this.eventSeq += 1;
    const envelope: RemoteEventEnvelope = {
      type: 'event',
      serverBootId: this.serverBootId,
      seq: this.eventSeq,
      channel,
      payload,
    };
    this.deps.broadcast(channel, payload, 'all', envelope);
  }

  // ---- pool 帧与审批状态机 ----

  trackPoolFrame(sessionPath: string, frame: OmpFrame): void {
    const pool = this.deps.getPool();
    const fr = frame as { type?: string; method?: string; id?: unknown; targetId?: unknown };
    if (fr.type === 'extension_ui_request' && typeof fr.id === 'string') {
      const method = fr.method ?? '';
      if (INTERACTIVE_UI_METHODS.has(method)) {
        pool?.pin(sessionPath, fr.id);
        this.pendingUiRequests.set(fr.id, {
          id: fr.id,
          sessionPath,
          frame: { ...(frame as object), __sessionPath: sessionPath },
          createdAt: Date.now(),
          state: 'pending',
        });
      } else if (method === 'cancel') {
        const targetId = typeof fr.targetId === 'string' ? fr.targetId : fr.id;
        pool?.unpin(sessionPath, targetId);
        const existed = this.pendingUiRequests.get(targetId);
        if (existed) {
          this.pendingUiRequests.delete(targetId);
          this.emitEvent(IPC.RemoteUiResolved, { id: targetId, sessionPath: existed.sessionPath }, 'all');
        }
      }
    }
  }

  handlePoolSessionExit(sessionPath: string): void {
    for (const [id, entry] of this.pendingUiRequests) {
      if (sessionKeysEqual(entry.sessionPath, sessionPath)) {
        this.pendingUiRequests.delete(id);
        this.deps.getPool()?.unpin(entry.sessionPath, id);
        this.emitEvent(IPC.RemoteUiResolved, { id, sessionPath: entry.sessionPath }, 'all');
      }
    }
    const normExit = normalizeSessionKey(sessionPath);
    for (const [aliasKey, target] of this.keyAliases) {
      if (normalizeSessionKey(target) === normExit) {
        this.keyAliases.delete(aliasKey);
      }
    }
  }

  handlePoolSessionForked(parentPath: string, newPath: string): void {
    if (!parentPath || !newPath || sessionKeysEqual(parentPath, newPath)) return;
    this.keyAliases.set(normalizeSessionKey(parentPath), newPath);
    for (const entry of this.pendingUiRequests.values()) {
      if (sessionKeysEqual(entry.sessionPath, parentPath)) {
        entry.sessionPath = newPath;
        if (entry.frame && typeof entry.frame === 'object') {
          (entry.frame as { __sessionPath?: string }).__sessionPath = newPath;
        }
      }
    }
    this.emitEvent(IPC.OmpSessionForked, { parentPath, newPath }, 'all');
  }

  renameKey(oldKey: string, newKey: string): void {
    this.deps.getPool()?.renameKey(oldKey, newKey);
    if (oldKey && newKey && !sessionKeysEqual(oldKey, newKey)) {
      this.keyAliases.set(normalizeSessionKey(oldKey), newKey);
      for (const entry of this.pendingUiRequests.values()) {
        if (sessionKeysEqual(entry.sessionPath, oldKey)) {
          entry.sessionPath = newKey;
          if (entry.frame && typeof entry.frame === 'object') {
            (entry.frame as { __sessionPath?: string }).__sessionPath = newKey;
          }
        }
      }
    }
  }

  private resolveSessionAlias(sp: string): string {
    let cur = sp;
    const seen = new Set<string>();
    while (true) {
      const norm = normalizeSessionKey(cur);
      if (seen.has(norm)) break;
      const next = this.keyAliases.get(norm);
      if (!next) break;
      seen.add(norm);
      cur = next;
    }
    return cur;
  }

  getStateSnapshot(): RemoteStateSnapshot {
    const pool = this.deps.getPool();
    const pending: PendingUiItem[] = [];
    for (const entry of this.pendingUiRequests.values()) {
      if (entry.state === 'pending') {
        pending.push({
          id: entry.id,
          sessionPath: entry.sessionPath,
          frame: entry.frame,
          createdAt: entry.createdAt,
        });
      }
    }
    return {
      serverBootId: this.serverBootId,
      snapshotSeq: this.eventSeq,
      onlinePaths: pool ? pool.onlinePaths() : [],
      pendingUiRequests: pending,
      workspacesVersion: this.workspacesVersion,
    };
  }

  async rpcSend(
    sessionPath: string,
    cmd: RpcCommand,
    timeoutMs?: number,
    opts?: { isRemote?: boolean },
  ): Promise<unknown> {
    const pool = this.deps.getPool();
    if (!pool) throw new Error('pool not initialized');

    if (cmd.type === 'extension_ui_response') {
      const uiId = (cmd as { id?: unknown }).id;
      if (typeof uiId !== 'string' || !uiId) {
        throw new Error('extension_ui_response 缺少 id');
      }
      const entry = this.pendingUiRequests.get(uiId);
      if (!entry || entry.state !== 'pending') {
        // First-wins 幂等：已被另一端抢先应答，绝不重复写入 omp 进程
        return { type: 'response', command: 'extension_ui_response', success: true, alreadyResolved: true };
      }

      // 若调用方传入了 sessionPath，校验是否匹配记录中的 sessionPath（允许迁移前的 tempKey / fork 别名与 Windows 大小写差异）
      if (sessionPath) {
        const callerResolved = this.resolveSessionAlias(sessionPath);
        if (!sessionKeysEqual(callerResolved, entry.sessionPath) && !sessionKeysEqual(sessionPath, entry.sessionPath)) {
          throw new Error(`UI 请求 ${uiId} 不属于会话 ${sessionPath}`);
        }
      }

      entry.state = 'writing';
      const targetSession = entry.sessionPath;
      try {
        pool.write(targetSession, cmd);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not online/i.test(msg)) {
          // 进程已离线：清理孤儿条目并释放 pin
          this.pendingUiRequests.delete(uiId);
          pool.unpin(targetSession, uiId);
          this.emitEvent(IPC.RemoteUiResolved, { id: uiId, sessionPath: targetSession }, 'all');
          throw err;
        }
        // 可重试瞬态写入失败：回滚为 pending
        entry.state = 'pending';
        throw err;
      }

      // 写入成功后删除条目 + unpin + 广播 remote:ui-resolved
      this.pendingUiRequests.delete(uiId);
      pool.unpin(targetSession, uiId);
      this.emitEvent(IPC.RemoteUiResolved, { id: uiId, sessionPath: targetSession }, 'all');
      return { type: 'response', command: 'extension_ui_response', success: true };
    }

    try {
      const res = await pool.send(sessionPath, cmd, timeoutMs);
      // 统一将 get_state.sessionFile 规范为磁盘真实大小写，杜绝 Windows 下 --d-- vs --D-- 向各端与 workspaces.json 扩散
      if (cmd.type === 'get_state' && res.success && res.data && typeof res.data === 'object') {
        const dataObj = res.data as { sessionFile?: unknown };
        if (typeof dataObj.sessionFile === 'string' && dataObj.sessionFile && !isTempSessionKey(dataObj.sessionFile)) {
          dataObj.sessionFile = await canonicalizeSessionPath(dataObj.sessionFile);
        }
      }
      if (
        opts?.isRemote &&
        res.success &&
        (cmd.type === 'prompt' || cmd.type === 'steer' || cmd.type === 'follow_up')
      ) {
        const message = typeof (cmd as { message?: unknown }).message === 'string'
          ? (cmd as { message: string }).message
          : '';
        if (message) {
          const liveEntry = pool.get(sessionPath);
          this.emitEvent(
            IPC.RemotePromptSent,
            {
              sessionPath: liveEntry?.sessionPath ?? sessionPath,
              cwd: liveEntry?.cwd ?? '',
              message,
              mode: cmd.type,
            },
            'desktop-only',
          );
        }
      }
      return res;
    } catch (e) {
      return { __rpcError: e instanceof Error ? e.message : String(e) };
    }
  }

  async acquireSession(
    sessionPath: string,
    cwd: string,
    approvalMode?: ApprovalMode,
    opts?: AcquireOptions,
  ): Promise<AcquireResult> {
    const pool = this.deps.getPool();
    if (!pool) throw new Error('pool not initialized');
    this.keyAliases.delete(normalizeSessionKey(sessionPath));
    const wf = await this.loadWorkspacesFile();
    const liveHooks = pool.get(sessionPath)?.hooks;
    const hookCacheRoot = path.join(this.deps.userDataDir, 'hook-cache');
    const normCacheRoot = normalizeSessionKey(hookCacheRoot);
    let liveDir: string | undefined;
    for (const h of liveHooks ?? []) {
      const dir = path.dirname(h);
      const normDir = normalizeSessionKey(dir);
      const normParent = normalizeSessionKey(path.dirname(dir));
      if (normDir === normCacheRoot || normParent === normCacheRoot) {
        liveDir = dir;
        break;
      }
    }
    const hooks = await this.deps.resolveHookArgs(wf.hooks, sessionPath, liveDir);
    const entry = (await pool.acquire(sessionPath, cwd, approvalMode ?? 'yolo', hooks, {
      ...opts,
      intentTracing: wf.intentTracing,
    })) as { sessionPath?: string; forkedFrom?: string } | undefined;
    const effectivePath = entry?.sessionPath || sessionPath;
    return entry?.forkedFrom
      ? { sessionPath: effectivePath, forkedFrom: entry.forkedFrom }
      : { sessionPath: effectivePath };
  }

  async newSessionForCwd(
    tempKeyFromRenderer: string,
    cwd: string,
    approvalMode?: ApprovalMode,
  ): Promise<{ sessionPath: string }> {
    const pool = this.deps.getPool();
    if (!pool) throw new Error('pool not initialized');
    const tempKey =
      typeof tempKeyFromRenderer === 'string' && tempKeyFromRenderer.startsWith('__new_')
        ? tempKeyFromRenderer
        : '__new_' + randomUUID();
    const wf = await this.loadWorkspacesFile();
    const hooks = await this.deps.resolveHookArgs(wf.hooks, tempKey);
    await pool.acquireNew(tempKey, cwd, approvalMode ?? 'yolo', wf.systemPrompt, hooks, {
      intentTracing: wf.intentTracing,
    });
    this.emitEvent(IPC.RemoteSessionsChanged, {}, 'all');
    return { sessionPath: tempKey };
  }

  // ---- 工作空间读写与并发乐观锁 ----

  async loadWorkspacesFile(): Promise<WorkspacesFile> {
    try {
      const st = await fs.promises.stat(this.workspacesFilePath);
      if (this.wsCache && this.wsCache.mtimeMs === st.mtimeMs) return this.wsCache.data;
      const raw = await fs.promises.readFile(this.workspacesFilePath, 'utf8');
      const data = parseWorkspacesFile(raw);
      this.wsCache = { mtimeMs: st.mtimeMs, data };
      return data;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') this.wsCache = null;
      return emptyWorkspacesFile();
    }
  }

  async getWorkspaces(): Promise<WorkspacesLoadResult> {
    const file = await this.loadWorkspacesFile();
    const uniq = [...new Set(file.workspaces.map((w) => w.cwd))];
    const staleCwds: string[] = [];
    await Promise.all(
      uniq.map(async (cwd) => {
        try {
          if (!(await fs.promises.stat(cwd)).isDirectory()) staleCwds.push(cwd);
        } catch {
          staleCwds.push(cwd);
        }
      }),
    );
    return { file, staleCwds, workspacesVersion: this.workspacesVersion };
  }

  async saveWorkspaces(file: WorkspacesFile, baseVersion?: number): Promise<{ workspacesVersion: number }> {
    if (!this.sensitiveLimiter.allow('workspaces-save')) {
      throw new Error('操作过于频繁，请稍后再试');
    }
    if (!file || file.version !== 1) throw new Error('invalid workspaces file');
    if (!Array.isArray(file.workspaces)) throw new Error('invalid workspaces: workspaces must be an array');

    const run = this.saveWorkspacesQueue.then(async (): Promise<{ workspacesVersion: number }> => {
      if (typeof baseVersion === 'number' && baseVersion !== this.workspacesVersion) {
        const latest = await this.loadWorkspacesFile();
        throw new WorkspacesConflictError(latest, this.workspacesVersion);
      }
      await fs.promises.mkdir(path.dirname(this.workspacesFilePath), { recursive: true });
      const tmp = `${this.workspacesFilePath}.tmp-${randomUUID()}`;
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(file, null, 2), 'utf8');
        await fs.promises.rename(tmp, this.workspacesFilePath);
      } catch (e) {
        await fs.promises.unlink(tmp).catch(() => undefined);
        const msg = e instanceof Error ? e.message : String(e);
        this.emitEvent(IPC.OmpStderr, { sessionPath: '', line: `[workspaces-save-error] ${msg}` }, 'all');
        throw e;
      }
      this.wsCache = null;
      this.workspacesVersion += 1;
      this.emitEvent(IPC.RemoteWorkspacesChanged, { version: this.workspacesVersion }, 'all');
      return { workspacesVersion: this.workspacesVersion };
    });

    this.saveWorkspacesQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ---- 路径白名单与文件枚举 ----

  async isWithinWorkspaces(dirPath: string): Promise<boolean> {
    let target: string;
    try {
      target = (await fs.promises.realpath(dirPath)).toLowerCase();
    } catch {
      try {
        target = path.resolve(dirPath).toLowerCase();
      } catch {
        return false;
      }
    }
    const wf = await this.loadWorkspacesFile();
    for (const w of wf.workspaces) {
      let base: string;
      try {
        base = (await fs.promises.realpath(w.cwd)).toLowerCase();
      } catch {
        base = path.resolve(w.cwd).toLowerCase();
      }
      if (target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return true;
    }
    return false;
  }

  async isWithinContextAllowlist(filePath: string): Promise<boolean> {
    let target: string;
    try {
      target = (await fs.promises.realpath(filePath)).toLowerCase();
    } catch {
      target = path.resolve(filePath).toLowerCase();
    }
    const agentDir = this.deps.getAgentDir();
    let agentBase: string;
    try {
      agentBase = (await fs.promises.realpath(agentDir)).toLowerCase();
    } catch {
      agentBase = path.resolve(agentDir).toLowerCase();
    }
    if (target === agentBase || target.startsWith(agentBase + path.sep)) return true;
    return this.isWithinWorkspaces(filePath);
  }

  async listDir(dirPath: string): Promise<FileEntry[]> {
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      const filtered = entries.filter((e) => {
        if (e.name.startsWith('.') && e.name !== '.gitignore') return false;
        if (e.name === 'node_modules' || e.name === '.git') return false;
        return true;
      });
      const result = (
        await Promise.all(
          filtered.map(async (e): Promise<FileEntry | null> => {
            const full = path.join(dirPath, e.name);
            try {
              const stat = await fs.promises.stat(full);
              return {
                name: e.name,
                path: full,
                isDir: stat.isDirectory(),
                size: stat.isFile() ? stat.size : undefined,
                mtime: stat.mtimeMs,
              };
            } catch {
              return null;
            }
          }),
        )
      ).filter((x): x is FileEntry => x !== null);
      result.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return result;
    } catch {
      return [];
    }
  }

  async listFiles(dirPath: string): Promise<FileEntry[]> {
    if (!dirPath || !(await this.isWithinWorkspaces(dirPath))) {
      this.emitEvent(
        IPC.OmpStderr,
        { sessionPath: '', line: '[list-files] blocked: path is not inside any registered workspace' },
        'desktop-only',
      );
      return [];
    }
    return this.listDir(dirPath);
  }

  /** 远程浏览目录/文件选择器（仅返回元数据，绝不返回文件内容）。 */
  async browseRemoteFs(rawDirPath?: string, opts?: RemoteBrowseFsOptions): Promise<RemoteBrowseFsResult> {
    const mode: 'dir' | 'file' = opts?.mode === 'file' ? 'file' : 'dir';
    const exts = Array.isArray(opts?.extensions)
      ? new Set(
          opts.extensions
            .filter((x): x is string => typeof x === 'string')
            .map((x) => (x.startsWith('.') ? x.toLowerCase() : `.${x.toLowerCase()}`)),
        )
      : null;

    if (typeof rawDirPath === 'string' && rawDirPath.includes('\0')) {
      throw new Error('非法路径');
    }

    const roots = await this.detectFsRoots();
    const targetDir =
      typeof rawDirPath === 'string' && rawDirPath.trim()
        ? path.resolve(rawDirPath.trim())
        : roots[0] ?? os.homedir();

    const parsed = path.parse(targetDir);
    const parentPath = parsed.dir && parsed.dir !== targetDir ? parsed.dir : null;

    let rawEntries: FileEntry[] = [];
    try {
      const dirents = await fs.promises.readdir(targetDir, { withFileTypes: true });
      rawEntries = (
        await Promise.all(
          dirents.map(async (d): Promise<FileEntry | null> => {
            if (d.name.startsWith('$') || d.name === 'System Volume Information') return null;
            const full = path.join(targetDir, d.name);
            try {
              const st = await fs.promises.stat(full);
              const isDir = st.isDirectory();
              if (mode === 'dir' && !isDir) return null;
              if (!isDir && exts && exts.size > 0) {
                if (!exts.has(path.extname(d.name).toLowerCase())) return null;
              }
              return {
                name: d.name,
                path: full,
                isDir,
                size: isDir ? undefined : st.size,
                mtime: st.mtimeMs,
              };
            } catch {
              return null;
            }
          }),
        )
      ).filter((x): x is FileEntry => x !== null);
      rawEntries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    } catch {
      rawEntries = [];
    }

    return { dirPath: targetDir, parentPath, roots, entries: rawEntries };
  }

  private async detectFsRoots(): Promise<string[]> {
    if (process.platform !== 'win32') return ['/'];
    const roots: string[] = [];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    await Promise.all(
      [...letters].map(async (ch) => {
        const drive = `${ch}:\\`;
        try {
          await fs.promises.access(drive);
          roots.push(drive);
        } catch {
          /* ignore */
        }
      }),
    );
    roots.sort();
    return roots.length > 0 ? roots : [path.parse(os.homedir()).root || 'C:\\'];
  }

  // ---- 图片/文件上传与白名单读取 ----

  async registerUserPickedPaths(paths: string[]): Promise<void> {
    for (const p of paths) {
      let norm: string;
      try {
        norm = (await fs.promises.realpath(p)).toLowerCase();
      } catch {
        norm = path.resolve(p).toLowerCase();
      }
      this.userPickedImagePaths.add(norm);
      while (this.userPickedImagePaths.size > PICKED_LIMIT) {
        const first = this.userPickedImagePaths.values().next().value;
        if (first === undefined) break;
        this.userPickedImagePaths.delete(first);
      }
    }
  }

  private async registerRemoteUploadedPath(filePath: string): Promise<void> {
    let norm: string;
    try {
      norm = (await fs.promises.realpath(filePath)).toLowerCase();
    } catch {
      norm = path.resolve(filePath).toLowerCase();
    }
    this.remoteUploadedPaths.add(norm);
    while (this.remoteUploadedPaths.size > REMOTE_UPLOAD_LIMIT) {
      const first = this.remoteUploadedPaths.values().next().value;
      if (first === undefined) break;
      this.remoteUploadedPaths.delete(first);
    }
  }

  async savePastedImage(data: ArrayBuffer | Buffer, ext: string): Promise<PastedImageResult> {
    const MAX_BYTES = 10 * 1024 * 1024;
    const cleanExt = (ext || 'png').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!SAVE_IMAGE_EXT.has(cleanExt)) {
      throw new Error('不支持的图片格式: ' + (ext || ''));
    }
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (bytes.byteLength > MAX_BYTES) {
      throw new Error('图片过大（超过 10MB），请改用更小的图片');
    }

    let out = bytes;
    let outExt = cleanExt;
    if (this.deps.resizeImageBuffer && bytes.byteLength > 1024 * 1024) {
      try {
        const resized = this.deps.resizeImageBuffer(bytes, cleanExt);
        out = resized.data;
        outExt = resized.ext;
      } catch {
        /* 缩放失败保留原图 */
      }
    }

    const dir = path.join(this.deps.userDataDir, 'pasted-images');
    await fs.promises.mkdir(dir, { recursive: true });
    const name = `paste-${Date.now()}-${randomUUID().slice(0, 8)}.${outExt}`;
    const filePath = path.join(dir, name);
    await fs.promises.writeFile(filePath, out);
    await this.registerRemoteUploadedPath(filePath);
    return { path: filePath, name, size: out.byteLength };
  }

  async saveUploadedFile(
    data: Buffer,
    filename: string,
    purpose: 'image' | 'file' = 'file',
  ): Promise<PickedFile> {
    const MAX_BYTES = 20 * 1024 * 1024;
    if (data.byteLength > MAX_BYTES) {
      throw new Error('上传文件超过 20MB 限制');
    }
    const rawExt = path.extname(filename || '').toLowerCase().replace(/^\./, '').replace(/[^a-z0-9]/g, '');
    if (purpose === 'image' || SAVE_IMAGE_EXT.has(rawExt)) {
      const ext = SAVE_IMAGE_EXT.has(rawExt) ? rawExt : 'png';
      return this.savePastedImage(data, ext);
    }

    const dir = path.join(this.deps.userDataDir, 'remote-uploads');
    await fs.promises.mkdir(dir, { recursive: true });
    const safeBase = path.basename(filename || 'upload.bin').replace(/[\\/:*?"<>|\0]/g, '_') || 'upload.bin';
    const storedName = `${Date.now()}-${randomUUID().slice(0, 6)}-${safeBase}`;
    const filePath = path.join(dir, storedName);
    await fs.promises.writeFile(filePath, data);
    await this.registerRemoteUploadedPath(filePath);
    return { path: filePath, name: safeBase, size: data.byteLength };
  }

  async readImageRaw(filePath: string): Promise<{ buffer: Buffer; mime: string }> {
    const ext = path.extname(filePath || '').toLowerCase().replace(/^\./, '').replace(/[^a-z0-9]/g, '');
    const mime = IMAGE_MIME[ext];
    if (!mime) throw new Error('不支持的图片格式');

    const pastedDir = path.join(this.deps.userDataDir, 'pasted-images');
    let pastedDirReal: string | null = null;
    try {
      pastedDirReal = (await fs.promises.realpath(pastedDir)).toLowerCase();
    } catch {
      pastedDirReal = null;
    }
    let real: string;
    try {
      real = (await fs.promises.realpath(filePath)).toLowerCase();
    } catch {
      real = path.resolve(filePath).toLowerCase();
    }

    let allowed = false;
    if (pastedDirReal && (real === pastedDirReal || real.startsWith(pastedDirReal + path.sep))) {
      allowed = true;
    }
    if (!allowed && this.userPickedImagePaths.has(real)) allowed = true;
    if (!allowed && this.remoteUploadedPaths.has(real)) allowed = true;
    if (!allowed && (await this.isWithinWorkspaces(filePath))) allowed = true;
    if (!allowed) throw new Error('禁止读取该路径的图片');

    const buffer = await fs.promises.readFile(filePath);
    return { buffer, mime };
  }

  async readImageAsDataUrl(filePath: string): Promise<ImageDataUrlResult> {
    const { buffer, mime } = await this.readImageRaw(filePath);
    return { dataUrl: `data:${mime};base64,${buffer.toString('base64')}` };
  }

  // ---- 模型、CSS、上下文文件 ----

  async readModelsConfig(isRemote: boolean): Promise<OmpModelsConfig> {
    const cfg = await this.deps.models.readModelsConfig();
    return isRemote ? sanitizeModelsConfigForRemote(cfg) : cfg;
  }

  async writeOmpProvider(id: string, cfg: OmpProviderConfig): Promise<void> {
    if (!this.sensitiveLimiter.allow('models-write')) {
      throw new Error('操作过于频繁，请稍后再试');
    }
    await this.deps.models.writeProvider(id, cfg);
  }

  async deleteOmpProvider(id: string): Promise<void> {
    if (!this.sensitiveLimiter.allow('models-delete')) {
      throw new Error('操作过于频繁，请稍后再试');
    }
    await this.deps.models.deleteProvider(id);
  }

  async loadModelsCache(): Promise<unknown[] | null> {
    try {
      const raw = await fs.promises.readFile(this.modelsCacheFilePath, 'utf8');
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : null;
    } catch {
      return null;
    }
  }

  async saveModelsCache(models: unknown): Promise<void> {
    if (!Array.isArray(models)) return;
    try {
      await fs.promises.mkdir(path.dirname(this.modelsCacheFilePath), { recursive: true });
      await fs.promises.writeFile(this.modelsCacheFilePath, JSON.stringify(models), 'utf8');
    } catch {
      /* noop */
    }
  }

  async readCssFile(filePath: string): Promise<{ content: string; error?: string }> {
    try {
      if (typeof filePath !== 'string' || !filePath) return { content: '', error: 'invalid path' };
      let realPath: string;
      try {
        realPath = await fs.promises.realpath(filePath);
      } catch {
        return { content: '', error: 'file not accessible' };
      }
      if (path.extname(realPath).toLowerCase() !== '.css') {
        return { content: '', error: 'only .css files are allowed' };
      }
      if (!(await this.isWithinWorkspaces(realPath))) {
        return { content: '', error: 'css file must be inside a registered workspace' };
      }
      const content = await fs.promises.readFile(realPath, 'utf8');
      return { content };
    } catch (e) {
      return { content: '', error: e instanceof Error ? e.message : String(e) };
    }
  }

  async readContextFile(filePath: string): Promise<string> {
    if (typeof filePath !== 'string' || !filePath) return '';
    if (!(await this.isWithinContextAllowlist(filePath))) return '';
    try {
      return await fs.promises.readFile(filePath, 'utf8');
    } catch {
      return '';
    }
  }

  async writeContextFile(filePath: string, content: string): Promise<void> {
    if (typeof filePath !== 'string' || !filePath) throw new Error('无效路径');
    if (!(await this.isWithinContextAllowlist(filePath))) {
      throw new Error('路径不在允许的目录内（仅限 agent 配置目录与已注册工作空间）');
    }
    if (!content || !content.trim()) {
      try {
        await fs.promises.unlink(filePath);
      } catch {
        /* noop */
      }
      return;
    }
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, content, 'utf8');
  }

  // ---- 统一通道分发器（供 IPC 与 RemoteServer 共用） ----

  async invokeChannel(
    channel: string,
    args: unknown[],
    ctx: { isRemote: boolean; baseVersion?: number },
  ): Promise<unknown> {
    if (ctx.isRemote && !REMOTE_ALLOWED_CHANNELS.has(channel)) {
      const err = new Error(`远程接口禁止调用通道: ${channel}`) as Error & { statusCode?: number };
      err.statusCode = 403;
      throw err;
    }

    switch (channel) {
      case IPC.RpcSend:
        return this.rpcSend(
          String(args[0] ?? ''),
          args[1] as RpcCommand,
          args[2] as number | undefined,
          { isRemote: ctx.isRemote },
        );
      case IPC.OmpAcquire:
        return this.acquireSession(
          String(args[0] ?? ''),
          String(args[1] ?? ''),
          args[2] as ApprovalMode | undefined,
          args[3] as AcquireOptions | undefined,
        );
      case IPC.OmpNewSession:
        return this.newSessionForCwd(
          String(args[0] ?? ''),
          String(args[1] ?? ''),
          args[2] as ApprovalMode | undefined,
        );
      case IPC.OmpRelease:
        this.deps.getPool()?.evict(String(args[0] ?? ''));
        return;
      case IPC.OmpRenameKey:
        this.renameKey(String(args[0] ?? ''), String(args[1] ?? ''));
        return;
      case IPC.SessionList:
        return this.deps.sessions.listSessions(args[0] as string | undefined);
      case IPC.SessionDelete:
        if (!this.sensitiveLimiter.allow('session-delete')) throw new Error('操作过于频繁，请稍后再试');
        await this.deps.sessions.deleteSession(String(args[0] ?? ''));
        this.emitEvent(IPC.RemoteSessionsChanged, {}, 'all');
        return;
      case IPC.SessionMessages:
        return this.deps.sessions.readSessionMessages(String(args[0] ?? ''));
      case IPC.SessionUserEntries:
        return this.deps.sessions.readUserEntries(String(args[0] ?? ''));
      case IPC.SessionTail:
        return this.deps.sessions.readSessionTail(String(args[0] ?? ''));
      case IPC.GetOmpInfo:
        return this.deps.getOmpInfo();
      case IPC.ListFiles:
        return this.listFiles(String(args[0] ?? ''));
      case IPC.RendererReady: {
        const pool = this.deps.getPool();
        return { onlinePaths: pool ? pool.onlinePaths() : [] };
      }
      case IPC.SkillsList:
        return this.deps.skills.listSkills();
      case IPC.SkillsDetail:
        return this.deps.skills.readSkillDetail(String(args[0] ?? ''));
      case IPC.SkillsSetEnabled:
        await this.deps.skills.setSkillEnabled(String(args[0] ?? ''), Boolean(args[1]));
        return this.deps.skills.listSkills();
      case IPC.SkillsUninstall:
        return this.deps.skills.uninstallSkill(String(args[0] ?? ''));
      case IPC.AutomationGet:
        return this.deps.automations.loadAutomations();
      case IPC.AutomationSave: {
        const res = await this.deps.automations.saveAutomations(args[0] as AutomationsFile);
        const latest = res ?? (await this.deps.automations.loadAutomations());
        this.emitEvent(IPC.AutomationChanged, latest, 'all');
        return latest;
      }
      case IPC.AutomationRecordRun: {
        const res = await this.deps.automations.recordAutomationRun(args[0] as AutomationRun);
        const latest = res ?? (await this.deps.automations.loadAutomations());
        this.emitEvent(IPC.AutomationChanged, latest, 'all');
        return;
      }
      case IPC.WecomGet:
        return this.deps.bridges.getWecomStatus();
      case IPC.WecomSave:
        return this.deps.bridges.saveWecomConfig(args[0] as WecomBridgeConfig);
      case IPC.WecomTest:
        return this.deps.bridges.testWecom(String(args[0] ?? ''), String(args[1] ?? ''));
      case IPC.FeishuGet:
        return this.deps.bridges.getFeishuStatus();
      case IPC.FeishuSave:
        return this.deps.bridges.saveFeishuConfig(args[0] as WecomBridgeConfig);
      case IPC.FeishuTest:
        return this.deps.bridges.testFeishu(String(args[0] ?? ''), String(args[1] ?? ''));
      case IPC.WorkspacesGet:
        return this.getWorkspaces();
      case IPC.WorkspacesSave: {
        const bv = typeof ctx.baseVersion === 'number'
          ? ctx.baseVersion
          : typeof args[1] === 'number'
            ? args[1]
            : undefined;
        return this.saveWorkspaces(args[0] as WorkspacesFile, bv);
      }
      case IPC.OmpModelsRead:
        return this.readModelsConfig(ctx.isRemote);
      case IPC.OmpModelsWriteProvider:
        return this.writeOmpProvider(String(args[0] ?? ''), args[1] as OmpProviderConfig);
      case IPC.OmpModelsDeleteProvider:
        return this.deleteOmpProvider(String(args[0] ?? ''));
      case IPC.OmpModelsCacheGet:
        return this.loadModelsCache();
      case IPC.OmpModelsCacheSet:
        return this.saveModelsCache(args[0]);
      case IPC.OmpFetchProviderModels:
        return this.deps.models.fetchProviderModels(args[0] as string | undefined);
      case IPC.OmpParseHookFiles:
        return Array.isArray(args[0])
          ? Promise.all((args[0] as string[]).map((p) => this.deps.parseHookFile(p)))
          : [];
      case IPC.OmpReadCssFile:
        return this.readCssFile(String(args[0] ?? ''));
      case IPC.OmpSyncCustomCss:
        return Array.isArray(args[0])
          ? this.deps.syncCustomCss(args[0] as CustomCssConfig[])
          : { error: 'invalid list' };
      case IPC.ContextFileRead:
        return this.readContextFile(String(args[0] ?? ''));
      case IPC.ContextFileWrite:
        return this.writeContextFile(String(args[0] ?? ''), String(args[1] ?? ''));
      case IPC.SavePastedImage:
        return this.savePastedImage(args[0] as ArrayBuffer, String(args[1] ?? 'png'));
      case IPC.ReadImageAsDataUrl:
        return this.readImageAsDataUrl(String(args[0] ?? ''));
      case IPC.RemoteBrowseFs:
        return this.browseRemoteFs(args[0] as string | undefined, args[1] as RemoteBrowseFsOptions | undefined);
      case IPC.DiagLog:
        if (Array.isArray(args[0])) {
          for (const l of (args[0] as unknown[]).slice(0, 500)) {
            this.deps.appendDiag(`renderer ${String(l)}`);
          }
        }
        return;
      default:
        throw new Error(`未知通道: ${channel}`);
    }
  }
}
