/**
 * Backup & Data Management Routes
 * 
 * Implements data export/import and data cleanup endpoints
 */
import { serverLogger } from '../lib/logger';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { httpError, httpErrorPayload } from '../lib/http-error';
import { getRequestId } from '../lib/request-id';
import { deleteAttachmentObjects } from '../lib/attachment-r2';
import { buildTxUpsertPayload, TX_PROJECTION_COLS, type TxProjectionRow } from '../lib/tx-upsert-payload';
import {
  buildAccountUpsertPayload, buildBudgetUpsertPayload, buildCategoryUpsertPayload,
  buildExchangeRateUpsertPayload, buildTagUpsertPayload,
} from '../lib/entity-upsert-payload';

type Row = Record<string, unknown>;

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  R2?: R2Bucket;
};

type Variables = {
  userId: string;
};

const backupRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ===========================
// 辅助函数
// ===========================

function nowUtc(): string {
  return new Date().toISOString();
}

// ===========================
// 备份路由
// ===========================

/**
 * 为指定用户从投影重建 sync_changes（restore 后自动调用 / fix-data）
 * 这样 App 的 sync/pull 就能以新的 change_id 拉到恢复后的数据。
 *
 * payload 必须是协议形状（camelCase）：早期实现直接把 snake_case 投影行当 payload 写入，
 * 设备端读不到 type / happenedAt / categoryId，会把交易覆盖成默认值（#B5 事故同类；
 * pull 的自愈只认「缺 amount」，而投影行本身就有 amount 列，根本命中不了）。
 * 幂等：某实体的最新变更已是协议形状的 upsert 则跳过，fix-data 反复调用不会堆重复变更。
 * 返回各 entity_type 实际补写的变更数。
 */
export async function createSyncChangesForUser(db: D1Database, targetUserId: string): Promise<Record<string, number>> {
  const now = nowUtc();
  const insertedByType: Record<string, number> = {};

  // 软删账本（最新 ledger_snapshot 为 delete）里的交易/预算不下发，避免设备端复活已删账本的数据
  const deletedLedgers = new Set<string>();
  const ledgerRows = await db.prepare('SELECT id FROM ledgers WHERE user_id = ?').bind(targetUserId).all<{ id: string }>();
  for (const l of ledgerRows.results ?? []) {
    const tomb = await db.prepare(
      `SELECT action FROM sync_changes WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'delete'
       ORDER BY change_id DESC LIMIT 1`,
    ).bind(l.id).first<{ action: string }>();
    if (tomb?.action === 'delete') deletedLedgers.add(l.id);
  }

  // 各实体最新一条变更（按 user_id 归属）：已是协议形状的 upsert → 跳过
  const latest = await db.prepare(
    `SELECT sc.entity_type, sc.entity_sync_id, sc.ledger_id, sc.action, sc.payload_json
     FROM sync_changes sc
     JOIN (
       SELECT entity_type AS et, entity_sync_id AS esid, ledger_id AS lid, MAX(change_id) AS cid
       FROM sync_changes WHERE user_id = ? GROUP BY entity_type, entity_sync_id, ledger_id
     ) m ON m.et = sc.entity_type AND m.esid = sc.entity_sync_id AND m.lid IS sc.ledger_id AND m.cid = sc.change_id
     WHERE sc.user_id = ?`,
  ).bind(targetUserId, targetUserId).all<{ entity_type: string; entity_sync_id: string; ledger_id: string | null; action: string; payload_json: string }>();
  const alreadyDone = new Set<string>();
  for (const r of latest.results ?? []) {
    if (r.action === 'upsert' && String(r.payload_json ?? '').includes('"syncId"')) {
      alreadyDone.add(`${r.entity_type}|${r.ledger_id ?? ''}|${r.entity_sync_id}`);
    }
  }

  type Pending = { entityType: string; ledgerId: string | null; syncId: string; payload: string; table: string; scope: 'ledger' | 'user' };
  const pending: Pending[] = [];
  const add = (p: Pending) => {
    if (!alreadyDone.has(`${p.entityType}|${p.ledgerId ?? ''}|${p.syncId}`)) pending.push(p);
  };

  const txs = await db.prepare(`SELECT ledger_id, ${TX_PROJECTION_COLS} FROM read_tx_projection WHERE user_id = ?`)
    .bind(targetUserId).all<TxProjectionRow & { ledger_id: string }>();
  for (const t of txs.results ?? []) {
    if (deletedLedgers.has(t.ledger_id)) continue;
    add({ entityType: 'transaction', ledgerId: t.ledger_id, syncId: t.sync_id, payload: buildTxUpsertPayload(t), table: 'read_tx_projection', scope: 'ledger' });
  }
  const budgets = await db.prepare('SELECT ledger_id, sync_id, budget_type, category_sync_id, amount, period, start_day, enabled FROM read_budget_projection WHERE user_id = ?')
    .bind(targetUserId).all<Record<string, unknown> & { ledger_id: string; sync_id: string }>();
  for (const b of budgets.results ?? []) {
    if (deletedLedgers.has(b.ledger_id)) continue;
    add({ entityType: 'budget', ledgerId: b.ledger_id, syncId: b.sync_id, payload: JSON.stringify(buildBudgetUpsertPayload(b)), table: 'read_budget_projection', scope: 'ledger' });
  }
  const userScoped: Array<{ table: string; entityType: string; build: (r: Record<string, unknown>) => Row }> = [
    { table: 'user_category_projection', entityType: 'category', build: buildCategoryUpsertPayload },
    { table: 'user_tag_projection', entityType: 'tag', build: buildTagUpsertPayload },
    { table: 'user_account_projection', entityType: 'account', build: buildAccountUpsertPayload },
    { table: 'user_exchange_rate_projection', entityType: 'exchange_rate_override', build: (r) => buildExchangeRateUpsertPayload(r, now) },
  ];
  for (const { table, entityType, build } of userScoped) {
    const rows = await db.prepare(`SELECT * FROM "${table}" WHERE user_id = ? AND sync_id IS NOT NULL AND sync_id != ''`)
      .bind(targetUserId).all<Record<string, unknown> & { sync_id: string }>();
    for (const r of rows.results ?? []) {
      add({ entityType, ledgerId: null, syncId: r.sync_id, payload: JSON.stringify(build(r)), table, scope: 'user' });
    }
  }

  for (let i = 0; i < pending.length; i += 100) {
    const slice = pending.slice(i, i + 100);
    const inserted = await db.batch(slice.map(p => db.prepare(
      `INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, scope)
       VALUES (?, ?, ?, ?, 'upsert', ?, ?, ?)`,
    ).bind(targetUserId, p.ledgerId, p.entityType, p.syncId, p.payload, now, p.scope)));
    const updates: D1PreparedStatement[] = [];
    slice.forEach((p, idx) => {
      const changeId = Number(inserted[idx]?.meta?.last_row_id || 0);
      if (changeId <= 0) return;
      insertedByType[p.entityType] = (insertedByType[p.entityType] ?? 0) + 1;
      const where = p.ledgerId ? 'ledger_id = ? AND user_id = ? AND sync_id = ?' : 'user_id = ? AND sync_id = ?';
      const args = p.ledgerId ? [changeId, p.ledgerId, targetUserId, p.syncId] : [changeId, targetUserId, p.syncId];
      updates.push(db.prepare(`UPDATE "${p.table}" SET source_change_id = ? WHERE ${where}`).bind(...args));
    });
    if (updates.length) await db.batch(updates);
  }
  return insertedByType;
}

/**
 * GET /backup/export
 * 导出用户所有数据
 */
backupRouter.get('/export', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;

  try {
    const ledgers = await db
      .prepare('SELECT * FROM ledgers WHERE user_id = ?')
      .bind(userId)
      .all();

    const transactions = await db
      .prepare('SELECT * FROM read_tx_projection WHERE user_id = ?')
      .bind(userId)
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
      .prepare('SELECT * FROM read_budget_projection WHERE user_id = ?')
      .bind(userId)
      .all();

    const syncChanges = await db
      .prepare('SELECT * FROM sync_changes WHERE user_id = ? ORDER BY change_id ASC')
      .bind(userId)
      .all();

    return c.json({
      export_time: nowUtc(),
      user_id: userId,
      data: {
        ledgers: ledgers.results,
        transactions: transactions.results,
        accounts: accounts.results,
        categories: categories.results,
        tags: tags.results,
        budgets: budgets.results,
        sync_changes: syncChanges.results,
      },
    });
  } catch (error) {
    serverLogger.error('src.routers.admin', '[BACKUP] Export error:', error);
    return httpError(c, 500, 'Export failed');
  }
});

/**
 * DELETE /backup/clear-data
 * 清空用户所有数据（保留账户）
 */
backupRouter.delete('/clear-data', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const serverNow = nowUtc();

  try {
    serverLogger.info('src.routers.admin', '[BACKUP] Starting data clear for user:', userId);

    // 1. 先提取账户数据（保留）
    const accounts = await db
      .prepare('SELECT * FROM user_account_projection WHERE user_id = ?')
      .bind(userId)
      .all();

    serverLogger.info('src.routers.admin', '[BACKUP] Found', accounts.results.length, 'accounts to preserve');

    // 删账本会按外键级联删掉带 ledger_id 的 attachment_files 行，
    // 远端对象的 storage_path 必须在删账本之前取出，否则 R2 blob 会变成任何清理器都找不到的孤儿
    const attachmentFiles = await db
      .prepare('SELECT id, sha256, storage_path FROM attachment_files WHERE user_id = ?')
      .bind(userId)
      .all<{ id: string; sha256: string | null; storage_path: string | null }>();

    // 2. 删除所有账本（会通过外键级联删除大部分数据）
    const ledgers = await db
      .prepare('SELECT id FROM ledgers WHERE user_id = ?')
      .bind(userId)
      .all();

    serverLogger.info('src.routers.admin', '[BACKUP] Deleting', ledgers.results.length, 'ledgers');

    for (const ledger of ledgers.results) {
      await db
        .prepare('DELETE FROM ledgers WHERE id = ?')
        .bind(ledger.id)
        .run();
    }

    // 3. 清理 sync_changes（按 user_id 删除）
    const syncDeleteResult = await db
      .prepare('DELETE FROM sync_changes WHERE user_id = ?')
      .bind(userId)
      .run();

    serverLogger.info('src.routers.admin', '[BACKUP] Deleted sync_changes');

    // 4. 直接清理投影表（确保彻底删除）
    await db.prepare('DELETE FROM read_tx_projection WHERE user_id = ?').bind(userId).run();
    await db.prepare('DELETE FROM user_category_projection WHERE user_id = ?').bind(userId).run();
    await db.prepare('DELETE FROM user_tag_projection WHERE user_id = ?').bind(userId).run();
    await db.prepare('DELETE FROM read_budget_projection WHERE user_id = ?').bind(userId).run();

    // 5. 清理剩余附件行（账本级联后剩下的是无 ledger_id 的行，如分类图标），
    //    再 best-effort 删远端对象（与账本删除 write.ts 同款顺序）
    await db
      .prepare('DELETE FROM attachment_files WHERE user_id = ?')
      .bind(userId)
      .run();
    for (const att of attachmentFiles.results ?? []) {
      if (!att.storage_path) continue;
      try {
        await deleteAttachmentObjects(db, { R2: c.env.R2 }, att);
      } catch { /* best-effort */ }
    }

    serverLogger.info('src.routers.admin', '[BACKUP] Cleared projections and attachments');

    // user_account_projection 是 user-global 表，没有 ledger_id，也不会随账本
    // 删除级联。前面刻意没有删除它，所以此处无需“恢复”账户。

    serverLogger.info('src.routers.admin', '[BACKUP] Data clear completed, restored', accounts.results.length, 'accounts');

    return c.json({
      success: true,
      message: 'All data cleared except accounts',
      preserved_accounts: accounts.results.length,
      cleared_at: serverNow,
    });
  } catch (error) {
    serverLogger.error('src.routers.admin', '[BACKUP] Clear data error:', error);
    // fork 扩展端点：envelope + message 额外字段保留原始错误摘要
    return c.json({
      ...httpErrorPayload(500, 'Clear data failed', getRequestId(c)),
      message: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

/**
 * POST /backup/fix-data - 修复恢复数据：补充缺失的 sync_changes 记录
 */
backupRouter.post('/fix-data', async (c) => {
  const db = c.env.DB;
  const userId = c.get('userId');
  const fixes: Record<string, unknown> = {};

  // Repair is strictly tenant-scoped. This endpoint is available to ordinary
  // authenticated users, so every diagnostic and mutation must be constrained
  // to the caller's user_id.
  const typeCounts = await db.prepare(`SELECT entity_type, COUNT(*) as cnt FROM sync_changes WHERE user_id = ? GROUP BY entity_type`)
    .bind(userId).all<{ entity_type: string; cnt: number }>();
  fixes['sync_changes_by_type'] = Object.fromEntries((typeCounts.results || []).map(r => [r.entity_type, r.cnt]));

  // 诊断：投影表行数
  const projCounts: Record<string, number> = {};
  for (const t of ['read_budget_projection', 'user_account_projection', 'user_category_projection', 'user_tag_projection', 'user_exchange_rate_projection', 'read_tx_projection']) {
    try {
      const r = await db.prepare(`SELECT COUNT(*) as cnt FROM "${t}" WHERE user_id = ?`).bind(userId).first<{ cnt: number }>();
      projCounts[t] = r?.cnt ?? 0;
    } catch { projCounts[t] = -1; }
  }
  fixes['projection_counts'] = projCounts;

  // 1. 修复 sync_id 为空的投影记录
  const tables = ['user_account_projection', 'user_category_projection', 'user_tag_projection', 'user_exchange_rate_projection', 'read_tx_projection', 'read_budget_projection'];
  for (const tableName of tables) {
    try {
      const empty = await db.prepare(`SELECT rowid FROM "${tableName}" WHERE user_id = ? AND (sync_id IS NULL OR sync_id = '')`)
        .bind(userId).all<{ rowid: number }>();
      if (empty.results && empty.results.length > 0) {
        for (const row of empty.results) {
          const newSyncId = crypto.randomUUID();
          await db.prepare(`UPDATE "${tableName}" SET sync_id = ? WHERE rowid = ? AND user_id = ?`).bind(newSyncId, row.rowid, userId).run();
        }
        fixes[`${tableName}_sync_id`] = empty.results.length;
      }
    } catch {}
  }

  // 2. 补齐 sync_changes：复用 createSyncChangesForUser（协议形状 payload、幂等、保留删除墓碑）。
  //    旧实现在这里先 DELETE 该用户某 entity_type 的全部变更再按 snake_case 投影行重建：
  //    删除墓碑一并丢失（其它设备永远收不到删除标记，旧设备会把已删实体推回来），且设备端
  //    读不到 type/happenedAt 会把交易覆盖成默认值（#B5 事故同类）。
  try {
    const inserted = await createSyncChangesForUser(db, userId);
    for (const [entityType, cnt] of Object.entries(inserted)) {
      fixes[`sync_changes_${entityType}`] = cnt;
    }
  } catch (err) {
    serverLogger.error('src.routers.admin', '[FixData] createSyncChangesForUser failed:', (err as Error).message);
  }

  return c.json({ fixes, message: 'Fixed sync_id and created missing sync_changes records' });
});

export default backupRouter;