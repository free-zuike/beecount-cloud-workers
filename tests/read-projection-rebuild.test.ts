import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';
import readRouter from '../src/routes/read';
import writeRouter from '../src/routes/write';

const USER = 'user-1';

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;

async function pushTx(syncId: string, payload: Record<string, unknown>, ledgerId = 'lg1'): Promise<void> {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: 'd-app',
      changes: [{
        ledger_id: ledgerId, entity_type: 'transaction', entity_sync_id: syncId,
        action: 'upsert', updated_at: new Date().toISOString(), payload,
      }],
    }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status).toBe(200);
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'rebuild@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg1-i', ?, 'lg1', '日常', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg1-i', ?, 'owner', datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('d-app', ?, 'app', 'ios', '4.1.0', datetime('now'))").run(USER);

  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/read', readRouter);
  app.route('/api/v1/write', writeRouter);
});

afterEach(() => sqlite.close());

describe('空投影重建与时间戳存储', () => {
  it('Web 删除最后一笔交易后，空投影重建不能复活已删交易', async () => {
    await pushTx('tx-1', {
      syncId: 'tx-1', type: 'expense', amount: 10,
      happenedAt: '2026-09-29T16:00:00.000Z', note: '会被删',
    });
    expect((sqlite.prepare('SELECT COUNT(*) AS c FROM read_tx_projection').get() as { c: number }).c).toBe(1);

    // Web 单删：写 delete event + 删投影，但旧 upsert 事件仍在 sync_changes
    const del = await app.request('/api/v1/write/ledgers/lg1/transactions/tx-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_change_id: 0 }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(del.status).toBe(200);
    expect((sqlite.prepare('SELECT COUNT(*) AS c FROM read_tx_projection').get() as { c: number }).c).toBe(0);

    // 读 workspace 触发 ensureTxProjectionSynced：必须按事件顺序重放 delete
    const res = await app.request('/api/v1/read/workspace/transactions?ledger_id=lg1', {}, { DB: db, JWT_SECRET: 'x' });
    expect(res.status).toBe(200);
    const body = await res.json() as { items: unknown[] };
    expect(body.items).toEqual([]);
    expect((sqlite.prepare('SELECT COUNT(*) AS c FROM read_tx_projection').get() as { c: number }).c).toBe(0);
  });

  it('happened_at 统一存固定 3 位毫秒 UTC，带时区边界的日期过滤结果正确', async () => {
    const create = await app.request('/api/v1/write/ledgers/lg1/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base_change_id: 0, tx_type: 'expense', amount: 12,
        // 本地 9/30 00:00+08:00 = UTC 9/29 16:00，正好落在 date_from 边界
        happened_at: '2026-09-30T00:00:00+08:00',
      }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(create.status).toBe(200);
    const created = await create.json() as { entity_id: string };
    const row = sqlite.prepare('SELECT happened_at FROM read_tx_projection WHERE sync_id = ?').get(created.entity_id) as { happened_at: string };
    expect(row.happened_at).toBe('2026-09-29T16:00:00.000Z');

    const res = await app.request(
      '/api/v1/read/workspace/transactions?ledger_id=lg1&date_from=2026-09-30T00:00:00%2B08:00&limit=100',
      {}, { DB: db, JWT_SECRET: 'x' },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { items: Array<{ id: string }> };
    expect(body.items.map(item => item.id)).toContain(created.entity_id);
  });

  it('「全部账本」视图（多账本 IN）并列时间戳按写入顺序，不随账户索引漂移', async () => {
    sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg2-i', ?, 'lg2', '旅行', 'CNY', 1, datetime('now'))").run(USER);
    sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg2-i', ?, 'owner', datetime('now'))").run(USER);
    const at = '2026-09-29T16:00:00.000Z';
    // 账户 id 字典序与写入顺序相反：多账本查询走 ix_read_tx_ledger_account + 临时排序时，
    // 并列行会按账户索引顺序（acc-a 先于 acc-b）输出，与 App（按写入 rowid）不一致
    await pushTx('tx-1', { syncId: 'tx-1', type: 'expense', amount: 1, happenedAt: at, accountId: 'acc-b' });
    await pushTx('tx-2', { syncId: 'tx-2', type: 'expense', amount: 2, happenedAt: at, accountId: 'acc-a' });
    await pushTx('tx-3', { syncId: 'tx-3', type: 'expense', amount: 3, happenedAt: at, accountId: 'acc-a' }, 'lg2');

    const res = await app.request('/api/v1/read/workspace/transactions', {}, { DB: db, JWT_SECRET: 'x' });
    expect(res.status).toBe(200);
    const body = await res.json() as { items: Array<{ id: string }> };
    expect(body.items.map(item => item.id)).toEqual(['tx-1', 'tx-2', 'tx-3']);

    // 分页：第 1 页 2 条 + 第 2 页 1 条，拼接后与整页一致（并列顺序稳定）
    const p1 = await (await app.request('/api/v1/read/workspace/transactions?limit=2&offset=0', {}, { DB: db, JWT_SECRET: 'x' })).json() as { items: Array<{ id: string }> };
    const p2 = await (await app.request('/api/v1/read/workspace/transactions?limit=2&offset=2', {}, { DB: db, JWT_SECRET: 'x' })).json() as { items: Array<{ id: string }> };
    expect([...p1.items, ...p2.items].map(item => item.id)).toEqual(['tx-1', 'tx-2', 'tx-3']);
  });
});
