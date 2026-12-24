import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import adminRouter from '../src/routes/admin';

// 对齐原版 admin.py 的 GET /admin/debug/snapshot/{ledger_external_id}：
// 管理员诊断端点 —— 查看某账本的最新快照（entity 计数 / 来源 / 预览）与最近的 SyncChanges。
// 路由清单对比时发现我们一直缺这个端点（上游 2026-04 起就有，上游自己没有测试）。
let sqlite: DatabaseSync;
let db: D1Database;
let currentUser = 'user-1';
let app: Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>;

type Json = Record<string, any>;

async function get(path: string): Promise<{ status: number; body: Json }> {
  const res = await app.request(path, {}, { DB: db });
  return { status: res.status, body: await res.json() as Json };
}

function addChange(ledgerId: string | null, entityType: string, syncId: string, action: string, payload: unknown, device: string | null = null) {
  const r = sqlite.prepare(
    `INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_device_id, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ledger')`,
  ).run('user-1', ledgerId, entityType, syncId, action, JSON.stringify(payload), '2026-06-01T00:00:00.000Z', device);
  return Number(r.lastInsertRowid);
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  currentUser = 'user-1';
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('admin-1', 'a@x.com', 'x', 1)").run();
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('user-1', 'u@x.com', 'x', 0)").run();
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg-i', 'user-1', 'lg-ext', 'L', 'CNY', 1, '2025-01-01T00:00:00Z')").run();
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg-empty-i', 'user-1', 'lg-empty', 'E', 'CNY', 1, '2025-01-01T00:00:00Z')").run();
  app = new Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', currentUser);
    (c as any).set('scopes', ['ops_write', 'app_write']);
    await next();
  });
  app.route('/api/v1/admin', adminRouter);
});

afterEach(() => sqlite.close());

describe('admin 诊断端点 /admin/debug/snapshot/:ledger_external_id', () => {
  it('非管理员 403；账本不存在 404', async () => {
    const forbidden = await get('/api/v1/admin/debug/snapshot/lg-ext');
    expect(forbidden.status).toBe(403);
    // 对齐上游 envelope：error.code 为规则解析码（admin required → ADMIN_FORBIDDEN）
    expect(forbidden.body.error?.code).toBe('ADMIN_FORBIDDEN');
    expect(forbidden.body.error?.message).toBe('Admin required');

    currentUser = 'admin-1';
    const missing = await get('/api/v1/admin/debug/snapshot/nope');
    expect(missing.status).toBe(404);
    expect(missing.body.error?.code).toBe('LEDGER_NOT_FOUND');
    expect(missing.body.error?.message).toBe('Ledger not found');
  });

  it('返回最新快照信息与最近的 SyncChanges（按 change_id 倒序）', async () => {
    const snapshotPayload = {
      content: JSON.stringify({ accounts: [{}, {}], categories: [{}, {}, {}], tags: [{}], items: [{}, {}, {}, {}] }),
      metadata: { source: 'web' },
    };
    addChange('lg-i', 'category', 'cat_1', 'upsert', { syncId: 'cat_1', name: '餐饮' }, 'dev-a');
    addChange('lg-i', 'transaction', 'tx_1', 'upsert', { syncId: 'tx_1', amount: 10 }, 'dev-b');
    const snapshotChangeId = addChange('lg-i', 'ledger_snapshot', 'lg-ext', 'upsert', snapshotPayload, 'dev-b');
    // 另一个账本的变更不混入
    addChange('lg-empty-i', 'transaction', 'tx_other', 'upsert', { syncId: 'tx_other' });

    currentUser = 'admin-1';
    const r = await get('/api/v1/admin/debug/snapshot/lg-ext');
    expect(r.status).toBe(200);
    expect(r.body.ledger_id).toBe('lg-ext');
    expect(r.body.ledger_internal_id).toBe('lg-i');
    expect(r.body.snapshot).toEqual({
      exists: true,
      change_id: snapshotChangeId,
      updated_at: '2026-06-01T00:00:00',
      source: 'web',
      entity_counts: { accounts: 2, categories: 3, tags: 1, items: 4 },
      raw_preview: '{"content": "{\\"accounts\\":[{},{}],\\"categories\\":[{},{},{}],\\"tags\\":[{}],\\"items\\":[{},{},{},{}]}", "metadata": {"source": "web"}}',
    });
    expect(r.body.recent_changes.count).toBe(3);
    expect(r.body.recent_changes.entity_type_distribution).toEqual({ category: 1, ledger_snapshot: 1, transaction: 1 });
    expect(r.body.recent_changes.items.map((item: Json) => item.change_id)).toEqual([snapshotChangeId, 2, 1]);
    expect(r.body.recent_changes.items[2]).toEqual({
      change_id: 1,
      entity_type: 'category',
      entity_sync_id: 'cat_1',
      action: 'upsert',
      updated_at: '2026-06-01T00:00:00',
      updated_by_device_id: 'dev-a',
    });
  });

  it('recent_changes 限制条数（默认 20，范围 1..100）；没有快照时 exists=false', async () => {
    for (let i = 0; i < 25; i++) addChange('lg-i', 'transaction', `tx_${i}`, 'upsert', { syncId: `tx_${i}` });
    addChange('lg-empty-i', 'transaction', 'tx_e', 'upsert', { syncId: 'tx_e' });
    currentUser = 'admin-1';

    // 默认 20 条
    expect((await get('/api/v1/admin/debug/snapshot/lg-ext')).body.recent_changes.count).toBe(20);
    expect((await get('/api/v1/admin/debug/snapshot/lg-ext?recent_changes=5')).body.recent_changes.count).toBe(5);
    // FastAPI Query(ge=1, le=100) 越界 -> 422 验证 envelope
    const tooBig = await get('/api/v1/admin/debug/snapshot/lg-ext?recent_changes=500');
    expect(tooBig.status).toBe(422);
    expect(tooBig.body.error?.code).toBe('VALIDATION_ERROR');

    const empty = await get('/api/v1/admin/debug/snapshot/lg-empty');
    expect(empty.body.snapshot).toEqual({ exists: false });
    expect(empty.body.recent_changes.count).toBe(1);
  });
});
