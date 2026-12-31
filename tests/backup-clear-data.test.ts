import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import backupRouter from '../src/routes/backup';

// DELETE /backup/clear-data：删 attachment_files 行的同时必须删远端对象，
// 否则 blob 失去 DB 行后成为任何清理器（都按 attachment_files 行驱动）都找不到的孤儿。
const USER = 'user-1';

let sqlite: DatabaseSync;
let db: D1Database;
let deletedKeys: string[];
let r2: R2Bucket;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string; R2: R2Bucket }; Variables: { userId: string } }>;

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'clear@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg1-i', ?, 'lg1', '日常', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('f-tx', 'lg1-i', ?, ?, 'beecount/attachments/lg1/a.png', 'transaction')")
    .run(USER, 'a'.repeat(64));
  sqlite.prepare("INSERT INTO attachment_files (id, user_id, sha256, storage_path, attachment_kind) VALUES ('f-icon', ?, ?, 'beecount/category-icons/icon.png', 'category')")
    .run(USER, 'b'.repeat(64));

  deletedKeys = [];
  r2 = {
    delete: async (key: string) => { deletedKeys.push(key); },
    head: async () => null,
  } as unknown as R2Bucket;

  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string; R2: R2Bucket }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => { c.set('userId', USER); await next(); });
  app.route('/api/v1/backup', backupRouter);
});

afterEach(() => sqlite.close());

describe('DELETE /backup/clear-data 附件清理', () => {
  it('删 attachment_files 行后同步删 R2 对象（交易附件 + 分类图标）', async () => {
    const res = await app.request('/api/v1/backup/clear-data', { method: 'DELETE' }, { DB: db, JWT_SECRET: 'x', R2: r2 });
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean };
    expect(body.success).toBe(true);

    expect((sqlite.prepare('SELECT COUNT(*) AS c FROM attachment_files WHERE user_id = ?').get(USER) as { c: number }).c).toBe(0);
    expect(deletedKeys.sort()).toEqual([
      'beecount/attachments/lg1/a.png',
      'beecount/category-icons/icon.png',
    ]);
  });

  it('未配置 R2 时仍正常清空数据，不因远端删除抛错', async () => {
    const res = await app.request('/api/v1/backup/clear-data', { method: 'DELETE' }, { DB: db, JWT_SECRET: 'x' });
    expect(res.status).toBe(200);
    expect((sqlite.prepare('SELECT COUNT(*) AS c FROM attachment_files WHERE user_id = ?').get(USER) as { c: number }).c).toBe(0);
  });
});
