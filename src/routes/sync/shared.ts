/**
 * 同步协议共享工具：常量 / 类型 / 版本门控 / 纯函数辅助。
 */
import { serverLogger } from '../../lib/logger';
import { httpErrorPayload } from '../../lib/http-error';
import { extractClientAppVersion, isVersionBelow, resolveVersionPolicy, type VersionPolicy } from '../../version';
import { getRequestId } from '../../lib/request-id';

export const CODE_VERSION = 'v1.3-projection-fix';

// ===========================
// 辅助函数
// ===========================

/**
 * 将字符串或 Date 转换为 UTC Date 对象
 * @param dt - 日期字符串或 Date 对象
 * @returns UTC 时区的 Date
 */
export function toUtcDate(dt: string | Date): Date {
  const d = typeof dt === 'string' ? new Date(dt) : dt;
  return new Date(d.toISOString());
}

/**
 * 获取当前 UTC 时间
 * @returns ISO 格式 UTC 时间字符串
 */
export function nowUtc(): string {
  return new Date().toISOString();
}

/**
 * 序列化为 JSON 字符串（用于 payload_json 存储）
 * @param obj - 任意对象
 * @returns JSON 字符串
 */
export function safeJsonStringify(obj: unknown): string {
  return JSON.stringify(obj);
}

/** 空串/undefined/null 统一归一为 null —— 对齐原版：无值字段是 NULL 而非空字符串 */
export function nullOr(v: unknown): unknown {
  const s = v as string | null | undefined;
  if (s == null) return null;
  if (typeof v === 'string' && s.trim() === '') return null;
  return v;
}

/** 对齐原版 projection._as_str：None/空白 → None，其余 strip 后落库（无值字段是 NULL 而非空字符串） */
export function asStr(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s || null;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveTagsCsv(
  db: D1Database,
  tags: string | null,
  tagIds: string[] | null,
  preloaded?: Map<string, string>,
): Promise<string | null> {
  if (!tags && !tagIds?.length) return null;
  const parts = (tags ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const nameMap: Record<string, string> = {};
  const uuidParts = parts.filter((p) => UUID_RE.test(p));
  if (uuidParts.length > 0 && !preloaded) {
    const rows = await db.prepare(`SELECT sync_id, name FROM user_tag_projection WHERE sync_id IN (${uuidParts.map(() => '?').join(',')})`).bind(...uuidParts).all<{ sync_id: string; name: string }>();
    for (const r of rows.results) nameMap[r.sync_id] = r.name;
  }
  const resolved = parts.map((p) => (UUID_RE.test(p) ? (preloaded?.get(p) ?? nameMap[p] ?? p) : p));
  return resolved.length > 0 ? resolved.join(',') : null;
}

export const USER_GLOBAL_LEDGER_SENTINEL = '__user_global__';
export const USER_GLOBAL_TYPES = ['category', 'account', 'tag', 'exchange_rate_override'];

/** SQLite 用 0/1 存储布尔值，Flutter 期望 bool — 统一转换 */
export const BOOL_KEYS = ['enabled', 'exclude_from_stats', 'exclude_from_budget', 'is_default', 'hidden', 'excludeFromTotal', 'income_is_red'];
export function convertBooleans<T extends Record<string, unknown>>(row: T): T {
  for (const k of BOOL_KEYS) {
    if (typeof row[k] === 'number') (row as any)[k] = row[k] === 1;
  }
  return row;
}

export function isUserGlobalType(entityType: string): boolean {
  return USER_GLOBAL_TYPES.includes(entityType);
}

/**
 * 将数组拆分成更小的批次
 */
export function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

/**
 * 补全 transaction payload 中缺失的 createdByUserId/updatedByUserId
 * 从 read_tx_projection 表查询，与原版 _enrich_tx_payloads_with_user_ids 对齐
 */
export async function enrichTxPayloadsWithUserIds(
  db: D1Database,
  rows: Array<{ entity_type: string; ledger_id: string | null; entity_sync_id: string; payload_json: string }>
): Promise<void> {
  // 收集需要补全的 (ledger_id, sync_id) 对
  const pending: Array<{ ledgerId: string; syncId: string; idx: number }> = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    if (row.entity_type !== 'transaction' || !row.ledger_id) continue;
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(row.payload_json); } catch { continue; }
    if (payload.createdByUserId && payload.updatedByUserId) continue;
    pending.push({ ledgerId: row.ledger_id, syncId: row.entity_sync_id, idx });
  }
  if (pending.length === 0) return;

  // 批量查询 projection（含 last_edited_by_user_id）
  const syncIds = [...new Set(pending.map(p => p.syncId))];
  const ledgerIds = [...new Set(pending.map(p => p.ledgerId))];
  const placeholdersSid = syncIds.map(() => '?').join(',');
  const placeholdersLid = ledgerIds.map(() => '?').join(',');
  const projRows = await db.prepare(
    `SELECT ledger_id, sync_id, created_by_user_id, last_edited_by_user_id FROM read_tx_projection
     WHERE sync_id IN (${placeholdersSid}) AND ledger_id IN (${placeholdersLid})`
  ).bind(...syncIds, ...ledgerIds)
    .all<{ ledger_id: string; sync_id: string; created_by_user_id: string | null; last_edited_by_user_id: string | null }>();

  const projMap = new Map<string, { cb: string | null; eb: string | null }>();
  for (const r of projRows.results) {
    projMap.set(`${r.ledger_id}:${r.sync_id}`, { cb: r.created_by_user_id, eb: r.last_edited_by_user_id });
  }

  // 补全 payload
  for (const { ledgerId, syncId, idx } of pending) {
    const entry = projMap.get(`${ledgerId}:${syncId}`);
    if (!entry) continue;
    try {
      const payload = JSON.parse(rows[idx].payload_json);
      if (!payload.createdByUserId && entry.cb) payload.createdByUserId = entry.cb;
      if (!payload.updatedByUserId && entry.eb) payload.updatedByUserId = entry.eb;
      rows[idx] = { ...rows[idx], payload_json: JSON.stringify(payload) };
    } catch { /* skip */ }
  }
}


// ===========================
// 类型定义
// ===========================

export type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  BEECOUNT_DO: DurableObjectNamespace;
  R2?: R2Bucket;
  NODE_ENV?: string;
  // #151 / #156：App 版本兼容策略（版本号与门槛均为代码常量，env 不参与上报/门控）
  APP_VERSION?: string;
  MIN_APP_VERSION?: string;
  RECOMMENDED_APP_VERSION?: string;
};

export type Variables = {
  userId: string;
};

export type SyncDeviceVersionRow = { id: string; app_version: string | null; platform: string | null };

export type SyncChangeOutWinner = {
  change_id: number;
  ledger_id: string;
  entity_type: string;
  entity_sync_id: string;
  action: string;
  payload: Record<string, unknown>;
  updated_at: string;
  updated_by_device_id: string | null;
  scope: string;
};

export type LatestChangeRow = {
  change_id: number;
  updated_at: string;
  updated_by_device_id: string | null;
  action: string;
  payload_json: string | null;
  scope: string;
  user_id: string;
  ledger_id: string | null;
  entity_type: string;
  entity_sync_id: string;
};

// ===========================
// 路由定义
// ===========================


export function upgradeRequiredBody(
  c: { req: { header(name: string): string | undefined } },
  policy: VersionPolicy,
  clientAppVersion: string | null,
) {
  const message = `BeeCount App ${policy.minAppVersion} or newer is required`;
  // 对齐上游 #151 sync_client_version_check 的 dict detail：
  // message 进 envelope，code/server_version/min/recommended/client_app_version
  // 平铺为顶层额外字段；error.code 由 426 → APP_UPGRADE_REQUIRED 状态映射解析
  return {
    ...httpErrorPayload(426, message, getRequestId(c)),
    code: 'app_upgrade_required',
    server_version: policy.version,
    min_app_version: policy.minAppVersion,
    recommended_app_version: policy.recommendedAppVersion,
    client_app_version: clientAppVersion,
  };
}

/**
 * 从 X-BeeCount-App-Version 请求头刷新 Device.app_version 并强制最低 App 版本；
 * 低于 MIN_APP_VERSION 时返回 426 响应（调用方直接 return），否则返回 null。
 * - header 优先；无 header 且设备平台不是 web 时回退用落库的 app_version；
 * - web 平台设备（或无设备上下文）只按 header 校验，不受移动端最低版本约束。
 */
export async function syncClientVersionCheck(
  c: {
    req: { header(name: string): string | undefined };
    env: { DB: D1Database; APP_VERSION?: string; MIN_APP_VERSION?: string; RECOMMENDED_APP_VERSION?: string };
    json(body: unknown, status?: number): Response;
  },
  device: SyncDeviceVersionRow | null,
): Promise<Response | null> {
  const headerVersion = extractClientAppVersion((name) => c.req.header(name));
  if (device && headerVersion && device.app_version !== headerVersion) {
    await c.env.DB.prepare('UPDATE devices SET app_version = ? WHERE id = ?')
      .bind(headerVersion, device.id)
      .run();
    device.app_version = headerVersion;
  }

  let effectiveVersion = headerVersion;
  if (effectiveVersion === null && device && (device.platform ?? '').trim().toLowerCase() !== 'web') {
    effectiveVersion = device.app_version;
  }

  const policy = resolveVersionPolicy(c.env);
  if (isVersionBelow(effectiveVersion, policy.minAppVersion)) {
    return c.json(upgradeRequiredBody(c, policy, effectiveVersion), 426);
  }
  return null;
}
