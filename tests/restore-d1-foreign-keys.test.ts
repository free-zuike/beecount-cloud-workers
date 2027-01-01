import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { createRealDb, emulateD1ForeignKeys } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { performRestore } from '../src/lib/restore-service';

// 备份恢复在 D1 上的真实语义：外键不可关闭（PRAGMA foreign_keys = OFF 实测无效），
// 备份按表名字母序 dump，`INSERT OR REPLACE` 会先 DELETE 再 INSERT 触发级联。
// 修复前：同账号恢复把先导入的 attachment_files / ledger_members 级联删光；
// 空库恢复 7 张表 6 张 FOREIGN KEY constraint failed；两种情况都报 success: true。
const USER = 'user-1';

// 构造最小 tar（512 字节头 + 内容补齐），restore-service 走 gzip → parseTar → db.json
function buildTar(files: Record<string, Uint8Array>): Uint8Array {
  const chunks: Buffer[] = [];
  for (const [name, data] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136);
    header.write(' ' + '0'.repeat(7), 148);
    header.write('0', 156);
    header.write('ustar\0', 257); header.write('00', 263);
    let sum = 0; for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, Buffer.from(data));
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return new Uint8Array(Buffer.concat(chunks));
}

async function restore(tables: Record<string, unknown[]>, files: Record<string, Uint8Array> = {}) {
  const tar = buildTar({
    'meta.json': new TextEncoder().encode('{}'),
    'db.json': new TextEncoder().encode(JSON.stringify({ tables })),
    ...files,
  });
  const r2 = { get: async () => null, put: async () => {}, head: async () => null } as unknown as R2Bucket;
  return performRestore(db, r2, 'backup.tar.gz', undefined, undefined, gzipSync(Buffer.from(tar)));
}

let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(async () => {
  const real = createRealDb();
  db = emulateD1ForeignKeys(real.db);
  sqlite = real.sqlite;
  await initializeDatabase(db);
});
afterEach(() => sqlite.close());

const rows = (sql: string, ...p: unknown[]) => sqlite.prepare(sql).all(...p as (string | number)[]) as Record<string, unknown>[];
const count = (sql: string, ...p: unknown[]) => (sqlite.prepare(sql).get(...p as (string | number)[]) as { c: number }).c;

function seedAccount() {
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'rs@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg1-i', ?, 'lg1', '日常', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg1-i', ?, 'owner', datetime('now'))").run(USER);
  sqlite.prepare(`INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, attachments_json)
    VALUES ('lg1-i', 'tx-1', ?, 'expense', 10, '2026-12-30T13:56:00+00:00', '[{"cloudFileId":"f1","fileName":"a.png"}]')`).run(USER);
  sqlite.prepare("INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('f1', 'lg1-i', ?, ?, 'beecount/attachments/lg1/a.png', 'transaction')").run(USER, 'a'.repeat(64));
}

describe('备份恢复：D1 外键不可关闭', () => {
  it('同账号恢复不级联删除 attachment_files / ledger_members，happened_at 归一化', async () => {
    seedAccount();
    // 与真实 dumper 一致：按表名字母序，attachment_files / ledger_members 排在 ledgers 之前
    const tables: Record<string, unknown[]> = {};
    for (const t of ['attachment_files', 'ledger_members', 'ledgers', 'read_tx_projection', 'users']) tables[t] = rows(`SELECT * FROM ${t}`);

    const res = await restore(tables, { 'beecount/attachments/lg1/a.png': new TextEncoder().encode('png') });
    expect(res.success).toBe(true);

    expect(count('SELECT COUNT(*) c FROM attachment_files')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM ledger_members')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM ledgers')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM read_tx_projection')).toBe(1);
    // 交易行仍引用的附件必须存在
    expect(rows("SELECT id FROM attachment_files WHERE id = 'f1'")).toHaveLength(1);
    // 旧格式（+00:00）恢复后归一化为固定 3 位毫秒 UTC Z
    expect(rows('SELECT happened_at FROM read_tx_projection')[0].happened_at).toBe('2026-12-30T13:56:00.000Z');
  });

  it('空库恢复（新账号）：父表先导，字母序排在 users/ledgers 前面的子表也能导入', async () => {
    const at = '2026-12-30 13:56:00.819058'; // Python SQLAlchemy 格式
    const tables: Record<string, unknown[]> = {
      attachment_files: [{ id: 'f2', ledger_id: 'lg2-i', user_id: 'u-new', sha256: 'b'.repeat(64), size_bytes: 1, storage_path: 'beecount/attachments/lg2/b.png', attachment_kind: 'transaction', created_at: at }],
      devices: [{ id: 'd-new', user_id: 'u-new', name: 'app', platform: 'ios', app_version: '4.1.0', created_at: at }],
      ledger_members: [{ ledger_id: 'lg2-i', user_id: 'u-new', role: 'owner', joined_at: at }],
      ledgers: [{ id: 'lg2-i', user_id: 'u-new', external_id: 'lg2', name: '新账本', currency: 'CNY', month_start_day: 1, created_at: at }],
      read_tx_projection: [{ ledger_id: 'lg2-i', sync_id: 'tx-2', user_id: 'u-new', tx_type: 'expense', amount: 5, happened_at: at, tx_index: 0, source_change_id: 1 }],
      sync_changes: [{ user_id: 'u-new', ledger_id: 'lg2-i', entity_type: 'transaction', entity_sync_id: 'tx-2', action: 'upsert', payload_json: '{}', updated_at: at, scope: 'ledger' }],
      users: [{ id: 'u-new', email: 'new@x.com', password_hash: 'x', is_admin: 0 }],
    };

    const res = await restore(tables);
    expect(res.success).toBe(true);
    expect(res.tablesImported).toBe(7);
    for (const t of ['users', 'ledgers', 'ledger_members', 'devices', 'read_tx_projection', 'sync_changes', 'attachment_files']) {
      expect(count(`SELECT COUNT(*) c FROM ${t}`), t).toBe(1);
    }
    expect(rows('SELECT happened_at FROM read_tx_projection')[0].happened_at).toBe('2026-12-30T13:56:00.819Z');
  });

  it('users：保留现有用户 password_hash，新用户照常带上（逐行判断）', async () => {
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'rs@x.com', 'x');
    // 第一行：已存在的 user-1（id 相同、邮箱不同 → 不走邮箱映射，走 upsert）
    // 第二行：全新用户，必须带 password_hash（修复前第一行会把共享列数组里的 password_hash 删掉）
    const tables = {
      users: [
        { id: USER, email: 'renamed@x.com', password_hash: 'FROM_BACKUP', is_admin: 0 },
        { id: 'u-new', email: 'new@x.com', password_hash: 'pn', is_admin: 0 },
      ],
    };
    const res = await restore(tables);
    expect(res.success).toBe(true);
    const u1 = rows('SELECT email, password_hash FROM users WHERE id = ?', USER)[0];
    expect(u1.email).toBe('renamed@x.com');
    expect(u1.password_hash).toBe('x');
    expect(rows("SELECT password_hash FROM users WHERE id = 'u-new'")[0].password_hash).toBe('pn');
  });

  it('有表导入失败时不能报成功（调用方据此把 backup_restores 记成 done）', async () => {
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'rs@x.com', 'x');
    // 备份里的新用户撞上现有用户的邮箱唯一约束 → users 批次失败
    const tables = {
      devices: [{ id: 'd-x', user_id: 'u-ghost', name: 'app', platform: 'ios', app_version: '1', created_at: '2026-12-30 13:56:00' }],
      users: [{ id: 'u-other', email: 'rs@x.com', password_hash: 'x', is_admin: 0 }],
    };
    const res = await restore(tables);
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/incomplete/i);
    expect(res.message).toMatch(/FOREIGN KEY|UNIQUE/);
  });
});
