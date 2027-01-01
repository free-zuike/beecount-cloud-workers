/**
 * 数据清理服务 - 清理器
 *
 * 与原版 BeeCount-Cloud Python 的 src/services/data_cleanup/cleaner.py 对齐。
 * 逐条清理孤立数据，避免长事务持锁。
 */

import type { CleanupRecord, CleanupResult } from './types';
import { deleteAttachmentObjects } from '../../lib/attachment-r2';
import { buildTxUpsertPayload, TX_PROJECTION_COLS, type TxProjectionRow } from '../../lib/tx-upsert-payload';
import { deleteOrphanCategory } from '../category-orphans';

/**
 * 清理孤立数据记录。按 type 分发清理操作，与原版 _dispatch 对齐。
 * [r2] 可选：附件/文件类孤儿清理时删除 R2 物理对象（对齐原版 file_ops）。
 * [actorUserId] 管理员身份，写入分类清理的 sync_changes.updated_by_user_id。
 */
export async function clean(
  db: D1Database,
  records: CleanupRecord[],
  r2?: R2Bucket,
  actorUserId?: string
): Promise<CleanupResult> {
  let successCount = 0;
  const failures: Array<{ record_key: string; error: string }> = [];

  for (const record of records) {
    const recordKey = record.sync_id || record.row_id || record.file_path || 'unknown';
    try {
      const extra = record.extra || {};

      switch (record.type) {
        case 'tx_missing_category':
          // A1: 清空交易的分类引用（保留交易本体）
          await clearTxField(db, record, 'category_sync_id', 'category_name');
          break;
        case 'tx_missing_account':
          // A2: 清空交易的账户引用
          await clearTxField(db, record, 'account_sync_id', 'account_name');
          break;
        case 'tx_missing_from_account':
          // A3a: 清空转账转出账户引用
          await clearTxField(db, record, 'from_account_sync_id', 'from_account_name');
          break;
        case 'tx_missing_to_account':
          // A3b: 清空转账转入账户引用
          await clearTxField(db, record, 'to_account_sync_id', 'to_account_name');
          break;
        case 'budget_missing_category':
          // A4: 清空预算的分类引用（保留预算本体）
          await clearBudgetCategory(db, record);
          break;
        case 'category_missing_parent': {
          // A4b: 删除确认可清理的孤儿子分类（带扫描版本复核 + user-scope delete 事件）
          const sourceChangeId = Number(extra.source_change_id);
          if (!record.user_id || !record.sync_id || !Number.isInteger(sourceChangeId)) {
            throw new Error('分类清理缺少扫描版本，请重新扫描');
          }
          const outcome = await deleteOrphanCategory(db, {
            userId: record.user_id,
            syncId: record.sync_id,
            sourceChangeId,
            actorUserId: actorUserId ?? null,
          });
          if (outcome === 'stale') {
            throw new Error('分类已变化、父分类删除未确认或仍有引用，请重新扫描');
          }
          break;
        }
        case 'sync_change_missing_entity': {
          // A5/C1: 删除孤立 sync_change
          if (record.row_id) {
            await db.prepare('DELETE FROM sync_changes WHERE change_id = ?').bind(Number(record.row_id)).run();
          } else {
            throw new Error('sync_change record 缺 row_id');
          }
          break;
        }
        case 'attachment_no_ref':
          // B1: 删 AttachmentFile 行 + R2 物理对象（best-effort）。对齐原版
          // _delete_attachment_with_file：DB 行删除是事实，R2 unlink 失败不阻塞。
          await deleteAttachmentWithFile(db, record, r2);
          break;
        case 'attachment_dup_ref':
          // B5: 同内容重复引用——把引用迁移到保留行（写 sync_changes 让设备收敛）
          // 后删除次行 + R2 对象。
          await consolidateDupRef(db, record, r2);
          break;
        case 'attachment_file_missing':
          // B2: R2 对象已丢，只删 DB 行
          await deleteAttachmentRowOnly(db, record);
          break;
        case 'disk_file_no_row':
          // B3: DB 没记录，只删 R2 对象
          await deleteR2FileOnly(db, r2, record);
          break;
        case 'tx_ref_broken_attachment':
          // B4: 从 read_tx_projection.attachments_json 剥离失效附件
          await stripBrokenAttachments(db, record);
          break;
        default:
          throw new Error(`Unsupported cleanup type: ${record.type}`);
      }
      successCount++;
    } catch (err) {
      failures.push({
        record_key: recordKey,
        error: (err as Error).message,
      });
    }
  }

  return { success_count: successCount, failures };
}

/** 从 record.extra 解析 (ledger_id, sync_id)，缺则抛错（对齐原版 _ledger_sync_from_record） */
function ledgerSyncFromRecord(record: CleanupRecord): { ledgerId: string; syncId: string } {
  const extra = record.extra || {};
  const ledgerId = String(extra.ledger_id || '');
  const syncId = record.sync_id || String(extra.sync_id || '');
  if (!ledgerId || !syncId) {
    throw new Error(`record ${record.sync_id || record.row_id || 'unknown'} 缺 ledger_id/sync_id`);
  }
  return { ledgerId, syncId };
}

/** A1/A2/A3: 把 ReadTxProjection 的 *_sync_id 和 *_name 字段置 NULL，保留交易本体 */
async function clearTxField(
  db: D1Database,
  record: CleanupRecord,
  syncIdCol: string,
  nameCol: string,
): Promise<void> {
  const { ledgerId, syncId } = ledgerSyncFromRecord(record);
  await db.prepare(
    `UPDATE read_tx_projection SET ${syncIdCol} = NULL, ${nameCol} = NULL WHERE ledger_id = ? AND sync_id = ?`
  ).bind(ledgerId, syncId).run();
}

/** A4: ReadBudgetProjection.category_sync_id 置 NULL */
async function clearBudgetCategory(db: D1Database, record: CleanupRecord): Promise<void> {
  const { ledgerId, syncId } = ledgerSyncFromRecord(record);
  await db.prepare(
    `UPDATE read_budget_projection SET category_sync_id = NULL WHERE ledger_id = ? AND sync_id = ?`
  ).bind(ledgerId, syncId).run();
}

/** B1: 删 AttachmentFile 行（同事务）+ 物理对象（best-effort），对齐原版 _delete_attachment_with_file */
async function deleteAttachmentWithFile(
  db: D1Database,
  record: CleanupRecord,
  r2?: R2Bucket,
): Promise<void> {
  if (!record.row_id) throw new Error('attachment record 缺 row_id');
  const att = await db.prepare(
    'SELECT sha256, storage_path FROM attachment_files WHERE id = ?'
  ).bind(record.row_id).first<{ sha256: string | null; storage_path: string }>();
  await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(record.row_id).run();
  if (att?.storage_path) {
    try {
      // 统一删除入口：storage-adapter 内部加 beecount/ 前缀并覆盖 R2 + 所有远端，
      // 与 write.ts / sync.ts 的 GC 一致（直接 r2.delete(storage_path) 会因前缀
      // 不匹配而漏删实际对象，产生「R2 有对象无行」残留）。
      await deleteAttachmentObjects(db, { R2: r2 }, { id: record.row_id, ...att });
    } catch {
      // R2 unlink 失败不阻塞（对齐原版 warn 不抛）
    }
  }
}

/** B5: 同 sha 多行被引用——把引用次行的交易迁移到保留行，写 sync_changes 让
 * 设备端收敛（payload 必须含完整交易字段：设备端是覆盖式应用，只写 attachments
 * 会把 amount/happenedAt 等清成默认值——见 #B5 补偿事故），再删次行 + R2 对象
 * （内容同 sha，由保留行对象承载，无数据丢失）。 */
async function consolidateDupRef(
  db: D1Database,
  record: CleanupRecord,
  r2?: R2Bucket,
): Promise<void> {
  const dupId = record.row_id;
  if (!dupId) throw new Error('attachment_dup_ref record 缺 row_id');
  const extra = record.extra || {};
  const ledgerId = String(extra.ledger_id || '');
  const keepId = String(extra.keep_id || '');
  if (!ledgerId || !keepId) throw new Error('attachment_dup_ref record 缺 ledger_id/keep_id');

  const txs = await db.prepare(
    `SELECT ${TX_PROJECTION_COLS}
     FROM read_tx_projection
     WHERE ledger_id = ? AND (INSTR(attachments_json, ?) > 0 OR INSTR(attachments_json, ?) > 0)`
  ).bind(ledgerId, `"cloudFileId":"${dupId}"`, `"cloudFileId": "${dupId}"`)
    .all<TxProjectionRow>();

  for (const tx of txs.results) {
    let atts: unknown;
    try { atts = JSON.parse(tx.attachments_json); } catch { continue; }
    if (!Array.isArray(atts)) continue;
    let changed = false;
    for (const a of atts) {
      if (a && typeof a === 'object' && (a as Record<string, unknown>).cloudFileId === dupId) {
        (a as Record<string, unknown>).cloudFileId = keepId;
        changed = true;
      }
    }
    if (!changed) continue;

    const newJson = JSON.stringify(atts);
    // 完整 payload（与 write 路由交易 upsert 结构一致），设备端覆盖式应用不会丢字段。
    // 注意：先把迁移后的 attachments_json 写回行，共享构造函数基于行字段生成 payload，
    // 否则 payload 里仍是已删除次行的 cloudFileId（断链）。
    tx.attachments_json = newJson;
    const payload = buildTxUpsertPayload(tx);
    const now = new Date().toISOString();
    await db.batch([
      db.prepare(
        'UPDATE read_tx_projection SET attachments_json = ? WHERE ledger_id = ? AND sync_id = ?'
      ).bind(newJson, ledgerId, tx.sync_id),
      db.prepare(
        `INSERT INTO sync_changes
         (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_device_id, updated_by_user_id, scope)
         VALUES (?, ?, 'transaction', ?, 'upsert', ?, ?, NULL, ?, 'ledger')`
      ).bind(tx.user_id, ledgerId, tx.sync_id, payload, now, tx.user_id),
    ]);
  }

  const att = await db.prepare(
    'SELECT sha256, storage_path FROM attachment_files WHERE id = ?'
  ).bind(dupId).first<{ sha256: string | null; storage_path: string }>();
  await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(dupId).run();
  if (att?.storage_path) {
    try {
      await deleteAttachmentObjects(db, { R2: r2 }, { id: dupId, ...att });
    } catch {
      // 对象删除失败不阻塞（内容同 sha，保留行对象仍在）
    }
  }
}

/** B2: R2 对象已丢，只删 DB 行 */
async function deleteAttachmentRowOnly(db: D1Database, record: CleanupRecord): Promise<void> {
  if (!record.row_id) throw new Error('attachment record 缺 row_id');
  await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(record.row_id).run();
}

/** B3: DB 没记录，只删 R2 对象 */
async function deleteR2FileOnly(
  db: D1Database,
  r2: R2Bucket | undefined,
  record: CleanupRecord,
): Promise<void> {
  if (!r2) throw new Error('R2 not configured for disk_file_no_row cleanup');
  if (!record.file_path) throw new Error('disk file record 缺 file_path');
  try {
    await r2.delete(record.file_path);
  } catch {
    // R2 删除失败不阻断当前 record（对齐原版 file_ops best-effort）
  }
}

/** B4: 从 ReadTxProjection.attachments_json 移除指向不存在 fileId 的项，保留 tx 本体 */
async function stripBrokenAttachments(db: D1Database, record: CleanupRecord): Promise<void> {
  const { ledgerId, syncId } = ledgerSyncFromRecord(record);
  const broken = (record.extra || {}).broken_file_ids;
  const brokenSet = Array.isArray(broken) ? new Set<string>(broken as string[]) : new Set<string>();
  if (brokenSet.size === 0) return;

  const row = await db.prepare(
    `SELECT attachments_json FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?`
  ).bind(ledgerId, syncId).first<{ attachments_json: string | null }>();
  if (!row || !row.attachments_json) return;

  let atts: unknown;
  try {
    atts = JSON.parse(row.attachments_json);
  } catch {
    return;
  }
  if (!Array.isArray(atts)) return;

  const kept = atts.filter(
    (a) => !(a && typeof a === 'object' && (a as Record<string, unknown>).cloudFileId
      && brokenSet.has(String((a as Record<string, unknown>).cloudFileId)))
  );
  if (kept.length === atts.length) return; // 没有可移除项

  await db.prepare(
    `UPDATE read_tx_projection SET attachments_json = ? WHERE ledger_id = ? AND sync_id = ?`
  ).bind(JSON.stringify(kept), ledgerId, syncId).run();
}