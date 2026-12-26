import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { makeHarness, registerUser, createLedger, type Harness } from './mcp-harness';
import attachmentsRouter from '../src/routes/attachments';
import profileRouter from '../src/routes/profile';
import importRouter from '../src/routes/import_data';
import aiRouter from '../src/routes/ai';
import { adminBackupsRouter } from '../src/routes/admin_backup';
import { createAccessToken } from '../src/auth';

interface MpCase {
  method: string;
  path: string;
  data: Array<[string, string]>;
  files: Array<
    | { name: string; filename: string; content: string; contentType: string }
    | { name: string; text: string }
  >;
  expected: Array<Record<string, unknown>>;
}

const GOLDEN = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/upstream-multipart-golden.json'), 'utf8'),
) as MpCase[];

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
  app.route('/api/v1/attachments', attachmentsRouter as never);
  app.route('/api/v1/profile', profileRouter as never);
  app.route('/api/v1/import', importRouter as never);
  app.route('/api/v1/ai', aiRouter as never);
  app.route('/api/v1/admin', adminBackupsRouter as never);
});

afterAll(() => h.sqlite.close());

describe('upstream FastAPI validation matrix (multipart)', () => {
  it('multipart Form/File 字段非法输入的 422 validation[] 与上游一致', async () => {
    const failures: string[] = [];
    let checked = 0;
    for (const c of GOLDEN) {
      const formData = new FormData();
      for (const [k, v] of c.data) formData.append(k, v);
      for (const f of c.files) {
        if ('text' in f) {
          formData.append(f.name, f.text);
        } else {
          formData.append(
            f.name,
            new File([f.content], f.filename, { type: f.contentType }),
          );
        }
      }
      const res = await app.request(c.path, {
        method: c.method,
        headers: {
          'X-Test-User': 'u1',
          Authorization: `Bearer ${authToken}`,
        },
        body: formData,
      }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
      checked += 1;
      if (res.status !== 422) {
        const text = await res.text().catch(() => '');
        failures.push(
          `${c.method} ${c.path} files=${JSON.stringify(c.files)} data=${JSON.stringify(c.data)}: status ${res.status} != 422 (${text.slice(0, 240)})`,
        );
        continue;
      }
      const actual = await res.json() as { validation?: unknown };
      if (!isDeepStrictEqual(actual.validation, c.expected)) {
        failures.push(
          `${c.method} ${c.path} files=${JSON.stringify(c.files)} data=${JSON.stringify(c.data)}\n` +
          `  expected=${JSON.stringify(c.expected)}\n` +
          `  actual  =${JSON.stringify(actual.validation)}`,
        );
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect(failures.slice(0, 30).join('\n')).toBe('');
    expect(failures.length).toBe(0);
  }, 120000);

  it('multipart 解析失败与上游一致返回裸 400 detail', async () => {
    const baseHeaders = {
      'X-Test-User': 'u1',
      Authorization: `Bearer ${authToken}`,
    };
    const bad = await app.request('/api/v1/attachments/upload', {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'multipart/form-data; boundary=xxx' },
      body: 'garbage',
    }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ detail: 'Invalid multipart data.' });

    const noBoundary = await app.request('/api/v1/attachments/upload', {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'multipart/form-data' },
      body: 'garbage',
    }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
    expect(noBoundary.status).toBe(400);
    expect(await noBoundary.json()).toEqual({ detail: 'Missing boundary in multipart.' });

    const jsonCt = await app.request('/api/v1/attachments/upload', {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
    expect(jsonCt.status).toBe(422);
    expect((await jsonCt.json() as any).validation).toEqual([
      { type: 'missing', loc: ['body', 'ledger_id'], msg: 'Field required', input: null },
      { type: 'missing', loc: ['body', 'file'], msg: 'Field required', input: null },
    ]);
  });
});