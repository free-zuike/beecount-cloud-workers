/**
 * fork 定制：备份远端类型支持 Cloudflare R2（bucket 来自 Worker 的 R2 binding）。
 * 对齐上游 REMOTE_ALLOWED_FIELDS 时漏掉了 r2，导致前端仍可选择 Cloudflare R2 但
 * POST /admin/backup/remotes 返回 400 unsupported backend_type: r2。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import adminBackupRouter from '../src/routes/admin_backup';

const USER = 'admin-r2';
let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: never; Variables: { userId: string } }>;

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin, is_enabled) VALUES (?, 'admin@r2.local', 'x', 1, 1)").run(USER);
  app = new Hono<{ Bindings: never; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/admin/backup', adminBackupRouter);
});

afterEach(() => sqlite.close());

function makeR2() {
  const store = new Map<string, string>();
  const calls: string[] = [];
  const r2 = {
    async put(key: string, value: string) { store.set(key, String(value)); calls.push(`put:${key}`); return {}; },
    async get(key: string) { calls.push(`get:${key}`); return store.has(key) ? { key } : null; },
    async delete(key: string) { store.delete(key); calls.push(`delete:${key}`); },
  };
  return { r2, store, calls };
}

describe('Cloudflare R2 远端（fork 定制）', () => {
  it('POST /admin/backup/remotes 创建 r2 远端并通过 /remotes/:id/test 访问 R2 binding', async () => {
    const { r2, calls } = makeR2();
    const env = { DB: db, JWT_SECRET: 'x', R2: r2 } as never;
    const created = await app.request('/api/v1/admin/backup/remotes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'worker-r2', backend_type: 'r2', config: {}, encrypted: false }),
    }, env);
    expect(created.status, await created.clone().text()).toBe(201);
    const body = await created.json() as { id: number; backend_type: string; name: string };
    expect(body.backend_type).toBe('r2');
    expect(body.name).toBe('worker-r2');

    const tested = await app.request(`/api/v1/admin/backup/remotes/${body.id}/test`, { method: 'POST' }, env);
    expect(tested.status).toBe(200);
    const result = await tested.json() as { ok: boolean; message: string };
    expect(result.ok, result.message).toBe(true);
    expect(calls.some(c => c.startsWith('put:__connection_test__/'))).toBe(true);
    expect(calls.some(c => c.startsWith('get:__connection_test__/'))).toBe(true);
    expect(calls.some(c => c.startsWith('delete:__connection_test__/'))).toBe(true);
  });
});
