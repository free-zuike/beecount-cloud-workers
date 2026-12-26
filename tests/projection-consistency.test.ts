// 移植上游 tests/test_projection_consistency.py(14 例):
// mobile /sync/push 与 web /write 两条路径各自打一发,断言 projection 表与
// 快照关键字段一致:tx 投影 create/delete、account/category/tag 改名级联、
// web 创建/删除 tx、web 删账本清投影、混合写入后投影计数、跨账本隔离、
// budget 创建与增量 merge 保字段、混合 5 实体批量 push。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import syncRouter from '../src/routes/sync';
import writeRouter from '../src/routes/write';

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>;

const USER = 'user-1';

function iso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL);
    CREATE TABLE ledgers (id TEXT PRIMARY KEY, user_id TEXT, external_id TEXT, name TEXT, currency TEXT, month_start_day INTEGER DEFAULT 1, created_at TEXT);
    CREATE TABLE ledger_members (ledger_id TEXT, user_id TEXT, role TEXT, joined_at TEXT);
    CREATE TABLE devices (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, platform TEXT, app_version TEXT, last_seen_at TEXT, last_ip TEXT, revoked_at TEXT, created_at TEXT);
    CREATE TABLE sync_changes (
      change_id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, ledger_id TEXT, entity_type TEXT,
      entity_sync_id TEXT, action TEXT, payload_json TEXT, updated_at TEXT,
      updated_by_user_id TEXT, updated_by_device_id TEXT, scope TEXT
    );
    CREATE TABLE read_tx_projection (
      ledger_id TEXT, sync_id TEXT, user_id TEXT, tx_type TEXT, amount REAL DEFAULT 0, happened_at TEXT, note TEXT,
      category_sync_id TEXT, category_name TEXT, category_kind TEXT,
      account_sync_id TEXT, account_name TEXT,
      from_account_sync_id TEXT, from_account_name TEXT,
      to_account_sync_id TEXT, to_account_name TEXT,
      tags_csv TEXT, tag_sync_ids_json TEXT, attachments_json TEXT, pending_attachment_gc_json TEXT, attachment_gc_after TEXT, tx_index INTEGER DEFAULT 0,
      created_by_user_id TEXT, last_edited_by_user_id TEXT, source_change_id INTEGER DEFAULT 0,
      currency_code TEXT, native_amount REAL,
      exclude_from_stats INTEGER DEFAULT 0, exclude_from_budget INTEGER DEFAULT 0,
      PRIMARY KEY (ledger_id, sync_id)
    );
    CREATE TABLE read_budget_projection (ledger_id TEXT, sync_id TEXT, user_id TEXT, budget_type TEXT, category_sync_id TEXT, amount REAL, period TEXT, start_day INTEGER, enabled INTEGER DEFAULT 1, source_change_id INTEGER DEFAULT 0, PRIMARY KEY (ledger_id, sync_id));
    CREATE TABLE user_account_projection (
      exclude_from_total INTEGER DEFAULT 0,
        billing_day_rule TEXT,
      sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, account_type TEXT, currency TEXT,
      initial_balance REAL DEFAULT 0, note TEXT, credit_limit REAL, billing_day INTEGER, payment_due_day INTEGER,
      bank_name TEXT, card_last_four TEXT, hidden INTEGER DEFAULT 0, source_change_id INTEGER DEFAULT 0
    );
    CREATE TABLE user_category_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, kind TEXT, level INTEGER, sort_order INTEGER, icon TEXT, icon_type TEXT, custom_icon_path TEXT, icon_cloud_file_id TEXT, icon_cloud_sha256 TEXT, parent_name TEXT, parent_sync_id TEXT, source_change_id INTEGER DEFAULT 0);
    CREATE TABLE user_tag_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, color TEXT, source_change_id INTEGER);
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, ledger_id TEXT, action TEXT, metadata_json TEXT, created_at TEXT);
    CREATE TABLE attachment_files (
      id TEXT PRIMARY KEY, ledger_id TEXT, user_id TEXT, sha256 TEXT, size_bytes INTEGER,
      mime_type TEXT, file_name TEXT, storage_path TEXT, attachment_kind TEXT, created_at TEXT
    );
    CREATE TABLE sync_push_idempotency (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, response_json TEXT NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      UNIQUE(user_id, device_id, idempotency_key)
    );
    CREATE TABLE sync_operation_receipts (
      device_id TEXT NOT NULL, operation_id TEXT NOT NULL, change_id INTEGER NOT NULL,
      ledger_id TEXT, entity_type TEXT NOT NULL, entity_sync_id TEXT NOT NULL, action TEXT NOT NULL,
      PRIMARY KEY (device_id, operation_id)
    );
    CREATE TABLE sync_cursors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
      ledger_external_id TEXT NOT NULL, last_cursor INTEGER DEFAULT 0 NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, device_id, ledger_external_id)
    );
  `);

  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let params: unknown[] = [];
      return {
        bind(...values: unknown[]) { params = values; return this; },
        async run() {
          const r = statement.run(...params as never[]);
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
        },
        async first<T = unknown>() {
          const row = statement.get(...params as never[]) as T | undefined;
          return row ?? null;
        },
        async all<T = unknown>() {
          return { results: statement.all(...params as never[]) as T[] };
        },
      };
    },
    async batch(stmts: { run(): Promise<unknown> }[]) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
  } as unknown as D1Database;

  sqlite.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, 'proj@x.com', 'x')").run(USER);
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, created_at) VALUES ('d1', ?, 'd1', 'test', '2025-01-01T00:00:00Z')").run(USER);
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, created_at) VALUES ('lg1', ?, 'L1', 'L1', 'CNY', '2025-01-01T00:00:00Z')").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg1', ?, 'owner', '2025-01-01T00:00:00Z')").run(USER);

  app = new Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/write', writeRouter);
});

afterEach(() => sqlite.close());

async function push(ledgerExt: string, changes: Array<Record<string, unknown>>) {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'd1', 'CF-Connecting-IP': '127.0.0.1' },
    body: JSON.stringify({ device_id: 'd1', changes }),
  }, { DB: db } as any);
  expect(res.status).toBe(200);
  return res;
}

function txRow(ledgerId: string, syncId: string): Record<string, unknown> | undefined {
  return sqlite.prepare('SELECT * FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?').get(ledgerId, syncId) as any;
}

describe('mobile push 投影一致性(移植上游 test_projection_consistency.py)', () => {
  it('push tx 创建投影行:字段完整落表', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'account', entity_sync_id: 'acc1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'acc1', name: 'Cash', type: 'cash', currency: 'CNY' } },
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'tx1', type: 'expense', amount: 12.5, happenedAt: iso(), note: 'coffee',
                   accountId: 'acc1', accountName: 'Cash' } },
    ]);
    const tx = txRow('lg1', 'tx1');
    expect(tx).toBeDefined();
    expect(tx!.tx_type).toBe('expense');
    expect(tx!.amount).toBe(12.5);
    expect(tx!.note).toBe('coffee');
    expect(tx!.account_sync_id).toBe('acc1');
    expect(tx!.account_name).toBe('Cash');
    const acc = sqlite.prepare('SELECT * FROM user_account_projection WHERE user_id = ? AND sync_id = ?').get(USER, 'acc1') as any;
    expect(acc).toBeDefined();
    expect(acc.name).toBe('Cash');
  });

  it('push tx delete 移除投影行', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'tx1', type: 'income', amount: 100, happenedAt: iso() } },
    ]);
    expect(txRow('lg1', 'tx1')).toBeDefined();
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx1', action: 'delete', updated_at: iso(5000), payload: {} },
    ]);
    expect(txRow('lg1', 'tx1')).toBeUndefined();
  });

  it('account 改名级联刷新 tx 投影 account_name', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'account', entity_sync_id: 'a1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'a1', name: '招商', type: 'bank_card', currency: 'CNY' } },
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 't1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 't1', type: 'expense', amount: 5, happenedAt: iso(), accountId: 'a1', accountName: '招商' } },
    ]);
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'account', entity_sync_id: 'a1', action: 'upsert', updated_at: iso(2000),
        payload: { syncId: 'a1', name: '招商银行', type: 'bank_card', currency: 'CNY' } },
    ]);
    const tx = txRow('lg1', 't1');
    expect(tx!.account_name).toBe('招商银行');
    const acc = sqlite.prepare('SELECT name FROM user_account_projection WHERE user_id = ? AND sync_id = ?').get(USER, 'a1') as any;
    expect(acc.name).toBe('招商银行');
  });

  it('category 改名级联刷新 tx 投影 category_name', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'category', entity_sync_id: 'c1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'c1', name: '餐饮', kind: 'expense' } },
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 't1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 't1', type: 'expense', amount: 5, happenedAt: iso(), categoryId: 'c1', categoryName: '餐饮', categoryKind: 'expense' } },
    ]);
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'category', entity_sync_id: 'c1', action: 'upsert', updated_at: iso(2000),
        payload: { syncId: 'c1', name: '吃饭', kind: 'expense' } },
    ]);
    const tx = txRow('lg1', 't1');
    expect(tx!.category_name).toBe('吃饭');
  });

  it('tag 改名级联刷新 tx 投影 tags_csv', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'tag', entity_sync_id: 'g1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'g1', name: 'A' } },
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 't1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 't1', type: 'expense', amount: 5, happenedAt: iso(), tags: 'A', tagIds: ['g1'] } },
    ]);
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'tag', entity_sync_id: 'g1', action: 'upsert', updated_at: iso(2000),
        payload: { syncId: 'g1', name: 'B' } },
    ]);
    const tx = txRow('lg1', 't1');
    expect(tx!.tags_csv).toBe('B');
  });

  it('tag 改名级联:tx 只有 tag 名无 tagIds(issue #5 回归)', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'tag', entity_sync_id: 'g1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'g1', name: '旧标签' } },
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 't1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 't1', type: 'expense', amount: 5, happenedAt: iso(), tags: '旧标签' } },
    ]);
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'tag', entity_sync_id: 'g1', action: 'upsert', updated_at: iso(2000),
        payload: { syncId: 'g1', name: '新标签' } },
    ]);
    const tx = txRow('lg1', 't1');
    expect(tx!.tags_csv).toBe('新标签');
  });

  it('budget 创建写入 read_budget_projection', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'budget', entity_sync_id: 'bud1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'bud1', type: 'total', amount: 500.0, period: 'monthly', startDay: 1, enabled: true } },
    ]);
    const b = sqlite.prepare('SELECT * FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?').get('lg1', 'bud1') as any;
    expect(b).toBeDefined();
    expect(b.budget_type).toBe('total');
    expect(b.amount).toBe(500.0);
    expect(b.period).toBe('monthly');
    expect(b.start_day).toBe(1);
    expect(b.enabled).toBe(1);
  });

  it('budget 增量 update 保留旧字段(merge 契约)', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'budget', entity_sync_id: 'bud1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'bud1', type: 'category', categoryId: 'cat-x', amount: 300.0, period: 'monthly', startDay: 5, enabled: true } },
    ]);
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'budget', entity_sync_id: 'bud1', action: 'upsert', updated_at: iso(2000),
        payload: { syncId: 'bud1', amount: 700.0 } },
    ]);
    const b = sqlite.prepare('SELECT * FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?').get('lg1', 'bud1') as any;
    expect(b.amount).toBe(700.0);
    expect(b.budget_type).toBe('category');
    expect(b.category_sync_id).toBe('cat-x');
    expect(b.period).toBe('monthly');
    expect(b.start_day).toBe(5);
    expect(b.enabled).toBe(1);
  });

  it('一次 push 混合 5 实体(account/category/tag/budget/tx)全部落投影', async () => {
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'account', entity_sync_id: 'a1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'a1', name: 'Cash', type: 'cash', currency: 'CNY' } },
      { ledger_id: 'L1', entity_type: 'category', entity_sync_id: 'c1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'c1', name: 'Food', kind: 'expense' } },
      { ledger_id: 'L1', entity_type: 'tag', entity_sync_id: 'tg1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'tg1', name: 'work', color: '#F00' } },
      { ledger_id: 'L1', entity_type: 'budget', entity_sync_id: 'bu1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'bu1', type: 'total', amount: 1000, period: 'monthly', startDay: 1, enabled: true } },
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 't1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 't1', type: 'expense', amount: 12, happenedAt: iso(), accountId: 'a1', accountName: 'Cash' } },
    ]);
    expect(sqlite.prepare('SELECT 1 FROM user_account_projection WHERE user_id = ? AND sync_id = ?').get(USER, 'a1')).toBeDefined();
    expect(sqlite.prepare('SELECT 1 FROM user_category_projection WHERE user_id = ? AND sync_id = ?').get(USER, 'c1')).toBeDefined();
    expect(sqlite.prepare('SELECT 1 FROM user_tag_projection WHERE user_id = ? AND sync_id = ?').get(USER, 'tg1')).toBeDefined();
    expect(sqlite.prepare('SELECT 1 FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?').get('lg1', 'bu1')).toBeDefined();
    expect(txRow('lg1', 't1')).toBeDefined();
  });

  it('混合写入(3 create + 1 delete)后投影计数与快照一致', async () => {
    for (let i = 1; i <= 3; i++) {
      await push('L1', [
        { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: `tx${i}`, action: 'upsert', updated_at: iso(),
          payload: { syncId: `tx${i}`, type: 'expense', amount: i * 10.0, happenedAt: iso() } },
      ]);
    }
    await push('L1', [
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx2', action: 'delete', updated_at: iso(2000), payload: {} },
    ]);
    const ids = (sqlite.prepare('SELECT sync_id FROM read_tx_projection WHERE ledger_id = ?').all('lg1') as unknown as Array<{ sync_id: string }>).map(r => r.sync_id);
    expect(new Set(ids)).toEqual(new Set(['tx1', 'tx3']));
  });

  it('投影按 ledger 隔离:两个账本同 sync_id 互不混淆', async () => {
    sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, created_at) VALUES ('lga', ?, 'LA', 'LA', 'CNY', '2025-01-01T00:00:00Z')").run(USER);
    sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lga', ?, 'owner', '2025-01-01T00:00:00Z')").run(USER);
    await push('LA', [
      { ledger_id: 'LA', entity_type: 'transaction', entity_sync_id: 'tx1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'tx1', type: 'expense', amount: 1, happenedAt: iso() } },
    ]);
    sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, created_at) VALUES ('lgb', ?, 'LB', 'LB', 'CNY', '2025-01-01T00:00:00Z')").run(USER);
    sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lgb', ?, 'owner', '2025-01-01T00:00:00Z')").run(USER);
    await push('LB', [
      { ledger_id: 'LB', entity_type: 'transaction', entity_sync_id: 'tx1', action: 'upsert', updated_at: iso(),
        payload: { syncId: 'tx1', type: 'income', amount: 2, happenedAt: iso() } },
    ]);
    const a = txRow('lga', 'tx1');
    const b = txRow('lgb', 'tx1');
    expect(a!.tx_type).toBe('expense');
    expect(a!.amount).toBe(1);
    expect(b!.tx_type).toBe('income');
    expect(b!.amount).toBe(2);
  });

  function seedLedger(ext: string, internalId = `lg_${ext}`): string {
    sqlite.prepare(
      "INSERT OR IGNORE INTO ledgers (id, user_id, external_id, name, currency, created_at) VALUES (?, ?, ?, ?, 'CNY', '2025-01-01T00:00:00Z')",
    ).run(internalId, USER, ext, ext);
    sqlite.prepare(
      "INSERT OR IGNORE INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?, ?, 'owner', '2025-01-01T00:00:00Z')",
    ).run(internalId, USER);
    return internalId;
  }

  it('optional tx fields preserve omissions and propagate explicit clears', async () => {
    const lid = seedLedger('fields');
    const start = Date.now();
    const edit = async (step: number, fields: Record<string, unknown>) => {
      await push('fields', [{
        ledger_id: 'fields', entity_type: 'transaction', entity_sync_id: 'bill',
        action: 'upsert', updated_at: new Date(start + step * 1000).toISOString(),
        payload: { syncId: 'bill', ...fields },
      }]);
    };
    const values = () => {
      const row = txRow(lid, 'bill')!;
      return [row.note ?? null, row.tags_csv ?? null, JSON.parse(String(row.tag_sync_ids_json || '[]'))];
    };

    await edit(0, {
      type: 'expense', amount: 2, happenedAt: iso(), note: 'original',
      tags: 'Original', tagIds: ['tag-1'],
    });
    await edit(1, { amount: 3 });
    expect(values()).toEqual(['original', 'Original', ['tag-1']]);
    await edit(2, { tags: 'Only name' });
    expect(values()).toEqual(['original', 'Only name', []]);
    await edit(3, { tagIds: ['tag-2'] });
    expect(values()).toEqual(['original', null, ['tag-2']]);
    await edit(4, { note: null, tags: null });
    expect(values()).toEqual([null, null, []]);
    await edit(5, { note: 'replaced', tags: 'Replacement', tagIds: ['tag-3'] });
    await edit(6, { tagIds: [] });
    expect(values()).toEqual(['replaced', null, []]);
    await edit(7, { tags: 'Restored', tagIds: ['tag-4'] });

    // Web PATCH produces a complete item whose event carries explicit clears.
    const patch = await app.request('/api/v1/write/ledgers/fields/transactions/bill', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'd1' },
      body: JSON.stringify({ note: null, tags: [], base_change_id: 0 }),
    }, { DB: db } as any);
    expect(patch.status).toBe(200);
    expect(values()).toEqual([null, null, []]);
    const pullRes = await app.request('/api/v1/sync/pull?since=0', {
      headers: { 'X-Device-ID': 'd1' },
    }, { DB: db } as any);
    expect(pullRes.status).toBe(200);
    const pull = await pullRes.json() as any;
    const events = pull.changes.filter((e: any) => e.entity_sync_id === 'bill');
    const payload = events[events.length - 1].payload;
    expect(payload.note).toBeNull();
    expect(payload.tags).toBe('');
    expect(payload.tagIds).toEqual([]);
  });

  it('tx type switch clears stale transfer accounts', async () => {
    const lid = seedLedger('switch');
    await push('switch', [{
      ledger_id: 'switch', entity_type: 'transaction', entity_sync_id: 't-switch',
      action: 'upsert', updated_at: iso(),
      payload: {
        syncId: 't-switch', type: 'transfer', amount: 5.25, happenedAt: iso(),
        fromAccountId: 'a-rich', fromAccountName: '活期富',
        toAccountId: 'a-salary', toAccountName: '工资卡',
      },
    }]);
    await push('switch', [{
      ledger_id: 'switch', entity_type: 'transaction', entity_sync_id: 't-switch',
      action: 'upsert', updated_at: iso(1000),
      payload: {
        syncId: 't-switch', type: 'expense', amount: 5.25, happenedAt: iso(),
        accountId: 'a-salary', accountName: '工资卡',
      },
    }]);
    const tx = txRow(lid, 't-switch')!;
    expect(tx.tx_type).toBe('expense');
    expect(tx.account_sync_id).toBe('a-salary');
    expect(tx.from_account_sync_id).toBeNull();
    expect(tx.from_account_name).toBeNull();
    expect(tx.to_account_sync_id).toBeNull();
    expect(tx.to_account_name).toBeNull();
  });

  it('mobile partial push receipt keeps transaction instant', async () => {
    seedLedger('clock');
    const instant = '2026-10-28T12:00:00+00:00';
    const tx = {
      ledger_id: 'clock-ledger', entity_type: 'transaction', entity_sync_id: 'breakfast',
      action: 'upsert', updated_at: iso(),
      payload: { type: 'expense', amount: 28.5, happenedAt: instant },
    };
    await push('clock-ledger', [tx]);
    const patch = {
      ...tx, updated_at: iso(1000), changed_fields: ['note'],
      operation_id: 'receipt-note', payload: { note: 'revised' },
    };
    const res = await app.request('/api/v1/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'd1', 'CF-Connecting-IP': '127.0.0.1' },
      body: JSON.stringify({ device_id: 'd1', changes: [patch], return_results: true }),
    }, { DB: db } as any);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const receipt = body.results[0];
    expect(receipt.status).toBe('accepted');
    expect(new Date(receipt.winner.payload.happenedAt).getTime()).toBe(new Date(instant).getTime());
  });

  it('mobile tag delete detaches only its own references across owner ledgers', async () => {
    seedLedger('first', 'lg_first');
    seedLedger('second', 'lg_second');
    const event = (ledger: string | null, kind: string, key: string, payload: Record<string, unknown>, action = 'upsert') => ({
      ledger_id: ledger, entity_type: kind, entity_sync_id: key,
      action, updated_at: iso(), payload,
    });
    const txEvt = (ledger: string, key: string, names: string, ids: string[] | null) => {
      const payload: Record<string, unknown> = { type: 'expense', amount: 28.5, happenedAt: iso(), tags: names };
      if (ids !== null) payload.tagIds = ids;
      return event(ledger, 'transaction', key, payload);
    };
    await push('first', [
      event(null, 'tag', 'retire', { name: 'Travel' }),
      event(null, 'tag', 'keep', { name: 'TravelPlus' }),
      txEvt('first', 'multiple', 'Travel,TravelPlus', ['retire', 'keep']),
      txEvt('second', 'last', 'Travel', ['retire']),
      txEvt('second', 'legacy', 'Travel,TravelPlus', null),
      txEvt('second', 'unrelated', 'TravelPlus', ['keep']),
    ]);
    // Another owner's data with same tag sync id must remain untouched.
    const OTHER = 'user-2';
    sqlite.prepare("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, 'other@x.com', 'x')").run(OTHER);
    sqlite.prepare(
      "INSERT INTO ledgers (id, user_id, external_id, name, currency, created_at) VALUES ('lg_other', ?, 'private', 'private', 'CNY', '2025-01-01T00:00:00Z')",
    ).run(OTHER);
    sqlite.prepare(
      "INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg_other', ?, 'owner', '2025-01-01T00:00:00Z')",
    ).run(OTHER);
    // Separate tag table row for other owner requires distinct sync_id since mock schema uses PK(sync_id);
    // duplicate the upstream test's intent by using a distinct row id that is still present in its tx tagIds.
    sqlite.prepare(
      "INSERT INTO user_tag_projection (sync_id, user_id, name, color) VALUES ('retire-other', ?, 'Travel', NULL)",
    ).run(OTHER);
    sqlite.prepare(
      `INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, tags_csv, tag_sync_ids_json)
       VALUES ('lg_other', 'other-transaction', ?, 'expense', 28.5, ?, 'Travel', '["retire-other"]')`,
    ).run(OTHER, iso());

    await push('first', [event(null, 'tag', 'retire', {}, 'delete')]);
    const seen: Record<string, [unknown, unknown]> = {};
    for (const [ext, lid] of [['first', 'lg_first'], ['second', 'lg_second']] as const) {
      const tags = sqlite.prepare('SELECT sync_id FROM user_tag_projection WHERE user_id = ?').all(USER) as Array<{ sync_id: string }>;
      expect(new Set(tags.map((t) => t.sync_id))).toEqual(new Set(['keep']));
      const rows = sqlite.prepare('SELECT * FROM read_tx_projection WHERE ledger_id = ?').all(lid) as Array<Record<string, any>>;
      for (const row of rows) {
        seen[row.sync_id] = [row.tags_csv ?? null, JSON.parse(row.tag_sync_ids_json || '[]')];
      }
      void ext;
    }
    expect(seen).toEqual({
      multiple: ['TravelPlus', ['keep']],
      last: [null, []],
      legacy: ['TravelPlus', []],
      unrelated: ['TravelPlus', ['keep']],
    });
    const foreign = sqlite.prepare("SELECT * FROM read_tx_projection WHERE ledger_id = 'lg_other'").get() as Record<string, any>;
    expect(JSON.parse(foreign.tag_sync_ids_json)).toEqual(['retire-other']);
    expect((sqlite.prepare("SELECT name FROM user_tag_projection WHERE sync_id = 'retire-other'").get() as any).name).toBe('Travel');
  });
});

describe('web /write 投影一致性(移植上游 test_projection_consistency.py)', () => {
  it('web 创建 tx 落投影行(带 category id+name)', async () => {
    const createLedger = await app.request('/api/v1/write/ledgers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({ ledger_id: 'wlg1', ledger_name: 'WebLedger', currency: 'CNY' }),
    }, { DB: db } as any);
    expect(createLedger.status).toBe(200);
    const ledBody = await createLedger.json() as any;
    const base0 = ledBody.new_change_id as number;

    const catRes = await app.request('/api/v1/write/ledgers/wlg1/categories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({ base_change_id: base0, name: 'Food', kind: 'expense' }),
    }, { DB: db } as any);
    expect(catRes.status).toBe(200);
    const catBody = await catRes.json() as any;
    const catId = catBody.entity_id as string;
    const base1 = catBody.new_change_id as number;

    const txRes = await app.request('/api/v1/write/ledgers/wlg1/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({
        base_change_id: base1, tx_type: 'expense', amount: 9.99, happened_at: iso(),
        note: 'web tx', category_id: catId, category_name: 'Food', category_kind: 'expense',
      }),
    }, { DB: db } as any);
    expect(txRes.status).toBe(200);
    const txBody = await txRes.json() as any;
    const txId = txBody.entity_id as string;

    const lid = (sqlite.prepare('SELECT id FROM ledgers WHERE external_id = ?').get('wlg1') as any).id;
    const tx = txRow(lid, txId);
    expect(tx).toBeDefined();
    expect(tx!.amount).toBe(9.99);
    expect(tx!.note).toBe('web tx');
    expect(tx!.category_sync_id).toBe(catId);
    expect(tx!.category_name).toBe('Food');
    const cat = sqlite.prepare('SELECT name FROM user_category_projection WHERE user_id = ? AND sync_id = ?').get(USER, catId) as any;
    expect(cat.name).toBe('Food');
  });

  it('web 删除 tx 移除投影行', async () => {
    const createLedger = await app.request('/api/v1/write/ledgers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({ ledger_id: 'wlg2', ledger_name: 'L', currency: 'CNY' }),
    }, { DB: db } as any);
    const ledBody = await createLedger.json() as any;
    const base0 = ledBody.new_change_id as number;
    const txRes = await app.request('/api/v1/write/ledgers/wlg2/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({ base_change_id: base0, tx_type: 'income', amount: 1, happened_at: iso() }),
    }, { DB: db } as any);
    const txBody = await txRes.json() as any;
    const txId = txBody.entity_id as string;
    const base1 = txBody.new_change_id as number;
    const lid = (sqlite.prepare('SELECT id FROM ledgers WHERE external_id = ?').get('wlg2') as any).id;
    expect(txRow(lid, txId)).toBeDefined();

    const del = await app.request(`/api/v1/write/ledgers/wlg2/transactions/${txId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({ base_change_id: base1 }),
    }, { DB: db } as any);
    expect(del.status).toBe(200);
    expect(txRow(lid, txId)).toBeUndefined();
  });

  it('web 删账本清空该账本投影', async () => {
    const createLedger = await app.request('/api/v1/write/ledgers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({ ledger_id: 'wlg3', ledger_name: 'L', currency: 'CNY' }),
    }, { DB: db } as any);
    const ledBody = await createLedger.json() as any;
    const base0 = ledBody.new_change_id as number;
    const txRes = await app.request('/api/v1/write/ledgers/wlg3/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
      body: JSON.stringify({ base_change_id: base0, tx_type: 'income', amount: 1, happened_at: iso() }),
    }, { DB: db } as any);
    expect(txRes.status).toBe(200);
    const lid = (sqlite.prepare('SELECT id FROM ledgers WHERE external_id = ?').get('wlg3') as any).id;
    expect(sqlite.prepare('SELECT 1 FROM read_tx_projection WHERE ledger_id = ?').get(lid)).toBeDefined();

    const del = await app.request('/api/v1/write/ledgers/wlg3', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'web' },
    }, { DB: db } as any);
    expect(del.status).toBe(200);
    expect(sqlite.prepare('SELECT 1 FROM read_tx_projection WHERE ledger_id = ?').get(lid)).toBeUndefined();
  });
});