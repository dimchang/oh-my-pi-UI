/**
 * local-api-config.ts — 本地控制桥配置读写与环境变量覆盖（纯 Node，不依赖 Electron）。
 *
 * 将配置与运行时状态文件保存在 userData 目录下：
 * - local-api-bridge.json：持久化配置（含随机生成的 Bearer token）
 * - local-api-runtime.json：当前监听端口与 PID（不含 token，供 CLI 自动发现）
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ApprovalMode, LocalApiBridgeConfig } from '../src/shared/ipc-channels';

export const DEFAULT_LOCAL_API_PORT = 17890;
export const LOCAL_API_CONFIG_FILENAME = 'local-api-bridge.json';
export const LOCAL_API_RUNTIME_FILENAME = 'local-api-runtime.json';

export interface LocalApiRuntimeInfo {
  pid: number;
  host: string;
  port: number;
  startedAt: number;
}

const VALID_APPROVAL_MODES = new Set<ApprovalMode>(['yolo', 'write', 'always-ask']);

/** 生成 64 位 hex Bearer token。 */
export function generateLocalApiToken(): string {
  return randomBytes(32).toString('hex');
}

/** 脱敏展示 token（前 4 位 + … + 后 4 位），避免界面常驻明文。 */
export function maskToken(token: string): string {
  const t = token.trim();
  if (!t) return '';
  if (t.length <= 8) return `${t.slice(0, 2)}…${t.slice(-2)}`;
  return `${t.slice(0, 4)}…${t.slice(-4)}`;
}

/** 默认配置（默认关闭，首次启用或初始化时再按需生成 token）。 */
export function defaultLocalApiConfig(defaultCwd = ''): LocalApiBridgeConfig {
  return {
    enabled: false,
    port: DEFAULT_LOCAL_API_PORT,
    token: '',
    cwd: defaultCwd,
    approvalMode: 'yolo',
    allowRawRpc: true,
  };
}

/** 校验并归一化监听端口（合法范围 1024..65535；allowZero 用于测试 ephemeral 端口）。 */
export function normalizePort(raw: unknown, fallback = DEFAULT_LOCAL_API_PORT, allowZero = false): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n)) return fallback;
  if (allowZero && n === 0) return 0;
  if (n >= 1024 && n <= 65535) return n;
  return fallback;
}

/** 安全解析配置 JSON，非法字段或脏数据回退默认值。 */
export function parseLocalApiConfig(raw: string, fallbackCwd = ''): LocalApiBridgeConfig {
  const base = defaultLocalApiConfig(fallbackCwd);
  try {
    const parsed = JSON.parse(raw) as Partial<LocalApiBridgeConfig> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
    return {
      enabled: parsed.enabled === true,
      port: normalizePort(parsed.port, DEFAULT_LOCAL_API_PORT),
      token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
      cwd: typeof parsed.cwd === 'string' ? parsed.cwd : fallbackCwd,
      approvalMode: VALID_APPROVAL_MODES.has(parsed.approvalMode as ApprovalMode)
        ? (parsed.approvalMode as ApprovalMode)
        : 'write',
      allowRawRpc: parsed.allowRawRpc !== false,
    };
  } catch {
    return base;
  }
}

export function localApiConfigPath(userDataDir: string): string {
  return path.join(userDataDir, LOCAL_API_CONFIG_FILENAME);
}

export function localApiRuntimePath(userDataDir: string): string {
  return path.join(userDataDir, LOCAL_API_RUNTIME_FILENAME);
}

/** 从磁盘读取本地控制桥配置；文件缺失时返回默认配置。 */
export async function loadLocalApiConfig(userDataDir: string, fallbackCwd = ''): Promise<LocalApiBridgeConfig> {
  try {
    const raw = await fs.promises.readFile(localApiConfigPath(userDataDir), 'utf8');
    return parseLocalApiConfig(raw, fallbackCwd);
  } catch {
    return defaultLocalApiConfig(fallbackCwd);
  }
}

/** 原子写入配置到磁盘（tmp + rename，POSIX 下尽量收紧为 0o600 仅当前用户可读）。 */
export async function saveLocalApiConfig(userDataDir: string, cfg: LocalApiBridgeConfig): Promise<void> {
  const target = localApiConfigPath(userDataDir);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const normalized: LocalApiBridgeConfig = {
    enabled: cfg.enabled === true,
    port: normalizePort(cfg.port, DEFAULT_LOCAL_API_PORT),
    token: typeof cfg.token === 'string' ? cfg.token.trim() : '',
    cwd: typeof cfg.cwd === 'string' ? cfg.cwd : '',
    approvalMode: VALID_APPROVAL_MODES.has(cfg.approvalMode) ? cfg.approvalMode : 'yolo',
    allowRawRpc: cfg.allowRawRpc !== false,
  };
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.promises.writeFile(tmp, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.promises.rename(tmp, target);
}

/** 应用非持久化环境变量覆盖（用于临时调试、CI 或无 GUI 自动化拉起）。 */
export function applyEnvOverrides(
  cfg: LocalApiBridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
): LocalApiBridgeConfig {
  const next: LocalApiBridgeConfig = { ...cfg };
  const rawEnabled = env.OMP_LOCAL_API?.trim().toLowerCase();
  if (rawEnabled === '1' || rawEnabled === 'true') next.enabled = true;
  else if (rawEnabled === '0' || rawEnabled === 'false') next.enabled = false;

  if (env.OMP_LOCAL_API_PORT !== undefined) {
    next.port = normalizePort(env.OMP_LOCAL_API_PORT, next.port, true);
  }
  if (env.OMP_LOCAL_API_TOKEN && env.OMP_LOCAL_API_TOKEN.trim()) {
    next.token = env.OMP_LOCAL_API_TOKEN.trim();
  }
  return next;
}

/** 写入或清理运行时发现文件（绝不写入 token）。 */
export async function writeRuntimeInfo(userDataDir: string, info: LocalApiRuntimeInfo | null): Promise<void> {
  const target = localApiRuntimePath(userDataDir);
  if (!info) {
    try {
      await fs.promises.unlink(target);
    } catch {
      /* 文件不存在时静默忽略 */
    }
    return;
  }
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.promises.writeFile(tmp, JSON.stringify(info, null, 2), 'utf8');
  await fs.promises.rename(tmp, target);
}
