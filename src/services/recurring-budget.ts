/**
 * 预算用量接口的周期支出预留估算（对齐上游 #164 / src/recurring_budget.py）。
 *
 * 只读预测：基于 mcp_state_records 里的周期规则 cursor 展开本周期尚未入账的
 * 周期支出，不改写规则或提前入账。预算用量接口通过 include_recurring=true 开启。
 */
import { nextOccurrence } from '../mcp/rule-tools';
import { timeZoneOffsetMinutes, wallTimeCandidates } from '../mcp/query-context';

export type UsageTimezone = {
  timeZone?: string;
  offsetMinutes: number;
};

export type BudgetReserveItem = {
  due_date: string;
  name: string;
  amount: number;
};

export class InvalidTimezoneError extends Error {
  constructor() {
    super('Invalid time zone');
    this.name = 'InvalidTimezoneError';
  }
}

export function parseUsageTimezone(
  timeZoneRaw: string | undefined | null,
  offsetMinutesRaw: string | number | undefined | null,
): UsageTimezone {
  let offsetMinutes = 0;
  if (offsetMinutesRaw !== undefined && offsetMinutesRaw !== null && String(offsetMinutesRaw).trim() !== '') {
    const text = String(offsetMinutesRaw).trim();
    if (!/^[+-]?\d+$/.test(text)) throw new InvalidTimezoneError();
    offsetMinutes = parseInt(text, 10);
    if (offsetMinutes < -720 || offsetMinutes > 840) throw new InvalidTimezoneError();
  }
  if (timeZoneRaw !== undefined && timeZoneRaw !== null && timeZoneRaw.trim() !== '') {
    const zone = timeZoneRaw.trim();
    if (zone.length > 100) throw new InvalidTimezoneError();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
    } catch {
      throw new InvalidTimezoneError();
    }
    return { timeZone: zone, offsetMinutes };
  }
  return { offsetMinutes };
}

function localDateParts(ms: number, tz: UsageTimezone): { year: number; month: number; day: number } {
  if (tz.timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
    return { year: get('year'), month: get('month'), day: get('day') };
  }
  const shifted = new Date(ms + tz.offsetMinutes * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function localMidnightUtcMs(year: number, month: number, day: number, tz: UsageTimezone): number {
  const wallMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  if (!tz.timeZone) return wallMs - tz.offsetMinutes * 60_000;
  const candidates = wallTimeCandidates(new Date(wallMs), tz.timeZone);
  if (candidates.length > 0) return candidates[0].getTime();
  // 极少数时区在午夜切换（本地 00:00 不存在）：按切换前偏移折算，避免接口 500。
  const offset = timeZoneOffsetMinutes(tz.timeZone, new Date(wallMs - 24 * 3600_000));
  return wallMs - offset * 60_000;
}

/** 与上游 ledgers._current_period_range 一致的月周期（按请求时区计算，返回 UTC 边界）。 */
export function currentPeriodRange(
  startDayInput: number,
  nowMs: number,
  tz: UsageTimezone,
): { start: Date; end: Date } {
  const startDay = Math.max(1, Math.min(28, startDayInput || 1));
  const { year, month, day } = localDateParts(nowMs, tz);
  let startYear: number;
  let startMonth: number;
  let endYear: number;
  let endMonth: number;
  if (day >= startDay) {
    startYear = year;
    startMonth = month;
    if (month === 12) {
      endYear = year + 1;
      endMonth = 1;
    } else {
      endYear = year;
      endMonth = month + 1;
    }
  } else {
    startYear = month === 1 ? year - 1 : year;
    startMonth = month === 1 ? 12 : month - 1;
    endYear = year;
    endMonth = month;
  }
  return {
    start: new Date(localMidnightUtcMs(startYear, startMonth, startDay, tz)),
    end: new Date(localMidnightUtcMs(endYear, endMonth, startDay, tz)),
  };
}

export function dateInUsageTimezone(iso: string, tz: UsageTimezone): string {
  const { year, month, day } = localDateParts(new Date(iso).getTime(), tz);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

type ReserveCursorRow = { id: string; revision: number | null; status: string };

/** 规则游标快照：读数前后各取一次，若调度器在期间推进则撤回估算。 */
export async function reserveCursor(
  db: D1Database,
  ledgerId: string,
  end: Date,
): Promise<ReserveCursorRow[]> {
  const rows = await db
    .prepare(
      `SELECT id, revision, status FROM mcp_state_records
       WHERE ledger_id = ? AND kind = 'recurring_rule'
         AND status IN ('active', 'executing') AND datetime(next_due_at) < datetime(?)
       ORDER BY id`
    )
    .bind(ledgerId, end.toISOString())
    .all<ReserveCursorRow>();
  return rows.results ?? [];
}

export async function recurringReserve(
  db: D1Database,
  ledger: { id: string; user_id: string; currency: string | null },
  start: Date,
  end: Date,
  tz: UsageTimezone,
): Promise<{ total: number; items: BudgetReserveItem[] } | null> {
  const schedules = await db
    .prepare(
      `SELECT status, data_json FROM mcp_state_records
       WHERE ledger_id = ? AND kind = 'recurring_rule'
         AND status IN ('active', 'executing') AND datetime(next_due_at) < datetime(?)`
    )
    .bind(ledger.id, end.toISOString())
    .all<{ status: string; data_json: string | null }>();

  const baseCurrency = String(ledger.currency || 'CNY').toUpperCase();
  let accounts: Array<{ sync_id: string; name: string | null; currency: string | null; hidden: number | null }> | null = null;
  const pending: BudgetReserveItem[] = [];

  for (const schedule of schedules.results ?? []) {
    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(schedule.data_json ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      data = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const rule = data.rule as Record<string, any> | undefined;
    if (!rule || typeof rule !== 'object') continue;
    const tx = (rule.transaction ?? {}) as Record<string, any>;
    if (Object.prototype.hasOwnProperty.call(rule, 'enabled') && !rule.enabled) continue;
    const txType = tx.tx_type === undefined ? 'expense' : tx.tx_type;
    if (txType !== 'expense' || tx.exclude_from_budget) continue;

    let [index, due] = nextOccurrence(data, Number(data.next_index ?? 0), start.toISOString());
    if (!due || new Date(due).getTime() >= end.getTime()) continue;
    // 调度器可能已写交易但尚未推进游标：数量不确定，宁可不给估算。
    if (schedule.status === 'executing') return null;

    let account: { sync_id: string; name: string | null; currency: string | null; hidden: number | null } | null = null;
    if (tx.account_id || tx.account) {
      if (accounts === null) {
        const accountRows = await db
          .prepare(
            'SELECT sync_id, name, currency, hidden FROM user_account_projection WHERE user_id = ?'
          )
          .bind(ledger.user_id)
          .all<{ sync_id: string; name: string | null; currency: string | null; hidden: number | null }>();
        accounts = accountRows.results ?? [];
      }
      const matches = accounts.filter((a) =>
        tx.account_id ? a.sync_id === tx.account_id : a.name === tx.account,
      );
      if (matches.length !== 1 || Number(matches[0].hidden ?? 0) !== 0) continue;
      account = matches[0];
    }

    let amount = tx.native_amount;
    if (amount === null || amount === undefined) {
      const currency = tx.currency || account?.currency || baseCurrency;
      if (String(currency).trim().toUpperCase() !== baseCurrency) return null;
      amount = tx.amount;
    }
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount)) continue;
    const ruleName = String(rule.name ?? '');

    while (due !== null && new Date(due).getTime() < end.getTime()) {
      pending.push({
        due_date: dateInUsageTimezone(due, tz),
        name: ruleName,
        amount: numericAmount,
      });
      [index, due] = nextOccurrence(data, index + 1);
    }
  }

  pending.sort((a, b) => {
    if (a.due_date !== b.due_date) return a.due_date < b.due_date ? -1 : 1;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.amount - b.amount;
  });
  const sum = pending.reduce((acc, item) => acc + item.amount, 0);
  const total = Number(sum.toFixed(10));
  return { total, items: pending };
}
