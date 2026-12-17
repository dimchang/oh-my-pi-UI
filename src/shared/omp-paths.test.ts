import { describe, expect, it, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { ompAgentDir, resolveProfileNameFromEnv } from './omp-paths';

const savedEnv = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_CONFIG_DIR: process.env.PI_CONFIG_DIR,
  OMP_HOME: process.env.OMP_HOME,
  OMP_PROFILE: process.env.OMP_PROFILE,
  PI_PROFILE: process.env.PI_PROFILE,
};

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

afterEach(() => {
  restoreEnv();
});

describe('omp-paths (M6: OMP_PROFILE / PI_PROFILE / PI_CONFIG_DIR)', () => {
  it('默认解析为 ~/.omp/agent，支持 PI_CONFIG_DIR 与 OMP_PROFILE / PI_PROFILE', () => {
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.PI_CONFIG_DIR;
    delete process.env.OMP_HOME;
    delete process.env.OMP_PROFILE;
    delete process.env.PI_PROFILE;
    expect(ompAgentDir()).toBe(path.join(os.homedir(), '.omp', 'agent'));

    process.env.OMP_PROFILE = 'work';
    expect(ompAgentDir()).toBe(path.join(os.homedir(), '.omp', 'profiles', 'work', 'agent'));

    delete process.env.OMP_PROFILE;
    process.env.PI_PROFILE = 'staging';
    process.env.PI_CONFIG_DIR = '.my-omp';
    expect(ompAgentDir()).toBe(path.join(os.homedir(), '.my-omp', 'profiles', 'staging', 'agent'));

    // 显式空 OMP_PROFILE 优先于 PI_PROFILE，回到默认 profile
    process.env.OMP_PROFILE = '';
    expect(ompAgentDir()).toBe(path.join(os.homedir(), '.my-omp', 'agent'));

    // PI_CODING_AGENT_DIR 最高优先级
    process.env.PI_CODING_AGENT_DIR = '/custom/agent-dir';
    expect(ompAgentDir()).toBe('/custom/agent-dir');
  });

  it('非法或 Windows 保留设备名 profile 安全回退为 undefined', () => {
    expect(resolveProfileNameFromEnv({ OMP_PROFILE: 'default' })).toBeUndefined();
    expect(resolveProfileNameFromEnv({ OMP_PROFILE: '../evil' })).toBeUndefined();
    expect(resolveProfileNameFromEnv({ OMP_PROFILE: 'CON' })).toBeUndefined();
    expect(resolveProfileNameFromEnv({ OMP_PROFILE: 'work.1' })).toBe('work.1');
  });
});
