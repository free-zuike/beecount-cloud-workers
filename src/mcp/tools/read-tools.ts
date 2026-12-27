/**
 * MCP 读工具（对齐原版 src/mcp/tools/read_tools.py + #133 扩展）。
 *
 * - list_transactions：修订绑定分页（签名游标，过滤条件变化/数据变化 → CURSOR_INVALIDATED）
 * - get_transaction：revision 字段 = source_change_id
 * - _serialize_tx：完整序列化契约（补回 UTC tzinfo）
 */
import { decodeCursor, encodeCursor, fingerprint, revision as calcRevision, parseDateBoundary } from '../query-context';
import { listLiveLedgers } from '../transaction-service';
import { pyFloat } from '../../lib/py-repr';
import { analyticsRange, bucketKey, computeAnomalyMonths } from '../../routes/workspace';
import {
  buildCategoryFilterSql,
  expandCategorySyncIds,
  loadOwnerHierarchies,
  resolveTxCategory,
} from '../../lib/category-hierarchy';
import type { McpContext, LedgerInfo, TxRow } from '../types';

/** 日期边界（对齐上游 date_boundary：裸日期含当天、无时区按 UTC；end 包尾） */
/**
 * 日期边界：优先调用方给的 time_zone，否则回落 Cloud 配置时区
 * （对齐上游 date_boundary 的 zone(None) = scheduler_timezone → cloud_timezone → UTC）
 */
function parseDateBoundaryLocal(
  value: string,
  timeZone: string | null,
  end = false,
  configuredTimeZone?: string | null,
): Date {
  return parseDateBoundary(value, { end, timeZone: timeZone ?? configuredTimeZone ?? undefined });
}

/**
 * 等价于 Python `datetime.replace(tzinfo=utc).isoformat()`：
 * 微秒为 0 时输出 `YYYY-MM-DDTHH:MM:SS+00:00`（不带小数点），否则 6 位微秒。
 */
export function pyIsoformat(value: string | number | Date): string {
  const d = new Date(value);
  const ms = d.getUTCMilliseconds();
  const base = d.toISOString().slice(0, 19);
  return ms === 0 ? `${base}+00:00` : `${base}.${String(ms).padStart(3, '0')}000+00:00`;
}

/** 输出字段标记为 Python float（MCP content 文本与 JSON 保留 `.0`）。 */
const pf = (v: unknown): unknown => (typeof v === 'number' ? pyFloat(v) : v);

/**
 * 等价 SQLAlchemy(SQLite) 读回 naive datetime 的 isoformat()：无时区后缀，微秒为 0 时省略
 * （上游裸 `r.created_at.isoformat()` 字段的格式）。
 */
export function pyIsoformatNaive(value: string | number | Date): string {
  const d = new Date(value);
  const ms = d.getUTCMilliseconds();
  const base = d.toISOString().slice(0, 19);
  return ms === 0 ? base : `${base}.${String(ms).padStart(3, '0')}000`;
}

/** 序列化交易行（对齐上游 _serialize_tx） */
export function serializeTx(row: TxRow, categoryName?: string | null): Record<string, unknown> {
  // 对齐原版：happened_at 用 dt.isoformat()。Python 在微秒为 0 时**不带**小数点，
  // 非 0 时输出 6 位微秒；JS 只有毫秒，所以补齐成 .SSS000。
  const happened = row.happened_at ? pyIsoformat(row.happened_at) : null;
  let tagIds: string[] = [];
  if (row.tag_sync_ids_json) {
    try { tagIds = JSON.parse(row.tag_sync_ids_json); } catch { tagIds = []; }
  }
  return {
    sync_id: row.sync_id,
    // 对齐原版：revision 就是 source_change_id，无值时为 null（不是 0）
    revision: row.source_change_id ?? null,
    tx_type: row.tx_type,
    amount: pf(Number(row.amount ?? 0)),
    happened_at: happened,
    note: row.note,
    category_name: categoryName ?? row.category_name,
    category_id: row.category_sync_id,
    account_name: row.account_name,
    account_id: row.account_sync_id,
    from_account_name: row.from_account_name,
    from_account_id: row.from_account_sync_id,
    to_account_name: row.to_account_name,
    to_account_id: row.to_account_sync_id,
    tags: row.tags_csv ?? '',
    tag_ids: tagIds,
    currency_code: row.currency_code,
    native_amount: pf(row.native_amount),
    exclude_from_stats: Boolean(row.exclude_from_stats),
    exclude_from_budget: Boolean(row.exclude_from_budget),
    created_by_user_id: row.created_by_user_id,
    last_edited_by_user_id: row.last_edited_by_user_id,
  };
}

/**
 * 解析单个作用域账本（对齐上游 _resolve_ledger）：
 * - 指定 ledger_id → 按 external_id 精确匹配；多个命中 → Ambiguous ledger identifier；无命中 → null
 * - 未指定 → 第一个未软删账本（created_at 升序）
 */
async function resolveLedger(c: McpContext, ledgerId?: string | null): Promise<LedgerInfo | null> {
  const live = await listLiveLedgers(c.db, c.userId, ledgerId ?? null);
  if (!ledgerId) return live[0] ?? null;
  if (live.length > 1) throw new Error('Ambiguous ledger identifier');
  return live[0] ?? null;
}

/** 当前用户可见账本列表（含共享成员，排除软删），对齐上游 list_ledgers 字段 */
export async function listLedgers(c: McpContext): Promise<Array<Record<string, unknown>>> {
  const ledgers = await listLiveLedgers(c.db, c.userId);
  // 对齐上游 list_ledgers：name/currency 原样（不回落），created_at 用 naive isoformat()
  return ledgers.map(l => ({
    id: l.external_id,
    name: l.name ?? null,
    currency: l.currency ?? null,
    month_start_day: l.month_start_day ?? null,
    owner_user_id: l.user_id,
    shared: l.user_id !== c.userId,
    created_at: l.created_at ? pyIsoformatNaive(String(l.created_at)) : null,
  }));
}

/** LIKE 通配符转义（对齐上游 _search_condition：\ % _ 都要转义） */
function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** 全文搜索条件：备注/分类/账户/标签名 + 标签 sync_id 关联（对齐上游 _search_condition） */
async function searchCondition(
  c: McpContext,
  text: string,
): Promise<{ sql: string; params: unknown[] }> {
  const pattern = `%${escapeLike(text)}%`;
  const columns = ['note', 'category_name', 'account_name', 'from_account_name', 'to_account_name', 'tags_csv'];
  const parts = columns.map(col => `${col} LIKE ? ESCAPE '\\'`);
  const params: unknown[] = columns.map(() => pattern);
  const tagRows = await c.db.prepare(
    'SELECT sync_id FROM user_tag_projection WHERE user_id = ? AND name LIKE ? ESCAPE \'\\\''
  ).bind(c.userId, pattern).all<{ sync_id: string }>();
  for (const t of tagRows.results) {
    parts.push(`tag_sync_ids_json LIKE ? ESCAPE '\\'`);
    params.push(`%"${t.sync_id}"%`);
  }
  return { sql: '(' + parts.join(' OR ') + ')', params };
}

export async function getActiveLedger(c: McpContext): Promise<Record<string, unknown> | null> {
  const live = await listLiveLedgers(c.db, c.userId);
  if (live.length === 0) return null;
  const l = live[0];
  // 对齐上游 get_active_ledger：currency 原样（不回落 CNY）
  return { id: l.external_id, name: l.name, currency: l.currency ?? null };
}

/**
 * 修订绑定分页（对齐上游 list_transactions）。
 * cursor 携带 {ledger_ids, user_global, revision, filters}，校验修订/过滤条件一致，
 * 否则 CURSOR_INVALIDATED。next_cursor 用最新 revision 签发（has_more=false 也保留）。
 */
export async function listTransactions(
  c: McpContext,
  opts: {
    ledger_id?: string | null;
    date_from?: string | null;
    date_to?: string | null;
    category?: string | null;
    account?: string | null;
    min_amount?: number | null;
    max_amount?: number | null;
    q?: string | null;
    limit?: number | null;
    cursor?: string | null;
    tx_type?: string | null;
    category_id?: string | null;
    category_ids?: string[] | null;
    include_children?: boolean | null;
    direct_only?: boolean | null;
    include_excluded?: boolean | null;
    account_id?: string | null;
    tag_id?: string | null;
    time_zone?: string | null;
  } = {},
): Promise<Record<string, unknown>> {
  const { db, userId, jwtSecret } = c;
  // 作用域：单个账本（对齐上游 _resolve_ledger；未指定 → 最早创建的未软删账本）
  const led = await resolveLedger(c, opts.ledger_id ?? null);
  if (!led) return { items: [], total: 0 };
  const timeZone = opts.time_zone ?? null;
  const includeChildren = opts.include_children ?? true;
  const directOnly = opts.direct_only ?? false;
  const includeExcluded = opts.include_excluded ?? true;

  const filters: Record<string, unknown> = {
    ledger: led.id,
    user: userId,
    date_from: opts.date_from ?? null,
    date_to: opts.date_to ?? null,
    category: opts.category ?? null,
    account: opts.account ?? null,
    min_amount: opts.min_amount ?? null,
    max_amount: opts.max_amount ?? null,
    q: opts.q ?? null,
    tx_type: opts.tx_type ?? null,
    category_id: opts.category_id ?? null,
    category_ids: opts.category_ids ?? null,
    include_children: includeChildren,
    direct_only: directOnly,
    include_excluded: includeExcluded,
    account_id: opts.account_id ?? null,
    tag_id: opts.tag_id ?? null,
    time_zone: timeZone,
  };
  const signature = fingerprint(filters);
  const currentRevision = await calcRevision(db, [led.id], led.user_id);
  const continuation = opts.cursor ? decodeCursor(opts.cursor, jwtSecret) : null;
  if (continuation && (continuation.filter !== signature || Number(continuation.revision) !== currentRevision)) {
    throw new Error('CURSOR_INVALIDATED: filters, permissions or data changed; restart the query');
  }

  let q = 'SELECT * FROM read_tx_projection WHERE ledger_id = ?';
  const p: unknown[] = [led.id];
  if (!includeExcluded) { q += ' AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)'; }
  // 日期边界按查询时区折算（对齐上游 date_boundary：裸日期含当天、包尾）
  if (opts.date_from) { q += ' AND happened_at >= ?'; p.push(parseDateBoundaryLocal(opts.date_from, timeZone, false, c.configuredTimeZone).toISOString()); }
  if (opts.date_to) { q += ' AND happened_at < ?'; p.push(parseDateBoundaryLocal(opts.date_to, timeZone, true, c.configuredTimeZone).toISOString()); }
  if (opts.tx_type) {
    if (!['income', 'expense', 'transfer'].includes(opts.tx_type)) throw new Error('Invalid tx_type');
    q += ' AND tx_type = ?'; p.push(opts.tx_type);
  }
  // #157：category_ids 优先；按 owner 分类树展开二级子分类（include_children 默认 true）
  const requestedCategoryIds = (opts.category_ids && opts.category_ids.length > 0)
    ? opts.category_ids
    : (opts.category_id ? [opts.category_id] : []);
  const needHierarchy = requestedCategoryIds.length > 0 || !!opts.category;
  const hierarchies = needHierarchy ? await loadOwnerHierarchies(db, [led.user_id]) : null;
  const ownerHierarchy = hierarchies?.get(led.user_id);
  if (requestedCategoryIds.length > 0) {
    const { matchedSyncIds, legacyPairs } = expandCategorySyncIds(
      ownerHierarchy ? [ownerHierarchy] : [],
      requestedCategoryIds,
      { includeChildren, directOnly },
    );
    const filter = buildCategoryFilterSql({
      syncIdCol: 'category_sync_id',
      nameCol: 'category_name',
      kindCol: 'category_kind',
      matchedSyncIds,
      legacyPairs,
    });
    q += ' AND ' + filter.sql;
    p.push(...filter.params);
  }
  if (opts.account_id) { q += ' AND (account_sync_id = ? OR from_account_sync_id = ? OR to_account_sync_id = ?)'; p.push(opts.account_id, opts.account_id, opts.account_id); }
  if (opts.tag_id) {
    q += ` AND tag_sync_ids_json LIKE ? ESCAPE '\\'`;
    p.push(`%"${opts.tag_id.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}"%`);
  }
  if (opts.category) {
    // 名称过滤同样展开层级；字典里无匹配时保留旧的精确名称匹配
    const matchedCats = ownerHierarchy
      ? (ownerHierarchy.byName.get(opts.category.trim()) ?? [])
        .filter((cat) => !opts.tx_type || cat.kind === opts.tx_type)
      : [];
    if (matchedCats.length > 0) {
      const { matchedSyncIds, legacyPairs } = expandCategorySyncIds(
        [ownerHierarchy!],
        matchedCats.map((cat) => cat.sync_id),
        { includeChildren, directOnly },
      );
      const filter = buildCategoryFilterSql({
        syncIdCol: 'category_sync_id',
        nameCol: 'category_name',
        kindCol: 'category_kind',
        matchedSyncIds,
        legacyPairs,
      });
      q += ' AND ' + filter.sql;
      p.push(...filter.params);
    } else {
      q += ' AND category_name = ?'; p.push(opts.category);
    }
  }
  if (opts.account) { q += ' AND (account_name = ? OR from_account_name = ? OR to_account_name = ?)'; p.push(opts.account, opts.account, opts.account); }
  if (opts.min_amount !== undefined && opts.min_amount !== null) { q += ' AND ABS(amount) >= ?'; p.push(opts.min_amount); }
  if (opts.max_amount !== undefined && opts.max_amount !== null) { q += ' AND ABS(amount) <= ?'; p.push(opts.max_amount); }
  if (opts.q && opts.q.trim()) {
    const cond = await searchCondition(c, opts.q.trim());
    q += ' AND ' + cond.sql;
    p.push(...cond.params);
  }
  const total = (await db.prepare(q.replace('SELECT *', 'SELECT COUNT(*) AS cnt')).bind(...p).first<{ cnt: number }>())?.cnt ?? 0;

  // 键集分页（对齐上游：happened_at DESC, sync_id DESC，游标携带 (time, id)）
  if (continuation && typeof continuation.time === 'string' && typeof continuation.id === 'string') {
    q += ' AND (happened_at < ? OR (happened_at = ? AND sync_id < ?))';
    p.push(continuation.time, continuation.time, continuation.id);
  }
  const pageSize = Math.max(1, Math.min(opts.limit ?? 50, 200));
  q += ' ORDER BY happened_at DESC, sync_id DESC LIMIT ?';
  p.push(pageSize + 1);
  const rows = await db.prepare(q).bind(...p).all<TxRow>();
  const more = rows.results.length > pageSize;
  const pageRows = rows.results.slice(0, pageSize);

  // 取数后再次核对修订：并发写入期间不返回看似有效的页（对齐上游）
  if ((await calcRevision(db, [led.id], led.user_id)) !== currentRevision) {
    throw new Error('CURSOR_INVALIDATED: data changed during query; restart');
  }
  const last = pageRows[pageRows.length - 1];
  const categoryNames = await loadCategoryNames(db, userId);
  return {
    ledger: led.name,
    ledger_id: led.external_id,
    currency: led.currency,
    revision: currentRevision,
    total,
    has_more: more,
    next_cursor: more && last
      ? encodeCursor({ filter: signature, revision: currentRevision, time: last.happened_at, id: last.sync_id }, jwtSecret)
      : null,
    items: pageRows.map(r => ({
      ...serializeTx(r, (r.category_name as string | null) ?? categoryNames.get(r.category_sync_id ?? '') ?? null),
      ledger_id: led.external_id,
      currency_code: r.currency_code ?? led.currency,
    })),
  };
}

async function loadCategoryNames(db: D1Database, userId: string): Promise<Map<string, string>> {
  const rows = await db.prepare('SELECT sync_id, name FROM user_category_projection WHERE user_id = ?').bind(userId).all<{ sync_id: string; name: string }>();
  return new Map(rows.results.map(r => [r.sync_id, r.name]));
}

/** 单笔交易（跨账本定位，revision = source_change_id） */
export async function getTransaction(
  c: McpContext,
  opts: { sync_id: string; ledger_id?: string | null },
): Promise<Record<string, unknown> | null> {
  const { db, userId } = c;
  const ledgers = opts.ledger_id
    ? await listLiveLedgers(db, userId, opts.ledger_id)
    : await listLiveLedgers(db, userId);
  if (ledgers.length === 0) return null;
  const placeholders = ledgers.map(() => '?').join(',');
  const rows = await db.prepare(
    `SELECT * FROM read_tx_projection WHERE ledger_id IN (${placeholders}) AND sync_id = ? LIMIT 3`
  ).bind(...ledgers.map(l => l.id), opts.sync_id).all<TxRow>();
  if (rows.results.length > 1) throw new Error('Ambiguous sync_id; specify ledger_id');
  if (rows.results.length === 0) return null;
  const tx = rows.results[0];
  const ledger = ledgers.find(l => l.id === tx.ledger_id) ?? null;
  const categoryName = await db.prepare(
    'SELECT name FROM user_category_projection WHERE user_id = ? AND sync_id = ?'
  ).bind(userId, tx.category_sync_id ?? '').first<{ name: string }>();
  const out = serializeTx(tx, (tx.category_name as string | null) ?? categoryName?.name ?? null);
  // 对齐上游：ledger 是账本名，另有 ledger_id 与币种回落
  out.ledger = ledger?.name ?? null;
  out.ledger_id = ledger?.external_id ?? null;
  out.currency_code = tx.currency_code ?? ledger?.currency ?? null;
  let attachments: unknown[] = [];
  if (tx.attachments_json) {
    try { attachments = JSON.parse(tx.attachments_json); } catch { attachments = []; }
  }
  out.attachments = attachments;
  return out;
}

/** 分类列表（共享账本按 owner 字典展示） */
export async function listCategories(
  c: McpContext,
  opts: { kind?: string | null; ledger_id?: string | null } = {},
): Promise<Array<Record<string, unknown>>> {
  const { db, userId } = c;
  let ownerId = userId;
  if (opts.ledger_id) {
    const ledgers = await listLiveLedgers(db, userId, opts.ledger_id);
    // 对齐上游 _dictionary_owner：解析不到 → Ledger not found；歧义 → Ambiguous ledger identifier
    if (ledgers.length === 0) throw new Error('Ledger not found');
    if (ledgers.length > 1) throw new Error('Ambiguous ledger identifier');
    ownerId = ledgers[0].user_id;
  }
  let q = 'SELECT * FROM user_category_projection WHERE user_id = ?';
  const p: unknown[] = [ownerId];
  if (opts.kind) { q += ' AND kind = ?'; p.push(opts.kind); }
  const rows = await db.prepare(q).bind(...p).all<Record<string, unknown>>();
  // 对齐上游：同 sync_id 去重 + 按 (kind, sort_order, name.lower()) 排序
  const seen = new Map<string, Record<string, unknown>>();
  for (const r of rows.results) {
    const key = String(r.sync_id ?? '');
    if (!seen.has(key)) seen.set(key, r);
  }
  return [...seen.values()]
    .sort((a, b) => String(a.kind ?? '').localeCompare(String(b.kind ?? ''))
      || Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0)
      || String(a.name ?? '').toLowerCase().localeCompare(String(b.name ?? '').toLowerCase()))
    .map(r => ({
      id: r.sync_id, name: r.name, kind: r.kind, level: r.level ?? null,
      parent_name: r.parent_name ?? null, parent_id: r.parent_sync_id ?? null,
      icon: r.icon ?? null,
    }));
}

/** 账户列表（共享账本按 owner 字典展示） */
export async function listAccounts(
  c: McpContext,
  opts: { account_type?: string | null; ledger_id?: string | null } = {},
): Promise<Array<Record<string, unknown>>> {
  const { db, userId } = c;
  let ownerId = userId;
  if (opts.ledger_id) {
    const ledgers = await listLiveLedgers(db, userId, opts.ledger_id);
    // 对齐上游 _dictionary_owner：解析不到 → Ledger not found；歧义 → Ambiguous ledger identifier
    if (ledgers.length === 0) throw new Error('Ledger not found');
    if (ledgers.length > 1) throw new Error('Ambiguous ledger identifier');
    ownerId = ledgers[0].user_id;
  }
  const isOwner = ownerId === userId;
  let q = 'SELECT * FROM user_account_projection WHERE user_id = ?';
  const p: unknown[] = [ownerId];
  if (opts.account_type) { q += ' AND account_type = ?'; p.push(opts.account_type); }
  if (!isOwner) {
    // 共享账本非 Owner 成员过滤隐藏/不计入总资产账户，并脱敏期初余额
    q += ' AND COALESCE(hidden, 0) = 0 AND exclude_from_total = 0';
  }
  const rows = await db.prepare(q).bind(...p).all<Record<string, unknown>>();
  // 对齐上游：同 sync_id 去重 + 按 name.lower() 排序 + 完整字段
  const seen = new Map<string, Record<string, unknown>>();
  for (const r of rows.results) {
    const key = String(r.sync_id ?? '');
    if (!seen.has(key)) seen.set(key, r);
  }
  return [...seen.values()]
    .sort((a, b) => {
      // Python str.lower() 排序按码点；不能用 localeCompare（中文会按拼音排）
      const x = String(a.name ?? '').toLowerCase();
      const y = String(b.name ?? '').toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    })
    .map(r => ({
      id: r.sync_id, name: r.name, account_type: r.account_type ?? null,
      currency: r.currency ?? null,
      initial_balance: pf(isOwner ? Number(r.initial_balance ?? 0) : 0.0),
      hidden: Boolean(r.hidden),
      exclude_from_total: Boolean(r.exclude_from_total),
      bank_name: r.bank_name ?? null,
      card_last_four: r.card_last_four ?? null,
      credit_limit: r.credit_limit === null || r.credit_limit === undefined ? null : pf(Number(r.credit_limit)),
      billing_day: r.billing_day ?? null, payment_due_day: r.payment_due_day ?? null,
      billing_day_rule: (r.billing_day_rule as string | null) ?? null,
    }));
}

/** 标签列表（共享账本按 owner 字典展示） */
export async function listTags(c: McpContext, opts: { ledger_id?: string | null } = {}): Promise<Array<Record<string, unknown>>> {
  const { db, userId } = c;
  let ownerId = userId;
  if (opts.ledger_id) {
    const ledgers = await listLiveLedgers(db, userId, opts.ledger_id);
    // 对齐上游 _dictionary_owner：解析不到 → Ledger not found；歧义 → Ambiguous ledger identifier
    if (ledgers.length === 0) throw new Error('Ledger not found');
    if (ledgers.length > 1) throw new Error('Ambiguous ledger identifier');
    ownerId = ledgers[0].user_id;
  }
  const rows = await db.prepare('SELECT * FROM user_tag_projection WHERE user_id = ?').bind(ownerId).all<Record<string, unknown>>();
  const seen = new Map<string, Record<string, unknown>>();
  for (const r of rows.results) {
    const key = String(r.sync_id ?? '');
    if (!seen.has(key)) seen.set(key, r);
  }
  return [...seen.values()]
    .sort((a, b) => {
      // Python str.lower() 排序按码点；不能用 localeCompare（中文会按拼音排）
      const x = String(a.name ?? '').toLowerCase();
      const y = String(b.name ?? '').toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    })
    .map(r => ({ id: r.sync_id, name: r.name, color: r.color ?? null }));
}

/**
 * 预算列表（对齐上游 list_budgets：走生产用量计算，含父分类展开与排除标记）。
 * 返回 spent / remaining / percent_used / exceeded / currency / id / ledger_id。
 */
export async function listBudgets(
  c: McpContext,
  opts: { ledger_id?: string | null } = {},
): Promise<Array<Record<string, unknown>>> {
  const { db } = c;
  const led = await resolveLedger(c, opts.ledger_id ?? null);
  if (!led) return [];

  // 周期窗口（对齐上游 _current_period_range / 读端 budgets/usage）
  const monthStartDay = Math.min(Math.max(led.month_start_day ?? 1, 1), 28);
  const now = new Date();
  const today = now.getUTCDate();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const periodStart = today >= monthStartDay
    ? new Date(Date.UTC(year, month, monthStartDay))
    : new Date(Date.UTC(year, month - 1, monthStartDay));
  const periodEnd = today >= monthStartDay
    ? new Date(Date.UTC(year, month + 1, monthStartDay))
    : new Date(Date.UTC(year, month, monthStartDay));
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const currentMonth = fmt(periodStart);
  const nextMonth = fmt(periodEnd);

  const rows = await db.prepare(
    'SELECT * FROM read_budget_projection WHERE ledger_id = ? ORDER BY budget_type, category_sync_id'
  ).bind(led.id).all<Record<string, unknown>>();

  // 脏数据去重：(type, category) 维度，sync_id 最大胜出；孤儿分类预算跳过
  const dedup = new Map<string, Record<string, unknown>>();
  for (const b of rows.results) {
    const btype = (b.budget_type as string) || 'total';
    if (btype === 'category' && !b.category_sync_id) continue;
    const key = `${btype}:${b.category_sync_id ?? ''}`;
    const cur = dedup.get(key);
    if (!cur || String(b.sync_id) > String(cur.sync_id)) dedup.set(key, b);
  }

  // 对齐上游（routers/read/ledgers.py）：分类名字典取**当前调用者**的字典
  const catRows = await db.prepare(
    'SELECT sync_id, name, parent_sync_id FROM user_category_projection WHERE user_id = ?'
  ).bind(c.userId).all<{ sync_id: string; name: string | null; parent_sync_id: string | null }>();
  const catName = new Map(catRows.results.map(r => [r.sync_id, (r.name ?? '').trim()]));
  const childrenOf = new Map<string, string[]>();
  for (const r of catRows.results) {
    if (!r.parent_sync_id) continue;
    const list = childrenOf.get(r.parent_sync_id) ?? [];
    list.push(r.sync_id);
    childrenOf.set(r.parent_sync_id, list);
  }

  const out: Array<Record<string, unknown>> = [];
  for (const b of dedup.values()) {
    const categoryId = (b.category_sync_id as string | null) ?? null;
    let categoryIds: string[] | null = null;
    if (categoryId) categoryIds = [categoryId, ...(childrenOf.get(categoryId) ?? [])];
    const amount = Number(b.amount ?? 0);
    let spent = 0;
    if (categoryIds) {
      const placeholders = categoryIds.map(() => '?').join(',');
      const row = await db.prepare(
        `SELECT COALESCE(SUM(COALESCE(native_amount, amount)), 0) AS total FROM read_tx_projection
         WHERE ledger_id = ? AND category_sync_id IN (${placeholders}) AND tx_type = 'expense'
           AND happened_at >= ? AND happened_at < ?
           AND exclude_from_budget = 0`
      ).bind(led.id, ...categoryIds, currentMonth, nextMonth).first<{ total: number }>();
      spent = Math.abs(Number(row?.total ?? 0));
    } else {
      const row = await db.prepare(
        `SELECT COALESCE(SUM(COALESCE(native_amount, amount)), 0) AS total FROM read_tx_projection
         WHERE ledger_id = ? AND tx_type = 'expense'
           AND happened_at >= ? AND happened_at < ?
           AND exclude_from_budget = 0`
      ).bind(led.id, currentMonth, nextMonth).first<{ total: number }>();
      spent = Math.abs(Number(row?.total ?? 0));
    }
    out.push({
      id: b.sync_id,
      type: (b.budget_type as string) || 'total',
      category_id: categoryId,
      category_name: categoryId ? catName.get(categoryId) ?? null : null,
      amount: pf(amount),
      period: (b.period as string) || 'monthly',
      start_day: (b.start_day as number) ?? 1,
      enabled: Boolean(b.enabled),
      ledger_id: led.external_id,
      // 对齐上游（routers/read/ledgers.py）：补 ledger_name 与 last_change_id
      ledger_name: led.name ?? null,
      last_change_id: b.last_change_id ?? null,
      currency: led.currency,
      spent: pf(spent),
      remaining: pf(Math.max(0, amount - spent)),
      percent_used: amount ? pf(Math.round((spent / amount) * 1000) / 10) : 0,
      exceeded: spent > amount,
    });
  }
  return out;
}

/** 账本统计 */
export async function getLedgerStats(
  c: McpContext,
  opts: { ledger_id?: string | null } = {},
): Promise<Record<string, unknown> | null> {
  const { db } = c;
  // 对齐上游：作用域为单个账本；字典计数按账本 owner（且 DISTINCT sync_id）
  const l = await resolveLedger(c, opts.ledger_id ?? null);
  if (!l) return null;
  const txCnt = (await db.prepare('SELECT COUNT(*) AS c FROM read_tx_projection WHERE ledger_id = ?').bind(l.id).first<{ c: number }>())?.c ?? 0;
  const catCnt = (await db.prepare('SELECT COUNT(DISTINCT sync_id) AS c FROM user_category_projection WHERE user_id = ?').bind(l.user_id).first<{ c: number }>())?.c ?? 0;
  const accCnt = (await db.prepare('SELECT COUNT(DISTINCT sync_id) AS c FROM user_account_projection WHERE user_id = ?').bind(l.user_id).first<{ c: number }>())?.c ?? 0;
  const tagCnt = (await db.prepare('SELECT COUNT(DISTINCT sync_id) AS c FROM user_tag_projection WHERE user_id = ?').bind(l.user_id).first<{ c: number }>())?.c ?? 0;
  const budCnt = (await db.prepare('SELECT COUNT(*) AS c FROM read_budget_projection WHERE ledger_id = ?').bind(l.id).first<{ c: number }>())?.c ?? 0;
  return {
    ledger: l.name,
    transaction_count: txCnt,
    category_count: catCnt,
    account_count: accCnt,
    tag_count: tagCnt,
    budget_count: budCnt,
  };
}

/**
 * 分析汇总（对齐上游 get_analytics_summary：复用生产 workspace_analytics 口径）。
 * - 校验 scope ∈ {month, year, all}、tz_offset_minutes ∈ [-720, 840]
 * - 金额口径 native_amount ?? amount；exclude_from_stats=True 不计入（NULL 视为不计入）
 * - 返回 ledger/ledger_id/currency/scope/period/income/expense/balance/transaction_count
 *   /top_categories(10)/series/anomaly_months/range/calculation
 */
export async function getAnalyticsSummary(
  c: McpContext,
  opts: {
    scope?: string | null;
    period?: string | null;
    ledger_id?: string | null;
    tz_offset_minutes?: number | null;
  } = {},
): Promise<Record<string, unknown>> {
  const { db } = c;
  const scope = opts.scope ?? 'month';
  if (!['month', 'year', 'all'].includes(scope)) throw new Error('scope must be month, year or all');
  const tzOffset = Number(opts.tz_offset_minutes ?? 0);
  if (!Number.isFinite(tzOffset) || tzOffset < -720 || tzOffset > 840) throw new Error('Invalid timezone offset');

  const led = await resolveLedger(c, opts.ledger_id ?? null);
  if (!led) return {};
  const monthStartDay = Math.min(Math.max(led.month_start_day ?? 1, 1), 28);
  const { startAt, endAt, normalizedPeriod } = analyticsRange(scope, opts.period ?? null, tzOffset, monthStartDay);

  let q = `SELECT tx_type, COALESCE(native_amount, amount) AS amount, happened_at,
                  ledger_id, category_sync_id, category_name, category_kind
           FROM read_tx_projection WHERE ledger_id = ? AND exclude_from_stats = 0`;
  const p: unknown[] = [led.id];
  if (startAt) { q += ' AND happened_at >= ?'; p.push(startAt); }
  if (endAt) { q += ' AND happened_at < ?'; p.push(endAt); }
  const rows = await db.prepare(q).bind(...p).all<{
    tx_type: string; amount: number; happened_at: string; ledger_id: string;
    category_sync_id: string | null; category_name: string | null; category_kind: string | null;
  }>();
  // #157：按账本 owner 分类树把 L2 子分类汇总到 L1（对齐上游 workspace_analytics）
  const hierarchies = await loadOwnerHierarchies(db, [led.user_id]);
  const hierarchy = hierarchies.get(led.user_id);
  interface SummarySubRank { category_id: string | null; category_name: string; total: number; tx_count: number }
  interface SummaryCategoryBucket {
    category_id: string | null; category_name: string; total: number; tx_count: number;
    direct_total: number; direct_tx_count: number; subs: Map<string, SummarySubRank>; kind: string;
  }
  const categoryBuckets = new Map<string, SummaryCategoryBucket>();

  let transactionCount = 0;
  let income = 0;
  let expense = 0;
  const seriesMap = new Map<string, { expense: number; income: number }>();
  const categoryByBucket: Record<string, Record<string, number>> = {};
  for (const r of rows.results) {
    if (!r.happened_at) continue;
    const amt = Number(r.amount ?? 0);
    transactionCount += 1;
    const bucket = bucketKey(scope, r.happened_at, tzOffset, monthStartDay);
    const slot = seriesMap.get(bucket) ?? { expense: 0, income: 0 };
    if (r.tx_type === 'income') {
      income += amt; slot.income += amt;
    } else if (r.tx_type === 'expense') {
      expense += amt; slot.expense += amt;
    } else {
      seriesMap.set(bucket, slot);
      continue;
    }
    seriesMap.set(bucket, slot);

    const { category: resolvedCat, parent: resolvedParent } = resolveTxCategory(hierarchy, {
      categorySyncId: r.category_sync_id,
      categoryName: r.category_name,
      categoryKind: r.category_kind || r.tx_type,
    });
    let topId: string | null;
    let topName: string;
    let isChild = false;
    let childId: string | null = null;
    let childName = '';
    if (resolvedParent && resolvedCat) {
      topId = resolvedParent.sync_id;
      topName = (resolvedParent.name ?? '').trim() || 'Uncategorized';
      isChild = true;
      childId = resolvedCat.sync_id;
      childName = (resolvedCat.name ?? '').trim() || 'Uncategorized';
    } else if (resolvedCat) {
      topId = resolvedCat.sync_id;
      topName = (resolvedCat.name ?? '').trim() || 'Uncategorized';
    } else {
      topId = (r.category_sync_id ?? '').trim() || null;
      topName = (r.category_name ?? '').trim() || 'Uncategorized';
    }
    const groupKey = `${r.tx_type}\u0000${topId ?? `name:${topName}`}`;
    let bucketSlot = categoryBuckets.get(groupKey);
    if (!bucketSlot) {
      bucketSlot = {
        category_id: topId, category_name: topName, total: 0, tx_count: 0,
        direct_total: 0, direct_tx_count: 0, subs: new Map(), kind: r.tx_type,
      };
      categoryBuckets.set(groupKey, bucketSlot);
    }
    bucketSlot.total += amt;
    bucketSlot.tx_count += 1;
    if (isChild) {
      const subKey = childId ?? `name:${childName}`;
      let sub = bucketSlot.subs.get(subKey);
      if (!sub) {
        sub = { category_id: childId, category_name: childName, total: 0, tx_count: 0 };
        bucketSlot.subs.set(subKey, sub);
      }
      sub.total += amt;
      sub.tx_count += 1;
    } else {
      bucketSlot.direct_total += amt;
      bucketSlot.direct_tx_count += 1;
    }
    if (r.tx_type === 'expense') {
      const bucketCat = categoryByBucket[bucket] ?? {};
      bucketCat[topName] = (bucketCat[topName] ?? 0) + amt;
      categoryByBucket[bucket] = bucketCat;
    }
  }

  const series = [...seriesMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, slot]) => ({ bucket, expense: slot.expense, income: slot.income, balance: slot.income - slot.expense }));
  const codePointCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const topCategories = [...categoryBuckets.values()]
    .filter((b) => b.kind === 'expense' && b.total > 0)
    .sort((a, b) => b.total - a.total || codePointCompare(a.category_name, b.category_name))
    .slice(0, 10)
    .map((b) => ({
      category_id: b.category_id,
      name: b.category_name,
      total: pf(b.total),
      tx_count: b.tx_count,
      direct_total: pf(b.direct_total),
      direct_tx_count: b.direct_tx_count,
      sub_categories: [...b.subs.values()]
        .filter((sub) => sub.total > 0)
        .sort((x, y) => y.total - x.total || codePointCompare(x.category_name, y.category_name))
        .map((sub) => ({ ...sub, total: pf(sub.total) })),
    }));
  // 异常月份归因仅 scope=year（对齐上游：month 只有 1 个 bucket，all 跨年抖动大）
  const anomalyMonths = scope === 'year' ? computeAnomalyMonths(series, categoryByBucket) : [];

  return {
    ledger: led.name,
    ledger_id: led.external_id,
    currency: led.currency,
    scope,
    period: normalizedPeriod,
    income: pf(income),
    expense: pf(expense),
    balance: pf(income - expense),
    transaction_count: transactionCount,
    top_categories: topCategories,
    series: series.map((row) => ({ ...row, expense: pf(row.expense), income: pf(row.income), balance: pf(row.balance) })),
    anomaly_months: anomalyMonths,
    range: {
      scope,
      metric: 'expense',
      period: normalizedPeriod,
      // 对齐上游 workspace：range 用 Z 结尾、秒精度（golden 实测
      // start_at=2026-05-01T00:00:00Z / end_at=2026-05-31T23:59:59Z），end_at 取末尾前一秒
      start_at: startAt ? `${new Date(startAt).toISOString().slice(0, 19)}Z` : null,
      end_at: endAt ? `${new Date(new Date(endAt).getTime() - 1000).toISOString().slice(0, 19)}Z` : null,
    },
    calculation: {
      currency: 'ledger base; native_amount falls back to amount',
      exclude_from_stats: true,
      month_start_day: monthStartDay,
      tz_offset_minutes: tzOffset,
      refund_policy: 'income and expense stay separate; no inferred refund pairing',
    },
  };
}

/** 全文搜索（note/分类/账户名模糊匹配） */
export async function search(
  c: McpContext,
  opts: { q: string; limit?: number | null },
): Promise<Array<Record<string, unknown>>> {
  const { db, userId } = c;
  // 对齐上游：空查询直接返回 []（不要退化成"最近 N 笔"）
  if (!opts.q || !opts.q.trim()) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const ledgers = await listLiveLedgers(db, userId);
  if (ledgers.length === 0) return [];
  const placeholders = ledgers.map(() => '?').join(',');
  const cond = await searchCondition(c, opts.q.trim());
  const rows = await db.prepare(
    `SELECT * FROM read_tx_projection
     WHERE ledger_id IN (${placeholders}) AND ${cond.sql}
     ORDER BY happened_at DESC, sync_id DESC LIMIT ?`
  ).bind(...ledgers.map(l => l.id), ...cond.params, limit).all<TxRow>();
  const categoryNames = await loadCategoryNames(db, userId);
  // 对齐上游：优先用行内存储的 category_name（跨账本/字典不在调用方名下时也不丢）
  return rows.results.map(r => serializeTx(
    r,
    (r.category_name as string | null) ?? categoryNames.get(r.category_sync_id ?? '') ?? null,
  ));
}



