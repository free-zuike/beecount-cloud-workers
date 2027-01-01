import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'crypto';
import { Hono } from 'hono';
import syncRouter from '../src/routes/sync';
import { expirePendingAttachmentGc } from '../src/services/attachment-gc';

// 移植上游 tests/test_attachment_gc.py::
// test_incomplete_manifest_expires_unrelated_files_and_clears_last_real_reference
// （#150 延迟附件 GC）：分批上传的草稿 manifest（无 cloudFileId 占位条目）期间，
// 被移除的附件挂起 1 天不回收；到期 sweeper 按 sha256/文件名判定 —— 仍在上传中的
// 保留，其余回收；持久上传失败不延长宽限期；随后完整 manifest 触发立即 GC。
let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string } }>;

const SHA_A = createHash('sha256').update('first receipt').digest('hex');
const SHA_B = createHash('sha256').update('different receipt').digest('hex');

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, is_admin BOOLEAN DEFAULT 0);
    CREATE TABLE ledgers (id TEXT PRIMARY KEY, user_id TEXT, external_id TEXT, name TEXT, currency TEXT, month_start_day INTEGER DEFAULT 1, created_at TEXT);
    CREATE TABLE ledger_members (ledger_id TEXT, user_id TEXT, role TEXT, joined_at TEXT);
    CREATE TABLE devices (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, platform TEXT, app_version TEXT, os_version TEXT, device_model TEXT, last_ip TEXT, last_seen_at TEXT, revoked_at TEXT, created_at TEXT);
    CREATE TABLE sync_operation_receipts (device_id TEXT NOT NULL, operation_id TEXT NOT NULL, change_id INTEGER NOT NULL, ledger_id TEXT, entity_type TEXT NOT NULL, entity_sync_id TEXT NOT NULL, action TEXT NOT NULL, PRIMARY KEY (device_id, operation_id));
    CREATE TABLE transaction_move_retirements (ledger_id TEXT, sync_id TEXT, PRIMARY KEY (ledger_id, sync_id));
    CREATE TABLE attachment_files (
      id TEXT PRIMARY KEY, ledger_id TEXT, user_id TEXT, sha256 TEXT,
      size_bytes INTEGER, mime_type TEXT, file_name TEXT, storage_path TEXT,
      attachment_kind TEXT, created_at TEXT
    );
    CREATE TABLE sync_changes (
      change_id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, ledger_id TEXT, entity_type TEXT,
      entity_sync_id TEXT, action TEXT, payload_json TEXT, updated_at TEXT,
      updated_by_user_id TEXT, updated_by_device_id TEXT, scope TEXT
    );
    CREATE TABLE read_tx_projection (
      ledger_id TEXT, sync_id TEXT, user_id TEXT, tx_type TEXT, amount REAL, happened_at TEXT, note TEXT,
      category_sync_id TEXT, category_name TEXT, category_kind TEXT,
      account_sync_id TEXT, account_name TEXT,
      from_account_sync_id TEXT, from_account_name TEXT,
      to_account_sync_id TEXT, to_account_name TEXT,
      tags_csv TEXT, tag_sync_ids_json TEXT, attachments_json TEXT, tx_index INTEGER,
      created_by_user_id TEXT, last_edited_by_user_id TEXT, source_change_id INTEGER,
      currency_code TEXT, native_amount REAL,
      exclude_from_stats INTEGER DEFAULT 0, exclude_from_budget INTEGER DEFAULT 0,
      pending_attachment_gc_json TEXT, attachment_gc_after TEXT,
      PRIMARY KEY (ledger_id, sync_id)
    );
    CREATE TABLE read_budget_projection (ledger_id TEXT, sync_id TEXT, user_id TEXT, budget_type TEXT, category_sync_id TEXT, amount REAL, period TEXT, start_day INTEGER, enabled INTEGER DEFAULT 1, source_change_id INTEGER DEFAULT 0);
    CREATE TABLE user_account_projection (
      exclude_from_total INTEGER DEFAULT 0,sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, account_type TEXT, currency TEXT, initial_balance REAL DEFAULT 0, note TEXT, credit_limit REAL, billing_day INTEGER, payment_due_day INTEGER, billing_day_rule TEXT, bank_name TEXT, card_last_four TEXT, hidden INTEGER DEFAULT 0, source_change_id INTEGER DEFAULT 0);
    CREATE TABLE user_category_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, kind TEXT, level INTEGER, sort_order INTEGER, icon TEXT, icon_type TEXT, custom_icon_path TEXT, icon_cloud_file_id TEXT, icon_cloud_sha256 TEXT, parent_name TEXT, parent_sync_id TEXT, source_change_id INTEGER DEFAULT 0);
    CREATE TABLE user_tag_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, color TEXT, source_change_id INTEGER);
    CREATE TABLE user_exchange_rate_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, base_currency TEXT, quote_currency TEXT, rate REAL);
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, ledger_id TEXT, action TEXT, metadata_json TEXT, created_at TEXT);
    CREATE TABLE backup_remotes (id TEXT PRIMARY KEY, backend_type TEXT, config_summary TEXT);
  `);

  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      const normalize = (v: unknown): unknown => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
      let params: unknown[] = [];
      return {
        bind(...values: unknown[]) { params = values.map(normalize); return this; },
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
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;

  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('user-1', 'gc@x.com', 'x', 0)").run();
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('d1', 'user-1', 'p', 'ios', '4.1.0', '2025-01-01')").run();
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, created_at) VALUES ('ledger-1', 'user-1', 'L1', 'L', 'CNY', '2025-01-01')").run();
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('ledger-1', 'user-1', 'owner', '2025-01-01')").run();
  sqlite.prepare("INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('held-a', 'ledger-1', 'user-1', ?, 'a.bin', 'transaction')").run(SHA_A);
  sqlite.prepare("INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('held-b', 'ledger-1', 'user-1', ?, 'b.bin', 'transaction')").run(SHA_B);

  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'user-1');
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
});

afterEach(() => sqlite.close());

async function editAttachments(refs: unknown[]): Promise<void> {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: 'd1',
      changes: [{
        ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'bill',
        action: 'upsert', updated_at: new Date().toISOString(),
        payload: { syncId: 'bill', type: 'expense', amount: 1, happenedAt: '2026-01-01T00:00:00Z', attachments: refs },
      }],
    }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status).toBe(200);
}

function gcRow(): { pending_attachment_gc_json: string | null; attachment_gc_after: string | null; attachments_json: string | null } {
  return sqlite.prepare("SELECT pending_attachment_gc_json, attachment_gc_after, attachments_json FROM read_tx_projection WHERE ledger_id = 'ledger-1' AND sync_id = 'bill'").get() as never;
}

function attachmentIds(): string[] {
  return (sqlite.prepare('SELECT id FROM attachment_files ORDER BY id').all() as Array<{ id: string }>).map(r => r.id);
}

describe('延迟附件 GC（移植上游 incomplete manifest 场景）', () => {
  it('草稿 manifest 挂起回收 → sweeper 按 sha 保留在传附件 → 完整批次立即 GC', async () => {
    // v1：完整 manifest（都带 cloudFileId）→ 建立引用基线，无挂起
    await editAttachments([
      { fileName: `sha_${SHA_A}.png`, cloudFileId: 'held-a', originalName: 'receipt.png' },
      { fileName: 'other-local.png', cloudFileId: 'held-b', originalName: 'receipt.png' },
    ]);
    expect(gcRow().attachment_gc_after).toBeNull();
    expect(attachmentIds()).toEqual(['held-a', 'held-b']);

    // v2：草稿 manifest（无 cloudFileId 占位）→ a/b 都被移除 → 全部挂起 1 天
    const pending = [{ fileName: `sha_${SHA_A}.png`, originalName: 'receipt.png' }];
    await editAttachments(pending);
    const row2 = gcRow();
    expect(row2.attachment_gc_after).toBeTruthy();
    expect(Object.keys(JSON.parse(row2.pending_attachment_gc_json ?? '{}')).sort()).toEqual(['held-a', 'held-b']);
    expect(attachmentIds()).toEqual(['held-a', 'held-b']);

    // v3：持久上传失败不延长宽限期（deadline 保持）
    const deadline = gcRow().attachment_gc_after;
    await editAttachments(pending);
    expect(gcRow().attachment_gc_after).toBe(deadline);

    // 到期 sweeper：a 的 sha 命中仍在上传的占位条目 → 保留；b 无匹配 → 回收
    sqlite.prepare("UPDATE read_tx_projection SET attachment_gc_after = ? WHERE ledger_id = 'ledger-1' AND sync_id = 'bill'")
      .run(new Date(Date.now() - 1000).toISOString());
    const r2Deletes: string[] = [];
    const r2Stub = { delete: async (key: string) => { r2Deletes.push(key); } } as unknown as R2Bucket;
    const processed = await expirePendingAttachmentGc(db, { R2: r2Stub });
    expect(processed).toBe(1);
    const row4 = gcRow();
    expect(row4.attachment_gc_after).toBeNull();
    expect(Object.keys(JSON.parse(row4.pending_attachment_gc_json ?? '{}'))).toEqual(['held-a']);
    expect(attachmentIds()).toEqual(['held-a']);

    // v4：完整空 manifest → 立即 GC 掉最后一个真实引用
    await editAttachments([]);
    expect(attachmentIds()).toEqual([]);
  });
});

describe('同步批次内附件 GC 时机（同批多交易共享/转移引用）', () => {
  async function pushChanges(changes: unknown[], extraEnv: Record<string, unknown> = {}): Promise<void> {
    const res = await app.request('/api/v1/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: 'd1', changes }),
    }, { DB: db, JWT_SECRET: 'x', ...extraEnv } as never);
    expect(res.status).toBe(200);
  }

  function seedTx(syncId: string, attachments: unknown[] | null, pending: Record<string, string[]> | null = null) {
    sqlite.prepare(
      `INSERT OR REPLACE INTO read_tx_projection
        (ledger_id, sync_id, user_id, tx_type, amount, happened_at, attachments_json,
         pending_attachment_gc_json, attachment_gc_after, tx_index)
       VALUES ('ledger-1', ?, 'user-1', 'expense', 1, '2026-01-01T00:00:00Z', ?, ?, ? , 0)`
    ).run(
      syncId,
      attachments ? JSON.stringify(attachments) : null,
      pending ? JSON.stringify(pending) : null,
      pending ? new Date(Date.now() + 86400000).toISOString() : null,
    );
  }

  function attachmentExists(id: string): boolean {
    return Boolean(sqlite.prepare('SELECT 1 FROM attachment_files WHERE id = ?').get(id));
  }

  it('同批删除多笔共享同一附件的交易 → flush 后附件应被清理', async () => {
    sqlite.prepare(
      "INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('shared-x', 'ledger-1', 'user-1', 'sha-x', 'x.bin', 'transaction')"
    ).run();
    seedTx('tx-d1', [{ cloudFileId: 'shared-x', fileName: 'a.png' }]);
    seedTx('tx-d2', [{ cloudFileId: 'shared-x', fileName: 'a.png' }]);
    const now = new Date(Date.now() + 60000).toISOString();

    await pushChanges([
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-d1', action: 'delete', payload: {}, updated_at: now },
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-d2', action: 'delete', payload: {}, updated_at: now },
    ]);

    expect(attachmentExists('shared-x')).toBe(false);
  });

  it('同步删除交易 → 附件原图与 R2 缩略图缓存一并删除', async () => {
    const sha = createHash('sha256').update('thumb source').digest('hex');
    sqlite.prepare(
      "INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('shared-t', 'ledger-1', 'user-1', ?, 'attachments/shared-t.png', 'transaction')"
    ).run(sha);
    seedTx('tx-t', [{ cloudFileId: 'shared-t', fileName: 't.png' }]);
    const deleted: string[] = [];
    const r2 = { delete: async (key: string) => { deleted.push(key); } } as unknown as R2Bucket;
    const now = new Date(Date.now() + 60000).toISOString();

    await pushChanges([
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-t', action: 'delete', payload: {}, updated_at: now },
    ], { R2: r2 });

    expect(attachmentExists('shared-t')).toBe(false);
    expect(deleted).toContain('beecount/attachments/shared-t.png');
    expect(deleted).toContain(`beecount/thumbnails/v1/shared-t_${sha}.jpg`);
  });

  it('同批 A 交易移除附件、B 交易重新引用同一附件 → 附件必须保留', async () => {
    sqlite.prepare(
      "INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('shared-y', 'ledger-1', 'user-1', 'sha-y', 'y.bin', 'transaction')"
    ).run();
    seedTx('tx-a', [{ cloudFileId: 'shared-y', fileName: 'a.png' }]);
    seedTx('tx-b', []);
    const now = new Date(Date.now() + 60000).toISOString();
    const base = { type: 'expense', amount: 1, happenedAt: '2026-01-01T00:00:00Z' };

    await pushChanges([
      {
        ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-a',
        action: 'upsert', updated_at: now,
        payload: { syncId: 'tx-a', ...base, attachments: [] },
      },
      {
        ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-b',
        action: 'upsert', updated_at: now,
        payload: { syncId: 'tx-b', ...base, amount: 2, attachments: [{ cloudFileId: 'shared-y', fileName: 'a.png' }] },
      },
    ]);

    expect(attachmentExists('shared-y')).toBe(true);
  });

  it('删除交易时也会清理 pending_attachment_gc_json 中挂起的附件', async () => {
    sqlite.prepare(
      "INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('pending-z', 'ledger-1', 'user-1', 'sha-z', 'z.bin', 'transaction')"
    ).run();
    seedTx('tx-pending', null, { 'pending-z': ['z.png'] });
    const now = new Date(Date.now() + 60000).toISOString();

    await pushChanges([
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-pending', action: 'delete', payload: {}, updated_at: now },
    ]);

    expect(attachmentExists('pending-z')).toBe(false);
  });

  it('App sha_ 文件名支持非 .jpg 后缀（如 .png）', async () => {
    const sha = 'a'.repeat(64);
    sqlite.prepare(
      "INSERT INTO attachment_files (id, ledger_id, user_id, sha256, storage_path, attachment_kind) VALUES ('sha-png', 'ledger-1', 'user-1', ?, 'p.bin', 'transaction')"
    ).run(sha);
    seedTx('tx-png', [{ fileName: `sha_${sha}.png` }]);
    const now = new Date(Date.now() + 60000).toISOString();

    await pushChanges([
      { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-png', action: 'delete', payload: {}, updated_at: now },
    ]);

    expect(attachmentExists('sha-png')).toBe(false);
  });
});

describe('同时间戳交易顺序稳定性', () => {
  it('更新交易不能改变投影 rowid/同 happened_at 排序（与 App 本地 id 顺序一致）', async () => {
    const basePayload = {
      type: 'expense',
      amount: 1,
      happenedAt: '2026-09-29T16:00:00.000Z',
    };
    const now = new Date(Date.now() + 60000).toISOString();
    const res1 = await app.request('/api/v1/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: 'd1',
        changes: [
          { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-o1', action: 'upsert', updated_at: now, payload: { syncId: 'tx-o1', ...basePayload, note: '一' } },
          { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-o2', action: 'upsert', updated_at: now, payload: { syncId: 'tx-o2', ...basePayload, note: '二' } },
          { ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-o3', action: 'upsert', updated_at: now, payload: { syncId: 'tx-o3', ...basePayload, note: '三' } },
        ],
      }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(res1.status).toBe(200);

    const orderBefore = (sqlite.prepare(
      "SELECT sync_id FROM read_tx_projection WHERE ledger_id = 'ledger-1' ORDER BY happened_at DESC, tx_index DESC"
    ).all() as Array<{ sync_id: string }>).map(r => r.sync_id);
    expect(orderBefore).toEqual(['tx-o1', 'tx-o2', 'tx-o3']);
    const rowidBefore = (sqlite.prepare(
      "SELECT rowid AS r FROM read_tx_projection WHERE ledger_id = 'ledger-1' AND sync_id = 'tx-o1'"
    ).get() as { r: number }).r;

    // 编辑第一笔（例如补传附件/改备注）：rowid 必须保持不变，否则 Web 列表顺序会跳到末尾
    const later = new Date(Date.now() + 120000).toISOString();
    const res2 = await app.request('/api/v1/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: 'd1',
        changes: [{
          ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'tx-o1',
          action: 'upsert', updated_at: later,
          payload: { syncId: 'tx-o1', ...basePayload, note: '一（已编辑）' },
        }],
      }),
    }, { DB: db, JWT_SECRET: 'x' });
    expect(res2.status).toBe(200);

    const rowidAfter = (sqlite.prepare(
      "SELECT rowid AS r FROM read_tx_projection WHERE ledger_id = 'ledger-1' AND sync_id = 'tx-o1'"
    ).get() as { r: number }).r;
    expect(rowidAfter).toBe(rowidBefore);
    const orderAfter = (sqlite.prepare(
      "SELECT sync_id FROM read_tx_projection WHERE ledger_id = 'ledger-1' ORDER BY happened_at DESC, tx_index DESC"
    ).all() as Array<{ sync_id: string }>).map(r => r.sync_id);
    expect(orderAfter).toEqual(['tx-o1', 'tx-o2', 'tx-o3']);
  });
});
