/**
 * omp-skills.test.ts — 技能管理回归测试：
 * - setSkillEnabled 只改 config.yml 的 skills.ignoredSkills，保留其它内容；
 * - uninstallSkill 把技能目录移到 skills-trash 并加入 ignoredSkills。
 * 通过 OMP_HOME 指向临时目录隔离真实配置（getAgentDir 读取 OMP_HOME）。
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  listSkills,
  readSkillConfig,
  setSkillEnabled,
  uninstallSkill,
} from '../../electron/omp-skills';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-skills-test-'));
const agentDir = path.join(tmpRoot, 'agent');
const configPath = path.join(agentDir, 'config.yml');

beforeEach(() => {
  process.env.OMP_HOME = tmpRoot;
  fs.rmSync(agentDir, { recursive: true, force: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    configPath,
    ['theme:', '  dark: titanium', 'skills:', '  ignoredSkills:', '    - quick-commit', ''].join('\n'),
    'utf8',
  );
});

afterEach(() => {
  delete process.env.OMP_HOME;
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('setSkillEnabled', () => {
  it('停用 = 追加到 ignoredSkills；启用 = 移除；保留其它配置', async () => {
    await setSkillEnabled('agentmail', false);
    const cfg = await readSkillConfig();
    expect(cfg.ignoredSkills).toContain('agentmail');
    expect(cfg.ignoredSkills).toContain('quick-commit');
    // 其它配置内容必须原样保留
    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('dark: titanium');

    await setSkillEnabled('quick-commit', true);
    const cfg2 = await readSkillConfig();
    expect(cfg2.ignoredSkills).not.toContain('quick-commit');
    expect(fs.readFileSync(configPath, 'utf8')).toContain('dark: titanium');
  });

  it('技能名校验拒绝路径穿越', async () => {
    await expect(setSkillEnabled('../evil', false)).rejects.toThrow();
  });
});

describe('uninstallSkill', () => {
  it('把技能目录移到 skills-trash 并加入 ignoredSkills（防止副本重新被发现）', async () => {
    // 在 OMP_HOME 下造一个假技能根 ~/.agents/skills/foo
    const skillRoot = path.join(tmpRoot, '.agents', 'skills', 'foo');
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '---\nname: foo\n---\n# Foo\n', 'utf8');

    try {
      const before = await listSkills();
      expect(before.some((s) => s.name === 'foo')).toBe(true);

      const res = await uninstallSkill('foo');
      expect(res.ok).toBe(true);
      expect(res.moved.length).toBeGreaterThan(0);

      // 目录已移出技能根
      expect(fs.existsSync(skillRoot)).toBe(false);
      // trash 里能找回
      const trashDir = path.join(agentDir, 'skills-trash');
      const movedName = fs.readdirSync(trashDir).find((d) => d.startsWith('foo-'));
      expect(movedName).toBeTruthy();
      // 加入 ignoredSkills
      const cfg = await readSkillConfig();
      expect(cfg.ignoredSkills).toContain('foo');
      // 列表不再包含
      const after = await listSkills();
      expect(after.some((s) => s.name === 'foo')).toBe(false);
    } finally {
      // noop
    }
  });

  it('同名技能存在于多个根：全部移入 trash，不会因 trash 内同名目录冲突而半途失败', async () => {
    const a = path.join(tmpRoot, '.agents', 'skills', 'dup');
    const b = path.join(tmpRoot, '.claude', 'skills', 'dup');
    for (const d of [a, b]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: dup\n---\n', 'utf8');
    }
    const res = await uninstallSkill('dup');
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.moved).toHaveLength(2);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(false);
    expect((await readSkillConfig()).ignoredSkills).toContain('dup');
  });
});

describe('listSkills 扫描边界', () => {
  it('符号链接 / junction 形式安装的技能目录也能被列出', async () => {
    const real = path.join(tmpRoot, 'repo-skills', 'linked');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'SKILL.md'), '---\nname: linked\ndescription: via link\n---\n', 'utf8');
    const root = path.join(tmpRoot, '.codex', 'skills');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(real, path.join(root, 'linked'), 'junction');
    const list = await listSkills();
    expect(list.find((s) => s.name === 'linked')?.description).toBe('via link');
  });

  it('带 UTF-8 BOM 的 SKILL.md 也能解析 front-matter', async () => {
    const d = path.join(tmpRoot, '.agents', 'skills', 'bom');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'SKILL.md'), '\uFEFF---\nname: bom\ndescription: has bom\n---\n# Body\n', 'utf8');
    const list = await listSkills();
    expect(list.find((s) => s.name === 'bom')?.description).toBe('has bom');
  });

  it('omp 19.3.0+ 扫描 ~/.omp/agent/skills、~/.agent/skills、managed-skills，同名按优先级覆盖并标记 ~/.claude 为 legacyUnloaded', async () => {
    const ompDir = path.join(agentDir, 'skills', 'native-first');
    const agentsDup = path.join(tmpRoot, '.agents', 'skills', 'native-first');
    const dotAgentDir = path.join(tmpRoot, '.agent', 'skills', 'from-dot-agent');
    const managedDir = path.join(agentDir, 'managed-skills', 'auto-learned');
    const claudeDir = path.join(tmpRoot, '.claude', 'skills', 'legacy-claude');
    for (const [d, desc] of [
      [ompDir, 'from omp'],
      [agentsDup, 'from agents'],
      [dotAgentDir, 'from dot agent'],
      [managedDir, 'from managed'],
      [claudeDir, 'from claude'],
    ] as const) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), `---\nname: ${path.basename(d)}\ndescription: ${desc}\n---\n`, 'utf8');
    }

    const list197 = await listSkills({ ompVersion: '19.7.0' });
    expect(list197.find((s) => s.name === 'native-first')).toMatchObject({ source: 'omp', description: 'from omp' });
    expect(list197.find((s) => s.name === 'from-dot-agent')).toMatchObject({ source: 'agent', description: 'from dot agent' });
    expect(list197.find((s) => s.name === 'auto-learned')).toMatchObject({ source: 'managed', description: 'from managed' });
    expect(list197.find((s) => s.name === 'legacy-claude')).toMatchObject({
      source: 'claude',
      legacyUnloaded: true,
      providerDisabled: true,
    });

    const list191 = await listSkills({ ompVersion: '19.1.1' });
    expect(list191.find((s) => s.name === 'legacy-claude')?.legacyUnloaded).toBeUndefined();
    expect(list191.find((s) => s.name === 'legacy-claude')?.providerDisabled).toBeUndefined();
  });

  it('disabledProviders 与 skills.enableAgentsUser 生效，废弃键 enabledProviders 不再误禁用', async () => {
    fs.writeFileSync(
      configPath,
      [
        'enabledProviders:',
        '  - claude',
        'disabledProviders:',
        '  - native',
        'skills:',
        '  enableAgentsUser: false',
        '',
      ].join('\n'),
      'utf8',
    );
    const nativeDir = path.join(agentDir, 'skills', 's-native');
    const agentsDir = path.join(tmpRoot, '.agents', 'skills', 's-agents');
    for (const d of [nativeDir, agentsDir]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), `---\nname: ${path.basename(d)}\n---\n`, 'utf8');
    }
    const list = await listSkills({ ompVersion: '19.7.0' });
    expect(list.find((s) => s.name === 's-native')?.providerDisabled).toBe(true);
    expect(list.find((s) => s.name === 's-agents')?.providerDisabled).toBe(true);
  });
});
