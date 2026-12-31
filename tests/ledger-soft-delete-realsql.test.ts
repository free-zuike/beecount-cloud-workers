import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';
import readRouter from '../src/routes/read';

// App 推 ledger_snapshot delete（删账本）必须是对齐上游的软删除：只写 tombstone，
// 账本行 / 成员 / 投影 / 附件行都保留。早期实现在这里 DELETE FROM ledgers，真实 schema
// 下外键级联会把 tombstone 自己也删掉（其它设备永远收不到删除标记 → 幽灵账本复活），
// 且 attachment_files 行被级联删除后 R2 对象成为无法回收的孤儿。
const USER = 'user-1';

let sqlite: DatabaseSync;
let db: D1Database;
let r2: R2Bucket;
let deletedKeys: string[];
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string; R2: R2Bucket }; Variables: { userId: string; scopes?: string[] } }>;

async function push(entityType: string, syncId: string, action: 'upsert' | 'delete', payload: Record<string, unknown>) {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: 'd-app',
      changes: [{ ledger_id: 'lg1', entity_type: entityType, entity_sync_id: syncId, action, updated_at: new Date().toISOString(), payload }],
    }),
  }, { DB: db, JWT_SECRET: 'x', R2: r2 });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function visibleLedgers(path: string): Promise<string[]> {
  const res = await app.request(path, {}, { DB: db, JWT_SECRET: 'x' });
  expect(res.status).toBe(200);
  const body = await res.json() as Array<{ ledger_id: string; id?: string }>;
  return body.map(l => l.ledger_id ?? l.id ?? '');
}

beforeEach(async () => {
  const real = createRealDb(); db = real.db; sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'ld@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg1-i', ?, 'lg1', '日常', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg1-i', ?, 'owner', datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('d-app', ?, 'app', 'ios', '4.1.0', datetime('now'))").run(USER);
  deletedKeys = [];
  r2 = { delete: async (k: string) => { deletedKeys.push(k); }, head: async () => null } as unknown as R2Bucket;

  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string; R2: R2Bucket }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/read', readRouter);
});

afterEach(() => sqlite.close());

const count = (sql: string, ...p: (string | number)[]) => (sqlite.prepare(sql).get(...p) as { c: number }).c;

describe('App 推 ledger_snapshot delete → 软删除（对齐上游）', () => {
  it('只写 tombstone：账本行/成员/投影/附件行保留，R2 不删，账本从列表隐藏', async () => {
    await push('transaction', 'tx-1', 'upsert', {
      syncId: 'tx-1', type: 'expense', amount: 10, happenedAt: '2026-09-29T16:00:00.000Z',
      attachments: [{ cloudFileId: 'f1', fileName: 'a.png' }],
    });
    sqlite.prepare("INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('f1', 'lg1-i', ?, ?, 'beecount/attachments/lg1/a.png', 'transaction')")
      .run(USER, 'a'.repeat(64));
    expect(await visibleLedgers('/api/v1/read/ledgers')).toEqual(['lg1']);

    const del = await push('ledger_snapshot', 'lg1', 'delete', {});
    expect(del.status).toBe(200);
    expect(del.body.accepted).toBe(1);

    // 数据保留（可被后续 upsert 恢复），tombstone 必须真实存在（其它设备 pull 要靠它删本地账本）
    expect(count('SELECT COUNT(*) c FROM ledgers WHERE id = ?', 'lg1-i')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM ledger_members WHERE ledger_id = ?', 'lg1-i')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM read_tx_projection WHERE ledger_id = ?', 'lg1-i')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM attachment_files WHERE ledger_id = ?', 'lg1-i')).toBe(1);
    expect(count("SELECT COUNT(*) c FROM sync_changes WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'delete'", 'lg1-i')).toBe(1);
    expect(deletedKeys).toEqual([]);

    // 可见性由 tombstone 驱动：列表隐藏
    expect(await visibleLedgers('/api/v1/read/ledgers')).toEqual([]);
    expect(await visibleLedgers('/api/v1/sync/ledgers')).toEqual([]);
  });

  it('软删后再推 ledger_snapshot upsert（恢复）：复用原账本行，交易仍在', async () => {
    await push('transaction', 'tx-1', 'upsert', { syncId: 'tx-1', type: 'expense', amount: 10, happenedAt: '2026-09-29T16:00:00.000Z' });
    await push('ledger_snapshot', 'lg1', 'delete', {});
    expect(await visibleLedgers('/api/v1/read/ledgers')).toEqual([]);

    const restore = await push('ledger_snapshot', 'lg1', 'upsert', { ledgerName: '日常', currency: 'CNY' });
    expect(restore.status).toBe(200);

    // 不新建账本行（避免幽灵账本），且恢复后交易还在
    expect(count('SELECT COUNT(*) c FROM ledgers WHERE external_id = ?', 'lg1')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM read_tx_projection WHERE sync_id = ?', 'tx-1')).toBe(1);
    expect(await visibleLedgers('/api/v1/read/ledgers')).toEqual(['lg1']);
  });
});
