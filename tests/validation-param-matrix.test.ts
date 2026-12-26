import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { makeHarness, registerUser, createLedger, type Harness } from './mcp-harness';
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

interface ParamCase {
  method: string;
  path: string;
  query: Array<[string, string]>;
  headers: Record<string, string>;
  expected: Array<Record<string, unknown>>;
  kind: string;
  param: string;
  body?: unknown;
}

const GOLDEN = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/upstream-param-golden.json'), 'utf8'),
) as ParamCase[];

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

describe('upstream FastAPI validation matrix (query/path/header)', () => {
  it('query/path/header 非法输入的 422 validation[] 与上游一致', async () => {
    const failures: string[] = [];
    let checked = 0;
    for (const c of GOLDEN) {
      const sp = new URLSearchParams();
      for (const [k, v] of c.query) sp.append(k, v);
      const url = c.path + (sp.toString() ? `?${sp.toString()}` : '');
      const headers: Record<string, string> = {
        'X-Test-User': 'u1',
        Authorization: `Bearer ${authToken}`,
        ...c.headers,
      };
      let body: string | undefined;
      if (c.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(c.body);
      }
      const res = await app.request(url, {
        method: c.method,
        headers,
        ...(body !== undefined ? { body } : {}),
      }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
      checked += 1;
      if (res.status !== 422) {
        const text = await res.text().catch(() => '');
        failures.push(
          `${c.method} ${url} (${c.kind}:${c.param}) headers=${JSON.stringify(c.headers)}: status ${res.status} != 422 (${text.slice(0, 200)})`,
        );
        continue;
      }
      const actual = await res.json() as { validation?: unknown };
      if (!isDeepStrictEqual(actual.validation, c.expected)) {
        failures.push(
          `${c.method} ${url} (${c.kind}:${c.param}) headers=${JSON.stringify(c.headers)}\n` +
          `  expected=${JSON.stringify(c.expected)}\n` +
          `  actual  =${JSON.stringify(actual.validation)}`,
        );
      }
    }
    expect(checked).toBeGreaterThan(500);
    expect(failures.slice(0, 30).join('\n')).toBe('');
    expect(failures.length).toBe(0);
  }, 120000);

  it('多来源错误（path/header + body）按 FastAPI 顺序合并', async () => {
    const baseHeaders = {
      'X-Test-User': 'u1',
      Authorization: `Bearer ${authToken}`,
    };
    const move = await app.request('/api/v1/write/ledgers/L1/transactions/batch/move', {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_ledger_id: 'L2', items: [{ sync_id: 's1', revision: 'bad' }] }),
    }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
    expect(move.status).toBe(422);
    expect((await move.json() as any).validation).toEqual([
      { type: 'missing', loc: ['header', 'Idempotency-Key'], msg: 'Field required', input: null },
      { type: 'missing', loc: ['header', 'X-Device-ID'], msg: 'Field required', input: null },
      {
        type: 'int_parsing', loc: ['body', 'items', 0, 'revision'],
        msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'bad',
      },
    ]);

    const patch = await app.request('/api/v1/admin/backup/remotes/abc', {
      method: 'PATCH',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ encrypted: 'bad' }),
    }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
    expect(patch.status).toBe(422);
    expect((await patch.json() as any).validation).toEqual([
      {
        type: 'int_parsing', loc: ['path', 'remote_id'],
        msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'abc',
      },
      {
        type: 'bool_parsing', loc: ['body', 'encrypted'],
        msg: 'Input should be a valid boolean, unable to interpret input', input: 'bad',
      },
    ]);
  });
});
