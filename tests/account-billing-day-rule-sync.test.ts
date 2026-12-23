import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';
import readRouter from '../src/routes/read';
import writeRouter from '../src/routes/write';
import workspaceRouter from '../src/routes/workspace';

// 移植上游 tests/test_account_billing_day_rule_sync.py（#155 / alembic 0028）：
// - push payload 带 billingDayRule（next_cycle | current_cycle）→ user_account_projection.billing_day_rule
// - 未带/非法值 → NULL；partial update 缺键保留（merge 契约）
// - pull 原样透传；full 快照仅设置时下发
// - /read/ledgers/{id}/accounts、/read/workspace/accounts、shared-resources 下发 billing_day_rule
// - /read/workspace/transactions 带时区偏移 date_from 按 UTC 过滤
// - Web POST/PATCH 账户：创建/缺键保留/切换/显式清空 + 反向 SyncChange
const USER = 'user-1';

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;

async function push(entityType: string, syncId: string, payload: Record<string, unknown>, ledger = 'lg1', device = 'd-app') {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: device,
      changes: [{
        ledger_id: ledger, entity_type: entityType, entity_sync_id: syncId,
        action: 'upsert', updated_at: new Date().toISOString(), payload,
      }],
    }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return await res.json() as Record<string, any>;
}

function accountRow(syncId: string): Record<string, any> {
  return sqlite.prepare('SELECT * FROM user_account_projection WHERE user_id = ? AND sync_id = ?').get(USER, syncId) as Record<string, any>;
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'bdr@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg1-i', ?, 'lg1', '日常', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg2-i', ?, 'lg2', '旅行', 'CNY', 1, datetime('now'))").run(USER);
  for (const lid of ['lg1-i', 'lg2-i']) {
    sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?, ?, 'owner', datetime('now'))").run(lid, USER);
  }
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('d-app', ?, 'app', 'ios', '4.1.0', datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('d-web', ?, 'web', 'web', '1.11.0', datetime('now'))").run(USER);

  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/read', readRouter);
  app.route('/api/v1/read/workspace', workspaceRouter);
  app.route('/api/v1', workspaceRouter);
  app.route('/api/v1/write', writeRouter);
});

afterEach(() => sqlite.close());

describe('信用卡账单日归属偏好同步（移植上游 test_account_billing_day_rule_sync.py）', () => {
  it('push 落 billing_day_rule 并防御非法值', async () => {
    await push('account', 'cc-1', { syncId: 'cc-1', name: '招行 Visa', type: 'credit_card', currency: 'CNY', billingDay: 5, paymentDueDay: 23, billingDayRule: 'current_cycle' });
    await push('account', 'cc-2', { syncId: 'cc-2', name: '广发备用卡', type: 'credit_card', currency: 'CNY' });
    await push('account', 'cc-3', { syncId: 'cc-3', name: '异常值卡', type: 'credit_card', currency: 'CNY', billingDayRule: 'future_unknown_mode' });

    expect(accountRow('cc-1').billing_day_rule).toBe('current_cycle');
    expect(accountRow('cc-2').billing_day_rule).toBeNull();
    expect(accountRow('cc-3').billing_day_rule).toBeNull();
    // 顺带验证既有 camelCase 账户字段落库（历史实现曾误读 snake_case）
    expect(accountRow('cc-1').account_type).toBe('credit_card');
    expect(accountRow('cc-1').billing_day).toBe(5);
    expect(accountRow('cc-1').payment_due_day).toBe(23);
  });

  it('partial update 缺键保留已设偏好（merge 契约）', async () => {
    await push('account', 'cc-merge', { syncId: 'cc-merge', name: '招行卡', type: 'credit_card', currency: 'CNY', billingDay: 5, billingDayRule: 'current_cycle' });
    await push('account', 'cc-merge', { syncId: 'cc-merge', name: '招行白金卡' });
    expect(accountRow('cc-merge').name).toBe('招行白金卡');
    expect(accountRow('cc-merge').billing_day_rule).toBe('current_cycle');

    // 显式切换覆盖
    await push('account', 'cc-merge', { syncId: 'cc-merge', name: '招行白金卡', billingDayRule: 'next_cycle' });
    expect(accountRow('cc-merge').billing_day_rule).toBe('next_cycle');
  });

  it('pull 原样透传；full 快照仅设置时下发', async () => {
    await push('ledger', 'lg1', { syncId: 'lg1', ledgerName: '日常', currency: 'CNY' });
    await push('account', 'cc-set', { syncId: 'cc-set', name: '招行卡', type: 'credit_card', currency: 'CNY', billingDay: 5, billingDayRule: 'current_cycle' });
    await push('account', 'cc-unset', { syncId: 'cc-unset', name: '普通卡', type: 'credit_card', currency: 'CNY', billingDay: 10 });

    const pullRes = await app.request('/api/v1/sync/pull?since=0', {}, { DB: db, JWT_SECRET: 'x' });
    expect(pullRes.status).toBe(200);
    const changes = ((await pullRes.json()) as any).changes.filter((c: any) => c.entity_sync_id === 'cc-set');
    expect(changes).toHaveLength(1);
    expect(changes[0].payload.billingDayRule).toBe('current_cycle');

    const fullRes = await app.request('/api/v1/sync/full?ledger_id=lg1', {}, { DB: db, JWT_SECRET: 'x' });
    expect(fullRes.status).toBe(200);
    const full = await fullRes.json() as any;
    const snapshot = JSON.parse(full.snapshot.payload.content) as { accounts: Array<Record<string, unknown>> };
    const byId = Object.fromEntries(snapshot.accounts.map(a => [a.syncId, a]));
    expect(byId['cc-set'].billingDayRule).toBe('current_cycle');
    expect('billingDayRule' in (byId['cc-unset'] as object)).toBe(false);
  });

  it('read 端点下发 billing_day_rule + workspace 交易时区偏移过滤', async () => {
    await push('ledger', 'lg1', { syncId: 'lg1', ledgerName: '日常', currency: 'CNY' });
    await push('ledger', 'lg2', { syncId: 'lg2', ledgerName: '旅行', currency: 'CNY' });
    await push('account', 'cc-multi', { syncId: 'cc-multi', name: '招行 Visa', type: 'credit_card', currency: 'CNY', billingDay: 5, paymentDueDay: 23, billingDayRule: 'current_cycle' });
    // 一笔早于 2026-11-05 00:00+08:00（UTC 2026-11-04 16:00），一笔在账期内（跨账本）
    await push('transaction', 'tx-before', { syncId: 'tx-before', type: 'expense', amount: 520, happenedAt: '2026-11-04T15:30:00Z', accountId: 'cc-multi', accountName: '招行 Visa' }, 'lg1');
    await push('transaction', 'tx-in-cycle', { syncId: 'tx-in-cycle', type: 'expense', amount: 1000, happenedAt: '2026-11-04T16:30:00Z', accountId: 'cc-multi', accountName: '招行 Visa' }, 'lg2');

    // /read/ledgers/{id}/accounts
    const rLedger = await app.request('/api/v1/read/ledgers/lg1/accounts', {}, { DB: db, JWT_SECRET: 'x' });
    expect(rLedger.status).toBe(200);
    const accLedger = (await rLedger.json() as any[]).find(x => x.id === 'cc-multi');
    expect(accLedger.billing_day_rule).toBe('current_cycle');

    // /read/workspace/accounts：多账本去重唯一 + billing_day_rule + 余额含两账本
    const rWs = await app.request('/api/v1/read/workspace/accounts', {}, { DB: db, JWT_SECRET: 'x' });
    expect(rWs.status).toBe(200);
    const matches = (await rWs.json() as any[]).filter(x => x.id === 'cc-multi');
    expect(matches).toHaveLength(1);
    expect(matches[0].billing_day_rule).toBe('current_cycle');
    expect(matches[0].balance).toBe(-1520);

    // /read/workspace/transactions：+08:00 偏移的 date_from 按 UTC 精确过滤
    const rTxs = await app.request('/api/v1/read/workspace/transactions?account_sync_id=cc-multi&date_from=2026-11-05T00:00:00%2B08:00&limit=100', {}, { DB: db, JWT_SECRET: 'x' });
    expect(rTxs.status).toBe(200);
    const txBody = await rTxs.json() as any;
    const ids = (txBody.items ?? []).map((item: any) => item.id);
    expect(ids).toEqual(['tx-in-cycle']);
  });

  it('Web POST/PATCH 账户生命周期：创建/缺键保留/切换/显式清空 + 反向 SyncChange', async () => {
    await push('ledger', 'lg1', { syncId: 'lg1', ledgerName: '账本', currency: 'CNY' });

    // 非法枚举 422
    const rBad = await app.request('/api/v1/write/ledgers/lg1/accounts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_change_id: 0, name: '非法规则卡', account_type: 'credit_card', billing_day: 5, billing_day_rule: 'bogus' }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(rBad.status).toBe(422);

    // POST 创建带 current_cycle
    const rCreate = await app.request('/api/v1/write/ledgers/lg1/accounts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_change_id: 0, name: '招行 Visa', account_type: 'credit_card', currency: 'CNY', billing_day: 5, payment_due_day: 23, billing_day_rule: 'current_cycle' }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(rCreate.status).toBe(200);
    const accId = (await rCreate.json() as any).entity_id as string;
    expect(accountRow(accId).billing_day_rule).toBe('current_cycle');

    // PATCH 只改 note → 保留 current_cycle
    const rKeep = await app.request(`/api/v1/write/ledgers/lg1/accounts/${accId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_change_id: 0, note: '主卡' }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(rKeep.status).toBe(200);
    expect(accountRow(accId).note).toBe('主卡');
    expect(accountRow(accId).billing_day_rule).toBe('current_cycle');

    // PATCH 切换 next_cycle → 反向 SyncChange 带 billingDayRule
    const rSwitch = await app.request(`/api/v1/write/ledgers/lg1/accounts/${accId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_change_id: 0, billing_day_rule: 'next_cycle' }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(rSwitch.status).toBe(200);
    expect(accountRow(accId).billing_day_rule).toBe('next_cycle');
    const change = sqlite.prepare(
      "SELECT payload_json FROM sync_changes WHERE user_id = ? AND entity_type = 'account' AND entity_sync_id = ? ORDER BY change_id DESC LIMIT 1"
    ).get(USER, accId) as { payload_json: string };
    expect(JSON.parse(change.payload_json).billingDayRule).toBe('next_cycle');

    // App 端 pull 可收到
    const rPull = await app.request('/api/v1/sync/pull?since=0', {}, { DB: db, JWT_SECRET: 'x' });
    const accChanges = ((await rPull.json()) as any).changes.filter((c: any) => c.entity_type === 'account' && c.entity_sync_id === accId);
    expect(accChanges[accChanges.length - 1].payload.billingDayRule).toBe('next_cycle');

    // PATCH 显式 null → 清空
    const rClear = await app.request(`/api/v1/write/ledgers/lg1/accounts/${accId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_change_id: 0, billing_day_rule: null }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(rClear.status).toBe(200);
    expect(accountRow(accId).billing_day_rule).toBeNull();
  });
});
