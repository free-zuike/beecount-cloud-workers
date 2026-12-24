import { Hono } from 'hono';
import { serverLogger } from '../lib/logger';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { upsertDevice } from '../lib/device-upsert';

interface DefaultCategory {
  name: string;
  kind: 'expense' | 'income';
  level: number;
  sort_order: number;
  icon: string;
  children?: Array<{
    name: string;
    icon: string;
  }>;
}

const DEFAULT_CATEGORIES: DefaultCategory[] = [
  // 支出分类
  { name: '餐饮', kind: 'expense', level: 1, sort_order: 1, icon: '🍜', children: [
    { name: '一日三餐', icon: '🍚' },
    { name: '零食', icon: '🍪' },
    { name: '外卖', icon: '🛵' },
    { name: '聚餐', icon: '🍻' },
  ]},
  { name: '购物', kind: 'expense', level: 1, sort_order: 2, icon: '🛒', children: [
    { name: '日用品', icon: '🧴' },
    { name: '服装', icon: '👕' },
    { name: '数码', icon: '📱' },
    { name: '美妆', icon: '💄' },
  ]},
  { name: '交通', kind: 'expense', level: 1, sort_order: 3, icon: '🚗', children: [
    { name: '公交', icon: '🚌' },
    { name: '地铁', icon: '🚇' },
    { name: '打车', icon: '🚕' },
    { name: '加油', icon: '⛽' },
    { name: '停车', icon: '🅿️' },
  ]},
  { name: '居住', kind: 'expense', level: 1, sort_order: 4, icon: '🏠', children: [
    { name: '房租', icon: '🏦' },
    { name: '水电', icon: '💡' },
    { name: '物业', icon: '🏢' },
  ]},
  { name: '通讯', kind: 'expense', level: 1, sort_order: 5, icon: '📱', children: [
    { name: '话费', icon: '📞' },
    { name: '流量', icon: '📶' },
  ]},
  { name: '娱乐', kind: 'expense', level: 1, sort_order: 6, icon: '🎮', children: [
    { name: '电影', icon: '🎬' },
    { name: '音乐', icon: '🎵' },
    { name: '游戏', icon: '🎮' },
    { name: '旅游', icon: '✈️' },
  ]},
  { name: '医疗', kind: 'expense', level: 1, sort_order: 7, icon: '🏥', children: [
    { name: '门诊', icon: '🩺' },
    { name: '买药', icon: '💊' },
  ]},
  { name: '教育', kind: 'expense', level: 1, sort_order: 8, icon: '📚', children: [
    { name: '培训', icon: '🎓' },
    { name: '书籍', icon: '📖' },
  ]},
  { name: '金融', kind: 'expense', level: 1, sort_order: 9, icon: '💰', children: [
    { name: '手续费', icon: '💳' },
    { name: '利息', icon: '📊' },
  ]},
  { name: '保险', kind: 'expense', level: 1, sort_order: 10, icon: '🏛️', children: [
    { name: '医保', icon: '🏥' },
    { name: '车险', icon: '🚗' },
  ]},
  { name: '其他支出', kind: 'expense', level: 1, sort_order: 11, icon: '📦', children: [
    { name: '其他', icon: '❓' },
  ]},
  // 收入分类
  { name: '工资', kind: 'income', level: 1, sort_order: 21, icon: '💵', children: [
    { name: '基本工资', icon: '💰' },
    { name: '加班费', icon: '⏰' },
    { name: '补贴', icon: '🎁' },
  ]},
  { name: '奖金', kind: 'income', level: 1, sort_order: 22, icon: '🏆', children: [
    { name: '年终奖', icon: '🎊' },
    { name: '绩效', icon: '📈' },
  ]},
  { name: '投资', kind: 'income', level: 1, sort_order: 23, icon: '📈', children: [
    { name: '股票', icon: '📉' },
    { name: '基金', icon: '📊' },
    { name: '利息', icon: '💵' },
  ]},
  { name: '理财', kind: 'income', level: 1, sort_order: 24, icon: '💎', children: [
    { name: '理财收益', icon: '💰' },
  ]},
  { name: '兼职', kind: 'income', level: 1, sort_order: 25, icon: '💼', children: [
    { name: '外快', icon: '💵' },
  ]},
  { name: '礼金', kind: 'income', level: 1, sort_order: 26, icon: '🎁', children: [
    { name: '红包', icon: '🧧' },
    { name: '礼物', icon: '🎀' },
  ]},
  { name: '其他收入', kind: 'income', level: 1, sort_order: 27, icon: '💴', children: [
    { name: '其他', icon: '❓' },
  ]},
];
import { hashPassword, verifyPassword, createAccessToken, createRefreshToken, validateAccessToken, decodeRefreshToken, revokeRefreshToken, sha256 } from '../auth';
import { isRateLimitedDistributed } from '../lib/rate-limit';
import twoFactorRouter from './two_factor';
import { httpError } from '../lib/http-error';
import { envBool } from '../lib/env';

function nowUtc(): string { return new Date().toISOString(); }

// 对齐上游 routers/auth.py _resolve_scopes:web 客户端拿 read/write/ops 三件套,
// app 客户端只拿 app_write(guardrail:app token 不能访问 read/write/devices 常规 API)。
function resolveScopes(clientType?: string): string[] {
  if (clientType === 'web') {
    return ['web_read', 'web_write', 'ops_write'];
  }
  return ['app_write'];
}

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  REGISTRATION_ENABLED?: string;
  BEECOUNT_DO?: DurableObjectNamespace;
};

const NormalizedEmailSchema = z.string()
  .transform(v => v.trim().toLowerCase())
  .superRefine((v, ctx) => {
    if (!v.includes('@') || !(v.split('@').pop() || '').includes('.')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Value error, Invalid email format' });
    }
  });

function authJsonValidator<T extends z.ZodTypeAny>(schema: T) {
  return zValidator('json', schema, (result, c) => {
    if (result.success) return;
    return c.json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        request_id: c.req.header('cf-ray') || '',
      },
      detail: 'Request validation failed',
      validation: result.error.issues.map(i => ({
        loc: ['body', ...i.path.map(p => String(p))],
        msg: i.message,
        type: i.code,
      })),
    }, 422);
  });
}

const AuthDeviceFields = {
  device_id: z.string().nullable().optional(),
  device_name: z.string().nullable().optional(),
  platform: z.string().nullable().optional(),
  app_version: z.string().nullable().optional(),
  os_version: z.string().nullable().optional(),
  device_model: z.string().nullable().optional(),
  client_type: z.enum(['app', 'web']).default('app'),
};

const authRouter = new Hono<{ Bindings: Bindings; Variables: { userId: string } }>();

// Register
authRouter.post('/register', zValidator('json', z.object({
  email: NormalizedEmailSchema,
  password: z.string().min(6),
  ...AuthDeviceFields,
}), (result, c) => {
  // 校验失败返回 422 + VALIDATION_ERROR 格式(对齐原版 Pydantic 空 email/弱密码 → 422)
  if (result.success) return;
  return c.json({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      request_id: c.req.header('cf-ray') || '',
    },
    detail: 'Request validation failed',
    validation: result.error.issues.map(i => ({
      loc: ['body', ...i.path.map(p => String(p))],
      msg: i.message,
      type: i.code,
    })),
  }, 422);
}), async (c) => {
  // 检查注册是否启用（对齐上游：先判注册开关，再做 rate limit）
  // 对齐上游 config.Settings.registration_enabled：自托管默认关闭，需显式开启
  if (!envBool(c.env.REGISTRATION_ENABLED, false)) {
    return httpError(c, 403, 'Registration disabled');
  }
  const clientIp = c.req.header('CF-Connecting-IP') || 'unknown';
  if (await isRateLimitedDistributed(c.env.BEECOUNT_DO, 'register', clientIp)) {
    return httpError(c, 429, 'Too many requests');
  }

  const db = c.env.DB;

  const { email: rawEmail, password, device_id: deviceId, device_name: deviceName, platform, client_type: clientType, app_version: appVersion, os_version: osVersion, device_model: deviceModel } = c.req.valid('json');
  const email = rawEmail.trim().toLowerCase();
  const resolvedDeviceId = deviceId || randomUUID();
  const jwtSecret = c.env.JWT_SECRET;
  const tokenScopes = resolveScopes(clientType);

  const existingUser = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existingUser) {
    return httpError(c, 409, 'Email already exists');
  }

  const userId = randomUUID();
  const passwordHash = await hashPassword(password);

  // 注册是全新 user：先只解析 device_id 是否已被别的用户占用，然后把
  // user/profile/device/refresh-token 一次性提交，避免中途失败留下半注册账户。
  let finalDeviceId = resolvedDeviceId;
  const deviceCollision = await db.prepare('SELECT id FROM devices WHERE id = ?')
    .bind(finalDeviceId).first<{ id: string }>();
  if (deviceCollision) finalDeviceId = randomUUID();

  const accessToken = await createAccessToken(userId, jwtSecret, tokenScopes, 3600, 'access', clientType);

  // 创建 refresh token（JWT + hash 在 batch 外计算，INSERT 与 users/profiles 同事务）
  const refreshExpiresIn = 30 * 24 * 60 * 60;
  const refreshTokenValue = await createAccessToken(userId, jwtSecret, tokenScopes, refreshExpiresIn, 'refresh', clientType);
  const refreshTokenHash = Array.from(new Uint8Array(await sha256(new TextEncoder().encode(refreshTokenValue)))).map(b => b.toString(16).padStart(2, '0')).join('');
  const refreshExpiresAt = new Date(Date.now() + refreshExpiresIn * 1000);
  const refreshTokenId = randomUUID();

  // 全部注册状态一次事务落库。device 对 users 有 FK，batch 内按顺序执行。
  const now = nowUtc();
  await db.batch([
    db.prepare(
      `INSERT INTO users (id, email, password_hash, is_admin, is_enabled)
       VALUES (?, ?, ?, 0, 1)`
    ).bind(userId, email, passwordHash),
    db.prepare(
      `INSERT INTO devices (id, user_id, name, platform, app_version, os_version, device_model, last_ip, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(finalDeviceId, userId, deviceName || 'Unknown Device', platform || 'unknown', appVersion || null, osVersion || null, deviceModel || null, c.req.header('CF-Connecting-IP') || null, now),
    db.prepare(
      `INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(refreshTokenId, userId, finalDeviceId, refreshTokenHash, refreshExpiresAt.toISOString()),
  ]);

  // 不在注册时创建默认账本和分类 — 由 mobile push 时自动创建
  // 避免注册产生 124+ 次 DB 写入，以及 external_id 不匹配导致双账本

  return c.json({
    user: { id: userId, email, is_admin: false },
    access_token: accessToken,
    refresh_token: refreshTokenValue,
    expires_in: 3600,
    device_id: finalDeviceId,
    scopes: tokenScopes,
  });
});

// Login
authRouter.post('/login', zValidator('json', z.object({
  email: NormalizedEmailSchema,
  password: z.string(),
  ...AuthDeviceFields,
}), (result, c) => {
  // 校验失败返回 422 + VALIDATION_ERROR 格式(对齐原版 Pydantic 空 email → 422)
  if (result.success) return;
  return c.json({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      request_id: c.req.header('cf-ray') || '',
    },
    detail: 'Request validation failed',
    validation: result.error.issues.map(i => ({
      loc: ['body', ...i.path.map(p => String(p))],
      msg: i.message,
      type: i.code,
    })),
  }, 422);
}), async (c) => {
  const clientIp = c.req.header('CF-Connecting-IP') || 'unknown';
  if (await isRateLimitedDistributed(c.env.BEECOUNT_DO, 'login', clientIp)) {
    return httpError(c, 429, 'Too many requests');
  }
  const { email: rawEmail, password, device_id: deviceId, device_name: deviceName, platform, client_type: clientType, app_version: appVersion, os_version: osVersion, device_model: deviceModel } = c.req.valid('json');
  const email = rawEmail.trim().toLowerCase();
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;
  const tokenScopes = resolveScopes(clientType);

  const user = await db.prepare('SELECT id, email, password_hash, is_enabled, is_admin, totp_enabled FROM users WHERE email = ?').bind(email).first<{ id: string, email: string, password_hash: string, is_enabled: number, is_admin: number, totp_enabled: number }>();
  if (!user) {
    return httpError(c, 401, 'Invalid credentials');
  }

  const passwordValid = await verifyPassword(user.password_hash, password);
  if (!passwordValid) {
    return httpError(c, 401, 'Invalid credentials');
  }

  if (!user.is_enabled) {
    return httpError(c, 403, 'User disabled');
  }

  if (user.totp_enabled) {
    // 与原版对齐：2FA challenge 时不创建设备，仅在 /2fa/verify 时创建
    const challengeToken = await createAccessToken(user.id, jwtSecret, [], 300, 'totp_challenge', clientType);
    return c.json({
      requires_2fa: true,
      user: null,
      access_token: null,
      refresh_token: null,
      expires_in: null,
      device_id: null,
      scopes: [],
      challenge_token: challengeToken,
      available_methods: ['totp', 'recovery_code'],
    });
  }

  // Create or update device（使用 upsert 处理跨用户冲突）
  const resolvedDeviceId = await upsertDevice(
    db, user.id, deviceId || randomUUID(), deviceName, platform,
    appVersion ?? undefined, osVersion ?? undefined, deviceModel ?? undefined, c.req.header('CF-Connecting-IP') || null
  );

  const accessToken = await createAccessToken(user.id, jwtSecret, tokenScopes, 3600, 'access', clientType);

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

  // 返回符合蜜蜂记账 APP 期望的格式
  return c.json({
    requires_2fa: false,
    available_methods: [],
    user: {
      id: user.id,
      email: user.email || null,
      is_admin: Boolean((user as any).is_admin),
    },
    access_token: accessToken,
    refresh_token: refreshTokenValue,
    expires_in: 3600,
    device_id: resolvedDeviceId,
    scopes: tokenScopes,
    challenge_token: null,
  });
});

// Refresh token
authRouter.post('/refresh', authJsonValidator(z.object({
  refresh_token: z.string()
})), async (c) => {
  const { refresh_token: refreshToken } = c.req.valid('json');
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;

  serverLogger.info('src.routers.auth', '[REFRESH] request received');

  try {
    const decoded = await decodeRefreshToken(refreshToken, db, jwtSecret);
    if (!decoded.valid) {
      serverLogger.info('src.routers.auth', `[REFRESH] FAILED: ${decoded.reason}`);
      return httpError(c, 401, decoded.reason);
    }

    const { userId: tokenUserId, deviceId } = decoded;
    const tokenScopes = decoded.scopes;
    const refreshedClientType = decoded.clientType ?? 'app';
    let resolvedDeviceId = deviceId || randomUUID();
    serverLogger.info('src.routers.auth', `[REFRESH] OK: user=${tokenUserId} device=${resolvedDeviceId}`);

    // 与原版对齐：从 JWT claims 获取 user_id（不信任 DB）
    const user = await db.prepare('SELECT id, email, is_admin, is_enabled FROM users WHERE id = ?').bind(tokenUserId).first<{ id: string; email: string; is_admin: number; is_enabled: number }>();
    if (!user) {
      return httpError(c, 401, 'User not found');
    }
    if (!user.is_enabled) {
      return httpError(c, 403, 'User disabled');
    }

    // 与原版对齐：检查设备状态 + 更新 last_seen_at
    const clientIp = c.req.header('CF-Connecting-IP');
    const refreshStmts: any[] = [];
    const device = await db
      .prepare('SELECT id, revoked_at FROM devices WHERE id = ? AND user_id = ?')
      .bind(resolvedDeviceId, tokenUserId)
      .first<{ id: string; revoked_at: string | null }>();
    if (device) {
      if (device.revoked_at) {
        return httpError(c, 401, 'Device revoked');
      }
      refreshStmts.push(
        db.prepare('UPDATE devices SET last_seen_at = ?, last_ip = COALESCE(?, last_ip) WHERE id = ?')
          .bind(nowUtc(), clientIp ?? null, resolvedDeviceId),
      );
    } else {
      // 设备不存在时创建（与原版对齐，单条写入，保持 batch 外）
      resolvedDeviceId = await upsertDevice(
        db, tokenUserId, resolvedDeviceId, 'Unknown Device', 'unknown',
        undefined, undefined, undefined, clientIp ?? null,
      );
    }

    const tokenScopesFinal = tokenScopes && tokenScopes.length > 0
      ? tokenScopes
      : resolveScopes(refreshedClientType);

    const accessToken = await createAccessToken(tokenUserId, jwtSecret, tokenScopesFinal, 3600, 'access', refreshedClientType);

    // 创建新 refresh token + 吊销旧 token（同事务原子写入，对齐原版单 commit）
    const refreshExpiresIn = 30 * 24 * 60 * 60;
    const newRefreshTokenValue = await createAccessToken(tokenUserId, jwtSecret, tokenScopesFinal, refreshExpiresIn, 'refresh', refreshedClientType);
    const newRefreshTokenHash = Array.from(new Uint8Array(await sha256(new TextEncoder().encode(newRefreshTokenValue)))).map(b => b.toString(16).padStart(2, '0')).join('');
    const refreshExpiresAt = new Date(Date.now() + refreshExpiresIn * 1000);
    const newRefreshTokenId = randomUUID();
    const oldRefreshTokenHash = Array.from(new Uint8Array(await sha256(new TextEncoder().encode(refreshToken)))).map(b => b.toString(16).padStart(2, '0')).join('');
    const nowIso = nowUtc();

    refreshStmts.push(
      db.prepare(
        `INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(newRefreshTokenId, tokenUserId, resolvedDeviceId, newRefreshTokenHash, refreshExpiresAt.toISOString()),
      db.prepare(
        `UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`
      ).bind(nowIso, oldRefreshTokenHash),
    );

    await db.batch(refreshStmts);

    return c.json({
      user: { id: user.id, email: user.email || null, is_admin: Boolean(user.is_admin) },
      access_token: accessToken,
      refresh_token: newRefreshTokenValue,
      expires_in: 3600,
      device_id: resolvedDeviceId,
      scopes: tokenScopesFinal,
    });
  } catch (error) {
    serverLogger.error('app', 'Refresh token error:', error);
    return httpError(c, 401, 'Invalid refresh token');
  }
});

// Get current user (Web UI 使用) — 直接验证 token，因为 authMiddleware 跳过 auth 路由

// POST /auth/logout — 吊销 refresh token（与原版对齐：需有效 token 鉴权）
authRouter.post('/logout', authJsonValidator(z.object({ refresh_token: z.string().nullable().optional() })), async (c) => {
  const db = c.env.DB;
  const jwtSecret = c.env.JWT_SECRET;
  const body = c.req.valid('json');
  const refreshToken = body.refresh_token;

  // 手动验证 token（authMiddleware 跳过 /api/v1/auth 路由）
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return httpError(c, 401, 'Not authenticated');
  }
  const logoutToken = authHeader.slice(7);
  if (logoutToken.startsWith('bcmcp_')) {
    return httpError(c, 403, 'PAT can only be used for MCP endpoints');
  }
  const result = await validateAccessToken(logoutToken, jwtSecret);
  if (result && 'wrongType' in result && result.wrongType) {
    return httpError(c, 401, 'Invalid token type');
  }
  if (!result || !('userId' in result)) {
    return httpError(c, 401, 'Invalid token');
  }
  const userId = result.userId;
  const authUser = await db
    .prepare('SELECT id, is_enabled FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; is_enabled: number }>();
  if (!authUser) return httpError(c, 401, 'User not found');
  if (!authUser.is_enabled) return httpError(c, 403, 'User disabled');

  let revoked = false;
  if (refreshToken) {
    const tokenHash = Buffer.from(await sha256(new TextEncoder().encode(refreshToken))).toString('hex');
    const tokenRecord = await db
      .prepare('SELECT id FROM refresh_tokens WHERE user_id = ? AND token_hash = ? AND revoked_at IS NULL')
      .bind(userId, tokenHash)
      .first<{ id: string }>();
    if (tokenRecord) {
      await db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE id = ?').bind(nowUtc(), tokenRecord.id).run();
      revoked = true;
    }
  }

  return c.json({ ok: true });
});

// 2FA 路由 — 挂在 /2fa 下，前端调用 /auth/2fa/*
authRouter.route('/2fa', twoFactorRouter);

export default authRouter;
