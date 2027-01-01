/**
 * 写路由模块 - 实现 BeeCount Cloud 写操作接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /write/* 端点：
 * - POST /write/ledgers                      - 创建账本
 * - PATCH /write/ledgers/:id                 - 更新账本元信息
 * - POST /write/transactions                 - 创建交易
 * - PATCH /write/transactions/:id            - 更新交易
 * - DELETE /write/transactions/:id           - 删除交易
 * - POST /write/transactions/batch           - 批量创建交易
 * - DELETE /write/transactions/batch         - 批量删除交易
 * - POST /write/accounts                      - 创建账户
 * - PATCH /write/accounts/:id                - 更新账户
 * - POST /write/categories                   - 创建分类
 * - PATCH /write/categories/:id             - 更新分类
 * - POST /write/tags                         - 创建标签
 * - PATCH /write/tags/:id                    - 更新标签
 * - POST /write/budgets                      - 创建预算
 * - PATCH /write/budgets/:id                - 更新预算
 *
 * 所有写操作都会：
 * 1. 生成 SyncChange 记录
 * 2. 同步刷新 projection 表
 * 3. 返回 WriteCommitMeta（base_change_id / new_change_id / server_timestamp）
 *
 * @module routes/write
 */
import { isValidPydanticDatetimeString, toPydanticUtcIso, toPythonUtcIso, toStorageUtcIso } from '../lib/datetime';
import { pydanticDatetimeSchema } from '../lib/pydantic-validation';

import { Hono } from 'hono';

import { normalizeTransactionAccounts } from '../lib/transaction-normalization';
import { newSyncId } from '../lib/sync-id';
import { resolveCategoryParent } from '../lib/category-parent';
import { ensureMaterialCategoryIcon, isMaterialIconType } from '../services/category_icon';
import { serverLogger } from '../lib/logger';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { insertAuditLog } from '../lib/audit';
import { deleteAttachmentObjects } from '../lib/attachment-r2';
import { isAttachmentStillReferenced } from '../lib/attachment-reference';
import { idempotencyMiddleware } from '../lib/idempotency';
import { apiValidator } from '../lib/api-validator';
import { httpError, validationError } from '../lib/http-error';
import { getRateSnapshot } from '../mcp/exchange-rate';
import { getRequestId } from '../lib/request-id';

/** 空串/undefined/null 统一归一为 null —— 对齐原版：无值字段是 NULL 而非空字符串 */
function nullOr(v: unknown): unknown {
  const s = v as string | null | undefined;
  if (s == null) return null;
  if (typeof v === 'string' && s.trim() === '') return null;
  return v;
}

/** 从 attachments 数组提取 cloudFileId（对齐上游 file_ids 提取） */
function collectCloudFileIds(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  const ids: string[] = [];
  for (const a of attachments) {
    if (a && typeof a === 'object' && typeof (a as Record<string, unknown>).cloudFileId === 'string') {
      ids.push((a as Record<string, unknown>).cloudFileId as string);
    }
  }
  return ids;
}

/**
 * 无引用附件 GC（对齐原版 gc_orphan_attachments_for_ledger）：对给定 fileId 逐个检查——
 * 仍被本账本任何 tx 的 attachments_json 引用（cloudFileId）则保留；
 * 否则删 R2/远端文件 + 删 attachment_files 行。best-effort，失败不影响主流程。
 */
async function gcOrphanAttachmentsByFileIds(
  db: D1Database,
  env: { R2?: R2Bucket },
  ledger: { id: string },
  fileIds: string[],
): Promise<void> {
  try {
    const attRows = await db.prepare(
      'SELECT id, storage_path, sha256 FROM attachment_files WHERE ledger_id = ?'
    ).bind(ledger.id).all<{ id: string; storage_path: string; sha256: string | null }>();
    for (const fid of fileIds) {
      const att = attRows.results.find(r => r.id === fid);
      if (!att) continue;
      // 按 ledger 而不是 user 扫 —— 对齐原版 _fileid_still_referenced_in_ledger：
      // 共享账本里 Editor 上传的附件 user_id=Editor，但投影行可能挂在 owner user_id 下，
      // 按 user 过滤会漏判 → 误删共享附件。
      const stillReferenced = await isAttachmentStillReferenced({
        db,
        fileId: fid,
        sha256: att.sha256,
        scope: { ledgerId: ledger.id },
      });
      if (stillReferenced) continue;
      // 无其他引用，安全删除（统一入口：覆盖 R2 + WebDAV/S3/B2/FTP/SFTP 所有远端）
      if (att.storage_path) {
        try { await deleteAttachmentObjects(db, env, att); } catch {}
      }
      await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fid).run();
    }
  } catch (err) {
    serverLogger.warn('src.routers.write', `[WRITE] gc_orphan_attachments failed (best-effort): ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ===========================
// WS 广播 helper（与原版 broadcast_to_ledger 对齐）
// ===========================

async function broadcastWriteEvent(c: any, ledgerId: string, changeId: number): Promise<void> {
  const db: D1Database = c.env.DB;
  const ledger = await db.prepare('SELECT external_id FROM ledgers WHERE id = ?').bind(ledgerId).first<{ external_id: string }>();
  if (!ledger) return;

  const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?').bind(ledgerId).all<{ user_id: string }>();
  const ledgerRow = await db.prepare('SELECT user_id FROM ledgers WHERE id = ?').bind(ledgerId).first<{ user_id: string }>();
  const allUserIds = new Set([ledgerRow?.user_id, ...members.results.map((m: any) => m.user_id)].filter(Boolean));

  const payload = {
    type: 'sync_change',
    ledgerId: ledger.external_id,
    serverCursor: changeId,
    serverTimestamp: new Date().toISOString(),
  };

  for (const uid of allUserIds) {
    // DO broadcast
    try {
      const doId = c.env.BEECOUNT_DO.idFromName(`ws-${uid}`);
      const doStub = c.env.BEECOUNT_DO.get(doId);
      await doStub.fetch(new Request('https://dummy/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: JSON.stringify(payload) }),
      }));
    } catch {}
    // ws-manager broadcast
    try {
      const { getWsManager } = await import('../lib/ws-manager');
      await getWsManager().broadcastToUser(uid, payload);
    } catch {}
  }
}

async function broadcastSharedResourceEvents(
  c: any,
  ownerUserId: string,
  events: Array<{ resource_type: string; action: string; sync_id: string; payload: unknown }>
): Promise<void> {
  if (events.length === 0) return;
  const db: D1Database = c.env.DB;
  // 查 owner 作为 owner 的共享账本（member_count > 1）
  const sharedLedgers = await db.prepare(
    `SELECT l.id, l.external_id FROM ledgers l
     JOIN ledger_members lm ON l.id = lm.ledger_id
     WHERE l.user_id = ?
     GROUP BY l.id, l.external_id
     HAVING COUNT(lm.user_id) > 1`
  ).bind(ownerUserId).all<{ id: string; external_id: string }>();

  for (const sl of sharedLedgers.results) {
    const members = await db.prepare('SELECT user_id, role FROM ledger_members WHERE ledger_id = ?').bind(sl.id).all<{ user_id: string; role: string }>();
    for (const m of members.results) {
      if (m.role === 'owner') continue;
      for (const ev of events) {
        const basePayload = ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
          ? { ...(ev.payload as Record<string, unknown>), syncId: ev.sync_id }
          : ev.payload;
        const evPayload = ev.resource_type === 'account' && ev.action !== 'delete'
          && basePayload && typeof basePayload === 'object' && !Array.isArray(basePayload)
          ? { ...(basePayload as Record<string, unknown>), initialBalance: 0.0 }
          : basePayload;
        const msg = { type: 'shared_resource_change', ledgerId: sl.external_id, resourceType: ev.resource_type, action: ev.action, payload: evPayload };
        try {
          const doId = c.env.BEECOUNT_DO.idFromName(`ws-${m.user_id}`);
          const doStub = c.env.BEECOUNT_DO.get(doId);
          await doStub.fetch(new Request('https://dummy/broadcast', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: JSON.stringify(msg) }) }));
        } catch {}
        try {
          const { getWsManager } = await import('../lib/ws-manager');
          await getWsManager().broadcastToUser(m.user_id, msg);
        } catch {}
      }
    }
  }
}


/** 共享账本写交易防御性校验（#180）：非 Owner 传入的 account/category id 必须属于账本 Owner 字典。 */
async function validateSharedLedgerTxReferences(
  db: D1Database,
  ledger: Record<string, any>,
  userId: string,
  payload: Record<string, any>,
): Promise<string | null> {
  if (String(ledger.user_id ?? '') === userId) return null;
  const accountIds: Array<[string, string]> = [];
  for (const field of ['account_id', 'from_account_id', 'to_account_id']) {
    const raw = payload[field];
    if (typeof raw === 'string' && raw.trim()) accountIds.push([field, raw.trim()]);
  }
  if (accountIds.length > 0) {
    const ids = [...new Set(accountIds.map(([, id]) => id))];
    const ph = ids.map(() => '?').join(',');
    const rows = await db
      .prepare(`SELECT sync_id FROM user_account_projection WHERE user_id = ? AND sync_id IN (${ph})`)
      .bind(ledger.user_id, ...ids)
      .all<{ sync_id: string }>();
    const existing = new Set(rows.results.map(r => r.sync_id));
    for (const [field, sid] of accountIds) {
      if (!existing.has(sid)) {
        return `write validation failed: ${field} does not belong to ledger owner's accounts`;
      }
    }
  }
  const rawCat = payload.category_id;
  if (typeof rawCat === 'string' && rawCat.trim()) {
    const exists = await db
      .prepare('SELECT sync_id FROM user_category_projection WHERE user_id = ? AND sync_id = ?')
      .bind(ledger.user_id, rawCat.trim())
      .first<{ sync_id: string }>();
    if (!exists) {
      return "write validation failed: category_id does not belong to ledger owner's categories";
    }
  }
  return null;
}

// ===========================
// 辅助函数
// ===========================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveTagsCsv(db: D1Database, tags: string | string[] | null, tagIds: string[] | null): Promise<string | null> {
  if (!tags && !tagIds?.length) return null;
  let parts: string[];
  if (Array.isArray(tags)) {
    parts = tags.map(t => String(t).trim()).filter(Boolean);
  } else {
    parts = (tags ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  }
  if (parts.length === 0) return null;
  const nameMap: Record<string, string> = {};
  const uuidParts = parts.filter((p) => UUID_RE.test(p));
  if (uuidParts.length > 0) {
    const rows = await db.prepare(`SELECT sync_id, name FROM user_tag_projection WHERE sync_id IN (${uuidParts.map(() => '?').join(',')})`).bind(...uuidParts).all<{ sync_id: string; name: string }>();
    for (const r of rows.results) nameMap[r.sync_id] = r.name;
  }
  const resolved = parts.map((p) => (UUID_RE.test(p) ? (nameMap[p] ?? p) : p));
  return resolved.length > 0 ? resolved.join(',') : null;
}

/** Python datetime.isoformat() 风格 UTC 时间：+00:00 后缀，毫秒非 0 补 6 位微秒 */
function toUtcIso(value: string | number | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().replace('Z', '+00:00');
  const iso = d.toISOString();
  return iso.replace(/\.(\d{3})Z$/, (_m, ms: string) =>
    ms === '000' ? '+00:00' : `.${ms}000+00:00`,
  );
}

/** 获取当前 UTC 时间 */
function nowUtc(): string {
  return toUtcIso(new Date());
}

/** 给单个用户所有 WS 连接广播（DO + isolate 本地 ws-manager）。 */
async function broadcastToUser(c: any, userId: string, payload: Record<string, unknown>): Promise<void> {
  try {
    const doId = c.env.BEECOUNT_DO.idFromName(`ws-${userId}`);
    const doStub = c.env.BEECOUNT_DO.get(doId);
    await doStub.fetch(new Request('https://dummy/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: JSON.stringify(payload) }),
    }));
  } catch { /* best-effort */ }
  try {
    const { getWsManager } = await import('../lib/ws-manager');
    await getWsManager().broadcastToUser(userId, payload);
  } catch { /* best-effort */ }
}

/** 序列化为 JSON */
function safeJsonStringify(obj: unknown): string {
  return JSON.stringify(obj);
}

/** 写请求设备 id：缺省 web-console（对齐上游 Header alias） */
function writeDeviceId(c: any): string {
  return c.req.header('X-Device-ID') || 'web-console';
}

/** 取合法写账本：按 LedgerMember 角色过滤，忽略已软删账本（对齐 get_accessible_ledger_by_external_id）。 */
async function findLedger(
  db: D1Database,
  userId: string,
  ledgerId: string,
  roles: 'owner' | 'write' = 'write',
): Promise<{ id: string; external_id: string } & Record<string, unknown> | null> {
  const roleClause = roles === 'owner' ? "lm.role = 'owner'" : "lm.role IN ('owner', 'editor')";
  const row = await db.prepare(
    `SELECT l.* FROM ledgers l
     JOIN ledger_members lm ON l.id = lm.ledger_id
     WHERE l.external_id = ? AND lm.user_id = ? AND ${roleClause}
       AND NOT EXISTS (
         SELECT 1 FROM sync_changes sc
         WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
           AND sc.action = 'delete'
           AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                               WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
       )`
  ).bind(ledgerId, userId).first<{ id: string; external_id: string } & Record<string, unknown>>();
  return row ?? null;
}

/** Python strip + 必填名归一化；空值抛 ValueError 对应 400。 */
function normalizeName(raw: unknown): string | null {
  const value = raw == null ? '' : String(raw).trim();
  return value ? value : null;
}

/** Python _to_float / _to_optional_float 近似 */
function pyFloatOrNull(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function pyFloat(raw: unknown): number {
  const n = pyFloatOrNull(raw);
  return n ?? 0;
}

function pyIntOrNull(raw: unknown): number | null {
  if (raw == null || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (/^[+-]?[0-9]+$/.test(s)) return parseInt(s, 10);
    const n = Number(s);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

/** Python _as_str：空串转 null */
function asStrOrNull(raw: unknown): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  return s ? s : null;
}

/** Python _normalize_tx_tags（字符串/数组、trim、保序去重） */
function normalizeTxTags(raw: unknown): string | null {
  if (raw == null) return null;
  let parts: string[];
  if (Array.isArray(raw)) {
    parts = raw.map((v) => String(v).trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    parts = raw.split(',').map((v) => v.trim()).filter(Boolean);
  } else {
    return null;
  }
  const dedup = [...new Set(parts)];
  return dedup.length ? dedup.join(',') : null;
}

/** Python _to_iso8601：naive 视作 UTC，输出 +00:00 ISO。无效字符串回退当前时间。 */
function toIso8601(raw: unknown): string {
  if (raw instanceof Date) return toPythonUtcIso(raw) as string;
  if (typeof raw === 'string' && raw.trim()) {
    const value = raw.trim();
    if (isValidPydanticDatetimeString(value)) return toPythonUtcIso(value) as string;
  }
  return toPythonUtcIso(new Date()) as string;
}

/** Python json.dumps(sort_keys=True, ensure_ascii=False) 默认分隔符 (", ", ": ") */
function pyJsonDumps(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(', ')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}: ${pyJsonDumps(obj[k])}`).join(', ')}}`;
}

/** 投影交易行 → 上游 snapshot item（条件键语义，对齐 snapshot_builder.build）。 */
function txSnapshotItem(row: Record<string, any>): Record<string, any> {
  const item: Record<string, any> = {
    syncId: row.sync_id,
    type: row.tx_type,
    amount: Number(row.amount ?? 0),
    happenedAt: toIso8601(row.happened_at),
    excludeFromStats: Boolean(row.exclude_from_stats),
    excludeFromBudget: Boolean(row.exclude_from_budget),
  };
  if (row.note !== null && row.note !== undefined) item.note = row.note;
  if (row.category_sync_id) item.categoryId = row.category_sync_id;
  if (row.category_name) item.categoryName = row.category_name;
  if (row.category_kind) item.categoryKind = row.category_kind;
  if (row.account_sync_id) item.accountId = row.account_sync_id;
  if (row.account_name) item.accountName = row.account_name;
  if (row.from_account_sync_id) item.fromAccountId = row.from_account_sync_id;
  if (row.from_account_name) item.fromAccountName = row.from_account_name;
  if (row.to_account_sync_id) item.toAccountId = row.to_account_sync_id;
  if (row.to_account_name) item.toAccountName = row.to_account_name;
  if (row.tags_csv) item.tags = row.tags_csv;
  if (row.tag_sync_ids_json) {
    try {
      const ids = JSON.parse(String(row.tag_sync_ids_json));
      if (Array.isArray(ids) && ids.length > 0) item.tagIds = ids;
    } catch { /* ignore */ }
  }
  if (row.attachments_json) {
    try {
      const atts = JSON.parse(String(row.attachments_json));
      if (Array.isArray(atts) && atts.length > 0) item.attachments = atts;
    } catch { /* ignore */ }
  }
  if (row.tx_index) item.txIndex = row.tx_index;
  if (row.created_by_user_id) item.createdByUserId = row.created_by_user_id;
  if (row.currency_code) item.currencyCode = row.currency_code;
  if (row.native_amount !== null && row.native_amount !== undefined) item.nativeAmount = Number(row.native_amount);
  return item;
}

/** 对齐 transaction_normalization.normalize_transaction_accounts（camelCase item）。 */
function normalizeCamelTxAccounts(item: Record<string, any>): Record<string, any> {
  const kind = item.txType || item.tx_type || item.type || 'expense';
  if (kind === 'transfer') {
    item.accountId = null;
    item.accountName = null;
  } else {
    item.fromAccountId = null;
    item.fromAccountName = null;
    item.toAccountId = null;
    item.toAccountName = null;
  }
  return item;
}

/** 上游 full_transaction_change：note/tags/tagIds 显式默认 + 账户规范化。 */
function fullTxChange(item: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { note: null, tags: '', tagIds: [], ...item };
  return normalizeCamelTxAccounts(out);
}

/** 投影交易行 → 规范完整 SyncChange payload。 */
function txChangePayloadFromRow(row: Record<string, any>): string {
  return safeJsonStringify(fullTxChange(txSnapshotItem(row)));
}

/** 写 SyncChange（含 scope/device/user）并返回 change_id */
async function insertChange(
  db: D1Database,
  opts: {
    userId: string; ledgerId: string | null; scope: 'user' | 'ledger';
    entityType: string; entitySyncId: string; action: 'upsert' | 'delete';
    payloadJson: string; now: string; actorUserId: string; deviceId: string;
  },
): Promise<number> {
  const res = await db.prepare(
    `INSERT INTO sync_changes
     (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    opts.userId, opts.ledgerId, opts.entityType, opts.entitySyncId, opts.action,
    opts.payloadJson, opts.now, opts.actorUserId, opts.deviceId, opts.scope,
  ).run();
  return res.meta.last_row_id as number;
}

/** 账号投影行 → snapshot item（条件键，对齐 snapshot_builder.build）。 */
function accountSnapshotItem(row: Record<string, any>): Record<string, any> {
  const item: Record<string, any> = { syncId: row.sync_id, name: row.name ?? '' };
  if (row.account_type) item.type = row.account_type;
  if (row.currency) item.currency = row.currency;
  if (row.initial_balance !== null && row.initial_balance !== undefined) item.initialBalance = Number(row.initial_balance);
  if (row.note) item.note = row.note;
  if (row.credit_limit !== null && row.credit_limit !== undefined) item.creditLimit = Number(row.credit_limit);
  if (row.billing_day !== null && row.billing_day !== undefined) item.billingDay = Number(row.billing_day);
  if (row.payment_due_day !== null && row.payment_due_day !== undefined) item.paymentDueDay = Number(row.payment_due_day);
  if (row.billing_day_rule) item.billingDayRule = row.billing_day_rule;
  if (row.bank_name) item.bankName = row.bank_name;
  if (row.card_last_four) item.cardLastFour = row.card_last_four;
  item.hidden = Boolean(row.hidden);
  item.excludeFromTotal = Boolean(row.exclude_from_total);
  return item;
}

/** 创建账户请求 → snapshot item（对齐 snapshot_mutator.create_account）。 */
function accountCreateItem(req: Record<string, any>, name: string, syncId: string, userId: string): Record<string, any> {
  const rule = req.billing_day_rule === 'next_cycle' || req.billing_day_rule === 'current_cycle'
    ? req.billing_day_rule : null;
  return {
    syncId,
    name,
    type: asStrOrNull(req.account_type),
    currency: asStrOrNull(req.currency)?.toUpperCase() ?? null,
    initialBalance: pyFloatOrNull(req.initial_balance) ?? 0,
    note: asStrOrNull(req.note),
    creditLimit: pyFloatOrNull(req.credit_limit),
    billingDay: req.billing_day ?? null,
    paymentDueDay: req.payment_due_day ?? null,
    billingDayRule: rule,
    bankName: asStrOrNull(req.bank_name),
    cardLastFour: asStrOrNull(req.card_last_four),
    hidden: req.hidden != null ? Boolean(req.hidden) : false,
    excludeFromTotal: req.exclude_from_total != null ? Boolean(req.exclude_from_total) : false,
    createdByUserId: userId,
    updatedByUserId: userId,
  };
}

/** 分类投影行 → snapshot item（条件键）。 */
function categorySnapshotItem(row: Record<string, any>): Record<string, any> {
  const item: Record<string, any> = { syncId: row.sync_id, name: row.name ?? '' };
  if (row.kind) item.kind = row.kind;
  if (row.level !== null && row.level !== undefined) item.level = Number(row.level);
  if (row.sort_order !== null && row.sort_order !== undefined) item.sortOrder = Number(row.sort_order);
  if (row.icon) item.icon = row.icon;
  if (row.icon_type) item.iconType = row.icon_type;
  if (row.custom_icon_path) item.customIconPath = row.custom_icon_path;
  if (row.icon_cloud_file_id) item.iconCloudFileId = row.icon_cloud_file_id;
  if (row.icon_cloud_sha256) item.iconCloudSha256 = row.icon_cloud_sha256;
  if (row.parent_name) item.parentName = row.parent_name;
  if (row.parent_sync_id) item.parentSyncId = row.parent_sync_id;
  return item;
}

/** 标签投影行 → snapshot item。 */
function tagSnapshotItem(row: Record<string, any>): Record<string, any> {
  const item: Record<string, any> = { syncId: row.sync_id, name: row.name ?? '' };
  if (row.color) item.color = row.color;
  return item;
}

/** 预算投影行 → snapshot item（条件键，对齐 snapshot_builder.build）。 */
function budgetSnapshotItem(row: Record<string, any>, ledgerExternalId: string): Record<string, any> {
  const item: Record<string, any> = { syncId: row.sync_id, ledgerSyncId: ledgerExternalId };
  if (row.budget_type) item.type = row.budget_type;
  if (row.category_sync_id) item.categoryId = row.category_sync_id;
  if (row.amount !== null && row.amount !== undefined) item.amount = Number(row.amount);
  if (row.period) item.period = row.period;
  if (row.start_day !== null && row.start_day !== undefined) item.startDay = Number(row.start_day);
  item.enabled = Boolean(row.enabled);
  return item;
}

/** 分类/标签/预算共用的父级判定（对齐 snapshot_mutator._category_is_child）。 */
function isChildCategory(row: Record<string, any>, parent: Record<string, any>): boolean {
  if (row.sync_id === parent.sync_id) return false;
  const parentId = String(row.parent_sync_id ?? '').trim();
  if (parentId) return parentId === parent.sync_id;
  const parentName = String(parent.name ?? '');
  return Boolean(parentName)
    && row.kind === parent.kind
    && String(row.parent_name ?? '').trim() === parentName.trim();
}

/** 对齐 snapshot_mutator._set_category_parent。返回 false 表示非法（400）。 */
function setCategoryParent(
  categories: Array<Record<string, any>>,
  category: Record<string, any>,
  payload: Record<string, any>,
  creating: boolean,
): boolean {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(payload, k);
  const explicit = creating || has('parent_sync_id') || has('parent_name');
  let parentId = String(category.parentSyncId ?? '').trim();
  let parentName = String(category.parentName ?? '').trim();
  if (has('parent_sync_id')) {
    parentId = String(payload.parent_sync_id ?? '').trim();
    parentName = String(payload.parent_name ?? '').trim();
  } else if (has('parent_name')) {
    const newName = String(payload.parent_name ?? '').trim();
    if (newName !== parentName) parentId = '';
    parentName = newName;
  }

  const candidates = categories.filter(row =>
    row.syncId !== category.syncId
    && row.kind === category.kind
    && (row.level ?? 1) === 1
    && !row.parentSyncId && !row.parentName,
  );
  let matches: Array<Record<string, any>>;
  if (parentId) matches = candidates.filter(row => row.syncId === parentId);
  else if (parentName) matches = candidates.filter(row => String(row.name ?? '').trim() === parentName);
  else matches = [];

  if (parentId || parentName) {
    if (matches.length !== 1) {
      if (explicit) return false;
      return true; // 未解析历史行保留，不猜父级
    }
    if (payload.level === 1) return false; // top-level category cannot have a parent
    category.parentSyncId = matches[0].syncId;
    category.parentName = matches[0].name;
    category.level = 2;
  } else if (explicit) {
    if (category.level === 2) return false; // child category requires a parent
    category.parentSyncId = null;
    category.parentName = null;
  }
  return true;
}

// ===========================
// Schema 定义// ===========================
// Schema 定义
// ===========================

/** 创建账本请求 */
const WriteLedgerCreateSchema = z.object({
  ledger_id: z.string().min(3).max(128).optional(),
  ledger_name: z.string().min(1).max(255),
  currency: z.string().min(1).max(16).default('CNY'),
  month_start_day: z.number().int().min(1).max(28).optional(),
});

/** 更新账本元信息请求 */
const WriteLedgerMetaUpdateSchema = z.object({
  base_change_id: z.number().int().min(0),
  request_id: z.string().max(128).nullable().optional(),
  ledger_name: z.string().min(1).max(255).nullable().optional(),
  currency: z.string().min(1).max(16).nullable().optional(),
  month_start_day: z.number().int().min(1).max(28).nullable().optional(),
});

/** 基础写请求（包含 base_change_id） */
const WriteBaseSchema = z.object({
  base_change_id: z.number().int().min(0),
  request_id: z.string().max(128).nullable().optional(),
});

/** 删除交易请求（expected_revision 对齐原版 _commit_write_fast_tx 乐观锁） */
const WriteTransactionDeleteSchema = WriteBaseSchema.extend({
  expected_revision: z.number().int().min(0).nullable().optional(),
});

/** 创建交易请求 */
const WriteTransactionCreateSchema = WriteBaseSchema.extend({
  ledger_id: z.string().optional(),
  tx_type: z.enum(['expense', 'income', 'transfer']).default('expense'),
  amount: z.number(),
  happened_at: pydanticDatetimeSchema(),
  note: z.string().nullable().optional(),
  category_name: z.string().nullable().optional(),
  category_kind: z.enum(['expense', 'income', 'transfer']).nullable().optional(),
  account_name: z.string().nullable().optional(),
  from_account_name: z.string().nullable().optional(),
  to_account_name: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  account_id: z.string().nullable().optional(),
  from_account_id: z.string().nullable().optional(),
  to_account_id: z.string().nullable().optional(),
  tags: z.union([z.string(), z.array(z.string())]).nullable().optional(),
  tag_ids: z.array(z.string()).nullable().optional(),
  attachments: z.array(z.record(z.any())).nullable().optional(),
  exclude_from_stats: z.boolean().optional(),
  exclude_from_budget: z.boolean().optional(),
  currency_code: z.string().nullable().optional(),
  currencyCode: z.string().nullable().optional(),
  native_amount: z.number().nullable().optional(),
  nativeAmount: z.number().nullable().optional(),
});

/** 更新交易请求 */
const WriteTransactionUpdateSchema = WriteBaseSchema.extend({
  tx_type: z.enum(['expense', 'income', 'transfer']).nullable().optional(),
  amount: z.number().nullable().optional(),
  happened_at: pydanticDatetimeSchema().nullable().optional(),
  note: z.string().nullable().optional(),
  category_name: z.string().nullable().optional(),
  category_kind: z.enum(['expense', 'income', 'transfer']).nullable().optional(),
  account_name: z.string().nullable().optional(),
  from_account_name: z.string().nullable().optional(),
  to_account_name: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  account_id: z.string().nullable().optional(),
  from_account_id: z.string().nullable().optional(),
  to_account_id: z.string().nullable().optional(),
  tags: z.union([z.string(), z.array(z.string())]).nullable().optional(),
  tag_ids: z.array(z.string()).nullable().optional(),
  attachments: z.array(z.record(z.any())).nullable().optional(),
  exclude_from_stats: z.boolean().optional(),
  exclude_from_budget: z.boolean().optional(),
  currency_code: z.string().nullable().optional(),
  currencyCode: z.string().nullable().optional(),
  native_amount: z.number().nullable().optional(),
  nativeAmount: z.number().nullable().optional(),
  expected_revision: z.number().int().min(0).nullable().optional(),
});

/** 创建账户请求 */
const WriteAccountCreateSchema = WriteBaseSchema.extend({
  name: z.string().min(1).max(255),
  account_type: z.string().nullable().optional(),
  currency: z.string().nullable().optional(),
  initial_balance: z.number().nullable().optional(),
  note: z.string().nullable().optional(),
  credit_limit: z.number().nullable().optional(),
  billing_day: z.number().int().min(1).max(31).nullable().optional(),
  payment_due_day: z.number().int().min(1).max(31).nullable().optional(),
  // #155：信用卡账单日当天消费归属偏好（非法枚举 422，对齐上游 BillingDayRule）
  billing_day_rule: z.enum(['next_cycle', 'current_cycle']).nullable().optional(),
  bank_name: z.string().nullable().optional(),
  card_last_four: z.string().max(8).nullable().optional(),
  hidden: z.boolean().optional(),
  exclude_from_total: z.boolean().optional(),
});

/** 更新账户请求 */
const WriteAccountUpdateSchema = WriteBaseSchema.extend({
  name: z.string().min(1).max(255).nullable().optional(),
  account_type: z.string().nullable().optional(),
  currency: z.string().nullable().optional(),
  initial_balance: z.number().nullable().optional(),
  note: z.string().nullable().optional(),
  credit_limit: z.number().nullable().optional(),
  billing_day: z.number().int().min(1).max(31).nullable().optional(),
  payment_due_day: z.number().int().min(1).max(31).nullable().optional(),
  // #155：信用卡账单日当天消费归属偏好（非法枚举 422，对齐上游 BillingDayRule）
  billing_day_rule: z.enum(['next_cycle', 'current_cycle']).nullable().optional(),
  bank_name: z.string().nullable().optional(),
  card_last_four: z.string().max(8).nullable().optional(),
  hidden: z.boolean().nullable().optional(),
  exclude_from_total: z.boolean().nullable().optional(),
});

/** 创建分类请求 */
const WriteCategoryCreateSchema = WriteBaseSchema.extend({
  name: z.string().min(1).max(255),
  kind: z.enum(['expense', 'income', 'transfer']),
  level: z.number().int().nullable().optional(),
  sort_order: z.number().int().nullable().optional(),
  icon: z.string().nullable().optional(),
  icon_type: z.string().nullable().optional(),
  custom_icon_path: z.string().nullable().optional(),
  icon_cloud_file_id: z.string().nullable().optional(),
  icon_cloud_sha256: z.string().nullable().optional(),
  parent_name: z.string().nullable().optional(),
  parent_sync_id: z.string().nullable().optional(),
});

/** 更新分类请求 */
const WriteCategoryUpdateSchema = WriteBaseSchema.extend({
  name: z.string().min(1).max(255).nullable().optional(),
  kind: z.enum(['expense', 'income', 'transfer']).nullable().optional(),
  level: z.number().int().nullable().optional(),
  sort_order: z.number().int().nullable().optional(),
  icon: z.string().nullable().optional(),
  icon_type: z.string().nullable().optional(),
  custom_icon_path: z.string().nullable().optional(),
  icon_cloud_file_id: z.string().nullable().optional(),
  icon_cloud_sha256: z.string().nullable().optional(),
  parent_name: z.string().nullable().optional(),
  parent_sync_id: z.string().nullable().optional(),
});

/** 创建标签请求 */
const WriteTagCreateSchema = WriteBaseSchema.extend({
  name: z.string().min(1).max(255),
  color: z.string().nullable().optional(),
});

/** 更新标签请求 */
const WriteTagUpdateSchema = WriteBaseSchema.extend({
  name: z.string().min(1).max(255).nullable().optional(),
  color: z.string().nullable().optional(),
});

/** 创建预算请求 */
const WriteBudgetCreateSchema = WriteBaseSchema.extend({
  type: z.enum(['total', 'category']),
  category_id: z.string().nullable().optional(),
  amount: z.number().gt(0),
  period: z.enum(['monthly', 'weekly', 'yearly']).default('monthly'),
  start_day: z.number().int().min(1).max(28).default(1),
  enabled: z.boolean().default(true),
});

/** 导出写请求 schema 供契约差分测试内省（与上游 pydantic 模型比对必填性/类型）。 */
export const writeRequestSchemas = {
  transactionCreate: WriteTransactionCreateSchema,
  categoryCreate: WriteCategoryCreateSchema,
  accountCreate: WriteAccountCreateSchema,
  tagCreate: WriteTagCreateSchema,
  budgetCreate: WriteBudgetCreateSchema,
};

/** 更新预算请求 */
const WriteBudgetUpdateSchema = WriteBaseSchema.extend({
  amount: z.number().gt(0).nullable().optional(),
  period: z.enum(['monthly', 'weekly', 'yearly']).nullable().optional(),
  start_day: z.number().int().min(1).max(28).nullable().optional(),
  enabled: z.boolean().nullable().optional(),
});

// ===========================
// 响应类型
// ===========================

/** 写操作提交元信息 */
interface WriteCommitMeta {
  ledger_id: string;
  base_change_id: number;
  new_change_id: number;
  server_timestamp: string;
  idempotency_replayed: boolean;
  entity_id: string | null;
}

// ===========================
// 路由定义
// ===========================

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  R2?: R2Bucket;
};

type Variables = {
  userId: string;
};

const writeRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// Idempotency-Key 幂等中间件（对齐上游 _prepare_write）：只对带 key 的幂等端点生效，
// 同 key 同 payload 重放 → replay 第一次响应；哈希不同 → 409。
writeRouter.use('*', idempotencyMiddleware);

// STRICT_BASE_CHANGE_ID 开关(默认关,对齐上游 test_write_no_strict_base):
// 关闭时忽略 base_change_id 过期(移动端 fullPush 抬高 latest 不会导致 web 重试 409);
// 开启时 base_change_id 落后于账本最新 change_id → 409。对不含 base_change_id 的端点跳过。
writeRouter.use('*', async (c, next) => {
  const strict = (c.env as any)?.STRICT_BASE_CHANGE_ID === 'true' || process.env.STRICT_BASE_CHANGE_ID === 'true';
  if (!strict) return next();

  const m = c.req.path.match(/\/ledgers\/([^/]+)\//);
  const ledgerExt = m ? decodeURIComponent(m[1]) : undefined;
  if (!ledgerExt) return next();
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body.base_change_id !== 'number') return next();

  const db = c.env.DB;
  const led = await db.prepare('SELECT id FROM ledgers WHERE external_id = ?').bind(ledgerExt).first<{ id: string }>();
  if (!led) return next();
  const latest = await db.prepare('SELECT MAX(change_id) AS m FROM sync_changes WHERE ledger_id = ?').bind(led.id).first<{ m: number | null }>();
  if ((body.base_change_id as number) !== (latest?.m ?? 0)) {
    // 对齐原版 strict_base_change_id 的 409：detail 是 {"message": "Write conflict",
    // "latest_change_id": N}，经 _http_exception_handler 展开成顶层额外字段
    const latestTsRow = await db.prepare('SELECT updated_at FROM sync_changes WHERE ledger_id = ? ORDER BY change_id DESC LIMIT 1')
      .bind(led.id).first<{ updated_at: string | null }>();
    return c.json({
      error: {
        code: 'WRITE_CONFLICT',
        message: 'Write conflict',
        request_id: getRequestId(c),
      },
      detail: 'Write conflict',
      latest_change_id: latest?.m ?? 0,
      latest_server_timestamp: latestTsRow?.updated_at ?? null,
    }, 409);
  }
  return next();
});

// ---------------------------------------------------------------------------
// POST /write/ledgers - 创建账本
// ---------------------------------------------------------------------------

/**
 * 创建新账本
 *
 * 功能说明：
 * - 如果 ledger_id 已存在（同一用户），返回现有账本信息
 * - 自动生成内部 ID
 * - 同步写入 ledgers 表和 SyncChange 表
 */
writeRouter.post('/ledgers', apiValidator('json', WriteLedgerCreateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  let ledgerExternalId = (req.ledger_id ?? `ledger_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`).trim();
  if (!ledgerExternalId) return httpError(c, 400, 'Ledger id is required');

  const existing = await db
    .prepare('SELECT id FROM ledgers WHERE user_id = ? AND external_id = ?')
    .bind(userId, ledgerExternalId)
    .first<{ id: string }>();
  if (existing) return httpError(c, 409, 'Ledger already exists');

  const rawName = normalizeName(req.ledger_name);
  if (!rawName) return httpError(c, 400, 'Ledger name is required');
  const name = rawName.slice(0, 255);
  const rawCurrency = (req.currency ?? 'CNY').trim().toUpperCase();
  const currency = (rawCurrency || 'CNY').slice(0, 16);
  const monthStartDay = req.month_start_day ?? 1;
  const ledgerId = crypto.randomUUID();

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(ledgerId, userId, ledgerExternalId, name, currency, monthStartDay, serverNow),
    db.prepare(
      `INSERT INTO ledger_members (ledger_id, user_id, role, joined_at)
       VALUES (?, ?, 'owner', ?)`
    ).bind(ledgerId, userId, serverNow),
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'ledger', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
    ).bind(
      userId, ledgerId, ledgerExternalId,
      safeJsonStringify({ ledgerName: name, currency, monthStartDay }),
      serverNow, userId, deviceId,
    ),
  ]);
  const newChangeId = batchResults[2].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId, action: 'create', entityType: 'ledger', entityId: ledgerExternalId,
    details: { name, currency },
  });
  await broadcastToUser(c, userId, {
    type: 'sync_change',
    ledgerId: ledgerExternalId,
    serverCursor: newChangeId,
    serverTimestamp: serverNow,
  });

  return c.json({
    ledger_id: ledgerExternalId,
    base_change_id: 0,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: ledgerExternalId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// PATCH /write/ledgers/:ledgerId - 更新账本元信息
// ---------------------------------------------------------------------------

/**
 * 更新账本元信息（名称、货币）
 */
writeRouter.patch('/ledgers/:ledgerId/meta', apiValidator('json', WriteLedgerMetaUpdateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const has = (k: string) => Object.prototype.hasOwnProperty.call(req, k);
  const oldName = String((ledger as any).name ?? '');
  const oldCurrency = String((ledger as any).currency ?? 'CNY');
  const oldMonthStart = Number((ledger as any).month_start_day ?? 1);
  const oldCurrencyUpper = oldCurrency.trim().toUpperCase();

  let newName: string | null = null;
  let newCurrency: string | null = null;
  let newMonthStart: number | null = null;
  if (has('ledger_name')) {
    const normalized = normalizeName(req.ledger_name);
    if (!normalized) return httpError(c, 400, 'Ledger name is required');
    newName = normalized.slice(0, 255);
  }
  if (has('currency')) {
    const normalized = (req.currency == null ? 'CNY' : String(req.currency)).trim().toUpperCase();
    newCurrency = (normalized || 'CNY').slice(0, 16);
  }
  if (has('month_start_day') && req.month_start_day !== null && req.month_start_day !== undefined) {
    newMonthStart = Number(req.month_start_day);
  }

  // 改主币种：重算本账本所有交易折算快照（对齐上游 mutate 行为；拉不到汇率退化 1:1）
  let rates: Record<string, number> = {};
  const newCurrencyUpper = newCurrency?.trim().toUpperCase() ?? null;
  if (newCurrencyUpper && newCurrencyUpper !== oldCurrencyUpper) {
    try {
      const snap = await getRateSnapshot(db, newCurrencyUpper, c.env as any);
      if (snap?.rates) {
        for (const [k, v] of Object.entries(snap.rates)) {
          const fv = Number(v);
          if (Number.isFinite(fv) && fv > 0) rates[String(k).toUpperCase()] = fv;
        }
      }
    } catch { rates = {}; }
  }

  const statements: any[] = [];
  let ledgerChangeIdx = -1;
  const changedLedgerRows: Array<{ row: Record<string, any>; item: Record<string, any> }> = [];
  if (newCurrencyUpper && newCurrencyUpper !== oldCurrencyUpper) {
    const txRows = await db.prepare(
      `SELECT * FROM read_tx_projection WHERE ledger_id = ? ORDER BY happened_at DESC, tx_index DESC`
    ).bind(ledger.id).all<Record<string, any>>();
    const base = newCurrencyUpper;
    for (const row of txRows.results ?? []) {
      const item = txSnapshotItem(row);
      const amount = pyFloat(row.amount);
      const cc = String(row.currency_code || oldCurrencyUpper).toUpperCase();
      let nextCurrencyCode = row.currency_code as string | null;
      let nextNative: number;
      if (cc === base) {
        nextNative = amount;
      } else {
        nextCurrencyCode = cc;
        const rate = rates[cc];
        nextNative = rate && rate > 0 ? amount / rate : amount;
      }
      const oldNative = row.native_amount == null ? null : Number(row.native_amount);
      const changed = (row.currency_code ?? null) !== (nextCurrencyCode ?? null)
        || oldNative === null || Number.isNaN(oldNative) || Math.abs(oldNative - nextNative) > 1e-12;
      if (!changed) continue;
      if (cc === base) {
        if (row.currency_code) item.currencyCode = row.currency_code;
      } else {
        item.currencyCode = cc;
      }
      item.nativeAmount = nextNative;
      changedLedgerRows.push({ row, item });
    }
  }

  if (newName !== null || newCurrency !== null || newMonthStart !== null) {
    const nextName = newName ?? oldName;
    const nextCurrency = newCurrency ?? oldCurrency;
    const nextMonthStart = newMonthStart ?? oldMonthStart;
    ledgerChangeIdx = statements.length;
    statements.push(
      db.prepare(
        `INSERT INTO sync_changes
         (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
         VALUES (?, ?, 'ledger', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
      ).bind(
        userId, ledger.id, ledger.external_id,
        safeJsonStringify({ ledgerName: nextName, currency: nextCurrency, monthStartDay: nextMonthStart }),
        serverNow, userId, deviceId,
      ),
      db.prepare(
        `UPDATE ledgers SET name = ?, currency = ?, month_start_day = ? WHERE id = ? AND user_id = ?`
      ).bind(nextName, nextCurrency, nextMonthStart, ledger.id, userId),
    );
  }

  // 交易级重算变更（ledger change 之后，对齐上游 _emit_entity_diffs 顺序）
  const changedTxSyncIdxs: number[] = [];
  for (const { row, item } of changedLedgerRows) {
    changedTxSyncIdxs.push(statements.length);
    const payload = fullTxChange(item);
    statements.push(
      db.prepare(
        `INSERT INTO sync_changes
         (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
         VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
      ).bind(
        userId, ledger.id, row.sync_id, safeJsonStringify(payload), serverNow, userId, deviceId,
      ),
      db.prepare(
        `UPDATE read_tx_projection SET
         currency_code = ?, native_amount = ?, source_change_id = (SELECT last_insert_rowid())
         WHERE ledger_id = ? AND sync_id = ?`
      ).bind(
        item.currencyCode ?? null, item.nativeAmount ?? null, ledger.id, row.sync_id,
      ),
    );
  }

  let newChangeId = 0;
  if (statements.length > 0) {
    const results = await db.batch(statements);
    if (changedTxSyncIdxs.length > 0) {
      newChangeId = results[changedTxSyncIdxs[changedTxSyncIdxs.length - 1]].meta.last_row_id as number;
    } else if (ledgerChangeIdx >= 0) {
      newChangeId = results[ledgerChangeIdx].meta.last_row_id as number;
    }
  } else {
    const latest = await db.prepare('SELECT MAX(change_id) AS m FROM sync_changes WHERE ledger_id = ?')
      .bind(ledger.id).first<{ m: number | null }>();
    newChangeId = latest?.m ?? 0;
  }

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'update', entityType: 'ledger', entityId: ledger.external_id,
    details: { name: newName, currency: newCurrency },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: ledger.external_id,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// DELETE /write/transactions/:id - 删除交易（必须在 DELETE /ledgers/:ledgerId 之前注册）
// ---------------------------------------------------------------------------

/**
 * 删除交易
 */
writeRouter.delete('/ledgers/:ledgerId/transactions/:id', apiValidator('json', WriteTransactionDeleteSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const txSyncId = c.req.param('id');
  const req = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'write');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const txRow = await db
    .prepare('SELECT * FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
    .bind(ledger.id, txSyncId)
    .first<Record<string, any>>();
  if (!txRow) return httpError(c, 404, 'Transaction not found');

  if (req.expected_revision !== undefined && req.expected_revision !== null) {
    if (Number(txRow.source_change_id ?? 0) !== Number(req.expected_revision)) {
      return httpError(c, 409, 'REVISION_CONFLICT: transaction changed since it was read');
    }
  }

  const fileIdsToClean = new Set<string>();
  if (txRow.attachments_json) {
    try {
      const atts = JSON.parse(String(txRow.attachments_json));
      if (Array.isArray(atts)) {
        for (const a of atts) {
          if (a && typeof a === 'object' && typeof a.cloudFileId === 'string' && a.cloudFileId.trim()) {
            fileIdsToClean.add(a.cloudFileId.trim());
          }
        }
      }
    } catch { /* ignore */ }
  }
  if (txRow.pending_attachment_gc_json) {
    try {
      const pending = JSON.parse(String(txRow.pending_attachment_gc_json));
      if (pending && typeof pending === 'object') {
        for (const key of Object.keys(pending)) if (key) fileIdsToClean.add(key);
      }
    } catch { /* ignore */ }
  }

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'transaction', ?, 'delete', '{}', ?, ?, ?, 'ledger')`
    ).bind(ledger.user_id ?? userId, ledger.id, txSyncId, serverNow, userId, deviceId),
    db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
      .bind(ledger.id, txSyncId),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  if (fileIdsToClean.size) {
    await gcOrphanAttachmentsByFileIds(db, c.env, ledger, [...fileIdsToClean]);
  }

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'delete', entityType: 'transaction', entityId: txSyncId,
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: txSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// DELETE /write/ledgers/:ledgerId - 删除账本
// ---------------------------------------------------------------------------

writeRouter.delete('/ledgers/:ledgerId', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const r2 = c.env.R2;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const memberRows = await db
    .prepare('SELECT user_id, role FROM ledger_members WHERE ledger_id = ?')
    .bind(ledger.id).all<{ user_id: string; role: string }>();
  const memberIdsToNotify = memberRows.results
    .filter(m => m.user_id !== userId)
    .map(m => m.user_id);

  const attachments = await db
    .prepare("SELECT id, sha256, storage_path FROM attachment_files WHERE ledger_id = ? AND attachment_kind = 'transaction'")
    .bind(ledger.id).all<{ id: string; sha256: string | null; storage_path: string }>();

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'ledger_snapshot', ?, 'delete', '{}', ?, ?, ?, 'ledger')`
    ).bind((ledger as any).user_id ?? userId, ledger.id, ledger.external_id, serverNow, userId, deviceId),
    db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ?').bind(ledger.id),
    db.prepare('DELETE FROM read_budget_projection WHERE ledger_id = ?').bind(ledger.id),
    db.prepare('DELETE FROM ledger_members WHERE ledger_id = ? AND user_id != ?').bind(ledger.id, userId),
    db.prepare("DELETE FROM attachment_files WHERE ledger_id = ? AND attachment_kind = 'transaction'").bind(ledger.id),
    db.prepare('DELETE FROM sync_changes WHERE ledger_id = ? AND change_id != (SELECT last_insert_rowid())').bind(ledger.id),
    db.prepare('DELETE FROM sync_cursors WHERE ledger_external_id = ?').bind(ledger.external_id),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  for (const att of (attachments.results ?? [])) {
    if (att.storage_path) {
      try { await deleteAttachmentObjects(db, { R2: r2 }, att); } catch { /* best-effort */ }
    }
  }

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'delete', entityType: 'ledger', entityId: ledger.external_id,
    details: {
      ledgerExternalId: ledger.external_id,
      attachmentsDeleted: (attachments.results ?? []).length,
    },
  });

  await broadcastToUser(c, (ledger as any).user_id ?? userId, {
    type: 'sync_change',
    ledgerId: ledger.external_id,
    serverCursor: newChangeId,
    serverTimestamp: serverNow,
  });
  for (const memberId of [((ledger as any).user_id ?? userId) as string, ...memberIdsToNotify]) {
    await broadcastToUser(c, memberId, {
      type: 'member_change',
      ledgerId: ledger.external_id,
      changeType: 'removed',
      userId: memberId,
      reason: 'ledger_deleted',
    });
  }

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: 0,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: ledger.external_id,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// POST /write/transactions - 创建交易
// ---------------------------------------------------------------------------

/**
 * 创建新交易
 *
 * 功能说明：
 * - 生成 SyncChange (transaction)
 * - 同步写入 read_tx_projection
 * - 支持标签（tags_csv / tag_sync_ids_json）
 * - 支持附件（attachments_json）
 */
writeRouter.post('/ledgers/:ledgerId/transactions', apiValidator('json', WriteTransactionCreateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'write');
  if (!ledger) return httpError(c, 404, 'Ledger not found');
  const refError = await validateSharedLedgerTxReferences(db, ledger, userId, req);
  if (refError) return httpError(c, 400, refError);

  const syncId = newSyncId('tx');
  const txType = String(req.tx_type ?? 'expense');
  const item: Record<string, any> = {
    syncId,
    type: txType,
    amount: pyFloat(req.amount),
    happenedAt: toIso8601(req.happened_at),
  };
  const currencyCode = req.currency_code ?? req.currencyCode;
  const nativeAmount = req.native_amount ?? req.nativeAmount;
  if (currencyCode != null) item.currencyCode = String(currencyCode).toUpperCase();
  if (nativeAmount != null) item.nativeAmount = pyFloat(nativeAmount);
  if (req.note != null) item.note = String(req.note);
  if (req.category_name != null) item.categoryName = String(req.category_name);
  if (req.category_kind != null) item.categoryKind = String(req.category_kind);
  if (req.category_id != null) item.categoryId = String(req.category_id);
  if (req.account_name != null) item.accountName = String(req.account_name);
  if (req.account_id != null) item.accountId = String(req.account_id);
  if (req.from_account_name != null) item.fromAccountName = String(req.from_account_name);
  if (req.from_account_id != null) item.fromAccountId = String(req.from_account_id);
  if (req.to_account_name != null) item.toAccountName = String(req.to_account_name);
  if (req.to_account_id != null) item.toAccountId = String(req.to_account_id);
  const tags = normalizeTxTags(req.tags);
  if (tags !== null) item.tags = tags;
  if (Array.isArray(req.tag_ids)) {
    const tagIds: string[] = [];
    for (const raw of req.tag_ids) {
      const value = String(raw).trim();
      if (value && !tagIds.includes(value)) tagIds.push(value);
    }
    if (tagIds.length) item.tagIds = tagIds;
  }
  if (Array.isArray(req.attachments)) item.attachments = req.attachments;
  item.excludeFromStats = Boolean(req.exclude_from_stats);
  item.excludeFromBudget = Boolean(req.exclude_from_budget);
  item.createdByUserId = userId;
  item.updatedByUserId = userId;
  normalizeCamelTxAccounts(item);

  // projection upsert_tx 的 #41 按名补全（只补投影，不改 emitted payload）
  const resolveAccountIdByName = async (name: unknown): Promise<string | null> => {
    if (!name || typeof name !== 'string') return null;
    const rows = await db.prepare(
      'SELECT sync_id FROM user_account_projection WHERE user_id = ? AND name = ? LIMIT 2'
    ).bind(userId, name).all<{ sync_id: string }>();
    return rows.results.length === 1 ? rows.results[0].sync_id : null;
  };
  let accountSyncId = item.accountId ?? null;
  let fromAccountSyncId = item.fromAccountId ?? null;
  let toAccountSyncId = item.toAccountId ?? null;
  if (!accountSyncId && item.accountName) accountSyncId = await resolveAccountIdByName(item.accountName);
  if (!fromAccountSyncId && item.fromAccountName) fromAccountSyncId = await resolveAccountIdByName(item.fromAccountName);
  if (!toAccountSyncId && item.toAccountName) toAccountSyncId = await resolveAccountIdByName(item.toAccountName);

  const tagIdsJson = Array.isArray(item.tagIds) && item.tagIds.length ? safeJsonStringify(item.tagIds) : null;
  const attachmentsJson = Array.isArray(item.attachments) && item.attachments.length ? safeJsonStringify(item.attachments) : null;
  const payload = fullTxChange(item);
  const happenedAt = item.happenedAt;
  const happenedAtStored = toStorageUtcIso(happenedAt) ?? happenedAt;

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
    ).bind(
      ledger.user_id ?? userId, ledger.id, syncId, safeJsonStringify(payload),
      serverNow, userId, deviceId,
    ),
    db.prepare(
      `INSERT INTO read_tx_projection
       (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note,
        category_sync_id, category_name, category_kind,
        account_sync_id, account_name,
        from_account_sync_id, from_account_name,
        to_account_sync_id, to_account_name,
        tags_csv, tag_sync_ids_json, attachments_json, tx_index, source_change_id,
        exclude_from_stats, exclude_from_budget,
        created_by_user_id, last_edited_by_user_id,
        currency_code, native_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, (SELECT last_insert_rowid()),
       ?, ?, ?, ?, ?, ?)`
    ).bind(
      ledger.id, syncId, ledger.user_id ?? userId, txType, item.amount, happenedAtStored,
      item.note ?? null, item.categoryId ?? null, item.categoryName ?? null, item.categoryKind ?? null,
      accountSyncId, item.accountName ?? null,
      fromAccountSyncId, item.fromAccountName ?? null,
      toAccountSyncId, item.toAccountName ?? null,
      item.tags ?? null, tagIdsJson, attachmentsJson,
      item.excludeFromStats ? 1 : 0, item.excludeFromBudget ? 1 : 0,
      userId, userId,
      item.currencyCode ?? null, item.nativeAmount ?? null,
    ),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'create', entityType: 'transaction', entityId: syncId,
    details: { tx_type: txType, amount: item.amount, happened_at: happenedAt },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: syncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// PATCH /write/accounts/:id - 更新账户
// ---------------------------------------------------------------------------

writeRouter.patch('/ledgers/:ledgerId/accounts/:id', apiValidator('json', WriteAccountUpdateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const accountSyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM user_account_projection WHERE sync_id = ? AND user_id = ?')
    .bind(accountSyncId, userId)
    .first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Entity not found');

  const has = (k: string) => Object.prototype.hasOwnProperty.call(req, k);
  const item = accountSnapshotItem(row);
  const oldName = String(row.name ?? '').trim();

  if (has('name')) {
    const newName = normalizeName(req.name);
    if (!newName) return httpError(c, 400, 'write validation failed: name is required');
    const rows = await db
      .prepare('SELECT sync_id, name FROM user_account_projection WHERE user_id = ?')
      .bind(userId)
      .all<{ sync_id: string; name: string | null }>();
    if (rows.results.some(r => r.sync_id !== accountSyncId
      && String(r.name ?? '').trim().toLowerCase() === newName.toLowerCase())) {
      return httpError(c, 400, 'write validation failed: duplicated account name');
    }
    item.name = newName;
  }
  if (has('account_type')) {
    const newType = req.account_type ? String(req.account_type).trim() || null : null;
    const oldType = row.account_type ? String(row.account_type).trim() || null : null;
    const liabilityTypes = new Set(['credit_card', 'loan']);
    if (oldType && liabilityTypes.has(oldType) !== (newType !== null && liabilityTypes.has(newType))) {
      return httpError(c, 400, 'write validation failed: cannot switch between asset and liability account types');
    }
    item.type = newType;
  }
  if (has('currency')) {
    const cur = req.currency ? String(req.currency).trim().toUpperCase() : '';
    item.currency = cur || null;
  }
  if (has('initial_balance')) item.initialBalance = pyFloat(req.initial_balance);

  const optionalMap: Array<[string, string, 'str' | 'float' | 'int' | 'rule' | 'bool']> = [
    ['note', 'note', 'str'],
    ['credit_limit', 'creditLimit', 'float'],
    ['billing_day', 'billingDay', 'int'],
    ['payment_due_day', 'paymentDueDay', 'int'],
    ['billing_day_rule', 'billingDayRule', 'rule'],
    ['bank_name', 'bankName', 'str'],
    ['card_last_four', 'cardLastFour', 'str'],
    ['hidden', 'hidden', 'bool'],
    ['exclude_from_total', 'excludeFromTotal', 'bool'],
  ];
  for (const [reqKey, snapKey, kind] of optionalMap) {
    if (!has(reqKey)) continue;
    const raw = req[reqKey];
    if (kind === 'float') item[snapKey] = pyFloatOrNull(raw);
    else if (kind === 'int') item[snapKey] = pyIntOrNull(raw);
    else if (kind === 'bool') item[snapKey] = raw != null ? Boolean(raw) : false;
    else if (kind === 'rule') {
      const sv = asStrOrNull(raw);
      item[snapKey] = (sv === 'next_cycle' || sv === 'current_cycle') ? sv : null;
    } else item[snapKey] = asStrOrNull(raw);
  }
  item.updatedByUserId = userId;
  if (!item.createdByUserId) item.createdByUserId = userId;
  const newName = String(item.name ?? '').trim();
  const renamed = Boolean(oldName && newName && oldName !== newName);

  let affectedTx: Array<Record<string, any>> = [];
  if (renamed) {
    const rows = await db.prepare(
      `SELECT * FROM read_tx_projection
       WHERE ledger_id = ? AND (account_name = ? OR from_account_name = ? OR to_account_name = ?)`
    ).bind(ledger.id, oldName, oldName, oldName).all<Record<string, any>>();
    affectedTx = rows.results ?? [];
  }

  const accountPayloadJson = safeJsonStringify(item);
  const txChangeIdxs: number[] = [];
  const statements: any[] = [
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'account', ?, 'upsert', ?, ?, ?, ?, 'user')`
    ).bind(userId, accountSyncId, accountPayloadJson, serverNow, userId, deviceId),
    db.prepare(
      `UPDATE user_account_projection SET
       name = ?, account_type = ?, currency = ?, initial_balance = ?,
       note = ?, credit_limit = ?, billing_day = ?, payment_due_day = ?,
       billing_day_rule = ?, bank_name = ?, card_last_four = ?, hidden = ?, exclude_from_total = ?,
       source_change_id = (SELECT last_insert_rowid())
       WHERE sync_id = ? AND user_id = ?`
    ).bind(
      item.name, item.type ?? null, item.currency ?? null, item.initialBalance ?? 0,
      item.note ?? null, item.creditLimit ?? null, item.billingDay ?? null,
      item.paymentDueDay ?? null, item.billingDayRule ?? null, item.bankName ?? null,
      item.cardLastFour ?? null, item.hidden ? 1 : 0, item.excludeFromTotal ? 1 : 0, accountSyncId, userId,
    ),
  ];

  if (renamed) {
    statements.push(
      db.prepare('UPDATE read_tx_projection SET account_name = ? WHERE user_id = ? AND account_sync_id = ?')
        .bind(newName, userId, accountSyncId),
      db.prepare('UPDATE read_tx_projection SET from_account_name = ? WHERE user_id = ? AND from_account_sync_id = ?')
        .bind(newName, userId, accountSyncId),
      db.prepare('UPDATE read_tx_projection SET to_account_name = ? WHERE user_id = ? AND to_account_sync_id = ?')
        .bind(newName, userId, accountSyncId),
    );
    for (const txRow of affectedTx) {
      const txItem = txSnapshotItem(txRow);
      if (txItem.accountName === oldName) txItem.accountName = newName;
      if (txItem.fromAccountName === oldName) txItem.fromAccountName = newName;
      if (txItem.toAccountName === oldName) txItem.toAccountName = newName;
      const txPayload = fullTxChange(txItem);
      txChangeIdxs.push(statements.length);
      statements.push(
        db.prepare(
          `INSERT INTO sync_changes
           (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
           VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
        ).bind(ledger.user_id ?? userId, ledger.id, txRow.sync_id, safeJsonStringify(txPayload), serverNow, userId, deviceId),
        db.prepare(
          `UPDATE read_tx_projection SET
           account_name = CASE WHEN account_sync_id = ? THEN ? WHEN account_name = ? THEN ? ELSE account_name END,
           from_account_name = CASE WHEN from_account_sync_id = ? THEN ? WHEN from_account_name = ? THEN ? ELSE from_account_name END,
           to_account_name = CASE WHEN to_account_sync_id = ? THEN ? WHEN to_account_name = ? THEN ? ELSE to_account_name END,
           source_change_id = (SELECT last_insert_rowid())
           WHERE ledger_id = ? AND sync_id = ?`
        ).bind(
          accountSyncId, newName, oldName, newName,
          accountSyncId, newName, oldName, newName,
          accountSyncId, newName, oldName, newName,
          ledger.id, txRow.sync_id,
        ),
      );
    }
  }

  const results = await db.batch(statements);
  const accountChangeId = results[0].meta.last_row_id as number;
  const newChangeId = txChangeIdxs.length
    ? (results[txChangeIdxs[txChangeIdxs.length - 1]].meta.last_row_id as number)
    : accountChangeId;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'update', entityType: 'account', entityId: accountSyncId,
    details: { name: req.name ?? null },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'account', action: 'upsert', sync_id: accountSyncId, payload: item },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: accountSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// DELETE /write/accounts/:id - 删除账户
// ---------------------------------------------------------------------------

writeRouter.delete('/ledgers/:ledgerId/accounts/:id', apiValidator('json', WriteBaseSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const accountSyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM user_account_projection WHERE sync_id = ? AND user_id = ?')
    .bind(accountSyncId, userId)
    .first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Entity not found');
  const oldName = String(row.name ?? '').trim();
  if (oldName) {
    const linked = await db.prepare(
      `SELECT COUNT(*) AS cnt FROM read_tx_projection
       WHERE ledger_id = ? AND (account_name = ? OR from_account_name = ? OR to_account_name = ?)`
    ).bind(ledger.id, oldName, oldName, oldName).first<{ cnt: number }>();
    const count = Number(linked?.cnt ?? 0);
    if (count > 0) {
      return httpError(
        c, 400,
        `write validation failed: account has linked transactions; reassign or delete the ${count} transactions first`,
      );
    }
  }

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'account', ?, 'delete', '{}', ?, ?, ?, 'user')`
    ).bind(userId, accountSyncId, serverNow, userId, deviceId),
    db.prepare('DELETE FROM user_account_projection WHERE sync_id = ? AND user_id = ?')
      .bind(accountSyncId, userId),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'delete', entityType: 'account', entityId: accountSyncId,
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'account', action: 'delete', sync_id: accountSyncId, payload: { syncId: accountSyncId } },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: accountSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// PATCH /write/tags/:id - 更新标签
// ---------------------------------------------------------------------------

writeRouter.patch('/ledgers/:ledgerId/tags/:id', apiValidator('json', WriteTagUpdateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const tagSyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM user_tag_projection WHERE sync_id = ? AND user_id = ?')
    .bind(tagSyncId, userId).first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Entity not found');

  const has = (k: string) => Object.prototype.hasOwnProperty.call(req, k);
  const item = tagSnapshotItem(row);
  const oldName = String(row.name ?? '').trim();
  if (has('name')) {
    const nextName = normalizeName(req.name);
    if (!nextName) return httpError(c, 400, 'write validation failed: name is required');
    const tags = await db
      .prepare('SELECT sync_id, name FROM user_tag_projection WHERE user_id = ?')
      .bind(userId).all<{ sync_id: string; name: string | null }>();
    if (tags.results.some(t => t.sync_id !== tagSyncId
      && String(t.name ?? '').trim().toLowerCase() === nextName.toLowerCase())) {
      return httpError(c, 400, 'write validation failed: duplicated tag');
    }
    item.name = nextName;
  }
  if (has('color')) item.color = req.color ?? null;
  item.createdByUserId = userId;
  item.updatedByUserId = userId;
  const newName = String(item.name ?? '').trim();

  const txChanges: Array<{ row: Record<string, any>; item: Record<string, any> }> = [];
  if (oldName && newName && oldName !== newName) {
    // 当前账本：tags 名 token 命中即改写（无论 tagIds 是否存在）
    const txRows = await db
      .prepare('SELECT * FROM read_tx_projection WHERE ledger_id = ?')
      .bind(ledger.id).all<Record<string, any>>();
    for (const txRow of txRows.results ?? []) {
      if (!txRow.tags_csv) continue;
      const parts = String(txRow.tags_csv).split(',').map(p => p.trim()).filter(Boolean);
      const replaced = parts.map(p => p === oldName ? newName : p);
      const merged = [...new Set(replaced)].join(',') || null;
      if (merged === (txRow.tags_csv || null)) continue;
      const txItem = txSnapshotItem(txRow);
      if (merged == null) delete txItem.tags; else txItem.tags = merged;
      txChanges.push({ row: txRow, item: txItem });
    }
  }

  const statements: any[] = [];
  const changeIdxs: number[] = [];
  changeIdxs.push(statements.length);
  statements.push(
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'tag', ?, 'upsert', ?, ?, ?, ?, 'user')`
    ).bind(userId, tagSyncId, safeJsonStringify(item), serverNow, userId, deviceId),
    db.prepare(
      `UPDATE user_tag_projection SET name = ?, color = ?, source_change_id = (SELECT last_insert_rowid())
       WHERE user_id = ? AND sync_id = ?`
    ).bind(item.name, item.color ?? null, userId, tagSyncId),
  );

  if (oldName && newName && oldName !== newName) {
    // 跨该用户所有账本刷 tags_csv（按 id 命中优先，或无 tagIds 时按名称 token；Python 拆分防 substring）
    const allTx = await db
      .prepare('SELECT * FROM read_tx_projection WHERE user_id = ?')
      .bind(userId).all<Record<string, any>>();
    const changedOther = new Set<string>();
    for (const txRow of allTx.results ?? []) {
      if (!txRow.tags_csv) continue;
      let byId = false;
      if (txRow.tag_sync_ids_json) {
        try {
          const ids = JSON.parse(String(txRow.tag_sync_ids_json));
          byId = Array.isArray(ids) && ids.includes(tagSyncId);
        } catch { byId = false; }
      }
      const byName = !txRow.tag_sync_ids_json;
      if (!byId && !byName) continue;
      const parts = String(txRow.tags_csv).split(',').map(p => p.trim()).filter(Boolean);
      const replaced = parts.map(p => p === oldName ? newName : p);
      const merged = [...new Set(replaced)].join(',') || null;
      if (merged === (txRow.tags_csv || null)) continue;
      const key = `${txRow.ledger_id}:${txRow.sync_id}`;
      if (!changedOther.has(key) && txRow.ledger_id !== ledger.id) {
        changedOther.add(key);
        statements.push(
          db.prepare('UPDATE read_tx_projection SET tags_csv = ? WHERE ledger_id = ? AND sync_id = ?')
            .bind(merged, txRow.ledger_id, txRow.sync_id),
        );
      }
    }
    for (const tx of txChanges) {
      changeIdxs.push(statements.length);
      statements.push(
        db.prepare(
          `INSERT INTO sync_changes
           (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
           VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
        ).bind(
          ledger.user_id ?? userId, ledger.id, tx.item.syncId,
          safeJsonStringify(fullTxChange(tx.item)), serverNow, userId, deviceId,
        ),
        db.prepare(
          `UPDATE read_tx_projection SET tags_csv = ?, source_change_id = (SELECT last_insert_rowid())
           WHERE ledger_id = ? AND sync_id = ?`
        ).bind(tx.item.tags ?? null, ledger.id, tx.item.syncId),
      );
    }
  }

  const results = await db.batch(statements);
  const newChangeId = results[changeIdxs[changeIdxs.length - 1]].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'update', entityType: 'tag', entityId: tagSyncId,
    details: { name: req.name ?? null },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'tag', action: 'upsert', sync_id: tagSyncId, payload: item },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: tagSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// DELETE /write/tags/:id - 删除标签
// ---------------------------------------------------------------------------

writeRouter.delete('/ledgers/:ledgerId/tags/:id', apiValidator('json', WriteBaseSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const tagSyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM user_tag_projection WHERE sync_id = ? AND user_id = ?')
    .bind(tagSyncId, userId).first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Entity not found');
  const oldName = String(row.name ?? '').trim();
  if (oldName) {
    const txRows = await db
      .prepare('SELECT tags_csv FROM read_tx_projection WHERE ledger_id = ?')
      .bind(ledger.id).all<{ tags_csv: string | null }>();
    const inUse = (txRows.results ?? []).filter(tx => String(tx.tags_csv ?? '')
      .split(',').map(p => p.trim()).filter(Boolean).includes(oldName)).length;
    if (inUse > 0) {
      return httpError(c, 400, `write validation failed: tag has ${inUse} linked transactions`);
    }
  }

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'tag', ?, 'delete', '{}', ?, ?, ?, 'user')`
    ).bind(userId, tagSyncId, serverNow, userId, deviceId),
    db.prepare('DELETE FROM user_tag_projection WHERE sync_id = ? AND user_id = ?')
      .bind(tagSyncId, userId),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'delete', entityType: 'tag', entityId: tagSyncId,
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'tag', action: 'delete', sync_id: tagSyncId, payload: { syncId: tagSyncId } },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: tagSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// PATCH /write/transactions/:id - 更新交易
// ---------------------------------------------------------------------------

/**
 * 更新现有交易
 */
writeRouter.patch('/ledgers/:ledgerId/transactions/:id', apiValidator('json', WriteTransactionUpdateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const txSyncId = c.req.param('id');
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'write');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
    .bind(ledger.id, txSyncId)
    .first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Transaction not found');

  if (req.expected_revision !== undefined && req.expected_revision !== null) {
    if (Number(row.source_change_id ?? 0) !== Number(req.expected_revision)) {
      return httpError(c, 409, 'REVISION_CONFLICT: transaction changed since it was read');
    }
  }
  const refError = await validateSharedLedgerTxReferences(db, ledger, userId, req);
  if (refError) return httpError(c, 400, refError);

  const has = (k: string) => Object.prototype.hasOwnProperty.call(req, k);
  const item = txSnapshotItem(row);
  const oldAttachmentIds = new Set<string>();
  try {
    const atts = row.attachments_json ? JSON.parse(String(row.attachments_json)) : [];
    if (Array.isArray(atts)) {
      for (const a of atts) {
        if (a && typeof a === 'object' && typeof a.cloudFileId === 'string' && a.cloudFileId.trim()) {
          oldAttachmentIds.add(a.cloudFileId.trim());
        }
      }
    }
  } catch { /* ignore */ }

  if (has('tx_type')) {
    const nextType = req.tx_type == null ? '' : String(req.tx_type);
    if (!['expense', 'income', 'transfer'].includes(nextType)) {
      return httpError(c, 400, 'write validation failed: invalid transaction type');
    }
    item.type = nextType;
  }
  const hasNativeAmount = (has('native_amount') && req.native_amount != null)
    || (has('nativeAmount') && req.nativeAmount != null);
  const payloadNative = has('native_amount') ? req.native_amount : req.nativeAmount;
  if (has('amount')) {
    const newAmount = pyFloat(req.amount);
    if ('nativeAmount' in item && payloadNative == null) {
      const oldAmount = pyFloat(item.amount);
      const oldNative = pyFloat(item.nativeAmount);
      if (newAmount !== oldAmount) {
        item.nativeAmount = oldAmount === 0 || oldNative === oldAmount
          ? newAmount
          : oldNative / oldAmount * newAmount;
      }
    }
    item.amount = newAmount;
  }
  if (hasNativeAmount) item.nativeAmount = pyFloat(payloadNative);
  const payloadCurrency = has('currency_code') ? req.currency_code : req.currencyCode;
  if (payloadCurrency != null) item.currencyCode = String(payloadCurrency).toUpperCase();
  if (has('happened_at')) item.happenedAt = toIso8601(req.happened_at);

  const mapping: Array<[string, string]> = [
    ['note', 'note'],
    ['category_name', 'categoryName'],
    ['category_kind', 'categoryKind'],
    ['category_id', 'categoryId'],
    ['account_name', 'accountName'],
    ['account_id', 'accountId'],
    ['from_account_name', 'fromAccountName'],
    ['from_account_id', 'fromAccountId'],
    ['to_account_name', 'toAccountName'],
    ['to_account_id', 'toAccountId'],
  ];
  for (const [reqKey, snapKey] of mapping) {
    if (!has(reqKey)) continue;
    const value = req[reqKey];
    if (value == null || String(value).trim() === '') delete item[snapKey];
    else item[snapKey] = String(value);
  }
  if (has('tags') || has('tag_ids')) {
    const normalized = normalizeTxTags(has('tags') ? req.tags : null);
    if (normalized == null) delete item.tags;
    else item.tags = normalized;
    const rawTagIds = req.tag_ids;
    if (Array.isArray(rawTagIds)) {
      const tagIds: string[] = [];
      for (const raw of rawTagIds) {
        const value = String(raw).trim();
        if (value && !tagIds.includes(value)) tagIds.push(value);
      }
      if (tagIds.length) item.tagIds = tagIds;
      else delete item.tagIds;
    } else if (rawTagIds == null) {
      delete item.tagIds;
    }
  }
  if (has('attachments')) {
    if (Array.isArray(req.attachments)) item.attachments = req.attachments;
    else if (req.attachments == null) delete item.attachments;
  }
  if (has('exclude_from_stats') && req.exclude_from_stats != null) {
    item.excludeFromStats = Boolean(req.exclude_from_stats);
  }
  if (has('exclude_from_budget') && req.exclude_from_budget != null) {
    item.excludeFromBudget = Boolean(req.exclude_from_budget);
  }
  item.updatedByUserId = userId;
  if (!item.createdByUserId) item.createdByUserId = userId;
  normalizeCamelTxAccounts(item);

  const removedAttachmentIds: string[] = [];
  const newAttachmentIds = new Set<string>();
  if (Array.isArray(item.attachments)) {
    for (const a of item.attachments) {
      if (a && typeof a === 'object' && typeof (a as any).cloudFileId === 'string' && (a as any).cloudFileId.trim()) {
        newAttachmentIds.add((a as any).cloudFileId.trim());
      }
    }
  }
  if (has('attachments')) {
    for (const id of oldAttachmentIds) if (!newAttachmentIds.has(id)) removedAttachmentIds.push(id);
  }

  const payload = fullTxChange(item);
  const tagIdsJson = Array.isArray(item.tagIds) && item.tagIds.length ? safeJsonStringify(item.tagIds) : null;
  const attachmentsJson = Array.isArray(item.attachments) && item.attachments.length
    ? safeJsonStringify(item.attachments) : null;
  const happenedAtStored = toStorageUtcIso(item.happenedAt) ?? item.happenedAt;
  const txIndex = row.tx_index ?? 0;

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
    ).bind(
      ledger.user_id ?? userId, ledger.id, txSyncId, safeJsonStringify(payload),
      serverNow, userId, deviceId,
    ),
    db.prepare(
      `UPDATE read_tx_projection SET
       tx_type = ?, amount = ?, happened_at = ?, note = ?,
       category_sync_id = ?, category_name = ?, category_kind = ?,
       account_sync_id = ?, account_name = ?,
       from_account_sync_id = ?, from_account_name = ?,
       to_account_sync_id = ?, to_account_name = ?,
       tags_csv = ?, tag_sync_ids_json = ?, attachments_json = ?,
       currency_code = ?, native_amount = ?,
       exclude_from_stats = ?, exclude_from_budget = ?,
       created_by_user_id = ?, last_edited_by_user_id = ?,
       source_change_id = (SELECT last_insert_rowid())
       WHERE ledger_id = ? AND sync_id = ?`
    ).bind(
      item.type, item.amount, happenedAtStored, item.note ?? null,
      item.categoryId ?? null, item.categoryName ?? null, item.categoryKind ?? null,
      item.accountId ?? null, item.accountName ?? null,
      item.fromAccountId ?? null, item.fromAccountName ?? null,
      item.toAccountId ?? null, item.toAccountName ?? null,
      item.tags ?? null, tagIdsJson, attachmentsJson,
      item.currencyCode ?? null, item.nativeAmount ?? null,
      item.excludeFromStats ? 1 : 0, item.excludeFromBudget ? 1 : 0,
      item.createdByUserId ?? userId, userId,
      ledger.id, txSyncId,
    ),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  if (removedAttachmentIds.length) {
    await gcOrphanAttachmentsByFileIds(db, c.env, ledger, removedAttachmentIds);
  }

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'update', entityType: 'transaction', entityId: txSyncId,
    details: { fields_updated: Object.keys(payload) },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: txSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// POST /write/accounts - 创建账户
// ---------------------------------------------------------------------------

writeRouter.post('/ledgers/:ledgerId/accounts', apiValidator('json', WriteAccountCreateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  const name = normalizeName(req.name);
  if (!name) {
    return httpError(c, 400, 'write validation failed: name is required');
  }
  const existingRows = await db
    .prepare('SELECT sync_id, name FROM user_account_projection WHERE user_id = ?')
    .bind(userId)
    .all<{ sync_id: string; name: string | null }>();
  if (existingRows.results.some(r => String(r.name ?? '').trim().toLowerCase() === name.toLowerCase())) {
    return httpError(c, 400, 'write validation failed: duplicated account name');
  }

  const syncId = newSyncId('acc');
  const payload = accountCreateItem(req as Record<string, any>, name, syncId, userId);
  const payloadJson = safeJsonStringify(payload);

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'account', ?, 'upsert', ?, ?, ?, ?, 'user')`
    ).bind(userId, syncId, payloadJson, serverNow, userId, deviceId),
    db.prepare(
      `INSERT INTO user_account_projection
       (sync_id, user_id, name, account_type, currency, initial_balance,
        note, credit_limit, billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four, hidden, exclude_from_total, source_change_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT last_insert_rowid()))`
    ).bind(
      syncId, userId, name, payload.type ?? null, payload.currency ?? null,
      payload.initialBalance ?? 0, payload.note ?? null, payload.creditLimit ?? null,
      payload.billingDay ?? null, payload.paymentDueDay ?? null,
      payload.billingDayRule ?? null, payload.bankName ?? null,
      payload.cardLastFour ?? null, payload.hidden ? 1 : 0, payload.excludeFromTotal ? 1 : 0,
    ),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'create', entityType: 'account', entityId: syncId,
    details: { name },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'account', action: 'upsert', sync_id: syncId, payload },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: syncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// POST /write/categories - 创建分类
// ---------------------------------------------------------------------------

writeRouter.post('/ledgers/:ledgerId/categories', apiValidator('json', WriteCategoryCreateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const name = normalizeName(req.name);
  if (!name) return httpError(c, 400, 'write validation failed: name is required');
  const kind = String(req.kind ?? 'expense').trim();
  if (!['expense', 'income', 'transfer'].includes(kind)) {
    return httpError(c, 400, 'write validation failed: invalid category kind');
  }

  const allRows = await db
    .prepare('SELECT * FROM user_category_projection WHERE user_id = ? ORDER BY sort_order ASC, name ASC')
    .bind(userId).all<Record<string, any>>();
  const categories = (allRows.results ?? []).map(categorySnapshotItem);
  if (categories.some(row => String(row.name ?? '').trim().toLowerCase() === name.toLowerCase()
    && String(row.kind ?? '').trim() === kind)) {
    return httpError(c, 400, 'write validation failed: duplicated category');
  }

  const syncId = newSyncId('cat');
  let item: Record<string, any> = {
    syncId,
    name,
    kind,
    level: req.level ?? null,
    sortOrder: req.sort_order ?? null,
    icon: req.icon ?? null,
    iconType: req.icon_type ?? null,
    customIconPath: req.custom_icon_path ?? null,
    iconCloudFileId: req.icon_cloud_file_id ?? null,
    iconCloudSha256: req.icon_cloud_sha256 ?? null,
    parentName: null,
    parentSyncId: null,
  };
  item = ensureMaterialCategoryIcon(item);
  const okParent = setCategoryParent(categories, item, req, true);
  if (!okParent) {
    const hasParentInput = Boolean(req.parent_sync_id || req.parent_name);
    if (hasParentInput) return httpError(c, 400, 'write validation failed: invalid category parent');
    return httpError(c, 400, 'write validation failed: child category requires a parent');
  }
  item.createdByUserId = userId;
  item.updatedByUserId = userId;

  const payloadJson = safeJsonStringify(item);
  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'category', ?, 'upsert', ?, ?, ?, ?, 'user')`
    ).bind(userId, syncId, payloadJson, serverNow, userId, deviceId),
    db.prepare(
      `INSERT INTO user_category_projection
       (sync_id, user_id, name, kind, level, sort_order,
        icon, icon_type, custom_icon_path, icon_cloud_file_id, icon_cloud_sha256,
        parent_name, parent_sync_id, source_change_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT last_insert_rowid()))`
    ).bind(
      syncId, userId, item.name, item.kind, item.level ?? null,
      item.sortOrder ?? null, item.icon ?? null, item.iconType ?? null,
      item.customIconPath ?? null, item.iconCloudFileId ?? null, item.iconCloudSha256 ?? null,
      item.parentName ?? null, item.parentSyncId ?? null,
    ),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'create', entityType: 'category', entityId: syncId,
    details: { name, kind },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'category', action: 'upsert', sync_id: syncId, payload: item },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: syncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// PATCH /write/categories/:id - 更新分类
// ---------------------------------------------------------------------------

writeRouter.patch('/ledgers/:ledgerId/categories/:id', apiValidator('json', WriteCategoryUpdateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const categorySyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM user_category_projection WHERE sync_id = ? AND user_id = ?')
    .bind(categorySyncId, userId).first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Entity not found');

  const has = (k: string) => Object.prototype.hasOwnProperty.call(req, k);
  const allRows = await db
    .prepare('SELECT * FROM user_category_projection WHERE user_id = ? ORDER BY sort_order ASC, name ASC')
    .bind(userId).all<Record<string, any>>();
  const stateRows = allRows.results ?? [];
  const categories = stateRows.map(categorySnapshotItem);
  const item = categories.find(cat => cat.syncId === categorySyncId);
  if (!item) return httpError(c, 404, 'Entity not found');

  const oldName = String(item.name ?? '').trim();
  const oldKind = String(item.kind ?? '').trim();
  const oldIconFileId = row.icon_cloud_file_id ? String(row.icon_cloud_file_id) : null;
  const childIds = stateRows.filter(child => isChildCategory(child, row)).map(child => child.sync_id);

  if (childIds.length > 0 && (
    (has('kind') && req.kind !== oldKind)
    || req.level === 2
    || req.parent_sync_id
    || req.parent_name
  )) {
    return httpError(c, 400, 'write validation failed: category with children cannot change kind or parent');
  }

  if (has('name')) {
    const nextName = normalizeName(req.name);
    if (!nextName) return httpError(c, 400, 'write validation failed: name is required');
    item.name = nextName;
  }
  if (has('kind')) {
    const nextKind = String(req.kind ?? '').trim();
    if (!['expense', 'income', 'transfer'].includes(nextKind)) {
      return httpError(c, 400, 'write validation failed: invalid category kind');
    }
    item.kind = nextKind;
  }
  const fieldMap: Array<[string, string]> = [
    ['level', 'level'],
    ['sort_order', 'sortOrder'],
    ['icon', 'icon'],
    ['icon_type', 'iconType'],
    ['custom_icon_path', 'customIconPath'],
    ['icon_cloud_file_id', 'iconCloudFileId'],
    ['icon_cloud_sha256', 'iconCloudSha256'],
  ];
  for (const [reqKey, snapKey] of fieldMap) {
    if (has(reqKey)) item[snapKey] = req[reqKey] ?? null;
  }

  const okParent = setCategoryParent(categories, item, req, false);
  if (!okParent) {
    const hasParentInput = Boolean(req.parent_sync_id || req.parent_name);
    if (hasParentInput) return httpError(c, 400, 'write validation failed: invalid category parent');
    return httpError(c, 400, 'write validation failed: child category requires a parent');
  }
  if (isMaterialIconType(item.iconType) && !(typeof item.icon === 'string' && item.icon.trim())) {
    item.icon = ensureMaterialCategoryIcon(item).icon;
  }

  const newName = String(item.name ?? '').trim();
  const newKind = String(item.kind ?? '').trim();
  if (categories.some(other => other.syncId !== categorySyncId
    && String(other.name ?? '').trim().toLowerCase() === newName.toLowerCase()
    && String(other.kind ?? '').trim() === newKind)) {
    return httpError(c, 400, 'write validation failed: duplicated category');
  }
  item.createdByUserId = userId;
  item.updatedByUserId = userId;
  const renamedOrRekinded = Boolean(oldName && oldKind && (oldName !== newName || oldKind !== newKind));

  const childChanges: Array<Record<string, any>> = [];
  if (renamedOrRekinded && childIds.length) {
    for (const childId of childIds) {
      const childRow = stateRows.find(r => r.sync_id === childId)!;
      const childItem = categorySnapshotItem(childRow);
      childItem.parentSyncId = categorySyncId;
      childItem.parentName = newName;
      childChanges.push({ row: childRow, item: childItem });
    }
  }

  let affectedTx: Array<{ row: Record<string, any>; item: Record<string, any> }> = [];
  if (renamedOrRekinded) {
    const txRows = await db.prepare(
      `SELECT * FROM read_tx_projection
       WHERE ledger_id = ? AND category_name = ? AND category_kind = ?`
    ).bind(ledger.id, oldName, oldKind).all<Record<string, any>>();
    for (const txRow of txRows.results ?? []) {
      const txItem = txSnapshotItem(txRow);
      if (txItem.categoryName === oldName && txItem.categoryKind === oldKind) {
        txItem.categoryName = newName;
        txItem.categoryKind = newKind;
        affectedTx.push({ row: txRow, item: txItem });
      }
    }
  }

  const statements: any[] = [];
  const categorySyncIdxs: number[] = [];
  if (childChanges.length) {
    // 子分类在前的稳定顺序不影响业务；按 id 排序避免非确定性
    for (const child of childChanges) {
      categorySyncIdxs.push(statements.length);
      statements.push(
        db.prepare(
          `INSERT INTO sync_changes
           (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
           VALUES (?, NULL, 'category', ?, 'upsert', ?, ?, ?, ?, 'user')`
        ).bind(userId, child.item.syncId, safeJsonStringify(child.item), serverNow, userId, deviceId),
        db.prepare(
          `UPDATE user_category_projection SET parent_name = ?, parent_sync_id = ?, source_change_id = (SELECT last_insert_rowid())
           WHERE user_id = ? AND sync_id = ?`
        ).bind(child.item.parentName, child.item.parentSyncId, userId, child.item.syncId),
      );
    }
  }
  categorySyncIdxs.push(statements.length);
  statements.push(
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'category', ?, 'upsert', ?, ?, ?, ?, 'user')`
    ).bind(userId, categorySyncId, safeJsonStringify(item), serverNow, userId, deviceId),
    db.prepare(
      `UPDATE user_category_projection SET
       name = ?, kind = ?, level = ?, sort_order = ?,
       icon = ?, icon_type = ?, custom_icon_path = ?, icon_cloud_file_id = ?, icon_cloud_sha256 = ?,
       parent_name = ?, parent_sync_id = ?, source_change_id = (SELECT last_insert_rowid())
       WHERE user_id = ? AND sync_id = ?`
    ).bind(
      item.name, item.kind, item.level ?? null, item.sortOrder ?? null,
      item.icon ?? null, item.iconType ?? null, item.customIconPath ?? null,
      item.iconCloudFileId ?? null, item.iconCloudSha256 ?? null,
      item.parentName ?? null, item.parentSyncId ?? null, userId, categorySyncId,
    ),
  );

  if (oldName && oldKind && (oldName !== newName || oldKind !== newKind)) {
    // 上游 rename_cascade_category：只有 name 变化时 SQL 刷该用户所有 ledger 的 tx 投影。
    if (oldName !== newName) {
      statements.push(
        db.prepare(
          `UPDATE read_tx_projection SET category_name = ?, category_kind = ?
           WHERE user_id = ? AND category_sync_id = ?`
        ).bind(newName, newKind, userId, categorySyncId),
      );
    }
    for (const tx of affectedTx) {
      categorySyncIdxs.push(statements.length);
      statements.push(
        db.prepare(
          `INSERT INTO sync_changes
           (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
           VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
        ).bind(
          ledger.user_id ?? userId, ledger.id, tx.item.syncId,
          safeJsonStringify(fullTxChange(tx.item)), serverNow, userId, deviceId,
        ),
        db.prepare(
          `UPDATE read_tx_projection SET category_name = ?, category_kind = ?, source_change_id = (SELECT last_insert_rowid())
           WHERE ledger_id = ? AND sync_id = ?`
        ).bind(tx.item.categoryName, tx.item.categoryKind, ledger.id, tx.item.syncId),
      );
    }
  }

  const results = await db.batch(statements);
  const newChangeId = results[categorySyncIdxs[categorySyncIdxs.length - 1]].meta.last_row_id as number;

  // 自定义图标切换/清空 → GC 旧图标（仍被其他分类引用时保留）
  const newIconFileId = item.iconCloudFileId ? String(item.iconCloudFileId) : null;
  if (oldIconFileId && oldIconFileId !== newIconFileId) {
    try {
      const stillUsed = await db.prepare(
        'SELECT COUNT(*) AS cnt FROM user_category_projection WHERE icon_cloud_file_id = ? AND user_id = ?'
      ).bind(oldIconFileId, userId).first<{ cnt: number }>();
      if (!stillUsed?.cnt) {
        const iconRow = await db.prepare(
          "SELECT sha256, storage_path FROM attachment_files WHERE id = ? AND attachment_kind = 'category_icon'"
        ).bind(oldIconFileId).first<{ sha256: string | null; storage_path: string }>();
        if (iconRow?.storage_path) {
          try { await deleteAttachmentObjects(db, c.env, { id: oldIconFileId, ...iconRow }); } catch { /* ignore */ }
        }
        await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(oldIconFileId).run();
      }
    } catch { /* best-effort */ }
  }

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'update', entityType: 'category', entityId: categorySyncId,
    details: { name: req.name ?? null },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'category', action: 'upsert', sync_id: categorySyncId, payload: item },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: categorySyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// DELETE /write/categories/:id - 删除分类
// ---------------------------------------------------------------------------

writeRouter.delete('/ledgers/:ledgerId/categories/:id', apiValidator('json', WriteBaseSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const categorySyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM user_category_projection WHERE sync_id = ? AND user_id = ?')
    .bind(categorySyncId, userId).first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Entity not found');

  const allRows = await db
    .prepare('SELECT * FROM user_category_projection WHERE user_id = ?')
    .bind(userId).all<Record<string, any>>();
  const childCount = (allRows.results ?? []).filter(child => isChildCategory(child, row)).length;
  if (childCount > 0) {
    return httpError(c, 400, `write validation failed: category has ${childCount} child categories`);
  }
  const oldName = String(row.name ?? '').trim();
  const oldKind = String(row.kind ?? '').trim();
  if (oldName && oldKind) {
    const txCountRow = await db.prepare(
      `SELECT COUNT(*) AS cnt FROM read_tx_projection
       WHERE ledger_id = ? AND category_name = ? AND category_kind = ?`
    ).bind(ledger.id, oldName, oldKind).first<{ cnt: number }>();
    const txCount = Number(txCountRow?.cnt ?? 0);
    if (txCount > 0) {
      return httpError(c, 400, `write validation failed: category has ${txCount} transactions`);
    }
  }

  const iconFileIds = new Set<string>();
  if (row.icon_cloud_file_id) iconFileIds.add(String(row.icon_cloud_file_id));
  for (const other of allRows.results ?? []) {
    if (other.sync_id !== categorySyncId && other.parent_name === oldName && other.icon_cloud_file_id) {
      iconFileIds.add(String(other.icon_cloud_file_id));
    }
  }

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'category', ?, 'delete', '{}', ?, ?, ?, 'user')`
    ).bind(userId, categorySyncId, serverNow, userId, deviceId),
    db.prepare('DELETE FROM user_category_projection WHERE sync_id = ? AND user_id = ?')
      .bind(categorySyncId, userId),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  for (const fileId of iconFileIds) {
    try {
      const stillUsed = await db.prepare(
        'SELECT COUNT(*) AS cnt FROM user_category_projection WHERE icon_cloud_file_id = ? AND user_id = ?'
      ).bind(fileId, userId).first<{ cnt: number }>();
      if (stillUsed?.cnt) continue;
      const txRef = await db.prepare(
        `SELECT COUNT(*) AS cnt FROM read_tx_projection
         WHERE user_id = ? AND (INSTR(attachments_json, ?) > 0 OR INSTR(attachments_json, ?) > 0
           OR INSTR(pending_attachment_gc_json, ?) > 0)`
      ).bind(userId, `"cloudFileId":"${fileId}"`, `"cloudFileId": "${fileId}"`, `"${fileId}":`)
        .first<{ cnt: number }>();
      if (txRef?.cnt) continue;
      const iconRow = await db.prepare(
        "SELECT sha256, storage_path FROM attachment_files WHERE id = ? AND attachment_kind = 'category_icon'"
      ).bind(fileId).first<{ sha256: string | null; storage_path: string }>();
      if (iconRow?.storage_path) {
        try { await deleteAttachmentObjects(db, c.env, { id: fileId, ...iconRow }); } catch { /* ignore */ }
      }
      await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
    } catch { /* best-effort */ }
  }

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'delete', entityType: 'category', entityId: categorySyncId,
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'category', action: 'delete', sync_id: categorySyncId, payload: { syncId: categorySyncId } },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: categorySyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// POST /write/tags - 创建标签
// ---------------------------------------------------------------------------

writeRouter.post('/ledgers/:ledgerId/tags', apiValidator('json', WriteTagCreateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const name = normalizeName(req.name);
  if (!name) return httpError(c, 400, 'write validation failed: name is required');
  const tags = await db
    .prepare('SELECT sync_id, name FROM user_tag_projection WHERE user_id = ?')
    .bind(userId).all<{ sync_id: string; name: string | null }>();
  if (tags.results.some(t => String(t.name ?? '').trim().toLowerCase() === name.toLowerCase())) {
    return httpError(c, 400, 'write validation failed: duplicated tag');
  }

  const syncId = newSyncId('tag');
  const item: Record<string, any> = {
    syncId,
    name,
    color: req.color ?? null,
    createdByUserId: userId,
    updatedByUserId: userId,
  };
  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'tag', ?, 'upsert', ?, ?, ?, ?, 'user')`
    ).bind(userId, syncId, safeJsonStringify(item), serverNow, userId, deviceId),
    db.prepare(
      `INSERT INTO user_tag_projection (sync_id, user_id, name, color, source_change_id)
       VALUES (?, ?, ?, ?, (SELECT last_insert_rowid()))`
    ).bind(syncId, userId, name, item.color),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'create', entityType: 'tag', entityId: syncId,
    details: { name },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);
  await broadcastSharedResourceEvents(c, userId, [
    { resource_type: 'tag', action: 'upsert', sync_id: syncId, payload: item },
  ]);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: syncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// POST /write/budgets - 创建预算
// ---------------------------------------------------------------------------

writeRouter.post('/ledgers/:ledgerId/budgets', apiValidator('json', WriteBudgetCreateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const btypeRaw = String(req.type ?? '').trim().toLowerCase();
  const btype = btypeRaw === 'category' ? 'category' : 'total';
  const categoryId = asStrOrNull(req.category_id);
  const periodRaw = String(req.period ?? '').trim().toLowerCase();
  const period = ['monthly', 'weekly', 'yearly'].includes(periodRaw) ? periodRaw : 'monthly';
  const existing = await db
    .prepare('SELECT * FROM read_budget_projection WHERE ledger_id = ?')
    .bind(ledger.id).all<Record<string, any>>();
  const budgets = existing.results ?? [];
  if (btype === 'total') {
    if (budgets.some(b => String(b.budget_type ?? '').trim().toLowerCase() !== 'category')) {
      return httpError(c, 400, 'write validation failed: total budget already exists');
    }
  } else {
    if (!categoryId) {
      return httpError(c, 400, 'write validation failed: category budget requires category_id');
    }
    if (budgets.some(b => String(b.budget_type ?? '').trim().toLowerCase() === 'category'
      && String(b.category_sync_id ?? '') === categoryId)) {
      return httpError(c, 400, 'write validation failed: category budget already exists');
    }
  }
  const amount = pyFloatOrNull(req.amount);
  if (amount === null || amount <= 0) {
    return httpError(c, 400, 'write validation failed: budget amount must be > 0');
  }
  const startDay = pyIntOrNull(req.start_day) ?? 1;
  if (startDay < 1 || startDay > 28) {
    return httpError(c, 400, 'write validation failed: start_day out of range');
  }
  const enabled = req.enabled != null ? Boolean(req.enabled) : true;
  const syncId = newSyncId('bgt');
  const item: Record<string, any> = {
    syncId,
    type: btype,
    categoryId: btype === 'category' ? categoryId : null,
    amount,
    period,
    startDay,
    enabled,
    ledgerSyncId: ledger.external_id,
    createdByUserId: userId,
    updatedByUserId: userId,
  };

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'budget', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
    ).bind(
      ledger.user_id ?? userId, ledger.id, syncId, safeJsonStringify(item),
      serverNow, userId, deviceId,
    ),
    db.prepare(
      `INSERT INTO read_budget_projection
       (ledger_id, sync_id, user_id, budget_type, category_sync_id, amount, period, start_day, enabled, source_change_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT last_insert_rowid()))`
    ).bind(
      ledger.id, syncId, ledger.user_id ?? userId, btype, item.categoryId,
      amount, period, startDay, enabled ? 1 : 0,
    ),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'create', entityType: 'budget', entityId: syncId,
    details: { amount, period },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: syncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// PATCH /write/budgets/:id - 更新预算
// ---------------------------------------------------------------------------

writeRouter.patch('/ledgers/:ledgerId/budgets/:id', apiValidator('json', WriteBudgetUpdateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const budgetSyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT * FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?')
    .bind(ledger.id, budgetSyncId).first<Record<string, any>>();
  if (!row) return httpError(c, 404, 'Entity not found');

  const has = (k: string) => Object.prototype.hasOwnProperty.call(req, k);
  const item = budgetSnapshotItem(row, ledger.external_id);
  if (has('amount')) {
    const amount = pyFloatOrNull(req.amount);
    if (amount === null || amount <= 0) {
      return httpError(c, 400, 'write validation failed: budget amount must be > 0');
    }
    item.amount = amount;
  }
  if (has('period')) {
    const periodRaw = String(req.period ?? '').trim().toLowerCase();
    item.period = ['monthly', 'weekly', 'yearly'].includes(periodRaw) ? periodRaw : 'monthly';
  }
  if (has('start_day')) {
    const startDay = pyIntOrNull(req.start_day) ?? 1;
    if (startDay < 1 || startDay > 28) {
      return httpError(c, 400, 'write validation failed: start_day out of range');
    }
    item.startDay = startDay;
  }
  if (has('enabled')) item.enabled = Boolean(req.enabled);
  item.createdByUserId = userId;
  item.updatedByUserId = userId;

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'budget', ?, 'upsert', ?, ?, ?, ?, 'ledger')`
    ).bind(
      ledger.user_id ?? userId, ledger.id, budgetSyncId, safeJsonStringify(item),
      serverNow, userId, deviceId,
    ),
    db.prepare(
      `UPDATE read_budget_projection SET
       amount = ?, period = ?, start_day = ?, enabled = ?,
       source_change_id = (SELECT last_insert_rowid())
       WHERE ledger_id = ? AND sync_id = ?`
    ).bind(
      item.amount ?? null, item.period ?? null, item.startDay ?? null,
      item.enabled ? 1 : 0, ledger.id, budgetSyncId,
    ),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'update', entityType: 'budget', entityId: budgetSyncId,
    details: { amount: req.amount ?? null },
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: budgetSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// DELETE /write/budgets/:id - 删除预算
// ---------------------------------------------------------------------------

writeRouter.delete('/ledgers/:ledgerId/budgets/:id', apiValidator('json', WriteBaseSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);
  const budgetSyncId = c.req.param('id');
  const ledger = await findLedger(db, userId, c.req.param('ledgerId'), 'owner');
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  const row = await db
    .prepare('SELECT sync_id FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?')
    .bind(ledger.id, budgetSyncId).first<{ sync_id: string }>();
  if (!row) return httpError(c, 404, 'Entity not found');

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, ?, 'budget', ?, 'delete', '{}', ?, ?, ?, 'ledger')`
    ).bind(ledger.user_id ?? userId, ledger.id, budgetSyncId, serverNow, userId, deviceId),
    db.prepare('DELETE FROM read_budget_projection WHERE sync_id = ? AND ledger_id = ?')
      .bind(budgetSyncId, ledger.id),
  ]);
  const newChangeId = batchResults[0].meta.last_row_id as number;

  await insertAuditLog({
    db, userId, ledgerId: ledger.id, action: 'delete', entityType: 'budget', entityId: budgetSyncId,
  });
  await broadcastWriteEvent(c, ledger.id, newChangeId);

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    idempotency_replayed: false,
    entity_id: budgetSyncId,
  } as WriteCommitMeta);
});

// ---------------------------------------------------------------------------
// POST /write/categories/init-defaults - 创建默认分类
// ---------------------------------------------------------------------------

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



// ---------------------------------------------------------------------------
// PUT /write/exchange-rate-overrides - 设置汇率覆盖
// ---------------------------------------------------------------------------

const ExchangeRateSchema = z.object({
  base_currency: z.string().regex(/^[A-Za-z]{3,8}$/),
  quote_currency: z.string().regex(/^[A-Za-z]{3,8}$/),
  rate: z.string().min(1).max(32),
});

writeRouter.put('/exchange-rate-overrides', apiValidator('json', ExchangeRateSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const { base_currency, quote_currency, rate } = c.req.valid('json');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  const base = String(base_currency).trim().toUpperCase();
  const quote = String(quote_currency).trim().toUpperCase();
  if (base === quote) return httpError(c, 422, 'base and quote must differ');

  const trimmedRate = String(rate).trim();
  const lowerRate = trimmedRate.toLowerCase();
  let rateNum: number;
  if (['nan', '+nan', '-nan', 'inf', '+inf', '-inf', 'infinity', '+infinity', '-infinity'].includes(lowerRate)) {
    rateNum = lowerRate.includes('nan') ? Number.NaN : (lowerRate.startsWith('-') ? -Infinity : Infinity);
  } else {
    rateNum = Number(trimmedRate);
    if (!trimmedRate || Number.isNaN(rateNum)) return httpError(c, 422, 'rate must be a number');
  }
  if (!(rateNum > 0.000001 && rateNum < 1e9)) return httpError(c, 422, 'rate out of range');

  const existingPair = await db.prepare(
    'SELECT sync_id FROM user_exchange_rate_projection WHERE user_id = ? AND base_currency = ? AND quote_currency = ?'
  ).bind(userId, base, quote).first<{ sync_id: string }>();
  const syncId = existingPair?.sync_id || `rate-${crypto.randomUUID()}`;
  const existing = await db.prepare(
    'SELECT sync_id FROM user_exchange_rate_projection WHERE user_id = ? AND sync_id = ?'
  ).bind(userId, syncId).first<{ sync_id: string }>();
  const payload = {
    syncId,
    baseCurrency: base,
    quoteCurrency: quote,
    rate: String(rate),
    updatedAt: serverNow,
  };

  const batchResults = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'exchange_rate_override', ?, 'upsert', ?, ?, ?, ?, 'user')`
    ).bind(userId, syncId, safeJsonStringify(payload), serverNow, userId, deviceId),
    existing
      ? db.prepare(
          `UPDATE user_exchange_rate_projection
           SET base_currency = ?, quote_currency = ?, rate = ?, updated_at = ?,
               source_change_id = (SELECT last_insert_rowid())
           WHERE user_id = ? AND sync_id = ?`
        ).bind(base, quote, String(rate), serverNow, userId, syncId)
      : db.prepare(
          `INSERT INTO user_exchange_rate_projection
           (user_id, sync_id, base_currency, quote_currency, rate, updated_at, source_change_id)
           VALUES (?, ?, ?, ?, ?, ?, (SELECT last_insert_rowid()))`
        ).bind(userId, syncId, base, quote, String(rate), serverNow),
  ]);
  const changeId = batchResults[0].meta.last_row_id as number;

  await broadcastExchangeRateOverride(c, userId, changeId).catch(() => {});
  return c.json({ sync_id: syncId, base_currency: base, quote_currency: quote, rate: String(rate) });
});

// 广播汇率覆盖变更到当前用户
async function broadcastExchangeRateOverride(c: any, userId: string, changeId: number): Promise<void> {
  const payload = {
    type: 'sync_change',
    ledgerId: '__user_global__',
    serverCursor: changeId,
    serverTimestamp: nowUtc(),
  };
  await broadcastToUser(c, userId, payload);
}

writeRouter.delete('/exchange-rate-overrides', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const rawBase = c.req.query('base_currency');
  const rawQuote = c.req.query('quote_currency');
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  const queryIssues: Array<{ type: string; loc: string[]; msg: string; input?: unknown }> = [];
  if (rawBase === undefined) {
    queryIssues.push({ type: 'missing', loc: ['query', 'base_currency'], msg: 'Field required', input: null });
  }
  if (rawQuote === undefined) {
    queryIssues.push({ type: 'missing', loc: ['query', 'quote_currency'], msg: 'Field required', input: null });
  }
  if (queryIssues.length) return validationError(c, queryIssues);

  const base = String(rawBase).toUpperCase();
  const quote = String(rawQuote).toUpperCase();
  const existingRow = await db.prepare(
    'SELECT sync_id FROM user_exchange_rate_projection WHERE user_id = ? AND base_currency = ? AND quote_currency = ?'
  ).bind(userId, base, quote).first<{ sync_id: string }>();
  if (!existingRow) return httpError(c, 404, 'override not found');
  const deleteSyncId = existingRow.sync_id;

  const delResult = await db.batch([
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
       VALUES (?, NULL, 'exchange_rate_override', ?, 'delete', '{}', ?, ?, ?, 'user')`
    ).bind(userId, deleteSyncId, serverNow, userId, deviceId),
    db.prepare('DELETE FROM user_exchange_rate_projection WHERE user_id = ? AND sync_id = ?')
      .bind(userId, deleteSyncId),
    // 对齐 sync_applier._delete_user_exchange_rate_override：清掉 upsert 历史，保留 delete
    db.prepare(
      `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = 'exchange_rate_override' AND entity_sync_id = ? AND action != 'delete'`
    ).bind(userId, deleteSyncId),
  ]);
  const delChangeId = delResult[0].meta.last_row_id as number;

  await broadcastExchangeRateOverride(c, userId, delChangeId).catch(() => {});
  return c.json({ sync_id: deleteSyncId, base_currency: base, quote_currency: quote, rate: null });
});

export default writeRouter;
