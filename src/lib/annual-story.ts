/**
 * 年度报告聚合（对齐原版 src/annual_story.py）。
 *
 * 只接收投影行，不返回任何原始交易字段；所有金额按账本币种最小单位整数计算，
 * 汇总结果必须通过内部交叉核对，否则统一按非法数据拒绝。
 */
import { wallTimeToUtc } from '../mcp/query-context';
import { resolveTxCategory, type OwnerCategoryHierarchy } from './category-hierarchy';

export class AnnualStoryProblem extends Error {}
export class AnnualStoryEmptyYear extends AnnualStoryProblem {}

export interface AnnualStoryTxRow {
  tx_type: string;
  amount: unknown;
  native_amount?: unknown;
  currency_code?: string | null;
  happened_at: string | number | Date;
  category_id?: string | null;
  category_sync_id?: string | null;
  category_name?: string | null;
  category_kind?: string | null;
  exclude_from_stats?: unknown;
}

export interface AnnualStoryLedger {
  currency?: string | null;
  month_start_day?: number | null;
}

interface LocalParts { y: number; m: number; d: number; h: number; mi: number; s: number; ms: number }

const pad2 = (n: number): string => String(n).padStart(2, '0');
const pad4 = (n: number): string => String(n).padStart(4, '0');

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function localParts(ms: number, zone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  let h = get('hour');
  if (h === 24) h = 0;
  return {
    y: get('year'), m: get('month'), d: get('day'),
    h, mi: get('minute'), s: get('second'),
    ms: ((ms % 1000) + 1000) % 1000,
  };
}

function wallMs(p: LocalParts, zone: string): number {
  const wall = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s, p.ms);
  const d = wallTimeToUtc(new Date(wall), zone);
  return d.getTime();
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dateOrdinal(p: LocalParts): number {
  return Math.floor(Date.UTC(p.y, p.m - 1, p.d) / 86400000);
}

export interface AnnualStoryBounds {
  prevStartMs: number;
  prevCutoffMs: number;
  startMs: number;
  cutoffMs: number;
  stopMs: number;
  startParts: LocalParts;
  cutoffParts: LocalParts;
  stopParts: LocalParts;
  fullYear: boolean;
}

export function annualStoryBounds(
  year: number,
  startDay: number,
  zone: string,
  nowMs: number,
): AnnualStoryBounds {
  if (!Number.isInteger(startDay) || startDay < 1 || startDay > 28 || !(year > 1900 && year < 9998)) {
    throw new AnnualStoryProblem('bounds');
  }
  const startParts: LocalParts = { y: year, m: 1, d: startDay, h: 0, mi: 0, s: 0, ms: 0 };
  const stopParts: LocalParts = { y: year + 1, m: 1, d: startDay, h: 0, mi: 0, s: 0, ms: 0 };
  const startMs = wallMs(startParts, zone);
  const stopMs = wallMs(stopParts, zone);
  const cutoffMs = Math.min(stopMs, nowMs);
  if (cutoffMs <= startMs) throw new AnnualStoryEmptyYear();
  const prevStartParts: LocalParts = { y: year - 1, m: 1, d: startDay, h: 0, mi: 0, s: 0, ms: 0 };
  const prevStartMs = wallMs(prevStartParts, zone);
  const cp = localParts(cutoffMs, zone);
  const last = daysInMonth(cp.y - 1, cp.m);
  const prevCutoffParts: LocalParts = {
    y: cp.y - 1, m: cp.m, d: Math.min(cp.d, last),
    h: cp.h, mi: cp.mi, s: cp.s, ms: cp.ms,
  };
  const prevCutoffMs = wallMs(prevCutoffParts, zone);
  return {
    prevStartMs,
    prevCutoffMs,
    startMs,
    cutoffMs,
    stopMs,
    startParts,
    cutoffParts: cp,
    stopParts,
    fullYear: cutoffMs === stopMs,
  };
}

export function parseProjectionDateMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d/.test(s)) s = s.replace(' ', 'T');
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) s += 'Z';
  const ms = new Date(s).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function parseFraction(raw: unknown): string {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new AnnualStoryProblem('amount');
    return String(raw);
  }
  if (typeof raw === 'bigint') return raw.toString();
  return String(raw).trim();
}

function moneyMinor(raw: unknown, digits: number): bigint {
  const text = parseFraction(raw);
  const m = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) throw new AnnualStoryProblem('amount');
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0 || num > 1e15) throw new AnnualStoryProblem('amount');
  const negative = m[1] === '-';
  if (negative && num !== 0) throw new AnnualStoryProblem('amount');
  const intPart = m[2];
  const frac = m[3] ?? '';
  const exp = Number(m[4] ?? '0');
  const rawDigits = intPart + frac;
  const decimalPos = intPart.length + exp;
  const k = digits + decimalPos - rawDigits.length;
  if (k >= 0) {
    return BigInt(rawDigits) * (10n ** BigInt(k));
  }
  const drop = -k;
  const padded = rawDigits.padStart(drop + 1, '0');
  const cut = padded.length - drop;
  let q = BigInt(padded.slice(0, cut) || '0');
  if (padded[cut] >= '5') q += 1n;
  return q;
}

function printableLabel(text: unknown): string {
  const raw = String(text ?? '');
  let clean = '';
  for (const ch of Array.from(raw)) {
    // Python str.isprintable(): 非 ASCII 空格之外的分隔符与所有 C* 类字符不可打印。
    if (ch === ' ' || !/[\p{C}\p{Z}]/u.test(ch)) clean += ch;
  }
  clean = clean.trim();
  return Array.from(clean).slice(0, 16).join('') || '未分类';
}

const CURRENCY_DIGITS = (currency: string): number => {
  const zero = new Set('BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF'.split(' '));
  const three = new Set('BHD IQD JOD KWD LYD OMR TND'.split(' '));
  if (zero.has(currency)) return 0;
  if (three.has(currency)) return 3;
  if (currency === 'CLF' || currency === 'UYW') return 4;
  return 2;
};

export interface AnnualStoryResult {
  payload: Record<string, unknown>;
  stats: Record<string, number>;
}

export function rollupAnnualStory(
  rows: Iterable<AnnualStoryTxRow>,
  ledger: AnnualStoryLedger,
  categories: Record<string, string>,
  year: number,
  zone: string,
  nowMs: number,
  source: string,
  preloadedBounds?: AnnualStoryBounds,
): AnnualStoryResult {
  const firstDay = Number(ledger.month_start_day || 1);
  const currency = String(ledger.currency ?? '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new AnnualStoryProblem('currency');
  const digits = CURRENCY_DIGITS(currency);
  const scale = 10 ** digits;
  const b = preloadedBounds ?? annualStoryBounds(year, firstDay, zone, nowMs);
  const { prevStartMs, prevCutoffMs, startMs, cutoffMs, startParts, stopParts } = b;
  const dailyLen = dateOrdinal(stopParts) - dateOrdinal(startParts);
  const totals: Array<[bigint, bigint]> = Array.from({ length: 12 }, () => [0n, 0n]);
  let priorIncome = 0n;
  let priorExpense = 0n;
  let priorCount = 0;
  const monthlyDays = new Array<number>(12).fill(0);
  const daily = new Array<number>(dailyLen).fill(0);
  const clock = new Array<number>(24).fill(0);
  const groups = new Map<string, [bigint, number]>();
  const stats: Record<string, number> = {
    fetched: 0, excluded: 0, out_of_range: 0,
    missing: 0, missing_prior: 0, income: 0, expense: 0,
  };

  for (const row of rows) {
    stats.fetched += 1;
    const kind = row.tx_type;
    if ((kind !== 'income' && kind !== 'expense') || Boolean(row.exclude_from_stats)) {
      stats.excluded += 1;
      continue;
    }
    const atMs = parseProjectionDateMs(row.happened_at);
    if (atMs === null) throw new AnnualStoryProblem('date');
    const earlier = atMs >= prevStartMs && atMs < prevCutoffMs;
    if (!earlier && !(atMs >= startMs && atMs < cutoffMs)) {
      stats.out_of_range += 1;
      continue;
    }
    let value = row.native_amount;
    if (value === null || value === undefined) {
      const txCurrency = String(row.currency_code || currency).toUpperCase();
      if (txCurrency !== currency) {
        if (earlier) stats.missing_prior += 1;
        else stats.missing += 1;
        value = 0;
      } else {
        value = row.amount;
      }
    }
    const minor = moneyMinor(value, digits);
    const k = kind === 'expense' ? 1 : 0;
    if (earlier) {
      if (k === 1) priorExpense += minor;
      else priorIncome += minor;
      priorCount += 1;
      continue;
    }
    const local = localParts(atMs, zone);
    const m = (local.y - year) * 12 + local.m - 1 - (local.d < firstDay ? 1 : 0);
    const index = dateOrdinal(local) - dateOrdinal(startParts);
    if (index >= 0 && index < dailyLen) {
      if (!daily[index]) monthlyDays[m] += 1;
      daily[index] += 1;
    }
    totals[m][k] += minor;
    stats[kind] += 1;
    if (k === 1) {
      clock[local.h] += 1;
      const label = String(
        categories[String(row.category_id ?? '')]
        ?? row.category_name
        ?? '未分类',
      );
      const g = groups.get(label) ?? [0n, 0];
      g[0] += minor;
      g[1] += 1;
      groups.set(label, g);
    }
  }

  let sumIncome = 0n;
  let sumExpense = 0n;
  for (const t of totals) {
    sumIncome += t[0];
    sumExpense += t[1];
  }
  const dailySum = daily.reduce((a, b) => a + b, 0);
  const activeDays = daily.reduce((a, b) => a + (b ? 1 : 0), 0);
  const monthlyDaysSum = monthlyDays.reduce((a, b) => a + b, 0);
  const clockSum = clock.reduce((a, b) => a + b, 0);
  const groupSum = [...groups.values()].reduce((a, g) => a + g[0], 0n);
  if (
    dailySum !== stats.income + stats.expense
    || monthlyDaysSum !== activeDays
    || clockSum !== stats.expense
    || groupSum !== sumExpense
  ) {
    throw new AnnualStoryProblem('cross-check');
  }
  if (dailySum === 0) throw new AnnualStoryEmptyYear();
  const maxTotal = [sumIncome, sumExpense, priorIncome, priorExpense]
    .reduce((mx, v) => (v > mx ? v : mx), 0n);
  if (maxTotal > (1n << 52n)) throw new AnnualStoryProblem('range');

  const ordered = [...groups.entries()].sort((a, b) => {
    if (a[1][0] !== b[1][0]) return a[1][0] > b[1][0] ? -1 : 1;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  let split = ordered;
  if (ordered.length > 5) {
    let inc = 0n;
    let cnt = 0;
    for (const [, v] of ordered.slice(4)) {
      inc += v[0];
      cnt += v[1];
    }
    split = [...ordered.slice(0, 4), ['其余分类', [inc, cnt] as [bigint, number]]];
  }
  const missing = stats.missing;
  const breakdown = split.map(([name, v]) => ({
    name: printableLabel(name),
    minor: v[0].toString(),
    count: v[1],
  }));

  const monthStarts = Array.from({ length: 12 }, (_, i) => {
    const yy = year;
    const mm = i + 1;
    try {
      return wallMs({ y: yy, m: mm, d: firstDay, h: 0, mi: 0, s: 0, ms: 0 }, zone);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  });
  const monthCount = monthStarts.filter((ms) => ms < cutoffMs).length;

  const throughParts = localParts(cutoffMs - 1, zone);
  const formatDate = (p: LocalParts) => `${pad4(p.y)}-${pad2(p.m)}-${pad2(p.d)}`;
  const payload: Record<string, unknown> = {
    schema: 1,
    source,
    year,
    currency,
    digits,
    zone,
    start: formatDate(startParts),
    firstDay,
    through: formatDate(throughParts),
    fullYear: b.fullYear,
    missing,
    days: daily,
    hours: clock,
    entries: dailySum,
    active: monthlyDaysSum,
    incomeCount: stats.income,
    expenseCount: stats.expense,
    monthlyDays,
    monthCount,
    months: missing ? null : totals.map((t) => [t[0].toString(), t[1].toString()]),
    categories: missing ? [] : breakdown,
    totals: missing ? null : [sumIncome.toString(), sumExpense.toString()],
    previous: priorCount && !missing && !stats.missing_prior
      ? [priorIncome.toString(), priorExpense.toString()]
      : null,
  };
  void scale;
  return { payload, stats };
}

export function resolveAnnualCategoryLabel(
  tree: OwnerCategoryHierarchy | null | undefined,
  row: AnnualStoryTxRow,
): string | null {
  const { category: cat, parent } = resolveTxCategory(tree, {
    categorySyncId: row.category_sync_id,
    categoryName: row.category_name,
    categoryKind: row.category_kind || row.tx_type,
  });
  return (parent?.name)
    || (cat && cat.level === 2 ? cat.parent_name : null)
    || (cat?.name)
    || row.category_name
    || null;
}

export function buildAnnualPreview(
  rows: Iterable<AnnualStoryTxRow>,
  year: number,
  startDay: number,
  zone: string,
  nowMs: number,
): { active: number; entries: number } | null {
  const b = annualStoryBounds(year, startDay, zone, nowMs);
  const days = new Set<string>();
  let entries = 0;
  for (const row of rows) {
    if (row.tx_type !== 'income' && row.tx_type !== 'expense') continue;
    if (row.exclude_from_stats) continue;
    const ms = parseProjectionDateMs(row.happened_at);
    if (ms === null) continue;
    if (ms < b.startMs || ms >= b.cutoffMs) continue;
    const p = localParts(ms, zone);
    days.add(`${p.y}-${p.m}-${p.d}`);
    entries += 1;
  }
  return entries ? { active: days.size, entries } : null;
}
