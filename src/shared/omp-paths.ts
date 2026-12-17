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
