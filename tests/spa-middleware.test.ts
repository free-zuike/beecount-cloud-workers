/**
 * SPA 兜底 / 静态文件边界（对齐上游 serve_spa，生产形态带静态目录）：
 *  - 未知非受保护路径 GET → index.html；
 *  - 解码后越出静态根（`..` / 编码的绝对路径）→ 404 统一 envelope，不触达 ASSETS；
 *  - 非法转义（%ZZ）只是普通文件名 → 回落 index.html；
 *  - POST 未知路径 → 405 + Allow: GET（Starlette 路由层部分匹配）。
 * 完整的 728 条协议矩阵在 tests/http-protocol-differential.test.ts。
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createUpstreamRouter } from '../src/middleware/upstream-router';
import { spaMiddleware } from '../src/middleware/spa';
import { rawPathFromUrl } from '../src/lib/python-path';

const INDEX = '<!doctype html><div id="root"></div>';

function makeApp(requestedPaths: string[]) {
  const app = new Hono();
  const assets = {
    fetch: async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      requestedPaths.push(pathname);
      if (pathname === '/index.html') {
        return new Response(INDEX, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      return new Response('Not Found', { status: 404 });
    },
  };
  app.use('*', async (c, next) => {
    (c.env as Record<string, unknown>).ASSETS = assets;
    await next();
  });
  app.use('*', createUpstreamRouter(app));
  app.use('*', spaMiddleware);
  return app;
}

async function get(app: Hono, path: string, method = 'GET'): Promise<Response> {
  const req = new Request('https://bill.example/', { method });
  Object.defineProperty(req, 'url', { value: `https://bill.example${path}`, configurable: true });
  return app.fetch(req, { ASSETS: null } as never, { waitUntil() {}, passThroughOnException() {} } as never);
}

describe('SPA 兜底 / 静态边界（对齐上游 serve_spa）', () => {
  it('未知深链回落 index.html', async () => {
    const requestedPaths: string[] = [];
    const res = await get(makeApp(requestedPaths), '/app/transactions');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX);
    expect(requestedPaths).toEqual(['/app/transactions', '/index.html']);
  });

  it('percent-decode 后越出静态根 → 404 envelope（不触达 ASSETS）', async () => {
    for (const path of ['/%2e%2e%2f%2e%2e%2fdata%2fdb.sqlite', '/..%2f..%2fdata%2fdb.sqlite', '/%2Fetc%2Fpasswd']) {
      const requestedPaths: string[] = [];
      const res = await get(makeApp(requestedPaths), path);
      expect(res.status, path).toBe(404);
      const body = await res.json() as { error?: { code?: string; message?: string } };
      expect(body.error?.code).toBe('NOT_FOUND');
      expect(body.error?.message).toBe('Not found');
      expect(requestedPaths, path).toEqual([]);
    }
  });

  it('非法转义 %ZZ 只是普通文件名 → 回落 index.html（200）', async () => {
    const requestedPaths: string[] = [];
    const res = await get(makeApp(requestedPaths), '/%ZZ');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX);
  });

  it('受保护前缀（api/ 等）GET → 404 envelope', async () => {
    const res = await get(makeApp([]), '/api/v1/nope');
    expect(res.status).toBe(404);
    const body = await res.json() as { error?: { message?: string } };
    expect(body.error?.message).toBe('Not found');
  });

  it('POST 未知路径 → 405 + Allow: GET', async () => {
    const res = await get(makeApp([]), '/app', 'POST');
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
    expect(await res.json()).toEqual({ detail: 'Method Not Allowed' });
  });

  it('rawPathFromUrl 不做点段规范化', () => {
    expect(rawPathFromUrl('https://x.test/a/../../b.js?x=1')).toBe('/a/../../b.js');
    expect(rawPathFromUrl('https://x.test')).toBe('/');
  });
});
