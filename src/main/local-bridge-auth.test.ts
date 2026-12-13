import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LocalBridgeAuthManager } from '../../electron/local-bridge-auth';
import { RemoteAuthManager } from '../../electron/remote-auth';

describe('LocalBridgeAuthManager', () => {
  let tmpDir: string;
  let nowMs: number;
  let auth: LocalBridgeAuthManager;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omp-local-bridge-auth-'));
    nowMs = 1_700_000_000_000;
    auth = new LocalBridgeAuthManager(tmpDir, { now: () => nowMs });
    await auth.init();
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('defaults to disabled on port 17581 and persists config updates', async () => {
    expect(auth.getConfigSync()).toEqual({ enabled: false, port: 17581 });

    const updated = await auth.updateConfig({ enabled: true, port: 18581 });
    expect(updated).toEqual({ enabled: true, port: 18581 });

    const reloaded = new LocalBridgeAuthManager(tmpDir, { now: () => nowMs });
    await reloaded.init();
    expect(reloaded.getConfigSync()).toEqual({ enabled: true, port: 18581 });
  });

  it('creates, verifies, updates per-agent config without rotating token, and revokes agents', async () => {
    const { agent, deviceToken } = await auth.createAgentToken({
      name: 'Antigravity',
      approvalMode: 'write',
      model: 'openai/gpt-5',
      defaultCwd: 'D:\\repo\\demo',
    });

    expect(agent.name).toBe('Antigravity');
    expect(agent.approvalMode).toBe('write');
    expect(agent.model).toBe('openai/gpt-5');
    expect(agent.defaultCwd).toBe('D:\\repo\\demo');

    const v1 = await auth.verifyBearerToken(deviceToken, '127.0.0.1');
    expect(v1.ok).toBe(true);
    if (v1.ok) {
      expect(v1.agent.approvalMode).toBe('write');
      expect(v1.agent.model).toBe('openai/gpt-5');
    }

    // 修改 Agent 配置后原令牌继续有效且立即返回新配置
    const updated = await auth.updateAgent(agent.id, {
      name: 'Antigravity Pro',
      approvalMode: 'always-ask-cached',
      model: 'anthropic/claude-sonnet-4',
      defaultCwd: '',
    });
    expect(updated.name).toBe('Antigravity Pro');
    expect(updated.approvalMode).toBe('always-ask-cached');
    expect(updated.model).toBe('anthropic/claude-sonnet-4');
    expect(updated.defaultCwd).toBeUndefined();

    const v2 = await auth.verifyBearerToken(deviceToken, '127.0.0.1');
    expect(v2.ok).toBe(true);
    if (v2.ok) {
      expect(v2.agent.name).toBe('Antigravity Pro');
      expect(v2.agent.approvalMode).toBe('always-ask-cached');
      expect(v2.agent.model).toBe('anthropic/claude-sonnet-4');
      expect(v2.agent.defaultCwd).toBeUndefined();
    }

    // 单个吊销立即失效
    expect(await auth.revokeAgent(agent.id)).toBe(true);
    expect(await auth.verifyBearerToken(deviceToken)).toEqual({ ok: false, code: 'DEVICE_REVOKED' });
  });

  it('migrates legacy plugin tokens from remote-devices.json and keeps remote/local tokens strictly isolated', async () => {
    const legacyToken = 'legacy-plugin-token-123456';
    const legacyHash = crypto.createHash('sha256').update(legacyToken, 'utf8').digest('hex');
    const remoteToken = 'remote-android-token-654321';
    const remoteHash = crypto.createHash('sha256').update(remoteToken, 'utf8').digest('hex');

    await fs.promises.writeFile(
      path.join(tmpDir, 'remote-devices.json'),
      JSON.stringify({
        version: 1,
        devices: [
          {
            id: 'dev-legacy-plugin',
            name: 'Old Antigravity',
            platform: 'plugin',
            tokenHash: legacyHash,
            createdAt: nowMs - 1000,
            expiresAt: nowMs + 86_400_000,
            lastSeenAt: nowMs - 500,
            lastIp: '127.0.0.1',
          },
          {
            id: 'dev-android-1',
            name: 'Pixel',
            platform: 'android',
            tokenHash: remoteHash,
            createdAt: nowMs - 1000,
            expiresAt: nowMs + 86_400_000,
            lastSeenAt: nowMs - 500,
            lastIp: '100.64.0.9',
          },
        ],
      }),
      'utf8',
    );

    const migratedLocal = new LocalBridgeAuthManager(tmpDir, { now: () => nowMs });
    await migratedLocal.init();
    const remote = new RemoteAuthManager(tmpDir, { now: () => nowMs });
    await remote.init();

    // 旧 plugin 令牌迁移到本地控制桥且保留原可用性
    const localCheck = await migratedLocal.verifyBearerToken(legacyToken);
    expect(localCheck.ok).toBe(true);
    if (localCheck.ok) {
      expect(localCheck.agent.id).toBe('dev-legacy-plugin');
      expect(localCheck.agent.name).toBe('Old Antigravity');
      expect(localCheck.agent.approvalMode).toBe('yolo');
    }

    // 彻底隔离：旧 plugin 令牌不再能访问远程访问；Android 令牌也不能访问本地控制桥
    expect(await remote.verifyBearerToken(legacyToken)).toEqual({ ok: false, code: 'DEVICE_REVOKED' });
    expect(await migratedLocal.verifyBearerToken(remoteToken)).toEqual({ ok: false, code: 'DEVICE_REVOKED' });
    expect(remote.listDevices().map((d) => d.id)).toEqual(['dev-android-1']);

    // 远程全部吊销不影响本地控制桥 Agent；本地全部吊销也不影响远程设备
    await remote.revokeAllDevices();
    expect(remote.listDevices()).toHaveLength(0);
    expect((await migratedLocal.verifyBearerToken(legacyToken)).ok).toBe(true);
  });
});
