import { boundedInt } from '../lib/query-params';
/**
 * 管理路由模块 - 实现 BeeCount Cloud 管理员接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /admin 端点：
 * - GET  /admin/overview        - 获取系统概览
 * - GET  /admin/users           - 列出所有用户
 * - POST /admin/users           - 创建用户
 * - PATCH /admin/users/:id     - 更新用户
 * - DELETE /admin/users/:id    - 删除用户
 * - GET  /admin/devices         - 列出所有设备
 * - GET  /admin/logs            - 获取最近日志
 *
 * 功能说明：
 * - 需要管理员权限才能访问
 * - 支持用户管理、设备查看、系统概览
 *
 * @module routes/admin
 */

import { Hono } from 'hono';
import { serverLogger } from '../lib/logger';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { hashPassword, verifyPassword } from '../auth';
import { insertAuditLog, insertAuditRecord } from '../lib/audit';
import { getRagService } from '../services/rag-refresh';
import { httpError, validationError } from '../lib/http-error';
import { requireAnyScopes } from '../middleware/scope';
import { parseUtcMs, toPydanticUtcIso, toPythonUtcIso } from '../lib/datetime';
import { resolveApiPrefix } from '../lib/api-prefix';
import { apiValidator } from '../lib/api-validator';
import { rebuildProjectionFromSnapshot } from '../lib/projection-rebuild';
import { snapshotCache } from './sync/snapshot';

// ===========================
// 辅助函数
// ===========================

/** 获取当前 UTC 时间 */
function nowUtc(): string {
  return new Date().toISOString();
}

/** 在线判定窗口(毫秒)——对齐原版 config.device_online_window_minutes=10(本地曾误用 5 分钟) */
const DEVICE_ONLINE_WINDOW_MS = 10 * 60 * 1000;

// ===========================
// Schema 定义
// ===========================

function normalizeAdminEmail(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  const domain = normalized.split('@').pop() ?? '';
  if (!normalized.includes('@') || !domain.includes('.')) return '__INVALID__';
  return normalized;
}

/** 创建用户请求（对齐 UserAdminCreateRequest） */
export const AdminUserCreateSchema = z.object({
  email: z.string().transform((value, ctx) => {
    const normalized = normalizeAdminEmail(value);
    if (!normalized || normalized === '__INVALID__') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid email format' });
      return z.NEVER;
    }
    return normalized;
  }),
  password: z.string().min(6),
  is_admin: z.boolean().default(false),
  is_enabled: z.boolean().default(true),
});

/** 更新用户请求（对齐 UserAdminPatchRequest） */
export const AdminUserPatchSchema = z.object({
  email: z.preprocess(
    (value) => (typeof value === 'string' ? normalizeAdminEmail(value) : value),
    z.union([
      z.string().refine((v) => v !== '__INVALID__', 'Invalid email format'),
      z.null(),
    ]).optional(),
  ),
  is_enabled: z.boolean().nullable().optional(),
});

/** 修改用户密码请求（对齐 UserAdminPasswordChangeRequest） */
export const AdminUserPasswordChangeSchema = z.object({
  admin_password: z.string().min(1),
  new_password: z.string().min(6),
});

function toNaiveUtcIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const converted = toPythonUtcIso(String(value));
  if (typeof converted !== 'string') return null;
  return converted.replace(/\+00:00$/, '');
}

/** Python json.dumps(value, ensure_ascii=False) 默认分隔符（", " / ": "）。 */
function pyJsonDumpsAdmin(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumpsAdmin).join(', ')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).map((k) => `${JSON.stringify(k)}: ${pyJsonDumpsAdmin(obj[k])}`).join(', ')}}`;
}

function pyJsonTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

function parseAdminInt(
  c: any, name: string, def: number, min?: number, max?: number,
): number | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return def;
  const trimmed = String(raw).trim();
  const intMatch = /^[+-]?\d+$/.test(trimmed) ? trimmed : (() => {
    const m = /^([+-]?\d+)\.0+$/.exec(trimmed);
    return m ? m[1] : null;
  })();
  if (intMatch === null) {
    return validationError(c, [{
      type: 'int_parsing', loc: ['query', name],
      msg: 'Input should be a valid integer, unable to parse string as an integer', input: raw,
    }]);
  }
  const parsed = Number(intMatch);
  if (!Number.isFinite(parsed)) {
    return validationError(c, [{
      type: 'int_parsing', loc: ['query', name],
      msg: 'Input should be a valid integer, unable to parse string as an integer', input: raw,
    }]);
  }
  if (min !== undefined && parsed < min) {
    return validationError(c, [{
      type: 'greater_than_equal', loc: ['query', name],
      msg: `Input should be greater than or equal to ${min}`, input: parsed, ctx: { ge: min },
    }]);
  }
  if (max !== undefined && parsed > max) {
    return validationError(c, [{
      type: 'less_than_equal', loc: ['query', name],
      msg: `Input should be less than or equal to ${max}`, input: parsed, ctx: { le: max },
    }]);
  }
  return parsed;
}

function parseAdminBool(c: any, name: string, def: boolean): boolean | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return def;
  const value = String(raw).toLowerCase();
  if (['true', '1', 'yes', 'on', 'y', 't'].includes(value)) return true;
  if (['false', '0', 'no', 'off', 'n', 'f'].includes(value)) return false;
  return validationError(c, [{
    type: 'bool_parsing', loc: ['query', name],
    msg: 'Input should be a valid boolean, unable to interpret input', input: raw,
  }]);
}

interface AdminUserRow {
  id: string;
  email: string;
  is_admin: number;
  is_enabled: number;
  created_at: string;
  display_name: string | null;
  avatar_file_id: string | null;
  avatar_version: number | null;
}

function toAdminUserOut(row: AdminUserRow, apiPrefix: string): AdminUserOut {
  const avatarVersion = Number(row.avatar_version ?? 0);
  const avatarFileId = (row.avatar_file_id ?? '').trim();
  return {
    id: row.id,
    email: row.email,
    is_admin: Boolean(row.is_admin),
    is_enabled: Boolean(row.is_enabled),
    created_at: toNaiveUtcIso(row.created_at) as string,
    display_name: row.display_name ?? null,
    avatar_url: avatarFileId ? `${apiPrefix}/profile/avatar/${row.id}?v=${avatarVersion}` : null,
    avatar_version: avatarVersion,
  };
}

async function loadAdminUserRow(db: D1Database, userId: string): Promise<AdminUserRow | null> {
  return db.prepare(
    `SELECT u.id, u.email, u.is_admin, u.is_enabled, u.created_at,
            p.display_name, p.avatar_file_id, p.avatar_version
     FROM users u
     LEFT JOIN user_profiles p ON p.user_id = u.id
     WHERE u.id = ?`,
  ).bind(userId).first<AdminUserRow>();
}

// ===========================
// 类型定义
// ===========================

/** 管理员用户输出 */
interface AdminUserOut {
  id: string;
  email: string;
  is_admin: boolean;
  is_enabled: boolean;
  created_at: string;
  display_name: string | null;
  avatar_url: string | null;
  avatar_version: number;
}

/** 系统概览输出 */
interface AdminOverviewOut {
  users_total: number;
  users_enabled_total: number;
  ledgers_total: number;
  transactions_total: number;
  accounts_total: number;
  categories_total: number;
  tags_total: number;
}

// ---------------------------------------------------------------------------
// ===========================
// 路由定义
// ===========================

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  R2?: R2Bucket;
  API_PREFIX?: string;
  BEECOUNT_DO: DurableObjectNamespace;
  RAG_INDEX_SOURCE_URL?: string;
  EMBEDDING_MODEL?: string;
  EMBEDDING_BASE_URL?: string;
  EMBEDDING_API_KEY?: string;
};

type Variables = {
  userId: string;
};

const adminRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ---------------------------------------------------------------------------
// 管理员权限检查中间件
// ---------------------------------------------------------------------------

/**
 * 检查当前用户是否为管理员
 */
adminRouter.use('/*', async (c, next) => {
  const path = c.req.path;

  // 上游 admin.py 只有部分端点 require_admin_user；以下端点仅需 ops_write
  // （backup upload/artifacts 需 ops_write 或 app_write）。
  if (/\/backups\/artifacts$/.test(path)) {
    const denied = requireAnyScopes(c, ['ops_write'], ['app_write']);
    if (denied) return denied;
    return next();
  }
  if (/\/backups\/(?:create|restore)$/.test(path)) {
    const denied = requireAnyScopes(c, ['ops_write'], []);
    if (denied) return denied;
    return next();
  }
  if (/\/health$/.test(path) || /\/rag\/status$/.test(path)
    || /\/devices\/online$/.test(path) || /\/devices$/.test(path)
    || /\/sync\/errors$/.test(path)) {
    const denied = requireAnyScopes(c, ['ops_write'], []);
    if (denied) return denied;
    return next();
  }

  const userId = c.get('userId');
  const db = c.env.DB;

  const denied = requireAnyScopes(c, ['ops_write'], []);
  if (denied) return denied;

  const user = await db
    .prepare('SELECT is_admin FROM users WHERE id = ?')
    .bind(userId)
    .first<{ is_admin: number }>();

  if (!user || !user.is_admin) {
    return httpError(c, 403, 'Admin required');
  }

  await next();
});

// Health check endpoint
adminRouter.get('/health', async (c) => {
  const db = c.env.DB;
  try {
    await db.prepare('SELECT 1').first();
    let onlineCount = 0;
    try {
      const { getWsManager } = await import('../lib/ws-manager');
      onlineCount = getWsManager().getOnlineUsers().length;
    } catch { /* ignore */ }
    return c.json({
      status: 'ok',
      db: 'connected',
      online_ws_users: onlineCount,
      time: toPythonUtcIso(new Date()),
    });
  } catch {
    return c.json({
      status: 'error',
      db: 'disconnected',
      online_ws_users: 0,
      time: toPythonUtcIso(new Date()),
    }, 503);
  }
});

// GET /admin/overview - 管理员概览
// ---------------------------------------------------------------------------

/**
 * 管理员概览统计
 *
 * 功能说明：
 * - 返回各表的数量统计
 * - 用于管理员仪表板
 */
adminRouter.get('/overview', async (c) => {
  const db = c.env.DB;

  const [
    usersTotal,
    usersEnabled,
    ledgersTotal,
    transactionsTotal,
    accountsTotal,
    categoriesTotal,
    tagsTotal,
  ] = await Promise.all([
    db.prepare('SELECT COUNT(*) as cnt FROM users').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(*) as cnt FROM users WHERE is_enabled = 1').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(*) as cnt FROM ledgers').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(*) as cnt FROM read_tx_projection').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(*) as cnt FROM user_account_projection').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(*) as cnt FROM user_category_projection').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(*) as cnt FROM user_tag_projection').first<{ cnt: number }>(),
  ]);

  const response: AdminOverviewOut = {
    users_total: usersTotal?.cnt ?? 0,
    users_enabled_total: usersEnabled?.cnt ?? 0,
    ledgers_total: ledgersTotal?.cnt ?? 0,
    transactions_total: transactionsTotal?.cnt ?? 0,
    accounts_total: accountsTotal?.cnt ?? 0,
    categories_total: categoriesTotal?.cnt ?? 0,
    tags_total: tagsTotal?.cnt ?? 0,
  };

  return c.json(response);
});

// ---------------------------------------------------------------------------
// GET /admin/users - 列出所有用户
// ---------------------------------------------------------------------------

/**
 * 获取所有用户列表
 *
 * 功能说明：
 * - 返回所有用户（分页支持可选）
 * - 包含用户的资料信息
 */
adminRouter.get('/users', async (c) => {
  const db = c.env.DB;
  const qRaw = c.req.query('q');
  const statusRaw = c.req.query('status');
  let status = 'enabled';
  if (statusRaw !== undefined) {
    if (!['enabled', 'disabled', 'all'].includes(statusRaw)) {
      return validationError(c, [{
        type: 'literal_error', loc: ['query', 'status'],
        msg: "Input should be 'enabled', 'disabled' or 'all'", input: statusRaw,
      }]);
    }
    status = statusRaw;
  }
  const limitParsed = parseAdminInt(c, 'limit', 100, 1, 500);
  if (limitParsed instanceof Response) return limitParsed;
  const offsetParsed = parseAdminInt(c, 'offset', 0, 0);
  if (offsetParsed instanceof Response) return offsetParsed;

  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (qRaw && qRaw.trim()) {
    const like = `%${qRaw.trim()}%`;
    conditions.push('(LOWER(u.email) LIKE LOWER(?) OR LOWER(u.id) LIKE LOWER(?))');
    params.push(like, like);
  }
  if (status === 'enabled') conditions.push('u.is_enabled = 1');
  else if (status === 'disabled') conditions.push('u.is_enabled = 0');
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const rows = await db
    .prepare(
      `SELECT u.id, u.email, u.is_admin, u.is_enabled, u.created_at,
              p.display_name, p.avatar_file_id, p.avatar_version
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       ${whereClause}
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...params, limitParsed, offsetParsed)
    .all<AdminUserRow>();
  const totalRow = await db
    .prepare(`SELECT COUNT(*) as cnt FROM users u ${whereClause}`)
    .bind(...params)
    .first<{ cnt: number }>();

  const apiPrefix = resolveApiPrefix(c.env.API_PREFIX);
  return c.json({
    total: totalRow?.cnt ?? 0,
    items: rows.results.map((row) => toAdminUserOut(row, apiPrefix)),
  });
});

// ---------------------------------------------------------------------------
// POST /admin/users - 创建用户
// ---------------------------------------------------------------------------

/**
 * 创建新用户
 *
 * 功能说明：
 * - 需要管理员权限
 * - 创建用户及其初始 profile
 */
adminRouter.post('/users', apiValidator('json', AdminUserCreateSchema), async (c) => {
  const db = c.env.DB;
  const req = c.req.valid('json') as { email: string; password: string; is_admin: boolean; is_enabled: boolean };
  const serverNow = new Date().toISOString();

  if (req.password.length < 6) {
    return httpError(c, 400, 'User password too short');
  }
  const existing = await db
    .prepare('SELECT id FROM users WHERE email = ?')
    .bind(req.email)
    .first();
  if (existing) {
    return httpError(c, 409, 'User email exists');
  }

  const userId = randomUUID();
  const passwordHash = await hashPassword(req.password);
  await db.prepare(
    `INSERT INTO users (id, email, password_hash, is_admin, is_enabled, created_at)
     VALUES (?, ?, ?, 0, ?, ?)`,
  ).bind(userId, req.email, passwordHash, req.is_enabled ? 1 : 0, serverNow).run();

  await insertAuditRecord(db, {
    userId: c.get('userId'),
    action: 'admin_user_create',
    metadata: {
      targetUserId: userId,
      targetEmail: req.email,
      isAdmin: false,
      isEnabled: req.is_enabled,
      requestedIsAdmin: Boolean(req.is_admin),
    },
  });

  return c.json({
    id: userId,
    email: req.email,
    is_admin: false,
    is_enabled: req.is_enabled,
    created_at: toPydanticUtcIso(serverNow),
    display_name: null,
    avatar_url: null,
    avatar_version: 0,
  } as AdminUserOut, 201);
});

// ---------------------------------------------------------------------------
// PATCH /admin/users/:id - 更新用户
// ---------------------------------------------------------------------------

/**
 * 更新用户信息
 *
 * 功能说明：
 * - 可更新邮箱和启用状态
 * - 不能通过此接口修改密码（需要单独端点）
 */
adminRouter.patch('/users/:id', apiValidator('json', AdminUserPatchSchema), async (c) => {
  const db = c.env.DB;
  const userId = c.req.param('id');
  const req = c.req.valid('json') as { email?: string | null; is_enabled?: boolean | null };

  const user = await db
    .prepare('SELECT id, email, is_admin, is_enabled FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; email: string; is_admin: number; is_enabled: number }>();
  if (!user) return httpError(c, 404, 'User not found');

  const changes: Record<string, unknown> = {};
  if (req.email && req.email !== '__INVALID__' && req.email !== user.email) {
    const existing = await db
      .prepare('SELECT id FROM users WHERE email = ? AND id != ?')
      .bind(req.email, userId)
      .first();
    if (existing) return httpError(c, 409, 'Email already in use');
    await db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(req.email, userId).run();
    changes.email = req.email;
  }
  if (req.is_enabled !== undefined && req.is_enabled !== null
    && Boolean(req.is_enabled) !== Boolean(user.is_enabled)) {
    if (req.is_enabled === false && user.is_admin) {
      return httpError(c, 400, 'Cannot disable an admin user');
    }
    await db.prepare('UPDATE users SET is_enabled = ? WHERE id = ?')
      .bind(req.is_enabled ? 1 : 0, userId).run();
    changes.isEnabled = req.is_enabled;
  }

  if (Object.keys(changes).length > 0) {
    await insertAuditRecord(db, {
      userId: c.get('userId'),
      action: 'admin_user_patch',
      metadata: { targetUserId: userId, ...changes },
    });
  }
  const row = await loadAdminUserRow(db, userId);
  if (!row) return httpError(c, 404, 'User not found');
  return c.json(toAdminUserOut(row, resolveApiPrefix(c.env.API_PREFIX)));
});

// ---------------------------------------------------------------------------
// DELETE /admin/users/:id - 删除用户
// ---------------------------------------------------------------------------

/**
 * 删除用户
 *
 * 功能说明：
 * - 物理删除用户（ON DELETE CASCADE 会删除关联数据）
 * - 不可恢复
 */
adminRouter.delete('/users/:id', async (c) => {
  const db = c.env.DB;
  const userId = c.req.param('id');
  const currentUserId = c.get('userId');
  if (userId === currentUserId) {
    return httpError(c, 400, 'Cannot delete current admin user');
  }
  const user = await db
    .prepare('SELECT id, email, is_admin, is_enabled, created_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; email: string; is_admin: number; is_enabled: number; created_at: string }>();
  if (!user) return httpError(c, 404, 'User not found');
  if (user.is_admin) return httpError(c, 400, 'Cannot delete an admin user');

  const now = new Date().toISOString();
  const results = await db.batch([
    db.prepare('UPDATE users SET is_enabled = 0, is_admin = 0 WHERE id = ?').bind(userId),
    db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now, userId),
    db.prepare('UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now, userId),
  ]);
  const revokedTokens = Number((results[1] as { meta?: { changes?: number } })?.meta?.changes ?? 0);
  const revokedDevices = Number((results[2] as { meta?: { changes?: number } })?.meta?.changes ?? 0);

  await insertAuditRecord(db, {
    userId: currentUserId,
    action: 'admin_user_soft_delete',
    metadata: {
      targetUserId: user.id,
      targetEmail: user.email,
      revokedRefreshTokens: revokedTokens,
      revokedDevices,
    },
  });

  const row = await loadAdminUserRow(db, userId);
  if (!row) return httpError(c, 404, 'User not found');
  return c.json(toAdminUserOut(row, resolveApiPrefix(c.env.API_PREFIX)));
});

// ---------------------------------------------------------------------------
// GET /admin/devices - 列出所有设备（支持原版 deduped/sessions 视图）
// ---------------------------------------------------------------------------

/**
 * 获取设备列表 — 与原版 devices.py 对齐
 * - view=deduped（默认）：按设备属性分组去重，每组返回最近活跃的 + session_count
 * - view=sessions：返回所有原始设备记录
 * - active_within_days：只返回指定天数内活跃的设备（默认 30 天）
 */
adminRouter.get('/devices', async (c) => {
  const db = c.env.DB;
  const currentUserId = c.get('userId');
  const qRaw = c.req.query('q');
  const filterUserId = c.req.query('user_id');
  const onlineOnlyParsed = parseAdminBool(c, 'online_only', false);
  if (onlineOnlyParsed instanceof Response) return onlineOnlyParsed;
  const activeParsed = parseAdminInt(c, 'active_within_days', 30, 0, 3650);
  if (activeParsed instanceof Response) return activeParsed;
  const limitParsed = parseAdminInt(c, 'limit', 100, 1, 500);
  if (limitParsed instanceof Response) return limitParsed;
  const offsetParsed = parseAdminInt(c, 'offset', 0, 0);
  if (offsetParsed instanceof Response) return offsetParsed;

  const currentUser = await db
    .prepare('SELECT is_admin FROM users WHERE id = ?')
    .bind(currentUserId)
    .first<{ is_admin: number }>();
  const isAdmin = Boolean(currentUser?.is_admin);

  const conditions = ['d.revoked_at IS NULL'];
  const params: (string | number)[] = [];
  if (!isAdmin) {
    conditions.push('d.user_id = ?');
    params.push(currentUserId);
  } else if (filterUserId) {
    conditions.push('d.user_id = ?');
    params.push(filterUserId);
  }
  if (activeParsed > 0) {
    const cutoff = new Date(Date.now() - activeParsed * 24 * 60 * 60 * 1000).toISOString();
    conditions.push('datetime(d.last_seen_at) >= datetime(?)');
    params.push(cutoff);
  }
  if (onlineOnlyParsed) {
    const onlineThreshold = new Date(Date.now() - DEVICE_ONLINE_WINDOW_MS).toISOString();
    conditions.push('datetime(d.last_seen_at) >= datetime(?)');
    params.push(onlineThreshold);
  }
  if (qRaw && qRaw.trim()) {
    const like = `%${qRaw.trim()}%`;
    conditions.push(`(LOWER(d.name) LIKE LOWER(?) OR LOWER(d.id) LIKE LOWER(?)
      OR LOWER(d.platform) LIKE LOWER(?) OR LOWER(u.email) LIKE LOWER(?))`);
    params.push(like, like, like, like);
  }
  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  const totalRow = await db
    .prepare(`SELECT COUNT(*) as cnt FROM devices d JOIN users u ON u.id = d.user_id ${whereClause}`)
    .bind(...params)
    .first<{ cnt: number }>();
  const rows = await db
    .prepare(
      `SELECT d.id, d.name, d.platform, d.app_version, d.os_version, d.device_model,
              d.last_ip, d.created_at, d.last_seen_at, d.revoked_at,
              u.id as user_id, u.email as user_email
       FROM devices d
       JOIN users u ON u.id = d.user_id
       ${whereClause}
       ORDER BY d.last_seen_at DESC, d.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...params, limitParsed, offsetParsed)
    .all<{
      id: string; name: string; platform: string; app_version: string | null;
      os_version: string | null; device_model: string | null; last_ip: string | null;
      created_at: string; last_seen_at: string; revoked_at: string | null;
      user_id: string; user_email: string;
    }>();

  const thresholdMs = Date.now() - DEVICE_ONLINE_WINDOW_MS;
  const items = rows.results.map((row) => {
    const lastSeenMs = parseUtcMs(row.last_seen_at);
    return {
      id: row.id,
      name: row.name,
      platform: row.platform,
      app_version: row.app_version,
      os_version: row.os_version,
      device_model: row.device_model,
      last_ip: row.last_ip,
      created_at: toNaiveUtcIso(row.created_at),
      last_seen_at: toNaiveUtcIso(row.last_seen_at),
      is_online: row.revoked_at === null && lastSeenMs !== null && lastSeenMs >= thresholdMs,
      user_id: row.user_id,
      user_email: row.user_email,
    };
  });

  return c.json({ total: totalRow?.cnt ?? 0, items });
});

// ---------------------------------------------------------------------------
// GET /admin/devices/online - 在线设备统计
// ---------------------------------------------------------------------------

adminRouter.get('/devices/online', async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const onlineThreshold = new Date(Date.now() - DEVICE_ONLINE_WINDOW_MS).toISOString();
  const rows = await db
    .prepare(
      `SELECT id, name, platform, last_seen_at
       FROM devices
       WHERE user_id = ? AND revoked_at IS NULL AND datetime(last_seen_at) >= datetime(?)`,
    )
    .bind(userId, onlineThreshold)
    .all<{ id: string; name: string; platform: string; last_seen_at: string }>();

  return c.json({
    count: rows.results.length,
    devices: rows.results.map((device) => ({
      id: device.id,
      name: device.name,
      platform: device.platform,
      lastSeenAt: toNaiveUtcIso(device.last_seen_at),
    })),
  });
});

// ---------------------------------------------------------------------------
adminRouter.post('/users/:id/password', apiValidator('json', AdminUserPasswordChangeSchema), async (c) => {
  const db = c.env.DB;
  const userId = c.req.param('id');
  const req = c.req.valid('json') as { admin_password: string; new_password: string };
  const currentUserId = c.get('userId');

  const currentUser = await db
    .prepare('SELECT id, password_hash FROM users WHERE id = ?')
    .bind(currentUserId)
    .first<{ id: string; password_hash: string }>();
  if (!currentUser || !(await verifyPassword(currentUser.password_hash, req.admin_password))) {
    return httpError(c, 401, 'Admin password mismatch');
  }

  const targetUser = await db
    .prepare('SELECT id FROM users WHERE id = ?')
    .bind(userId)
    .first();
  if (!targetUser) return httpError(c, 404, 'User not found');

  const newPasswordHash = await hashPassword(req.new_password);
  const revokeAt = new Date().toISOString();
  const results = await db.batch([
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(newPasswordHash, userId),
    db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(revokeAt, userId),
  ]);
  const revokedRefreshTokens = Number((results[1] as { meta?: { changes?: number } })?.meta?.changes ?? 0);

  await insertAuditRecord(db, {
    userId: currentUserId,
    action: 'admin_user_password_change',
    metadata: { targetUserId: userId, revokedRefreshTokens },
  });

  const row = await loadAdminUserRow(db, userId);
  if (!row) return httpError(c, 404, 'User not found');
  return c.json(toAdminUserOut(row, resolveApiPrefix(c.env.API_PREFIX)));
});

// ---------------------------------------------------------------------------
adminRouter.get('/logs', async (c) => {
  const rawLimit = c.req.query('limit');
  let limit = 200;
  if (rawLimit !== undefined) {
    const trimmed = String(rawLimit).trim();
    const limitMatch = /^[+-]?\d+$/.test(trimmed) ? trimmed : (/^([+-]?\d+)\.0+$/.exec(trimmed)?.[1] ?? null);
    if (limitMatch === null || !Number.isFinite(Number(limitMatch))) {
      return validationError(c, [{
        type: 'int_parsing', loc: ['query', 'limit'],
        msg: 'Input should be a valid integer, unable to parse string as an integer', input: rawLimit,
      }]);
    }
    const parsed = Number(limitMatch);
    if (parsed < 1) return validationError(c, [{ type: 'greater_than_equal', loc: ['query', 'limit'], msg: 'Input should be greater than or equal to 1', input: String(parsed) }]);
    if (parsed > 1000) return validationError(c, [{ type: 'less_than_equal', loc: ['query', 'limit'], msg: 'Input should be less than or equal to 1000', input: String(parsed) }]);
    limit = parsed;
  }
  const level = c.req.query('level');
  const q = c.req.query('q');
  const source = c.req.query('source');
  const rawSince = c.req.query('since_seq');
  let sinceSeq: number | null = null;
  if (rawSince !== undefined) {
    const trimmed = String(rawSince).trim();
    const sinceMatch = /^[+-]?\d+$/.test(trimmed) ? trimmed : (/^([+-]?\d+)\.0+$/.exec(trimmed)?.[1] ?? null);
    if (sinceMatch === null || !Number.isFinite(Number(sinceMatch))) {
      return validationError(c, [{ type: 'int_parsing', loc: ['query', 'since_seq'], msg: 'Input should be a valid integer, unable to parse string as an integer', input: rawSince }]);
    }
    const parsed = Number(sinceMatch);
    if (parsed < 0) return validationError(c, [{ type: 'greater_than_equal', loc: ['query', 'since_seq'], msg: 'Input should be greater than or equal to 0', input: String(parsed) }]);
    sinceSeq = parsed;
  }

  const doId = c.env.BEECOUNT_DO.idFromName('log-global');
  const stub = c.env.BEECOUNT_DO.get(doId);
  const params = new URLSearchParams({ limit: '1000' });
  if (level && level !== 'ALL') params.set('level', level);
  if (source) params.set('source', source);
  if (sinceSeq !== null && sinceSeq > 0) params.set('since_seq', String(sinceSeq));
  const resp = await stub.fetch(`https://do/log/get?${params.toString()}`);
  const data = await resp.json() as {
    logs: Array<{ id: number; level: string; source: string; message: string; timestamp: string }>;
    total: number;
  };
  const sourcePrefixes = (source ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  const qLow = q && q.trim() ? q.trim().toLowerCase() : null;
  const filtered = data.logs.filter((l) => {
    if (sourcePrefixes.length > 0 && !sourcePrefixes.some((p) => String(l.source || '').startsWith(p))) {
      return false;
    }
    if (qLow !== null && !`${l.message} ${l.source}`.toLowerCase().includes(qLow)) return false;
    return true;
  });
  const page = filtered.slice(-limit);
  const items = page.map((l) => ({
    seq: l.id,
    ts: toPythonUtcIso(l.timestamp) ?? l.timestamp,
    level: l.level || 'INFO',
    logger: l.source || 'audit',
    message: l.message,
    ledger_id: null,
    user_id: null,
    device_id: null,
  }));
  const latestSeq = items.length > 0 ? items[items.length - 1].seq : (sinceSeq ?? 0);
  return c.json({
    items,
    capacity: 1000,
    latest_seq: latestSeq,
  });
});

// ---------------------------------------------------------------------------
// POST /admin/backups/create - 创建本地备份快照
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function parseJsonObjectBody(c: any): Promise<Record<string, unknown> | Response> {
  let data: unknown;
  try {
    data = await c.req.json();
  } catch {
    return validationError(c, [{
      type: 'json_invalid', loc: ['body'], msg: 'JSON decode error', input: {},
    }]);
  }
  if (!isPlainObject(data)) {
    return validationError(c, [{
      type: 'model_attributes_type', loc: ['body'],
      msg: 'Input should be a valid dictionary or object to extract fields from', input: data,
    }]);
  }
  return data;
}

function requiredStringIssue(
  c: any, body: Record<string, unknown>, field: string,
): { value: string } | Response {
  if (!(field in body)) {
    return validationError(c, [{
      type: 'missing', loc: ['body', field], msg: 'Field required',
    }]);
  }
  if (typeof body[field] !== 'string') {
    return validationError(c, [{
      type: 'string_type', loc: ['body', field], msg: 'Input should be a valid string', input: body[field],
    }]);
  }
  return { value: body[field] as string };
}

async function findAccessibleLedger(
  db: D1Database, userId: string, ledgerExternalId: string,
): Promise<{ id: string; user_id: string; external_id: string } | null> {
  return db.prepare(
    `SELECT l.id, l.user_id, l.external_id
     FROM ledgers l
     JOIN ledger_members lm ON lm.ledger_id = l.id
     WHERE lm.user_id = ? AND l.external_id = ?
     LIMIT 1`,
  ).bind(userId, ledgerExternalId).first<{ id: string; user_id: string; external_id: string }>();
}

export const BackupCreateSchema = z.object({
  ledger_id: z.string(),
  note: z.string().nullable().optional(),
});

adminRouter.post('/backups/create', async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const parsed = await parseJsonObjectBody(c);
  if (parsed instanceof Response) return parsed;
  const ledgerIdParsed = requiredStringIssue(c, parsed, 'ledger_id');
  if (ledgerIdParsed instanceof Response) return ledgerIdParsed;
  const ledgerId = ledgerIdParsed.value;
  let note: string | null = null;
  if ('note' in parsed && parsed.note !== null) {
    if (typeof parsed.note !== 'string') {
      return validationError(c, [{
        type: 'string_type', loc: ['body', 'note'], msg: 'Input should be a valid string', input: parsed.note,
      }]);
    }
    note = parsed.note;
  }

  const ledger = await findAccessibleLedger(db, userId, ledgerId);
  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  const snapshotRow = await db.prepare(
    `SELECT payload_json FROM sync_changes
     WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'upsert'
     ORDER BY change_id DESC LIMIT 1`,
  ).bind(ledger.id).first<{ payload_json: string }>();
  if (!snapshotRow) {
    return httpError(c, 404, 'No snapshot for ledger');
  }

  let snapshotPayload: unknown;
  try {
    snapshotPayload = JSON.parse(snapshotRow.payload_json);
  } catch {
    snapshotPayload = snapshotRow.payload_json;
  }
  const snapshotJson = JSON.stringify(snapshotPayload);
  const snapshotId = randomUUID();
  const serverNow = nowUtc();

  await db.prepare(
    `INSERT INTO backup_snapshots (id, user_id, ledger_id, snapshot_json, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(snapshotId, userId, ledger.id, snapshotJson, note, serverNow).run();

  await insertAuditRecord(db, {
    userId,
    ledgerId: ledger.id,
    action: 'backup_create',
    metadata: { ledgerId, snapshotId },
  });

  return c.json({
    snapshot_id: snapshotId,
    ledger_id: ledgerId,
    created_at: toPydanticUtcIso(serverNow),
  });
});

// ---------------------------------------------------------------------------
// GET /admin/backups/artifacts - 列出备份产物（对齐原版，读 backup_artifacts 表）
// ---------------------------------------------------------------------------

adminRouter.get('/backups/artifacts', async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const ledgerId = c.req.query('ledger_id');
  const rawKind = c.req.query('kind');
  const rawLimit = c.req.query('limit');

  let kind: string | null = null;
  if (rawKind !== undefined) {
    if (rawKind !== 'db' && rawKind !== 'snapshot') {
      return validationError(c, [{
        type: 'literal_error', loc: ['query', 'kind'],
        msg: "Input should be 'db' or 'snapshot'", input: rawKind,
      }]);
    }
    kind = rawKind;
  }
  let limit = 100;
  if (rawLimit !== undefined) {
    const trimmed = String(rawLimit).trim();
    const limitMatch = /^[+-]?\d+$/.test(trimmed) ? trimmed : (/^([+-]?\d+)\.0+$/.exec(trimmed)?.[1] ?? null);
    if (limitMatch === null) {
      return validationError(c, [{
        type: 'int_parsing', loc: ['query', 'limit'],
        msg: 'Input should be a valid integer, unable to parse string as an integer', input: rawLimit,
      }]);
    }
    const parsedLimit = Number(limitMatch);
    if (!Number.isFinite(parsedLimit)) {
      return validationError(c, [{
        type: 'int_parsing', loc: ['query', 'limit'],
        msg: 'Input should be a valid integer, unable to parse string as an integer', input: rawLimit,
      }]);
    }
    if (parsedLimit < 1) {
      return validationError(c, [{
        type: 'greater_than_equal', loc: ['query', 'limit'],
        msg: 'Input should be greater than or equal to 1', input: String(parsedLimit),
      }]);
    }
    if (parsedLimit > 500) {
      return validationError(c, [{
        type: 'less_than_equal', loc: ['query', 'limit'],
        msg: 'Input should be less than or equal to 500', input: String(parsedLimit),
      }]);
    }
    limit = parsedLimit;
  }

  let q = `SELECT a.id, a.user_id, a.ledger_id, a.kind, a.file_name, a.content_type,
                  a.checksum_sha256, a.size_bytes, a.metadata_json, a.created_at,
                  l.external_id
           FROM backup_artifacts a
           JOIN ledgers l ON l.id = a.ledger_id`;
  const conds = ['l.user_id = ?'];
  const p: unknown[] = [userId];

  if (ledgerId) {
    const ledger = await findAccessibleLedger(db, userId, ledgerId);
    if (!ledger) {
      return httpError(c, 404, 'Ledger not found');
    }
    conds.push('a.ledger_id = ?');
    p.push(ledger.id);
  }
  if (kind) {
    conds.push('a.kind = ?');
    p.push(kind);
  }
  q += ' WHERE ' + conds.join(' AND ');
  q += ' ORDER BY a.created_at DESC LIMIT ?';
  p.push(limit);

  const rows = await db.prepare(q).bind(...p).all<{
    id: string; ledger_id: string | null; kind: string; file_name: string; content_type: string | null;
    checksum_sha256: string; size_bytes: number; metadata_json: string | null;
    created_at: string; external_id: string | null; user_id: string;
  }>();

  const items = rows.results.map((row) => {
    let parsedMeta: unknown = {};
    try { parsedMeta = row.metadata_json ? JSON.parse(row.metadata_json) : {}; } catch { /* ignore */ }
    const metadata = isPlainObject(parsedMeta) ? { ...parsedMeta } : {};
    const note = typeof metadata.note === 'string' ? metadata.note : null;
    delete metadata.note;
    return {
      id: row.id,
      ledger_id: row.external_id || row.ledger_id || '',
      kind: row.kind,
      file_name: row.file_name,
      content_type: row.content_type,
      checksum: row.checksum_sha256,
      size: row.size_bytes,
      created_at: toPydanticUtcIso(row.created_at),
      created_by: row.user_id,
      note,
      metadata,
    };
  });

  return c.json(items);
});

// ---------------------------------------------------------------------------
// POST /admin/backups/restore - 恢复备份
// ---------------------------------------------------------------------------

export const BackupRestoreSchema = z.object({
  snapshot_id: z.string(),
  device_id: z.string().nullable().optional(),
});

adminRouter.post('/backups/restore', async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const parsed = await parseJsonObjectBody(c);
  if (parsed instanceof Response) return parsed;
  const snapshotIdParsed = requiredStringIssue(c, parsed, 'snapshot_id');
  if (snapshotIdParsed instanceof Response) return snapshotIdParsed;
  const snapshotId = snapshotIdParsed.value;
  let deviceId: string | null = null;
  if ('device_id' in parsed && parsed.device_id !== null) {
    if (typeof parsed.device_id !== 'string') {
      return validationError(c, [{
        type: 'string_type', loc: ['body', 'device_id'],
        msg: 'Input should be a valid string', input: parsed.device_id,
      }]);
    }
    deviceId = parsed.device_id;
  }

  const snapshot = await db.prepare(
    `SELECT id, user_id, ledger_id, snapshot_json FROM backup_snapshots WHERE id = ?`,
  ).bind(snapshotId).first<{
    id: string; user_id: string; ledger_id: string; snapshot_json: string;
  }>();
  if (!snapshot) {
    return httpError(c, 404, 'Snapshot not found');
  }

  const ledger = await db.prepare(
    `SELECT id, user_id, external_id FROM ledgers WHERE id = ?`,
  ).bind(snapshot.ledger_id).first<{ id: string; user_id: string; external_id: string }>();
  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  // Single-user-per-ledger: only the owner (or an admin) may restore.
  const currentUser = await db.prepare(
    'SELECT is_admin FROM users WHERE id = ?',
  ).bind(userId).first<{ is_admin: number }>();
  if (ledger.user_id !== userId && !currentUser?.is_admin) {
    return httpError(c, 404, 'Ledger not found');
  }

  // json.loads 不捕获解析异常 —— 损坏快照走全局 500
  const payload = JSON.parse(snapshot.snapshot_json) as unknown;
  const serverNow = nowUtc();

  const insertRes = await db.prepare(
    `INSERT INTO sync_changes
     (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at,
      updated_by_device_id, updated_by_user_id, scope)
     VALUES (?, ?, 'ledger_snapshot', 'ledger_snapshot_restore', 'upsert', ?, ?, ?, ?, 'ledger')`,
  ).bind(
    userId, snapshot.ledger_id, JSON.stringify(payload), serverNow,
    deviceId, userId,
  ).run();
  const changeId = Number(insertRes.meta.last_row_id);

  snapshotCache.delete(snapshot.ledger_id);

  let restoredSnapshot: Record<string, unknown> | null = null;
  const content = isPlainObject(payload) && typeof payload.content === 'string' ? payload.content : null;
  if (content && content.trim()) {
    try {
      const maybeSnap = JSON.parse(content);
      if (isPlainObject(maybeSnap)) restoredSnapshot = maybeSnap;
    } catch {
      restoredSnapshot = null;
    }
  }
  if (restoredSnapshot !== null) {
    await rebuildProjectionFromSnapshot(db, {
      ledgerId: snapshot.ledger_id,
      userId: ledger.user_id,
      snapshot: restoredSnapshot,
      sourceChangeId: changeId,
    });
  }

  await insertAuditRecord(db, {
    userId,
    ledgerId: snapshot.ledger_id,
    action: 'backup_restore',
    metadata: { snapshotId: snapshot.id },
  });

  const wsMessage = {
    type: 'backup_restore',
    serverCursor: changeId,
    serverTimestamp: toPydanticUtcIso(serverNow),
  };
  // Single-user-per-ledger: notify the owner only.
  try {
    const doNamespace = c.env.BEECOUNT_DO;
    if (doNamespace) {
      const doId = doNamespace.idFromName(`ws-${ledger.user_id}`);
      const doStub = doNamespace.get(doId);
      await doStub.fetch(new Request('https://dummy/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: JSON.stringify(wsMessage) }),
      }));
    }
  } catch { /* best-effort */ }
  try {
    const { getWsManager } = await import('../lib/ws-manager');
    await getWsManager().broadcastToUser(ledger.user_id, wsMessage);
  } catch { /* best-effort */ }

  return c.json({
    restored: true,
    ledger_id: ledger.external_id,
    change_id: changeId,
  });
});

// ---------------------------------------------------------------------------
// GET /admin/sync/errors - 查看同步错误
// ---------------------------------------------------------------------------

adminRouter.get('/sync/errors', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const rows = await db
    .prepare(
      `SELECT id, action, metadata_json, created_at
       FROM audit_logs
       WHERE user_id = ? AND action IN ('sync_error', 'sync_conflict')
       ORDER BY id DESC
       LIMIT 200`,
    )
    .bind(userId)
    .all<{ id: number; action: string; metadata_json: string | null; created_at: string | null }>();

  const items = rows.results.map((row) => {
    let metadata: unknown = null;
    try { metadata = row.metadata_json ? JSON.parse(row.metadata_json) : null; } catch { metadata = null; }
    return {
      id: row.id,
      action: row.action,
      metadata,
      createdAt: toNaiveUtcIso(row.created_at),
    };
  });
  return c.json({ count: items.length, items });
});

// ---------------------------------------------------------------------------
// Integrity scan endpoint
adminRouter.get('/integrity/scan', async (c) => {
  const db = c.env.DB;
  
  try {
    const ledgersTotal = await db
      .prepare('SELECT COUNT(*) as cnt FROM ledgers')
      .first<{ cnt: number }>();
    
    const orphanedSyncChanges = await db
      .prepare(
        `SELECT sc.ledger_id, sc.entity_sync_id, l.name as ledger_name, u.email as owner_email, COUNT(*) as cnt
         FROM sync_changes sc
         LEFT JOIN ledgers l ON l.id = sc.ledger_id
         LEFT JOIN users u ON u.id = l.user_id
         WHERE sc.ledger_id IS NOT NULL
           AND sc.entity_type NOT IN ('category', 'account', 'tag')
           AND NOT EXISTS (SELECT 1 FROM ledgers l WHERE l.id = sc.ledger_id)
         GROUP BY sc.ledger_id
         LIMIT 10`
      )
      .all<{ ledger_id: string; entity_sync_id: string; ledger_name: string | null; owner_email: string | null; cnt: number }>();
    
    const issues: any[] = [];
    
    if (orphanedSyncChanges.results.length > 0) {
      issues.push({
        issue_type: 'orphaned_sync_changes',
        ledger_id: '',
        ledger_name: 'Unknown',
        owner_email: null,
        count: orphanedSyncChanges.results.reduce((sum, r) => sum + r.cnt, 0),
        samples: orphanedSyncChanges.results.slice(0, 5).map(r => ({
          sync_id: r.entity_sync_id,
          label: r.entity_sync_id,
        })),
      });
    }
    
    return c.json({
      scanned_at: new Date().toISOString(),
      ledgers_total: ledgersTotal?.cnt ?? 0,
      issues_total: issues.reduce((sum, i) => sum + i.count, 0),
      issues,
    });
  } catch (error) {
    serverLogger.error('src.routers.admin', '[INTEGRITY] Scan error:', error);
    return c.json({
      scanned_at: new Date().toISOString(),
      ledgers_total: 0,
      issues_total: 0,
      issues: [],
    });
  }
});

// ---------------------------------------------------------------------------
// GET /admin/rag/status - RAG 文档索引状态（对齐原版 admin.py rag_status）
// POST /admin/rag/refresh - 手动刷新 RAG 索引（对齐原版 refresh_rag_index）
// ---------------------------------------------------------------------------

adminRouter.get('/rag/status', async (c) => {
  const checkLatestParsed = parseAdminBool(c, 'check_latest', false);
  if (checkLatestParsed instanceof Response) return checkLatestParsed;
  const checkLatest = checkLatestParsed;
  const service = getRagService(c.env);
  await service.init();
  const status = checkLatest ? await service.checkLatest() : service.statusValue();
  return c.json(status);
});

adminRouter.post('/rag/refresh', async (c) => {
  const service = getRagService(c.env);
  await service.init();
  const status = await service.refresh();
  return c.json(status);
});

// ---------------------------------------------------------------------------
// GET /admin/data-cleanup/scan - 扫描孤立数据
// ---------------------------------------------------------------------------

adminRouter.get('/data-cleanup/scan', async (c) => {
  const db = c.env.DB;
  const { scanAll } = await import('../services/data-cleanup/scanner');
  const report = await scanAll(db, c.env.R2);
  return c.json(report);
});

// ---------------------------------------------------------------------------
// POST /admin/data-cleanup/clean - 清理孤立数据
// ---------------------------------------------------------------------------

adminRouter.post('/data-cleanup/clean', async (c) => {
  const db = c.env.DB;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return validationError(c, [{
      type: 'json_invalid', loc: ['body'], msg: 'JSON decode error', input: {},
    }]);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || !Array.isArray((body as Record<string, unknown>).records)) {
    return validationError(c, [{
      type: 'missing', loc: ['body', 'records'], msg: 'Field required',
    }]);
  }
  const records = (body as { records: Array<Record<string, unknown>> }).records;
  const knownTypes = new Set([
    'tx_missing_category', 'tx_missing_account', 'tx_missing_from_account',
    'tx_missing_to_account', 'budget_missing_category', 'category_missing_parent',
    'sync_change_missing_entity', 'attachment_no_ref', 'attachment_file_missing',
    'disk_file_no_row', 'tx_ref_broken_attachment', 'attachment_dup_ref',
  ]);
  for (const record of records) {
    const type = record && typeof record === 'object' ? String(record.type ?? '') : '';
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || typeof record.type !== 'string' || typeof record.title !== 'string'
      || typeof record.subtitle !== 'string') {
      return validationError(c, [{
        type: 'missing', loc: ['body', 'records'], msg: 'Field required',
      }]);
    }
    if (!knownTypes.has(type)) {
      return httpError(c, 400, `unknown orphan type: ${type}`);
    }
  }
  const { clean } = await import('../services/data-cleanup/cleaner');
  const result = await clean(db, records as never, c.env.R2, c.get('userId'));
  return c.json(result);
});

// ---------------------------------------------------------------------------
// GET /admin/debug/snapshot/:ledgerExternalId - 诊断：账本最新快照 + 最近的 SyncChanges
// （对齐原版 admin.py debug_snapshot；本文件统一的 admin 中间件已校验管理员；上游另要求
//  ops_write scope —— 我们管理员 token 恒带该 scope，实际等价）
// ---------------------------------------------------------------------------

adminRouter.get('/debug/snapshot/:ledgerExternalId', async (c) => {
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('ledgerExternalId');
  const recentChangesParsed = parseAdminInt(c, 'recent_changes', 20, 1, 100);
  if (recentChangesParsed instanceof Response) return recentChangesParsed;
  const recentChanges = recentChangesParsed;

  const ledger = await db
    .prepare('SELECT id, external_id FROM ledgers WHERE external_id = ?')
    .bind(ledgerExternalId)
    .first<{ id: string; external_id: string }>();
  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  // 最新快照：payload 可能是 {content: json_str, metadata: {...}}，也可能是裸 dict
  const snapshotRow = await db
    .prepare(
      `SELECT change_id, payload_json, updated_at FROM sync_changes
       WHERE ledger_id = ? AND entity_type = 'ledger_snapshot'
       ORDER BY change_id DESC LIMIT 1`
    )
    .bind(ledger.id)
    .first<{ change_id: number; payload_json: string | null; updated_at: string | null }>();

  let snapshotInfo: Record<string, unknown> = { exists: false };
  if (snapshotRow) {
    let payload: unknown = snapshotRow.payload_json;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { payload = null; }
    }
    const payloadObj = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
    const rawJson = pyJsonTruthy(payload) ? Array.from(pyJsonDumpsAdmin(payload)).slice(0, 500).join('') : '';
    let contentSnapshot: Record<string, unknown> = {};
    const content = payloadObj?.content;
    if (typeof content === 'string' && content.trim()) {
      try { contentSnapshot = JSON.parse(content); } catch { contentSnapshot = {}; }
    }
    const metadata = payloadObj?.metadata;
    const count = (key: string): number => {
      const value = contentSnapshot[key];
      return Array.isArray(value) ? value.length : 0;
    };
    snapshotInfo = {
      exists: true,
      change_id: snapshotRow.change_id,
      updated_at: toNaiveUtcIso(snapshotRow.updated_at),
      source: metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? ((metadata as Record<string, unknown>).source ?? null)
        : null,
      entity_counts: {
        accounts: count('accounts'),
        categories: count('categories'),
        tags: count('tags'),
        items: count('items'),
      },
      raw_preview: rawJson,
    };
  }

  // 最近的 SyncChanges
  const recentRows = await db
    .prepare(
      `SELECT change_id, entity_type, entity_sync_id, action, updated_at, updated_by_device_id
       FROM sync_changes WHERE ledger_id = ? ORDER BY change_id DESC LIMIT ?`
    )
    .bind(ledger.id, recentChanges)
    .all<{
      change_id: number; entity_type: string; entity_sync_id: string; action: string;
      updated_at: string | null; updated_by_device_id: string | null;
    }>();

  const entityTypeDistribution: Record<string, number> = {};
  const items = recentRows.results.map((row) => {
    entityTypeDistribution[row.entity_type] = (entityTypeDistribution[row.entity_type] ?? 0) + 1;
    return {
      change_id: row.change_id,
      entity_type: row.entity_type,
      entity_sync_id: row.entity_sync_id,
      action: row.action,
      updated_at: toNaiveUtcIso(row.updated_at),
      updated_by_device_id: row.updated_by_device_id ?? null,
    };
  });

  return c.json({
    ledger_id: ledger.external_id,
    ledger_internal_id: ledger.id,
    snapshot: snapshotInfo,
    recent_changes: {
      count: items.length,
      entity_type_distribution: entityTypeDistribution,
      items,
    },
  });
});

export default adminRouter;
