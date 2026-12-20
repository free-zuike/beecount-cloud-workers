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

async function deriveKey(secret: string): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: encoder.encode('totp-encryption-salt'), iterations: 100000, hash: 'SHA-256' },
    keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

export async function encryptTotpSecret(plaintext: string, jwtSecret: string): Promise<string> {
  const key = await deriveKey(jwtSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(encrypted), iv.length);
  return btoa(String.fromCharCode(...combined));
}

export async function decryptTotpSecret(ciphertext: string, jwtSecret: string): Promise<string> {
  const key = await deriveKey(jwtSecret);
  const combined = Uint8Array.from(atob(ciphertext), c => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const encrypted = combined.slice(12);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted);
  return new TextDecoder().decode(decrypted);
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

/**
 * 生成 10 个恢复码
 * 格式：XXXX-XXXX-XXXX (3组4位数字)
 */
function generateRecoveryCodes(): string[] {
  const codes: string[] = [];
  for (let i = 0; i < 10; i++) {
    let code = '';
    for (let j = 0; j < 12; j++) {
      if (j > 0 && j % 4 === 0) code += '-';
      const randDigit = crypto.getRandomValues(new Uint8Array(1))[0] % 10;
      code += randDigit.toString();
    }
    codes.push(code);
  }
  return codes;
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
function buildOtpauthUri(secret: string, email: string): string {
  const totp = new OTPAuth.TOTP({ issuer: 'BeeCount', label: email, secret: OTPAuth.Secret.fromBase32(secret) });
  return totp.toString();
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
  if (!/^\d{6}$/.test(code)) return false;
  try {
    const totp = new OTPAuth.TOTP({ issuer: 'BeeCount', secret: OTPAuth.Secret.fromBase32(secret) });
    const delta = totp.validate({ token: code, window });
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
  device_id: z.string().optional(),
  device_name: z.string().optional().default('Unknown Device'),
  platform: z.string().optional().default('unknown'),
  app_version: z.string().optional(),
  os_version: z.string().optional(),
  device_model: z.string().optional(),
});

const TwoFADisableSchema = z.object({
  password: z.string(),
  code: z.string().min(6).max(8),
});

const TwoFARegenerateSchema = z.object({
  code: z.string().min(6).max(8),
});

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
  const jwtSecret = c.env.JWT_SECRET;
  const validationResult = await validateAccessToken(token, jwtSecret);
  if (!validationResult || !('userId' in validationResult)) {
    return httpError(c, 401, 'Invalid token');
  }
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
    enabled_at: user.totp_enabled_at,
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

  const qrUri = buildOtpauthUri(secret, user.email);

  return c.json({
    secret,
    qr_code_uri: qrUri,
    expires_in: 300,
  });
});

twoFactorRouter.post('/confirm', zValidator('json', TwoFAConfirmSchema), async (c) => {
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
    const codeHash = await sha256Hash(plainCode);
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

twoFactorRouter.post('/verify', zValidator('json', TwoFAVerifySchema), async (c) => {
  const clientIp = c.req.header('CF-Connecting-IP') || 'unknown';
  serverLogger.info('app', `[2FA-VERIFY] called from ${clientIp}`);
  if (await isRateLimitedDistributed(c.env.BEECOUNT_DO, '2fa-verify', clientIp, 60, 5)) {
    return httpError(c, 429, 'Too many 2FA verification attempts, please re-login.');
  }
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;
  const body = c.req.valid('json');
  // challenge_token 可能在请求体中，也可能在 Authorization header 中
  const authHeader = c.req.header('Authorization');
  const challenge_token = body.challenge_token
    || (authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined);
  const { code, method, device_id, device_name, platform, app_version, os_version, device_model } = body;
  const serverNow = nowUtc();

  if (!challenge_token) {
    // 对齐原版 schemas: challenge_token 必填 body 字段 → 422 验证 envelope
    return validationError(c, [{
      type: 'missing',
      loc: ['body', 'challenge_token'],
      msg: 'Field required',
      input: null,
    }]);
  }

  // 验证 challenge_token 签名 + 类型必须是 totp_challenge
  // （不能用 validateAccessToken——它只认 type=access，#16 加固后会误拒 challenge token）
  const challengeResult = await validateSignedToken(challenge_token, jwtSecret, 'totp_challenge');
  if (!challengeResult || 'expired' in challengeResult) {
    return httpError(c, 401, 'Invalid or expired challenge token.');
  }
  const userId = challengeResult.userId;
  // 对齐原版：继续 challenge token 里的 client_type claim
  let challengeClientType: string | undefined;
  try {
    const payload = JSON.parse(Buffer.from(challenge_token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;
    if (typeof payload.client_type === 'string') challengeClientType = payload.client_type;
  } catch { /* 旧 challenge 无 client_type 时保持不带 */ }

  const user = await db
    .prepare('SELECT id, is_enabled, totp_enabled, totp_secret_encrypted, email FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; is_enabled: number; totp_enabled: number; totp_secret_encrypted: string | null; email: string }>();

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
    const codeHash = await sha256Hash(code);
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

  // 生成真正的签名 JWT access token
  const tokenScopes = ['app_write'];
  const accessToken = await createAccessToken(user.id, jwtSecret, tokenScopes, 3600, 'access', challengeClientType);

  // 使用与 login 相同的 upsertDevice 逻辑，避免重复创建设备记录
  const resolvedDeviceId = await upsertDevice(
    db, user.id, device_id || randomUUID(), device_name || 'Unknown Device', platform || 'unknown',
    app_version, os_version, device_model, c.req.header('CF-Connecting-IP')
  );

  // 创建 refresh token + 清理旧 token 同事务原子写入（对齐原版单 commit）
  const refreshExpiresIn = 30 * 24 * 60 * 60;
  const refreshTokenValue = await createAccessToken(user.id, jwtSecret, tokenScopes, refreshExpiresIn, 'refresh', challengeClientType);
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
    user: { id: user.id, email: user.email, is_admin: Boolean((user as any).is_admin) },
    access_token: accessToken,
    refresh_token: refreshTokenValue,
    expires_in: 3600,
    device_id: resolvedDeviceId,
    scopes: tokenScopes,
  });
});

twoFactorRouter.post('/disable', zValidator('json', TwoFADisableSchema), async (c) => {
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

twoFactorRouter.post('/recovery-codes/regenerate', zValidator('json', TwoFARegenerateSchema), async (c) => {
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
    const codeHash = await sha256Hash(plainCode);
    await db
      .prepare('INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)')
      .bind(userId, codeHash, serverNow)
      .run();
  }

  return c.json({ recovery_codes: newCodes });
});

export default twoFactorRouter;
