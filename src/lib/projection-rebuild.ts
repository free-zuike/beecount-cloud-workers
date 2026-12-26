/**
 * 投影整表重建（对齐上游 src/projection.py rebuild_from_snapshot 及其五个 upsert_*）。
 *
 * 用于 admin restore_backup：清空该 ledger 的 ledger-scoped projection
 * （read_tx_projection / read_budget_projection），再按 snapshot.items/accounts/
 * categories/tags/budgets 回填。user-global 表不清空（upsert 幂等）。
 */
import { ensureMaterialCategoryIcon } from '../services/category_icon';
import { toPythonUtcIso } from './datetime';

type JsonObj = Record<string, unknown>;

function asStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function asFloat(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function asFloatOrNone(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function asInt(v: unknown, def = 0): number {
  if (v === null || v === undefined) return def;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : def;
  const s = String(v).trim();
  if (!/^[+-]?\d+$/.test(s)) return def;
  const n = Number(s);
  return Number.isFinite(n) ? n : def;
}

function asBool(v: unknown, def = true): boolean {
  if (v === null || v === undefined) return def;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return new Set(['true', '1', 'yes', 'y', 't']).has(v.trim().toLowerCase());
  return def;
}

function isPlainObject(v: unknown): v is JsonObj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseHappenedAt(raw: unknown): string {
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return toPythonUtcIso(new Date()) as string;
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
    const d = new Date(normalized);
    if (!Number.isNaN(d.getTime())) return toPythonUtcIso(d) as string;
  }
  return toPythonUtcIso(new Date()) as string;
}

async function upsert(
  db: D1Database,
  table: string,
  pkColumns: string[],
  values: Record<string, unknown>,
): Promise<void> {
  const cols = Object.keys(values);
  const placeholders = cols.map(() => '?').join(', ');
  const updates = cols.filter((c) => !pkColumns.includes(c)).map((c) => `${c} = excluded.${c}`);
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ` +
    `ON CONFLICT(${pkColumns.join(', ')}) DO ${updates.length > 0 ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`;
  await db.prepare(sql).bind(...cols.map((c) => {
    const v = values[c];
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v as string | number | null;
  })).run();
}

async function resolveAccountSyncIdByName(
  db: D1Database, userId: string, name: string | null,
): Promise<string | null> {
  if (!name) return null;
  const rows = await db.prepare(
    'SELECT sync_id FROM user_account_projection WHERE user_id = ? AND name = ? LIMIT 2',
  ).bind(userId, name).all<{ sync_id: string }>();
  return rows.results.length === 1 ? rows.results[0].sync_id : null;
}

async function upsertTx(
  db: D1Database,
  opts: { ledgerId: string; userId: string; sourceChangeId: number; payload: JsonObj },
): Promise<void> {
  const { ledgerId, userId, sourceChangeId, payload } = opts;
  const syncId = asStr(payload.syncId);
  if (syncId === null) return;

  const tagsRaw = payload.tags;
  const tagsCsv = Array.isArray(tagsRaw)
    ? tagsRaw.map((t) => String(t).trim()).filter(Boolean).join(',')
    : asStr(tagsRaw);
  const tagIds = Array.isArray(payload.tagIds) && payload.tagIds.length > 0
    ? JSON.stringify(payload.tagIds) : null;
  const attachments = Array.isArray(payload.attachments) && payload.attachments.length > 0
    ? JSON.stringify(payload.attachments) : null;

  const rawType = asStr(payload.txType) ?? asStr(payload.tx_type) ?? asStr(payload.type) ?? 'expense';
  const txType = rawType || 'expense';

  const rawHappened = payload.happenedAt || payload.happened_at;
  const rawIndex = payload.txIndex || payload.tx_index;
  const payloadCreator = asStr(payload.createdByUserId);
  const updatedBy = asStr(payload.updatedByUserId);

  const values: Record<string, unknown> = {
    ledger_id: ledgerId,
    sync_id: syncId,
    user_id: userId,
    tx_type: txType,
    amount: asFloat(payload.amount),
    happened_at: parseHappenedAt(rawHappened),
    note: asStr(payload.note),
    category_sync_id: asStr(payload.categoryId),
    category_name: asStr(payload.categoryName),
    category_kind: asStr(payload.categoryKind),
    account_sync_id: asStr(payload.accountId),
    account_name: asStr(payload.accountName),
    from_account_sync_id: asStr(payload.fromAccountId),
    from_account_name: asStr(payload.fromAccountName),
    to_account_sync_id: asStr(payload.toAccountId),
    to_account_name: asStr(payload.toAccountName),
    tags_csv: tagsCsv,
    tag_sync_ids_json: tagIds,
    attachments_json: attachments,
    pending_attachment_gc_json: null,
    attachment_gc_after: null,
    tx_index: asInt(rawIndex, 0),
    created_by_user_id: payloadCreator || updatedBy,
    last_edited_by_user_id: updatedBy || payloadCreator,
    exclude_from_stats: asBool(payload.excludeFromStats, false),
    exclude_from_budget: asBool(payload.excludeFromBudget, false),
    currency_code: asStr(payload.currencyCode),
    native_amount: asFloatOrNone(payload.nativeAmount),
    source_change_id: sourceChangeId,
  };

  // normalize_transaction_accounts
  if (txType === 'transfer') {
    values.account_sync_id = null;
    values.account_name = null;
  } else {
    values.from_account_sync_id = null;
    values.from_account_name = null;
    values.to_account_sync_id = null;
    values.to_account_name = null;
  }

  // #41: 只带名不带 id 时按名唯一反查
  for (const [idKey, nameKey] of [
    ['account_sync_id', 'account_name'],
    ['from_account_sync_id', 'from_account_name'],
    ['to_account_sync_id', 'to_account_name'],
  ] as const) {
    if (values[idKey] === null && values[nameKey]) {
      values[idKey] = await resolveAccountSyncIdByName(db, userId, values[nameKey] as string);
    }
  }

  await upsert(db, 'read_tx_projection', ['ledger_id', 'sync_id'], values);
}

async function upsertAccount(
  db: D1Database,
  opts: { userId: string; sourceChangeId: number; payload: JsonObj },
): Promise<void> {
  const { userId, sourceChangeId, payload } = opts;
  const syncId = asStr(payload.syncId);
  if (syncId === null) return;
  const optFloat = (raw: unknown): number | null => asFloatOrNone(raw);
  const optInt = (raw: unknown): number | null => {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : null;
    if (typeof raw === 'boolean') return raw ? 1 : 0;
    const s = String(raw).trim();
    if (!/^[+-]?\d+$/.test(s)) return null;
    return Number(s);
  };
  const rawRule = asStr(payload.billingDayRule);
  const rule = rawRule === 'next_cycle' || rawRule === 'current_cycle' ? rawRule : null;
  await upsert(db, 'user_account_projection', ['user_id', 'sync_id'], {
    user_id: userId,
    sync_id: syncId,
    name: asStr(payload.name),
    account_type: asStr(payload.type),
    currency: asStr(payload.currency),
    initial_balance: asFloat(payload.initialBalance),
    note: asStr(payload.note),
    credit_limit: optFloat(payload.creditLimit),
    billing_day: optInt(payload.billingDay),
    payment_due_day: optInt(payload.paymentDueDay),
    billing_day_rule: rule,
    bank_name: asStr(payload.bankName),
    card_last_four: asStr(payload.cardLastFour),
    hidden: asBool(payload.hidden, false),
    exclude_from_total: asBool(payload.excludeFromTotal, false),
    source_change_id: sourceChangeId,
  });
}

async function upsertCategory(
  db: D1Database,
  opts: { userId: string; sourceChangeId: number; payload: JsonObj },
): Promise<void> {
  const { userId, sourceChangeId, payload } = opts;
  const syncId = asStr(payload.syncId);
  if (syncId === null) return;

  let parentName = asStr(payload.parentName);
  let parentSyncId = asStr(payload.parentSyncId);
  const kind = asStr(payload.kind);
  if (parentSyncId === null && parentName) {
    const rows = await db.prepare(
      `SELECT sync_id FROM user_category_projection
       WHERE user_id = ? AND name = ? AND kind = ? AND COALESCE(level, 1) = 1 AND sync_id != ?`,
    ).bind(userId, parentName, kind, syncId).all<{ sync_id: string }>();
    parentSyncId = rows.results.length === 1 ? rows.results[0].sync_id : null;
  }
  if (parentSyncId) {
    const parent = await db.prepare(
      `SELECT name FROM user_category_projection
       WHERE user_id = ? AND sync_id = ? AND kind = ? AND COALESCE(level, 1) = 1`,
    ).bind(userId, parentSyncId, kind).first<{ name: string | null }>();
    if (parent) parentName = parent.name;
  }

  const levelRaw = payload.level;
  const sortRaw = payload.sortOrder;
  await upsert(db, 'user_category_projection', ['user_id', 'sync_id'], {
    user_id: userId,
    sync_id: syncId,
    name: asStr(payload.name),
    kind,
    level: levelRaw !== null && levelRaw !== undefined ? asInt(levelRaw, 0) : null,
    sort_order: sortRaw !== null && sortRaw !== undefined ? asInt(sortRaw, 0) : null,
    icon: asStr(payload.icon),
    icon_type: asStr(payload.iconType),
    custom_icon_path: asStr(payload.customIconPath),
    icon_cloud_file_id: asStr(payload.iconCloudFileId),
    icon_cloud_sha256: asStr(payload.iconCloudSha256),
    parent_name: parentName,
    parent_sync_id: parentSyncId,
    source_change_id: sourceChangeId,
  });
}

async function upsertTag(
  db: D1Database,
  opts: { userId: string; sourceChangeId: number; payload: JsonObj },
): Promise<void> {
  const { userId, sourceChangeId, payload } = opts;
  const syncId = asStr(payload.syncId);
  if (syncId === null) return;
  await upsert(db, 'user_tag_projection', ['user_id', 'sync_id'], {
    user_id: userId,
    sync_id: syncId,
    name: asStr(payload.name),
    color: asStr(payload.color),
    source_change_id: sourceChangeId,
  });
}

async function upsertBudget(
  db: D1Database,
  opts: { ledgerId: string; userId: string; sourceChangeId: number; payload: JsonObj },
): Promise<void> {
  const { ledgerId, userId, sourceChangeId, payload } = opts;
  const syncId = asStr(payload.syncId);
  if (syncId === null) return;
  const startRaw = payload.startDay;
  await upsert(db, 'read_budget_projection', ['ledger_id', 'sync_id'], {
    ledger_id: ledgerId,
    sync_id: syncId,
    user_id: userId,
    budget_type: asStr(payload.type),
    category_sync_id: asStr(payload.categoryId),
    amount: payload.amount !== null && payload.amount !== undefined ? asFloat(payload.amount) : null,
    period: asStr(payload.period),
    start_day: startRaw !== null && startRaw !== undefined ? asInt(startRaw, 1) : null,
    enabled: asBool(payload.enabled, true),
    source_change_id: sourceChangeId,
  });
}

export async function rebuildProjectionFromSnapshot(
  db: D1Database,
  opts: {
    ledgerId: string;
    userId: string;
    snapshot: JsonObj;
    sourceChangeId: number;
  },
): Promise<void> {
  const { ledgerId, userId, snapshot, sourceChangeId } = opts;
  // _truncate_ledger: ledger-scoped projections only
  await db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ?').bind(ledgerId).run();
  await db.prepare('DELETE FROM read_budget_projection WHERE ledger_id = ?').bind(ledgerId).run();

  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  for (const item of items) {
    if (isPlainObject(item)) {
      await upsertTx(db, { ledgerId, userId, sourceChangeId, payload: item });
    }
  }
  const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
  // #180 / pre-0029 快照可能缺 excludeFromTotal：缺键时保留既有投影标记
  const existingExclude = new Map<string, boolean>();
  try {
    const existingRows = await db
      .prepare('SELECT sync_id, exclude_from_total FROM user_account_projection WHERE user_id = ?')
      .bind(userId).all<{ sync_id: string; exclude_from_total: number | null }>();
    for (const r of existingRows.results ?? []) {
      existingExclude.set(String(r.sync_id), Boolean(r.exclude_from_total));
    }
  } catch { /* 旧测试夹具无该列：按默认 false */ }
  for (const item of accounts) {
    if (!isPlainObject(item)) continue;
    let accountPayload: JsonObj = item;
    if (!('excludeFromTotal' in item)) {
      if ('exclude_from_total' in item) {
        accountPayload = { ...item, excludeFromTotal: item.exclude_from_total };
      } else {
        const sid = asStr(item.syncId);
        if (sid !== null && existingExclude.has(sid)) {
          accountPayload = { ...item, excludeFromTotal: existingExclude.get(sid) };
        }
      }
    }
    await upsertAccount(db, { userId, sourceChangeId, payload: accountPayload });
  }
  const categories = Array.isArray(snapshot.categories) ? snapshot.categories : [];
  for (const item of categories) {
    if (isPlainObject(item)) {
      await upsertCategory(db, {
        userId,
        sourceChangeId,
        payload: ensureMaterialCategoryIcon(item as Record<string, unknown>) as JsonObj,
      });
    }
  }
  const tags = Array.isArray(snapshot.tags) ? snapshot.tags : [];
  for (const item of tags) {
    if (isPlainObject(item)) {
      await upsertTag(db, { userId, sourceChangeId, payload: item });
    }
  }
  const budgets = Array.isArray(snapshot.budgets) ? snapshot.budgets : [];
  for (const item of budgets) {
    if (isPlainObject(item)) {
      await upsertBudget(db, { ledgerId, userId, sourceChangeId, payload: item });
    }
  }
}
