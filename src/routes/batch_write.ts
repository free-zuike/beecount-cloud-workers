/**
 * 批量写路由模块 - 实现批量交易操作接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的批量交易端点：
 * - POST /write/transactions/batch        - 批量创建交易（B2/B3 AI 记账用）
 * - POST /write/transactions/batch-delete - 批量删除交易
 *
 * 批量创建特殊能力：
 * - N 笔交易一次 commit（一次 snapshot lock + 一批 SyncChange）
 * - auto_ai_tag（默认 true）：自动加「AI 记账」tag
 * - extra_tag_name：额外标签（B2 图片记账 / B3 文字记账）
 * - attach_image_id：B2 从 image_cache 取图片字节存为附件
 *
 * @module routes/batch_write
 */

import { Hono } from 'hono';

import { normalizeTransactionAccounts } from '../lib/transaction-normalization';
import { newSyncId } from '../lib/sync-id';
import { serverLogger } from '../lib/logger';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { uploadToStorage, downloadFromStorage, deleteFromStorage, r2ObjectExists } from '../lib/storage-adapter';
import { deleteAttachmentObjects } from '../lib/attachment-r2';
import { randomUUID } from 'crypto';
import { insertAuditRecord } from '../lib/audit';
import { idempotencyMiddleware } from '../lib/idempotency';
import { httpError, httpErrorPayload, validationError } from '../lib/http-error';
import { apiValidator } from '../lib/api-validator';
import { pydanticDatetimeSchema } from '../lib/pydantic-validation';
import { toPydanticUtcIso, toStorageUtcIso } from '../lib/datetime';
import { getRequestId } from '../lib/request-id';

// ===========================
// 辅助函数
// ===========================

function nowUtc(): string {
  return new Date().toISOString();
}

function safeJsonStringify(obj: unknown): string {
  return JSON.stringify(obj);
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

function writeDeviceId(c: any): string {
  return c.req.header('X-Device-ID') || 'web-console';
}

function toIso8601(raw: unknown): string {
  if (raw instanceof Date) return toUtcIso(raw);
  if (typeof raw === 'string' && raw.trim()) {
    let value = raw.trim();
    if (value.endsWith('Z')) value = value.slice(0, -1) + '+00:00';
    if (!/[zZ]$/.test(value) && !/[+-]\d{2}:?\d{2}$/.test(value)) value += 'Z';
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return toUtcIso(d);
  }
  return toUtcIso(new Date());
}

function pyFloat(raw: unknown): number {
  if (raw == null) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'string') {
    const n = Number(raw.trim());
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function normalizeTxTags(raw: unknown): string | null {
  if (raw == null) return null;
  let parts: string[];
  if (Array.isArray(raw)) parts = raw.map(v => String(v).trim()).filter(Boolean);
  else if (typeof raw === 'string') parts = raw.split(',').map(v => v.trim()).filter(Boolean);
  else return null;
  const dedup = [...new Set(parts)];
  return dedup.length ? dedup.join(',') : null;
}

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

function fullTxChange(item: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { note: null, tags: '', tagIds: [], ...item };
  return normalizeCamelTxAccounts(out);
}

/** 取写权限账本（owner/editor member，且未软删）。 */
async function findWriteLedger(
  db: D1Database,
  userId: string,
  externalId: string,
): Promise<{ id: string; external_id: string; user_id: string | null; currency?: string | null } | null> {
  const row = await db.prepare(
    `SELECT l.* FROM ledgers l
     JOIN ledger_members lm ON lm.ledger_id = l.id
     WHERE l.external_id = ? AND lm.user_id = ? AND lm.role IN ('owner', 'editor')
       AND NOT EXISTS (
         SELECT 1 FROM sync_changes sc
         WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
           AND sc.action = 'delete'
           AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                               WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
       )`
  ).bind(externalId, userId).first<{ id: string; external_id: string; user_id: string | null; currency?: string | null }>();
  return row ?? null;
}

async function broadcastLedger(c: any, ledgerId: string, changeId: number, serverNow: string): Promise<void> {
  try {
    const db = c.env.DB as D1Database;
    const ledger = await db.prepare('SELECT external_id FROM ledgers WHERE id = ?')
      .bind(ledgerId).first<{ external_id: string }>();
    if (!ledger) return;
    const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?')
      .bind(ledgerId).all<{ user_id: string }>();
    const payload = {
      type: 'sync_change',
      ledgerId: ledger.external_id,
      serverCursor: changeId,
      serverTimestamp: serverNow,
    };
    for (const m of members.results ?? []) {
      try {
        const doId = c.env.BEECOUNT_DO.idFromName(`ws-${m.user_id}`);
        const stub = c.env.BEECOUNT_DO.get(doId);
        await stub.fetch(new Request('https://dummy/broadcast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: JSON.stringify(payload) }),
        }));
      } catch { /* ignore */ }
      try {
        const { getWsManager } = await import('../lib/ws-manager');
        await getWsManager().broadcastToUser(m.user_id, payload);
      } catch { /* ignore */ }
    }
  } catch { /* best-effort */ }
}

/** 无引用附件 GC（ledger scope；对齐上游 gc_orphan_attachments_for_ledger） */
async function gcLedgerAttachments(
  db: D1Database,
  env: { R2?: R2Bucket },
  ledgerId: string,
  fileIds: Iterable<string>,
): Promise<void> {
  for (const rawId of fileIds) {
    const fileId = String(rawId ?? '').trim();
    if (!fileId) continue;
    try {
      const cf1 = `"cloudFileId":"${fileId}"`;
      const cf2 = `"cloudFileId": "${fileId}"`;
      const ref = await db.prepare(
        `SELECT COUNT(*) AS cnt FROM read_tx_projection
         WHERE ledger_id = ? AND (INSTR(attachments_json, ?) > 0 OR INSTR(attachments_json, ?) > 0
           OR INSTR(pending_attachment_gc_json, ?) > 0)`
      ).bind(ledgerId, cf1, cf2, `"${fileId}":`).first<{ cnt: number }>();
      if (ref?.cnt) continue;
      const att = await db.prepare(
        'SELECT id, sha256, storage_path FROM attachment_files WHERE id = ? AND ledger_id = ?'
      ).bind(fileId, ledgerId).first<{ id: string; sha256: string | null; storage_path: string }>();
      if (!att) continue;
      if (att.storage_path) {
        try { await deleteAttachmentObjects(db, env, att); } catch { /* ignore */ }
      }
      await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
    } catch { /* best-effort */ }
  }
}

// ===========================
// Schema 定义
// ===========================

const BatchTransactionCreateSchema = z.object({
  base_change_id: z.number().int().min(0).default(0),
  transactions: z.array(z.object({
    tx_type: z.string().default('expense'),
    amount: z.number(),
    happened_at: pydanticDatetimeSchema(),
    note: z.string().nullable().optional(),
    category_name: z.string().nullable().optional(),
    category_kind: z.string().nullable().optional(),
    account_name: z.string().nullable().optional(),
    from_account_name: z.string().nullable().optional(),
    to_account_name: z.string().nullable().optional(),
    category_id: z.string().nullable().optional(),
    account_id: z.string().nullable().optional(),
    from_account_id: z.string().nullable().optional(),
    to_account_id: z.string().nullable().optional(),
    tags: z.array(z.string()).nullable().optional(),
    currency_code: z.string().nullable().optional(),
    native_amount: z.number().nullable().optional(),
    tag_ids: z.array(z.string()).nullable().optional(),
    attachments: z.array(z.record(z.any())).nullable().optional(),
    exclude_from_stats: z.boolean().default(false),
    exclude_from_budget: z.boolean().default(false),
  })).min(1).max(50),
  auto_ai_tag: z.boolean().default(true),
  extra_tag_name: z.string().nullable().optional(),
  attach_image_id: z.string().nullable().optional(),
  locale: z.string().default('zh'),
});

const BatchTransactionDeleteSchema = z.object({
  tx_ids: z.array(z.string()).min(1).max(200),
  base_change_id: z.number().int().min(0).default(0),
});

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

/**
 * B2 共享附件：consume ai_image_cache（一次性，user_id 校验防越权），转正式
 * attachment 一份。对齐原版 consume_image → _create_attachment_from_bytes：
 * sha256 dedup — 同 ledger 已有相同 sha 就复用；找不到/过期/异用户 → null。
 */
async function consumeAiImageAsAttachment(
  db: D1Database,
  env: { R2?: R2Bucket },
  userId: string,
  ledger: { id: string; external_id: string },
  attachImageId: string,
): Promise<Record<string, unknown> | null> {
  const cacheRow = await db
    .prepare('SELECT user_id, mime_type, size_bytes, r2_key FROM ai_image_cache WHERE image_id = ?')
    .bind(attachImageId)
    .first<{ user_id: string; mime_type: string; size_bytes: number; r2_key: string }>();
  let imageBytes: Uint8Array | null = null;
  if (cacheRow && cacheRow.user_id === userId) {
    // 新数据统一存 beecount/ai-tmp/...（downloadFromStorage 自动加前缀）；
    // 兼容历史上直接 env.R2.put 写入的无前缀对象，避免旧缓存全部丢失。
    imageBytes = await downloadFromStorage(db, env, cacheRow.r2_key);
    if (!imageBytes && env.R2) {
      const legacyObj = await env.R2.get(cacheRow.r2_key).catch(() => null);
      if (legacyObj) {
        imageBytes = new Uint8Array(await legacyObj.arrayBuffer());
        if (imageBytes.byteLength === 0) imageBytes = null;
      }
    }
  }
  // 清理缓存文件（同时清理历史的无前缀对象，避免残留）
  if (cacheRow?.r2_key) {
    await deleteFromStorage(db, env, cacheRow.r2_key);
    if (env.R2) {
      try { await env.R2.delete(cacheRow.r2_key); } catch {}
    }
  }
  if (!imageBytes) {
    // 缓存已过期/异用户/无可用存储：删 DB 缓存行后返回 null
    await db.prepare('DELETE FROM ai_image_cache WHERE image_id = ?').bind(attachImageId).run().catch(() => {});
    return null;
  }

  const hashBuf = await crypto.subtle.digest('SHA-256', imageBytes.slice().buffer);
  const sha256 = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  const existing = await db
    .prepare(
      `SELECT id, storage_path, file_name, mime_type, size_bytes FROM attachment_files
       WHERE sha256 = ? AND ledger_id = ? AND attachment_kind = 'transaction'
       ORDER BY created_at ASC, id ASC LIMIT 1`
    )
    .bind(sha256, ledger.id)
    .first<{ id: string; storage_path: string | null; file_name: string | null; mime_type: string | null; size_bytes: number }>();
  if (existing) {
    // 去重命中：若历史记录对应的 R2 原件丢失，用本次图片字节补写回原路径
    if (existing.storage_path) {
      const storagePath = existing.storage_path.replace(/^beecount\//, '');
      const available = await r2ObjectExists(env, storagePath);
      if (available === false) {
        const repair = await uploadToStorage(
          db, env, storagePath, imageBytes, existing.mime_type || cacheRow!.mime_type || 'image/jpeg',
        );
        if (!repair.ok) {
          await db.prepare('DELETE FROM ai_image_cache WHERE image_id = ?').bind(attachImageId).run().catch(() => {});
          serverLogger.error('src.routes.batch_write', '[BATCH] AI attachment repair upload failed: no available storage', { storagePath });
          return null;
        }
      }
    }
    await db.prepare('DELETE FROM ai_image_cache WHERE image_id = ?').bind(attachImageId).run().catch(() => {});
    return {
      cloudFileId: existing.id,
      fileName: existing.file_name || 'screenshot.jpg',
      mimeType: existing.mime_type || cacheRow!.mime_type || 'image/jpeg',
      sha256,
      sizeBytes: existing.size_bytes ?? cacheRow!.size_bytes,
    };
  }
  const fileId = randomUUID();
  const mime = cacheRow!.mime_type || 'image/jpeg';
  const fileExt = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : mime.includes('gif') ? '.gif' : '.jpg';
  const r2Key = `attachments/${ledger.external_id}/${fileId}_screenshot${fileExt}`;
  // 统一存储入口（R2 优先 + 远端回退，storage-adapter 自动加 beecount/ 前缀）——
  // 直接 env.R2.put(r2Key) 会存无前缀 key，与其余附件不一致，且清理入口
  // （deleteFromStorage 加前缀）删不到 → 残留对象。
  const uploadResult = await uploadToStorage(db, env, r2Key, imageBytes, mime);
  if (!uploadResult.ok) {
    // 上传失败不能写 attachment_files（会留下“有记录无原件”的缺失附件）；
    // 删缓存后返回 null，让交易照常落库但不挂损坏的附件。
    await db.prepare('DELETE FROM ai_image_cache WHERE image_id = ?').bind(attachImageId).run().catch(() => {});
    serverLogger.error('src.routes.batch_write', '[BATCH] AI image attachment upload failed: no available storage', { r2Key });
    return null;
  }
  // 删缓存 + 插附件同事务原子写入
  await db.batch([
    db.prepare('DELETE FROM ai_image_cache WHERE image_id = ?').bind(attachImageId),
    db.prepare(
      `INSERT INTO attachment_files
       (id, ledger_id, user_id, sha256, size_bytes, mime_type, file_name, storage_path, attachment_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'transaction', ?)`
    ).bind(fileId, ledger.id, userId, sha256, cacheRow!.size_bytes, mime, `screenshot${fileExt}`, r2Key, nowUtc()),
  ]);
  // 并发去重兜底：同 sha 并发写入时统一返回最早行（对齐上传端点 canonical）
  const canonical = await db
    .prepare(
      `SELECT id FROM attachment_files
       WHERE sha256 = ? AND ledger_id = ? AND attachment_kind = 'transaction'
       ORDER BY created_at ASC, id ASC LIMIT 1`
    )
    .bind(sha256, ledger.id)
    .first<{ id: string }>();
  return {
    cloudFileId: canonical?.id ?? fileId,
    fileName: `screenshot${fileExt}`,
    mimeType: mime,
    sha256,
    sizeBytes: cacheRow!.size_bytes,
  };
}

/** 把共享 attachment 合并进单笔 tx 的 attachments（若该笔自带附件则排在后面相安无事）。 */
function mergeSharedAttachment(
  txAttachments: unknown,
  shared: Record<string, unknown> | null,
): unknown {
  if (!shared) return txAttachments ?? null;
  if (Array.isArray(txAttachments) && txAttachments.length) return txAttachments;
  return [shared];
}

/** tags 字段归一为 string[]（兼容 string | array 两种输入） */
function splitTags(tags: unknown): string[] {
  if (Array.isArray(tags)) return tags.filter((t): t is string => typeof t === 'string' && !!t.trim());
  if (typeof tags === 'string' && tags.trim()) {
    return tags.split(/[,，、;；]/).map(t => t.trim()).filter(Boolean);
  }
  return [];
}

/** 对齐原版 _AI_TAG_BY_LOCALE：zh → AI记账 / zh-TW → AI記帳 / en → AI */
function aiTagNameByLocale(locale: string): string {
  const norm = (locale || 'zh').toLowerCase().replace('_', '-');
  if (norm.startsWith('zh-tw') || ['zh-hant', 'zh-hk', 'zh-mo'].includes(norm)) return 'AI記帳';
  if (norm.startsWith('zh')) return 'AI记账';
  return 'AI';
}

/**
 * 对齐原版 _resolve_or_make_ai_tag_name：先 lookup 同用户已有含 AI 的 tag
 * （跨 ledger user-global）→ 命中复用其名；没命中按 locale 起名。
 */
async function resolveOrMakeAiTagName(db: D1Database, userId: string, locale: string): Promise<string> {
  const rows = await db
    .prepare('SELECT name FROM user_tag_projection WHERE user_id = ? AND name LIKE ?')
    .bind(userId, '%AI%')
    .all<{ name: string | null }>();
  for (const r of rows.results) {
    if (r.name && r.name.toUpperCase().includes('AI')) return r.name;
  }
  return aiTagNameByLocale(locale);
}

/**
 * 批量创建核心（对齐原版 transactions_batch.py）：
 * 1. attach_image_id → 转正式 attachment（已有 consumeAiImageAsAttachment）
 * 2. auto_ai_tag + extra_tag_name → auto_tag_names
 * 3. ensure 所有用到的 tag 名字在 user_tag_projection 有实体，得 name→sync_id map
 *    （tx.tags 名字 + auto tags；新建的 tag 也发 sync_changes + 写投影）
 * 4. 每笔 tx：tags_csv = 合并后的名字、tag_sync_ids_json = 反查 sync_id（issue #5）
 */
/**
 * 对齐原版 mcp/attachments.py::resolve_transaction_attachments：
 * 交易attachments 只接受本账本已上传的 transaction 附件 id，按传入顺序输出权威引用
 * （fileName/originalName/fileSize/mimeType/cloudFileId/cloudSha256/sortOrder）。
 * 空 id / 重复 id / 非本账本或未知 id → 抛错，由调用方转成 400 BATCH_TX_INVALID。
 */
function collectCloudFileIds(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  const ids: string[] = [];
  for (const a of attachments) {
    const id = (a as Record<string, unknown> | null)?.cloudFileId;
    ids.push(typeof id === 'string' ? id : '');
  }
  return ids;
}

async function resolveTransactionAttachments(
  db: D1Database,
  ledgerId: string,
  fileIds: string[],
): Promise<Array<Record<string, unknown>>> {
  if (fileIds.some(v => typeof v !== 'string' || !v.trim())) {
    throw new Error('attachments must contain non-empty uploaded file IDs');
  }
  const ids = fileIds.map(v => v.trim());
  if (new Set(ids).size !== ids.length) {
    throw new Error('Duplicate attachment file IDs are not allowed');
  }
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = await db
    .prepare(
      `SELECT id, file_name, size_bytes, mime_type, sha256 FROM attachment_files
       WHERE id IN (${placeholders}) AND ledger_id = ? AND attachment_kind = 'transaction'`
    )
    .bind(...ids, ledgerId)
    .all<{ id: string; file_name: string | null; size_bytes: number; mime_type: string | null; sha256: string }>();
  const byId = new Map(rows.results.map(r => [r.id, r]));
  if (byId.size !== ids.length) {
    throw new Error('Attachment not found in the target ledger; upload it there first');
  }
  return ids.map((id, index) => {
    const row = byId.get(id)!;
    return {
      fileName: `${row.id}_${row.file_name || 'attachment.bin'}`,
      originalName: row.file_name || 'attachment.bin',
      fileSize: row.size_bytes,
      mimeType: row.mime_type ?? 'application/octet-stream',
      cloudFileId: row.id,
      cloudSha256: row.sha256,
      sortOrder: index,
    };
  });
}

async function runBatchCreate(c: any, ledgerExternalId: string): Promise<Response> {
  const db = c.env.DB as D1Database;
  const userId = c.get('userId') as string;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = c.req.header('X-Device-ID') || 'web-console';

  const ledger = await findWriteLedger(db, userId, ledgerExternalId);
  if (!ledger) return httpError(c, 404, 'Ledger not found');
  const ledgerUserId = ledger.user_id ?? userId;

  // 先校验所有交易类型（上游 create_transaction ValueError → BATCH_TX_INVALID）
  for (const [i, tx] of (req.transactions as Array<Record<string, any>>).entries()) {
    const txType = String(tx.tx_type ?? 'expense');
    if (!['expense', 'income', 'transfer'].includes(txType)) {
      return c.json({
        ...httpErrorPayload(400, 'write validation failed: invalid transaction type', getRequestId(c)),
        error_code: 'BATCH_TX_INVALID',
        failed_index: i,
      }, 400);
    }
  }

  // B2 共享附件：consume ai_image_cache 转正式 attachment（一次性）
  const sharedAttachment = req.attach_image_id
    ? await consumeAiImageAsAttachment(db, c.env, userId, ledger, req.attach_image_id)
    : null;

  // 自动 tag（AI 记账 + extra_tag_name）
  const autoTagNames: string[] = [];
  if (req.auto_ai_tag) autoTagNames.push(await resolveOrMakeAiTagName(db, userId, req.locale || 'zh'));
  if (req.extra_tag_name) autoTagNames.push(req.extra_tag_name);

  // 先校验全部 attachments，任何一条非法整批拒绝（不落 tag/tx）
  const resolvedAttachments: unknown[] = [];
  for (const [i, tx] of (req.transactions as Array<Record<string, any>>).entries()) {
    if (tx.attachments === undefined || tx.attachments === null) {
      resolvedAttachments.push(mergeSharedAttachment(tx.attachments, sharedAttachment));
      continue;
    }
    try {
      resolvedAttachments.push(
        await resolveTransactionAttachments(db, ledger.id, collectCloudFileIds(tx.attachments)),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({
        ...httpErrorPayload(400, message, getRequestId(c)),
        error_code: 'BATCH_TX_INVALID',
        failed_index: i,
      }, 400);
    }
  }

  // name → sync_id map（已有 tag + 需要新建的 tag 实体）
  const tagNameToSyncId = new Map<string, string>();
  const existingTags = await db
    .prepare('SELECT sync_id, name FROM user_tag_projection WHERE user_id = ?')
    .bind(userId)
    .all<{ sync_id: string; name: string | null }>();
  for (const t of existingTags.results) {
    const n = String(t.name ?? '').trim();
    if (n) tagNameToSyncId.set(n, t.sync_id);
  }

  const neededNames = new Set<string>(autoTagNames.map(n => String(n).trim()).filter(Boolean));
  for (const tx of req.transactions) {
    for (const t of splitTags(tx.tags)) {
      const trimmed = String(t).trim();
      if (trimmed) neededNames.add(trimmed);
    }
  }
  const createdTags: Array<{ syncId: string; name: string }> = [];
  for (const name of neededNames) {
    if (tagNameToSyncId.has(name)) continue;
    const tagSyncId = newSyncId('tag');
    const tagPayload = {
      syncId: tagSyncId,
      name,
      color: null,
      createdByUserId: userId,
      updatedByUserId: userId,
    };
    await db.batch([
      db.prepare(
        `INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
         VALUES (?, NULL, 'tag', ?, 'upsert', ?, ?, ?, ?, 'user')`
      ).bind(userId, tagSyncId, JSON.stringify(tagPayload), serverNow, userId, deviceId),
      db.prepare(
        `INSERT INTO user_tag_projection (sync_id, user_id, name, color, source_change_id)
         VALUES (?, ?, ?, NULL, (SELECT last_insert_rowid()))`
      ).bind(tagSyncId, userId, name),
    ]);
    tagNameToSyncId.set(name, tagSyncId);
    createdTags.push({ syncId: tagSyncId, name });
  }

  const createdSyncIds: string[] = [];
  let maxChangeId = 0;

  for (const [txIndex, tx] of (req.transactions as Array<Record<string, any>>).entries()) {
    const txSyncId = newSyncId('tx');
    const txType = String(tx.tx_type ?? 'expense');

    const item: Record<string, any> = {
      syncId: txSyncId,
      type: txType,
      amount: pyFloat(tx.amount),
      happenedAt: toIso8601(tx.happened_at),
    };
    const currencyCode = tx.currency_code;
    const nativeAmount = tx.native_amount;
    if (currencyCode != null) item.currencyCode = String(currencyCode).toUpperCase();
    if (nativeAmount != null) item.nativeAmount = pyFloat(nativeAmount);
    if (tx.note != null) item.note = String(tx.note);
    if (tx.category_name != null) item.categoryName = String(tx.category_name);
    if (tx.category_kind != null) item.categoryKind = String(tx.category_kind);
    if (tx.category_id != null) item.categoryId = String(tx.category_id);
    if (tx.account_name != null) item.accountName = String(tx.account_name);
    if (tx.account_id != null) item.accountId = String(tx.account_id);
    if (tx.from_account_name != null) item.fromAccountName = String(tx.from_account_name);
    if (tx.from_account_id != null) item.fromAccountId = String(tx.from_account_id);
    if (tx.to_account_name != null) item.toAccountName = String(tx.to_account_name);
    if (tx.to_account_id != null) item.toAccountId = String(tx.to_account_id);

    const userTags = splitTags(tx.tags).map(t => String(t).trim()).filter(Boolean);
    const mergedNames = [...userTags];
    for (const t of autoTagNames) {
      const trimmed = String(t).trim();
      if (trimmed && !mergedNames.includes(trimmed)) mergedNames.push(trimmed);
    }
    const tagsCsv = normalizeTxTags(mergedNames);
    if (tagsCsv !== null) item.tags = tagsCsv;
    const tagIds: string[] = [];
    for (const n of mergedNames) {
      const sid = tagNameToSyncId.get(n);
      if (sid && !tagIds.includes(sid)) tagIds.push(sid);
    }
    if (tagIds.length) item.tagIds = tagIds;
    const attachments = resolvedAttachments[txIndex];
    if (Array.isArray(attachments)) item.attachments = attachments;
    item.excludeFromStats = Boolean(tx.exclude_from_stats);
    item.excludeFromBudget = Boolean(tx.exclude_from_budget);
    item.createdByUserId = userId;
    item.updatedByUserId = userId;
    normalizeCamelTxAccounts(item);

    // 投影账户按名补全（#41；只在投影，不改 emitted payload）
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

    const payload = fullTxChange(item);
    const tagIdsJson = Array.isArray(item.tagIds) && item.tagIds.length ? safeJsonStringify(item.tagIds) : null;
    const attachmentsJson = Array.isArray(item.attachments) && item.attachments.length
      ? safeJsonStringify(item.attachments) : null;
    const happenedAtStored = toStorageUtcIso(item.happenedAt) ?? item.happenedAt;

    const batchResults = await db.batch([
      db.prepare(`INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
        VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, ?, ?, 'ledger')`)
        .bind(ledgerUserId, ledger.id, txSyncId, safeJsonStringify(payload), serverNow, userId, deviceId),
      db.prepare(`INSERT INTO read_tx_projection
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
          ?, ?, ?, ?, ?, ?)`)
        .bind(ledger.id, txSyncId, ledgerUserId, txType, item.amount, happenedAtStored,
          item.note ?? null,
          item.categoryId ?? null, item.categoryName ?? null, item.categoryKind ?? null,
          accountSyncId, item.accountName ?? null,
          fromAccountSyncId, item.fromAccountName ?? null,
          toAccountSyncId, item.toAccountName ?? null,
          item.tags ?? null,
          tagIdsJson,
          attachmentsJson,
          item.excludeFromStats ? 1 : 0,
          item.excludeFromBudget ? 1 : 0,
          userId, userId,
          item.currencyCode ?? null,
          item.nativeAmount ?? null),
    ]);

    const changeId = batchResults[0].meta.last_row_id as number;
    maxChangeId = Math.max(maxChangeId, changeId);
    createdSyncIds.push(txSyncId);
  }

  await insertAuditRecord(db, {
    userId,
    ledgerId: ledger.id,
    action: 'web_tx_batch_create',
    metadata: {
      ledgerId: ledger.external_id, baseChangeId: req.base_change_id || 0,
      newChangeId: maxChangeId, createdCount: createdSyncIds.length,
      createdIds: createdSyncIds,
      attachmentFileId: sharedAttachment?.cloudFileId ?? null,
      autoTagNames: autoTagNames,
    },
  });

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id || 0,
    new_change_id: maxChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    created_sync_ids: createdSyncIds,
    attachment_id: sharedAttachment?.cloudFileId ?? null,
  });
}

const batchWriteRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// Idempotency-Key 幂等中间件（对齐上游 _prepare_write，batch create/delete 端点）。
batchWriteRouter.use('*', idempotencyMiddleware);

const batchDeleteHandler = async (c: any) => {
  serverLogger.info('app', '[BATCH] batchDeleteHandler matched, url:', c.req.url);
  const userId = c.get('userId');
  const db = c.env.DB as D1Database;
  const req = c.req.valid('json') as Record<string, any>;
  const serverNow = nowUtc();
  const deviceId = writeDeviceId(c);

  const ledgerExternalId = c.req.param('ledgerId');
  if (!ledgerExternalId) return httpError(c, 404, 'Ledger not found');
  const ledger = await findWriteLedger(db, userId, ledgerExternalId);
  if (!ledger) return httpError(c, 404, 'Ledger not found');
  const ledgerUserId = ledger.user_id ?? userId;

  // 去重（保序），同一 sync_id 只删一次
  const uniqueIds: string[] = [];
  const seenIds = new Set<string>();
  for (const raw of req.tx_ids as string[]) {
    if (raw && !seenIds.has(raw)) {
      uniqueIds.push(raw);
      seenIds.add(raw);
    }
  }

  // 读取源投影（含附件/创建人），按 actor 校验鉴权
  const rowMap = new Map<string, Record<string, any>>();
  for (let i = 0; i < uniqueIds.length; i += 90) {
    const chunk = uniqueIds.slice(i, i + 90);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db.prepare(
      `SELECT * FROM read_tx_projection WHERE ledger_id = ? AND sync_id IN (${placeholders})`
    ).bind(ledger.id, ...chunk).all<Record<string, any>>();
    for (const r of rows.results ?? []) rowMap.set(r.sync_id, r);
  }

  const deletedIds: string[] = [];
  const failed: Array<{ tx_id: string; reason: string; message?: string }> = [];
  const deleteSlots: number[] = [];
  const stmts: any[] = [];
  const gcFileIds = new Set<string>();

  for (const txSyncId of uniqueIds) {
    const row = rowMap.get(txSyncId);
    if (!row) {
      failed.push({ tx_id: txSyncId, reason: 'not_found', message: 'transaction not in ledger' });
      continue;
    }
    const creator = row.created_by_user_id;
    if (typeof creator === 'string' && creator.trim() && creator.trim() !== userId) {
      failed.push({
        tx_id: txSyncId,
        reason: 'permission_denied',
        message: 'write role forbidden: entity owner mismatch',
      });
      continue;
    }
    if (row.attachments_json) {
      try {
        const atts = JSON.parse(String(row.attachments_json));
        if (Array.isArray(atts)) {
          for (const a of atts) {
            if (a && typeof a === 'object' && typeof a.cloudFileId === 'string' && a.cloudFileId.trim()) {
              gcFileIds.add(a.cloudFileId.trim());
            }
          }
        }
      } catch { /* ignore */ }
    }
    if (row.pending_attachment_gc_json) {
      try {
        const pending = JSON.parse(String(row.pending_attachment_gc_json));
        if (pending && typeof pending === 'object') {
          for (const k of Object.keys(pending)) if (k) gcFileIds.add(k);
        }
      } catch { /* ignore */ }
    }
    deleteSlots.push(stmts.length);
    stmts.push(
      db.prepare(
        `INSERT INTO sync_changes
         (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_device_id, updated_by_user_id, scope)
         VALUES (?, ?, 'transaction', ?, 'delete', '{}', ?, ?, ?, 'ledger')`
      ).bind(ledgerUserId, ledger.id, txSyncId, serverNow, deviceId, userId),
      db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
        .bind(ledger.id, txSyncId),
    );
    deletedIds.push(txSyncId);
  }

  const allResults: Array<{ meta: { last_row_id: number; changes: number } }> = [];
  for (let i = 0; i < stmts.length; i += 100) {
    const chunk = stmts.slice(i, i + 100);
    const results = await db.batch(chunk);
    allResults.push(...(results as unknown as Array<{ meta: { last_row_id: number; changes: number } }>));
  }
  let newChangeId = 0;
  for (const slot of deleteSlots) {
    newChangeId = Math.max(newChangeId, Number(allResults[slot]?.meta?.last_row_id ?? 0));
  }
  if (newChangeId === 0) {
    const latest = await db.prepare('SELECT MAX(change_id) AS m FROM sync_changes WHERE ledger_id = ?')
      .bind(ledger.id).first<{ m: number | null }>();
    newChangeId = Number(latest?.m ?? 0);
  }

  if (gcFileIds.size) {
    await gcLedgerAttachments(db, c.env, ledger.id, gcFileIds);
  }

  await insertAuditRecord(db, {
    userId,
    ledgerId: ledger.id,
    action: 'web_tx_batch_delete',
    metadata: {
      ledgerId: ledger.external_id, baseChangeId: req.base_change_id || 0,
      newChangeId, deletedCount: deletedIds.length, deletedIds,
      failedCount: failed.length, failedIds: failed.map((f) => f.tx_id),
    },
  });

  if (deletedIds.length) {
    await broadcastLedger(c, ledger.id, newChangeId, serverNow);
  }

  return c.json({
    ledger_id: ledger.external_id,
    base_change_id: req.base_change_id || 0,
    new_change_id: newChangeId,
    server_timestamp: toPydanticUtcIso(serverNow) as string,
    deleted_tx_ids: deletedIds,
    failed,
  });
};

// POST /write/ledgers/:ledgerId/transactions/batch/delete - 批量删除交易
// ---------------------------------------------------------------------------

batchWriteRouter.post('/ledgers/:ledgerId/transactions/batch/delete', apiValidator('json', BatchTransactionDeleteSchema), batchDeleteHandler);

// POST /write/ledgers/:ledgerId/transactions/batch - 批量创建交易
// ---------------------------------------------------------------------------
batchWriteRouter.post('/ledgers/:ledgerId/transactions/batch', apiValidator('json', BatchTransactionCreateSchema), async (c) => {
  const req = c.req.valid('json');
  const ledgerExternalId = c.req.param('ledgerId') as string;
  if (!ledgerExternalId) return httpError(c, 400, 'ledger_id is required');
  return runBatchCreate(c, ledgerExternalId);
});

export default batchWriteRouter;
