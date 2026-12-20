import { describe, expect, it } from 'vitest';
import { spaMiddleware } from '../src/middleware/spa';

function makeCtx(url: string, requestedPaths: string[]) {
  return {
    req: {
      url,
      raw: new Request(url),
      header: (_name: string) => undefined,
    },
    json: (body: unknown, status?: number) => new Response(JSON.stringify(body), {
      status: status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    }),
    env: {
      ASSETS: {
        fetch: async (request: Request) => {
          const pathname = new URL(request.url).pathname;
          requestedPaths.push(pathname);
          if (pathname === '/index.html') {
            return new Response('<!doctype html><div id="root"></div>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            });
          }
          return new Response('Not Found', { status: 404 });
        },
      },
    },
  };
}

describe('spaMiddleware', () => {
  it('falls back deep app routes to index.html', async () => {
    const requestedPaths: string[] = [];
    const url = 'https://bill.example/app/transactions';

    const response = await spaMiddleware(makeCtx(url, requestedPaths) as any, (async () => undefined) as any);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('id="root"');
    expect(requestedPaths).toEqual(['/app/transactions', '/index.html']);
  });

  // 对齐上游 #169（serve_spa 静态目录边界校验）：percent-decode 后越出静态根的
  // 请求路径一律 404（Not found envelope），不触达 ASSETS 也不回落 index.html。
  it('encoded traversal path → 404 envelope（对齐上游 #169）', async () => {
    const requestedPaths: string[] = [];
    const assertBlocked = async (url: string) => {
      const response = await spaMiddleware(makeCtx(url, requestedPaths) as any, (async () => undefined) as any);
      expect(response.status).toBe(404);
      const body = await response.json() as { error?: { code?: string; message?: string } };
      expect(body.error?.code).toBe('NOT_FOUND');
      expect(body.error?.message).toBe('Not found');
    };

    await assertBlocked('https://bill.example/%2e%2e%2f%2e%2e%2fdata%2fdb.sqlite');
    await assertBlocked('https://bill.example/..%2f..%2fdata%2fdb.sqlite');
    await assertBlocked('https://bill.example/%2Fetc%2Fpasswd');
    await assertBlocked('https://bill.example/%ZZ');
    expect(requestedPaths).toEqual([]); // 不触达 ASSETS，也不回落 index.html
  });
});
