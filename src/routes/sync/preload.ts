/**
 * push 投影应用的批量预载：现有交易行 / 分类字典 / 账户名索引 / 标签名索引。
 */
import { UUID_RE, isUserGlobalType } from './shared';

export async function preloadUserGlobalProjections(
  db: D1Database,
  userId: string,
  changes: Array<{ entity_type: string; entity_sync_id: string }>,
): Promise<Map<string, Map<string, any>>> {
  const result = new Map<string, Map<string, any>>();
  const byType = new Map<string, string[]>();
  for (const ch of changes) {
    if (!byType.has(ch.entity_type)) byType.set(ch.entity_type, []);
    const list = byType.get(ch.entity_type)!;
    if (!list.includes(ch.entity_sync_id)) list.push(ch.entity_sync_id);
  }
  for (const [type, syncIds] of byType.entries()) {
    const table = type === 'category' ? 'user_category_projection'
      : type === 'account' ? 'user_account_projection'
      : type === 'tag' ? 'user_tag_projection'
      : null;
    if (!table) continue;
    const typeMap = new Map<string, any>();
    for (let i = 0; i < syncIds.length; i += 90) {
      const chunkIds = syncIds.slice(i, i + 90);
      const placeholders = chunkIds.map(() => '?').join(',');
      const rows = await db.prepare(
        `SELECT * FROM ${table} WHERE user_id = ? AND sync_id IN (${placeholders})`
      ).bind(userId, ...chunkIds).all<any>();
      for (const r of rows.results) typeMap.set(r.sync_id, r);
    }
    result.set(type, typeMap);
  }
  return result;
}

/** push 单次 flush 的批量预载上下文：把逐变更 SELECT 收敛为按批查询（免费档 50 次/请求预算）。 */
export type PushApplyContext = {
  userGlobal: Map<string, Map<string, any>>;
  categories?: Map<string, any>;
  accountNames?: Map<string, string[]>;
  tagNames?: Map<string, string>;
  existingTx: Map<string, Map<string, any>>;
  batchCollector: any[];
  /** 投影批量写入完成后执行的附件 GC 等副作用（避免批内旧投影行误判“仍被引用”）。 */
  afterFlush: Array<() => Promise<void>>;
};

/** 预载一次 push flush 所需的全部读数据；调用方随后把写入收集到 ctx.batchCollector。 */
export async function preloadPushApplyContext(
  db: D1Database,
  userId: string,
  entries: Array<{
    change: { entity_type: string; entity_sync_id: string; action: string; payload: Record<string, unknown> };
    ledgerId?: string | null;
  }>,
): Promise<PushApplyContext> {
  const userGlobalChanges = entries
    .filter((e) => isUserGlobalType(e.change.entity_type))
    .map((e) => ({ entity_type: e.change.entity_type, entity_sync_id: e.change.entity_sync_id }));
  const userGlobal = userGlobalChanges.length > 0
    ? await preloadUserGlobalProjections(db, userId, userGlobalChanges)
    : new Map<string, Map<string, any>>();

  const existingTx = new Map<string, Map<string, any>>();
  const txByLedger = new Map<string, string[]>();
  const tagIdSet = new Set<string>();
  let needAccountNames = false;
  let needCategories = false;

  for (const e of entries) {
    const p = e.change.payload as Record<string, any>;
    if (e.change.entity_type === 'category') {
      needCategories = true;
      continue;
    }
    if (e.change.entity_type !== 'transaction' || !e.ledgerId) continue;
    const list = txByLedger.get(e.ledgerId) ?? [];
    list.push(e.change.entity_sync_id);
    txByLedger.set(e.ledgerId, list);
    const tags = typeof p.tags === 'string'
      ? p.tags.split(',').map((t: string) => t.trim())
      : (Array.isArray(p.tags) ? p.tags.map((t: unknown) => String(t).trim()) : []);
    for (const t of tags) if (UUID_RE.test(t)) tagIdSet.add(t);
    if (Array.isArray(p.tagIds)) {
      for (const id of p.tagIds) if (typeof id === 'string' && UUID_RE.test(id)) tagIdSet.add(id);
    }
    if ((!p.accountId && p.accountName) || (!p.fromAccountId && p.fromAccountName) || (!p.toAccountId && p.toAccountName)) {
      needAccountNames = true;
    }
  }

  // 交易现有投影行（upsert merge / delete 附件收集都依赖它）
  for (const [ledgerId, ids] of txByLedger) {
    const map = new Map<string, any>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 80) {
      const chunk = unique.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const rows = await db.prepare(
        `SELECT sync_id, tx_type, amount, happened_at, note, category_sync_id, category_name, category_kind,
          account_sync_id, account_name, from_account_sync_id, from_account_name,
          to_account_sync_id, to_account_name, tags_csv, tag_sync_ids_json, attachments_json,
          tx_index, created_by_user_id, last_edited_by_user_id,
          exclude_from_stats, exclude_from_budget, currency_code, native_amount,
          pending_attachment_gc_json, attachment_gc_after
         FROM read_tx_projection WHERE ledger_id = ? AND sync_id IN (${ph})`
      ).bind(ledgerId, ...chunk).all<Record<string, unknown>>();
      for (const r of rows.results) map.set(r.sync_id as string, r);
    }
    existingTx.set(ledgerId, map);
  }

  let accountNames: Map<string, string[]> | undefined;
  if (needAccountNames) {
    accountNames = new Map();
    const rows = await db.prepare('SELECT sync_id, name FROM user_account_projection WHERE user_id = ?')
      .bind(userId).all<{ sync_id: string; name: string | null }>();
    for (const r of rows.results) {
      if (!r.name) continue;
      const list = accountNames.get(r.name) ?? [];
      list.push(r.sync_id);
      accountNames.set(r.name, list);
    }
  }

  let tagNames: Map<string, string> | undefined;
  if (tagIdSet.size > 0) {
    tagNames = new Map();
    const ids = [...tagIdSet];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const ph = chunk.map(() => '?').join(',');
      const rows = await db.prepare(`SELECT sync_id, name FROM user_tag_projection WHERE sync_id IN (${ph})`)
        .bind(...chunk).all<{ sync_id: string; name: string | null }>();
      for (const r of rows.results) tagNames.set(r.sync_id, r.name ?? '');
    }
  }

  let categories: Map<string, any> | undefined;
  if (needCategories) {
    categories = new Map();
    const rows = await db.prepare('SELECT * FROM user_category_projection WHERE user_id = ?')
      .bind(userId).all<any>();
    for (const r of rows.results) categories.set(r.sync_id, r);
  }

  return { userGlobal, categories, accountNames, tagNames, existingTx, batchCollector: [], afterFlush: [] };
}

/** 内存版父级解析（谓词与 SQL 版逐条一致），整批分类变更共用一份字典。 */
export function resolveCategoryParentInMemory(
  dict: Map<string, any>,
  selfSyncId: string,
  mergedKind: string | null,
  parentSyncId: string | null,
  parentName: string | null,
  hasParentSyncIdKey: boolean,
  hasParentNameKey: boolean,
): { parentSyncId: string | null; parentName: string | null } {
  let finalId = parentSyncId;
  let finalName = parentName;
  const lookupByName = !!finalName && ((!hasParentSyncIdKey && hasParentNameKey) || finalId === null);
  if (lookupByName) {
    let match: any = null;
    let count = 0;
    for (const row of dict.values()) {
      if (row.sync_id === selfSyncId) continue;
      if (row.name !== finalName || row.kind !== mergedKind) continue;
      if (!(row.level === null || row.level === undefined || row.level === 1)) continue;
      if (row.parent_sync_id !== null && row.parent_sync_id !== undefined) continue;
      if (row.parent_name !== null && row.parent_name !== undefined) continue;
      count++;
      match = row;
      if (count > 1) break;
    }
    if (count === 1) finalId = match.sync_id;
  }
  if (finalId) {
    const row = dict.get(finalId);
    if (row && row.kind === mergedKind && (row.level === null || row.level === undefined || row.level === 1)) {
      finalName = row.name ?? null;
    }
  }
  return { parentSyncId: finalId, parentName: finalName };
}
