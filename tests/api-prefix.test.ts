import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import worker from '../src/index';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { DEFAULT_API_PREFIX, publicApiUrl, resolveApiPrefix, rewriteApiPrefixRequest } from '../src/lib/api-prefix';

// API_PREFIX 是部署配置（wrangler [vars]）：Worker 入口把外部前缀重写回 canonical /api/v1；
// 自定义前缀生效后旧默认前缀不再暴露，根路径（/ws、/healthz、.well-known）不受影响。
let sqlite: DatabaseSync;
let db: D1Database;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

const call = (path: string, env: Record<string, unknown>, init?: RequestInit) =>
  (worker as unknown as { fetch: (r: Request, e: unknown, c: ExecutionContext) => Promise<Response> })
    .fetch(new Request(`https://demo.test${path}`, init), env, ctx);

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
});

afterEach(() => sqlite.close());

describe('resolveApiPrefix', () => {
  it('默认值、归一化与防御（非法值回退默认）', () => {
    expect(resolveApiPrefix(undefined)).toBe(DEFAULT_API_PREFIX);
    expect(resolveApiPrefix('')).toBe(DEFAULT_API_PREFIX);
    expect(resolveApiPrefix('/api/v1/')).toBe('/api/v1');
    expect(resolveApiPrefix('edge/api')).toBe('/edge/api');
    expect(resolveApiPrefix('/edge/api//')).toBe('/edge/api');
    expect(resolveApiPrefix('/')).toBe(DEFAULT_API_PREFIX);
    expect(resolveApiPrefix('/a b')).toBe(DEFAULT_API_PREFIX);
    expect(resolveApiPrefix('/a?b')).toBe(DEFAULT_API_PREFIX);
  });

  it('重写保留 JSON 与 multipart 请求体，且不误伤根路径', async () => {
    const json = new Request('https://h.test/edge/api/x', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}',
    });
    const r1 = rewriteApiPrefixRequest(json, '/edge/api');
    expect(r1?.url).toBe('https://h.test/api/v1/x');
    expect(await r1!.json()).toEqual({ a: 1 });

    const fd = new FormData();
    fd.set('note', 'n');
    fd.set('file', new Blob(['hello']), 'a.txt');
    const mp = new Request('https://h.test/edge/api/upload', { method: 'POST', body: fd });
    const r2 = rewriteApiPrefixRequest(mp, '/edge/api');
    const out = await r2!.formData();
    expect(out.get('note')).toBe('n');
    expect((out.get('file') as unknown as File).name).toBe('a.txt');

    // 自定义前缀部署下旧默认前缀被屏蔽；根路径原样放行
    expect(rewriteApiPrefixRequest(new Request('https://h.test/api/v1/x'), '/edge/api')).toBeNull();
    expect(rewriteApiPrefixRequest(new Request('https://h.test/ws'), '/edge/api')).not.toBeNull();
    expect(rewriteApiPrefixRequest(new Request('https://h.test/edge/api'), '/edge/api')?.url).toBe('https://h.test/api/v1');
  });

  it('publicApiUrl 用配置前缀拼对外 URL', () => {
    expect(publicApiUrl({ req: { url: 'https://h.test/custom/api/x' }, env: { API_PREFIX: '/edge/api' } }, '/profile/avatar/1'))
      .toBe('https://h.test/edge/api/profile/avatar/1');
    expect(publicApiUrl({ req: { url: 'https://h.test/x' } }, 'profile/avatar/1'))
      .toBe('https://h.test/api/v1/profile/avatar/1');
  });
});

describe('Worker 入口按 API_PREFIX 路由', () => {
  it('未配置 / 默认值时行为不变', async () => {
    const env = { DB: db, JWT_SECRET: 'x' };
    const res = await call('/api/v1/version', env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.version).toBeDefined();
    expect(body.min_app_version).toBeDefined();
  });

  it('自定义前缀生效：路由、鉴权、旧前缀屏蔽、根路径与 .well-known', async () => {
    const env = { DB: db, JWT_SECRET: 'x', API_PREFIX: '/edge/api' };

    const version = await call('/edge/api/version', env);
    expect(version.status).toBe(200);

    // 旧默认前缀不再暴露
    expect((await call('/api/v1/version', env)).status).toBe(404);

    // 受保护路由仍走鉴权
    expect((await call('/edge/api/sync/ledgers', env)).status).toBe(401);

    // 根路径（/healthz、/ws、.well-known）不受前缀影响
    expect((await call('/healthz', env)).status).toBe(200);
    const wl = await call('/.well-known/oauth-protected-resource', env);
    expect(wl.status).toBe(200);
    expect((await wl.json() as { resource: string }).resource).toBe('https://demo.test/edge/api/mcp');
  });

  it('尾部斜杠的配置归一化后不会产生重复前缀', async () => {
    const env = { DB: db, JWT_SECRET: 'x', API_PREFIX: '/api/v1/' };
    expect((await call('/api/v1/version', env)).status).toBe(200);
  });

  it('POST 请求体在重写后保持可用', async () => {
    const env = { DB: db, JWT_SECRET: 'x', API_PREFIX: '/edge/api' };
    const res = await call('/edge/api/auth/login', env, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'whatever', device_id: 'd1', client_type: 'web' }),
    });
    // 走到登录 handler（401/400）而不是 404/500，说明路径与 body 都正确转发
    expect([400, 401, 422]).toContain(res.status);
  });
});
