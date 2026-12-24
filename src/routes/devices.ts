/**
 * 设备路由模块 - 实现 BeeCount Cloud 设备管理接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /devices 端点：
 * - GET  /devices       - 列出当前用户的所有设备
 * - DELETE /devices/:id - 撤销设备（使其 token 失效）
 *
 * 功能说明：
 * - 设备在登录时自动创建/更新
 * - 设备存储 last_seen_at / last_ip 等信息
 * - 撤销设备会使其 refresh_token 失效
 *
 * @module routes/devices
 */

import { Hono } from 'hono';

import { allowAppRwScopes, requireAnyScopes } from '../middleware/scope';
import { listSyncFailures } from '../services/sync-health';
import { httpError, validationError } from '../lib/http-error';
import { parseUtcMs, toPydanticUtcIso } from '../lib/datetime';

// ===========================
// 辅助函数
// ===========================

/** 获取当前 UTC 时间 */
function nowUtc(): string {
  return new Date().toISOString();
}

/** SQLAlchemy SQLite 读回的 DateTime(timezone=False) 经 Pydantic 序列化为无时区后缀的 UTC ISO。 */
function toNaiveUtcIso(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const ms = parseUtcMs(value);
  if (ms === null) return value;
  const iso = new Date(ms).toISOString();
  return iso.replace(/\.(\d{3})Z$/, (_m, frac: string) => (frac === '000' ? '' : `.${frac}000`));
}


// ===========================
// 类型定义
// ===========================

/** 设备输出 */
interface DeviceOut {
  id: string;
  name: string;
  platform: string;
  app_version: string | null;
  os_version: string | null;
  device_model: string | null;
  last_ip: string | null;
  last_seen_at: string;
  created_at: string;
  session_count: number;
}

// ===========================
// 路由定义
// ===========================

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
};

type Variables = {
  userId: string;
};

const devicesRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ---------------------------------------------------------------------------
// GET /devices - 列出用户所有设备
// ---------------------------------------------------------------------------

/**
 * 获取当前用户的所有设备列表
 *
 * 功能说明：
 * - 返回所有未撤销的设备（revoked_at IS NULL）
 * - 包含设备元信息和最后活跃时间
 * - 按最后活跃时间倒序
 *
 * 响应字段：
 * - id: 设备 ID
 * - name: 设备名称
 * - platform: 平台（ios/android/web/...)
 * - app_version / os_version / device_model: 版本信息
 * - last_ip / last_seen_at: 最后活跃信息
 * - created_at: 首次登录时间
 * - session_count: session 数量（简化版始终为 1）
 */
devicesRouter.get('/', async (c) => {
  const denied = requireAnyScopes(c, ['ops_write'], allowAppRwScopes(c) ? ['app_write'] : []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const viewRaw = c.req.query('view');
  if (viewRaw !== undefined && viewRaw !== 'deduped' && viewRaw !== 'sessions') {
    return validationError(c, [{
      type: 'literal_error', loc: ['query', 'view'],
      msg: "Input should be 'deduped' or 'sessions'",
    }]);
  }
  const view = viewRaw ?? 'deduped';
  const daysRaw = c.req.query('active_within_days');
  let activeWithinDays = 30;
  if (daysRaw !== undefined) {
    const trimmedDays = String(daysRaw).trim();
    if (!/^[+-]?\d+$/.test(trimmedDays)) {
      return validationError(c, [{
        type: 'int_parsing', loc: ['query', 'active_within_days'],
        msg: 'Input should be a valid integer, unable to parse string as an integer',
        input: daysRaw,
      }]);
    }
    const parsed = Number(trimmedDays);
    if (!Number.isFinite(parsed)) {
      return validationError(c, [{
        type: 'int_parsing', loc: ['query', 'active_within_days'],
        msg: 'Input should be a valid integer, unable to parse string as an integer',
        input: daysRaw,
      }]);
    }
    if (parsed < 0) {
      return validationError(c, [{
        type: 'greater_than_equal', loc: ['query', 'active_within_days'],
        msg: 'Input should be greater than or equal to 0',
        input: parsed, ctx: { ge: 0 },
      }]);
    }
    activeWithinDays = parsed;
  }

  // 计算活跃时间窗口（0 表示不过滤，与原版对齐）；按解析后的 datetime 比较，
  // 兼容 naive `YYYY-MM-DD HH:MM:SS` 与带时区 ISO 混存。
  const cutoffMs = activeWithinDays > 0
    ? Date.now() - activeWithinDays * 24 * 60 * 60 * 1000 : null;

  const rawRows = await db.prepare(
    `SELECT id, name, platform, app_version, os_version, device_model,
            last_ip, last_seen_at, created_at
     FROM devices
     WHERE user_id = ? AND revoked_at IS NULL
     ORDER BY last_seen_at DESC`,
  ).bind(userId).all<{
    id: string;
    name: string;
    platform: string;
    app_version: string | null;
    os_version: string | null;
    device_model: string | null;
    last_ip: string | null;
    last_seen_at: string;
    created_at: string;
  }>();
  const sortMs = (row: { last_seen_at: string }): number => parseUtcMs(row.last_seen_at) ?? 0;
  const filtered = rawRows.results
    .filter((row) => cutoffMs === null || sortMs(row) >= cutoffMs)
    .slice()
    .sort((a, b) => sortMs(b) - sortMs(a));
  const rows = { results: filtered };

  // deduped 视图：按 (user_id, name, platform, device_model, os_version, app_version) 分组
  if (view === 'deduped') {
    const grouped = new Map<string, { primary: typeof rows.results[0]; count: number }>();
    for (const row of rows.results) {
      const norm = (v: string | null | undefined) => (v || '').trim().toLowerCase() || '__empty__';
      const key = [
        norm(row.name), norm(row.platform), norm(row.device_model),
        norm(row.os_version), norm(row.app_version),
      ].join('|');
      const existing = grouped.get(key);
      if (existing) {
        existing.count++;
      } else {
        grouped.set(key, { primary: row, count: 1 });
      }
    }
    const result: DeviceOut[] = [];
    for (const { primary, count } of grouped.values()) {
      result.push({
        id: primary.id,
        name: primary.name,
        platform: primary.platform,
        app_version: primary.app_version,
        os_version: primary.os_version,
        device_model: primary.device_model,
        last_ip: primary.last_ip,
        last_seen_at: toNaiveUtcIso(primary.last_seen_at) as string,
        created_at: toNaiveUtcIso(primary.created_at) as string,
        session_count: count,
      });
    }
    // 按 last_seen_at 倒序排列（与原版对齐）
    result.sort((a, b) => (parseUtcMs(b.last_seen_at) ?? 0) - (parseUtcMs(a.last_seen_at) ?? 0));
    return c.json(result);
  }

  // sessions 视图：返回所有记录
  const result: DeviceOut[] = rows.results.map((row) => ({
    id: row.id,
    name: row.name,
    platform: row.platform,
    app_version: row.app_version,
    os_version: row.os_version,
    device_model: row.device_model,
    last_ip: row.last_ip,
    last_seen_at: toNaiveUtcIso(row.last_seen_at) as string,
    created_at: toNaiveUtcIso(row.created_at) as string,
    session_count: 1,
  }));

  return c.json(result);
});

// GET /devices/:id/sync-health - 设备同步失败连续计数（对齐上游 1.10.x devices.py）
devicesRouter.get('/:id/sync-health', async (c) => {
  const denied = requireAnyScopes(c, ['web_read'], []);
  if (denied) return denied;

  const userId = c.get('userId');
  const db = c.env.DB;
  const deviceId = c.req.param('id');

  const device = await db
    .prepare('SELECT id, name FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .bind(deviceId, userId)
    .first<{ id: string; name: string }>();
  if (!device) {
    return httpError(c, 404, 'Device not found');
  }

  return c.json({
    device_id: device.id,
    device_name: device.name,
    failures: await listSyncFailures(db, device.id),
  });
});

// POST /devices/:id/revoke - 撤销设备（与原版对齐）
devicesRouter.post('/:id/revoke', async (c) => {
  const denied = requireAnyScopes(c, ['ops_write'], allowAppRwScopes(c) ? ['app_write'] : []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const deviceId = c.req.param('id');
  const serverNow = nowUtc();

  const device = await db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .bind(deviceId, userId)
    .first<{ id: string }>();

  if (!device) {
    return httpError(c, 404, 'Device not found');
  }

  await db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').bind(serverNow, deviceId).run();
  await db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL').bind(serverNow, userId, deviceId).run();

  return c.json({ ok: true, device_id: deviceId });
});

export default devicesRouter;
