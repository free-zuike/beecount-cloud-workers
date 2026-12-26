import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { makeHarness, registerUser, createLedger, type Harness } from './mcp-harness';
import writeRouter from '../src/routes/write';
import authRouter from '../src/routes/auth';

interface EdgeCase {
  body_hex: string;
  status: number;
  expected: unknown;
}

const GOLDEN = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/upstream-json-edge-golden.json'), 'utf8'),
) as EdgeCase[];

let h: Harness;
let app: Hono<{ Bindings: any; Variables: { userId: string } }>;

beforeAll(() => {
  h = makeHarness();
  registerUser(h, 'u1', 'u1@example.com');
  createLedger(h, 'u1', 'led-1', 'L1', '账本');
  app = new Hono<{ Bindings: any; Variables: { userId: string } }>();
  app.use('*', async (c: any, next: any) => {
    c.set('userId', 'u1');
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/write', writeRouter as never);
  app.route('/api/v1/auth', authRouter as never);
});

afterAll(() => h.sqlite.close());

describe('upstream FastAPI JSON body parsing edge cases', () => {
  it('畸形 JSON / 根非 object 的错误位置与文案与上游一致', async () => {
    const failures: string[] = [];
    let checked = 0;
    for (const c of GOLDEN) {
      const bytes = Uint8Array.from(Buffer.from(c.body_hex, 'hex'));
      const res = await app.request('/api/v1/write/ledgers/L1/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bytes,
      }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
      checked += 1;
      if (res.status !== c.status) {
        const text = await res.text().catch(() => '');
        failures.push(`body=${JSON.stringify(Buffer.from(c.body_hex, 'hex').toString('utf8'))}: status ${res.status} != ${c.status} (${text.slice(0, 200)})`);
        continue;
      }
      const body = await res.json() as any;
      const actual = c.status === 422 ? body.validation : body;
      if (!isDeepStrictEqual(actual, c.expected)) {
        failures.push(
          `body=${JSON.stringify(Buffer.from(c.body_hex, 'hex').toString('utf8'))}\n` +
          `  expected=${JSON.stringify(c.expected)}\n` +
          `  actual  =${JSON.stringify(actual)}`,
        );
      }
    }
    expect(checked).toBeGreaterThan(45);
    expect(failures.slice(0, 20).join('\n')).toBe('');
    expect(failures.length).toBe(0);
  }, 120000);

  it('畸形 JSON 在 auth 自定义 validator 上也一致', async () => {
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email":',
    }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
    expect(res.status).toBe(422);
    const body = await res.json() as any;
    expect(body.validation).toEqual([{
      type: 'json_invalid', loc: ['body', 9], msg: 'JSON decode error', input: {},
      ctx: { error: 'Expecting value' },
    }]);
  });
});
