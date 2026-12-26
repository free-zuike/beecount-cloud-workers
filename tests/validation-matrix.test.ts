import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { makeHarness, registerUser, createLedger, insertRow, type Harness } from './mcp-harness';
import authRouter from '../src/routes/auth';
import twoFactorRouter from '../src/routes/two_factor';
import syncRouter from '../src/routes/sync';
import readRouter from '../src/routes/read';
import summaryRouter from '../src/routes/summary';
import workspaceRouter, { workspaceLedgerRouter } from '../src/routes/workspace';
import writeRouter from '../src/routes/write';
import batchWriteRouter from '../src/routes/batch_write';
import transactionMoveRouter from '../src/routes/transactions_move';
import recurringRouter from '../src/routes/recurring';
import devicesRouter from '../src/routes/devices';
import notificationsRouter from '../src/routes/notifications';
import profileRouter from '../src/routes/profile';
import patsRouter from '../src/routes/pats';
import attachmentsRouter from '../src/routes/attachments';
import importRouter from '../src/routes/import_data';
import aiRouter from '../src/routes/ai';
import backupRouter from '../src/routes/backup';
import adminBackupRouter, { adminBackupsRouter } from '../src/routes/admin_backup';
import mcpCallsRouter from '../src/routes/mcp_calls';
import adminRouter from '../src/routes/admin';
import sysConfigRouter from '../src/routes/sys_config';
import { createAccessToken } from '../src/auth';

interface VCase {
  method: string;
  path: string;
  body: unknown;
  expected: Array<Record<string, unknown>>;
  model: string;
}

const GOLDEN = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/upstream-validation-golden.json'), 'utf8'),
) as VCase[];

// multipart/form-data 端点不是 JSON body model，单独由对应路由测试覆盖
const SKIP_PATHS = new Set([
  '/api/v1/attachments/upload',
  '/api/v1/attachments/category-icons/upload',
  '/api/v1/profile/avatar',
  '/api/v1/import/upload',
  '/api/v1/admin/backups/upload-db',
  '/api/v1/ai/parse-tx-image',
]);

function concretePath(path: string): string {
  return path.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    if (name === 'ledger_external_id' || name === 'ledger_id') return 'L1';
    if (name === 'token') return 'tok';
    if (name.endsWith('_id')) return '1';
    return '1';
  });
}

let h: Harness;
let app: Hono<{ Bindings: any; Variables: { userId: string } }>;
let authToken = '';

beforeAll(async () => {
  h = makeHarness();
  registerUser(h, 'u1', 'u1@example.com');
  h.sqlite.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run('u1');
  createLedger(h, 'u1', 'led-1', 'L1', '账本');
  authToken = await createAccessToken('u1', 'test-secret', ['app_write', 'web_read', 'web_write', 'ops_write']);
  app = new Hono<{ Bindings: any; Variables: { userId: string } }>();
  app.use('*', async (c: any, next: any) => {
    c.set('userId', c.req.header('X-Test-User') || 'u1');
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    if (!(c as any).get('scopes')) (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/auth', authRouter as never);
  app.route('/api/v1/auth/2fa', twoFactorRouter as never);
  app.route('/api/v1/sync', syncRouter as never);
  app.route('/api/v1/read', readRouter as never);
  app.route('/api/v1/read/summary', summaryRouter as never);
  app.route('/api/v1/read/workspace', workspaceRouter as never);
  app.route('/api/v1', workspaceLedgerRouter as never);
  app.route('/api/v1/write', writeRouter as never);
  app.route('/api/v1/write', batchWriteRouter as never);
  app.route('/api/v1/write', transactionMoveRouter as never);
  app.route('/api/v1', recurringRouter as never);
  app.route('/api/v1/devices', devicesRouter as never);
  app.route('/api/v1/notifications', notificationsRouter as never);
  app.route('/api/v1/profile', profileRouter as never);
  app.route('/api/v1/profile/pats', patsRouter as never);
  app.route('/api/v1/attachments', attachmentsRouter as never);
  app.route('/api/v1/import', importRouter as never);
  app.route('/api/v1/ai', aiRouter as never);
  app.route('/api/v1/backup', backupRouter as never);
  app.route('/api/v1/admin/backup', adminBackupRouter as never);
  app.route('/api/v1/admin', adminBackupsRouter as never);
  app.route('/api/v1/admin', adminRouter as never);
  app.route('/api/v1/sys-config', sysConfigRouter as never);
  app.route('/api/v1/profile/mcp-calls', mcpCallsRouter as never);
});

afterAll(() => h.sqlite.close());

describe('upstream Pydantic validation matrix (body)', () => {
  it('所有 JSON 请求模型非法输入的 422 validation[] 与上游一致', async () => {
    const failures: string[] = [];
    let checked = 0;
    for (const c of GOLDEN) {
      if (SKIP_PATHS.has(c.path)) continue;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Test-User': 'u1',
        Authorization: `Bearer ${authToken}`,
      };
      if (c.path.includes('/transactions/batch/move')) {
        headers['Idempotency-Key'] = '12345678-1234-5678-1234-567812345678';
        headers['X-Device-ID'] = 'test-device';
      }
      const res = await app.request(concretePath(c.path), {
        method: c.method,
        headers,
        body: JSON.stringify(c.body),
      }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
      checked += 1;
      if (res.status !== 422) {
        const text = await res.text().catch(() => '');
        failures.push(`${c.method} ${c.path} (${c.model}) body=${JSON.stringify(c.body)}: status ${res.status} != 422 (${text.slice(0, 200)})`);
        continue;
      }
      const actual = await res.json() as { validation?: unknown };
      if (!isDeepStrictEqual(actual.validation, c.expected)) {
        failures.push(
          `${c.method} ${c.path} (${c.model}) body=${JSON.stringify(c.body)}\n` +
          `  expected=${JSON.stringify(c.expected)}\n` +
          `  actual  =${JSON.stringify(actual.validation)}`,
        );
      }
    }
    expect(checked).toBeGreaterThan(800);
    expect(failures.slice(0, 30).join('\n')).toBe('');
    expect(failures.length).toBe(0);
  }, 120000);
});
