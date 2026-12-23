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
import { normalizeTransactionAccounts, type TxAccountColumns } from '../lib/transaction-normalization';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { hashPassword, verifyPassword } from '../auth';
import { insertAuditLog } from '../lib/audit';
import { getRagService } from '../services/rag-refresh';
import { ensureMaterialCategoryIcon } from '../services/category_icon';
import { httpError } from '../lib/http-error';
import { requireAnyScopes } from '../middleware/scope';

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

/** 创建用户请求 */
export const AdminUserCreateSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  is_enabled: z.boolean().default(true),
});

/** 更新用户请求 */
export const AdminUserPatchSchema = z.object({
  email: z.string().email().optional(),
  is_enabled: z.boolean().optional(),
});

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
  const userId = c.get('userId');
  const db = c.env.DB;

  const user = await db
    .prepare('SELECT is_admin FROM users WHERE id = ?')
    .bind(userId)
    .first<{ is_admin: number }>();

  if (!user || !user.is_admin) {
    return httpError(c, 403, 'Admin required');
  }
  const path = c.req.path;
  const backupScoped = /\/backups\/(?:upload-db|upload-snapshot|artifacts)$/.test(path);
  const denied = backupScoped
    ? requireAnyScopes(c, ['ops_write', 'app_write'], [])
    : requireAnyScopes(c, ['ops_write'], []);
  if (denied) return denied;

  await next();
});

// Health check endpoint
adminRouter.get('/health', async (c) => {
  const db = c.env.DB;
  
  try {
    await db.prepare('SELECT 1').first();
    
    // 直接返回 UTC 时间，前端 formatIsoDateTime 用 new Date().getHours() 自动转本地时间
    // 不做任何时区偏移计算，避免 DB 中 timezone_offset 值不准确导致时间错误
    
    // 查询在线用户数（5分钟内有活动视为在线）
    let onlineCount = 0;
    try {
      const onlineThreshold = new Date(Date.now() - DEVICE_ONLINE_WINDOW_MS).toISOString();
      const onlineResult = await db
        .prepare(`SELECT COUNT(DISTINCT user_id) as count 
                  FROM devices 
                  WHERE last_seen_at > ?`)
        .bind(onlineThreshold)
        .first<{ count: number }>();
      onlineCount = onlineResult?.count || 0;
    } catch {}
    
    return c.json({
      status: 'ok',
      db: 'connected',
      online_ws_users: onlineCount,
      time: new Date().toISOString(),
    });
  } catch (error) {
    return c.json({
      status: 'error',
      db: 'disconnected',
      online_ws_users: 0,
      time: new Date().toISOString(),
    }, 503);
  }
});

// ---------------------------------------------------------------------------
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
    db.prepare('SELECT COUNT(DISTINCT sync_id) as cnt FROM user_account_projection').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(DISTINCT sync_id) as cnt FROM user_category_projection').first<{ cnt: number }>(),
    db.prepare('SELECT COUNT(DISTINCT sync_id) as cnt FROM user_tag_projection').first<{ cnt: number }>(),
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
  const q = c.req.query('q') ?? null;
  const status = c.req.query('status') ?? null;
  const limit = boundedInt(c.req.query('limit'), 100, 1, 1000);
  const offset = boundedInt(c.req.query('offset'), 0, 0, 1_000_000);

  let whereClause = 'WHERE 1=1';
  const params: (string | number)[] = [];

  if (q) {
    whereClause += ' AND (u.email LIKE ? OR p.display_name LIKE ?)';
    params.push(`%${q}%`, `%${q}%`);
  }
  if (status === 'enabled') {
    whereClause += ' AND u.is_enabled = 1';
  } else if (status === 'disabled') {
    whereClause += ' AND u.is_enabled = 0';
  }

  const rows = await db
    .prepare(
      `SELECT u.id, u.email, u.is_admin, u.is_enabled, u.created_at,
              p.display_name, p.avatar_file_id, p.avatar_version
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       ${whereClause}
       ORDER BY u.created_at DESC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, limit, offset)
    .all<{
      id: string;
      email: string;
      is_admin: number;
      is_enabled: number;
      created_at: string;
      display_name: string | null;
      avatar_file_id: string | null;
      avatar_version: number | null;
    }>();

  const totalRow = await db.prepare('SELECT COUNT(*) as cnt FROM users').first<{ cnt: number }>();

  const items: AdminUserOut[] = rows.results.map((row) => ({
    id: row.id,
    email: row.email,
    is_admin: Boolean(row.is_admin),
    is_enabled: Boolean(row.is_enabled),
    created_at: row.created_at,
    display_name: row.display_name,
    avatar_url: row.avatar_file_id,
    avatar_version: row.avatar_version ?? 0,
  }));

  return c.json({ total: totalRow?.cnt ?? 0, items });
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
adminRouter.post('/users', zValidator('json', AdminUserCreateSchema), async (c) => {
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();

  // 检查邮箱是否已存在
  const existing = await db
    .prepare('SELECT id FROM users WHERE email = ?')
    .bind(req.email.toLowerCase())
    .first();

  if (existing) {
    return httpError(c, 409, 'User email exists');
  }

  const userId = randomUUID();
  const passwordHash = await hashPassword(req.password);

  await db.batch([
    db.prepare(
      `INSERT INTO users (id, email, password_hash, is_admin, is_enabled, created_at)
       VALUES (?, ?, ?, 0, ?, ?)`
    ).bind(userId, req.email.toLowerCase(), passwordHash, req.is_enabled ? 1 : 0, serverNow),
    db.prepare(
      `INSERT INTO user_profiles (user_id, display_name, avatar_version)
       VALUES (?, ?, 0)`
    ).bind(userId, req.email.split('@')[0]),
  ]);

  await insertAuditLog({ db, userId: c.get('userId'), action: 'admin_user_create', entityType: 'user', entityId: userId, details: { email: req.email.toLowerCase() } });

  return c.json({
    id: userId,
    email: req.email.toLowerCase(),
    is_admin: false,
    is_enabled: req.is_enabled,
    created_at: serverNow,
    display_name: null,
    avatar_url: null,
    avatar_version: 0,
  } as AdminUserOut);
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
adminRouter.patch('/users/:id', zValidator('json', AdminUserPatchSchema), async (c) => {
  const db = c.env.DB;
  const userId = c.req.param('id');
  const req = c.req.valid('json');

  const user = await db
    .prepare('SELECT id FROM users WHERE id = ?')
    .bind(userId)
    .first();

  if (!user) {
    return httpError(c, 404, 'User not found');
  }

  // 阻止禁用管理员用户（与原版对齐）
  if (req.is_enabled === false) {
    const targetUser = await db.prepare('SELECT is_admin FROM users WHERE id = ?').bind(userId).first<{ is_admin: number }>();
    if (targetUser?.is_admin) {
      return httpError(c, 400, 'Cannot disable an admin user');
    }
  }

  if (req.email) {
    // 检查新邮箱是否被占用
    const existing = await db
      .prepare('SELECT id FROM users WHERE email = ? AND id != ?')
      .bind(req.email.toLowerCase(), userId)
      .first();

    if (existing) {
      return httpError(c, 409, 'Email already in use');
    }

    await db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(req.email.toLowerCase(), userId).run();
  }

  if (req.is_enabled !== undefined) {
    await db
      .prepare('UPDATE users SET is_enabled = ? WHERE id = ?')
      .bind(req.is_enabled ? 1 : 0, userId)
      .run();
  }

  // 返回更新后的用户
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.is_admin, u.is_enabled, u.created_at,
              p.display_name, p.avatar_file_id, p.avatar_version
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = ?`
    )
    .bind(userId)
    .first<{
      id: string;
      email: string;
      is_admin: number;
      is_enabled: number;
      created_at: string;
      display_name: string | null;
      avatar_file_id: string | null;
      avatar_version: number | null;
    }>();

  if (!row) {
    return httpError(c, 404, 'User not found');
  }

  const response: AdminUserOut = {
    id: row.id,
    email: row.email,
    is_admin: Boolean(row.is_admin),
    is_enabled: Boolean(row.is_enabled),
    created_at: row.created_at,
    display_name: row.display_name,
    avatar_url: row.avatar_file_id,
    avatar_version: row.avatar_version ?? 0,
  };

  await insertAuditLog({ db, userId: c.get('userId'), action: 'admin_user_patch', entityType: 'user', entityId: userId, details: { changes: Object.keys(req).filter(k => (req as any)[k] !== undefined) } });
  return c.json(response);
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

  // 不能删除自己
  const currentUserId = c.get('userId');
  if (userId === currentUserId) {
    return httpError(c, 400, 'Cannot delete current admin user');
  }

  const user = await db.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first();

  if (!user) {
    return httpError(c, 404, 'User not found');
  }

  // 阻止删除管理员用户（与原版对齐）
  const targetUser = await db.prepare('SELECT is_admin FROM users WHERE id = ?').bind(userId).first<{ is_admin: number }>();
  if (targetUser?.is_admin) {
    return httpError(c, 400, 'Cannot delete an admin user');
  }

  const now = nowUtc();

  // 软删除（与原版对齐：禁用而非物理删除）
  await db
    .prepare('UPDATE users SET is_enabled = 0, is_admin = 0 WHERE id = ?')
    .bind(userId)
    .run();

  // 撤销该用户的所有 refresh tokens
  await db
    .prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .bind(now, userId)
    .run();

  // 撤销该用户的所有设备
  await db
    .prepare('UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .bind(now, userId)
    .run();

  await insertAuditLog({ db, userId: c.get('userId'), action: 'admin_user_delete', entityType: 'user', entityId: userId, details: { soft_delete: true } });

  return c.json({ id: userId, email: null, is_admin: false, is_enabled: false, created_at: null });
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
  const view = c.req.query('view') ?? 'deduped';
  const activeWithinDays = boundedInt(c.req.query('active_within_days'), 30, 0, 3650);

  let whereClause = 'd.revoked_at IS NULL';
  const bindParams: (string | number)[] = [];

  if (activeWithinDays > 0) {
    const cutoff = new Date(Date.now() - activeWithinDays * 24 * 60 * 60 * 1000).toISOString();
    whereClause += ' AND d.last_seen_at >= ?';
    bindParams.push(cutoff);
  }

  // 支持前端已有的筛选参数
  const userId = c.req.query('user_id');
  if (userId) {
    whereClause += ' AND d.user_id = ?';
    bindParams.push(userId);
  }
  const onlineOnly = c.req.query('online_only') === 'true';
  if (onlineOnly) {
    const onlineThreshold = new Date(Date.now() - DEVICE_ONLINE_WINDOW_MS).toISOString();
    whereClause += ' AND d.last_seen_at > ?';
    bindParams.push(onlineThreshold);
  }

  const stmt = db.prepare(
    `SELECT d.id, d.name, d.platform, d.app_version, d.os_version, d.device_model,
            d.last_ip, d.created_at, d.last_seen_at,
            u.id as user_id, u.email as user_email
     FROM devices d
     JOIN users u ON d.user_id = u.id
     WHERE ${whereClause}
     ORDER BY d.last_seen_at DESC`
  );
  const rows = await (bindParams.length > 0 ? stmt.bind(...bindParams) : stmt).all<{
      id: string;
      name: string;
      platform: string;
      app_version: string | null;
      os_version: string | null;
      device_model: string | null;
      last_ip: string | null;
      created_at: string;
      last_seen_at: string;
      user_id: string;
      user_email: string;
    }>();

  const onlineThreshold = new Date(Date.now() - DEVICE_ONLINE_WINDOW_MS).toISOString();

  if (view === 'sessions') {
    const items = rows.results.map((row) => ({
      id: row.id,
      name: row.name,
      platform: row.platform,
      app_version: row.app_version,
      os_version: row.os_version,
      device_model: row.device_model,
      last_ip: row.last_ip,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at,
      is_online: row.last_seen_at > onlineThreshold,
      user_id: row.user_id,
      user_email: row.user_email,
      session_count: 1,
    }));
    return c.json({ total: items.length, items });
  }

  // deduped 视图 — 按 (user_id, name, platform, device_model, os_version, app_version) 分组
  const norm = (v: string | null) => (v || '').trim().toLowerCase() || '__empty__';
  const groups = new Map<string, typeof rows.results>();
  for (const row of rows.results) {
    const key = [row.user_id, row.name, row.platform, row.device_model, row.os_version, row.app_version].map(norm).join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  const items: Array<{
    id: string; name: string; platform: string; app_version: string | null;
    os_version: string | null; device_model: string | null; last_ip: string | null;
    created_at: string; last_seen_at: string; is_online: boolean;
    user_id: string; user_email: string; session_count: number;
  }> = [];

  for (const bucket of groups.values()) {
    const primary = bucket[0]; // 已按 last_seen_at DESC 排序
    items.push({
      id: primary.id,
      name: primary.name,
      platform: primary.platform,
      app_version: primary.app_version,
      os_version: primary.os_version,
      device_model: primary.device_model,
      last_ip: primary.last_ip,
      created_at: primary.created_at,
      last_seen_at: primary.last_seen_at,
      is_online: primary.last_seen_at > onlineThreshold,
      user_id: primary.user_id,
      user_email: primary.user_email,
      session_count: bucket.length,
    });
  }

  items.sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
  return c.json({ total: items.length, items });
});

// ---------------------------------------------------------------------------
// GET /admin/devices/online - 在线设备统计
// ---------------------------------------------------------------------------

adminRouter.get('/devices/online', async (c) => {
  const db = c.env.DB;

  const onlineThreshold = new Date(Date.now() - DEVICE_ONLINE_WINDOW_MS).toISOString();

  const result = await db
    .prepare(
      `SELECT COUNT(*) as total_online,
              COUNT(DISTINCT user_id) as unique_users
       FROM devices
       WHERE revoked_at IS NULL AND last_seen_at > ?`
    )
    .bind(onlineThreshold)
    .first<{ total_online: number; unique_users: number }>();

  return c.json({
    total_online: result?.total_online ?? 0,
    unique_users: result?.unique_users ?? 0,
    online_threshold_seconds: DEVICE_ONLINE_WINDOW_MS / 1000,
  });
});

// ---------------------------------------------------------------------------
// GET /admin/logs - 获取最近日志（简化版）
// ---------------------------------------------------------------------------

/**
 * 获取最近的日志条目
 *
 * 功能说明：
 * - 返回最近的审计日志
 * - 用于管理员排查问题
 */
// 修改用户密码
export const AdminUserPasswordChangeSchema = z.object({
  admin_password: z.string(),
  new_password: z.string().min(8),
});
adminRouter.post('/users/:id/password', zValidator('json', AdminUserPasswordChangeSchema), async (c) => {
  const db = c.env.DB;
  const userId = c.req.param('id');
  const { admin_password, new_password } = c.req.valid('json');
  const currentUserId = c.get('userId');

  // 验证当前管理员的密码
  const currentUser = await db
    .prepare('SELECT id, password_hash FROM users WHERE id = ?')
    .bind(currentUserId)
    .first<{ id: string; password_hash: string }>();

  if (!currentUser) {
    return httpError(c, 404, 'User not found');
  }

  const passwordValid = await verifyPassword(currentUser.password_hash, admin_password);
  if (!passwordValid) {
    return httpError(c, 401, 'Admin password mismatch');
  }

  // 检查目标用户是否存在
  const targetUser = await db
    .prepare('SELECT id FROM users WHERE id = ?')
    .bind(userId)
    .first();

  if (!targetUser) {
    return httpError(c, 404, 'User not found');
  }

  // 密码更新与 refresh token 吊销必须是同一事务。
  const newPasswordHash = await hashPassword(new_password);
  const revokeAt = new Date().toISOString();
  await db.batch([
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(newPasswordHash, userId),
    db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(revokeAt, userId),
  ]);

  // 返回更新后的用户信息
  const updatedUser = await db
    .prepare(
      `SELECT u.id, u.email, u.is_admin, u.is_enabled, u.created_at,
              p.display_name, p.avatar_file_id, p.avatar_version
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = ?`
    )
    .bind(userId)
    .first<{
      id: string;
      email: string;
      is_admin: number;
      is_enabled: number;
      created_at: string;
      display_name: string | null;
      avatar_file_id: string | null;
      avatar_version: number | null;
    }>();

  if (!updatedUser) {
    return httpError(c, 404, 'User not found');
  }

  const response: AdminUserOut = {
    id: updatedUser.id,
    email: updatedUser.email,
    is_admin: Boolean(updatedUser.is_admin),
    is_enabled: Boolean(updatedUser.is_enabled),
    created_at: updatedUser.created_at,
    display_name: updatedUser.display_name,
    avatar_url: updatedUser.avatar_file_id,
    avatar_version: updatedUser.avatar_version ?? 0,
  };

  return c.json(response);
});

adminRouter.get('/logs', async (c) => {
  const limit = boundedInt(c.req.query('limit'), 500, 1, 1000);
  const level = c.req.query('level');
  const q = c.req.query('q');
  const source = c.req.query('source');
  const sinceSeq = boundedInt(c.req.query('since_seq'), 0, 0, Number.MAX_SAFE_INTEGER);

  // 从 LogBuffer DO（内存 ring buffer）读日志 —— 对齐原版「内存，重启清零」。
  // 审计事件（insertAuditLog）仍在 D1 持久化，但普通日志/请求日志只进内存。
  const doId = c.env.BEECOUNT_DO.idFromName('log-global');
  const stub = c.env.BEECOUNT_DO.get(doId);
  const params = new URLSearchParams({ limit: String(limit) });
  if (level && level !== 'ALL') params.set('level', level);
  if (source) params.set('source', source);
  if (sinceSeq > 0) params.set('since_seq', String(sinceSeq));
  const resp = await stub.fetch(`https://do/log/get?${params.toString()}`);
  const data = await resp.json() as {
    logs: Array<{ id: number; level: string; source: string; message: string; timestamp: string }>;
    total: number;
  };

  const items = data.logs
    .filter((l) => !q || l.message.includes(q) || l.source.includes(q))
    .map((l) => ({
      seq: l.id,
      ts: l.timestamp,
      level: l.level || 'INFO',
      logger: l.source || 'audit',
      message: l.message,
      ledger_id: null,
      user_id: null,
      device_id: null,
      metadata: {} as Record<string, unknown>,
    }));

  return c.json({
    items,
    capacity: 1000,
    latest_seq: items.length > 0 ? items[items.length - 1].seq : 0,
  });
});

// ---------------------------------------------------------------------------
// POST /admin/backups/create - 创建本地备份快照
// ---------------------------------------------------------------------------

export const BackupCreateSchema = z.object({
  ledger_id: z.string(),
  note: z.string().optional(),
});

adminRouter.post('/backups/create', zValidator('json', BackupCreateSchema), async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const { ledger_id: ledgerId, note } = c.req.valid('json');
  const serverNow = nowUtc();

  if (!ledgerId) {
    return httpError(c, 400, 'ledger_id is required');
  }

  const ledger = await db
    .prepare('SELECT id, external_id FROM ledgers WHERE user_id = ? AND external_id = ?')
    .bind(userId, ledgerId)
    .first<{ id: string; external_id: string }>();

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  const transactions = await db
    .prepare('SELECT * FROM read_tx_projection WHERE ledger_id = ?')
    .bind(ledger.id)
    .all();
  const accounts = await db
    .prepare('SELECT * FROM user_account_projection WHERE user_id = ?')
    .bind(userId)
    .all();
  const categories = await db
    .prepare('SELECT * FROM user_category_projection WHERE user_id = ?')
    .bind(userId)
    .all();
  const tags = await db
    .prepare('SELECT * FROM user_tag_projection WHERE user_id = ?')
    .bind(userId)
    .all();
  const budgets = await db
    .prepare('SELECT * FROM read_budget_projection WHERE ledger_id = ?')
    .bind(ledger.id)
    .all();

  const snapshotData = {
    ledger_external_id: ledger.external_id,
    transactions: transactions.results,
    accounts: accounts.results,
    categories: categories.results,
    tags: tags.results,
    budgets: budgets.results,
    exported_at: serverNow,
  };

  const snapshotJson = JSON.stringify(snapshotData);
  const snapshotId = randomUUID();

  await db
    .prepare(
      `INSERT INTO backup_snapshots (id, user_id, ledger_id, snapshot_json, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(snapshotId, userId, ledger.id, snapshotJson, note || `Admin backup ${serverNow}`, serverNow)
    .run();

  return c.json({
    snapshot_id: snapshotId,
    ledger_id: ledger.external_id,
    created_at: serverNow,
  }, 201);
});

// ---------------------------------------------------------------------------
// GET /admin/backups/artifacts - 列出备份产物（对齐原版，读 backup_artifacts 表）
// ---------------------------------------------------------------------------

adminRouter.get('/backups/artifacts', async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const ledgerId = c.req.query('ledger_id') || undefined;
  const kind = c.req.query('kind') || undefined;
  const limit = boundedInt(c.req.query('limit'), 100, 1, 500);

  let q = `SELECT a.id, a.user_id, a.ledger_id, a.kind, a.file_name, a.content_type,
                  a.checksum_sha256, a.size_bytes, a.metadata_json, a.created_at,
                  l.external_id
           FROM backup_artifacts a
           LEFT JOIN ledgers l ON l.id = a.ledger_id`;
  const conds = ['a.user_id = ?'];
  const p: unknown[] = [userId];

  if (ledgerId) {
    // ledger_id 是 external_id（前端传的），先查内部 id
    const led = await db.prepare('SELECT id FROM ledgers WHERE user_id = ? AND external_id = ?').bind(userId, ledgerId).first<{ id: string }>();
    if (!led) return c.json([]);
    conds.push('a.ledger_id = ?');
    p.push(led.id);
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
    let metadata: Record<string, unknown> = {};
    try { metadata = row.metadata_json ? JSON.parse(row.metadata_json) : {}; } catch { /* ignore */ }
    const meta = { ...metadata };
    const note = typeof meta.note === 'string' ? meta.note : null;
    delete meta.note;
    return {
      id: row.id,
      ledger_id: row.external_id || row.ledger_id || '',
      kind: row.kind,
      file_name: row.file_name,
      content_type: row.content_type,
      checksum: row.checksum_sha256,
      size: row.size_bytes,
      created_at: row.created_at,
      created_by: row.user_id,
      note,
      metadata: meta,
    };
  });

  return c.json(items);
});

// ---------------------------------------------------------------------------
// POST /admin/backups/restore - 恢复备份
// ---------------------------------------------------------------------------

export const BackupRestoreSchema = z.object({
  snapshot_id: z.string(),
  device_id: z.string().optional(),
});

// 恢复时把快照中的账户/分类/标签/预算整体回写（按 user/ledger 范围 wipe+repopulate），
// 对齐上游“恢复带回整个账本”的语义；快照行即投影表的完整行，列名一一对应。
async function restoreProjectionEntities(
  db: D1Database, table: string, rows: unknown, deleteSql: string, deleteArg: string,
  overrides: Record<string, string> = {},
): Promise<void> {
  await db.prepare(deleteSql).bind(deleteArg).run();
  if (!Array.isArray(rows)) return;
  for (const raw of rows) {
    const merged = { ...(raw as Record<string, unknown>), ...overrides };
    const cols = Object.keys(merged).filter((k) => merged[k] !== undefined && merged[k] !== null);
    if (cols.length === 0) continue;
    const placeholders = cols.map(() => '?').join(',');
    await db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders})`)
      .bind(...cols.map((c) => merged[c] as string | number | null)).run();
  }
}

adminRouter.post('/backups/restore', zValidator('json', BackupRestoreSchema), async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const { snapshot_id: artifact_id, device_id } = c.req.valid('json');
  const serverNow = nowUtc();

  const snapshot = await db
    .prepare('SELECT * FROM backup_snapshots WHERE id = ?')
    .bind(artifact_id)
    .first<{ id: string; user_id: string; ledger_id: string; snapshot_json: string }>();

  if (!snapshot) {
    // 对齐原版 restore：404 "Snapshot not found"
    return httpError(c, 404, 'Snapshot not found');
  }

  // 对齐原版：json.loads 不捕获解析异常 —— 损坏快照直接抛，走全局 500 INTERNAL_ERROR
  const snapshotData = JSON.parse(snapshot.snapshot_json) as Record<string, unknown>;

  const ledgerExternalId = (snapshotData as { ledger_external_id?: string }).ledger_external_id;

  let targetLedger = await db
    .prepare('SELECT id, external_id FROM ledgers WHERE user_id = ? AND external_id = ?')
    .bind(userId, ledgerExternalId)
    .first<{ id: string; external_id: string }>();

  if (!targetLedger) {
    targetLedger = await db
      .prepare('SELECT id, external_id FROM ledgers WHERE user_id = ? LIMIT 1')
      .bind(userId)
      .first<{ id: string; external_id: string }>();
  }

  if (!targetLedger) {
    return httpError(c, 404, 'Ledger not found');
  }

  let restoredTransactions = 0;

  const transactions = (snapshotData as { transactions?: unknown[] }).transactions;
  if (Array.isArray(transactions)) {
    for (const tx of transactions) {
      const txRecord = tx as Record<string, unknown>;
      const syncId = txRecord.sync_id as string;
      if (!syncId) continue;

      // restore all transactions from snapshot

      await db
        .prepare('DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
        .bind(targetLedger.id, syncId)
        .run();

      const txAcc = normalizeTransactionAccounts(txRecord.tx_type as string, txRecord as unknown as TxAccountColumns);

      await db
        .prepare(
          `INSERT OR REPLACE INTO read_tx_projection
           (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note,
            category_sync_id, category_name, category_kind,
            account_sync_id, account_name,
            from_account_sync_id, from_account_name,
            to_account_sync_id, to_account_name,
            tags_csv, tag_sync_ids_json, attachments_json, tx_index, source_change_id,
            exclude_from_stats, exclude_from_budget,
            created_by_user_id, last_edited_by_user_id,
            currency_code, native_amount)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          targetLedger.id, syncId, userId,
          txRecord.tx_type, txRecord.amount, txRecord.happened_at, txRecord.note ?? null,
          txRecord.category_sync_id ?? null, txRecord.category_name ?? null, txRecord.category_kind ?? null,
          txAcc.account_sync_id, txAcc.account_name,
          txAcc.from_account_sync_id, txAcc.from_account_name,
          txAcc.to_account_sync_id, txAcc.to_account_name,
          txRecord.tags_csv ?? null, txRecord.tag_sync_ids_json ?? null, txRecord.attachments_json ?? null,
          txRecord.tx_index ?? 0, txRecord.source_change_id ?? 0,
          // 缺省 False（列是 NOT NULL，不能绑 NULL）
          txRecord.exclude_from_stats ? 1 : 0,
          txRecord.exclude_from_budget ? 1 : 0,
          txRecord.created_by_user_id ?? null, txRecord.last_edited_by_user_id ?? null,
          txRecord.currency_code ?? null, txRecord.native_amount ?? null,
        )
        .run();

      restoredTransactions++;
    }
  }

  // 恢复整个账本：账户/分类/标签按 user_id 整体回写，预算按 ledger_id 整体回写
  await restoreProjectionEntities(db, 'user_account_projection', (snapshotData as { accounts?: unknown }).accounts, 'DELETE FROM user_account_projection WHERE user_id = ?', userId, { user_id: userId });
  const rawCategories = (snapshotData as { categories?: unknown }).categories;
  const normalizedCategories = Array.isArray(rawCategories)
    ? rawCategories.map((raw) => {
        if (!raw || typeof raw !== 'object') return raw;
        const row = raw as Record<string, unknown>;
        const normalized = ensureMaterialCategoryIcon({
          name: row.name, icon: row.icon, iconType: row.icon_type,
        });
        return { ...row, icon: normalized.icon };
      })
    : rawCategories;
  await restoreProjectionEntities(db, 'user_category_projection', normalizedCategories, 'DELETE FROM user_category_projection WHERE user_id = ?', userId, { user_id: userId });
  await restoreProjectionEntities(db, 'user_tag_projection', (snapshotData as { tags?: unknown }).tags, 'DELETE FROM user_tag_projection WHERE user_id = ?', userId, { user_id: userId });
  await restoreProjectionEntities(db, 'read_budget_projection', (snapshotData as { budgets?: unknown }).budgets, 'DELETE FROM read_budget_projection WHERE ledger_id = ?', targetLedger.id, { ledger_id: targetLedger.id });

  await insertAuditLog({
    db, userId, ledgerId: targetLedger.id, action: 'restore', entityType: 'backup_snapshot',
    details: { artifact_id, restored_transactions: restoredTransactions },
  });

  return c.json({
    restored: true,
    ledger_id: ledgerExternalId,
    change_id: 0,
  });
});

// ---------------------------------------------------------------------------
// GET /admin/sync/errors - 查看同步错误
// ---------------------------------------------------------------------------

adminRouter.get('/sync/errors', async (c) => {
  const db = c.env.DB;
  const limit = boundedInt(c.req.query('limit'), 100, 1, 1000);

  const rows = await db
    .prepare(
      `SELECT sc.change_id, sc.user_id, sc.ledger_id, sc.entity_type, sc.entity_sync_id,
              sc.action, sc.payload_json, sc.updated_at, sc.updated_by_device_id, sc.updated_by_user_id,
              l.external_id as ledger_external_id, l.name as ledger_name, u.email as user_email
       FROM sync_changes sc
       LEFT JOIN ledgers l ON l.id = sc.ledger_id
       LEFT JOIN users u ON u.id = sc.user_id
       WHERE sc.action = 'delete'
          OR sc.payload_json = '{}'
          OR sc.payload_json IS NULL
       ORDER BY sc.change_id DESC
       LIMIT ?`
    )
    .bind(limit)
    .all<{
      change_id: number;
      user_id: string;
      ledger_id: string;
      entity_type: string;
      entity_sync_id: string;
      action: string;
      payload_json: string;
      updated_at: string;
      updated_by_device_id: string | null;
      updated_by_user_id: string | null;
      ledger_external_id: string | null;
      ledger_name: string | null;
      user_email: string | null;
    }>();

  const errors = rows.results.map((row) => ({
    change_id: row.change_id,
    entity_type: row.entity_type,
    entity_sync_id: row.entity_sync_id,
    action: row.action,
    error_type: row.action === 'delete' ? 'delete_tombstone' : 'empty_payload',
    updated_at: row.updated_at,
    device_id: row.updated_by_device_id,
    user_id: row.user_id,
    user_email: row.user_email,
    ledger_id: row.ledger_external_id,
    ledger_name: row.ledger_name,
  }));

  return c.json({ errors, count: errors.length });
});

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
  const checkLatest = c.req.query('check_latest') === 'true';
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
  const body = await c.req.json().catch(() => ({ records: [] }));
  const { clean } = await import('../services/data-cleanup/cleaner');
  const result = await clean(db, body.records || [], c.env.R2, c.get('userId'));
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
  const recentChanges = boundedInt(c.req.query('recent_changes'), 20, 1, 100);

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
    const rawJson = payload ? JSON.stringify(payload) : '';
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
      updated_at: snapshotRow.updated_at ?? null,
      source: metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? ((metadata as Record<string, unknown>).source ?? null)
        : null,
      entity_counts: {
        accounts: count('accounts'),
        categories: count('categories'),
        tags: count('tags'),
        items: count('items'),
      },
      raw_preview: rawJson ? rawJson.slice(0, 500) : '',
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
      updated_at: row.updated_at ?? null,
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
