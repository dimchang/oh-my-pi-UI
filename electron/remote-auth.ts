/**
 * remote-auth.ts — 远程访问密码学、X.509 自签发、配对码、设备 Token 与 Kill Switch 管理。
 *
 * 设计要点（对应 solution-omp-ui-remote.md §4.1–4.4, §5.3）：
 * - 纯 Node 实现（不 import 'electron'），由构造参数传入 userDataDir，便于单测；
 * - 统一 certPin = 叶证书 SPKI SHA-256（sha256/<base64>）；
 * - 持久化仅存 deviceToken 的 SHA-256 哈希，不存明文；
 * - pairToken 60s 有效（服务端时钟唯一真值源），连续失败 5 次锁定 5 分钟；
 * - deviceToken 90 天滑动过期 + /api/auth/rotate 30s 宽限轮换；
 * - revokeDevice / revokeAllDevices 立即作废磁盘记录与内存 Cookie。
 */

import 'reflect-metadata';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from '@peculiar/x509';
import type {
  RemoteBindMode,
  RemoteClientPlatform,
  RemoteConfig,
  RemoteDeviceInfo,
} from '../src/shared/remote-types';

const VALID_BIND_MODES = new Set<RemoteBindMode>(['localhost-only', 'tailscale-only', 'lan-and-tailscale']);

function normalizeBindMode(raw: unknown, fallback: RemoteBindMode): RemoteBindMode {
  return typeof raw === 'string' && VALID_BIND_MODES.has(raw as RemoteBindMode)
    ? (raw as RemoteBindMode)
    : fallback;
}

const DEFAULT_PORT = 17580;
const PAIR_TTL_MS = 60_000;
const PAIR_MAX_FAILS = 5;
const PAIR_LOCKOUT_MS = 5 * 60_000;
const DEVICE_TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
const ROTATE_GRACE_MS = 30_000;
const SESSION_COOKIE_TTL_MS = 24 * 3600 * 1000;
const CERT_VALID_DAYS = 3650;

export interface StoredDeviceRecord {
  id: string;
  name: string;
  platform: RemoteClientPlatform;
  tokenHash: string;
  graceTokenHash?: string;
  graceUntil?: number;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  lastIp: string;
}

interface PairingSession {
  pairToken: string;
  createdAt: number;
  expiresAt: number;
}

interface CookieSession {
  deviceId: string;
  expiresAt: number;
  createdAt: number;
}

export interface ActiveTlsContext {
  key: string;
  cert: string;
  certPin: string;
  mode: 'self-signed' | 'custom';
}

export type VerifyResult =
  | { ok: true; device: StoredDeviceRecord }
  | { ok: false; code: 'SESSION_EXPIRED' | 'DEVICE_REVOKED' };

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

/** 计算叶证书 SPKI SHA-256 指纹，格式：sha256/<base64> */
export function computeCertPin(certPem: string): string {
  const x509 = new crypto.X509Certificate(certPem);
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(spkiDer).digest('base64');
  return `sha256/${digest}`;
}

export class RemoteAuthManager {
  private readonly configFile: string;
  private readonly devicesFile: string;
  private readonly tlsDir: string;
  private readonly keyFile: string;
  private readonly certFile: string;

  private config: RemoteConfig | null = null;
  private devices: StoredDeviceRecord[] = [];
  private pairing: PairingSession | null = null;
  private pairFailCount = 0;
  private pairLockedUntil = 0;
  private activeCookies = new Map<string, CookieSession>();
  private nowFn: () => number;

  constructor(
    private readonly userDataDir: string,
    opts?: { now?: () => number },
  ) {
    this.configFile = path.join(userDataDir, 'remote-config.json');
    this.devicesFile = path.join(userDataDir, 'remote-devices.json');
    this.tlsDir = path.join(userDataDir, 'remote-tls');
    this.keyFile = path.join(this.tlsDir, 'server.key');
    this.certFile = path.join(this.tlsDir, 'server.crt');
    this.nowFn = opts?.now ?? (() => Date.now());
  }

  private defaultConfig(): RemoteConfig {
    return {
      enabled: false,
      port: DEFAULT_PORT,
      bindMode: 'tailscale-only',
      preventSleep: true,
      minimizeToTray: true,
      serverId: `srv-${crypto.randomUUID()}`,
    };
  }

  async init(): Promise<void> {
    await this.loadConfig();
    await this.loadDevices();
  }

  async loadConfig(): Promise<RemoteConfig> {
    if (this.config) return this.config;
    try {
      const raw = await fs.promises.readFile(this.configFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<RemoteConfig>;
      const def = this.defaultConfig();
      const portNum = Number(parsed.port);
      this.config = {
        enabled: Boolean(parsed.enabled),
        port: Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : def.port,
        bindMode: normalizeBindMode(parsed.bindMode, 'tailscale-only'),
        selectedLanIp: typeof parsed.selectedLanIp === 'string' && parsed.selectedLanIp ? parsed.selectedLanIp : undefined,
        selectedTailscaleIp:
          typeof parsed.selectedTailscaleIp === 'string' && parsed.selectedTailscaleIp
            ? parsed.selectedTailscaleIp
            : undefined,
        customCert:
          parsed.customCert &&
          typeof parsed.customCert.certPath === 'string' &&
          typeof parsed.customCert.keyPath === 'string' &&
          parsed.customCert.certPath &&
          parsed.customCert.keyPath
            ? {
                certPath: parsed.customCert.certPath,
                keyPath: parsed.customCert.keyPath,
                domain: typeof parsed.customCert.domain === 'string' && parsed.customCert.domain ? parsed.customCert.domain : undefined,
              }
            : undefined,
        preventSleep: typeof parsed.preventSleep === 'boolean' ? parsed.preventSleep : true,
        minimizeToTray: typeof parsed.minimizeToTray === 'boolean' ? parsed.minimizeToTray : true,
        serverId: typeof parsed.serverId === 'string' && parsed.serverId ? parsed.serverId : def.serverId,
      };
      if (!parsed.serverId) {
        await this.saveConfigFile(this.config);
      }
      return this.config;
    } catch {
      this.config = this.defaultConfig();
      await this.saveConfigFile(this.config);
      return this.config;
    }
  }

  getConfigSync(): RemoteConfig {
    if (!this.config) this.config = this.defaultConfig();
    return { ...this.config, customCert: this.config.customCert ? { ...this.config.customCert } : undefined };
  }

  async updateConfig(patch: Partial<RemoteConfig>): Promise<RemoteConfig> {
    const cur = await this.loadConfig();
    const portNum = patch.port !== undefined ? Number(patch.port) : cur.port;
    const next: RemoteConfig = {
      ...cur,
      ...patch,
      port: Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : cur.port,
      bindMode: normalizeBindMode(patch.bindMode, cur.bindMode),
      serverId: cur.serverId,
    };
    if (patch.customCert === undefined && 'customCert' in patch) {
      delete next.customCert;
    }
    this.config = next;
    await this.saveConfigFile(next);
    return this.getConfigSync();
  }

  private async saveConfigFile(cfg: RemoteConfig): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.configFile), { recursive: true });
    const tmp = `${this.configFile}.tmp-${crypto.randomUUID()}`;
    await fs.promises.writeFile(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    await fs.promises.rename(tmp, this.configFile);
  }

  private async loadDevices(): Promise<void> {
    try {
      const raw = await fs.promises.readFile(this.devicesFile, 'utf8');
      const parsed = JSON.parse(raw) as { devices?: unknown[] };
      if (!Array.isArray(parsed.devices)) {
        this.devices = [];
        return;
      }
      this.devices = parsed.devices.filter((d): d is StoredDeviceRecord => {
        if (!d || typeof d !== 'object') return false;
        const r = d as Partial<StoredDeviceRecord>;
        return (
          typeof r.id === 'string' &&
          typeof r.name === 'string' &&
          typeof r.tokenHash === 'string' &&
          typeof r.createdAt === 'number' &&
          typeof r.expiresAt === 'number'
        );
      });
    } catch {
      this.devices = [];
    }
  }

  private async saveDevices(): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.devicesFile), { recursive: true });
    const tmp = `${this.devicesFile}.tmp-${crypto.randomUUID()}`;
    await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, devices: this.devices }, null, 2), 'utf8');
    await fs.promises.rename(tmp, this.devicesFile);
  }

  listDevices(onlineIds?: ReadonlySet<string>): RemoteDeviceInfo[] {
    const now = this.nowFn();
    return this.devices
      .filter((d) => d.expiresAt > now)
      .map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        createdAt: d.createdAt,
        expiresAt: d.expiresAt,
        lastSeenAt: d.lastSeenAt,
        lastIp: d.lastIp,
        online: onlineIds ? onlineIds.has(d.id) : false,
      }));
  }

  // ---- TLS 自签名 X.509 证书管理（@peculiar/x509） ----

  private async generateSelfSignedCertWithKey(
    sanIps: string[],
    existingKeyPem?: string,
  ): Promise<{ key: string; cert: string; certPin: string }> {
    const webcrypto = crypto.webcrypto as unknown as Crypto;
    const alg: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };

    let keyPair: CryptoKeyPair;
    let keyPem: string;

    if (existingKeyPem) {
      const privObj = crypto.createPrivateKey(existingKeyPem);
      const pubObj = crypto.createPublicKey(existingKeyPem);
      const privJwk = privObj.export({ format: 'jwk' }) as JsonWebKey;
      const pubJwk = pubObj.export({ format: 'jwk' }) as JsonWebKey;
      const privateKey = await webcrypto.subtle.importKey('jwk', privJwk, alg, true, ['sign']);
      const publicKey = await webcrypto.subtle.importKey('jwk', pubJwk, alg, true, ['verify']);
      keyPair = { privateKey, publicKey };
      keyPem = existingKeyPem;
    } else {
      keyPair = await webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']);
      const pkcs8 = await webcrypto.subtle.exportKey('pkcs8', keyPair.privateKey);
      const privObj = crypto.createPrivateKey({ key: Buffer.from(pkcs8), format: 'der', type: 'pkcs8' });
      keyPem = privObj.export({ format: 'pem', type: 'pkcs8' }).toString();
    }

    const uniqIps = [...new Set(['127.0.0.1', ...sanIps.filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip))])];
    const now = new Date(this.nowFn());
    const notAfter = new Date(now.getTime() + CERT_VALID_DAYS * 24 * 3600 * 1000);

    const x509 = await X509CertificateGenerator.createSelfSigned(
      {
        serialNumber: crypto.randomBytes(16).toString('hex'),
        name: 'CN=OMP-UI Remote',
        notBefore: new Date(now.getTime() - 60_000),
        notAfter,
        signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
        keys: keyPair,
        extensions: [
          new BasicConstraintsExtension(false, undefined, true),
          new KeyUsagesExtension(KeyUsageFlags.digitalSignature | KeyUsageFlags.keyEncipherment, true),
          new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth], false),
          new SubjectAlternativeNameExtension(
            uniqIps.map((ip) => ({ type: 'ip' as const, value: ip })),
            false,
          ),
        ],
      },
      webcrypto,
    );

    const certPem = x509.toString('pem');
    const certPin = computeCertPin(certPem);

    await fs.promises.mkdir(this.tlsDir, { recursive: true });
    await fs.promises.writeFile(this.keyFile, keyPem, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.writeFile(this.certFile, certPem, 'utf8');

    return { key: keyPem, cert: certPem, certPin };
  }

  /** 确保证书存在；若已有则校验有效期与 SAN 覆盖（缺失新 IP 时自动复用私钥重签 SAN）。 */
  async ensureSelfSignedCert(sanIps: string[]): Promise<ActiveTlsContext> {
    try {
      const [key, cert] = await Promise.all([
        fs.promises.readFile(this.keyFile, 'utf8'),
        fs.promises.readFile(this.certFile, 'utf8'),
      ]);
      const parsed = new crypto.X509Certificate(cert);
      const validTo = Date.parse(parsed.validTo);
      const sanText = parsed.subjectAltName ?? '';
      const needIps = ['127.0.0.1', ...sanIps.filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip))];
      const missingSan = needIps.some((ip) => !sanText.includes(`IP Address:${ip}`));

      if (Number.isFinite(validTo) && validTo - this.nowFn() < 30 * 24 * 3600 * 1000) {
        const renewed = await this.generateSelfSignedCertWithKey(sanIps, key);
        return { ...renewed, mode: 'self-signed' };
      }
      if (missingSan) {
        // IP 变更续签 SAN：复用已有私钥，certPin 保持不变，已配对手机零感知免重配
        const renewed = await this.generateSelfSignedCertWithKey(sanIps, key);
        return { ...renewed, mode: 'self-signed' };
      }
      return { key, cert, certPin: computeCertPin(cert), mode: 'self-signed' };
    } catch {
      const generated = await this.generateSelfSignedCertWithKey(sanIps);
      return { ...generated, mode: 'self-signed' };
    }
  }

  /** IP 变更手动续签 SAN（保留现有私钥，certPin 不变）。 */
  async renewCertSan(sanIps: string[]): Promise<ActiveTlsContext> {
    let existingKey: string | undefined;
    try {
      existingKey = await fs.promises.readFile(this.keyFile, 'utf8');
    } catch {
      existingKey = undefined;
    }
    const res = await this.generateSelfSignedCertWithKey(sanIps, existingKey);
    return { ...res, mode: 'self-signed' };
  }

  /** 主动换密钥重新生成证书：certPin 变更，强制吊销所有已配对设备。 */
  async regenerateCertAndKey(sanIps: string[]): Promise<ActiveTlsContext> {
    const res = await this.generateSelfSignedCertWithKey(sanIps);
    await this.revokeAllDevices();
    return { ...res, mode: 'self-signed' };
  }

  /** 加载当前激活的 TLS 上下文（优先自定义 .ts.net 证书，否则自签名证书）。 */
  async loadActiveTlsContext(sanIps: string[]): Promise<ActiveTlsContext> {
    const cfg = await this.loadConfig();
    if (cfg.customCert?.certPath && cfg.customCert?.keyPath) {
      const [cert, key] = await Promise.all([
        fs.promises.readFile(cfg.customCert.certPath, 'utf8'),
        fs.promises.readFile(cfg.customCert.keyPath, 'utf8'),
      ]);
      const certPin = computeCertPin(cert);
      return { key, cert, certPin, mode: 'custom' };
    }
    return this.ensureSelfSignedCert(sanIps);
  }

  // ---- 一次性配对码与防爆破 ----

  createPairingSession(): PairingSession {
    const now = this.nowFn();
    const pairToken = crypto.randomBytes(32).toString('hex');
    this.pairing = {
      pairToken,
      createdAt: now,
      expiresAt: now + PAIR_TTL_MS,
    };
    return { ...this.pairing };
  }

  clearPairingSession(): void {
    this.pairing = null;
  }

  async redeemPairToken(
    pairToken: string,
    deviceName: string,
    platform: RemoteClientPlatform,
    remoteIp: string,
  ): Promise<{ device: StoredDeviceRecord; deviceToken: string }> {
    const now = this.nowFn();
    if (this.pairLockedUntil > now) {
      const waitSec = Math.ceil((this.pairLockedUntil - now) / 1000);
      throw new Error(`配对错误次数过多，请 ${waitSec} 秒后再试`);
    }
    if (!this.pairing || !pairToken || this.pairing.expiresAt < now) {
      this.recordPairFail(now);
      throw new Error('配对码不存在或已过期');
    }
    const ok = safeEqualHex(this.pairing.pairToken, pairToken.trim());
    if (!ok) {
      this.recordPairFail(now);
      throw new Error('配对码校验失败');
    }

    // 用完即焚，清零失败计数
    this.pairing = null;
    this.pairFailCount = 0;
    this.pairLockedUntil = 0;

    const deviceToken = crypto.randomBytes(32).toString('hex');
    const defaultName =
      platform === 'android' ? 'Android 设备' : platform === 'plugin' ? '外部插件' : '手机浏览器';
    const cleanName = (deviceName || defaultName).trim().slice(0, 64);
    const record: StoredDeviceRecord = {
      id: `dev-${crypto.randomUUID()}`,
      name: cleanName,
      platform,
      tokenHash: sha256Hex(deviceToken),
      createdAt: now,
      expiresAt: now + DEVICE_TOKEN_TTL_MS,
      lastSeenAt: now,
      lastIp: remoteIp,
    };
    this.devices.push(record);
    await this.saveDevices();
    return { device: record, deviceToken };
  }

  /**
   * 为本机外部智能体 / MCP 客户端签发 90 天滑动有效访问令牌（支持轮换）。
   * 磁盘仅保存 token 的 SHA-256 哈希；明文仅在创建时返回一次，且可在已配对设备列表中独立吊销。
   */
  async createPluginToken(
    deviceName = 'Antigravity',
    remoteIp = '127.0.0.1',
  ): Promise<{ device: RemoteDeviceInfo; deviceToken: string }> {
    await this.init();
    const now = this.nowFn();
    const deviceToken = crypto.randomBytes(32).toString('hex');
    const cleanName = (deviceName || '外部智能体').trim().slice(0, 64) || '外部智能体';
    const record: StoredDeviceRecord = {
      id: `dev-${crypto.randomUUID()}`,
      name: cleanName,
      platform: 'plugin',
      tokenHash: sha256Hex(deviceToken),
      createdAt: now,
      expiresAt: now + DEVICE_TOKEN_TTL_MS,
      lastSeenAt: now,
      lastIp: remoteIp,
    };
    this.devices.push(record);
    await this.saveDevices();
    return {
      device: {
        id: record.id,
        name: record.name,
        platform: record.platform,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        lastSeenAt: record.lastSeenAt,
        lastIp: record.lastIp,
        online: false,
      },
      deviceToken,
    };
  }

  private recordPairFail(now: number): void {
    this.pairFailCount += 1;
    if (this.pairFailCount >= PAIR_MAX_FAILS) {
      this.pairLockedUntil = now + PAIR_LOCKOUT_MS;
      this.pairFailCount = 0;
    }
  }

  // ---- Bearer / Cookie 鉴权、滑动续期、轮换与吊销 ----

  async verifyBearerToken(token: string, remoteIp?: string): Promise<VerifyResult> {
    if (!token) return { ok: false, code: 'DEVICE_REVOKED' };
    const now = this.nowFn();
    const hash = sha256Hex(token.trim());

    let matched: StoredDeviceRecord | undefined;
    let usedGrace = false;

    for (const d of this.devices) {
      if (d.expiresAt <= now) continue;
      if (safeEqualHex(d.tokenHash, hash)) {
        matched = d;
        break;
      }
      if (d.graceTokenHash && d.graceUntil && d.graceUntil > now && safeEqualHex(d.graceTokenHash, hash)) {
        matched = d;
        usedGrace = true;
        break;
      }
    }

    if (!matched) {
      return { ok: false, code: 'DEVICE_REVOKED' };
    }

    // 主 Token 成功鉴权后清除旧宽限哈希
    let dirty = false;
    if (!usedGrace && matched.graceTokenHash) {
      delete matched.graceTokenHash;
      delete matched.graceUntil;
      dirty = true;
    }

    // 90 天滑动过期（仅当距上次写盘超过 1 小时或 IP 变化时才落盘，避免每次 RPC 写盘）
    const prevSeen = matched.lastSeenAt;
    matched.expiresAt = now + DEVICE_TOKEN_TTL_MS;
    matched.lastSeenAt = now;
    if (remoteIp && remoteIp !== matched.lastIp) {
      matched.lastIp = remoteIp;
      dirty = true;
    }
    if (dirty || now - prevSeen > 3600_000) {
      await this.saveDevices().catch(() => undefined);
    }
    return { ok: true, device: matched };
  }

  async rotateToken(
    currentToken: string,
    remoteIp?: string,
  ): Promise<{ deviceId: string; deviceToken: string; tokenExpiresAt: number }> {
    const res = await this.verifyBearerToken(currentToken, remoteIp);
    if (!res.ok) {
      throw new Error('DEVICE_REVOKED');
    }
    const now = this.nowFn();
    const newToken = crypto.randomBytes(32).toString('hex');
    const dev = res.device;
    // 为在途并发请求保留 30s 旧 Token 宽限期，新 Token 首次使用时立刻作废宽限
    dev.graceTokenHash = dev.tokenHash;
    dev.graceUntil = now + ROTATE_GRACE_MS;
    dev.tokenHash = sha256Hex(newToken);
    dev.expiresAt = now + DEVICE_TOKEN_TTL_MS;
    dev.lastSeenAt = now;
    await this.saveDevices();
    return { deviceId: dev.id, deviceToken: newToken, tokenExpiresAt: dev.expiresAt };
  }

  createSessionCookie(deviceId: string): { sid: string; expiresInSec: number } {
    const now = this.nowFn();
    const sid = crypto.randomBytes(32).toString('hex');
    this.activeCookies.set(sid, {
      deviceId,
      createdAt: now,
      expiresAt: now + SESSION_COOKIE_TTL_MS,
    });
    return { sid, expiresInSec: Math.floor(SESSION_COOKIE_TTL_MS / 1000) };
  }

  verifySessionCookie(sid: string, remoteIp?: string): VerifyResult {
    if (!sid) return { ok: false, code: 'SESSION_EXPIRED' };
    const sess = this.activeCookies.get(sid);
    const now = this.nowFn();
    if (!sess) return { ok: false, code: 'SESSION_EXPIRED' };
    if (sess.expiresAt <= now) {
      this.activeCookies.delete(sid);
      return { ok: false, code: 'SESSION_EXPIRED' };
    }
    const dev = this.devices.find((d) => d.id === sess.deviceId);
    if (!dev || dev.expiresAt <= now) {
      this.activeCookies.delete(sid);
      return { ok: false, code: 'DEVICE_REVOKED' };
    }
    dev.lastSeenAt = now;
    if (remoteIp) dev.lastIp = remoteIp;
    return { ok: true, device: dev };
  }

  clearAllCookies(): void {
    this.activeCookies.clear();
  }

  private clearCookiesForDevice(deviceId: string): void {
    for (const [sid, sess] of this.activeCookies) {
      if (sess.deviceId === deviceId) this.activeCookies.delete(sid);
    }
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== deviceId);
    this.clearCookiesForDevice(deviceId);
    if (this.devices.length !== before) {
      await this.saveDevices();
      return true;
    }
    return false;
  }

  async revokeAllDevices(): Promise<void> {
    this.devices = [];
    this.pairing = null;
    this.activeCookies.clear();
    await this.saveDevices();
  }
}
