/**
 * omp-paths.ts — omp 目录解析的唯一来源（§4.2 / omp 18.18.8）。
 *
 * 背景：
 * - omp 18.1.3 起 listAllSessions 扫描的是活跃的 getSessionsDir() 根，不再硬编码 ~/.omp/agent/sessions；
 * - omp 18.18.8 起用户级 ~/.omp/agent 配置遵循 PI_CODING_AGENT_DIR；
 * - omp 18.12.3 起 skills.customDirectories 等配置路径支持 ~ 展开。
 *
 * 分层约束：本模块放 src/shared/，供 electron/omp-config.ts、electron/omp-skills.ts
 * 与 src/main/session-store.ts 共同引用（src/main 不允许反向 import electron/）。
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

/** 规范化并校验 profile 名称（与 omp packages/utils/src/dirs.ts normalizeProfileName 一致；非法时安全降级为 undefined） */
export function resolveProfileNameFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE;
  const normalized = raw?.trim();
  if (!normalized || normalized === 'default') return undefined;
  if (
    normalized === '.'
    || normalized === '..'
    || normalized.endsWith('.')
    || !PROFILE_NAME_RE.test(normalized)
    || WINDOWS_RESERVED_BASENAME_RE.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

/** omp agent 配置目录（与 omp getAgentDir() 一致：
 *  PI_CODING_AGENT_DIR → ($OMP_HOME | ~/<PI_CONFIG_DIR|.omp>)[/profiles/<OMP_PROFILE|PI_PROFILE>]/agent） */
export function ompAgentDir(): string {
  const explicit = process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR.trim();
  if (explicit) return expandHomeDir(explicit);
  const configDirName = (process.env.PI_CONFIG_DIR && process.env.PI_CONFIG_DIR.trim()) || '.omp';
  const base = process.env.OMP_HOME && process.env.OMP_HOME.trim()
    ? expandHomeDir(process.env.OMP_HOME.trim())
    : path.join(os.homedir(), configDirName);
  const profile = resolveProfileNameFromEnv(process.env);
  return profile ? path.join(base, 'profiles', profile, 'agent') : path.join(base, 'agent');
}

/** 展开路径开头的 `~` / `~/` / `~\`（omp 18.12.3：skills.customDirectories 等配置支持波浪号） */
export function expandHomeDir(p: string, homeDir?: string): string {
  const trimmed = p.trim();
  if (!trimmed) return trimmed;
  const home = homeDir ?? os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

/** 尚未落盘的临时会话 key：渲染层新建（__new_）与企微/飞书桥自动建会话（__wecom_/__feishu_）。 */
export function isTempSessionKey(key: string): boolean {
  return /^__(new|wecom|feishu)_/.test(key);
}

/** 跨平台会话 key 归一化（用于 Map/Set 索引与等值比较）：
 *  - 临时 key（__new_/__wecom_/__feishu_）原样保留；
 *  - Windows 文件路径统一 path.normalize + 小写（与渲染层 pathsEqual / cwdKey 语义一致）；
 *  - POSIX 仅做 path.normalize（保留大小写敏感）。 */
export function normalizeSessionKey(p: string): string {
  if (!p || isTempSessionKey(p)) return p;
  const n = path.normalize(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/** 判断两个会话路径/key 是否指向同一会话。 */
export function sessionKeysEqual(a: string, b: string): boolean {
  if (!a || !b) return a === b;
  return normalizeSessionKey(a) === normalizeSessionKey(b);
}

/** Promise 包装的 fs.realpath.native：Windows 下调用系统 GetFinalPathNameByHandleW 返回真实磁盘大小写
 *  （注意 Node.js 仅在 fs.realpath.native / fs.realpathSync.native 提供 native，fs.promises.realpath 不带 .native）。 */
export function realpathNative(p: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    fs.realpath.native(p, (err, resolved) => {
      if (err) reject(err);
      else resolve(resolved);
    });
  });
}

/** 将会话文件路径规范化为磁盘真实大小写（Windows 下消除 --d-- 与 --D-- 大小写漂移）。
 *  - 临时 key 原样返回；
 *  - 文件已存在 → realpathNative 返回系统真实大小写；
 *  - 文件尚未落盘（新建会话首次 prompt 前）→ 规范化已存在的父目录（或祖父目录）并拼接文件名；
 *  - 兜底返回 path.normalize(p)。 */
export async function canonicalizeSessionPath(p: string): Promise<string> {
  if (!p || isTempSessionKey(p)) return p;
  const normalized = path.normalize(p);
  try {
    return await realpathNative(normalized);
  } catch {
    const dir = path.dirname(normalized);
    const base = path.basename(normalized);
    if (dir && dir !== normalized) {
      try {
        const realDir = await realpathNative(dir);
        return path.join(realDir, base);
      } catch {
        const grand = path.dirname(dir);
        const dirBase = path.basename(dir);
        if (grand && grand !== dir) {
          try {
            const realGrand = await realpathNative(grand);
            return path.join(realGrand, dirBase, base);
          } catch {
            /* noop */
          }
        }
      }
    }
    return normalized;
  }
}
