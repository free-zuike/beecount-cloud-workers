/**
 * 移植上游 tests/test_budget_recurring_reserve.py（#164）核心场景：
 * 预算用量接口只读预测本周期未入账周期支出（reserve），不提前入账；
 * 支持时区/DST 周期边界、跨期补账、规则不确定时撤回估算、外币无折算不混算。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import readRouter from '../src/routes/read';
import { occurrence } from '../src/mcp/rule-tools';

const USER = 'u1';
const LEDGER = 'lg1';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: Record<string, any>; Variables: { userId: string } }>;
let ruleSeq = 0;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-15T04:00:00Z'));
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, 'bud@reserve.test', 'x', 0)").run(USER);
  sqlite.prepare(
    "INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('ledger-i', ?, ?, 'Main', 'CNY', 1, '2026-01-01T00:00:00Z')"
  ).run(USER, LEDGER);
  sqlite.prepare(
    "INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('ledger-i', ?, 'owner', '2026-01-01T00:00:00Z')"
  ).run(USER);
  sqlite.prepare(
    `INSERT INTO read_budget_projection (ledger_id, sync_id, user_id, budget_type, category_sync_id, amount, period, start_day, enabled, source_change_id)
     VALUES ('ledger-i', 'bud-total', ?, 'total', NULL, 1000, 'monthly', 1, 1, 1)`
  ).run(USER);
  app = new Hono<{ Bindings: Record<string, any>; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    await next();
  });
  app.route('/api/v1/read', readRouter as never);
  ruleSeq = 0;
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

function insertRule(args: {
  name: string;
  amount: number;
  frequency?: string;
  interval?: number;
  startsAtLocal: string;
  timeZone?: string;
  dayOfMonth?: number | null;
  dayOfWeek?: number | null;
  endsAt?: string | null;
  enabled?: boolean;
  status?: string;
  transaction?: Record<string, unknown>;
}): { id: string; data: Record<string, unknown> } {
  const tz = args.timeZone ?? 'UTC';
  const rule = {
    name: args.name,
    transaction: { amount: args.amount, tx_type: 'expense', exclude_from_budget: false, ...(args.transaction ?? {}) },
    frequency: args.frequency ?? 'monthly',
    interval: args.interval ?? 1,
    starts_at: args.startsAtLocal,
    time_zone: tz,
    day_of_month: args.dayOfMonth ?? null,
    day_of_week: args.dayOfWeek ?? null,
    month_of_year: null,
    ends_at: args.endsAt ?? null,
    enabled: args.enabled ?? true,
    allow_backfill: false,
    dst_policy: 'skip',
  };
  const anchorLocal = args.startsAtLocal.includes('T') ? args.startsAtLocal : `${args.startsAtLocal}T00:00:00`;
  const data: Record<string, unknown> = { rule, anchor_local: anchorLocal, next_index: 0 };
  const due = occurrence(data, 0);
  const id = `rule-${String(++ruleSeq).padStart(2, '0')}`;
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO mcp_state_records
     (id, user_id, ledger_id, kind, revision, status, data_json, next_due_at, created_at, updated_at)
     VALUES (?, ?, 'ledger-i', 'recurring_rule', 1, ?, ?, ?, ?, ?)`
  ).run(id, USER, args.status ?? 'active', JSON.stringify(data), due, now, now);
  return { id, data };
}

async function usage(params = '', usageDb: D1Database = db) {
  const res = await app.request(`/api/v1/read/ledgers/${LEDGER}/budgets/usage${params}`, {}, {
    DB: usageDb, JWT_SECRET: 'x',
  } as never);
  return { status: res.status, body: await res.json() as Record<string, any> };
}

/** 包装 D1：在 recurringReserve 读取规则表的瞬间模拟调度器落账并推进游标。 */
function makePostingHookDb(d1: D1Database, onSchedulesQuery: () => void): D1Database {
  let triggered = false;
  return {
    prepare(sql: string) {
      const stmt = d1.prepare(sql);
      const isSchedulesQuery = sql.includes('SELECT status, data_json FROM mcp_state_records');
      let bound: unknown[] = [];
      const wrapper = {
        bind(...args: unknown[]) { bound = args; return wrapper; },
        async run() { return (stmt.bind(...bound) as any).run(); },
        async first() { return (stmt.bind(...bound) as any).first(); },
        async all() {
          if (isSchedulesQuery && !triggered) {
            triggered = true;
            onSchedulesQuery();
          }
          return (stmt.bind(...bound) as any).all();
        },
      };
      return wrapper as unknown as D1PreparedStatement;
    },
    async batch(stmts: unknown[]) {
      return (d1 as any).batch(stmts);
    },
  } as unknown as D1Database;
}

describe('预算用量周期支出预留（移植上游 test_budget_recurring_reserve.py）', () => {
  it('预留只在 include_recurring=true 时返回；入账后 reserve 释放并计入 used', async () => {
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    insertRule({ name: '房租', amount: 100, startsAtLocal: '2030-01-10T00:00:00', dayOfMonth: 10 });
    const legacy = await usage();
    expect(legacy.body).not.toHaveProperty('recurring_reserve');
    expect(legacy.body).not.toHaveProperty('recurring_reserve_items');
    expect(legacy.body.items[0].used).toBe(0);

    const before = await usage('?include_recurring=true');
    expect(before.body.items[0].used).toBe(0);
    expect(before.body.recurring_reserve).toBe(100);
    expect(before.body.recurring_reserve_items).toEqual([
      { name: '房租', due_date: '2030-01-10', amount: 100 },
    ]);
    expect(before.body.period_start).toBe('2030-01-01T00:00:00.000Z');
    expect(before.body.period_end).toBe('2030-02-01T00:00:00.000Z');

    // 模拟调度器落账并推进游标
    sqlite.prepare(
      `INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, exclude_from_stats, exclude_from_budget, native_amount)
       VALUES ('ledger-i', 'tx-rent', ?, 'expense', 100, '2030-01-10T00:00:00Z', 0, 0, 100)`
    ).run(USER);
    const ruleRow = sqlite.prepare("SELECT data_json FROM mcp_state_records WHERE kind = 'recurring_rule'").get() as { data_json: string };
    const data = JSON.parse(ruleRow.data_json);
    data.next_index = 1;
    const nextDue = occurrence(data, 1);
    sqlite.prepare("UPDATE mcp_state_records SET data_json = ?, next_due_at = ? WHERE kind = 'recurring_rule'")
      .run(JSON.stringify(data), nextDue);

    const after = await usage('?include_recurring=true');
    expect(after.body.items[0].used).toBe(100);
    expect(after.body.recurring_reserve).toBe(0);
    expect(after.body.recurring_reserve_items).toEqual([]);
  });

  it('用量 SUM 与 reserve 之间调度器落账/推进游标 → 撤回估算避免混快照', async () => {
    insertRule({ name: '订阅', amount: 100, startsAtLocal: '2026-12-18T00:00:00', dayOfMonth: 18 });
    const hooked = makePostingHookDb(db, () => {
      // 模拟 execute_due_rules：写入本期交易并把规则游标推进到下一周期
      sqlite.prepare(
        `INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, exclude_from_stats, exclude_from_budget, native_amount)
         VALUES ('ledger-i', 'tx-posted-midflight', ?, 'expense', 100, '2026-12-18T00:00:00Z', 0, 0, 100)`
      ).run(USER);
      const ruleRow = sqlite.prepare("SELECT id, data_json FROM mcp_state_records WHERE kind = 'recurring_rule'").get() as { id: string; data_json: string };
      const data = JSON.parse(ruleRow.data_json);
      data.next_index = 1;
      const nextDue = occurrence(data, 1);
      sqlite.prepare('UPDATE mcp_state_records SET data_json = ?, next_due_at = ? WHERE id = ?')
        .run(JSON.stringify(data), nextDue, ruleRow.id);
    });

    const during = await usage('?include_recurring=true', hooked);
    expect(during.status).toBe(200);
    // SUM 期间还没看到这笔交易，reserve 期间游标已推进：必须撤回估算
    expect(during.body.items[0].used).toBe(0);
    expect(during.body.recurring_reserve).toBeNull();
    expect(during.body.recurring_reserve_items).toBeNull();

    const after = await usage('?include_recurring=true');
    expect(after.body.items[0].used).toBe(100);
    expect(after.body.recurring_reserve).toBe(0);
    expect(after.body.recurring_reserve_items).toEqual([]);
  });

  it('DST 边界按请求时区计算周期；非法 time_zone 返回 422', async () => {
    vi.setSystemTime(new Date('2027-03-14T04:30:00Z'));
    insertRule({
      name: 'NY房租', amount: 50, startsAtLocal: '2027-04-01T00:30:00',
      timeZone: 'America/New_York', dayOfMonth: 1,
    });
    const url = '?include_recurring=true&tz_offset_minutes=-300&time_zone=America/New_York';
    const result = await usage(url);
    expect(result.status).toBe(200);
    expect(result.body.recurring_reserve).toBe(0);
    expect(result.body.recurring_reserve_items).toEqual([]);
    expect(result.body.period_start).toBe('2027-03-01T05:00:00.000Z');
    expect(result.body.period_end).toBe('2027-04-01T04:00:00.000Z');

    const bad = await usage('?include_recurring=true&tz_offset_minutes=-300&time_zone=Invalid/Timezone');
    expect(bad.status).toBe(422);
  });

  it('明细按周期日历排序，包含多次发生，跨周期的不计', async () => {
    vi.setSystemTime(new Date('2026-12-15T04:00:00Z'));
    sqlite.prepare("UPDATE ledgers SET month_start_day = 12 WHERE id = 'ledger-i'").run();
    insertRule({ name: '星河视频', amount: 50, startsAtLocal: '2027-01-10T00:30:00', timeZone: 'Asia/Shanghai', dayOfMonth: 10 });
    insertRule({ name: '音乐会员', amount: 20, startsAtLocal: '2026-12-18T00:30:00', timeZone: 'Asia/Shanghai', dayOfMonth: 18 });
    insertRule({ name: '下期', amount: 80, startsAtLocal: '2027-01-12T00:30:00', timeZone: 'Asia/Shanghai', dayOfMonth: 12 });
    insertRule({
      name: '每周配送', amount: 15, frequency: 'weekly', startsAtLocal: '2026-12-21T00:30:00',
      timeZone: 'Asia/Shanghai', dayOfMonth: null, dayOfWeek: 1, endsAt: '2026-12-28',
    });
    const result = await usage('?include_recurring=true&tz_offset_minutes=480');
    expect(result.body.recurring_reserve_items).toEqual([
      { name: '音乐会员', amount: 20, due_date: '2026-12-18' },
      { name: '每周配送', amount: 15, due_date: '2026-12-21' },
      { name: '每周配送', amount: 15, due_date: '2026-12-28' },
      { name: '星河视频', amount: 50, due_date: '2027-01-10' },
    ]);
    expect(result.body.recurring_reserve).toBe(100);
    expect(result.body.items[0].used).toBe(0);
  });

  it('跨期补账保留本周期预留直到逐笔入账', async () => {
    vi.setSystemTime(new Date('2027-01-25T00:00:00Z'));
    insertRule({ name: '订阅', amount: 100, startsAtLocal: '2026-12-18T00:00:00', dayOfMonth: 18 });
    const result = await usage('?include_recurring=true');
    expect(result.body.items[0].used).toBe(0);
    expect(result.body.recurring_reserve).toBe(100);
    expect(result.body.recurring_reserve_items.map((i: any) => i.due_date)).toEqual(['2027-01-18']);
  });

  it('executing 或未折算外币规则：撤回整份明细估算，避免夸大可用资金', async () => {
    insertRule({ name: 'Known', amount: 20, startsAtLocal: '2026-12-18T00:00:00', dayOfMonth: 18 });
    const pending = insertRule({ name: 'Pending', amount: 80, startsAtLocal: '2026-12-19T00:00:00', dayOfMonth: 19 });
    expect((await usage('?include_recurring=true')).body.recurring_reserve).toBe(100);

    sqlite.prepare("UPDATE mcp_state_records SET status = 'executing' WHERE id = ?").run(pending.id);
    const executing = await usage('?include_recurring=true');
    expect(executing.body.recurring_reserve).toBeNull();
    expect(executing.body.recurring_reserve_items).toBeNull();

    // 改回 active 但外币未提供 native_amount
    sqlite.prepare("UPDATE mcp_state_records SET status = 'active', data_json = ? WHERE id = ?")
      .run(JSON.stringify({
        ...pending.data,
        rule: { ...(pending.data.rule as Record<string, unknown>), transaction: { currency: 'USD', amount: 80 } },
      }), pending.id);
    const unpriced = await usage('?include_recurring=true');
    expect(unpriced.body.recurring_reserve).toBeNull();
    expect(unpriced.body.recurring_reserve_items).toBeNull();
    expect(unpriced.body.items).toEqual((await usage()).body.items);
  });

  it('只统计符合条件且尚未入账的本周期支出；自定义周期边界含结束日', async () => {
    vi.setSystemTime(new Date('2030-01-10T00:00:00Z'));
    sqlite.prepare("UPDATE ledgers SET month_start_day = 8 WHERE id = 'ledger-i'").run();
    insertRule({
      name: '每十天', amount: 2.1, frequency: 'daily', interval: 10,
      startsAtLocal: '2030-01-08T00:00:00', dayOfMonth: null, endsAt: '2030-02-07',
    });
    insertRule({ name: '下期', amount: 50, startsAtLocal: '2030-02-08T00:00:00', dayOfMonth: 8 });
    insertRule({ name: '停用', amount: 30, startsAtLocal: '2030-01-10T00:00:00', dayOfMonth: 10, enabled: false });
    insertRule({ name: '收入', amount: 14, startsAtLocal: '2030-01-10T00:00:00', dayOfMonth: 10, transaction: { tx_type: 'income' } });
    insertRule({ name: '不计预算', amount: 3, startsAtLocal: '2030-01-10T00:00:00', dayOfMonth: 10, transaction: { exclude_from_budget: true } });
    insertRule({ name: '已结束', amount: 9, startsAtLocal: '2029-12-10T00:00:00', dayOfMonth: 10, endsAt: '2030-01-07' });
    const result = await usage('?include_recurring=true');
    expect(result.body.recurring_reserve).toBe(8.4);
    expect(result.body.recurring_reserve_items).toHaveLength(4);
  });

  it('显式 native_amount 优先；外币无折算返回 null；时区切换不改变已入账归属', async () => {
    insertRule({
      name: '美元订阅', amount: 10, startsAtLocal: '2026-12-18T00:00:00', dayOfMonth: 18,
      transaction: { currency: 'USD', amount: 10, native_amount: 72 },
    });
    expect((await usage('?include_recurring=true')).body.recurring_reserve).toBe(72);
    sqlite.prepare("UPDATE mcp_state_records SET data_json = ? WHERE kind = 'recurring_rule'")
      .run(JSON.stringify({
        rule: { name: '美元订阅', transaction: { currency: 'USD', amount: 10 }, frequency: 'monthly', interval: 1, starts_at: '2026-12-18T00:00:00', time_zone: 'UTC', day_of_month: 18, day_of_week: null, month_of_year: null, ends_at: null, enabled: true, dst_policy: 'skip' },
        anchor_local: '2026-12-18T00:00:00', next_index: 0,
      }));
    const unpriced = await usage('?include_recurring=true');
    expect(unpriced.body.recurring_reserve).toBeNull();

    // 旧调用默认 UTC：上海 1 月 1 日 00:30 时，UTC 仍看到 12 月入账
    vi.setSystemTime(new Date('2029-12-31T16:30:00Z'));
    sqlite.prepare("DELETE FROM mcp_state_records WHERE kind = 'recurring_rule'").run();
    sqlite.prepare(
      `INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, exclude_from_stats, exclude_from_budget, native_amount)
       VALUES ('ledger-i', 'tx-dec', ?, 'expense', 32, '2029-12-10T12:00:00Z', 0, 0, 32)`
    ).run(USER);
    insertRule({ name: '上海房租', amount: 32, startsAtLocal: '2029-12-01T00:00:00', timeZone: 'Asia/Shanghai', dayOfMonth: 10 });
    // 模拟规则已推进到 2030-01-10
    const rule = sqlite.prepare("SELECT id, data_json FROM mcp_state_records WHERE kind = 'recurring_rule'").get() as { id: string; data_json: string };
    const data = JSON.parse(rule.data_json);
    data.next_index = 1;
    sqlite.prepare('UPDATE mcp_state_records SET data_json = ?, next_due_at = ? WHERE id = ?')
      .run(JSON.stringify(data), occurrence(data, 1), rule.id);

    const utcUsage = await usage();
    expect(utcUsage.body.items[0].used).toBe(32);
    const localOff = await usage('?tz_offset_minutes=480');
    const localOn = await usage('?include_recurring=true&tz_offset_minutes=480');
    expect(localOff.body).not.toHaveProperty('recurring_reserve');
    expect(localOff.body.items[0].used).toBe(0);
    expect(localOn.body.items[0].used).toBe(0);
    expect(localOn.body.recurring_reserve).toBe(32);
  });
});
