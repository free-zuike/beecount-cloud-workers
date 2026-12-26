import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import syncRouter from '../src/routes/sync';
import adminRouter from '../src/routes/admin';

// 移植上游 tests/test_restore_device_history.py（#124 / e2a1ed4）：
// - 冷恢复（since=0 或 restore_device_id）返回本设备自己的历史（可跨分页续传）
// - 普通增量拉取仍过滤本设备变更（WS 推送负责实时性）
// - restore_device_id 传他人设备 → 401；两个设备参数同时传 → 400
let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string } }>;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, is_admin BOOLEAN DEFAULT 0);
    CREATE TABLE ledgers (id TEXT PRIMARY KEY, user_id TEXT, external_id TEXT, name TEXT, currency TEXT, month_start_day INTEGER DEFAULT 1, created_at TEXT);
    CREATE TABLE ledger_members (ledger_id TEXT, user_id TEXT, role TEXT, joined_at TEXT);
    CREATE TABLE devices (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, platform TEXT, app_version TEXT, os_version TEXT, device_model TEXT, last_ip TEXT, last_seen_at TEXT, revoked_at TEXT, created_at TEXT);
    CREATE TABLE sync_changes (
      change_id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, ledger_id TEXT, entity_type TEXT,
      entity_sync_id TEXT, action TEXT, payload_json TEXT, updated_at TEXT,
      updated_by_user_id TEXT, updated_by_device_id TEXT, scope TEXT
    );
    CREATE TABLE device_sync_failures (device_id TEXT, direction TEXT, incident_id TEXT, failure_count INTEGER, reason TEXT, first_failed_at TEXT, last_failed_at TEXT, PRIMARY KEY (device_id, direction));
    CREATE TABLE read_tx_projection (ledger_id TEXT, sync_id TEXT, user_id TEXT, tx_type TEXT, amount REAL, happened_at TEXT, note TEXT, category_sync_id TEXT, category_name TEXT, category_kind TEXT, account_sync_id TEXT, account_name TEXT, from_account_sync_id TEXT, from_account_name TEXT, to_account_sync_id TEXT, to_account_name TEXT, tags_csv TEXT, tag_sync_ids_json TEXT, attachments_json TEXT, tx_index INTEGER, created_by_user_id TEXT, last_edited_by_user_id TEXT, source_change_id INTEGER, currency_code TEXT, native_amount REAL, exclude_from_stats INTEGER DEFAULT 0, exclude_from_budget INTEGER DEFAULT 0, pending_attachment_gc_json TEXT, attachment_gc_after TEXT, PRIMARY KEY (ledger_id, sync_id));
    CREATE TABLE read_budget_projection (ledger_id TEXT, sync_id TEXT, user_id TEXT, budget_type TEXT, category_sync_id TEXT, amount REAL, period TEXT, start_day INTEGER, enabled INTEGER DEFAULT 1, source_change_id INTEGER DEFAULT 0);
    CREATE TABLE user_account_projection (
      exclude_from_total INTEGER DEFAULT 0,sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, account_type TEXT, currency TEXT, initial_balance REAL DEFAULT 0, note TEXT, credit_limit REAL, billing_day INTEGER, payment_due_day INTEGER, billing_day_rule TEXT, bank_name TEXT, card_last_four TEXT, hidden INTEGER DEFAULT 0, source_change_id INTEGER DEFAULT 0);
    CREATE TABLE user_category_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, kind TEXT, level INTEGER, sort_order INTEGER, icon TEXT, icon_type TEXT, custom_icon_path TEXT, icon_cloud_file_id TEXT, icon_cloud_sha256 TEXT, parent_name TEXT, parent_sync_id TEXT, source_change_id INTEGER DEFAULT 0);
    CREATE TABLE user_tag_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, color TEXT, source_change_id INTEGER);
    CREATE TABLE user_exchange_rate_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, base_currency TEXT, quote_currency TEXT, rate REAL);
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, ledger_id TEXT, action TEXT, metadata_json TEXT, created_at TEXT);
    CREATE TABLE backup_snapshots (id TEXT PRIMARY KEY, user_id TEXT, ledger_id TEXT, snapshot_json TEXT NOT NULL, note TEXT, created_at TEXT);
    CREATE TABLE sync_cursors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
      ledger_external_id TEXT NOT NULL, last_cursor INTEGER DEFAULT 0 NOT NULL,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
      UNIQUE(user_id, device_id, ledger_external_id)
    );
  `);
  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      const normalize = (v: unknown): unknown => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
      let params: unknown[] = [];
      return {
        bind(...values: unknown[]) { params = values.map(normalize); return this; },
        async run() { const r = statement.run(...params as never[]); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
        async first<T = unknown>() { const row = statement.get(...params as never[]) as T | undefined; return row ?? null; },
        async all<T = unknown>() { return { results: statement.all(...params as never[]) as T[] }; },
      };
    },
    async batch(stmts: { run(): Promise<unknown> }[]) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
  } as unknown as D1Database;
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('user-1', 'r@x.com', 'x', 0)").run();
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('dev-1', 'user-1', 'p', 'ios', '4.1.0', '2025-01-01')").run();
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('dev-other', 'user-1', 'o', 'ios', '4.1.0', '2025-01-01')").run();
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('dev-foreign', 'someone-else', 'f', 'ios', '4.1.0', '2025-01-01')").run();
  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => { c.set('userId', 'user-1'); (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']); await next(); });
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/admin', adminRouter as any);
});

afterEach(() => sqlite.close());

async function pushTags(ids: string[]): Promise<void> {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: 'dev-1',
      changes: ids.map(tag => ({
        scope: 'user', entity_type: 'tag', entity_sync_id: tag, action: 'upsert',
        updated_at: new Date().toISOString(), payload: { name: tag },
      })),
    }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status).toBe(200);
}

async function pull(qs: string): Promise<{ status: number; body: any }> {
  const res = await app.request(`/api/v1/sync/pull?${qs}`, {}, { DB: db, JWT_SECRET: 'x' });
  const text = await res.text();
  if (res.status >= 500) console.log('PULL-500', qs, text.slice(0, 300));
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

describe('设备冷恢复（移植上游 test_restore_device_history.py）', () => {
  it('分页恢复包含本设备历史；增量拉取仍过滤；非法参数校验', async () => {
    await pushTags(['first', 'second', 'last']);

    // 冷恢复第一页（since=0 + device_id）→ 包含本设备自己的变更
    const first = await pull('since=0&device_id=dev-1&limit=2');
    expect(first.status).toBe(200);
    expect(first.body.changes.map((r: any) => r.entity_sync_id)).toEqual(['first', 'second']);
    expect(first.body.has_more).toBe(true);
    const since = first.body.server_cursor;

    // 普通增量 → 本设备变更被过滤
    const incr = await pull(`since=${since}&device_id=dev-1`);
    expect(incr.body.changes).toEqual([]);

    // restore_device_id 续传剩余页
    const last = await pull(`since=${since}&restore_device_id=dev-1&limit=2`);
    expect(last.body.changes.map((r: any) => r.entity_sync_id)).toEqual(['last']);
    expect(last.body.has_more).toBe(false);

    // 恢复完成后再普通增量 → 空
    const done = await pull(`since=${last.body.server_cursor}&device_id=dev-1`);
    expect(done.body.changes).toEqual([]);

    // 他人设备 → 401；两个参数同时传 → 400
    expect((await pull('since=0&restore_device_id=dev-foreign')).status).toBe(401);
    expect((await pull('since=0&device_id=dev-1&restore_device_id=dev-1')).status).toBe(400);
  });

  it('backups/create + restore 发布的 SyncChange 无 device，增量拉取能拉到（上游 test_restore_device_history）', async () => {
    const ledger = 'recover-without-publisher-device';
    const pushRes = await app.request('/api/v1/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: 'dev-1',
        changes: [{
          ledger_id: ledger,
          entity_type: 'ledger_snapshot',
          entity_sync_id: ledger,
          action: 'upsert',
          payload: {
            content: JSON.stringify({
              ledgerName: ledger, currency: 'CNY', count: 0,
              items: [], accounts: [], categories: [], tags: [],
            }),
          },
          updated_at: new Date().toISOString(),
        }],
      }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(pushRes.status).toBe(200);

    const baselineRes = await app.request('/api/v1/sync/pull', {}, { DB: db, JWT_SECRET: 'x' });
    const baselineBody = await baselineRes.json() as any;
    expect(baselineBody.server_cursor).toBeGreaterThan(0);
    const baseline = baselineBody.server_cursor as number;

    const createRes = await app.request('/api/v1/admin/backups/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ledger_id: ledger }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(createRes.status).toBe(200);
    const backup = await createRes.json() as any;

    const restoreRes = await app.request('/api/v1/admin/backups/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot_id: backup.snapshot_id }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(restoreRes.status).toBe(200);
    const restored = await restoreRes.json() as any;

    const pullRes = await app.request(
      `/api/v1/sync/pull?since=${baseline}&device_id=dev-1`, {}, { DB: db, JWT_SECRET: 'x' },
    );
    expect(pullRes.status).toBe(200);
    const pullBody = await pullRes.json() as any;
    expect(pullBody.changes.map((r: any) => r.change_id)).toEqual([restored.change_id]);
    expect(pullBody.changes[0].updated_by_device_id).toBeNull();
  });
});
