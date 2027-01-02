/**
 * 备份远端 `_secrets` 回归：
 * POST/PATCH /admin/backup/remotes 会把敏感字段（secret_access_key/key/token/pass/age_passphrase）
 * 存进 config_summary._secrets 并把顶层占位成 '******'（对齐上游）。
 * 此前仅 reveal/rclone-config 合并了 _secrets，而 /remotes/:id/test、备份调度/run-now、
 * 恢复下载、alias 解析、storage-adapter 远端上传都直接读顶层 → 拿 '******' 当密码，
 * 新建远端测试/备份必然失败（用生产真实凭证在预览实测发现）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import adminBackupRouter from '../src/routes/admin_backup';
import { parseRemoteConfigWithSecrets } from '../src/lib/backup-remote-config';
import { getAllEnabledRemotes } from '../src/lib/storage-adapter';
import { resolveAliasRemote } from '../src/services/backup-executor';
import { signS3Request } from '../src/lib/s3';

const USER = 'admin-sec';
let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: never; Variables: { userId: string } }>;

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin, is_enabled) VALUES (?, 'admin@sec.local', 'x', 1, 1)").run(USER);
  app = new Hono<{ Bindings: never; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/admin/backup', adminBackupRouter);
});

afterEach(() => sqlite.close());

const env = () => ({ DB: db, JWT_SECRET: 'x' } as never);

describe('backup_remotes._secrets 合并', () => {
  it('parseRemoteConfigWithSecrets：合并 _secrets、兼容旧格式明文', () => {
    const newFormat = JSON.stringify({
      provider: 'Other', endpoint: 'https://s3.example.test', bucket: 'b',
      secret_access_key: '******', _secrets: { secret_access_key: 'REAL', age_passphrase: 'pw' },
    });
    const cfg = parseRemoteConfigWithSecrets(newFormat);
    expect(cfg.secret_access_key).toBe('REAL');
    expect(cfg.age_passphrase).toBe('pw');
    expect(cfg._secrets).toBeUndefined();

    const legacy = JSON.stringify({ endpoint: 'https://s3.example.test', bucket: 'b', secret_access_key: 'OLDREAL' });
    expect(parseRemoteConfigWithSecrets(legacy).secret_access_key).toBe('OLDREAL');
  });

  it('/admin/backup/remotes 创建远端后 /remotes/:id/test 使用真实 secret（而非掩码 ******）', async () => {
    const accessKey = 'AKIDEXAMPLE123';
    const secret = 'SECRETEXAMPLE456';
    const endpoint = 'https://s3.example.test';
    const bucket = 'audit-bucket';
    const createRes = await app.request('/api/v1/admin/backup/remotes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'sec-s3', backend_type: 's3',
        config: { provider: 'Other', endpoint, bucket, access_key_id: accessKey, secret_access_key: secret },
        encrypted: false,
      }),
    }, env());
    expect(createRes.status).toBeLessThan(300);
    const created = await createRes.json() as { id: number };
    // 存储格式：顶层掩码 + _secrets 明文
    const row = sqlite.prepare('SELECT config_summary FROM backup_remotes WHERE id = ?').get(created.id) as { config_summary: string };
    const stored = JSON.parse(row.config_summary);
    expect(stored.secret_access_key).toBe('******');
    expect(stored._secrets.secret_access_key).toBe(secret);

    // 冻结 Date，避免测试计算期望签名与路由实际签名跨秒导致 x-amz-date 不同
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const originalFetch = globalThis.fetch;
    try {
      const expected = await signS3Request(accessKey, secret, 'auto', endpoint, bucket, '', 'GET');
      const expectedAuth = (expected.headers as Record<string, string>)['Authorization']
        ?? (expected.headers as Record<string, string>)['authorization'];
      let capturedAuth: string | null = null;
      let capturedUrl = '';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        capturedAuth = new Headers(init?.headers as HeadersInit | undefined).get('authorization');
        return new Response('<?xml version="1.0"?><ListBucketResult></ListBucketResult>', { status: 200, headers: { 'Content-Type': 'application/xml' } });
      }) as typeof fetch;
      const testRes = await app.request(`/api/v1/admin/backup/remotes/${created.id}/test`, { method: 'POST' }, env());
      expect(testRes.status).toBe(200);
      const body = await testRes.json() as { ok: boolean; message: string };
      expect(body.ok, body.message).toBe(true);
      expect(capturedUrl).toContain('s3.example.test');
      expect(capturedAuth).toBe(expectedAuth);
      expect(capturedAuth).not.toBeNull();
    } finally {
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });

  it('storage-adapter getAllEnabledRemotes 与 alias 解析也都拿到合并后的真实 secret', async () => {
    const summary = JSON.stringify({
      provider: 'Other', endpoint: 'https://s3.example.test', bucket: 'b',
      access_key_id: 'AK', secret_access_key: '******', _secrets: { secret_access_key: 'REALKEY' },
    });
    sqlite.prepare(
      "INSERT INTO backup_remotes (user_id, name, backend_type, config_summary, encrypted) VALUES (?, 'target-s3', 's3', ?, 0)"
    ).run(USER, summary);
    const remotes = await getAllEnabledRemotes(db);
    const target = remotes.find(r => r.backend_type === 's3');
    expect(target?.config.secret_access_key).toBe('REALKEY');
    expect(target?.config._secrets).toBeUndefined();

    const resolved = await resolveAliasRemote(db, { backend_type: 'alias', remote: 'target-s3:/sub' });
    expect(resolved.secret_access_key).toBe('REALKEY');
    expect(resolved.savePath).toBe('/sub');
  });
});
