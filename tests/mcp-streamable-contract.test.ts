/**
 * MCP Streamable HTTP 传输层契约测试（本地，不依赖上游 golden）。
 *
 * 传输层实现对齐上游官方 Python MCP SDK 1.30.0 FastMCP（stateless_http + json_response，
 * 外层 PATAuthMiddleware）：完整逐字节对拍在 tests/mcp-transport-differential.test.ts；
 * 这里保留一组不依赖 golden 文件的基础契约断言（本仓库单测直接跑也能守住关键行为）。
 */
import { describe, it, expect } from 'vitest';
import { makeHarness, seed, buildRouterApp } from './mcp-harness';
import mcpRouter from '../src/routes/mcp';

const TOKEN = 'bcmcp_test_token_0123456789abcdef';
const BOTH = 'application/json, text/event-stream';

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function app(h: ReturnType<typeof makeHarness>) {
  return buildRouterApp(mcpRouter as never, '/api/v1/mcp', h.db);
}

async function seedPat(h: ReturnType<typeof makeHarness>): Promise<string> {
  const hash = await sha256Hex(TOKEN);
  h.sqlite.prepare(
    `INSERT INTO personal_access_tokens (id, user_id, name, token_hash, scopes_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run('pat-test', 'u1', 'test', hash, JSON.stringify(['mcp:read', 'mcp:write']), '2026-05-20T04:00:00Z');
  return TOKEN;
}

describe('mcp streamable transport contract', () => {
  it('initialize 协商客户端已支持的协议版本（serverInfo = BeeCount Cloud / 1.30.0）', async () => {
    const h = makeHarness();
    seed(h);
    const token = await seedPat(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: BOTH, Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe(1);
    expect(body.result.protocolVersion).toBe('2025-11-25');
    expect(body.result.capabilities).toEqual({
      experimental: {},
      prompts: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      tools: { listChanged: false },
    });
    expect(body.result.serverInfo).toEqual({ name: 'BeeCount Cloud', version: '1.30.0' });
    expect(body.result.instructions).toContain('Start with get_bookkeeping_context.');
  });

  it('initialize 请求不支持的版本 → 回退到最新支持版本 2025-11-25', async () => {
    const h = makeHarness();
    seed(h);
    const token = await seedPat(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: BOTH, Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'initialize',
        params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.result.protocolVersion).toBe('2025-11-25');
  });

  it('非 initialize 请求带不支持的 MCP-Protocol-Version 头 → 400 -32600', async () => {
    const h = makeHarness();
    seed(h);
    const token = await seedPat(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: BOTH, Authorization: `Bearer ${token}`,
        'MCP-Protocol-Version': '1999-01-01',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 'server-error',
      error: {
        code: -32600,
        message: 'Bad Request: Unsupported protocol version: 1999-01-01. Supported versions: 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25',
      },
    });
  });

  it('Accept 缺少 application/json → 406', async () => {
    const h = makeHarness();
    seed(h);
    const token = await seedPat(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(406);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0', id: 'server-error',
      error: { code: -32600, message: 'Not Acceptable: Client must accept application/json' },
    });
  });

  it('tools/list → 55 个工具（与上游 FastMCP 目录一致）', async () => {
    const h = makeHarness();
    seed(h);
    const token = await seedPat(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: BOTH, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(Array.isArray(body.result.tools)).toBe(true);
    expect(body.result.tools).toHaveLength(55);
    expect(body.result.tools[0].name).toBe('list_ledgers');
    expect(Object.keys(body.result.tools[0])).toEqual(['name', 'description', 'inputSchema', 'outputSchema', 'annotations']);
  });

  it('通知（无 id）→ 202 空 body + application/json', async () => {
    const h = makeHarness();
    seed(h);
    const token = await seedPat(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: BOTH, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.text()).toBe('');
  });

  it('缺少 Authorization → 401 {"error":{"code":401,"message":"Missing Authorization header"}}', async () => {
    const h = makeHarness();
    seed(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: BOTH },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 401, message: 'Missing Authorization header' } });
  });

  it('tool 结果信封：content / structuredContent / isError', async () => {
    const h = makeHarness();
    seed(h);
    const token = await seedPat(h);
    const res = await app(h).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: BOTH, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_ledgers', arguments: {} } }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(Array.isArray(body.result.content)).toBe(true);
    expect(Array.isArray(body.result.structuredContent.result)).toBe(true);
    expect(body.result.isError).toBe(false);
  });
});
