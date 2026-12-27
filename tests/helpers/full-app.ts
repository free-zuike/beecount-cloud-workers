/**
 * 全量 Worker 应用（src/index.ts 的 app）测试脚手架：
 * 真实 SQLite（D1 兼容）+ 模拟 Workers 静态资源绑定 ASSETS。
 * 供 HTTP 协议层差分测试与 MCP 传输层差分测试共用（两侧上游都带同一份静态目录）。
 */
import type { DatabaseSync } from 'node:sqlite';
import { app } from '../../src/index';
import { createRealDb } from './realsql-db';

export interface FullAppEnv {
  DB: D1Database;
  JWT_SECRET: string;
  REGISTRATION_ENABLED: string;
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  [k: string]: unknown;
}

/** 与 scripts/parity/_upstream_server.py 里写出的静态目录内容一致。 */
export const STATIC_FILES: Record<string, { body: string; contentType: string }> = {
  '/index.html': { body: '<!doctype html><div id="root"></div>', contentType: 'text/html; charset=utf-8' },
  '/assets/app.js': { body: 'console.log(1)', contentType: 'text/javascript; charset=utf-8' },
};

export function makeAssets(): FullAppEnv['ASSETS'] {
  return {
    async fetch(request: Request): Promise<Response> {
      const pathname = new URL(request.url).pathname;
      const file = STATIC_FILES[pathname];
      if (!file) return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      const body = new TextEncoder().encode(file.body);
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': file.contentType,
          'Content-Length': String(body.length),
          'Accept-Ranges': 'bytes',
        },
      });
    },
  };
}

export interface FullAppHarness {
  sqlite: DatabaseSync;
  db: D1Database;
  env: FullAppEnv;
}

export function createFullAppHarness(): FullAppHarness {
  const { sqlite, db } = createRealDb();
  const env: FullAppEnv = {
    DB: db,
    JWT_SECRET: 'test-secret-0123456789abcdef0123456789',
    REGISTRATION_ENABLED: 'true',
    // 与 scripts/parity/_upstream_server.py 的环境一致（上游 settings.scheduler_timezone）
    SCHEDULER_TIMEZONE: 'Asia/Shanghai',
    ASSETS: makeAssets(),
  };
  return { sqlite, db, env };
}

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/** 直接调用 Worker 默认导出的 fetch（完整中间件链）；请求 URL 用固定 https 源。 */
export async function fetchApp(env: FullAppEnv, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit | null): Promise<Response> {
  const upper = method.toUpperCase();
  const noBody = upper === 'GET' || upper === 'HEAD';
  // undici 的 Request 不接受 TRACE/CONNECT 方法：先用 POST 构造再覆盖 method
  const ctorMethod = ['TRACE', 'TRACK', 'CONNECT'].includes(upper) ? 'POST' : method;
  const request = new Request('https://app.test/', { method: ctorMethod, headers, body: noBody ? undefined : (body ?? null) });
  if (ctorMethod !== method) Object.defineProperty(request, 'method', { value: method, configurable: true });
  // WHATWG URL 会规范化点段（`..` / `.`）与反斜杠；真实 HTTP 请求目标原样到达 uvicorn，这里覆盖 url 保留原始路径
  Object.defineProperty(request, 'url', { value: `https://app.test${path}`, configurable: true });
  const worker = (await import('../../src/index')).default;
  return worker.fetch(request, env as never, CTX);
}

/**
 * 直接把库建好并把 setup_completed 置 1（跳过首次部署向导页；上游由 ensure_admin 启动
 * 引导，Workers 用 setup 页面属架构例外）。不经过 HTTP，避免污染 /metrics 计数。
 * 应用首次请求仍会走 ensureInitialized（initializeDatabase 幂等），并读到 setup_completed=1。
 */
export async function initFullApp(h: FullAppHarness): Promise<void> {
  const { initializeDatabase } = await import('../../src/db/schema');
  await initializeDatabase(h.db);
  h.sqlite.prepare("INSERT OR REPLACE INTO system_settings (id, timezone_offset, setup_completed) VALUES ('default', -480, 1)").run();
}

export { app };
