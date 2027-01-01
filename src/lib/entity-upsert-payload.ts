/**
 * 从 user-global / 账本级投影行构造「协议形状」的 upsert payload。
 *
 * 键集与 src/routes/sync/snapshot.ts 全量快照的 item 形状一致（设备端按同一套 camelCase 键
 * 应用变更）。任何写 sync_changes 的服务端流程都必须用这些构造器：直接把 snake_case 投影行
 * 当 payload 写入，设备端读不到 type / happenedAt / categoryId 等字段，会把交易覆盖成默认值
 * （#B5 事故同类）。交易的构造器见 tx-upsert-payload.ts（buildTxUpsertPayload）。
 */

type Row = Record<string, unknown>;
const has = (v: unknown): boolean => v !== null && v !== undefined;

export function buildAccountUpsertPayload(r: Row): Row {
  const p: Row = { syncId: r.sync_id, name: (r.name as string) || '' };
  if (r.account_type) p.type = r.account_type;
  if (r.currency) p.currency = r.currency;
  if (has(r.initial_balance)) p.initialBalance = r.initial_balance;
  if (r.note) p.note = r.note;
  if (has(r.credit_limit)) p.creditLimit = r.credit_limit;
  if (has(r.billing_day)) p.billingDay = r.billing_day;
  if (has(r.payment_due_day)) p.paymentDueDay = r.payment_due_day;
  if (has(r.billing_day_rule)) p.billingDayRule = r.billing_day_rule;
  if (r.bank_name) p.bankName = r.bank_name;
  if (r.card_last_four) p.cardLastFour = r.card_last_four;
  p.hidden = Boolean(r.hidden);
  p.excludeFromTotal = Boolean(r.exclude_from_total);
  return p;
}

export function buildCategoryUpsertPayload(r: Row): Row {
  const p: Row = { syncId: r.sync_id, name: (r.name as string) || '' };
  if (r.kind) p.kind = r.kind;
  if (has(r.level)) p.level = r.level;
  if (has(r.sort_order)) p.sortOrder = r.sort_order;
  if (r.icon) p.icon = r.icon;
  if (r.icon_type) p.iconType = r.icon_type;
  if (r.custom_icon_path) p.customIconPath = r.custom_icon_path;
  if (r.icon_cloud_file_id) p.iconCloudFileId = r.icon_cloud_file_id;
  if (r.icon_cloud_sha256) p.iconCloudSha256 = r.icon_cloud_sha256;
  if (r.parent_name) p.parentName = r.parent_name;
  if (r.parent_sync_id) p.parentSyncId = r.parent_sync_id;
  return p;
}

export function buildTagUpsertPayload(r: Row): Row {
  const p: Row = { syncId: r.sync_id, name: (r.name as string) || '' };
  if (r.color) p.color = r.color;
  return p;
}

export function buildBudgetUpsertPayload(r: Row): Row {
  const p: Row = { syncId: r.sync_id };
  if (r.budget_type) p.type = r.budget_type;
  if (r.category_sync_id) p.categoryId = r.category_sync_id;
  if (has(r.amount)) p.amount = r.amount;
  if (r.period) p.period = r.period;
  if (has(r.start_day)) p.startDay = r.start_day;
  p.enabled = Boolean(r.enabled);
  return p;
}

/** 对齐 write.ts 汇率覆盖 upsert payload（rate 以字符串承载） */
export function buildExchangeRateUpsertPayload(r: Row, now: string): Row {
  return {
    syncId: r.sync_id,
    baseCurrency: r.base_currency,
    quoteCurrency: r.quote_currency,
    rate: String(r.rate ?? ''),
    updatedAt: (r.updated_at as string) || now,
  };
}
