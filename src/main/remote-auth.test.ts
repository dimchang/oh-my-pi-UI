import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { RemoteAuthManager, computeCertPin } from '../../electron/remote-auth';

describe('RemoteAuthManager', () => {
  let tmpDir: string;
  let nowMs: number;
  let auth: RemoteAuthManager;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omp-remote-auth-'));
    nowMs = 1_700_000_000_000;
    auth = new RemoteAuthManager(tmpDir, { now: () => nowMs });
    await auth.init();
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('generates self-signed X.509 cert with IP SANs and consistent SPKI SHA-256 certPin', async () => {
    const tls = await auth.ensureSelfSignedCert(['192.168.1.10', '100.88.1.2']);
    expect(tls.mode).toBe('self-signed');
    expect(tls.certPin).toMatch(/^sha256\/[A-Za-z0-9+/=]+$/);
    expect(computeCertPin(tls.cert)).toBe(tls.certPin);

    const parsed = new crypto.X509Certificate(tls.cert);
    expect(parsed.subjectAltName).toContain('IP Address:127.0.0.1');
    expect(parsed.subjectAltName).toContain('IP Address:192.168.1.10');
    expect(parsed.subjectAltName).toContain('IP Address:100.88.1.2');
  });

  it('renews SAN keeping the exact same private key and certPin', async () => {
    const first = await auth.ensureSelfSignedCert(['192.168.1.10']);
    const sess = auth.createPairingSession();
    await auth.redeemPairToken(sess.pairToken, 'Pixel', 'android', '192.168.1.50');

    const renewed = await auth.renewCertSan(['192.168.1.99', '100.88.1.2']);
    expect(renewed.certPin).toBe(first.certPin);
    expect(renewed.key).toBe(first.key);
    expect(new crypto.X509Certificate(renewed.cert).subjectAltName).toContain('IP Address:192.168.1.99');
    expect(auth.listDevices()).toHaveLength(1);
  });

  it('regenerating cert and key changes certPin and revokes all devices', async () => {
    const first = await auth.ensureSelfSignedCert(['192.168.1.10']);
    const sess = auth.createPairingSession();
    const { deviceToken } = await auth.redeemPairToken(sess.pairToken, 'Pixel', 'android', '192.168.1.50');

    const regen = await auth.regenerateCertAndKey(['192.168.1.10']);
    expect(regen.certPin).not.toBe(first.certPin);
    expect(auth.listDevices()).toHaveLength(0);
    expect(await auth.verifyBearerToken(deviceToken)).toEqual({ ok: false, code: 'DEVICE_REVOKED' });
  });

  it('enforces 60s pairing TTL and 5-failure lockout', async () => {
    const sess = auth.createPairingSession();
    expect(sess.expiresAt - nowMs).toBe(60_000);

    for (let i = 0; i < 4; i++) {
      await expect(auth.redeemPairToken('wrong-token', 'A', 'android', '127.0.0.1')).rejects.toThrow(/校验失败/);
    }
    await expect(auth.redeemPairToken('wrong-token', 'A', 'android', '127.0.0.1')).rejects.toThrow(/校验失败/);
    // 第 6 次即使传入正确 token 仍被锁定
    await expect(auth.redeemPairToken(sess.pairToken, 'A', 'android', '127.0.0.1')).rejects.toThrow(/配对错误次数过多/);

    // 5 分钟后解锁，再创建新配对码并在超过 60s 后应过期
    nowMs += 5 * 60_000 + 1;
    const sess2 = auth.createPairingSession();
    nowMs += 60_001;
    await expect(auth.redeemPairToken(sess2.pairToken, 'A', 'android', '127.0.0.1')).rejects.toThrow(/已过期/);
  });

  it('supports 90-day sliding expiry, 30s grace on token rotation, and device revocation', async () => {
    const sess = auth.createPairingSession();
    const { device, deviceToken } = await auth.redeemPairToken(sess.pairToken, 'Phone', 'android', '100.88.1.9');

    // 验证滑动续期：第 50 天访问后，过期时间向后顺延 90 天
    nowMs += 50 * 24 * 3600 * 1000;
    const v1 = await auth.verifyBearerToken(deviceToken, '100.88.1.9');
    expect(v1.ok).toBe(true);
    if (v1.ok) {
      expect(v1.device.expiresAt).toBe(nowMs + 90 * 24 * 3600 * 1000);
    }

    // Token 轮换：旧 Token 在 30s 宽限期内仍可用，使用新 Token 后立刻作废旧宽限哈希
    const rotated = await auth.rotateToken(deviceToken, '100.88.1.9');
    expect(rotated.deviceToken).not.toBe(deviceToken);
    expect((await auth.verifyBearerToken(deviceToken)).ok).toBe(true);
    expect((await auth.verifyBearerToken(rotated.deviceToken)).ok).toBe(true);
    expect((await auth.verifyBearerToken(deviceToken)).ok).toBe(false);

    // 吊销单个设备
    await auth.revokeDevice(device.id);
    expect(await auth.verifyBearerToken(rotated.deviceToken)).toEqual({ ok: false, code: 'DEVICE_REVOKED' });
  });
});
