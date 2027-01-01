import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import backupRouter, { createSyncChangesForUser } from '../src/routes/backup';
import adminBackupRouter from '../src/routes/admin_backup';

// restore / fix-data 后的 sync_changes 重建必须输出协议形状（camelCase）payload：
// 旧实现把 snake_case 投影行直接当 payload，设备端读不到 type/happenedAt/categoryId，
// 会把交易覆盖成默认值；而 pull 的「缺 amount」自愈对它无效（投影行本身就有 amount 列）。
const USER = 'user-1';
let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(async () => {
  const real = createRealDb(); db = real.db; sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'csc@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg1-i', ?, 'lg1', '日常', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg2-i', ?, 'lg2', '已删', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg1-i', ?, 'owner', datetime('now'))").run(USER);
  // lg2 已软删（tombstone）
  sqlite.prepare(`INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, scope)
    VALUES (?, 'lg2-i', 'ledger_snapshot', 'lg2', 'delete', '{}', '2026-12-30T00:00:00.000Z', 'ledger')`).run(USER);

  sqlite.prepare(`INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note, category_sync_id, category_name,
      account_sync_id, tags_csv, tag_sync_ids_json, attachments_json, exclude_from_stats, currency_code, native_amount)
    VALUES ('lg1-i', 'tx-1', ?, 'expense', 12.5, '2026-12-30T13:56:00.000Z', '午饭', 'cat-food', '餐饮', 'acc-cash', 'a, b', '["tag-a","tag-b"]', '[{"cloudFileId":"f1","fileName":"a.png"}]', 1, 'USD', 88.5)`).run(USER);
  sqlite.prepare(`INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at)
    VALUES ('lg2-i', 'tx-dead', ?, 'expense', 1, '2026-12-30T13:56:00.000Z')`).run(USER);
  sqlite.prepare(`INSERT INTO user_category_projection (sync_id, user_id, name, kind, level, sort_order, icon, parent_sync_id, parent_name)
    VALUES ('cat-food', ?, '餐饮', 'expense', 2, 3, ' utensils', 'cat-root', '日常')`).run(USER);
  sqlite.prepare(`INSERT INTO user_account_projection (sync_id, user_id, name, account_type, currency, initial_balance, hidden, exclude_from_total)
    VALUES ('acc-cash', ?, '现金', 'cash', 'CNY', 100.5, 0, 0)`).run(USER);
  sqlite.prepare(`INSERT INTO user_tag_projection (sync_id, user_id, name, color) VALUES ('tag-a', ?, '工作', '#ff0000')`).run(USER);
  sqlite.prepare(`INSERT INTO read_budget_projection (ledger_id, sync_id, user_id, budget_type, category_sync_id, amount, period, start_day, enabled)
    VALUES ('lg1-i', 'bud-1', ?, 'category', 'cat-food', 1000, 'monthly', 1, 1)`).run(USER);
  sqlite.prepare(`INSERT INTO user_exchange_rate_projection (user_id, sync_id, base_currency, quote_currency, rate, updated_at)
    VALUES (?, 'rate-1', 'CNY', 'USD', 0.14, '2026-12-30T00:00:00.000Z')`).run(USER);
});
afterEach(() => sqlite.close());

const changes = (type: string) => sqlite.prepare(
  `SELECT change_id, ledger_id, entity_sync_id, action, payload_json, scope, user_id FROM sync_changes WHERE entity_type = ? ORDER BY change_id`,
).all(type) as { change_id: number; ledger_id: string | null; entity_sync_id: string; action: string; payload_json: string; scope: string; user_id: string }[];
const rows = (sql: string, ...p: (string | number)[]) => sqlite.prepare(sql).all(...p) as Record<string, unknown>[];
const parse = (s: string) => JSON.parse(s) as Record<string, unknown>;

describe('createSyncChangesForUser：按协议形状重建 sync_changes', () => {
  it('各类实体 payload 为 camelCase 协议字段，且回写 source_change_id', async () => {
    await createSyncChangesForUser(db, USER);

    const tx = changes('transaction');
    expect(tx).toHaveLength(1);
    expect(tx[0].entity_sync_id).toBe('tx-1');
    expect(tx[0].ledger_id).toBe('lg1-i');
    expect(tx[0].scope).toBe('ledger');
    const p = parse(tx[0].payload_json);
    expect(p).toMatchObject({
      syncId: 'tx-1', type: 'expense', amount: 12.5, happenedAt: '2026-12-30T13:56:00.000Z', note: '午饭',
      categoryId: 'cat-food', categoryName: '餐饮', accountId: 'acc-cash', accountName: null,
      tags: 'a, b', tagIds: ['tag-a', 'tag-b'], attachments: [{ cloudFileId: 'f1', fileName: 'a.png' }],
      excludeFromStats: true, excludeFromBudget: false, currencyCode: 'USD', nativeAmount: 88.5,
    });
    expect(p).not.toHaveProperty('tx_type');
    expect(p).not.toHaveProperty('happened_at');
    expect((sqlite.prepare("SELECT source_change_id FROM read_tx_projection WHERE sync_id = 'tx-1'").get() as { source_change_id: number }).source_change_id).toBe(tx[0].change_id);

    // 软删账本（lg2）的交易不下发
    expect(tx.some(c => c.entity_sync_id === 'tx-dead')).toBe(false);

    expect(parse(changes('category')[0].payload_json)).toMatchObject({ syncId: 'cat-food', name: '餐饮', kind: 'expense', level: 2, sortOrder: 3, parentSyncId: 'cat-root', parentName: '日常' });
    expect(changes('category')[0].scope).toBe('user');
    expect(parse(changes('account')[0].payload_json)).toMatchObject({ syncId: 'acc-cash', name: '现金', type: 'cash', currency: 'CNY', initialBalance: 100.5, hidden: false, excludeFromTotal: false });
    expect(parse(changes('tag')[0].payload_json)).toEqual({ syncId: 'tag-a', name: '工作', color: '#ff0000' });
    const bud = changes('budget');
    expect(bud[0].ledger_id).toBe('lg1-i');
    expect(bud[0].scope).toBe('ledger');
    expect(parse(bud[0].payload_json)).toEqual({ syncId: 'bud-1', type: 'category', categoryId: 'cat-food', amount: 1000, period: 'monthly', startDay: 1, enabled: true });
    expect(parse(changes('exchange_rate_override')[0].payload_json)).toEqual({ syncId: 'rate-1', baseCurrency: 'CNY', quoteCurrency: 'USD', rate: '0.14', updatedAt: '2026-12-30T00:00:00.000Z' });
    for (const [table, id, type] of [['user_category_projection', 'cat-food', 'category'], ['read_budget_projection', 'bud-1', 'budget']] as const) {
      const row = sqlite.prepare(`SELECT source_change_id FROM ${table} WHERE sync_id = ?`).get(id) as { source_change_id: number };
      expect(row.source_change_id).toBe(changes(type)[0].change_id);
    }
  });

  it('幂等：重复调用不堆重复变更；旧的 snake_case 坏变更会被协议 upsert 覆盖', async () => {
    // 模拟旧实现留下的坏变更（含 amount 列名，pull 自愈命中不了）
    sqlite.prepare(`INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, scope)
      VALUES (?, 'lg1-i', 'transaction', 'tx-1', 'upsert', ?, '2026-12-30T00:00:00.000Z', 'ledger')`)
      .run(USER, JSON.stringify({ sync_id: 'tx-1', tx_type: 'expense', amount: 12.5, happened_at: '2026-12-30T13:56:00.000Z' }));

    await createSyncChangesForUser(db, USER);
    const after1 = changes('transaction');
    expect(after1).toHaveLength(2);
    expect(parse(after1[1].payload_json)).toMatchObject({ syncId: 'tx-1', type: 'expense' });
    const counts1 = (sqlite.prepare('SELECT COUNT(*) c FROM sync_changes').get() as { c: number }).c;

    await createSyncChangesForUser(db, USER);
    expect((sqlite.prepare('SELECT COUNT(*) c FROM sync_changes').get() as { c: number }).c).toBe(counts1);
    expect(changes('transaction')).toHaveLength(2);
    expect(changes('category')).toHaveLength(1);
  });
});

// ---- 端点级行为：fix-data / phantom-devices ----
function buildApp() {
  const app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => { c.set('userId', c.req.header('X-User') ?? USER); await next(); });
  app.route('/api/v1/backup', backupRouter);
  app.route('/api/v1/backup', adminBackupRouter);
  return app;
}

describe('POST /backup/fix-data', () => {
  it('保留删除墓碑、用协议 upsert 覆盖旧的坏变更、重复调用不堆变更', async () => {
    sqlite.prepare(`INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, scope)
      VALUES (?, 'lg1-i', 'transaction', 'tx-gone', 'delete', '{}', '2026-12-30T00:00:00.000Z', 'ledger')`).run(USER);
    sqlite.prepare(`INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, scope)
      VALUES (?, 'lg1-i', 'transaction', 'tx-1', 'upsert', ?, '2026-12-30T00:00:00.000Z', 'ledger')`)
      .run(USER, JSON.stringify({ sync_id: 'tx-1', tx_type: 'expense', amount: 12.5 }));
    const tombstonesBefore = changes('transaction').filter(c => c.action === 'delete').length;

    const app = buildApp();
    const res = await app.request('/api/v1/backup/fix-data', { method: 'POST' }, { DB: db, JWT_SECRET: 'x' });
    expect(res.status).toBe(200);
    const body = await res.json() as { fixes: Record<string, unknown> };
    expect(body.fixes.sync_changes_transaction).toBe(1);

    // 旧实现会把该用户全部 transaction 变更（含墓碑）删光再重建
    expect(changes('transaction').filter(c => c.action === 'delete')).toHaveLength(tombstonesBefore);
    const latest = changes('transaction').filter(c => c.entity_sync_id === 'tx-1').pop()!;
    expect(latest.action).toBe('upsert');
    expect(parse(latest.payload_json)).toMatchObject({ syncId: 'tx-1', type: 'expense', amount: 12.5 });

    const total = (sqlite.prepare('SELECT COUNT(*) c FROM sync_changes').get() as { c: number }).c;
    await (await app.request('/api/v1/backup/fix-data', { method: 'POST' }, { DB: db, JWT_SECRET: 'x' })).json();
    expect((sqlite.prepare('SELECT COUNT(*) c FROM sync_changes').get() as { c: number }).c).toBe(total);
  });
});

describe('DELETE /backup/phantom-devices', () => {
  it('非管理员 403 且不删任何设备；管理员可清理所有用户的占位设备', async () => {
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('user-2', 'other@x.com', 'x', 0)").run();
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('admin-1', 'admin@x.com', 'x', 1)").run();
    for (const u of [USER, 'user-2']) {
      sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, created_at) VALUES (?, ?, 'restored-device', 'ios', datetime('now'))").run(`dev-${u}`, u);
    }
    const app = buildApp();
    const denied = await app.request('/api/v1/backup/phantom-devices', { method: 'DELETE', headers: { 'X-User': USER } }, { DB: db, JWT_SECRET: 'x' });
    expect(denied.status).toBe(403);
    expect((sqlite.prepare("SELECT COUNT(*) c FROM devices WHERE name = 'restored-device'").get() as { c: number }).c).toBe(2);

    const res = await app.request('/api/v1/backup/phantom-devices', { method: 'DELETE', headers: { 'X-User': 'admin-1' } }, { DB: db, JWT_SECRET: 'x' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 2 });
  });
});

// ---- 预览 E2E 实测发现：restore-from-r2 被 backup.ts 的旧 handler 遮蔽，恢复后不重建 sync_changes ----
import { gzipSync } from 'node:zlib';

function buildTar(files: Record<string, Uint8Array>): Uint8Array {
  const chunks: Buffer[] = [];
  for (const [name, data] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8'); header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136);
    header.write(' ' + '0'.repeat(7), 148); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263);
    let sum = 0; for (const b of header) sum += b; header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, Buffer.from(data));
    const pad = (512 - (data.length % 512)) % 512; if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return new Uint8Array(Buffer.concat(chunks));
}

describe('POST /backup/restore-from-r2（按 index.ts 顺序同时挂两个 router）', () => {
  it('备份带新用户且不含 sync_changes → 恢复后为新用户重建协议形状的变更，新设备 pull 能拿到', async () => {
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('admin-1', 'admin@x.com', 'x', 1)").run();
    // 字母序：子表在 users/ledgers 之前；不带 sync_changes
    const at = '2026-12-30 13:56:00.819058';
    const tables = {
      attachment_files: [{ id: 'f-new', ledger_id: 'lg-new', user_id: 'u-new', sha256: 'c'.repeat(64), size_bytes: 3, storage_path: 'attachments/lg-new/f-new_a.png', attachment_kind: 'transaction', created_at: at }],
      ledger_members: [{ ledger_id: 'lg-new', user_id: 'u-new', role: 'owner', joined_at: at }],
      ledgers: [{ id: 'lg-new', user_id: 'u-new', external_id: 'led-new', name: '新', currency: 'CNY', month_start_day: 1, created_at: at }],
      read_tx_projection: [{ ledger_id: 'lg-new', sync_id: 'tx-new', user_id: 'u-new', tx_type: 'expense', amount: 7, happened_at: at, attachments_json: '[{"cloudFileId":"f-new","fileName":"a.png"}]', tx_index: 0, source_change_id: 0 }],
      users: [{ id: 'u-new', email: 'unew@x.com', password_hash: 'h', is_admin: 0 }],
    };
    const tar = gzipSync(Buffer.from(buildTar({
      'meta.json': new TextEncoder().encode('{}'),
      'db.json': new TextEncoder().encode(JSON.stringify({ tables })),
      'attachments/lg-new/f-new_a.png': new TextEncoder().encode('png'),
    })));
    const objects = new Map<string, Uint8Array>([['beecount/backups/admin-1/e2e/restore.tar.gz', tar]]);
    const r2 = {
      get: async (k: string) => { const d = objects.get(k); return d ? { arrayBuffer: async () => d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength), body: null, size: d.byteLength } : null; },
      put: async (k: string, v: Uint8Array) => { objects.set(k, v); },
      list: async () => ({ objects: [], truncated: false }),
    } as unknown as R2Bucket;

    const app = buildApp();
    const res = await app.request('/api/v1/backup/restore-from-r2', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-User': 'admin-1' },
      body: JSON.stringify({ backupPath: 'beecount/backups/admin-1/e2e/restore.tar.gz' }),
    }, { DB: db, JWT_SECRET: 'x', R2: r2 });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok?: boolean; success?: boolean; message: string };
    expect(body.message).toMatch(/Restored 5 tables/);

    // 新用户（不是发起恢复的管理员）必须拿到重建的协议形状变更
    const rebuilt = changes('transaction').filter(c => c.user_id === 'u-new');
    expect(rebuilt).toHaveLength(1);
    expect(parse(rebuilt[0].payload_json)).toMatchObject({ syncId: 'tx-new', type: 'expense', amount: 7, happenedAt: '2026-12-30T13:56:00.819Z' });
    // 附件行保留且 storage_path 对齐到 R2 key
    expect(objects.has('beecount/attachments/lg-new/f-new_a.png')).toBe(true);
    expect(rows("SELECT storage_path FROM attachment_files WHERE id = 'f-new'")[0].storage_path).toBe('beecount/attachments/lg-new/f-new_a.png');
    // 非管理员 403
    const denied = await app.request('/api/v1/backup/restore-from-r2', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-User': USER }, body: '{}' }, { DB: db, JWT_SECRET: 'x', R2: r2 });
    expect(denied.status).toBe(403);
  });
});
