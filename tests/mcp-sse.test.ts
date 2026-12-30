/**
 * MCP 端点挂载语义（对齐上游 FastAPI `app.mount("/api/v1/mcp", ...)` + FastMCP Streamable HTTP）：
 *  - 只有 `/api/v1/mcp` 与 `/api/v1/mcp/` 两个精确路径进 MCP 传输层（任意方法先过 PAT 鉴权）；
 *  - 旧版 SSE 端点（/sse、/messages/）与私有子路由（/tools、/tools/call）上游不存在：
 *    子路径由路由表落到 SPA 兜底（GET → 404 envelope，其它方法 → 405 Allow: GET）；
 *  - GET 带 Accept: text/event-stream → 常驻 SSE 流；DELETE → 405 Session termination not supported；
 *    其它方法 → 405 + Allow: GET, POST, DELETE。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { makeHarness, seed } from './mcp-harness';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { fetchApp, makeAssets, type FullAppEnv } from './helpers/full-app';
import type { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const TOKEN = 'bcmcp_test_token_0123456789abcdef';

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

let sqlite: DatabaseSync;
let env: FullAppEnv;

beforeEach(async () => {
  // 用 mcp-harness 的表结构与种子（含用户 / 账本）建库，再套进完整 Worker env
  const h = makeHarness();
  seed(h);
  sqlite = h.sqlite;
  await sha256Hex(TOKEN);
  const hash = await sha256Hex(TOKEN);
  sqlite.prepare(
    `INSERT INTO personal_access_tokens (id, user_id, name, prefix, token_hash, scopes_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('pat-test', 'u1', 'test', TOKEN.slice(0, 14), hash, JSON.stringify(['mcp:read', 'mcp:write']), '2026-05-20T04:00:00Z');
  env = { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'false', SCHEDULER_TIMEZONE: 'Asia/Shanghai', ASSETS: makeAssets() };
});

afterEach(() => sqlite.close());

const AUTH = `Bearer ${TOKEN}`;
const POST_HEADERS = { Authorization: AUTH, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };

describe('MCP Streamable HTTP 端点挂载与旧端点移除（对齐上游 FastMCP）', () => {
  it('POST /api/v1/mcp 与 /api/v1/mcp/ 都进 MCP 端点', async () => {
    for (const path of ['/api/v1/mcp', '/api/v1/mcp/']) {
      const res = await fetchApp(env, 'POST', path, POST_HEADERS, '{"jsonrpc":"2.0","id":1,"method":"ping"}');
      expect(res.status, path).toBe(200);
      expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    }
  });

  it('旧版 SSE 端点 /api/v1/mcp/sse、/messages/ 不存在（SPA 兜底：GET 404 envelope，POST 405）', async () => {
    const get = await fetchApp(env, 'GET', '/api/v1/mcp/sse', { Authorization: AUTH });
    expect(get.status).toBe(404);
    const post = await fetchApp(env, 'POST', '/api/v1/mcp/messages/', POST_HEADERS, '{}');
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
    expect(await post.json()).toEqual({ detail: 'Method Not Allowed' });
  });

  it('旧私有子路由 /tools、/tools/call 不存在', async () => {
    const r1 = await fetchApp(env, 'GET', '/api/v1/mcp/tools', { Authorization: AUTH });
    expect(r1.status).toBe(404);
    const r2 = await fetchApp(env, 'POST', '/api/v1/mcp/tools/call', POST_HEADERS, '{}');
    expect(r2.status).toBe(405);
  });

  it('GET Accept: text/event-stream → 200 常驻 SSE 流（no-cache/no-transform + X-Accel-Buffering: no）', async () => {
    const res = await fetchApp(env, 'GET', '/api/v1/mcp', { Authorization: AUTH, Accept: 'text/event-stream' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    await res.body?.cancel();
  });

  it('GET Accept 不含 text/event-stream → 406', async () => {
    const res = await fetchApp(env, 'GET', '/api/v1/mcp', { Authorization: AUTH, Accept: 'application/json' });
    expect(res.status).toBe(406);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0', id: 'server-error',
      error: { code: -32600, message: 'Not Acceptable: Client must accept text/event-stream' },
    });
  });

  it('DELETE → 405 Session termination not supported（无状态模式没有会话）', async () => {
    const res = await fetchApp(env, 'DELETE', '/api/v1/mcp', { Authorization: AUTH });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      jsonrpc: '2.0', id: 'server-error',
      error: { code: -32600, message: 'Method Not Allowed: Session termination not supported' },
    });
  });

  it('不支持的 HTTP 方法（PUT/PATCH/OPTIONS/TRACE/HEAD）→ 405 + Allow: GET, POST, DELETE', async () => {
    for (const method of ['PUT', 'PATCH', 'OPTIONS', 'TRACE', 'HEAD']) {
      const res = await fetchApp(env, method, '/api/v1/mcp', method === 'HEAD' ? { Authorization: AUTH } : POST_HEADERS, method === 'PUT' || method === 'PATCH' || method === 'TRACE' ? '{}' : undefined);
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow'), method).toBe('GET, POST, DELETE');
    }
  });

  it('鉴权对所有方法生效（缺 PAT 的 PUT/DELETE 先 401）', async () => {
    const res = await fetchApp(env, 'PUT', '/api/v1/mcp', { 'Content-Type': 'application/json' }, '{}');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 401, message: 'Missing Authorization header' } });
  });
});
