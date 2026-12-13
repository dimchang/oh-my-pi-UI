/**
 * local-bridge-auth.ts — 本地控制桥（127.0.0.1 HTTP MCP）独立配置与已配对 Agent 令牌管理。
 *
 * 设计要点：
 * - 纯 Node 实现（不 import 'electron'），由构造参数传入 userDataDir，便于单测；
 * - 与 RemoteAuthManager（远程访问手机/浏览器设备）彻底隔离：独立配置文件与独立令牌池，
 *   远程设备令牌无法调用本机 MCP，Agent 令牌也无法访问远程 HTTPS/WSS，两边 Kill Switch 互不误伤；
 * - 磁盘仅保存 deviceToken 的 SHA-256 哈希，不存明文；90 天滑动过期；
 * - 支持为每个已配对 Agent 独立配置名称、默认权限模式（approvalMode）、默认模型（model）与默认工作目录（defaultCwd），
 *   编辑后立即生效、无需重新签发令牌；
 * - 首次启动支持无损迁移历史 remote-devices.json 中的 platform='plugin' 令牌，避免已配置的外部智能体失效。
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ApprovalMode } from '../src/shared/ipc-channels';
import type {
  LocalBridgeAgentInfo,
  LocalBridgeAgentInput,
  LocalBridgeConfig,
} from '../src/shared/remote-types';

const DEFAULT_LOCAL_BRIDGE_PORT = 17581;
const AGENT_TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
const VALID_APPROVAL_MODES = new Set<ApprovalMode>([
  'yolo',
  'write',
  'always-ask',
  'always-ask-cached',
]);

export interface StoredLocalBridgeAgent {
  id: string;
  name: string;
  tokenHash: string;
  approvalMode: ApprovalMode;
  model?: string;
  defaultCwd?: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  lastIp: string;
}

export type LocalBridgeVerifyResult =
  | { ok: true; agent: LocalBridgeAgentInfo }
  | { ok: false; code: 'DEVICE_REVOKED' };

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

function normalizeApprovalMode(raw: unknown, fallback: ApprovalMode = 'yolo'): ApprovalMode {
  return typeof raw === 'string' && VALID_APPROVAL_MODES.has(raw as ApprovalMode)
    ? (raw as ApprovalMode)
    : fallback;
}

function normalizeOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function toPublicInfo(rec: StoredLocalBridgeAgent): LocalBridgeAgentInfo {
  return {
    id: rec.id,
    name: rec.name,
    approvalMode: rec.approvalMode,
    ...(rec.model ? { model: rec.model } : {}),
    ...(rec.defaultCwd ? { defaultCwd: rec.defaultCwd } : {}),
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    lastSeenAt: rec.lastSeenAt,
    lastIp: rec.lastIp,
  };
}

export class LocalBridgeAuthManager {
  private readonly configFile: string;
  private readonly agentsFile: string;
  private readonly legacyRemoteDevicesFile: string;

  private config: LocalBridgeConfig | null = null;
  private agents: StoredLocalBridgeAgent[] = [];
  private initialized = false;
  private nowFn: () => number;

  constructor(
    private readonly userDataDir: string,
    opts?: { now?: () => number },
  ) {
    this.configFile = path.join(userDataDir, 'local-bridge-config.json');
    this.agentsFile = path.join(userDataDir, 'local-bridge-agents.json');
    this.legacyRemoteDevicesFile = path.join(userDataDir, 'remote-devices.json');
    this.nowFn = opts?.now ?? (() => Date.now());
  }

  private defaultConfig(): LocalBridgeConfig {
    return {
      enabled: false,
      port: DEFAULT_LOCAL_BRIDGE_PORT,
    };
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.loadConfig();
    await this.loadAgents();
    await this.migrateLegacyPluginTokens();
    this.initialized = true;
  }

  async loadConfig(): Promise<LocalBridgeConfig> {
    if (this.config) return this.config;
    try {
      const raw = await fs.promises.readFile(this.configFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalBridgeConfig>;
      const def = this.defaultConfig();
      const portNum = Number(parsed.port);
      this.config = {
        enabled: Boolean(parsed.enabled),
        port: Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : def.port,
      };
      return this.config;
    } catch {
      this.config = this.defaultConfig();
      await this.saveConfigFile(this.config);
      return this.config;
    }
  }

  getConfigSync(): LocalBridgeConfig {
    if (!this.config) this.config = this.defaultConfig();
    return { ...this.config };
  }

  async updateConfig(patch: Partial<LocalBridgeConfig>): Promise<LocalBridgeConfig> {
    const cur = await this.loadConfig();
    const portNum = patch.port !== undefined ? Number(patch.port) : cur.port;
    const next: LocalBridgeConfig = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      port: Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : cur.port,
    };
    this.config = next;
    await this.saveConfigFile(next);
    return this.getConfigSync();
  }

  private async saveConfigFile(cfg: LocalBridgeConfig): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.configFile), { recursive: true });
    const tmp = `${this.configFile}.tmp-${crypto.randomUUID()}`;
    await fs.promises.writeFile(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    await fs.promises.rename(tmp, this.configFile);
  }

  private async loadAgents(): Promise<void> {
    try {
      const raw = await fs.promises.readFile(this.agentsFile, 'utf8');
      const parsed = JSON.parse(raw) as { agents?: unknown[] };
      if (!Array.isArray(parsed.agents)) {
        this.agents = [];
        return;
      }
      this.agents = parsed.agents
        .filter((d): d is Partial<StoredLocalBridgeAgent> => Boolean(d && typeof d === 'object'))
        .filter(
          (r) =>
            typeof r.id === 'string' &&
            typeof r.name === 'string' &&
            typeof r.tokenHash === 'string' &&
            typeof r.createdAt === 'number' &&
            typeof r.expiresAt === 'number',
        )
        .map((r) => ({
          id: r.id!,
          name: r.name!,
          tokenHash: r.tokenHash!,
          approvalMode: normalizeApprovalMode(r.approvalMode, 'yolo'),
          model: normalizeOptionalString(r.model),
          defaultCwd: normalizeOptionalString(r.defaultCwd),
          createdAt: r.createdAt!,
          expiresAt: r.expiresAt!,
          lastSeenAt: typeof r.lastSeenAt === 'number' ? r.lastSeenAt : r.createdAt!,
          lastIp: typeof r.lastIp === 'string' ? r.lastIp : '127.0.0.1',
        }));
    } catch {
      this.agents = [];
    }
  }

  private async saveAgents(): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.agentsFile), { recursive: true });
    const tmp = `${this.agentsFile}.tmp-${crypto.randomUUID()}`;
    await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, agents: this.agents }, null, 2), 'utf8');
    await fs.promises.rename(tmp, this.agentsFile);
  }

  /**
   * 一次性无损迁移：若旧版 remote-devices.json 中仍有 platform='plugin' 的令牌记录，
   * 将其迁入 local-bridge-agents.json（保留原 id 与 tokenHash），并从 remote-devices.json 剔除。
   */
  private async migrateLegacyPluginTokens(): Promise<void> {
    try {
      const raw = await fs.promises.readFile(this.legacyRemoteDevicesFile, 'utf8');
      const parsed = JSON.parse(raw) as { version?: number; devices?: Array<Record<string, unknown>> };
      if (!Array.isArray(parsed.devices) || parsed.devices.length === 0) return;

      const legacyPlugins = parsed.devices.filter((d) => d && d.platform === 'plugin');
      if (legacyPlugins.length === 0) return;

      const remaining = parsed.devices.filter((d) => !d || d.platform !== 'plugin');
      const existingIds = new Set(this.agents.map((a) => a.id));
      let added = 0;

      for (const p of legacyPlugins) {
        if (
          typeof p.id !== 'string' ||
          typeof p.name !== 'string' ||
          typeof p.tokenHash !== 'string' ||
          typeof p.createdAt !== 'number' ||
          typeof p.expiresAt !== 'number'
        ) {
          continue;
        }
        if (existingIds.has(p.id)) continue;
        this.agents.push({
          id: p.id,
          name: p.name,
          tokenHash: p.tokenHash,
          approvalMode: 'yolo',
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
          lastSeenAt: typeof p.lastSeenAt === 'number' ? p.lastSeenAt : p.createdAt,
          lastIp: typeof p.lastIp === 'string' ? p.lastIp : '127.0.0.1',
        });
        existingIds.add(p.id);
        added += 1;
      }

      if (added > 0) {
        await this.saveAgents();
      }
      const tmp = `${this.legacyRemoteDevicesFile}.tmp-${crypto.randomUUID()}`;
      await fs.promises.writeFile(
        tmp,
        JSON.stringify({ version: parsed.version ?? 1, devices: remaining }, null, 2),
        'utf8',
      );
      await fs.promises.rename(tmp, this.legacyRemoteDevicesFile);
    } catch {
      /* 无旧文件或读取失败时静默跳过 */
    }
  }

  listAgents(): LocalBridgeAgentInfo[] {
    const now = this.nowFn();
    return this.agents.filter((a) => a.expiresAt > now).map(toPublicInfo);
  }

  async createAgentToken(
    input: LocalBridgeAgentInput = {},
    remoteIp = '127.0.0.1',
  ): Promise<{ agent: LocalBridgeAgentInfo; deviceToken: string }> {
    await this.init();
    const now = this.nowFn();
    const deviceToken = crypto.randomBytes(32).toString('hex');
    const cleanName = (input.name ?? 'Antigravity').trim().slice(0, 64) || '外部智能体';
    const record: StoredLocalBridgeAgent = {
      id: `agent-${crypto.randomUUID()}`,
      name: cleanName,
      tokenHash: sha256Hex(deviceToken),
      approvalMode: normalizeApprovalMode(input.approvalMode, 'yolo'),
      model: normalizeOptionalString(input.model),
      defaultCwd: normalizeOptionalString(input.defaultCwd),
      createdAt: now,
      expiresAt: now + AGENT_TOKEN_TTL_MS,
      lastSeenAt: now,
      lastIp: remoteIp,
    };
    this.agents.push(record);
    await this.saveAgents();
    return {
      agent: toPublicInfo(record),
      deviceToken,
    };
  }

  async updateAgent(agentId: string, patch: LocalBridgeAgentInput): Promise<LocalBridgeAgentInfo> {
    await this.init();
    const target = this.agents.find((a) => a.id === agentId);
    if (!target) {
      throw new Error('未找到对应的已配对 Agent');
    }
    if (patch.name !== undefined) {
      const cleanName = patch.name.trim().slice(0, 64);
      if (cleanName) target.name = cleanName;
    }
    if (patch.approvalMode !== undefined) {
      target.approvalMode = normalizeApprovalMode(patch.approvalMode, target.approvalMode);
    }
    if ('model' in patch) {
      target.model = normalizeOptionalString(patch.model);
    }
    if ('defaultCwd' in patch) {
      target.defaultCwd = normalizeOptionalString(patch.defaultCwd);
    }
    await this.saveAgents();
    return toPublicInfo(target);
  }

  async verifyBearerToken(token: string, remoteIp?: string): Promise<LocalBridgeVerifyResult> {
    if (!token) return { ok: false, code: 'DEVICE_REVOKED' };
    const now = this.nowFn();
    const hash = sha256Hex(token.trim());

    let matched: StoredLocalBridgeAgent | undefined;
    for (const a of this.agents) {
      if (a.expiresAt <= now) continue;
      if (safeEqualHex(a.tokenHash, hash)) {
        matched = a;
        break;
      }
    }

    if (!matched) {
      return { ok: false, code: 'DEVICE_REVOKED' };
    }

    let dirty = false;
    const prevSeen = matched.lastSeenAt;
    matched.expiresAt = now + AGENT_TOKEN_TTL_MS;
    matched.lastSeenAt = now;
    if (remoteIp && remoteIp !== matched.lastIp) {
      matched.lastIp = remoteIp;
      dirty = true;
    }
    if (dirty || now - prevSeen > 3600_000) {
      await this.saveAgents().catch(() => undefined);
    }
    return { ok: true, agent: toPublicInfo(matched) };
  }

  async revokeAgent(agentId: string): Promise<boolean> {
    await this.init();
    const before = this.agents.length;
    this.agents = this.agents.filter((a) => a.id !== agentId);
    if (this.agents.length !== before) {
      await this.saveAgents();
      return true;
    }
    return false;
  }

  async revokeAllAgents(): Promise<void> {
    await this.init();
    this.agents = [];
    await this.saveAgents();
  }
}
