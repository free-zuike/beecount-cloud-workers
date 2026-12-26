// 移植上游 tests/test_backup_artifacts.py + test_restore_device_history.py（还原部分）
// upload-db / upload-snapshot / artifacts 列表 / create / restore 全链路。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { authMiddleware } from '../src/middleware/auth';
import authRouter from '../src/routes/auth';
import adminRouter from '../src/routes/admin';
import adminBackupRouter, { adminBackupsRouter } from '../src/routes/admin_backup';

const TEST_JWT_SECRET = 'test-secret-key-for-testing';
const TEST_PASSWORD = '12345678';

const DDL = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
    is_admin BOOLEAN DEFAULT 0 NOT NULL, is_enabled BOOLEAN DEFAULT 1 NOT NULL,
    created_at TEXT DEFAULT (datetime('now')) NOT NULL, totp_enabled BOOLEAN DEFAULT 0 NOT NULL
  );
  CREATE TABLE user_profiles (
    user_id TEXT UNIQUE NOT NULL, display_name TEXT, avatar_file_id TEXT,
    avatar_version INTEGER DEFAULT 0, appearance_json TEXT, ai_config_json TEXT, primary_currency TEXT
  );
  CREATE TABLE refresh_tokens (
    id TEXT PRIMARY KEY, user_id TEXT, device_id TEXT, token_hash TEXT UNIQUE NOT NULL,
    expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT
  );
  CREATE TABLE devices (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT DEFAULT 'Unknown Device',
    platform TEXT DEFAULT 'unknown', app_version TEXT, os_version TEXT, device_model TEXT,
    last_ip TEXT, last_seen_at TEXT NOT NULL, revoked_at TEXT,
    created_at TEXT DEFAULT (datetime('now')) NOT NULL
  );
  CREATE TABLE ledgers (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT,
    currency TEXT DEFAULT 'CNY' NOT NULL, month_start_day INTEGER DEFAULT 1,
    created_at TEXT, UNIQUE(user_id, external_id)
  );
  CREATE TABLE ledger_members (
    ledger_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, joined_at TEXT
  );
  CREATE TABLE sync_changes (
    change_id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, ledger_id TEXT,
    entity_type TEXT NOT NULL, entity_sync_id TEXT NOT NULL, action TEXT NOT NULL,
    payload_json TEXT NOT NULL, updated_at TEXT NOT NULL,
    updated_by_device_id TEXT, updated_by_user_id TEXT,
    scope TEXT DEFAULT 'ledger' NOT NULL
  );
  CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, ledger_id TEXT, action TEXT NOT NULL,
    metadata_json TEXT, created_at TEXT
  );
  CREATE TABLE backup_snapshots (
    id TEXT PRIMARY KEY, user_id TEXT, ledger_id TEXT, snapshot_json TEXT NOT NULL,
    note TEXT, created_at TEXT
  );
  CREATE TABLE backup_artifacts (
    id TEXT PRIMARY KEY, user_id TEXT, ledger_id TEXT, kind TEXT NOT NULL, file_name TEXT NOT NULL,
    storage_path TEXT NOT NULL, content_type TEXT, checksum_sha256 TEXT NOT NULL,
    size_bytes INTEGER DEFAULT 0, metadata_json TEXT, created_at TEXT
  );
  CREATE TABLE read_tx_projection (
    ledger_id TEXT NOT NULL, sync_id TEXT NOT NULL, user_id TEXT NOT NULL, tx_type TEXT, amount REAL, happened_at TEXT, note TEXT,
    category_sync_id TEXT, category_name TEXT, category_kind TEXT,
    account_sync_id TEXT, account_name TEXT,
    from_account_sync_id TEXT, from_account_name TEXT,
    to_account_sync_id TEXT, to_account_name TEXT,
    tags_csv TEXT, tag_sync_ids_json TEXT, attachments_json TEXT, pending_attachment_gc_json TEXT, attachment_gc_after TEXT, tx_index INTEGER, source_change_id INTEGER,
    exclude_from_stats INTEGER, exclude_from_budget INTEGER,
    created_by_user_id TEXT, last_edited_by_user_id TEXT, currency_code TEXT, native_amount REAL,
    PRIMARY KEY (ledger_id, sync_id)
  );
  CREATE TABLE user_account_projection (
      exclude_from_total INTEGER DEFAULT 0,
    billing_day_rule TEXT,
    sync_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT, account_type TEXT, currency TEXT,
    initial_balance REAL, note TEXT, credit_limit REAL, billing_day INTEGER, payment_due_day INTEGER,
    bank_name TEXT, card_last_four TEXT, hidden INTEGER NOT NULL DEFAULT 0, source_change_id INTEGER DEFAULT 0,
    PRIMARY KEY (user_id, sync_id)
  );
  CREATE TABLE user_category_projection (
    sync_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT, kind TEXT, level INTEGER, sort_order INTEGER,
    icon TEXT, icon_type TEXT, custom_icon_path TEXT, icon_cloud_file_id TEXT, icon_cloud_sha256 TEXT,
    parent_name TEXT, parent_sync_id TEXT, source_change_id INTEGER DEFAULT 0,
    PRIMARY KEY (user_id, sync_id)
  );
  CREATE TABLE user_tag_projection (
    sync_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT, color TEXT, source_change_id INTEGER,
    PRIMARY KEY (user_id, sync_id)
  );
  CREATE TABLE read_budget_projection (
    ledger_id TEXT NOT NULL, sync_id TEXT NOT NULL, user_id TEXT, budget_type TEXT,
    category_sync_id TEXT, amount REAL, period TEXT, start_day INTEGER, enabled INTEGER DEFAULT 1,
    source_change_id INTEGER DEFAULT 0, PRIMARY KEY (ledger_id, sync_id)
  );
`;

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: any }>;
let env: { DB: D1Database; JWT_SECRET: string; REGISTRATION_ENABLED?: string };

function makeD1(s: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const statement = s.prepare(sql);
      let params: unknown[] = [];
      return {
        bind(...values: unknown[]) { params = values; return this; },
        async run() {
          const r = statement.run(...(params as never[]));
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
        },
        async first<T = unknown>() {
          const row = statement.get(...(params as never[])) as T | undefined;
          return row ?? null;
        },
        async all<T = unknown>() {
          return { results: statement.all(...(params as never[])) as T[] };
        },
      };
    },
    async batch(stmts: { run(): Promise<unknown> }[]) {
      s.exec('BEGIN');
      try {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        s.exec('COMMIT');
        return out;
      } catch (e) {
        s.exec('ROLLBACK');
        throw e;
      }
    },
  } as unknown as D1Database;
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(DDL);
  db = makeD1(sqlite);
  env = { DB: db, JWT_SECRET: TEST_JWT_SECRET, REGISTRATION_ENABLED: 'true' };
  app = new Hono<{ Bindings: any }>();
  app.use('/api/v1/*', authMiddleware as any);
  app.route('/api/v1/auth', authRouter);
  app.route('/api/v1/admin/backup', adminBackupRouter);
  app.route('/api/v1/admin', adminBackupsRouter);
  app.route('/api/v1/admin', adminRouter);
});

afterEach(() => sqlite.close());

async function api(method: string, path: string, init?: { token?: string; form?: FormData; body?: unknown }): Promise<Response> {
  const headers: Record<string, string> = {};
  headers['CF-Connecting-IP'] = '127.0.0.1';
  if (init?.token) headers['Authorization'] = `Bearer ${init.token}`;
  if (init?.body !== undefined) headers['Content-Type'] = 'application/json';
  const reqInit: RequestInit = { method, headers };
  if (init?.form) reqInit.body = init.form;
  if (init?.body !== undefined) reqInit.body = JSON.stringify(init.body);
  return app.request(path, reqInit, env);
}

async function register(email: string, clientType: 'web' | 'app' = 'web'): Promise<any> {
  const res = await api('POST', '/api/v1/auth/register', {
    body: {
      email,
      password: TEST_PASSWORD,
      client_type: clientType,
      device_name: `pytest-${clientType}`,
      platform: clientType === 'web' ? 'web' : 'ios',
    },
  });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.access_token).toBeDefined();
  return body;
}

function seedLedger(userId: string, internalId: string, externalId: string): void {
  sqlite.prepare(
    'INSERT INTO ledgers (id, user_id, external_id, name, currency) VALUES (?, ?, ?, ?, ?)',
  ).run(internalId, userId, externalId, 'Ledger Backup', 'CNY');
  sqlite.prepare(
    "INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
  ).run(internalId, userId, '2025-01-01T00:00:00Z');
}

describe('备份产物与恢复链路（移植上游 test_backup_artifacts.py）', () => {
  it('上传 db / snapshot、列出 artifacts、restore 走 ledger_snapshot payload + SyncChange', async () => {
    const owner = await register('owner@example.com');
    const ownerToken = owner.access_token as string;
    const ownerUserId = owner.user.id as string;
    seedLedger(ownerUserId, 'ledger-internal', 'ledger-backup');

    const fd = new FormData();
    fd.append('ledger_id', 'ledger-backup');
    fd.append('note', 'nightly-db');
    fd.append('metadata', JSON.stringify({ channel: 'mobile' }));
    fd.append('file', new File(['sqlite-payload'], 'ledger-backup.sqlite3', { type: 'application/octet-stream' }));
    const uploadDb = await api('POST', '/api/v1/admin/backups/upload-db', { token: ownerToken, form: fd });
    expect(uploadDb.status).toBe(200);
    const dbUpload = await uploadDb.json() as any;
    expect(dbUpload.kind).toBe('db');
    expect(dbUpload.ledger_id).toBe('ledger-backup');
    expect(dbUpload.snapshot_id).toBeNull();
    expect(dbUpload.note).toBe('nightly-db');
    expect(dbUpload.file_name).toBe('ledger-backup.sqlite3');
    expect(dbUpload.content_type).toBe('application/octet-stream');
    expect(dbUpload.size).toBe('sqlite-payload'.length);
    expect(dbUpload.metadata).toEqual({ channel: 'mobile' });
    expect(dbUpload.created_by).toBe(ownerUserId);

    const uploadSnapshot = await api('POST', '/api/v1/admin/backups/upload-snapshot', {
      token: ownerToken,
      body: {
        ledger_id: 'ledger-backup',
        payload: {
          ledgerName: 'Ledger Backup',
          currency: 'CNY',
          count: 1,
          items: [],
          accounts: [],
          categories: [],
          tags: [],
        },
        note: 'nightly-snapshot',
        metadata: { channel: 'mobile' },
      },
    });
    expect(uploadSnapshot.status).toBe(200);
    const snapUpload = await uploadSnapshot.json() as any;
    expect(snapUpload.kind).toBe('snapshot');
    expect(snapUpload.snapshot_id).toBeTruthy();
    expect(snapUpload.note).toBe('nightly-snapshot');
    expect(snapUpload.metadata).toEqual({ channel: 'mobile' });
    expect(snapUpload.created_by).toBe(ownerUserId);

    const dbRow = sqlite.prepare("SELECT id, ledger_id, kind, metadata_json FROM backup_artifacts WHERE kind = 'db'").get() as any;
    expect(dbRow.ledger_id).toBe('ledger-internal');
    expect(JSON.parse(dbRow.metadata_json).note).toBe('nightly-db');
    const snapRow = sqlite.prepare("SELECT id, ledger_id, kind, metadata_json FROM backup_artifacts WHERE kind = 'snapshot'").get() as any;
    expect(JSON.parse(snapRow.metadata_json).note).toBe('nightly-snapshot');

    // upload-snapshot 同时写 BackupSnapshot：snapshot_json 是 normalized payload
    const storedSnap = sqlite.prepare('SELECT snapshot_json, ledger_id, note FROM backup_snapshots WHERE id = ?')
      .get(snapUpload.snapshot_id) as any;
    expect(storedSnap.ledger_id).toBe('ledger-internal');
    expect(storedSnap.note).toBe('nightly-snapshot');
    const parsedStored = JSON.parse(storedSnap.snapshot_json);
    expect(parsedStored.metadata).toMatchObject({ channel: 'mobile', note: 'nightly-snapshot' });
    expect(JSON.parse(parsedStored.content)).toMatchObject({ ledgerName: 'Ledger Backup', currency: 'CNY' });

    const listAll = await api('GET', '/api/v1/admin/backups/artifacts', { token: ownerToken });
    expect(listAll.status).toBe(200);
    const items = await listAll.json() as any[];
    expect(items.length).toBe(2);
    expect(new Set(items.map((r) => r.kind))).toEqual(new Set(['db', 'snapshot']));
    const itemByKind = new Map(items.map((r) => [r.kind, r]));
    expect(itemByKind.get('db').note).toBe('nightly-db');
    expect(itemByKind.get('snapshot').note).toBe('nightly-snapshot');
    expect(itemByKind.get('snapshot').ledger_id).toBe('ledger-backup');

    const listByLedger = await api('GET', '/api/v1/admin/backups/artifacts?ledger_id=ledger-backup', { token: ownerToken });
    expect((await listByLedger.json() as any[]).length).toBe(2);
    const listMissingLedger = await api('GET', '/api/v1/admin/backups/artifacts?ledger_id=nope', { token: ownerToken });
    expect(listMissingLedger.status).toBe(404);
    const listBadKind = await api('GET', '/api/v1/admin/backups/artifacts?kind=bad', { token: ownerToken });
    expect(listBadKind.status).toBe(422);

    const restore = await api('POST', '/api/v1/admin/backups/restore', {
      token: ownerToken,
      body: { snapshot_id: snapUpload.snapshot_id },
    });
    expect(restore.status).toBe(200);
    const restoreBody = await restore.json() as any;
    expect(restoreBody.restored).toBe(true);
    expect(restoreBody.ledger_id).toBe('ledger-backup');
    expect(restoreBody.change_id).toBeGreaterThan(0);

    const restoreChange = sqlite.prepare('SELECT * FROM sync_changes WHERE change_id = ?').get(restoreBody.change_id) as any;
    expect(restoreChange.ledger_id).toBe('ledger-internal');
    expect(restoreChange.entity_type).toBe('ledger_snapshot');
    expect(restoreChange.entity_sync_id).toBe('ledger_snapshot_restore');
    expect(restoreChange.action).toBe('upsert');
    expect(restoreChange.updated_by_device_id).toBeNull();
    expect(restoreChange.updated_by_user_id).toBe(ownerUserId);
    expect(restoreChange.scope).toBe('ledger');

    const audit = sqlite.prepare("SELECT * FROM audit_logs WHERE action = 'backup_restore'").get() as any;
    expect(JSON.parse(audit.metadata_json)).toEqual({ snapshotId: snapUpload.snapshot_id });
    const auditUploadDb = sqlite.prepare("SELECT * FROM audit_logs WHERE action = 'backup_upload_db'").get() as any;
    expect(JSON.parse(auditUploadDb.metadata_json)).toMatchObject({
      ledgerId: 'ledger-backup', artifactId: dbRow.id, size: 'sqlite-payload'.length,
    });
  });

  it('upload 不要求 admin；app token 允许 upload/artifacts，但 create/restore 需 ops_write', async () => {
    const appUser = await register('app-user@example.com', 'app');
    const appToken = appUser.access_token as string;
    const appUserId = appUser.user.id as string;
    seedLedger(appUserId, 'ledger-i', 'ledger-ext');

    // 缺少 ledger_id → 422
    const fdNoLedger = new FormData();
    fdNoLedger.append('file', new File(['x'], 'a.db', { type: 'application/octet-stream' }));
    expect((await api('POST', '/api/v1/admin/backups/upload-db', { token: appToken, form: fdNoLedger })).status).toBe(422);

    // app token (app_write) 可上传到自己账本，无需 admin
    const fd = new FormData();
    fd.append('ledger_id', 'ledger-ext');
    fd.append('file', new File(['x'], 'a.db', { type: 'application/octet-stream' }));
    const upload = await api('POST', '/api/v1/admin/backups/upload-db', { token: appToken, form: fd });
    expect(upload.status).toBe(200);
    expect(sqlite.prepare("SELECT COUNT(*) AS cnt FROM backup_artifacts WHERE kind = 'db' AND user_id = ?").get(appUserId))
      .toEqual({ cnt: 1 });

    const list = await api('GET', '/api/v1/admin/backups/artifacts', { token: appToken });
    expect(list.status).toBe(200);

    // 空文件 400 / 非法 metadata 400
    const fdEmpty = new FormData();
    fdEmpty.append('ledger_id', 'ledger-ext');
    fdEmpty.append('file', new File([''], 'e.db', { type: 'application/octet-stream' }));
    const emptyRes = await api('POST', '/api/v1/admin/backups/upload-db', { token: appToken, form: fdEmpty });
    expect(emptyRes.status).toBe(400);
    expect((await emptyRes.json() as any).detail).toBe('Backup file is empty');

    const fdBadMeta = new FormData();
    fdBadMeta.append('ledger_id', 'ledger-ext');
    fdBadMeta.append('metadata', '{bad');
    fdBadMeta.append('file', new File(['x'], 'a.db', { type: 'application/octet-stream' }));
    const badMeta = await api('POST', '/api/v1/admin/backups/upload-db', { token: appToken, form: fdBadMeta });
    expect(badMeta.status).toBe(400);
    expect((await badMeta.json() as any).detail).toBe('Backup metadata must be valid JSON');

    // 非成员账本 → 404
    const outsider = await register('outsider@example.com', 'app');
    const outsiderFd = new FormData();
    outsiderFd.append('ledger_id', 'ledger-ext');
    outsiderFd.append('file', new File(['x'], 'a.db', { type: 'application/octet-stream' }));
    const denied = await api('POST', '/api/v1/admin/backups/upload-db', {
      token: outsider.access_token as string, form: outsiderFd,
    });
    expect(denied.status).toBe(404);
    expect((await denied.json() as any).detail).toBe('Ledger not found');

    // app token（只有 app_write）访问 create/restore → 403 Insufficient scope
    const createApp = await api('POST', '/api/v1/admin/backups/create', {
      token: appToken, body: { ledger_id: 'ledger-ext' },
    });
    expect(createApp.status).toBe(403);
    const restoreApp = await api('POST', '/api/v1/admin/backups/restore', {
      token: appToken, body: { snapshot_id: 'x' },
    });
    expect(restoreApp.status).toBe(403);

    // 非 admin 的 web token（含 ops_write）没有快照 → 404 No snapshot for ledger
    const webUser = await register('web-user@example.com', 'web');
    seedLedger(webUser.user.id as string, 'ledger-w', 'ledger-w-ext');
    const createWeb = await api('POST', '/api/v1/admin/backups/create', {
      token: webUser.access_token as string, body: { ledger_id: 'ledger-w-ext' },
    });
    expect(createWeb.status).toBe(404);
    expect((await createWeb.json() as any).detail).toBe('No snapshot for ledger');

    // 单数旧路径不存在（用管理员通过 backupRouter 的 admin 门禁后落到 404）
    sqlite.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(webUser.user.id as string);
    const legacy = await api('POST', '/api/v1/admin/backup/upload-db', { token: webUser.access_token as string, form: fd });
    expect(legacy.status).toBe(404);
  });
});

describe('restore 投影重建（对齐上游 projection.rebuild_from_snapshot）', () => {
  it('payload.content 按 items/accounts/categories/tags/budgets 回填，truncate 仅 ledger-scoped', async () => {
    const owner = await register('restore-full@example.com');
    const ownerToken = owner.access_token as string;
    const ownerUserId = owner.user.id as string;
    seedLedger(ownerUserId, 'L-full', 'L-full-ext');

    // 另一账本 + 本账本的 stale tx（restore 只清本账本）
    sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency) VALUES ('L-other', ?, 'L-other-ext', 'Other', 'CNY')").run(ownerUserId);
    sqlite.prepare(
      `INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note, tx_index, source_change_id, exclude_from_stats, exclude_from_budget)
       VALUES ('L-other', 'keep', ?, 'expense', 1, '2026-01-01T00:00:00Z', 'k', 0, 0, 0, 0)`,
    ).run(ownerUserId);
    sqlite.prepare(
      `INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note, tx_index, source_change_id, exclude_from_stats, exclude_from_budget)
       VALUES ('L-full', 'stale', ?, 'expense', 2, '2026-01-01T00:00:00Z', 'old', 0, 0, 0, 0)`,
    ).run(ownerUserId);

    const snapshot = {
      ledgerSyncId: 'L-full-ext',
      ledgerName: 'Full',
      currency: 'CNY',
      monthStartDay: 1,
      count: 1,
      items: [{
        syncId: 'x1', type: 'expense', amount: 10, happenedAt: '2026-05-01T00:00:00Z', note: 'n',
        categoryId: 'c1', categoryName: '餐饮', categoryKind: 'expense',
        accountId: 'a1', accountName: '现金',
        tags: '午饭', tagIds: ['t1'],
        excludeFromStats: false, excludeFromBudget: false,
        createdByUserId: ownerUserId, currencyCode: 'CNY', nativeAmount: 10,
      }],
      accounts: [{ syncId: 'a1', name: '现金', type: 'asset', currency: 'CNY', initialBalance: 0, hidden: false }],
      categories: [{ syncId: 'c1', name: '餐饮', kind: 'expense', level: 1, sortOrder: 0, icon: 'restaurant', iconType: 'material' }],
      tags: [{ syncId: 't1', name: '午饭', color: '#ffffff' }],
      budgets: [{ syncId: 'b1', type: 'monthly', categoryId: 'c1', amount: 100, period: 'monthly', startDay: 1, enabled: true }],
    };
    sqlite.prepare('INSERT INTO backup_snapshots (id, user_id, ledger_id, snapshot_json) VALUES (?, ?, ?, ?)')
      .run('snap-full', ownerUserId, 'L-full', JSON.stringify({ content: JSON.stringify(snapshot), metadata: { source: 'test' } }));

    const restore = await api('POST', '/api/v1/admin/backups/restore', {
      token: ownerToken,
      body: { snapshot_id: 'snap-full' },
    });
    expect(restore.status).toBe(200);
    const restoreBody = await restore.json() as any;
    const changeId = restoreBody.change_id as number;

    expect(sqlite.prepare("SELECT sync_id FROM read_tx_projection WHERE ledger_id = 'L-full' AND sync_id = 'stale'").get()).toBeUndefined();
    expect(sqlite.prepare("SELECT sync_id FROM read_tx_projection WHERE ledger_id = 'L-other' AND sync_id = 'keep'").get()).toBeTruthy();
    const tx = sqlite.prepare("SELECT * FROM read_tx_projection WHERE ledger_id = 'L-full' AND sync_id = 'x1'").get() as any;
    expect(tx).toBeTruthy();
    expect(tx.source_change_id).toBe(changeId);
    expect(tx.tags_csv).toBe('午饭');
    expect(tx.tag_sync_ids_json).toBe('["t1"]');
    expect(tx.created_by_user_id).toBe(ownerUserId);
    const acc = sqlite.prepare('SELECT sync_id, source_change_id, account_type FROM user_account_projection WHERE user_id = ? AND sync_id = ?').get(ownerUserId, 'a1') as any;
    expect(acc.account_type).toBe('asset');
    expect(acc.source_change_id).toBe(changeId);
    const cat = sqlite.prepare('SELECT sync_id, source_change_id, icon FROM user_category_projection WHERE user_id = ? AND sync_id = ?').get(ownerUserId, 'c1') as any;
    expect(cat.icon).toBe('restaurant');
    expect(cat.source_change_id).toBe(changeId);
    const tag = sqlite.prepare('SELECT sync_id, source_change_id FROM user_tag_projection WHERE user_id = ? AND sync_id = ?').get(ownerUserId, 't1') as any;
    expect(tag.source_change_id).toBe(changeId);
    const bud = sqlite.prepare('SELECT sync_id, source_change_id, enabled FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?').get('L-full', 'b1') as any;
    expect(bud.enabled).toBe(1);
    expect(bud.source_change_id).toBe(changeId);
  });

  it('create 复制最新 ledger_snapshot 的 payload_json（200）；restore 回填后缺失数组安全', async () => {
    const owner = await register('e2e-restore@example.com');
    const ownerToken = owner.access_token as string;
    const ownerUserId = owner.user.id as string;
    seedLedger(ownerUserId, 'L1-i', 'L1');

    const snapshot = {
      ledgerSyncId: 'L1',
      count: 1,
      items: [{
        syncId: 'x1', type: 'expense', amount: 10, happenedAt: '2026-05-01T00:00:00Z',
        note: 'n', accountId: 'a1', accountName: '现金', categoryId: 'c1', categoryName: '餐饮', categoryKind: 'expense',
      }],
    };
    const olderPayload = { content: JSON.stringify({ items: [] }), metadata: { source: 'old' } };
    const latestPayload = { content: JSON.stringify(snapshot), metadata: { source: 'web' } };
    sqlite.prepare(
      `INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, scope)
       VALUES (?, 'L1-i', 'ledger_snapshot', 'L1', 'upsert', ?, '2026-05-01T00:00:00Z', 'ledger')`,
    ).run(ownerUserId, JSON.stringify(olderPayload));
    const latestChange = sqlite.prepare(
      `INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, scope)
       VALUES (?, 'L1-i', 'ledger_snapshot', 'L1', 'upsert', ?, '2026-05-02T00:00:00Z', 'ledger')`,
    ).run(ownerUserId, JSON.stringify(latestPayload));

    const create = await api('POST', '/api/v1/admin/backups/create', {
      token: ownerToken, body: { ledger_id: 'L1', note: 'manual' },
    });
    expect(create.status).toBe(200);
    const createBody = await create.json() as any;
    expect(createBody.ledger_id).toBe('L1');
    expect(createBody.snapshot_id).toBeTruthy();
    const stored = sqlite.prepare('SELECT snapshot_json, note, ledger_id FROM backup_snapshots WHERE id = ?')
      .get(createBody.snapshot_id) as any;
    expect(stored.ledger_id).toBe('L1-i');
    expect(stored.note).toBe('manual');
    expect(JSON.parse(stored.snapshot_json)).toEqual(latestPayload);
    const audit = sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE action = 'backup_create'").get() as any;
    expect(JSON.parse(audit.metadata_json)).toEqual({ ledgerId: 'L1', snapshotId: createBody.snapshot_id });

    // 清空本账本 projection 后 restore
    sqlite.prepare("DELETE FROM read_tx_projection WHERE ledger_id = 'L1-i'").run();
    sqlite.prepare('DELETE FROM user_account_projection WHERE user_id = ?').run(ownerUserId);
    sqlite.prepare('DELETE FROM user_category_projection WHERE user_id = ?').run(ownerUserId);
    sqlite.prepare('DELETE FROM user_tag_projection WHERE user_id = ?').run(ownerUserId);
    sqlite.prepare("DELETE FROM read_budget_projection WHERE ledger_id = 'L1-i'").run();

    const restore = await api('POST', '/api/v1/admin/backups/restore', {
      token: ownerToken, body: { snapshot_id: createBody.snapshot_id, device_id: 'dev-web' },
    });
    expect(restore.status).toBe(200);
    const restoreBody = await restore.json() as any;
    expect(restoreBody.restored).toBe(true);
    expect(restoreBody.ledger_id).toBe('L1');
    const changeRow = sqlite.prepare('SELECT * FROM sync_changes WHERE change_id = ?').get(restoreBody.change_id) as any;
    expect(changeRow.updated_by_device_id).toBe('dev-web');
    expect(JSON.parse(changeRow.payload_json)).toEqual(latestPayload);

    const tx = sqlite.prepare("SELECT * FROM read_tx_projection WHERE ledger_id = 'L1-i' AND sync_id = 'x1'").get() as any;
    expect(tx).toBeTruthy();
    // item 自带 accountId 时直接写入；缺 accounts 数组不清空 user-global
    expect(tx.account_sync_id).toBe('a1');
    // 缺失的 accounts/categories/tags/budgets 数组不报错，也不清空 user-global 已有数据
    expect(sqlite.prepare('SELECT COUNT(*) AS cnt FROM user_account_projection WHERE user_id = ?').get(ownerUserId)).toEqual({ cnt: 0 });
  });

  it('owner 之外且非 admin 不能 restore；不存在 snapshot 404', async () => {
    const owner = await register('owner-x@example.com');
    const ownerUserId = owner.user.id as string;
    seedLedger(ownerUserId, 'Lx', 'Lx');
    sqlite.prepare('INSERT INTO backup_snapshots (id, user_id, ledger_id, snapshot_json) VALUES (?, ?, ?, ?)')
      .run('snap-x', ownerUserId, 'Lx', JSON.stringify({ content: '{}' }));

    const other = await register('other-x@example.com');
    const denied = await api('POST', '/api/v1/admin/backups/restore', {
      token: other.access_token as string, body: { snapshot_id: 'snap-x' },
    });
    expect(denied.status).toBe(404);
    expect((await denied.json() as any).detail).toBe('Ledger not found');

    const missing = await api('POST', '/api/v1/admin/backups/restore', {
      token: owner.access_token as string, body: { snapshot_id: 'missing' },
    });
    expect(missing.status).toBe(404);
    expect((await missing.json() as any).detail).toBe('Snapshot not found');
  });
});
