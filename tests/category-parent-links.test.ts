// 移植上游 tests/test_category_parent_links.py（#101）：
// 稳定 parentSyncId 在 Web/App 重命名与局部更新中保持不变。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import writeRouter from '../src/routes/write';
import syncRouter from '../src/routes/sync';
import readRouter from '../src/routes/read';
import adminRouter from '../src/routes/admin';
import { snapshotCache } from '../src/routes/sync/snapshot';

const USER = 'user-1';
const LEDGER = 'L_PARENT_LINKS';

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: any; Variables: { userId: string } }>;

beforeEach(async () => {
  const real = createRealDb();
  sqlite = real.sqlite;
  db = real.db;
  await initializeDatabase(db);
  snapshotCache.clear();
  sqlite.prepare(
    "INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, 'parent-links@example.com', 'x', 1)",
  ).run(USER);
  sqlite.prepare(
    "INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg-i', ?, ?, 'L', 'CNY', 1, '2025-01-01T00:00:00Z')",
  ).run(USER, LEDGER);
  sqlite.prepare(
    "INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg-i', ?, 'owner', '2025-01-01T00:00:00Z')",
  ).run(USER);
  sqlite.prepare(
    "INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('dev-1', ?, 'app', 'ios', '4.1.0', '2025-01-01T00:00:00Z')",
  ).run(USER);
  // Seed a ledger change so sync/full is non-empty (upstream _seed_ledger pushes ledger_snapshot).
  const now = new Date().toISOString();
  const content = JSON.stringify({
    ledgerName: 'L', currency: 'CNY', count: 0,
    items: [], accounts: [], categories: [], tags: [],
  });
  sqlite.prepare(
    `INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_device_id, updated_by_user_id, scope)
     VALUES (?, 'lg-i', 'ledger_snapshot', ?, 'upsert', ?, ?, 'dev-1', ?, 'ledger')`,
  ).run(USER, LEDGER, JSON.stringify({ content }), now, USER);

  app = new Hono<{ Bindings: any; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/write', writeRouter);
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/read', readRouter);
  app.route('/api/v1/admin', adminRouter);
});

afterEach(() => sqlite.close());

function latestChangeId(): number {
  const row = sqlite.prepare(
    `SELECT COALESCE(MAX(change_id), 0) AS m FROM sync_changes
     WHERE ledger_id = 'lg-i' OR scope = 'user'`,
  ).get() as { m: number };
  return Number(row.m);
}

async function getCategories(): Promise<Array<Record<string, any>>> {
  const res = await app.request(`/api/v1/read/ledgers/${LEDGER}/categories`, {}, { DB: db });
  expect(res.status).toBe(200);
  return await res.json() as Array<Record<string, any>>;
}

async function writeCategory(method: string, suffix = '', payload: Record<string, unknown> = {}) {
  const body = { base_change_id: latestChangeId(), ...payload };
  return app.request(`/api/v1/write/ledgers/${LEDGER}/categories${suffix}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, { DB: db });
}

async function createCategory(name: string, kwargs: Record<string, unknown> = {}): Promise<string> {
  const { kind = 'expense', level = 1, ...rest } = kwargs;
  const res = await writeCategory('POST', '', { name, kind, level, ...rest });
  expect(res.status).toBe(200);
  const cats = await getCategories();
  const found = cats.find((c) => c.name === name);
  expect(found, `created category not found: ${name}`).toBeTruthy();
  return found!.id as string;
}

async function fullSnapshot(): Promise<Record<string, any>> {
  const res = await app.request(`/api/v1/sync/full?ledger_id=${LEDGER}`, {}, { DB: db });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  return JSON.parse(body.snapshot.payload.content);
}

async function push(syncId: string, payload: Record<string, unknown>, action: 'upsert' | 'delete' = 'upsert'): Promise<number> {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: 'dev-1',
      changes: [{
        ledger_id: '__user_global__', scope: 'user', entity_type: 'category',
        entity_sync_id: syncId, action,
        payload: { syncId, ...payload },
        updated_at: new Date().toISOString(),
      }],
    }),
  }, { DB: db });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.accepted).toBe(1);
  return body.server_cursor as number;
}

describe('category parent links（移植上游 test_category_parent_links.py）', () => {
  it('parent-only mobile delete leaves child detected by admin cleanup', async () => {
    const parent = await createCategory('测试父分类');
    const child = await createCategory('测试子分类', { level: 2, parent_sync_id: parent });
    await fullSnapshot(); // warm snapshot cache
    const parentDeleteCursor = await push(parent, {}, 'delete');

    expect((await fullSnapshot()).categories.map((r: any) => [r.syncId, r.parentSyncId])).toEqual([
      [child, parent],
    ]);
    const stats = await app.request(`/api/v1/read/ledgers/${LEDGER}/stats`, {}, { DB: db });
    expect((await stats.json() as any).category_total).toBe(1);

    const scan = await app.request('/api/v1/admin/data-cleanup/scan', {}, { DB: db });
    expect(scan.status).toBe(200);
    const scanBody = await scan.json() as any;
    const orphan = scanBody.db_orphans.find((r: any) => r.type === 'category_missing_parent');
    expect(orphan).toBeTruthy();
    expect(orphan.sync_id).toBe(child);
    expect(orphan.can_clean).toBe(true);
    expect(String(orphan.title)).toContain('测试子分类');

    const clean = await app.request('/api/v1/admin/data-cleanup/clean', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: [orphan] }),
    }, { DB: db });
    expect(clean.status).toBe(200);
    expect(await clean.json()).toEqual({ success_count: 1, failures: [] });
    expect((await fullSnapshot()).categories).toEqual([]);
    const stats2 = await app.request(`/api/v1/read/ledgers/${LEDGER}/stats`, {}, { DB: db });
    expect((await stats2.json() as any).category_total).toBe(0);

    const pull = await app.request(
      `/api/v1/sync/pull?device_id=dev-1&since=${parentDeleteCursor}`, {}, { DB: db },
    );
    expect(pull.status).toBe(200);
    const pullBody = await pull.json() as any;
    expect(pullBody.changes).toHaveLength(1);
    const change = pullBody.changes[0];
    expect([change.scope, change.entity_sync_id, change.action]).toEqual(['user', child, 'delete']);
    expect(change.change_id).toBeGreaterThan(parentDeleteCursor);
    expect(sqlite.prepare('SELECT sync_id FROM user_category_projection WHERE user_id = ? AND sync_id = ?').get(USER, child)).toBeUndefined();
    const actions = sqlite.prepare('SELECT action FROM sync_changes WHERE entity_sync_id = ? ORDER BY change_id').all(child) as Array<{ action: string }>;
    expect(actions.map((a) => a.action)).toEqual(['delete']);
  });

  it('web rename keeps children and blocks parent delete', async () => {
    const parent = await createCategory('餐饮');
    const child = await createCategory('早餐', { level: 2, parent_name: '餐饮' });
    const rename = await writeCategory('PATCH', `/${parent}`, { name: '伙食' });
    expect(rename.status).toBe(200);
    const row = (await getCategories()).find((c) => c.id === child)!;
    expect([row.parent_sync_id, row.parent_name]).toEqual([parent, '伙食']);
    const del = await writeCategory('DELETE', `/${parent}`, {});
    expect(del.status).toBe(400);
    expect(await del.text()).toContain('child');
    expect((await getCategories()).length).toBe(2);
  });

  it('stable id wins over stale name and round trips', async () => {
    const parent = await createCategory('伙食');
    const child = await createCategory('午餐', { level: 2, parent_sync_id: parent, parent_name: '旧餐饮' });
    const row = (await getCategories()).find((c) => c.id === child)!;
    expect([row.parent_sync_id, row.parent_name]).toEqual([parent, '伙食']);
    const exported = (await fullSnapshot()).categories.find((c: any) => c.syncId === child);
    expect([exported.parentSyncId, exported.parentName]).toEqual([parent, '伙食']);
  });

  it('mobile rename and partial child update keep parent', async () => {
    const parent = await createCategory('餐饮');
    const child = await createCategory('早餐', { level: 2, parent_name: '餐饮' });
    await push(parent, { name: '伙食' });
    await push(child, { icon: 'restaurant' });
    const row = (await getCategories()).find((c) => c.id === child)!;
    expect([row.parent_sync_id, row.parent_name]).toEqual([parent, '伙食']);
    expect((await writeCategory('DELETE', `/${parent}`, {})).status).toBe(400);
  });

  it('warm full snapshot tracks mobile user-global category changes', async () => {
    const parent = await createCategory('餐饮');
    const child = await createCategory('早餐', { level: 2, parent_sync_id: parent });
    const before = await fullSnapshot();
    expect(before.categories.find((c: any) => c.syncId === parent).name).toBe('餐饮');
    await push(parent, { name: '伙食' });
    const after = Object.fromEntries((await fullSnapshot()).categories.map((c: any) => [c.syncId, c]));
    expect(after[parent].name).toBe('伙食');
    expect([after[child].parentSyncId, after[child].parentName]).toEqual([parent, '伙食']);
    await push(child, { name: '早饭' });
    const childAfter = (await fullSnapshot()).categories.find((c: any) => c.syncId === child);
    expect([childAfter.name, childAfter.parentSyncId, childAfter.parentName]).toEqual(['早饭', parent, '伙食']);
  });

  it('partial web edit and legacy reparent', async () => {
    const parent = await createCategory('餐饮');
    const other = await createCategory('购物');
    const child = await createCategory('早餐', { level: 2, parent_sync_id: parent });
    expect((await writeCategory('PATCH', `/${child}`, { icon: 'restaurant' })).status).toBe(200);
    expect((await getCategories()).find((c) => c.id === child)!.parent_sync_id).toBe(parent);
    expect((await writeCategory('PATCH', `/${child}`, { parent_name: '购物' })).status).toBe(200);
    const row = (await getCategories()).find((c) => c.id === child)!;
    expect([row.parent_sync_id, row.parent_name]).toEqual([other, '购物']);
  });

  it('legacy mobile reparent and stale name preservation', async () => {
    const parent = await createCategory('餐饮');
    const other = await createCategory('购物');
    const child = await createCategory('早餐', { level: 2, parent_name: '餐饮' });
    await push(parent, { name: '伙食' });
    await push(child, { parentName: '餐饮' });
    let row = (await getCategories()).find((c) => c.id === child)!;
    expect([row.parent_sync_id, row.parent_name]).toEqual([parent, '伙食']);
    await push(child, { parentName: '购物' });
    row = (await getCategories()).find((c) => c.id === child)!;
    expect([row.parent_sync_id, row.parent_name]).toEqual([other, '购物']);
  });

  it('ambiguous legacy mobile parent name is not guessed', async () => {
    const parent = await createCategory('餐饮');
    const row = sqlite.prepare('SELECT user_id, name, kind FROM user_category_projection WHERE sync_id = ?').get(parent) as any;
    sqlite.prepare(
      'INSERT INTO user_category_projection (user_id, sync_id, name, kind, level) VALUES (?, ?, ?, ?, 1)',
    ).run(row.user_id, 'duplicate-parent', row.name, row.kind);
    await push('legacy-child', { name: '早餐', kind: 'expense', level: 2, parentName: '餐饮' });
    const child = (await getCategories()).find((c) => c.id === 'legacy-child')!;
    expect(child.parent_sync_id).toBeNull();
  });

  it('explicit reparent and clear parent', async () => {
    const parent = await createCategory('餐饮');
    const other = await createCategory('购物');
    const child = await createCategory('早餐', { level: 2, parent_sync_id: parent });
    expect((await writeCategory('PATCH', `/${child}`, { parent_sync_id: other })).status).toBe(200);
    expect((await getCategories()).find((c) => c.id === child)!.parent_sync_id).toBe(other);
    expect((await writeCategory('PATCH', `/${child}`, { level: 1, parent_sync_id: null, parent_name: null })).status).toBe(200);
    const row = (await getCategories()).find((c) => c.id === child)!;
    expect(row.parent_sync_id).toBeNull();
    expect(row.parent_name).toBeNull();
    expect(row.level).toBe(1);
  });

  it('delete guard uses id even with stale name', async () => {
    const parent = await createCategory('餐饮');
    const child = await createCategory('早餐', { level: 2, parent_name: '餐饮' });
    sqlite.prepare('UPDATE user_category_projection SET parent_name = ? WHERE sync_id = ? AND user_id = ?')
      .run('过期名称', child, USER);
    expect((await writeCategory('DELETE', `/${parent}`, {})).status).toBe(400);
  });

  it.each(['missing', 'wrong-kind', 'self', 'child'])('invalid parent is rejected without changing data: %s', async (target) => {
    const parent = await createCategory('餐饮');
    const income = await createCategory('工资', { kind: 'income' });
    const child = await createCategory('早餐', { level: 2, parent_name: '餐饮' });
    const parentId = { missing: 'cat_missing', 'wrong-kind': income, self: child, child }[target]!;
    const editing = target === 'child' ? parent : child;
    const before = await getCategories();
    const res = await writeCategory('PATCH', `/${editing}`, { parent_sync_id: parentId, level: 2 });
    expect(res.status).toBe(400);
    expect(await getCategories()).toEqual(before);
  });
});
