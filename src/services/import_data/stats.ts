/**
 * 导入统计 — 对齐原版 Python services/import_data/stats.py
 * 对照 target ledger 计算 dedup / new vs match
 */

import type { ParsedRow, ImportFieldMapping, ImportTransaction } from './schema';
import { categoryEntityKey } from './entities';
import {
  decimalAbs,
  decimalAdd,
  decimalFromNumber,
  decimalFromString,
  decimalSub,
  decimalToString,
  type DecimalVal,
} from './decimal';

export interface ImportStats {
  totalRows: number;
  newCount: number;
  duplicateCount: number;
  matchedCount: number;
  categoryCount: number;
  accountCount: number;
  tagCount: number;
}

export interface ExistingSets {
  txKeys: Set<string>;         // importDedupKey: type + amount + happened_at
  categoryNames: Set<string>;
  /** (name, kind) 维度，对齐上游 build_existing_sets.category_keys */
  categoryKeys: Set<string>;
  accountNames: Set<string>;
  tagNames: Set<string>;
}

export interface EntityDiffStats {
  accounts: { newNames: string[]; matchedNames: string[] };
  categories: { newNames: string[]; matchedNames: string[] };
  tags: { newNames: string[]; matchedNames: string[] };
}

/** 对齐上游 dedup_key=(tx_type, f"{amount}", happened_at.isoformat())：
 * 金额按数值归一（避免 JS/DB REAL 尾差），时间统一成 UTC ISO。 */
export function importDedupKey(
  txType: string,
  amount: unknown,
  happenedAt: unknown,
): string {
  const numeric = Number(amount);
  const amountKey = Number.isFinite(numeric) ? String(numeric) : String(amount ?? '');
  const rawTime = String(happenedAt ?? '').trim();
  let timeKey = rawTime;
  if (rawTime) {
    // 无时区的库内时间（如 SQLite 文本 'YYYY-MM-DD HH:mm:ss'）按 UTC 解释，
    // 与导入 transformer 的默认 UTC 归一口径一致。
    const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(rawTime);
    const parsed = new Date(naive ? `${rawTime.replace(' ', 'T')}Z` : rawTime);
    if (!Number.isNaN(parsed.getTime())) timeKey = parsed.toISOString();
  }
  return `${txType}\u0000${amountKey}\u0000${timeKey}`;
}

/** 对比目标账本已有实体，计算导入预览的新建/匹配名称（对齐上游
 * compute_stats 的账户/分类/标签维度：含 from/to 账户、分类父级、
 * 同 kind 维度与 auto tags）。 */
export function computeEntityDiffStats(
  txs: ImportTransaction[],
  existing: ExistingSets,
  autoTagNames: string[] = [],
): EntityDiffStats {
  const newAccounts = new Set<string>();
  const matchedAccounts = new Set<string>();
  const newCategories = new Set<string>();
  const matchedCategories = new Set<string>();
  const newTags = new Set<string>();
  const matchedTags = new Set<string>();

  for (const tx of txs) {
    for (const name of [tx.accountName, tx.fromAccountName, tx.toAccountName]) {
      if (!name) continue;
      if (existing.accountNames.has(name)) matchedAccounts.add(name);
      else newAccounts.add(name);
    }
    if (tx.txType !== 'transfer') {
      for (const name of [tx.categoryName, tx.parentCategoryName]) {
        if (!name) continue;
        const key = categoryEntityKey(name, tx.txType);
        if (existing.categoryKeys.has(key)) matchedCategories.add(name);
        else newCategories.add(name);
      }
    }
    for (const tag of tx.tagNames) {
      if (existing.tagNames.has(tag)) matchedTags.add(tag);
      else newTags.add(tag);
    }
  }
  for (const tag of autoTagNames) {
    if (existing.tagNames.has(tag)) matchedTags.add(tag);
    else newTags.add(tag);
  }

  return {
    accounts: { newNames: [...newAccounts].sort(), matchedNames: [...matchedAccounts].sort() },
    categories: { newNames: [...newCategories].sort(), matchedNames: [...matchedCategories].sort() },
    tags: { newNames: [...newTags].sort(), matchedNames: [...matchedTags].sort() },
  };
}

export async function buildExistingSets(
  db: D1Database,
  ledgerId: string,
): Promise<ExistingSets> {
  const ledger = await db
    .prepare('SELECT id, user_id FROM ledgers WHERE external_id = ?')
    .bind(ledgerId)
    .first<{ id: string; user_id: string }>();

  if (!ledger) {
    return {
      txKeys: new Set(), categoryNames: new Set(), categoryKeys: new Set(),
      accountNames: new Set(), tagNames: new Set(),
    };
  }

  const ownerId = ledger.user_id;
  const [txRows, catRows, acctRows, tagRows] = await Promise.all([
    db.prepare('SELECT tx_type, amount, happened_at FROM read_tx_projection WHERE ledger_id = ?').bind(ledger.id).all<{ tx_type: string; amount: number; happened_at: string }>(),
    db.prepare('SELECT name, kind FROM user_category_projection WHERE user_id = ?').bind(ownerId).all<{ name: string | null; kind: string | null }>(),
    db.prepare('SELECT name FROM user_account_projection WHERE user_id = ?').bind(ownerId).all<{ name: string | null }>(),
    db.prepare('SELECT name FROM user_tag_projection WHERE user_id = ?').bind(ownerId).all<{ name: string | null }>(),
  ]);

  const categoryNames = new Set<string>();
  const categoryKeys = new Set<string>();
  for (const row of catRows.results) {
    const name = String(row.name ?? '').trim();
    const kind = String(row.kind ?? '').trim();
    if (name) categoryNames.add(name);
    if (name && kind) categoryKeys.add(categoryEntityKey(name, kind));
  }

  return {
    txKeys: new Set(txRows.results.map(r => importDedupKey(r.tx_type, r.amount, r.happened_at))),
    categoryNames,
    categoryKeys,
    accountNames: new Set(acctRows.results.map(r => String(r.name ?? '').trim()).filter(Boolean)),
    tagNames: new Set(tagRows.results.map(r => String(r.name ?? '').trim()).filter(Boolean)),
  };
}

export interface ImportTypeStats {
  totalSignedAmount: string;
  timeRangeStart: string | null;
  timeRangeEnd: string | null;
  byType: {
    expense_count: number;
    expense_total: string;
    income_count: number;
    income_total: string;
    transfer_count: number;
  };
}

/** 对齐上游 compute_stats 的金额汇总（Decimal 精度/位数）与时间跨度。 */
export function computeImportTypeStats(txs: ImportTransaction[]): ImportTypeStats {
  const zero = (): DecimalVal => decimalFromString('0');
  let expenseTotal = zero();
  let incomeTotal = zero();
  let totalSigned = zero();
  let expenseCount = 0;
  let incomeCount = 0;
  let transferCount = 0;
  let timeMin: string | null = null;
  let timeMax: string | null = null;
  for (const tx of txs) {
    const amtText = tx.amountText
      ?? decimalToString(decimalAbs(decimalFromNumber(tx.amount)));
    const amt = decimalFromString(amtText);
    if (tx.txType === 'expense') {
      expenseCount++;
      expenseTotal = decimalAdd(expenseTotal, amt);
      totalSigned = decimalSub(totalSigned, amt);
    } else if (tx.txType === 'income') {
      incomeCount++;
      incomeTotal = decimalAdd(incomeTotal, amt);
      totalSigned = decimalAdd(totalSigned, amt);
    } else {
      transferCount++;
    }
    if (timeMin === null || tx.happenedAt < timeMin) timeMin = tx.happenedAt;
    if (timeMax === null || tx.happenedAt > timeMax) timeMax = tx.happenedAt;
  }
  return {
    totalSignedAmount: decimalToString(totalSigned),
    timeRangeStart: timeMin,
    timeRangeEnd: timeMax,
    byType: {
      expense_count: expenseCount,
      expense_total: decimalToString(expenseTotal),
      income_count: incomeCount,
      income_total: decimalToString(incomeTotal),
      transfer_count: transferCount,
    },
  };
}

export function computeStats(
  txs: ImportTransaction[],
  existing: ExistingSets,
  _rows: ParsedRow[],
  _mapping: ImportFieldMapping,
): ImportStats {
  let newCount = 0;
  let duplicateCount = 0;
  let matchedCount = 0;
  const catSet = new Set<string>();
  const acctSet = new Set<string>();
  const tagSet = new Set<string>();

  for (const tx of txs) {
    const key = importDedupKey(tx.txType, tx.amount, tx.happenedAt);
    if (existing.txKeys.has(key)) {
      duplicateCount++;
    } else {
      newCount++;
    }
    if (tx.categoryName && existing.categoryNames.has(tx.categoryName)) matchedCount++;
    if (tx.categoryName) catSet.add(tx.categoryName);
    if (tx.accountName) acctSet.add(tx.accountName);
    if (tx.fromAccountName) acctSet.add(tx.fromAccountName);
    if (tx.toAccountName) acctSet.add(tx.toAccountName);
    for (const t of tx.tagNames) tagSet.add(t);
  }

  return {
    totalRows: txs.length,
    newCount,
    duplicateCount,
    matchedCount,
    categoryCount: catSet.size,
    accountCount: acctSet.size,
    tagCount: tagSet.size,
  };
}
