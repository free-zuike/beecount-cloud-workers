import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { app as fullApp } from '../src/index';
import syncRouter from '../src/routes/sync';
import recurringRouter from '../src/routes/recurring';
import { executeDueRules } from '../src/mcp/rule-tools';
import type { McpContext } from '../src/mcp/types';
import { randomUUID } from 'node:crypto';

// 移植上游 tests/test_recurring_app_cloud.py 的其余场景：
// - 列表区分交接游标与实际入账日期
// - 重新排期尊重已入账期间（imported / deleted_local / cursor_only）
// - 旧客户端 push 426 / 现代客户端 localRecurringOrigin 409 / 手动交易 200
// - 自动采纳使用共享交易身份并保留云端编辑
// - 重放回执不为已删除的发生重复上传
// - worker 崩溃在入账后重试：同一回执恢复，不重复入账
const USER = 'user-1';
const JWT = 'handoff-test-secret';

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;

function sample(overrides: Record<string, unknown> = {}) {
  return {
    action: 'create',
    client_id: randomUUID(),
    data: {
      name: 'QA rent',
      transaction: { amount: 32, note: 'rent' },
      frequency: 'monthly',
      starts_at: '2030-01-01',
      day_of_month: 5,
      time_zone: 'UTC',
    },
    confirm: true,
    ...overrides,
  };
}

async function submit(payload: Record<string, unknown>, status = 200): Promise<Record<string, any>> {
  const res = await app.request('/api/v1/ledgers/lg1/recurring-rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }, { DB: db, JWT_SECRET: JWT });
  const body = await res.json() as Record<string, any>;
  expect(res.status, `expected ${status} got ${res.status}: ${JSON.stringify(body)}`).toBe(status);
  return body;
}

async function listRules(): Promise<Array<Record<string, any>>> {
  const res = await app.request('/api/v1/ledgers/lg1/recurring-rules', {}, { DB: db, JWT_SECRET: JWT });
  expect(res.status).toBe(200);
  return (await res.json() as { items: Array<Record<string, any>> }).items;
}

function dueCtx(): McpContext {
  return { db, userId: '', jwtSecret: JWT, baseUrl: '', scopes: ['mcp:write'] } as unknown as McpContext;
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'r@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('ledger-1', ?, 'lg1', 'L', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('ledger-1', ?, 'owner', datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('dev-1', ?, 'p', 'ios', '4.1.0', datetime('now'))").run(USER);

  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    c.set('scopes', ['app_write', 'web_write', 'web_read']);
    await next();
  });
  app.route('/api/v1', recurringRouter);
  app.route('/api/v1/sync', syncRouter);

  await fullApp.request('/healthz', {}, { DB: db, JWT_SECRET: JWT, API_PREFIX: '/api/v1', BEECOUNT_DO: { idFromName: () => ({}), get: () => ({ fetch: async () => new Response('ok') }) } } as never);
});

afterEach(() => sqlite.close());

describe('周期规则交接（续：上游其余场景）', () => {
  it('列表区分交接游标与实际入账日期', async () => {
    const draft = sample({
      data: { ...(sample().data as Record<string, unknown>), time_zone: 'Pacific/Kiritimati' },
    });
    await submit({ ...draft, migrate: true, consumed_through: '2030-01-05' });
    let [item] = await listRules();
    expect(item.last_generated_local_date).toBeNull();
    expect(item.next_local).toMatch(/^2030-02-05/);
    await executeDueRules(dueCtx(), { now: '2030-02-04T11:00:00Z' });
    [item] = await listRules();
    expect(item.data.last_due_at).toMatch(/^2030-02-04/);
    expect(item.last_generated_local_date).toBe('2030-02-05');
  });

  it.each([
    ['imported', '2030-02-15', 0],
    ['deleted_local', '2030-02-15', 0],
    ['cursor_only', '2030-01-15', 1],
  ])('重新排期尊重已入账期间（%s → %s）', async (origin, expectedDue, dueOutcomes) => {
    const draft = sample({ migrate: true, consumed_through: '2030-01-05' }) as Record<string, any>;
    if (origin === 'imported') {
      draft.local_transactions = [{ date: '2030-01-05', sync_id: randomUUID() }];
    }
    if (origin === 'deleted_local') {
      draft.last_generated_date = '2030-01-05';
    }
    const preview = await submit({ ...draft, confirm: false });
    const row = await submit({ ...draft, reviewed_mapping: preview.reviewed_mapping });
    if (origin === 'imported') {
      // 早期交接只在 source reference 里存实际日期：清掉 last_local_generated_date
      const raw = sqlite.prepare('SELECT data_json FROM mcp_state_records WHERE id = ?').get(row.id) as { data_json: string };
      const data = JSON.parse(raw.data_json) as Record<string, unknown>;
      delete data.last_local_generated_date;
      sqlite.prepare('UPDATE mcp_state_records SET data_json = ? WHERE id = ?').run(JSON.stringify(data), row.id);
    }
    const edited = await submit({
      action: 'update', record_id: row.id, expected_revision: row.revision,
      data: { ...(draft.data as Record<string, unknown>), day_of_month: 15 }, confirm: true,
    });
    expect(edited.next_occurrences[0]).toMatch(new RegExp(`^${expectedDue}`));
    const outcomes = await executeDueRules(dueCtx(), { now: '2030-01-31T00:00:00Z' });
    expect(outcomes).toHaveLength(dueOutcomes);
  });

  it('旧客户端推进周期账本 → 426；现代客户端带 localRecurringOrigin → 409；手动交易 200', async () => {
    const row = await submit(sample());
    const due = await executeDueRules(dueCtx(), { now: '2030-01-07T00:00:00Z' });
    const canonical = (due[0] as any).operation.sync_ids[0] as string;
    const sid = randomUUID();
    const change = {
      ledger_id: 'lg1', entity_type: 'transaction', entity_sync_id: sid, action: 'upsert',
      updated_at: new Date().toISOString(),
      payload: { syncId: sid, type: 'expense', amount: 32, happenedAt: '2030-01-05T00:00:00Z', localRecurringOrigin: true },
    };
    const push = (headers: Record<string, string>, changes: unknown[]) =>
      app.request('/api/v1/sync/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ device_id: 'dev-1', changes }),
      }, { DB: db, JWT_SECRET: JWT });
    // 旧客户端：426（协议门控）。对齐上游 #151：426 经状态映射 → APP_UPGRADE_REQUIRED
    const oldClient = await push({}, [change]);
    expect(oldClient.status).toBe(426);
    const oldBody = await oldClient.json() as { error?: { code?: string; message?: string } };
    expect(oldBody.error?.code).toBe('APP_UPGRADE_REQUIRED');
    expect(oldBody.error?.message).toBe('Update BeeCount to sync a ledger with Cloud recurring rules');
    // 现代客户端：未审阅的本地周期交易 → 409
    const modern = { 'X-BeeCount-Recurring': 'cloud-v1' };
    expect((await push(modern, [change])).status).toBe(409);
    // link 到云端发生 → 仍然 409（该侧已由云端持有）
    const [current] = await listRules();
    const link = {
      ...sample(),
      action: 'update', record_id: row.id, expected_revision: current.revision,
      migrate: true,
      local_transactions: [{ date: '2030-01-05', sync_id: sid }],
      consumed_through: '2030-01-05',
    };
    const preview = await submit({ ...link, confirm: false });
    expect(preview.local_transactions).toEqual({ [sid]: canonical });
    await submit({ ...link, reviewed_mapping: preview.reviewed_mapping });
    expect((await push(modern, [change])).status).toBe(409);
    const txs = sqlite.prepare('SELECT sync_id FROM read_tx_projection WHERE ledger_id = ?').all('ledger-1') as unknown[];
    expect(txs).toHaveLength(1);
    // 手动交易（localRecurringOrigin=false）正常同步
    const manualSid = randomUUID();
    const manual = { ...change, entity_sync_id: manualSid, payload: { ...change.payload, syncId: manualSid, localRecurringOrigin: false } };
    expect((await push(modern, [manual])).status).toBe(200);
    const after = sqlite.prepare('SELECT sync_id FROM read_tx_projection WHERE ledger_id = ?').all('ledger-1') as unknown[];
    expect(after).toHaveLength(2);
  });

  it('自动采纳使用共享交易身份并保留云端编辑', async () => {
    const firstTx = randomUUID();
    const firstPhone = {
      ...sample(),
      automatic: true,
      migrate: true,
      consumed_through: '2030-01-05',
      local_transactions: [{ date: '2030-01-05', sync_id: firstTx }],
    };
    const confirmed = async (change: Record<string, unknown>) => {
      const preview = await submit({ ...change, confirm: false });
      return submit({ ...change, confirm: true, reviewed_mapping: preview.reviewed_mapping });
    };
    const created = await confirmed(firstPhone);
    const original = firstPhone.data as Record<string, any>;
    const edited = {
      ...original,
      name: 'Updated rent',
      transaction: { ...(original.transaction as Record<string, unknown>), amount: 98 },
    };
    const current = await submit({
      action: 'update', record_id: created.id, expected_revision: created.revision,
      data: edited, confirm: true,
    });
    const otherPhone = { ...firstPhone, client_id: randomUUID() };
    const preview = await submit({ ...otherPhone, confirm: false });
    const matched = preview.matched_rule;
    expect(matched.id).toBe(current.id);
    expect(matched.data.rule.transaction.amount).toBe(98);
    const linked = await confirmed({
      ...otherPhone,
      action: 'update', record_id: matched.id, expected_revision: matched.revision,
      data: matched.data.rule,
    });
    expect(linked.id).toBe(created.id);
    expect(linked.local_transactions).toEqual({ [firstTx]: firstTx });
  });

  it('重放回执不为已删除的发生重复上传', async () => {
    const sid = randomUUID();
    const request = {
      ...sample(),
      migrate: true,
      automatic: true,
      consumed_through: '2030-01-05',
      local_transactions: [{ date: '2030-01-05', sync_id: sid }],
    };
    const preview = await submit({ ...request, confirm: false });
    const first = await submit({ ...request, reviewed_mapping: preview.reviewed_mapping });
    expect(first.required_uploads).toEqual([sid]);
    const push = (action: string) =>
      app.request('/api/v1/sync/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-BeeCount-Recurring': 'cloud-v1' },
        body: JSON.stringify({ device_id: 'dev-1', changes: [{
          ledger_id: 'lg1', entity_type: 'transaction', entity_sync_id: sid, action,
          updated_at: new Date().toISOString(),
          payload: { syncId: sid, type: 'expense', amount: 10, happenedAt: '2030-01-05T00:00:00Z', localRecurringOrigin: true },
        }] }),
      }, { DB: db, JWT_SECRET: JWT });
    expect((await push('upsert')).status).toBe(200);
    // 重放同一交接请求 → 回执反映当前准入：无需再上传
    expect((await submit(request)).required_uploads).toEqual([]);
  });

  it('worker 崩溃在入账后重试：同一回执恢复，不重复入账', async () => {
    const row = await submit(sample());
    const before = sqlite.prepare('SELECT data_json, revision, status, next_due_at FROM mcp_state_records WHERE id = ?').get(row.id) as { data_json: string; revision: number; status: string; next_due_at: string };
    // 第一次执行：产生交易 + 结算
    const first = await executeDueRules(dueCtx(), { now: '2030-01-10T00:00:00Z' });
    expect(first).toHaveLength(1);
    // 模拟「入账后、结算前崩溃」：回滚规则到 executing（数据/版本/到期点回到执行前）
    sqlite.prepare("UPDATE mcp_state_records SET data_json = ?, revision = ?, next_due_at = ?, status = 'executing', updated_at = ? WHERE id = ?")
      .run(before.data_json, before.revision, before.next_due_at, '2030-01-09T23:54:00.000Z', row.id);
    // 租约过期后重试：幂等回执命中，不重复建交易
    const retry = await executeDueRules(dueCtx(), { now: '2030-01-10T00:10:00Z' });
    expect(retry).toHaveLength(1);
    const after = sqlite.prepare("SELECT status, revision, json_extract(data_json, '$.executed_count') AS ec FROM mcp_state_records WHERE id = ?").get(row.id) as { status: string; revision: number; ec: number };
    expect(after.status).toBe('active');
    expect(after.ec).toBe(1);
    const txs = sqlite.prepare('SELECT sync_id FROM read_tx_projection WHERE ledger_id = ?').all('ledger-1') as unknown[];
    expect(txs).toHaveLength(1);
  });
});
