/**
 * 2FA (TOTP) 路由模块 - 实现双因素认证接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /2fa 端点：
 * - GET  /2fa/status                      - 获取 2FA 状态
 * - POST /2fa/setup                       - 开启 2FA：生成 TOTP secret
 * - POST /2fa/confirm                    - 确认 2FA：验证 6 位码 + 生成恢复码
 * - POST /2fa/verify                      - 登录第二步：challenge_token + code → 真 token
 * - POST /2fa/disable                     - 关闭 2FA：验证密码 + TOTP
 * - POST /2fa/recovery-codes/regenerate  - 重新生成恢复码
 *
 * 安全说明：
 * - TOTP secret 使用 Base32 编码存储
 * - 恢复码使用 SHA256 哈希存储
 * - /verify 端点有速率限制：同一 IP + challenge 每分钟最多 5 次失败
 *
 * @module routes/two_factor
 */

import { toNaiveUtcIso } from '../lib/datetime';
import { Hono } from 'hono';
import { serverLogger } from '../lib/logger';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { validateAccessToken, validateSignedToken, createAccessToken, createRefreshToken, verifyPassword, sha256 } from '../auth';
import { upsertDevice } from '../lib/device-upsert';
import { isRateLimitedDistributed } from '../lib/rate-limit';

// ===========================
// 辅助函数
// ===========================

function nowUtc(): string {
  return new Date().toISOString();
}

import * as OTPAuth from 'otpauth';
import { httpError, validationError } from '../lib/http-error';

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function deriveFernetKeys(jwtSecret: string): Promise<{ hmacKey: CryptoKey; aesKey: CryptoKey }> {
  // 对齐上游 services/totp.py _derive_fernet_key：
  // Fernet key = urlsafe_b64(sha256(jwt_secret))，前 16 字节 HMAC，后 16 字节 AES-128-CBC。
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(jwtSecret));
  const raw = new Uint8Array(digest);
  const hmacKey = await crypto.subtle.importKey(
    'raw', raw.slice(0, 16), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']
  );
  const aesKey = await crypto.subtle.importKey(
    'raw', raw.slice(16, 32), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']
  );
  return { hmacKey, aesKey };
}

export async function encryptTotpSecret(plaintext: string, jwtSecret: string): Promise<string> {
  const { hmacKey, aesKey } = await deriveFernetKeys(jwtSecret);
  const now = Math.floor(Date.now() / 1000);
  const header = new Uint8Array(1 + 8 + 16);
  header[0] = 0x80;
  const dv = new DataView(header.buffer);
  dv.setUint32(1, Math.floor(now / 0x100000000));
  dv.setUint32(5, now >>> 0);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  header.set(iv, 9);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, aesKey, new TextEncoder().encode(plaintext))
  );
  const signed = new Uint8Array(header.length + encrypted.length);
  signed.set(header);
  signed.set(encrypted, header.length);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, signed));
  const token = new Uint8Array(signed.length + signature.length);
  token.set(signed);
  token.set(signature, signed.length);
  return base64UrlEncode(token);
}

async function decryptFernetToken(ciphertext: string, jwtSecret: string): Promise<string> {
  const token = base64UrlDecode(ciphertext);
  if (token.length < 73 || token[0] !== 0x80) {
    throw new Error('Invalid Fernet token');
  }
  const { hmacKey, aesKey } = await deriveFernetKeys(jwtSecret);
  const signed = token.slice(0, token.length - 32);
  const signature = token.slice(token.length - 32);
  const valid = await crypto.subtle.verify('HMAC', hmacKey, signature, signed);
  if (!valid) throw new Error('Invalid Fernet token signature');
  const iv = signed.slice(9, 25);
  const body = signed.slice(25);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, body);
  return new TextDecoder().decode(decrypted);
}

// 旧版本本地实现（AES-GCM/PBKDF2）生成的密文，保留读取兼容。
async function decryptLegacyGcmToken(ciphertext: string, jwtSecret: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(jwtSecret), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: encoder.encode('totp-encryption-salt'), iterations: 100000, hash: 'SHA-256' },
    keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  const combined = Uint8Array.from(atob(ciphertext), c => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const encrypted = combined.slice(12);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted);
  return new TextDecoder().decode(decrypted);
}

export async function decryptTotpSecret(ciphertext: string, jwtSecret: string): Promise<string> {
  try {
    return await decryptFernetToken(ciphertext, jwtSecret);
  } catch (fernetError) {
    try {
      return await decryptLegacyGcmToken(ciphertext, jwtSecret);
    } catch {
      throw fernetError;
    }
  }
}

/** 获取解密后的 TOTP secret — 兼容旧明文和新加密格式 */
async function getDecryptedTotpSecret(encrypted: string, jwtSecret: string): Promise<string> {
  // 尝试解密；如果失败说明是旧明文格式，直接返回
  try {
    return await decryptTotpSecret(encrypted, jwtSecret);
  } catch {
    return encrypted;
  }
}

/**
 * 生成随机 TOTP secret (Base32 编码)
 */
function generateTotpSecret(): string {
  const totp = new OTPAuth.TOTP({ issuer: 'BeeCount', algorithm: 'SHA1', digits: 6, period: 30 });
  return totp.secret.base32;
}

/** 生成 10 个恢复码（对齐上游 totp.py：5 字节 base32 小写，xxxx-xxxx）。 */
function generateRecoveryCodes(): string[] {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const codes: string[] = [];
  for (let i = 0; i < 10; i++) {
    const raw = crypto.getRandomValues(new Uint8Array(5));
    let bits = 0;
    let value = 0;
    let out = '';
    for (const byte of raw) {
      value = (value << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        out += alphabet[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    codes.push(`${out.slice(0, 4)}-${out.slice(4, 8)}`);
  }
  return codes;
}

/** 对齐上游 _normalize_recovery_code：strip/lower/去 '-' 和空格后 hash。 */
function normalizeRecoveryCode(code: string): string {
  return code.trim().toLowerCase().replace(/-/g, '').replace(/ /g, '');
}

/**
 * SHA256 哈希
 */
async function sha256Hash(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = new Uint8Array(hashBuffer);
  return Array.from(hashArray)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * 生成 TOTP URI (用于二维码)
 */
function pyQuote(value: string, safe = ''): string {
  let out = '';
  for (const ch of value) {
    if (/^[A-Za-z0-9_.~-]$/.test(ch) || safe.includes(ch)) {
      out += ch;
    } else {
      for (const b of new TextEncoder().encode(ch)) {
        out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
      }
    }
  }
  return out;
}

function buildOtpauthUri(secret: string, email: string, issuerName = 'BeeCount', imageUrl = ''): string {
  const issuer = pyQuote(issuerName || 'BeeCount');
  const label = pyQuote(`${issuerName || 'BeeCount'}:${email}`);
  const params = [
    `secret=${secret}`,
    `issuer=${issuer}`,
    'algorithm=SHA1',
    'digits=6',
    'period=30',
  ];
  const image = (imageUrl || '').trim();
  if (image) params.push(`image=${pyQuote(image, ':/?&=._-')}`);
  return `otpauth://totp/${label}?${params.join('&')}`;
}

/**
 * 实现 RFC 6238 TOTP 算法
 * 
 * @param secret - Base32 编码的 TOTP secret
 * @param code - 6 位验证码
 * @param window - 允许的时间窗口（前后各 window 个步长）
 * @returns 是否验证通过
 */
async function verifyTotpCode(secret: string, code: string, window: number = 1): Promise<boolean> {
  if (!secret) return false;
  const cleaned = (code || '').trim().replace(/ /g, '');
  if (!/^\d{6}$/.test(cleaned)) return false;
  try {
    const totp = new OTPAuth.TOTP({ issuer: 'BeeCount', secret: OTPAuth.Secret.fromBase32(secret) });
    const delta = totp.validate({ token: cleaned, window });
    return delta !== null;
  } catch {
    return false;
  }
}

// ===========================
// Schema 定义
// ===========================

const TwoFAConfirmSchema = z.object({
  code: z.string().min(6).max(8),
});

const TwoFAVerifySchema = z.object({
  challenge_token: z.string(),
  code: z.string(),
  method: z.enum(['totp', 'recovery_code']).default('totp'),
  device_id: z.string().nullable().optional(),
  device_name: z.string().nullable().optional(),
  platform: z.string().nullable().optional(),
  app_version: z.string().nullable().optional(),
  os_version: z.string().nullable().optional(),
  device_model: z.string().nullable().optional(),
  client_type: z.enum(['app', 'web']).default('app'),
});

const TwoFADisableSchema = z.object({
  password: z.string(),
  code: z.string(),
});

const TwoFARegenerateSchema = z.object({
  code: z.string(),
});

function twoFAJsonValidator<T extends z.ZodTypeAny>(schema: T) {
  return zValidator('json', schema, (result, c) => {
    if (result.success) return;
    return validationError(c, result.error.issues.map(issue => ({
      type: 'value_error',
      loc: ['body', ...issue.path.map(p => String(p))],
      msg: issue.message,
    })));
  });
}

/** 导出 2FA 写请求 schema 供契约差分测试内省（与上游 pydantic 模型比对必填性/类型）。 */
export const twoFactorRequestSchemas = {
  confirm: TwoFAConfirmSchema,
  verify: TwoFAVerifySchema,
  disable: TwoFADisableSchema,
  regenerate: TwoFARegenerateSchema,
};

// ===========================
// 路由定义
// ===========================

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  BEECOUNT_DO?: DurableObjectNamespace;
};

type Variables = {
  userId: string;
};

const twoFactorRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// 2FA 路由挂载在 authRouter 下，auth 中间件不会运行，需要手动验证 JWT
// /verify 使用 body 中的 challenge_token 认证，不需要 Bearer token
twoFactorRouter.use('*', async (c, next) => {
  // /verify 使用 body 中的 challenge_token 认证，跳过 Bearer token 检查
  if (c.req.path.endsWith('/verify')) return next();

  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return httpError(c, 401, 'Not authenticated');
  }
  const token = authHeader.slice(7);
  if (token.startsWith('bcmcp_')) {
    return httpError(c, 403, 'PAT can only be used for MCP endpoints');
  }
  const jwtSecret = c.env.JWT_SECRET;
  const validationResult = await validateAccessToken(token, jwtSecret);
  if (!validationResult || !('userId' in validationResult)) {
    return httpError(c, 401, 'Invalid token');
  }
  const authUser = await c.env.DB
    .prepare('SELECT id, is_enabled FROM users WHERE id = ?')
    .bind(validationResult.userId)
    .first<{ id: string; is_enabled: number }>();
  if (!authUser) return httpError(c, 401, 'User not found');
  if (!authUser.is_enabled) return httpError(c, 403, 'User disabled');
  c.set('userId', validationResult.userId);
  return next();
});

twoFactorRouter.get('/status', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  
  serverLogger.info('src.routers.auth', '[2FA] Status request - userId:', userId);

  if (!userId) {
    serverLogger.info('src.routers.auth', '[2FA] No userId found in context');
    return httpError(c, 401, 'Invalid token');
  }

  const user = await db
    .prepare('SELECT totp_enabled, totp_enabled_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{ totp_enabled: number; totp_enabled_at: string | null }>();

  serverLogger.info('src.routers.auth', '[2FA] User query result:', user);

  if (!user) {
    return httpError(c, 404, 'User not found');
  }

  return c.json({
    enabled: Boolean(user.totp_enabled),
    enabled_at: toNaiveUtcIso(user.totp_enabled_at) ?? null,
  });
});

twoFactorRouter.post('/setup', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;

  const user = await db
    .prepare('SELECT totp_enabled, email FROM users WHERE id = ?')
    .bind(userId)
    .first<{ totp_enabled: number; email: string }>();

  if (!user) {
    return httpError(c, 404, 'User not found');
  }

  if (user.totp_enabled) {
    return httpError(c, 409, '2FA already enabled. Disable first to re-setup.');
  }

  const secret = generateTotpSecret();

  // 与原版对齐：加密存储 TOTP secret
  const encryptedSecret = await encryptTotpSecret(secret, jwtSecret);
  await db
    .prepare('UPDATE users SET totp_secret_encrypted = ?, totp_enabled = 0, totp_enabled_at = NULL WHERE id = ?')
    .bind(encryptedSecret, userId)
    .run();

  const issuerName = String((c.env as Record<string, unknown>).TOTP_ISSUER_NAME ?? 'BeeCount');
  const imageUrl = String((c.env as Record<string, unknown>).TOTP_IMAGE_URL ?? '');
  const qrUri = buildOtpauthUri(secret, user.email, issuerName, imageUrl);

  return c.json({
    secret,
    qr_code_uri: qrUri,
    expires_in: 300,
  });
});

twoFactorRouter.post('/confirm', twoFAJsonValidator(TwoFAConfirmSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;
  const { code } = c.req.valid('json');
  const serverNow = nowUtc();

  const user = await db
    .prepare('SELECT totp_enabled, totp_secret_encrypted FROM users WHERE id = ?')
    .bind(userId)
    .first<{ totp_enabled: number; totp_secret_encrypted: string | null }>();

  if (!user) {
    return httpError(c, 404, 'User not found');
  }

  if (user.totp_enabled) {
    return httpError(c, 409, '2FA already enabled.');
  }

  if (!user.totp_secret_encrypted) {
    return httpError(c, 400, 'No pending 2FA setup. Call /2fa/setup first.');
  }

  const decryptedSecret = await getDecryptedTotpSecret(user.totp_secret_encrypted, jwtSecret);
  const isValid = await verifyTotpCode(decryptedSecret, code);
  serverLogger.info('src.routers.auth', '[2FA] confirm: isValid=', isValid, 'server_ts=', Math.floor(Date.now() / 1000));
  if (!isValid) {
    return httpError(c, 400, 'Invalid TOTP code.');
  }

  await db
    .prepare('UPDATE users SET totp_enabled = 1, totp_enabled_at = ? WHERE id = ?')
    .bind(serverNow, userId)
    .run();

  const recoveryCodes = generateRecoveryCodes();

  await db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(userId).run();

  for (const plainCode of recoveryCodes) {
    const codeHash = await sha256Hash(normalizeRecoveryCode(plainCode));
    await db
      .prepare('INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)')
      .bind(userId, codeHash, serverNow)
      .run();
  }

  return c.json({
    enabled: true,
    recovery_codes: recoveryCodes,
  });
});

twoFactorRouter.post('/verify', twoFAJsonValidator(TwoFAVerifySchema), async (c) => {
  const clientIp = c.req.header('CF-Connecting-IP') || 'unknown';
  serverLogger.info('app', `[2FA-VERIFY] called from ${clientIp}`);
  const body = c.req.valid('json');
  const challenge_token = body.challenge_token;
  if (await isRateLimitedDistributed(c.env.BEECOUNT_DO, '2fa-verify', `${clientIp}:${challenge_token.slice(-32)}`, 60, 5)) {
    return httpError(c, 429, 'Too many 2FA verification attempts, please re-login.');
  }
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;
  const { code, method, device_id, device_name, platform, app_version, os_version, device_model } = body;
  const serverNow = nowUtc();

  // 验证 challenge_token 签名 + 类型必须是 totp_challenge
  // （不能用 validateAccessToken——它只认 type=access，#16 加固后会误拒 challenge token）
  const challengeResult = await validateSignedToken(challenge_token, jwtSecret, 'totp_challenge');
  if (!challengeResult || 'expired' in challengeResult || !('userId' in challengeResult)) {
    return httpError(c, 401, 'Invalid or expired challenge token.');
  }
  const userId = challengeResult.userId;

  const user = await db
    .prepare('SELECT id, is_enabled, is_admin, totp_enabled, totp_secret_encrypted, email FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; is_enabled: number; is_admin: number; totp_enabled: number; totp_secret_encrypted: string | null; email: string }>();

  if (!user) {
    return httpError(c, 401, 'User not found');
  }

  if (!user.is_enabled) {
    return httpError(c, 403, 'User disabled');
  }

  if (!user.totp_enabled || !user.totp_secret_encrypted) {
    return httpError(c, 400, '2FA not enabled for this account.');
  }

  let isValid = false;

  if (method === 'totp') {
    const decryptedSecret = await getDecryptedTotpSecret(user.totp_secret_encrypted, jwtSecret);
    isValid = await verifyTotpCode(decryptedSecret, code);
  } else if (method === 'recovery_code') {
    const codeHash = await sha256Hash(normalizeRecoveryCode(code));
    const recoveryCodes = await db
      .prepare('SELECT id, code_hash FROM recovery_codes WHERE user_id = ? AND used_at IS NULL')
      .bind(userId)
      .all<{ id: number; code_hash: string }>();

    for (const rc of recoveryCodes.results) {
      // 恒定时比较：两个 hex 字符串，逐字符 XOR 累积防时序攻击
      const a = rc.code_hash;
      const b = codeHash;
      let same = a.length === b.length;
      if (same) {
        for (let i = 0; i < a.length; i++) {
          if (a.charCodeAt(i) !== b.charCodeAt(i)) same = false;
        }
      }
      if (same) {
        isValid = true;
        await db.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ?').bind(serverNow, rc.id).run();
        break;
      }
    }
  }

  if (!isValid) {
    return httpError(c, 401, 'Invalid 2FA code.');
  }

  // 生成真正的签名 JWT access token（对齐上游 verify 使用请求体 client_type）
  const clientType = body.client_type ?? 'app';
  const tokenScopes = clientType === 'web'
    ? ['web_read', 'web_write', 'ops_write']
    : ['app_write'];
  const accessToken = await createAccessToken(user.id, jwtSecret, tokenScopes, 3600, 'access', clientType);

  // 使用与 login 相同的 upsertDevice 逻辑，避免重复创建设备记录
  const resolvedDeviceId = await upsertDevice(
    db, user.id, device_id || randomUUID(), device_name, platform,
    app_version ?? undefined, os_version ?? undefined, device_model ?? undefined, c.req.header('CF-Connecting-IP')
  );

  // 创建 refresh token + 清理旧 token 同事务原子写入（对齐原版单 commit）
  const refreshExpiresIn = 30 * 24 * 60 * 60;
  const refreshTokenValue = await createAccessToken(user.id, jwtSecret, tokenScopes, refreshExpiresIn, 'refresh', clientType);
  const refreshTokenHash = Array.from(new Uint8Array(await sha256(new TextEncoder().encode(refreshTokenValue)))).map(b => b.toString(16).padStart(2, '0')).join('');
  const refreshExpiresAt = new Date(Date.now() + refreshExpiresIn * 1000);
  const refreshTokenId = randomUUID();

  await db.batch([
    db.prepare(
      `INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(refreshTokenId, user.id, resolvedDeviceId, refreshTokenHash, refreshExpiresAt.toISOString()),
    db.prepare(
      "DELETE FROM refresh_tokens WHERE user_id = ? AND device_id = ? AND (revoked_at IS NOT NULL OR expires_at < datetime('now'))"
    ).bind(user.id, resolvedDeviceId),
  ]);

  return c.json({
    requires_2fa: false,
    user: { id: user.id, email: user.email, is_admin: Boolean(user.is_admin) },
    access_token: accessToken,
    refresh_token: refreshTokenValue,
    expires_in: 3600,
    device_id: resolvedDeviceId,
    scopes: tokenScopes,
    challenge_token: null,
    available_methods: [],
  });
});

twoFactorRouter.post('/disable', twoFAJsonValidator(TwoFADisableSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;
  const { password, code } = c.req.valid('json');
  const serverNow = nowUtc();

  const user = await db
    .prepare('SELECT password_hash, totp_enabled, totp_secret_encrypted FROM users WHERE id = ?')
    .bind(userId)
    .first<{ password_hash: string; totp_enabled: number; totp_secret_encrypted: string | null }>();

  if (!user) {
    return httpError(c, 401, 'User not found');
  }

  if (!user.totp_enabled) {
    return httpError(c, 400, '2FA not enabled.');
  }

  const passwordValid = await verifyPassword(user.password_hash, password);
  if (!passwordValid) {
    return httpError(c, 401, 'Invalid password.');
  }

  if (!user.totp_secret_encrypted) {
    return httpError(c, 400, 'Invalid TOTP code.');
  }

  const decryptedSecret = await getDecryptedTotpSecret(user.totp_secret_encrypted, jwtSecret);
  const isValid = await verifyTotpCode(decryptedSecret, code);
  if (!isValid) {
    return httpError(c, 400, 'Invalid TOTP code.');
  }

  await db
    .prepare('UPDATE users SET totp_secret_encrypted = NULL, totp_enabled = 0, totp_enabled_at = NULL WHERE id = ?')
    .bind(userId)
    .run();

  await db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(userId).run();

  return c.json({ disabled: true });
});

twoFactorRouter.post('/recovery-codes/regenerate', twoFAJsonValidator(TwoFARegenerateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;
  const { code } = c.req.valid('json');
  const serverNow = nowUtc();

  const user = await db
    .prepare('SELECT totp_enabled, totp_secret_encrypted FROM users WHERE id = ?')
    .bind(userId)
    .first<{ totp_enabled: number; totp_secret_encrypted: string | null }>();

  if (!user) {
    return httpError(c, 401, 'User not found');
  }

  if (!user.totp_enabled || !user.totp_secret_encrypted) {
    return httpError(c, 400, '2FA not enabled.');
  }

  const decryptedSecret = await getDecryptedTotpSecret(user.totp_secret_encrypted, jwtSecret);
  const isValid = await verifyTotpCode(decryptedSecret, code);
  if (!isValid) {
    return httpError(c, 400, 'Invalid TOTP code.');
  }

  await db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(userId).run();

  const newCodes = generateRecoveryCodes();

  for (const plainCode of newCodes) {
    const codeHash = await sha256Hash(normalizeRecoveryCode(plainCode));
    await db
      .prepare('INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)')
      .bind(userId, codeHash, serverNow)
      .run();
  }

  return c.json({ recovery_codes: newCodes });
});

export default twoFactorRouter;
