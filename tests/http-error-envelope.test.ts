import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { app } from '../src/index';
import { createRealDb } from './helpers/realsql-db';
import { resolveErrorCode, httpErrorPayload } from '../src/lib/http-error';
import { createAccessToken } from '../src/auth';

let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  const { initializeDatabase } = await import('../src/db/schema');
  await initializeDatabase(db);
  await sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('u1','u@x.com','x',0)").run();
});

afterEach(() => sqlite.close());

// 对齐原版 src/error_handling.py：
// 1) 未匹配 API 路径 → 404 统一 envelope（原版 serve_spa 对 api/ 前缀抛
//    HTTPException(404, "Not found")，由 _http_exception_handler 包装）。
// 2) 业务错误 code 由 detail 关键字规则优先、其次状态码映射。
// 实测参照（上游 TestClient，生产形态=静态目录存在）：
//   GET /api/v1/nonexistent → 404 {'error':{'code':'NOT_FOUND','message':'Not found',...},'detail':'Not found'}

describe('HTTP 错误 envelope（移植上游 error_handling.py）', () => {
  // 原版 auth 是按路由 Depends，未知路径恒 404；本项目 authMiddleware 挂在
  // /api/v1/* 全局中间件，未带 token 先 401 —— 故这里带 token 测 notFound。
  const authed = async (path: string, init?: RequestInit) => {
    const token = await createAccessToken('u1', 'x', ['app_write']);
    return app.request(path, {
      ...init,
      headers: { ...(init?.headers || {}), Authorization: `Bearer ${token}` },
    }, { DB: db, JWT_SECRET: 'x' } as any);
  };

  it('未知 API 路径 → 404 envelope（Not found）', async () => {
    const res = await authed('/api/v1/nonexistent-path');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json() as any;
    expect(body.error?.code).toBe('NOT_FOUND');
    expect(body.error?.message).toBe('Not found');
    expect(body.detail).toBe('Not found');
  });

  it('POST 未知 API 路径 → 405 Method Not Allowed（上游 Starlette 语义：未知路径落到 GET 兜底路由 → 部分匹配）', async () => {
    const res = await authed('/api/v1/no-such-route', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
    expect(await res.json()).toEqual({ detail: 'Method Not Allowed' });
  });
  it('GET 未知 API 路径 → 404 envelope（受保护前缀 api/ 不回落 SPA）', async () => {
    const res = await authed('/api/v1/no-such-route');
    expect(res.status).toBe(404);
    const body = await res.json() as any;
    expect(body.error?.code).toBe('NOT_FOUND');
  });

  it('resolveErrorCode：detail 规则优先于状态码映射', () => {
    expect(resolveErrorCode(429, 'Too many requests')).toBe('RATE_LIMITED');
    expect(resolveErrorCode(409, 'Email already exists')).toBe('AUTH_EMAIL_EXISTS');
    expect(resolveErrorCode(401, 'Invalid refresh token')).toBe('UNAUTHORIZED');
    expect(resolveErrorCode(401, 'Refresh token expired')).toBe('AUTH_REFRESH_EXPIRED');
    expect(resolveErrorCode(403, 'Registration disabled')).toBe('FORBIDDEN');
  });

  it('resolveErrorCode：未命中规则走状态码映射，兜底 INTERNAL_ERROR', () => {
    expect(resolveErrorCode(401, 'User not found')).toBe('UNAUTHORIZED');
    expect(resolveErrorCode(404, 'Device revoked')).toBe('NOT_FOUND');
    expect(resolveErrorCode(418, "I'm a teapot")).toBe('INTERNAL_ERROR');
  });

  it('resolveErrorCode：426 → APP_UPGRADE_REQUIRED（对齐上游 #151 状态映射）', () => {
    expect(resolveErrorCode(426, 'Update BeeCount to sync a ledger with Cloud recurring rules')).toBe('APP_UPGRADE_REQUIRED');
    expect(resolveErrorCode(426, 'BeeCount App 4.0.0 or newer is required')).toBe('APP_UPGRADE_REQUIRED');
  });

  it('httpErrorPayload：形状与上游一致', () => {
    expect(httpErrorPayload(429, 'Too many requests', 'rid-1')).toEqual({
      error: { code: 'RATE_LIMITED', message: 'Too many requests', request_id: 'rid-1' },
      detail: 'Too many requests',
    });
  });

  it('dict-detail 额外字段平铺在顶层（对齐 _http_exception_handler extra_fields）', () => {
    // 原版：detail={"error_code": "...", "limit_rows": N}（无 message 键）
    // → envelope message 兜底 "Request failed"，其余键平铺为顶层额外字段
    expect({
      ...httpErrorPayload(400, 'Request failed', 'rid-2'),
      error_code: 'IMPORT_NO_ROWS',
    }).toEqual({
      error: { code: 'BAD_REQUEST', message: 'Request failed', request_id: 'rid-2' },
      detail: 'Request failed',
      error_code: 'IMPORT_NO_ROWS',
    });
  });

  it('resolveErrorCode：413 无状态映射 → 兜底 INTERNAL_ERROR（与原版一致）', () => {
    expect(resolveErrorCode(413, 'Request failed')).toBe('INTERNAL_ERROR');
  });

  it('import 上传空文件 → 400 envelope IMPORT_EMPTY_FILE（"Request failed"）', async () => {
    const form = new FormData();
    form.append('file', new Blob([], { type: 'text/csv' }), 'empty.csv');
    const res = await authed('/api/v1/import/upload', { method: 'POST', body: form });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error?.code).toBe('BAD_REQUEST');
    expect(body.error?.message).toBe('Request failed');
    expect(body.detail).toBe('Request failed');
    expect(body.error_code).toBe('IMPORT_EMPTY_FILE');
  });

  it('import 上传无数据行 → 400 envelope IMPORT_NO_ROWS（"Request failed"）', async () => {
    const form = new FormData();
    form.append('file', new Blob(['\n\n'], { type: 'text/csv' }), 'only-blank.csv');
    const res = await authed('/api/v1/import/upload', { method: 'POST', body: form });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error?.message).toBe('Request failed');
    expect(body.error_code).toBe('IMPORT_NO_ROWS');
  });

  it('profile 头像格式非法 → 400 envelope（message 与上游完全一致）', async () => {
    const form = new FormData();
    form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'a.txt');
    const res = await authed('/api/v1/profile/avatar', { method: 'POST', body: form });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    // 对齐原版 profile._resolve_avatar_extension：固定文案，无动态后缀
    expect(body.error?.message).toBe('Profile avatar format invalid');
    expect(body.error?.code).toBe('PROFILE_AVATAR_FORMAT_INVALID');
  });
});
