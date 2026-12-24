import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import adminRouter from '../../src/routes/admin';
import { createRealDb, WRITE_PATH_TABLES } from '../helpers/realsql-db';

// 真实 SQLite 验证 admin 恢复（backup restore 通过 payload.content 重建投影）
// 同样应用账户字段规范化，并写入 ledger_snapshot_restore SyncChange。
let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>;

function txItem(syncId: string, over: Record<string, unknown>) {
  return {
    syncId, type: 'expense', amount: 10, happenedAt: '2025-01-15T10:00:00Z',
    note: null, categoryId: null, categoryName: null, categoryKind: null,
    accountId: null, accountName: null,
    fromAccountId: null, fromAccountName: null,
    toAccountId: null, toAccountName: null,
    excludeFromStats: false, excludeFromBudget: false,
    ...over,
  };
}

beforeEach(() => {
  const real = createRealDb();
  sqlite = real.sqlite;
  db = real.db;
  sqlite.exec(WRITE_PATH_TABLES);
  sqlite.exec(`CREATE TABLE backup_snapshots (
    id TEXT PRIMARY KEY, user_id TEXT, ledger_id TEXT, snapshot_json TEXT NOT NULL,
    note TEXT, created_at TEXT DEFAULT (datetime('now')) NOT NULL
  )`);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('user-1', 'a@x.com', 'x', 1)").run();
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency) VALUES ('ledger-1', 'user-1', 'ledger-1', 'A', 'CNY')").run();

  const snapshot = {
    items: [
      txItem('tx-transfer', {
        type: 'transfer', amount: 1000,
        accountId: 'acc-cash', accountName: '现金',
        fromAccountId: 'f1', fromAccountName: 'A 户',
        toAccountId: 't1', toAccountName: 'B 户',
      }),
      txItem('tx-expense', {
        fromAccountId: 'f1', fromAccountName: '旧A',
        toAccountId: 't1', toAccountName: '旧B',
      }),
    ],
  };
  sqlite.prepare("INSERT INTO backup_snapshots (id, user_id, ledger_id, snapshot_json) VALUES ('snap-1', 'user-1', 'ledger-1', ?)")
    .run(JSON.stringify({ content: JSON.stringify(snapshot), metadata: {} }));

  app = new Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'user-1');
    (c as any).set('scopes', ['ops_write', 'app_write']);
    await next();
  });
  app.route('/api/v1/admin', adminRouter);
});

afterEach(() => sqlite.close());

describe('admin 恢复投影账户字段规范化（真实 SQLite）', () => {
  it('快照中 transfer 带单账户 / expense 带转账字段 → 恢复后真实清空', async () => {
    const res = await app.request('/api/v1/admin/backups/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot_id: 'snap-1', device_id: 'dev-1' }),
    }, { DB: db });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const changeId = body.change_id as number;

    const t = sqlite.prepare('SELECT tx_type, amount, account_sync_id, account_name, from_account_sync_id, to_account_sync_id, source_change_id FROM read_tx_projection WHERE sync_id = ?').get('tx-transfer') as Record<string, unknown>;
    expect(t.tx_type).toBe('transfer');
    expect(t.amount).toBe(1000);
    expect(t.account_sync_id).toBeNull();
    expect(t.account_name).toBeNull();
    expect(t.from_account_sync_id).toBe('f1');
    expect(t.to_account_sync_id).toBe('t1');
    expect(t.source_change_id).toBe(changeId);

    const e = sqlite.prepare('SELECT tx_type, from_account_sync_id, from_account_name, to_account_sync_id, to_account_name FROM read_tx_projection WHERE sync_id = ?').get('tx-expense') as Record<string, unknown>;
    expect(e.tx_type).toBe('expense');
    expect(e.from_account_sync_id).toBeNull();
    expect(e.from_account_name).toBeNull();
    expect(e.to_account_sync_id).toBeNull();
    expect(e.to_account_name).toBeNull();

    const change = sqlite.prepare('SELECT entity_type, entity_sync_id, action, updated_by_device_id FROM sync_changes WHERE change_id = ?').get(changeId) as Record<string, unknown>;
    expect(change).toEqual({
      entity_type: 'ledger_snapshot',
      entity_sync_id: 'ledger_snapshot_restore',
      action: 'upsert',
      updated_by_device_id: 'dev-1',
    });
  });
});
