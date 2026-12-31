/**
 * 投影应用：user-global（category/account/tag/rate）与 ledger-scoped（transaction 等）变更落投影。
 * 写入统一收集到 PushApplyContext.batchCollector，由 push 流程按批执行。
 */
import { deleteFromStorage } from '../../lib/storage-adapter';
import { isAttachmentStillReferenced } from '../../lib/attachment-reference';
import { normalizeTransactionAccounts, type TxAccountColumns } from '../../lib/transaction-normalization';
import { serverLogger } from '../../lib/logger';
import { nullOr, asStr, safeJsonStringify, resolveTagsCsv, convertBooleans, nowUtc } from './shared';
import { parseUtcMs, toStorageUtcIso } from '../../lib/datetime';
import { attachmentLocalNames } from './winner';
import type { PushApplyContext } from './preload';
import {
  CategoryIntegrityError,
  categoryRowFromMerged,
  loadCategoryState,
  mergeCategoryWithExisting,
  validateCategoryUpsertPayload,
} from './category-integrity';

/** 旧版 Flutter App 附件文件名 `sha_<sha256>.<ext>` → sha256（兼容 jpg/png 等后缀）。 */
function attachmentShaFromFileName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^sha_([0-9a-f]{64})(?:\.[A-Za-z0-9]+)?$/i.exec(raw.trim());
  return m ? m[1].toLowerCase() : null;
}

/** 投影批量写入（ctx.batchCollector flush）之后再执行 GC，避免同批其它交易/新投影未被看到。 */
async function runAfterFlush(ctx: PushApplyContext | undefined, fn: () => Promise<void>): Promise<void> {
  if (ctx) {
    ctx.afterFlush.push(fn);
    return;
  }
  await fn();
}

export async function applyUserChangeToProjection(
  db: D1Database,
  userId: string,
  change: {
    change_id: number;
    entity_type: string;
    entity_sync_id: string;
    action: string;
    payload: Record<string, unknown>;
  },
  r2?: R2Bucket,
  ctx?: PushApplyContext,
): Promise<void> {
  const { entity_type, entity_sync_id, action, payload } = change;
  const userGlobalMap = ctx?.userGlobal.get(entity_type);
  const categoryDict = ctx?.categories;
  const pushWrites = async (stmts: any[]) => {
    if (stmts.length === 0) return;
    if (ctx) ctx.batchCollector.push(...stmts);
    else await db.batch(stmts);
  };

  if (action === 'delete') {
    if (entity_type === 'category') {
      // 对齐上游 collect_category_icon_fileids：自身 + parent_name 指向本分类的子分类图标
      const ownRow = categoryDict
        ? (categoryDict.get(entity_sync_id) ?? null)
        : await db.prepare(
            'SELECT name, icon_cloud_file_id FROM user_category_projection WHERE sync_id = ? AND user_id = ?'
          ).bind(entity_sync_id, userId).first<{ name: string | null; icon_cloud_file_id: string | null }>();
      const fileIds = new Set<string>();
      const selfIcon = (ownRow as { icon_cloud_file_id?: string | null } | null)?.icon_cloud_file_id;
      if (typeof selfIcon === 'string' && selfIcon.trim()) fileIds.add(selfIcon.trim());
      const ownName = (ownRow as { name?: string | null } | null)?.name;
      if (typeof ownName === 'string' && ownName) {
        const childIcons = await db.prepare(
          'SELECT icon_cloud_file_id FROM user_category_projection WHERE user_id = ? AND parent_name = ? AND sync_id != ?',
        ).bind(userId, ownName, entity_sync_id).all<{ icon_cloud_file_id: string | null }>();
        for (const c of childIcons.results) {
          if (typeof c.icon_cloud_file_id === 'string' && c.icon_cloud_file_id.trim()) {
            fileIds.add(c.icon_cloud_file_id.trim());
          }
        }
      }
      categoryDict?.delete(entity_sync_id);

      // 删投影 + 紧凑化历史（同事务原子）
      await pushWrites([
        db.prepare('DELETE FROM user_category_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);

      // gc 孤立图标（best-effort，投影删除 flush 后才能检查引用）
      await runAfterFlush(ctx, async () => {
        for (const fileId of fileIds) {
          try {
            const stillUsed = await db.prepare(
              'SELECT COUNT(*) as cnt FROM user_category_projection WHERE icon_cloud_file_id = ? AND user_id = ?'
            ).bind(fileId, userId).first<{ cnt: number }>();
            if (stillUsed && stillUsed.cnt > 0) continue;
            const txRef = await db.prepare(
              `SELECT COUNT(*) as cnt FROM read_tx_projection
               WHERE user_id = ? AND (INSTR(attachments_json, ?) > 0 OR INSTR(attachments_json, ?) > 0
                 OR INSTR(pending_attachment_gc_json, ?) > 0)`,
            ).bind(userId, `"cloudFileId":"${fileId}"`, `"cloudFileId": "${fileId}"`, `"${fileId}":`)
              .first<{ cnt: number }>();
            if (txRef && txRef.cnt > 0) continue;
            const iconRow = await db.prepare(
              "SELECT storage_path FROM attachment_files WHERE id = ? AND attachment_kind = 'category_icon'"
            ).bind(fileId).first<{ storage_path: string }>();
            if (iconRow?.storage_path) {
              await deleteFromStorage(db, { R2: r2 }, iconRow.storage_path.replace(/^beecount\//, ''));
            }
            await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
          } catch { /* best-effort */ }
        }
      });
    } else if (entity_type === 'account') {
      await pushWrites([
        db.prepare('DELETE FROM user_account_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);
    } else if (entity_type === 'tag') {
      // 对齐上游 projection.delete_tag：detach 该用户所有账本交易里的 tag 引用
      const prevTag = await db.prepare(
        'SELECT name FROM user_tag_projection WHERE user_id = ? AND sync_id = ?',
      ).bind(userId, entity_sync_id).first<{ name: string | null }>();
      const oldName = typeof prevTag?.name === 'string' ? prevTag.name : null;
      const txRows = await db.prepare(
        'SELECT ledger_id, sync_id, tags_csv, tag_sync_ids_json FROM read_tx_projection WHERE user_id = ?',
      ).bind(userId).all<{ ledger_id: string; sync_id: string; tags_csv: string | null; tag_sync_ids_json: string | null }>();
      const detachStmts: any[] = [];
      for (const row of txRows.results) {
        if (row.tag_sync_ids_json) {
          let ids: unknown;
          try { ids = JSON.parse(row.tag_sync_ids_json); } catch { continue; }
          if (!Array.isArray(ids) || !ids.includes(entity_sync_id)) continue;
          const remaining = ids.filter((item) => item !== entity_sync_id);
          const newIdsJson = remaining.length > 0 ? safeJsonStringify(remaining) : null;
          let newTags = row.tags_csv;
          if (oldName && row.tags_csv) {
            const names = row.tags_csv.split(',').map((v) => v.trim());
            const kept = names.filter((name) => name && name !== oldName);
            newTags = kept.length > 0 ? kept.join(',') : null;
          }
          detachStmts.push(
            db.prepare('UPDATE read_tx_projection SET tags_csv = ?, tag_sync_ids_json = ? WHERE ledger_id = ? AND sync_id = ?')
              .bind(newTags, newIdsJson, row.ledger_id, row.sync_id),
          );
          ctx?.existingTx.get(row.ledger_id)?.set(row.sync_id, {
            ...(ctx.existingTx.get(row.ledger_id)?.get(row.sync_id) ?? {}),
            tags_csv: newTags,
            tag_sync_ids_json: newIdsJson,
            sync_id: row.sync_id,
          });
        } else if (oldName && row.tags_csv && row.tags_csv.includes(oldName)) {
          const names = row.tags_csv.split(',').map((v) => v.trim());
          const kept = names.filter((name) => name && name !== oldName);
          const newTags = kept.length > 0 ? kept.join(',') : null;
          if (newTags === (row.tags_csv || null)) continue;
          detachStmts.push(
            db.prepare('UPDATE read_tx_projection SET tags_csv = ? WHERE ledger_id = ? AND sync_id = ?')
              .bind(newTags, row.ledger_id, row.sync_id),
          );
          ctx?.existingTx.get(row.ledger_id)?.set(row.sync_id, {
            ...(ctx.existingTx.get(row.ledger_id)?.get(row.sync_id) ?? {}),
            tags_csv: newTags,
            sync_id: row.sync_id,
          });
        }
      }
      await pushWrites([
        ...detachStmts,
        db.prepare('DELETE FROM user_tag_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);
    } else if (entity_type === 'exchange_rate_override') {
      await pushWrites([
        db.prepare('DELETE FROM user_exchange_rate_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);
    }
    return;
  }

  if (entity_type === 'category') {
    const state = categoryDict ?? await loadCategoryState(db, userId);
    const rawPayload: Record<string, unknown> = {
      ...(payload && typeof payload === 'object' ? payload : {}),
    };
    // 兼容历史 snake_case 同步字段（APP 主流使用 camelCase）；仅做别名映射，不改变值。
    const aliasPairs: Array<[string, string]> = [
      ['parent_sync_id', 'parentSyncId'],
      ['parent_name', 'parentName'],
      ['icon_type', 'iconType'],
      ['custom_icon_path', 'customIconPath'],
      ['icon_cloud_file_id', 'iconCloudFileId'],
      ['icon_cloud_sha256', 'iconCloudSha256'],
      ['sort_order', 'sortOrder'],
    ];
    for (const [snake, camel] of aliasPairs) {
      if (!(camel in rawPayload) && snake in rawPayload && rawPayload[snake] !== undefined) {
        rawPayload[camel] = rawPayload[snake];
      }
    }
    if (!('syncId' in rawPayload)) rawPayload.syncId = entity_sync_id;

    const existingRow = (state.get(entity_sync_id) ?? null) as Record<string, any> | null;
    const mergedForValidation = mergeCategoryWithExisting(
      rawPayload, existingRow as any, state, entity_sync_id,
    );
    let validatedCategory: Record<string, unknown>;
    try {
      validatedCategory = validateCategoryUpsertPayload(
        state, userId, entity_sync_id, mergedForValidation,
      );
    } catch (err) {
      if (err instanceof CategoryIntegrityError) {
        serverLogger.warn(
          'src.routes.sync.apply',
          `sync.apply.skip_invalid_category user=${userId} sync_id=${entity_sync_id} reason=${err.reason} change_id=${change.change_id ?? 'null'}`,
        );
        return;
      }
      throw err;
    }

    // 规范化投影行（Material 模式缺省 icon 补齐、name/kind/parent 归一化）
    const mergedRow = categoryRowFromMerged(validatedCategory, entity_sync_id, userId);
    const newName = mergedRow.name;
    const newKind = mergedRow.kind;
    const oldName = (existingRow?.name ?? null) as string | null;
    const oldKind = (existingRow?.kind ?? null) as string | null;

    // Rename cascade + 投影 upsert 同事务原子写入
    const stmts: any[] = [];
    if (newName && oldName && oldName !== newName) {
      stmts.push(
        db.prepare('UPDATE read_tx_projection SET category_name = ?, category_kind = ? WHERE user_id = ? AND category_sync_id = ?')
          .bind(newName, newKind, userId, entity_sync_id),
      );
      // 对齐原版 rename_cascade_category：改名时子分类跟新父名/父ID；
      // 旧客户端遗留的 parent_sync_id=NULL + parent_name=旧名的孤儿子分类也回捞挂靠
      stmts.push(
        db.prepare(
          `UPDATE user_category_projection
           SET parent_name = ?, parent_sync_id = ?
           WHERE user_id = ? AND sync_id != ?
             AND (parent_sync_id = ? OR (parent_sync_id IS NULL AND parent_name = ? AND kind = ?))`
        ).bind(
          newName, entity_sync_id, userId, entity_sync_id,
          entity_sync_id, oldName, oldKind,
        ),
      );
      // 批内可见性：rename 级联同步到内存字典里的子分类
      for (const row of state.values()) {
        if (row.sync_id === entity_sync_id) continue;
        if (row.parent_sync_id === entity_sync_id
          || ((row.parent_sync_id === null || row.parent_sync_id === undefined)
            && row.parent_name === oldName && (row.kind ?? null) === oldKind)) {
          row.parent_name = newName;
          row.parent_sync_id = entity_sync_id;
        }
      }
    }

    state.set(entity_sync_id, {
      ...mergedRow,
      user_id: userId,
      source_change_id: change.change_id ?? 0,
    });

    if (existingRow) {
      stmts.push(
        db.prepare(
          `UPDATE user_category_projection SET
           name = ?, kind = ?, level = ?, sort_order = ?,
           icon = ?, icon_type = ?, custom_icon_path = ?,
           icon_cloud_file_id = ?, icon_cloud_sha256 = ?,
           parent_name = ?, parent_sync_id = ?, source_change_id = ?
           WHERE sync_id = ? AND user_id = ?`
        ).bind(
          mergedRow.name, mergedRow.kind, mergedRow.level, mergedRow.sort_order,
          mergedRow.icon, mergedRow.icon_type, mergedRow.custom_icon_path,
          mergedRow.icon_cloud_file_id, mergedRow.icon_cloud_sha256,
          mergedRow.parent_name, mergedRow.parent_sync_id, change.change_id ?? 0,
          entity_sync_id, userId,
        ),
      );
    } else {
      stmts.push(
        db.prepare(
          `INSERT OR REPLACE INTO user_category_projection
           (sync_id, user_id, name, kind, level, sort_order,
            icon, icon_type, custom_icon_path, icon_cloud_file_id, icon_cloud_sha256,
            parent_name, parent_sync_id, source_change_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          entity_sync_id, userId, mergedRow.name, mergedRow.kind,
          mergedRow.level, mergedRow.sort_order, mergedRow.icon, mergedRow.icon_type,
          mergedRow.custom_icon_path, mergedRow.icon_cloud_file_id, mergedRow.icon_cloud_sha256,
          mergedRow.parent_name, mergedRow.parent_sync_id, change.change_id ?? 0,
        ),
      );
    }

    await pushWrites(stmts);
  } else if (entity_type === 'account') {
    const isNonNull = (v: unknown): boolean => v !== null && v !== undefined;
    const pyStr = (v: unknown): string | null => {
      if (v === null || v === undefined) return null;
      const text = String(v).trim();
      return text ? text : null;
    };
    const asNum = (v: unknown, def = 0): number => {
      if (typeof v === 'number') return Number.isFinite(v) ? v : def;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : def;
      }
      return def;
    };
    const optNum = (v: unknown): number | null => {
      if (!isNonNull(v)) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'number') return Number.isFinite(v) ? v : null;
      const n = Number(String(v).trim());
      return Number.isFinite(n) ? n : null;
    };
    const optInt = (v: unknown): number | null => {
      if (!isNonNull(v)) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
      const text = String(v).trim();
      return /^[+-]?\d+$/.test(text) ? Number(text) : null;
    };
    const asBoolLike = (v: unknown, def: boolean): boolean => {
      if (v === null || v === undefined) return def;
      if (typeof v === 'boolean') return v;
      if (typeof v === 'number') return v !== 0;
      if (typeof v === 'string') return new Set(['true', '1', 'yes', 'y', 't']).has(v.trim().toLowerCase());
      return def;
    };
    const pickPayload = (...keys: string[]): { found: boolean; value: unknown } => {
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(payload, key) && isNonNull((payload as any)[key])) {
          return { found: true, value: (payload as any)[key] };
        }
      }
      return { found: false, value: undefined };
    };
    const normalizeRule = (raw: unknown): string | null =>
      raw === 'next_cycle' || raw === 'current_cycle' ? raw : null;

    // 合并 rename 检查和现有行查询为一次 SELECT（有预载时直接取）
    const existingRow = (userGlobalMap
      ? (userGlobalMap.get(entity_sync_id) ?? null)
      : await db.prepare(
          'SELECT name, account_type, currency, initial_balance, note, credit_limit, billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four, hidden, exclude_from_total FROM user_account_projection WHERE sync_id = ? AND user_id = ?'
        ).bind(entity_sync_id, userId).first<{
      name: string | null; account_type: string | null; currency: string | null;
      initial_balance: number | null; note: string | null; credit_limit: number | null;
      billing_day: number | null; payment_due_day: number | null; billing_day_rule: string | null;
      bank_name: string | null; card_last_four: string | null; hidden: number | null; exclude_from_total: number | null;
    }>()) as {
      name: string | null; account_type: string | null; currency: string | null;
      initial_balance: number | null; note: string | null; credit_limit: number | null;
      billing_day: number | null; payment_due_day: number | null; billing_day_rule: string | null;
      bank_name: string | null; card_last_four: string | null; hidden: number | null; exclude_from_total: number | null;
    } | null;

    // 对齐 _merge_from_spec：非 None payload 覆盖旧值；upsert 时再按列类型强转。
    const namePick = pickPayload('name');
    const typePick = pickPayload('type', 'accountType', 'account_type');
    const currencyPick = pickPayload('currency');
    const initPick = pickPayload('initialBalance', 'initial_balance');
    const notePick = pickPayload('note');
    const creditPick = pickPayload('creditLimit', 'credit_limit');
    const billingPick = pickPayload('billingDay', 'billing_day');
    const duePick = pickPayload('paymentDueDay', 'payment_due_day');
    const rulePick = pickPayload('billingDayRule', 'billing_day_rule');
    const bankPick = pickPayload('bankName', 'bank_name');
    const lastFourPick = pickPayload('cardLastFour', 'card_last_four');
    const hiddenPick = pickPayload('hidden');
    const excludePick = pickPayload('excludeFromTotal', 'exclude_from_total');

    const merged = {
      name: pyStr(namePick.found ? namePick.value : existingRow?.name),
      account_type: pyStr(typePick.found ? typePick.value : existingRow?.account_type),
      currency: pyStr(currencyPick.found ? currencyPick.value : existingRow?.currency),
      initial_balance: asNum(initPick.found ? initPick.value : existingRow?.initial_balance, 0),
      note: pyStr(notePick.found ? notePick.value : existingRow?.note),
      credit_limit: optNum(creditPick.found ? creditPick.value : existingRow?.credit_limit),
      billing_day: optInt(billingPick.found ? billingPick.value : existingRow?.billing_day),
      payment_due_day: optInt(duePick.found ? duePick.value : existingRow?.payment_due_day),
      billing_day_rule: normalizeRule(rulePick.found ? rulePick.value : existingRow?.billing_day_rule),
      bank_name: pyStr(bankPick.found ? bankPick.value : existingRow?.bank_name),
      card_last_four: pyStr(lastFourPick.found ? lastFourPick.value : existingRow?.card_last_four),
      hidden: asBoolLike(hiddenPick.found ? hiddenPick.value : existingRow?.hidden, false) ? 1 : 0,
      exclude_from_total: asBoolLike(excludePick.found ? excludePick.value : existingRow?.exclude_from_total, false) ? 1 : 0,
    };

    const stmts2: any[] = [];
    const payloadNewName = pyStr(payload.name);
    const oldName = pyStr(existingRow?.name);
    if (payloadNewName && oldName && oldName !== payloadNewName) {
      stmts2.push(
        db.prepare('UPDATE read_tx_projection SET account_name = ? WHERE user_id = ? AND account_sync_id = ?')
          .bind(payloadNewName, userId, entity_sync_id),
        db.prepare('UPDATE read_tx_projection SET from_account_name = ? WHERE user_id = ? AND from_account_sync_id = ?')
          .bind(payloadNewName, userId, entity_sync_id),
        db.prepare('UPDATE read_tx_projection SET to_account_name = ? WHERE user_id = ? AND to_account_sync_id = ?')
          .bind(payloadNewName, userId, entity_sync_id),
      );
    }

    if (ctx) {
      if (ctx.accountNames && payloadNewName && oldName && oldName !== payloadNewName) {
        ctx.accountNames.set(oldName, (ctx.accountNames.get(oldName) ?? []).filter((id) => id !== entity_sync_id));
        const newList = ctx.accountNames.get(payloadNewName) ?? [];
        if (!newList.includes(entity_sync_id)) newList.push(entity_sync_id);
        ctx.accountNames.set(payloadNewName, newList);
      }
      userGlobalMap?.set(entity_sync_id, {
        ...(existingRow ?? {}),
        sync_id: entity_sync_id,
        user_id: userId,
        ...merged,
        source_change_id: change.change_id ?? 0,
      });
    }

    if (existingRow) {
      stmts2.push(
        db.prepare(
          `UPDATE user_account_projection SET
           name = ?, account_type = ?, currency = ?, initial_balance = ?,
           note = ?, credit_limit = ?, billing_day = ?, payment_due_day = ?,
           billing_day_rule = ?, bank_name = ?, card_last_four = ?, hidden = ?, exclude_from_total = ?,
           source_change_id = ?
           WHERE sync_id = ? AND user_id = ?`,
        ).bind(
          merged.name, merged.account_type, merged.currency, merged.initial_balance,
          merged.note, merged.credit_limit, merged.billing_day, merged.payment_due_day,
          merged.billing_day_rule, merged.bank_name, merged.card_last_four, merged.hidden, merged.exclude_from_total,
          change.change_id ?? 0, entity_sync_id, userId,
        ),
      );
    } else {
      stmts2.push(
        db.prepare(
          `INSERT INTO user_account_projection
           (sync_id, user_id, name, account_type, currency, initial_balance,
            note, credit_limit, billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four, hidden, exclude_from_total, source_change_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          entity_sync_id, userId, merged.name, merged.account_type,
          merged.currency, merged.initial_balance, merged.note,
          merged.credit_limit, merged.billing_day,
          merged.payment_due_day, merged.billing_day_rule, merged.bank_name,
          merged.card_last_four, merged.hidden, merged.exclude_from_total, change.change_id ?? 0,
        ),
      );
    }

    await pushWrites(stmts2);
  } else if (entity_type === 'tag') {
    const pyStr = (v: unknown): string | null => {
      if (v === null || v === undefined) return null;
      const text = String(v).trim();
      return text ? text : null;
    };
    const existingRow = (userGlobalMap
      ? (userGlobalMap.get(entity_sync_id) ?? null)
      : await db.prepare(
          'SELECT name, color FROM user_tag_projection WHERE sync_id = ? AND user_id = ?'
        ).bind(entity_sync_id, userId).first<{ name: string | null; color: string | null }>()) as { name: string | null; color: string | null } | null;

    const oldName = pyStr(existingRow?.name);
    const payloadNewName = Object.prototype.hasOwnProperty.call(payload, 'name')
      && payload.name !== null && payload.name !== undefined ? pyStr(payload.name) : null;
    // Rename cascade：标签改名时更新 read_tx_projection 的 tags_csv
    if (payloadNewName && oldName && oldName !== payloadNewName) {
      const likePattern = `%"${entity_sync_id}"%`;
      const likeName = `%${oldName}%`;
      const txRows = await db.prepare(
        `SELECT ledger_id, sync_id, tags_csv FROM read_tx_projection
         WHERE user_id = ? AND tag_sync_ids_json LIKE ?`
      ).bind(userId, likePattern).all<{ ledger_id: string; sync_id: string; tags_csv: string | null }>();
      const nameOnlyRows = await db.prepare(
        `SELECT ledger_id, sync_id, tags_csv FROM read_tx_projection
         WHERE user_id = ? AND tags_csv LIKE ? AND tag_sync_ids_json IS NULL`
      ).bind(userId, likeName).all<{ ledger_id: string; sync_id: string; tags_csv: string | null }>();
      const seen = new Set<string>();
      const allRows: Array<{ ledger_id: string; sync_id: string; tags_csv: string | null }> = [];
      for (const row of [...txRows.results, ...nameOnlyRows.results]) {
        const key = `${row.ledger_id}:${row.sync_id}`;
        if (!seen.has(key)) { seen.add(key); allRows.push(row); }
      }
      for (const tx of allRows) {
        if (!tx.tags_csv) continue;
        const parts = tx.tags_csv.split(',').map((part) => part.trim()).filter(Boolean);
        const replaced = parts.map((part) => (part === oldName ? payloadNewName : part));
        if (replaced.join(',') !== parts.join(',')) {
          await db.prepare('UPDATE read_tx_projection SET tags_csv = ? WHERE ledger_id = ? AND sync_id = ?')
            .bind(replaced.join(','), tx.ledger_id, tx.sync_id).run();
          const cached = ctx?.existingTx.get(tx.ledger_id)?.get(tx.sync_id);
          if (cached) cached.tags_csv = replaced.join(',');
        }
      }
    }

    const merged = {
      name: pyStr(payload.name !== null && payload.name !== undefined ? payload.name : existingRow?.name),
      color: pyStr(payload.color !== null && payload.color !== undefined ? payload.color : existingRow?.color),
    };

    if (ctx) {
      if (ctx.tagNames && typeof merged.name === 'string') ctx.tagNames.set(entity_sync_id, merged.name);
      userGlobalMap?.set(entity_sync_id, {
        ...(existingRow ?? {}),
        sync_id: entity_sync_id,
        user_id: userId,
        ...merged,
        source_change_id: change.change_id ?? 0,
      });
    }

    if (existingRow) {
      await pushWrites([
        db.prepare(
          'UPDATE user_tag_projection SET name = ?, color = ?, source_change_id = ? WHERE sync_id = ? AND user_id = ?',
        ).bind(merged.name, merged.color, change.change_id ?? 0, entity_sync_id, userId),
      ]);
    } else {
      await pushWrites([
        db.prepare(
          `INSERT INTO user_tag_projection (sync_id, user_id, name, color, source_change_id)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(entity_sync_id, userId, merged.name, merged.color, change.change_id ?? 0),
      ]);
    }
  } else if (entity_type === 'exchange_rate_override') {
    // delete 在函数顶部统一处理；这里只有 upsert。
    // 对齐原版 sync_applier：按主键 (user_id, sync_id) merge 后 upsert —— 同
    // sync_id 更新该行、不同 sync_id 同币对两行共存（App 端按币对收敛）。
    const payload = change.payload;
    const existingRow = await db.prepare(
      'SELECT base_currency, quote_currency, rate, updated_at FROM user_exchange_rate_projection WHERE user_id = ? AND sync_id = ?'
    ).bind(userId, entity_sync_id).first<{ base_currency: string | null; quote_currency: string | null; rate: string | null; updated_at: string | null }>();
    // merge 语义：payload 非 None 字段叠加，缺失字段从 existing 补齐（对齐 _merge_from_spec）
    const mergedBase = (payload as any).baseCurrency !== undefined && (payload as any).baseCurrency !== null
      ? String((payload as any).baseCurrency) : (existingRow?.base_currency ?? '');
    const mergedQuote = (payload as any).quoteCurrency !== undefined && (payload as any).quoteCurrency !== null
      ? String((payload as any).quoteCurrency) : (existingRow?.quote_currency ?? '');
    const mergedRate = (payload as any).rate !== undefined && (payload as any).rate !== null
      ? String((payload as any).rate) : (existingRow?.rate ?? '');
    const mergedUpdatedAt = (payload as any).updatedAt !== undefined && (payload as any).updatedAt !== null
      ? String((payload as any).updatedAt) : (existingRow?.updated_at ?? new Date().toISOString());
    // 对齐上游 projection.upsert_exchange_rate_override：缺字段直接跳过，币对大写归一
    const baseCurrency = mergedBase.toUpperCase();
    const quoteCurrency = mergedQuote.toUpperCase();
    if (!entity_sync_id || !baseCurrency || !quoteCurrency || mergedRate === '') return;
    if (existingRow) {
      await db.prepare('UPDATE user_exchange_rate_projection SET base_currency = ?, quote_currency = ?, rate = ?, updated_at = ?, source_change_id = ? WHERE user_id = ? AND sync_id = ?')
        .bind(baseCurrency, quoteCurrency, mergedRate, mergedUpdatedAt, change.change_id ?? 0, userId, entity_sync_id).run();
    } else {
      await db.prepare('INSERT INTO user_exchange_rate_projection (user_id, sync_id, base_currency, quote_currency, rate, updated_at, source_change_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(userId, entity_sync_id, baseCurrency, quoteCurrency, mergedRate, mergedUpdatedAt, change.change_id ?? 0).run();
    }
  }
}

// ---------------------------------------------------------------------------
// applyChangeToProjection - 应用单个变更到投影表
// ---------------------------------------------------------------------------

export async function applyChangeToProjection(
  db: D1Database,
  ledgerId: string,
  userId: string,
  change: {
    change_id: number;
    entity_type: string;
    entity_sync_id: string;
    action: string;
    payload: Record<string, unknown>;
    ledger_id: string;
  },
  r2?: R2Bucket,
  ctx?: PushApplyContext,
): Promise<void> {
  // ledger_snapshot delete：对齐上游 —— 账本删除是软删除，只靠 sync_changes 里的 tombstone
  // 驱动可见性（上游 sync_applier.INDIVIDUAL_ENTITY_TYPES 不含 ledger_snapshot，applier 不动
  // 账本行/投影/附件）。早期版本这里 DELETE FROM ledgers：真实 schema 下外键级联会把
  // tombstone 自身、成员、attachment_files 一起删掉 —— 其它设备永远收不到删除标记而把账本
  // 再推回来（幽灵账本复活，上游 issue #31），且 R2 对象失去 DB 行成为无法回收的孤儿。
  if (change.entity_type === 'ledger_snapshot' && change.action === 'delete') {
    return;
  }

  // 处理 ledger / ledger_snapshot upsert - 创建或更新账本元数据
  if ((change.entity_type === 'ledger' || change.entity_type === 'ledger_snapshot') && change.action === 'upsert') {
    const payload = change.payload as Record<string, unknown>;
    const rawName = payload.ledgerName ?? payload.ledger_name ?? payload.name ?? null;
    const rawCurrency = payload.currency ?? null;
    const rawMsd = payload.monthStartDay ?? payload.month_start_day ?? null;
    const newName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
    const newCurrency = typeof rawCurrency === 'string' && rawCurrency.trim()
      ? rawCurrency.trim().slice(0, 16) : null;
    const newMonthStartDay = typeof rawMsd === 'number' && Number.isInteger(rawMsd)
      ? Math.max(1, Math.min(28, rawMsd)) : null;
    if (newName !== null || newCurrency !== null || newMonthStartDay !== null) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (newName !== null) { sets.push('name = ?'); vals.push(newName); }
      if (newCurrency !== null) { sets.push('currency = ?'); vals.push(newCurrency); }
      if (newMonthStartDay !== null) { sets.push('month_start_day = ?'); vals.push(newMonthStartDay); }
      vals.push(ledgerId);
      await db.prepare(`UPDATE ledgers SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
    }
    return;
  }

  const INDIVIDUAL_ENTITY_TYPES = [
    'transaction',
    'account',
    'category',
    'tag',
    'budget',
    'ledger',
    'recurring_transaction',
    'attachment',
  ];

  if (!INDIVIDUAL_ENTITY_TYPES.includes(change.entity_type)) {
    return;
  }

  const payload = (change.payload ?? {}) as Record<string, unknown>;

  switch (change.entity_type) {
    case 'transaction': {
      if (change.action === 'delete') {
        // 删除前先收集附件 fileId（删投影后 attachments_json 就没了），
        // 再删投影，最后 gc 孤立附件 —— 对齐原版 sync_applier._delete_tx：
        // collect → delete tx → gc_orphan_attachments_for_ledger。
        // tombstone 的 sync_changes 已由 push 插入，这里只做投影副作用。
        const existingTxMap = ctx?.existingTx.get(ledgerId);
        const txRow = (existingTxMap
          ? (existingTxMap.get(change.entity_sync_id) ?? null)
          : await db.prepare(
              'SELECT attachments_json, pending_attachment_gc_json FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?'
            ).bind(ledgerId, change.entity_sync_id).first<{ attachments_json: string | null; pending_attachment_gc_json?: string | null }>()) as
            { attachments_json: string | null; pending_attachment_gc_json?: string | null } | null;

        const fileIdsToClean: string[] = [];
        const shaHashesToClean: string[] = [];
        if (txRow?.attachments_json) {
          try {
            const attachments = JSON.parse(txRow.attachments_json);
            if (Array.isArray(attachments)) {
              for (const att of attachments) {
                // Web 端用 cloudFileId，Flutter App 端用 fileName（sha_<sha256>.jpg/png...）
                const fileId = att.cloudFileId || att.id || att.file_id;
                if (fileId && !fileIdsToClean.includes(fileId)) fileIdsToClean.push(fileId);
                const sha = attachmentShaFromFileName(att.fileName || att.file_name);
                if (sha && !shaHashesToClean.includes(sha)) shaHashesToClean.push(sha);
              }
            }
          } catch {}
        }
        // 之前被移除后仍在挂起等待 GC 的附件也要一起检查，否则删交易后挂起记录丢失成永久孤儿
        if (txRow?.pending_attachment_gc_json) {
          try {
            const pending = JSON.parse(txRow.pending_attachment_gc_json);
            if (pending && typeof pending === 'object' && !Array.isArray(pending)) {
              for (const key of Object.keys(pending)) {
                if (key && !fileIdsToClean.includes(key)) fileIdsToClean.push(key);
              }
            }
          } catch {}
        }

        // 删投影 + 紧凑化历史（同事务原子 / 有 collector 时并入本批写入）
        const deleteStmts = [
          db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
            .bind(ledgerId, change.entity_sync_id),
          db.prepare(
            `DELETE FROM sync_changes WHERE ledger_id = ? AND entity_type = 'transaction' AND entity_sync_id = ? AND action != 'delete'`
          ).bind(ledgerId, change.entity_sync_id),
        ];
        if (ctx) {
          ctx.batchCollector.push(...deleteStmts);
          ctx.existingTx.get(ledgerId)?.delete(change.entity_sync_id);
        } else {
          await db.batch(deleteStmts);
        }

        // gc 孤立附件：等本批投影删除 flush 之后再查引用，避免同批其它被删交易仍留在表里
        // 导致“共享附件互相认为仍被引用”而永远清不掉（对齐上游 commit 前统一 GC）。
        const cleanupDeletedAttachments = async (): Promise<void> => {
          for (const fileId of fileIdsToClean) {
            const attFile = await db.prepare(
              'SELECT storage_path, sha256 FROM attachment_files WHERE id = ?'
            ).bind(fileId).first<{ storage_path: string; sha256: string | null }>();
            if (!attFile) continue;

            const stillReferenced = await isAttachmentStillReferenced({
              db,
              fileId,
              sha256: attFile.sha256,
              scope: { ledgerId },
            });
            if (stillReferenced) continue;

            if (attFile.storage_path) {
              await deleteFromStorage(db, { R2: r2 }, attFile.storage_path.replace(/^beecount\//, ''));
            }
            await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
          }

          // 按 sha256 查找 Flutter App 端创建的附件（fileName 格式，无 cloudFileId）并清理
          for (const sha of shaHashesToClean) {
            const attFile = await db.prepare(
              'SELECT id, storage_path, sha256 FROM attachment_files WHERE sha256 = ? LIMIT 1'
            ).bind(sha).first<{ id: string; storage_path: string; sha256: string | null }>();
            if (!attFile) continue;
            const stillReferenced = await isAttachmentStillReferenced({
              db,
              fileId: attFile.id,
              sha256: attFile.sha256 ?? sha,
              scope: { ledgerId },
            });
            if (stillReferenced) continue;
            if (attFile.storage_path) {
              await deleteFromStorage(db, { R2: r2 }, attFile.storage_path.replace(/^beecount\//, ''));
            }
            await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(attFile.id).run();
          }
        };
        await runAfterFlush(ctx, cleanupDeletedAttachments);

      } else {
        // 合并已有行（与原版 _merge_from_spec 对齐；有预载时直接取）
        const existingTx = (ctx?.existingTx.get(ledgerId)
          ? (ctx.existingTx.get(ledgerId)!.get(change.entity_sync_id) ?? null)
          : await db.prepare(
          `SELECT tx_type, amount, happened_at, note, category_sync_id, category_name, category_kind,
           account_sync_id, account_name, from_account_sync_id, from_account_name,
           to_account_sync_id, to_account_name, tags_csv, tag_sync_ids_json, attachments_json,
           tx_index, created_by_user_id, last_edited_by_user_id,
           exclude_from_stats, exclude_from_budget, currency_code, native_amount,
           pending_attachment_gc_json, attachment_gc_after
           FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?`
        ).bind(ledgerId, change.entity_sync_id).first<Record<string, unknown>>()) as Record<string, unknown> | null;

        const asNum = (v: unknown, def = 0): number => {
          if (typeof v === 'number') return Number.isFinite(v) ? v : def;
          if (typeof v === 'boolean') return v ? 1 : 0;
          if (typeof v === 'string' && v.trim() !== '') {
            const n = Number(v);
            return Number.isFinite(n) ? n : def;
          }
          return def;
        };
        const asNumOrNull = (v: unknown): number | null => {
          if (v === null || v === undefined) return null;
          if (typeof v === 'number') return Number.isFinite(v) ? v : null;
          if (typeof v === 'boolean') return v ? 1 : 0;
          const n = Number(String(v));
          return Number.isFinite(n) ? n : null;
        };
        const asBoolLike = (v: unknown, def: boolean): boolean => {
          if (v === null || v === undefined) return def;
          if (typeof v === 'boolean') return v;
          if (typeof v === 'number') return v !== 0;
          if (typeof v === 'string') return new Set(['true', '1', 'yes', 'y', 't']).has(v.trim().toLowerCase());
          return def;
        };
        const asIntLike = (v: unknown, def = 0): number => {
          if (v === null || v === undefined) return def;
          if (typeof v === 'boolean') return v ? 1 : 0;
          if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : def;
          const text = String(v).trim();
          if (!/^[+-]?\d+$/.test(text)) return def;
          return Number(text);
        };
        const p = payload as Record<string, any>;
        const hasKey = (k: string) => Object.prototype.hasOwnProperty.call(p, k);
        const hasTagsPayload = hasKey('tags') || hasKey('tagIds');

        let mergedTagsCsv: string | null;
        let mergedTagIdsJson: string | null;
        if (hasTagsPayload) {
          // 对齐上游 merge_with_existing(transaction)：tags / tagIds 是同一关系的
          // 两个视图，任一出现时另一个缺失即清空（旧客户端只带名字不能保留过期 ID）。
          const rawTags = p.tags;
          if (Array.isArray(rawTags)) {
            const joined = rawTags.map((t) => String(t).trim()).filter(Boolean).join(',');
            mergedTagsCsv = joined
              ? await resolveTagsCsv(db, joined, Array.isArray(p.tagIds) ? p.tagIds as string[] : null, ctx?.tagNames)
              : null;
          } else if (rawTags === null || rawTags === undefined) {
            mergedTagsCsv = null;
          } else {
            const joined = String(rawTags).trim();
            if (!joined) {
              mergedTagsCsv = null;
            } else {
              const parts = joined.split(',').map((t) => t.trim()).filter(Boolean);
              if (parts.some((t) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t))) {
                mergedTagsCsv = await resolveTagsCsv(
                  db, joined, Array.isArray(p.tagIds) ? p.tagIds as string[] : null, ctx?.tagNames,
                );
              } else {
                mergedTagsCsv = joined;
              }
            }
          }
          const rawTagIds = p.tagIds;
          mergedTagIdsJson = Array.isArray(rawTagIds) && rawTagIds.length > 0
            ? safeJsonStringify(rawTagIds) : null;
        } else {
          mergedTagsCsv = (existingTx?.tags_csv as string | null) ?? null;
          mergedTagIdsJson = (existingTx?.tag_sync_ids_json as string | null) ?? null;
        }

        const payloadCreator = asStr(p.createdByUserId);
        const payloadUpdatedBy = asStr(p.updatedByUserId);
        // 对齐 _merge_from_spec：payload 中非 None 的键覆盖旧值，None/缺键保留旧值。
        const mergedStr = (key: string, existingVal: unknown): string | null => {
          if (hasKey(key) && p[key] !== null && p[key] !== undefined) return asStr(p[key]);
          return (existingVal as string | null) ?? null;
        };
        const existingCreator = (existingTx?.created_by_user_id as string | null) ?? null;
        const existingLastEdited = (existingTx?.last_edited_by_user_id as string | null) ?? null;
        const mergedCreatedBy = payloadCreator ?? existingCreator;
        const mergedUpdatedBy = payloadUpdatedBy ?? existingLastEdited;
        const mergedTypeRaw = hasKey('type') && p.type !== null && p.type !== undefined ? p.type : existingTx?.tx_type;
        const txType = asStr(p.txType) || asStr(p.tx_type) || asStr(mergedTypeRaw) || 'expense';
        let happenedAtRaw: unknown = existingTx?.happened_at ?? null;
        if (p.happenedAt !== null && p.happenedAt !== undefined) happenedAtRaw = p.happenedAt;
        else if (p.happened_at !== null && p.happened_at !== undefined) happenedAtRaw = p.happened_at;
        const happenedAtText = typeof happenedAtRaw === 'string' ? happenedAtRaw.trim() : '';
        const happenedAtOk = happenedAtText && parseUtcMs(happenedAtText) !== null;
        const happenedAt = toStorageUtcIso(happenedAtOk ? happenedAtText : nowUtc()) ?? nowUtc();
        let attachmentsJson: string | null;
        if (p.attachments !== null && p.attachments !== undefined) {
          attachmentsJson = Array.isArray(p.attachments) && p.attachments.length > 0
            ? safeJsonStringify(p.attachments) : null;
        } else {
          attachmentsJson = (existingTx?.attachments_json as string | null) ?? null;
        }
        let txIndexCandidate: unknown;
        if (p.txIndex) txIndexCandidate = p.txIndex;
        else if (p.tx_index) txIndexCandidate = p.tx_index;
        else if (p.txIndex === 0) txIndexCandidate = 0;
        else if (existingTx?.tx_index !== null && existingTx?.tx_index !== undefined) txIndexCandidate = existingTx.tx_index;
        else txIndexCandidate = 0;

        const txMerged: Record<string, any> = {
          tx_type: txType,
          amount: p.amount !== null && p.amount !== undefined
            ? asNum(p.amount, 0) : asNum(existingTx?.amount, 0),
          happened_at: happenedAt,
          note: hasKey('note') ? (asStr(p.note)) : ((existingTx?.note as string | null) ?? null),
          category_sync_id: mergedStr('categoryId', existingTx?.category_sync_id),
          category_name: mergedStr('categoryName', existingTx?.category_name),
          category_kind: mergedStr('categoryKind', existingTx?.category_kind),
          account_sync_id: mergedStr('accountId', existingTx?.account_sync_id),
          account_name: mergedStr('accountName', existingTx?.account_name),
          from_account_sync_id: mergedStr('fromAccountId', existingTx?.from_account_sync_id),
          from_account_name: mergedStr('fromAccountName', existingTx?.from_account_name),
          to_account_sync_id: mergedStr('toAccountId', existingTx?.to_account_sync_id),
          to_account_name: mergedStr('toAccountName', existingTx?.to_account_name),
          tags_csv: mergedTagsCsv,
          tag_sync_ids_json: mergedTagIdsJson,
          attachments_json: attachmentsJson,
          tx_index: asIntLike(txIndexCandidate, 0),
          created_by_user_id: existingCreator ?? payloadCreator ?? payloadUpdatedBy,
          last_edited_by_user_id: mergedUpdatedBy ?? mergedCreatedBy,
          exclude_from_stats: asBoolLike(
            p.excludeFromStats !== undefined && p.excludeFromStats !== null
              ? p.excludeFromStats : existingTx?.exclude_from_stats, false) ? 1 : 0,
          exclude_from_budget: asBoolLike(
            p.excludeFromBudget !== undefined && p.excludeFromBudget !== null
              ? p.excludeFromBudget : existingTx?.exclude_from_budget, false) ? 1 : 0,
          currency_code: mergedStr('currencyCode', existingTx?.currency_code),
          native_amount: p.nativeAmount !== undefined && p.nativeAmount !== null
            ? asNumOrNull(p.nativeAmount) : ((existingTx?.native_amount as number | null) ?? null),
          pending_attachment_gc_json: null as string | null,
          attachment_gc_after: null as string | null,
        };

        // 与原版 _sync_native_amount_after_merge 对齐
        if (existingTx && existingTx.native_amount !== null && existingTx.native_amount !== undefined
          && p.amount !== null && p.amount !== undefined
          && (p.nativeAmount === null || p.nativeAmount === undefined)) {
          const oldAmount = Number(existingTx.amount ?? 0);
          const oldNative = Number(existingTx.native_amount ?? 0);
          const newAmount = Number(txMerged.amount);
          if (newAmount !== oldAmount) {
            txMerged.native_amount = oldAmount === 0 || oldNative === oldAmount
              ? newAmount
              : oldNative / oldAmount * newAmount;
          }
        }

        // 与原版 transaction_normalization 对齐：按交易类型清空无效账户列
        normalizeTransactionAccounts(txMerged.tx_type as string, txMerged as TxAccountColumns);

        // #41 对齐上游：只带账户名不带 accountId 时，按用户级唯一同名补全 account_sync_id
        const resolveAccountIdByName = async (name: string | null | undefined): Promise<string | null | undefined> => {
          if (!name) return undefined;
          if (ctx?.accountNames) {
            const ids = ctx.accountNames.get(name) ?? [];
            return ids.length === 1 ? ids[0] : null;
          }
          const rows = await db.prepare(
            `SELECT sync_id FROM user_account_projection WHERE user_id = ? AND name = ? LIMIT 2`
          ).bind(userId, name).all<{ sync_id: string }>();
          return rows.results.length === 1 ? rows.results[0].sync_id : null;
        };
        if (!txMerged.account_sync_id && txMerged.account_name) {
          txMerged.account_sync_id = (await resolveAccountIdByName(txMerged.account_name as string)) ?? null;
        }
        if (!txMerged.from_account_sync_id && txMerged.from_account_name) {
          txMerged.from_account_sync_id = (await resolveAccountIdByName(txMerged.from_account_name as string)) ?? null;
        }
        if (!txMerged.to_account_sync_id && txMerged.to_account_name) {
          txMerged.to_account_sync_id = (await resolveAccountIdByName(txMerged.to_account_name as string)) ?? null;
        }

        // #150 延迟附件 GC（对齐上游 projection._upsert_tx + schedule_attachment_gc）：
        // known = 既有 pending 挂起 ∪ 旧附件条目 (cloudFileId → 本地文件名)；
        // removed = known − 新附件引用。上传中的草稿批次（存在无 cloudFileId 的条目，
        // 上传与 outbox 分批到达）→ 被移除的附件挂起 1 天再回收；完整批次 → 立即 GC。
        const knownHeld = new Map<string, Set<string>>();
        try {
          const prevPending = JSON.parse((existingTx?.pending_attachment_gc_json as string) || '{}') as Record<string, string[]>;
          if (prevPending && typeof prevPending === 'object') {
            for (const [fid, names] of Object.entries(prevPending)) {
              knownHeld.set(fid, new Set(Array.isArray(names) ? names : []));
            }
          }
        } catch { /* ignore */ }
        for (const [fid, names] of attachmentLocalNames((existingTx?.attachments_json as string) ?? null)) {
          const set = knownHeld.get(fid) ?? new Set<string>();
          for (const n of names) set.add(n);
          knownHeld.set(fid, set);
        }
        const newLocalNames = attachmentLocalNames(txMerged.attachments_json as string);
        const removedFids = [...knownHeld.keys()].filter(fid => !newLocalNames.has(fid));
        let mergedAttachments: unknown = [];
        try {
          const parsed = JSON.parse((txMerged.attachments_json as string) || '[]');
          if (Array.isArray(parsed)) mergedAttachments = parsed;
        } catch { /* ignore */ }
        const incompleteUpload = Array.isArray(mergedAttachments)
          && (mergedAttachments as Array<Record<string, unknown>>).some(a => a && typeof a === 'object' && !a.cloudFileId);
        const holdFids = incompleteUpload ? removedFids : [];
        let attachmentGcAfter: string | null = null;
        if (holdFids.length > 0) {
          attachmentGcAfter = (existingTx?.attachment_gc_after as string) ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        }
        txMerged.pending_attachment_gc_json = holdFids.length > 0
          ? safeJsonStringify(Object.fromEntries(holdFids.slice().sort().map(fid => [fid, [...(knownHeld.get(fid) ?? [])].sort()])))
          : null;
        txMerged.attachment_gc_after = attachmentGcAfter;

        // 完整批次：被移除且未挂起的附件回收（等本批投影 flush 后判定，
        // 避免同批另一笔交易正在重新引用同一附件时被误删）。
        if (!incompleteUpload) {
          const cleanupRemoved = async (excludeSelf: boolean): Promise<void> => {
            for (const fileId of removedFids) {
              try {
                const attFile = await db.prepare(
                  'SELECT storage_path, sha256 FROM attachment_files WHERE id = ?'
                ).bind(fileId).first<{ storage_path: string | null; sha256: string | null }>();
                if (!attFile) continue;
                const stillReferenced = await isAttachmentStillReferenced({
                  db, fileId, sha256: attFile.sha256, scope: { userId },
                  checkCategoryIcon: true,
                  ...(excludeSelf ? { exclude: { ledgerId, syncId: change.entity_sync_id } } : {}),
                });
                if (stillReferenced) continue;
                if (attFile.storage_path) {
                  await deleteFromStorage(db, { R2: r2 }, attFile.storage_path.replace(/^beecount\//, ''));
                }
                await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
              } catch (gcErr) {
                serverLogger.info('src.routers.sync', '[SYNC] attachment gc skipped:', (gcErr as Error).message);
              }
            }
          };
          if (ctx) await runAfterFlush(ctx, () => cleanupRemoved(false));
          else await cleanupRemoved(true);
        }

        const txUpsertStmt = db
          .prepare(
            `INSERT INTO read_tx_projection
             (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note,
              category_sync_id, category_name, category_kind,
              account_sync_id, account_name,
              from_account_sync_id, from_account_name,
              to_account_sync_id, to_account_name,
              tags_csv, tag_sync_ids_json, attachments_json, tx_index,
              created_by_user_id, last_edited_by_user_id, source_change_id,
              currency_code, native_amount,
              exclude_from_stats, exclude_from_budget,
              pending_attachment_gc_json, attachment_gc_after)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(ledger_id, sync_id) DO UPDATE SET
              user_id = excluded.user_id,
              tx_type = excluded.tx_type,
              amount = excluded.amount,
              happened_at = excluded.happened_at,
              note = excluded.note,
              category_sync_id = excluded.category_sync_id,
              category_name = excluded.category_name,
              category_kind = excluded.category_kind,
              account_sync_id = excluded.account_sync_id,
              account_name = excluded.account_name,
              from_account_sync_id = excluded.from_account_sync_id,
              from_account_name = excluded.from_account_name,
              to_account_sync_id = excluded.to_account_sync_id,
              to_account_name = excluded.to_account_name,
              tags_csv = excluded.tags_csv,
              tag_sync_ids_json = excluded.tag_sync_ids_json,
              attachments_json = excluded.attachments_json,
              tx_index = excluded.tx_index,
              created_by_user_id = excluded.created_by_user_id,
              last_edited_by_user_id = excluded.last_edited_by_user_id,
              source_change_id = excluded.source_change_id,
              currency_code = excluded.currency_code,
              native_amount = excluded.native_amount,
              exclude_from_stats = excluded.exclude_from_stats,
              exclude_from_budget = excluded.exclude_from_budget,
              pending_attachment_gc_json = excluded.pending_attachment_gc_json,
              attachment_gc_after = excluded.attachment_gc_after`
          )
          .bind(
            ledgerId,
            change.entity_sync_id,
            userId,
            txMerged.tx_type,
            txMerged.amount,
            txMerged.happened_at,
            txMerged.note,
            txMerged.category_sync_id,
            txMerged.category_name,
            txMerged.category_kind,
            txMerged.account_sync_id,
            txMerged.account_name,
            txMerged.from_account_sync_id,
            txMerged.from_account_name,
            txMerged.to_account_sync_id,
            txMerged.to_account_name,
            txMerged.tags_csv,
            txMerged.tag_sync_ids_json,
            txMerged.attachments_json,
            txMerged.tx_index,
            txMerged.created_by_user_id,
            txMerged.last_edited_by_user_id,
            change.change_id,
            txMerged.currency_code,
            txMerged.native_amount,
            txMerged.exclude_from_stats ? 1 : 0,
            txMerged.exclude_from_budget ? 1 : 0,
            txMerged.pending_attachment_gc_json,
            txMerged.attachment_gc_after,
          );
        if (ctx) {
          ctx.batchCollector.push(txUpsertStmt);
          // 批内可见性：同批同实体再变更时以本次合并结果为基线（等价逐条 SQL）
          ctx.existingTx.get(ledgerId)?.set(change.entity_sync_id, {
            ...txMerged,
            sync_id: change.entity_sync_id,
          });
        } else {
          await txUpsertStmt.run();
        }
      }
      break;
    }

    case 'account': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM user_account_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .run();
      } else {
        // 只更新 payload 中提供的字段（与原版 exclude_unset 对齐），避免覆盖未传字段为 NULL
        const existing = await db
          .prepare('SELECT sync_id FROM user_account_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .first();
        
        // App 序列化为 camelCase（type/initialBalance/billingDay...），历史实现误读
        // snake_case 导致账户类型/余额/额度从未落库 —— 对齐上游 upsert_account 键名，
        // 同时保留 snake_case 兜底兼容。
        const ap = payload as Record<string, any>;
        const pick = (...keys: string[]): unknown => {
          for (const k of keys) if (ap[k] !== undefined) return ap[k];
          return undefined;
        };
        const normalizeRule = (raw: unknown): string | null =>
          raw === 'next_cycle' || raw === 'current_cycle' ? raw : null;
        const accountFields: Array<{ col: string; val: unknown }> = [];
        const vName = pick('name');
        if (vName !== undefined) accountFields.push({ col: 'name', val: vName });
        const vType = pick('account_type', 'type');
        if (vType !== undefined) accountFields.push({ col: 'account_type', val: vType });
        const vCurrency = pick('currency');
        if (vCurrency !== undefined) accountFields.push({ col: 'currency', val: vCurrency });
        const vInitial = pick('initial_balance', 'initialBalance');
        if (vInitial !== undefined) accountFields.push({ col: 'initial_balance', val: vInitial });
        const vNote = pick('note');
        if (vNote !== undefined) accountFields.push({ col: 'note', val: vNote });
        const vCredit = pick('credit_limit', 'creditLimit');
        if (vCredit !== undefined) accountFields.push({ col: 'credit_limit', val: vCredit });
        const vBillingDay = pick('billing_day', 'billingDay');
        if (vBillingDay !== undefined) accountFields.push({ col: 'billing_day', val: vBillingDay });
        const vDueDay = pick('payment_due_day', 'paymentDueDay');
        if (vDueDay !== undefined) accountFields.push({ col: 'payment_due_day', val: vDueDay });
        // #155：账单日归属偏好（值域防御：非法枚举落 NULL，对齐上游 _opt_billing_day_rule）
        const vRule = pick('billing_day_rule', 'billingDayRule');
        if (vRule !== undefined) {
          accountFields.push({ col: 'billing_day_rule', val: normalizeRule(vRule) });
        }
        const vBank = pick('bank_name', 'bankName');
        if (vBank !== undefined) accountFields.push({ col: 'bank_name', val: vBank });
        const vCard = pick('card_last_four', 'cardLastFour');
        if (vCard !== undefined) accountFields.push({ col: 'card_last_four', val: vCard });
        if ((payload as any).hidden !== undefined) accountFields.push({ col: 'hidden', val: (payload as any).hidden ? 1 : 0 });
        const vExclude = pick('exclude_from_total', 'excludeFromTotal');
        if (vExclude !== undefined) accountFields.push({ col: 'exclude_from_total', val: vExclude ? 1 : 0 });

        if (existing) {
          // UPDATE 只更新提供的字段
          if (accountFields.length > 0) {
            accountFields.push({ col: 'source_change_id', val: change.change_id });
            const sets = accountFields.map(f => `${f.col} = ?`).join(', ');
            const vals = accountFields.map(f => f.val);
            vals.push(userId, change.entity_sync_id);
            await db
              .prepare(`UPDATE user_account_projection SET ${sets} WHERE user_id = ? AND sync_id = ?`)
              .bind(...vals)
              .run();
          }
        } else {
          // INSERT 需要所有字段，用默认值填充
          await db
            .prepare(
              `INSERT INTO user_account_projection
               (sync_id, user_id, name, account_type, currency, initial_balance,
                note, credit_limit, billing_day, payment_due_day, billing_day_rule,
                bank_name, card_last_four, hidden, exclude_from_total, source_change_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              change.entity_sync_id,
              userId,
              pick('name') ?? null,
              pick('account_type', 'type') ?? null,
              pick('currency') ?? null,
              pick('initial_balance', 'initialBalance') ?? 0,
              pick('note') ?? null,
              pick('credit_limit', 'creditLimit') ?? null,
              pick('billing_day', 'billingDay') ?? null,
              pick('payment_due_day', 'paymentDueDay') ?? null,
              normalizeRule(pick('billing_day_rule', 'billingDayRule')),
              pick('bank_name', 'bankName') ?? null,
              pick('card_last_four', 'cardLastFour') ?? null,
              (payload as any).hidden ?? 0,
              pick('exclude_from_total', 'excludeFromTotal') ?? 0,
              change.change_id,
            )
            .run();
        }
      }
      break;
    }

    case 'category': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM user_category_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .run();
      } else {
        const existing = await db
          .prepare('SELECT sync_id FROM user_category_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .first();

        if (existing) {
          await db
            .prepare(
              `UPDATE user_category_projection SET
               name = ?, kind = ?, level = ?, sort_order = ?,
               icon = ?, icon_type = ?, custom_icon_path = ?,
               icon_cloud_file_id = ?, icon_cloud_sha256 = ?,
               parent_name = ?, source_change_id = ?
               WHERE user_id = ? AND sync_id = ?`
            )
            .bind(
              payload.name ?? null,
              payload.kind ?? null,
              payload.level ?? null,
              payload.sort_order ?? null,
              payload.icon ?? null,
              payload.icon_type ?? null,
              payload.custom_icon_path ?? null,
              payload.icon_cloud_file_id ?? null,
              payload.icon_cloud_sha256 ?? null,
              payload.parent_name ?? null,
              change.change_id,
              userId,
              change.entity_sync_id,
            )
            .run();
        } else {
          await db
            .prepare(
              `INSERT INTO user_category_projection
               (sync_id, user_id, name, kind, level, sort_order,
                icon, icon_type, custom_icon_path, icon_cloud_file_id, icon_cloud_sha256,
                parent_name, source_change_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              change.entity_sync_id,
              userId,
              payload.name ?? null,
              payload.kind ?? null,
              payload.level ?? null,
              payload.sort_order ?? null,
              payload.icon ?? null,
              payload.icon_type ?? null,
              payload.custom_icon_path ?? null,
              payload.icon_cloud_file_id ?? null,
              payload.icon_cloud_sha256 ?? null,
              payload.parent_name ?? null,
              change.change_id,
            )
            .run();
        }
      }
      break;
    }

    case 'tag': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM user_tag_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .run();
      } else {
        const existing = await db
          .prepare('SELECT sync_id FROM user_tag_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .first();

        if (existing) {
          await db
            .prepare(
              `UPDATE user_tag_projection SET
               name = ?, color = ?, source_change_id = ?
               WHERE user_id = ? AND sync_id = ?`
            )
            .bind(
              payload.name ?? null,
              payload.color ?? null,
              change.change_id,
              userId,
              change.entity_sync_id,
            )
            .run();
        } else {
          await db
            .prepare(
              `INSERT INTO user_tag_projection
               (sync_id, user_id, name, color, source_change_id)
               VALUES (?, ?, ?, ?, ?)`
            )
            .bind(
              change.entity_sync_id,
              userId,
              payload.name ?? null,
              payload.color ?? null,
              change.change_id,
            )
            .run();
        }
      }
      break;
    }

    case 'budget': {
      const pushWrites = async (stmts: any[]) => {
        if (stmts.length === 0) return;
        if (ctx) ctx.batchCollector.push(...stmts);
        else await db.batch(stmts);
      };
      if (change.action === 'delete') {
        await pushWrites([
          db.prepare('DELETE FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?')
            .bind(ledgerId, change.entity_sync_id),
          db.prepare(
            `DELETE FROM sync_changes WHERE ledger_id = ? AND entity_type = 'budget' AND entity_sync_id = ? AND action != 'delete'`
          ).bind(ledgerId, change.entity_sync_id),
        ]);
      } else {
        const existing = await db.prepare(
          'SELECT budget_type, category_sync_id, amount, period, start_day, enabled FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?'
        ).bind(ledgerId, change.entity_sync_id).first<{ budget_type: string | null; category_sync_id: string | null; amount: number | null; period: string | null; start_day: number | null; enabled: number | null }>();
        const bp = payload as Record<string, any>;
        const pick = (key: string, existingVal: unknown): unknown => (
          Object.prototype.hasOwnProperty.call(bp, key) && bp[key] !== null && bp[key] !== undefined
            ? bp[key] : existingVal
        );
        const asStr = (v: unknown): string | null => {
          if (v === null || v === undefined) return null;
          const text = String(v).trim();
          return text ? text : null;
        };
        const asNum = (v: unknown): number => {
          if (v === null || v === undefined) return 0;
          if (typeof v === 'boolean') return v ? 1 : 0;
          const n = Number(String(v));
          return Number.isFinite(n) ? n : 0;
        };
        const asIntDefault = (v: unknown, def: number): number => {
          if (v === null || v === undefined) return def;
          if (typeof v === 'boolean') return v ? 1 : 0;
          if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : def;
          const text = String(v).trim();
          return /^[+-]?\d+$/.test(text) ? Number(text) : def;
        };
        const asBool = (v: unknown, def: boolean): boolean => {
          if (v === null || v === undefined) return def;
          if (typeof v === 'boolean') return v;
          if (typeof v === 'number') return v !== 0;
          if (typeof v === 'string') return new Set(['true', '1', 'yes', 'y', 't']).has(v.trim().toLowerCase());
          return def;
        };
        const mergedType = asStr(pick('type', existing?.budget_type));
        const mergedCategory = asStr(pick('categoryId', existing?.category_sync_id));
        const amountRaw = pick('amount', existing?.amount);
        const mergedAmount = amountRaw === null || amountRaw === undefined ? null : asNum(amountRaw);
        const mergedPeriod = asStr(pick('period', existing?.period));
        const startDayRaw = pick('startDay', existing?.start_day);
        const mergedStartDay = startDayRaw === null || startDayRaw === undefined ? null : asIntDefault(startDayRaw, 1);
        const enabledRaw = pick('enabled', existing?.enabled);
        const mergedEnabled = asBool(enabledRaw, true);

        await pushWrites([
          db.prepare(
            `INSERT OR REPLACE INTO read_budget_projection
             (ledger_id, sync_id, user_id, budget_type, category_sync_id, amount,
              period, start_day, enabled, source_change_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            ledgerId, change.entity_sync_id, userId,
            mergedType, mergedCategory, mergedAmount,
            mergedPeriod, mergedStartDay, mergedEnabled ? 1 : 0,
            change.change_id,
          ),
        ]);
      }
      break;
    }

    case 'attachment': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM attachment_files WHERE id = ?')
          .bind(change.entity_sync_id)
          .run();
      }
      break;
    }
  }
}
