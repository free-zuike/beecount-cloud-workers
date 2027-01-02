/**
 * 备份上传 → 远端下载 → 恢复 端到端自动化测试（mock S3/R2，无需真实凭证）：
 * - uploadBackupToRemote 真实走 S3 签名 PUT
 * - 恢复触发路由从 backup_remotes（掩码 + _secrets）解析真实密钥、下载备份、performRestore
 * - 恢复数据写回 D1，附件上传 R2，恢复记录标记 done
 * - downloadBackupFile 覆盖 OAuth2（OneDrive / Google Drive）路径解析
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { createRealDb, emulateD1ForeignKeys } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import adminBackupRouter from '../src/routes/admin_backup';
import { uploadBackupToRemote, downloadBackupFile } from '../src/services/backup-executor';
import { signS3Request } from '../src/lib/s3';

const USER = 'admin-e2e';
let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: never; Variables: { userId: string } }>;
let originalFetch: typeof fetch;
const env = () => ({ DB: db, JWT_SECRET: 'x' } as never);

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

function makeR2() {
  const store = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const r2 = {
    async put(key: string, data: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
      store.set(key, data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer));
      calls.push(`put:${key}:${opts?.httpMetadata?.contentType ?? ''}`);
      return {};
    },
    async get(key: string) {
      const data = store.get(key);
      if (!data) return null;
      return {
        async arrayBuffer() { return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength); },
        async text() { return new TextDecoder().decode(data); },
      };
    },
    async head(key: string) { return store.has(key) ? {} : null; },
    async delete(key: string) { store.delete(key); calls.push(`delete:${key}`); },
    async list(opts: { prefix?: string } = {}) {
      const prefix = opts.prefix || '';
      return { objects: [...store.keys()].filter(k => k.startsWith(prefix)).map(k => ({ key: k, size: store.get(k)!.length, uploaded: new Date() })) };
    },
  };
  return { r2: r2 as unknown as R2Bucket, store, calls };
}

beforeEach(async () => {
  const real = createRealDb();
  sqlite = real.sqlite;
  db = emulateD1ForeignKeys(real.db);
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin, is_enabled) VALUES (?, 'admin@e2e.local', 'x', 1, 1)").run(USER);
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg-e2e', ?, 'ledger-e2e', 'Original Ledger', 'CNY', 1, '2027-01-01T00:00:00Z')").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg-e2e', ?, 'owner', '2027-01-01T00:00:00Z')").run(USER);
  app = new Hono<{ Bindings: never; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/admin/backup', adminBackupRouter);
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  sqlite.close();
});

describe('备份上传 → 远端下载 → D1/R2 恢复（端到端）', () => {
  it('S3 上传后由恢复触发路由下载并恢复（使用 _secrets 真实密钥）', async () => {
    // 固定 Date 以对比 S3 签名（同一秒内上传/下载签名可复算）
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-03T01:02:03.000Z'));

    // 构造最小备份包：db.json 含恢复目标 ledger/tx/attachment，tar 内带附件
    const userRow = sqlite.prepare('SELECT * FROM users WHERE id = ?').get(USER) as Record<string, unknown>;
    const tables: Record<string, unknown[]> = {
      users: [userRow],
      ledgers: [
        sqlite.prepare("SELECT * FROM ledgers WHERE id = 'lg-e2e'").get(),
        { id: 'lg-restored', user_id: USER, external_id: 'ledger-restored', name: 'Restored Ledger', currency: 'CNY', month_start_day: 1, created_at: '2027-01-02T00:00:00Z' },
      ],
      ledger_members: [
        sqlite.prepare("SELECT * FROM ledger_members WHERE ledger_id = 'lg-e2e'").get(),
        { ledger_id: 'lg-restored', user_id: USER, role: 'owner', joined_at: '2027-01-02T00:00:00Z' },
      ],
      read_tx_projection: [
        { ledger_id: 'lg-restored', sync_id: 'tx-restored', user_id: USER, tx_type: 'expense', amount: 88, happened_at: '2027-01-02T10:00:00.000Z', note: 'restored tx', tx_index: 0, source_change_id: 1 },
      ],
      attachment_files: [
        { id: 'att-restored', ledger_id: 'lg-restored', user_id: USER, sha256: 'a'.repeat(64), size_bytes: 3, mime_type: 'image/png', file_name: 'a.png', storage_path: 'beecount/attachments/lg-restored/a.png', attachment_kind: 'transaction', created_at: '2027-01-02T10:00:00.000Z' },
      ],
    };
    const attachBytes = new Uint8Array([1, 2, 3]);
    const tar = buildTar({
      'meta.json': new TextEncoder().encode('{}'),
      'db.json': new TextEncoder().encode(JSON.stringify({ tables })),
      'beecount/attachments/lg-restored/a.png': attachBytes,
    });
    const backupBytes = new Uint8Array(gzipSync(Buffer.from(tar)));

    // S3 mock：保存 PUT 内容，GET 返回；校验签名用的是真实 secret（非 ******）
    const s3Store = new Map<string, Uint8Array>();
    const requests: Array<{ method: string; url: string; auth: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const auth = new Headers(init?.headers as HeadersInit | undefined).get('authorization') || '';
      requests.push({ method, url, auth });
      if (method === 'PUT') {
        s3Store.set(url, init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer()));
        return new Response('', { status: 200, headers: { ETag: '"etag-1"' } });
      }
      if (method === 'GET') {
        const data = s3Store.get(url);
        return data ? new Response(data, { status: 200 }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const accessKey = 'AKID-E2E';
    const realSecret = 'REAL-SECRET-E2E';
    const uploadConfig = {
      backend_type: 's3', provider: 'Other', endpoint: 'https://s3.example.test',
      bucket: 'bkt-e2e', access_key_id: accessKey, secret_access_key: realSecret, region: 'auto',
      savePath: 'backup',
    };
    const uploaded = await uploadBackupToRemote(backupBytes, false, uploadConfig, USER);
    expect(uploaded.ok, uploaded.message).toBe(true);
    expect(uploaded.key).toBeTruthy();
    expect(uploaded.key!.startsWith('backup/backups/')).toBe(true);
    const backupKey = uploaded.key!;
    const backupUrl = `https://s3.example.test/bkt-e2e/${backupKey}`;
    expect(s3Store.get(backupUrl)).toEqual(backupBytes);

    // 校验上传签名使用真实 secret（复算同时间签名）
    const expectedPut = await signS3Request(accessKey, realSecret, 'auto', 'https://s3.example.test', 'bkt-e2e', backupKey, 'PUT', undefined, 'application/gzip', backupBytes);
    const expectedPutAuth = (expectedPut.headers as Record<string, string>)['Authorization'];
    expect(requests.find(r => r.method === 'PUT')?.auth).toBe(expectedPutAuth);

    // 落库：远端保存掩码 + _secrets（模拟 POST /remotes 存储格式）
    sqlite.prepare(`INSERT INTO backup_remotes (id, user_id, name, backend_type, config_summary, encrypted, created_at, updated_at)
      VALUES (1, ?, 'e2e-s3', 's3', ?, 0, '2027-01-02T00:00:00Z', '2027-01-02T00:00:00Z')`).run(USER, JSON.stringify({
      provider: 'Other', endpoint: 'https://s3.example.test', bucket: 'bkt-e2e',
      access_key_id: accessKey, secret_access_key: '******', region: 'auto', savePath: 'backup',
      _secrets: { secret_access_key: realSecret },
    }));
    const filename = backupKey.split('/').pop()!;
    sqlite.prepare(`INSERT INTO backup_runs (id, user_id, status, bytes_total, backup_filename, started_at)
      VALUES (1, ?, 'succeeded', ?, ?, '2027-01-02T00:00:00Z')`).run(USER, backupBytes.length, filename);
    sqlite.prepare("INSERT INTO backup_run_targets (run_id, remote_id, status) VALUES (1, 1, 'succeeded')").run();
    sqlite.prepare(`INSERT INTO backup_artifacts (id, user_id, ledger_id, kind, file_name, storage_path, content_type, checksum_sha256, size_bytes, metadata_json, created_at)
      VALUES ('art-e2e', ?, 'lg-e2e', 'db', ?, ?, 'application/gzip', '', ?, '{}', '2027-01-02T00:00:00Z')`).run(USER, filename, backupKey, backupBytes.length);
    sqlite.prepare("INSERT INTO backup_restores (id, user_id, run_id, status, created_at) VALUES (1, ?, 1, 'done', '2027-01-02T00:00:00Z')").run(USER);

    const r2 = makeR2();
    const res = await app.request('/api/v1/admin/backup/restores/1/trigger', { method: 'POST' }, { DB: db, JWT_SECRET: 'x', R2: r2.r2 } as never);
    const bodyText = await res.text();
    expect(res.status, bodyText).toBe(200);
    expect(JSON.parse(bodyText).ok).toBe(true);

    // 验证下载请求使用真实 secret 签名（非 ******）
    const getReq = requests.find(r => r.method === 'GET');
    expect(getReq?.url).toBe(backupUrl);
    const expectedGet = await signS3Request(accessKey, realSecret, 'auto', 'https://s3.example.test', 'bkt-e2e', backupKey, 'GET');
    expect(getReq?.auth).toBe((expectedGet.headers as Record<string, string>)['Authorization']);

    // 验证数据恢复结果
    const restoredLedger = sqlite.prepare("SELECT name FROM ledgers WHERE id = 'lg-restored'").get() as { name: string } | undefined;
    expect(restoredLedger?.name).toBe('Restored Ledger');
    const restoredTx = sqlite.prepare("SELECT amount, note FROM read_tx_projection WHERE sync_id = 'tx-restored'").get() as { amount: number; note: string } | undefined;
    expect(restoredTx).toEqual({ amount: 88, note: 'restored tx' });
    expect(sqlite.prepare("SELECT storage_path FROM attachment_files WHERE id = 'att-restored'").get()).toEqual({ storage_path: 'beecount/attachments/lg-restored/a.png' });
    expect(r2.store.get('beecount/attachments/lg-restored/a.png')).toEqual(attachBytes);
    expect(r2.calls.some(c => c.startsWith('put:beecount/attachments/lg-restored/a.png:'))).toBe(true);
    const restoreRow = sqlite.prepare('SELECT status FROM backup_restores WHERE id = 1').get() as { status: string };
    expect(restoreRow.status).toBe('done');
  });
});

describe('downloadBackupFile OAuth2 路径', () => {
  it('OneDrive 可下载备份（此前分支缺失返回 null）', async () => {
    const payload = new TextEncoder().encode('onedrive backup bytes');
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        return new Response(JSON.stringify({ access_token: 'od-token' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('graph.microsoft.com/v1.0/me/drive/root:') && url.endsWith(':/content')) {
        expect(new Headers(init?.headers as HeadersInit).get('authorization')).toBe('Bearer od-token');
        return new Response(payload, { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const key = 'beecount/backups/u1/20270103/20270103-010203.tar.gz';
    const data = await downloadBackupFile({
      backend_type: 'onedrive', client_id: 'cid', client_secret: 'csec',
      token: JSON.stringify({ refresh_token: 'rt' }),
    }, key);
    expect(data).toEqual(payload);
  });

  it('Google Drive 按路径解析 fileId 后下载', async () => {
    const payload = new TextEncoder().encode('drive backup bytes');
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'gd-token' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        const q = decodeURIComponent(url);
        if (q.includes("name='beecount'")) return new Response(JSON.stringify({ files: [{ id: 'folder-beecount', mimeType: 'application/vnd.google-apps.folder' }] }), { headers: { 'Content-Type': 'application/json' } });
        if (q.includes("name='backups'")) return new Response(JSON.stringify({ files: [{ id: 'folder-backups', mimeType: 'application/vnd.google-apps.folder' }] }), { headers: { 'Content-Type': 'application/json' } });
        if (q.includes("name='u1'")) return new Response(JSON.stringify({ files: [{ id: 'folder-u1', mimeType: 'application/vnd.google-apps.folder' }] }), { headers: { 'Content-Type': 'application/json' } });
        if (q.includes("name='20270103'")) return new Response(JSON.stringify({ files: [{ id: 'folder-day', mimeType: 'application/vnd.google-apps.folder' }] }), { headers: { 'Content-Type': 'application/json' } });
        if (q.includes('20270103-010203.tar.gz')) return new Response(JSON.stringify({ files: [{ id: 'file-backup-id', mimeType: 'application/gzip' }] }), { headers: { 'Content-Type': 'application/json' } });
        return new Response(JSON.stringify({ files: [] }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://www.googleapis.com/drive/v3/files/file-backup-id?alt=media') {
        return new Response(payload, { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const key = 'beecount/backups/u1/20270103/20270103-010203.tar.gz';
    const data = await downloadBackupFile({
      backend_type: 'drive', client_id: 'cid', client_secret: 'csec',
      token: JSON.stringify({ refresh_token: 'rt' }), folder_id: 'root-id',
    }, key);
    expect(data).toEqual(payload);
    expect(requestedUrls.some(u => u.includes('/files/file-backup-id?alt=media'))).toBe(true);
  });
});
