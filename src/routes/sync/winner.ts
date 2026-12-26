/**
 * 同步回执 winner 构造：把最新变更 + 投影物化合并成完整 payload（对齐上游 push.py _winner）。
 */
import { toPythonUtcIso } from '../../lib/datetime';
import { nullOr, asStr, convertBooleans, safeJsonStringify, type LatestChangeRow, type SyncChangeOutWinner } from './shared';
import { serverLogger } from '../../lib/logger';
import { toPydanticUtcIso } from '../../lib/datetime';

// ---------------------------------------------------------------------------
// #150：逐项回执辅助（对齐上游 sync_applier.py merge_with_existing + push.py _winner）
// ---------------------------------------------------------------------------

export function jsonParseSafe(value: string | null | undefined): unknown {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

/**
 * #150（上游 8370eb4）：投影交易时间统一按 UTC 序列化（+00:00 后缀），
 * 与 Web 写入规范化一致 —— 混用 +08:00/-05:00 会让设备端判等失败并重复应用。
 * 无法解析的值原样透传。
 */
export function isoUtcOrOriginal(value: unknown): unknown {
  if (typeof value !== 'string' || !value) return value;
  const converted = toPythonUtcIso(value);
  return typeof converted === 'string' ? converted : value;
}

/** winner payload 里的账户字段规范化（camelCase 版，对齐上游 normalize_transaction_accounts）。 */
export function normalizeWinnerAccounts(payload: Record<string, unknown>): Record<string, unknown> {
  const kind = String(payload.type ?? payload.txType ?? 'expense').toLowerCase();
  if (kind === 'transfer') {
    payload.accountId = null;
    payload.accountName = null;
  } else {
    payload.fromAccountId = null;
    payload.fromAccountName = null;
    payload.toAccountId = null;
    payload.toAccountName = null;
  }
  return payload;
}

/**
 * 附件条目 → (cloudFileId → 本地文件名集合)（对齐上游 _attachment_local_names）。
 * 只统计带 cloudFileId 的条目 —— 无 cloudFileId 的是「上传中」的占位。
 */
export function attachmentLocalNames(attachmentsJson: string | null | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!attachmentsJson) return out;
  let arr: unknown;
  try { arr = JSON.parse(attachmentsJson); } catch { return out; }
  if (!Array.isArray(arr)) return out;
  for (const item of arr) {
    if (item && typeof item === 'object') {
      const fid = (item as Record<string, unknown>).cloudFileId;
      if (typeof fid === 'string' && fid.trim()) {
        const key = fid.trim();
        const names = out.get(key) ?? new Set<string>();
        const name = (item as Record<string, unknown>).fileName;
        if (typeof name === 'string' && name) names.add(name);
        out.set(key, names);
      }
    }
  }
  return out;
}

export type ProjectionRow = Record<string, unknown> | null;

/**
 * ledger-scope 投影行 → 完整 payload（对齐上游 merge_with_existing）。
 * overrides 里非 None 的字段覆盖基线；基线缺行时 transaction 走
 * normalize(patch)（对齐上游 existing is None 分支）。
 */
export async function mergeLedgerProjectionRow(
  db: D1Database,
  entityType: string,
  ledgerId: string,
  syncId: string,
  overrides: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  if (entityType === 'transaction') {
    const row = await db
      .prepare(
        `SELECT sync_id, tx_type, amount, happened_at, note, category_sync_id, category_name, category_kind,
                account_sync_id, account_name, from_account_sync_id, from_account_name,
                to_account_sync_id, to_account_name, tags_csv, tag_sync_ids_json, attachments_json,
                tx_index, created_by_user_id, last_edited_by_user_id,
                exclude_from_stats, exclude_from_budget, currency_code, native_amount
         FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?`
      )
      .bind(ledgerId, syncId)
      .first<ProjectionRow>();
    if (!row) return normalizeWinnerAccounts({ ...overrides });
    const base: Record<string, unknown> = {
      syncId: row.sync_id,
      type: row.tx_type,
      amount: row.amount,
      happenedAt: isoUtcOrOriginal(row.happened_at),
      note: row.note,
      categoryId: row.category_sync_id,
      categoryName: row.category_name,
      categoryKind: row.category_kind,
      accountId: row.account_sync_id,
      accountName: row.account_name,
      fromAccountId: row.from_account_sync_id,
      fromAccountName: row.from_account_name,
      toAccountId: row.to_account_sync_id,
      toAccountName: row.to_account_name,
      tags: row.tags_csv,
      tagIds: jsonParseSafe(row.tag_sync_ids_json as string | null),
      attachments: jsonParseSafe(row.attachments_json as string | null),
      txIndex: row.tx_index,
      createdByUserId: row.created_by_user_id,
      updatedByUserId: row.last_edited_by_user_id,
      excludeFromStats: !!row.exclude_from_stats,
      excludeFromBudget: !!row.exclude_from_budget,
      currencyCode: row.currency_code,
      nativeAmount: row.native_amount,
    };
    // 上游 merge_from_spec：仅 non-None 覆盖；note/tags/tagIds 是关系字段，
    // 显式键才覆盖（names-only 客户端不得保留过期 tagIds）。
    const merged: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== null && v !== undefined) merged[k] = v;
    }
    if ('note' in overrides) merged.note = overrides.note ?? null;
    if ('tags' in overrides || 'tagIds' in overrides) {
      merged.tags = overrides.tags ?? null;
      merged.tagIds = overrides.tagIds ?? null;
    }
    // 多币种联动（对齐 _sync_native_amount_after_merge）：带新 amount 不带
    // nativeAmount 时按隐含汇率等比缩放；old_amount=0 退化为 1:1。
    if (overrides.amount != null && overrides.nativeAmount == null && row.native_amount != null) {
      const newAmount = Number(overrides.amount);
      const oldAmount = Number(row.amount ?? 0);
      const oldNative = Number(row.native_amount);
      if (Number.isFinite(newAmount) && Number.isFinite(oldAmount) && newAmount !== oldAmount) {
        merged.nativeAmount = oldAmount === 0 ? newAmount : (newAmount * oldNative) / oldAmount;
      }
    }
    return normalizeWinnerAccounts(merged);
  }
  if (entityType === 'budget') {
    const row = await db
      .prepare(
        `SELECT sync_id, budget_type, category_sync_id, amount, period, start_day, enabled
         FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?`
      )
      .bind(ledgerId, syncId)
      .first<ProjectionRow>();
    if (!row) return { ...overrides };
    const merged: Record<string, unknown> = {
      syncId: row.sync_id,
      type: row.budget_type,
      categoryId: row.category_sync_id,
      amount: row.amount,
      period: row.period,
      startDay: row.start_day,
      enabled: !!row.enabled,
    };
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== null && v !== undefined) merged[k] = v;
    }
    return merged;
  }
  // 未登记的 entity_type：对齐上游 spec is None → 原样返回 payload
  return { ...overrides };
}

/** user-scope 投影行 → 完整 payload（对齐上游 merge_with_existing_user）。 */
export async function mergeUserProjectionRow(
  db: D1Database,
  userId: string,
  entityType: string,
  syncId: string,
): Promise<Record<string, unknown> | null> {
  switch (entityType) {
    case 'account': {
      const row = await db
        .prepare(
          `SELECT sync_id, name, account_type, currency, initial_balance, note, credit_limit,
                  billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four, hidden, exclude_from_total
           FROM user_account_projection WHERE user_id = ? AND sync_id = ?`
        )
        .bind(userId, syncId)
        .first<ProjectionRow>();
      if (!row) return null;
      return {
        syncId: row.sync_id,
        name: row.name,
        type: row.account_type,
        currency: row.currency,
        initialBalance: row.initial_balance,
        note: row.note,
        creditLimit: row.credit_limit,
        billingDay: row.billing_day,
        paymentDueDay: row.payment_due_day,
        billingDayRule: row.billing_day_rule,
        bankName: row.bank_name,
        cardLastFour: row.card_last_four,
        hidden: !!row.hidden,
        excludeFromTotal: !!row.exclude_from_total,
      };
    }
    case 'category': {
      const row = await db
        .prepare(
          `SELECT sync_id, name, kind, level, sort_order, icon, icon_type, custom_icon_path,
                  icon_cloud_file_id, icon_cloud_sha256, parent_name, parent_sync_id
           FROM user_category_projection WHERE user_id = ? AND sync_id = ?`
        )
        .bind(userId, syncId)
        .first<ProjectionRow>();
      if (!row) return null;
      return {
        syncId: row.sync_id,
        name: row.name,
        kind: row.kind,
        level: row.level,
        sortOrder: row.sort_order,
        icon: row.icon,
        iconType: row.icon_type,
        customIconPath: row.custom_icon_path,
        iconCloudFileId: row.icon_cloud_file_id,
        iconCloudSha256: row.icon_cloud_sha256,
        parentName: row.parent_name,
        parentSyncId: row.parent_sync_id,
      };
    }
    case 'tag': {
      const row = await db
        .prepare(`SELECT sync_id, name, color FROM user_tag_projection WHERE user_id = ? AND sync_id = ?`)
        .bind(userId, syncId)
        .first<ProjectionRow>();
      if (!row) return null;
      return { syncId: row.sync_id, name: row.name, color: row.color };
    }
    case 'exchange_rate_override': {
      const row = await db
        .prepare(
          `SELECT sync_id, base_currency, quote_currency, rate, updated_at
           FROM user_exchange_rate_projection WHERE user_id = ? AND sync_id = ?`
        )
        .bind(userId, syncId)
        .first<ProjectionRow>();
      if (!row) return null;
      return {
        syncId: row.sync_id,
        baseCurrency: row.base_currency,
        quoteCurrency: row.quote_currency,
        rate: row.rate,
        updatedAt: row.updated_at,
      };
    }
    default:
      return null;
  }
}

export type WinnerLedgerRef = { id: string; external_id: string } | null;

/**
 * #150 winner：实体当前最新变更 + 投影物化补全（对齐上游 push.py _winner）。
 * delete 事件 payload 保持原样；其余按 scope 从投影行合并。
 */
export async function buildWinner(
  db: D1Database,
  row: LatestChangeRow,
  ledger: WinnerLedgerRef,
): Promise<SyncChangeOutWinner> {
  let payload: Record<string, unknown>;
  try {
    payload = (row.payload_json ? JSON.parse(row.payload_json) : {}) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  if (row.action !== 'delete') {
    if (row.scope === 'user') {
      const merged = await mergeUserProjectionRow(db, row.user_id, row.entity_type, row.entity_sync_id);
      if (merged) payload = { ...payload, ...merged };
    } else if (ledger && row.entity_type === 'ledger') {
      const l = await db
        .prepare('SELECT name, currency, month_start_day FROM ledgers WHERE id = ?')
        .bind(ledger.id)
        .first<{ name: string | null; currency: string | null; month_start_day: number | null }>();
      payload = {
        ...payload,
        ledgerName: l?.name ?? null,
        currency: l?.currency ?? null,
        monthStartDay: l?.month_start_day ?? null,
      };
    } else if (ledger) {
      const merged = await mergeLedgerProjectionRow(db, row.entity_type, ledger.id, row.entity_sync_id, {});
      if (merged) payload = { ...payload, ...merged };
    }
  }
  return {
    change_id: row.change_id,
    ledger_id: ledger ? ledger.external_id : '__user_global__',
    entity_type: row.entity_type,
    entity_sync_id: row.entity_sync_id,
    action: row.action,
    payload,
    updated_at: (toPydanticUtcIso(row.updated_at) ?? row.updated_at) as string,
    updated_by_device_id: row.updated_by_device_id,
    scope: row.scope,
  };
}
