import { Context, Next } from 'hono';
import { httpError } from '../lib/http-error';
import { decodedRequestPath, encodeStaticPath, resolveInsideStaticRoot } from '../lib/python-path';
import { matchUpstreamRoute } from '../lib/upstream-router';

// 对齐上游 serve_spa：protected_prefixes = ("api/", "docs", "redoc", "openapi.json",
// "healthz", "ws") 对**解码后、去掉前导 /** 的路径做 startswith 判断，命中即 404（统一
// envelope），不回落 SPA。所以 /ready/、/metrics/ 回落 index.html，而 /docsfoo 是 404。
const PROTECTED_PREFIXES = ['api/', 'docs', 'redoc', 'openapi.json', 'healthz', 'ws'];

// Workers 首次部署向导（架构例外：上游由 ensure_admin 在启动时创建管理员）。
const SETUP_ENTRY_PATHS = ['app', 'app/'];

export async function setupCompleted(c: Context): Promise<boolean> {
  try {
    const settings = await (c.env.DB as D1Database)
      .prepare('SELECT setup_completed FROM system_settings WHERE id = ?')
      .bind('default')
      .first<{ setup_completed: number }>();
    return settings?.setup_completed === 1;
  } catch {
    return false;
  }
}

function originOf(c: Context): string {
  return new URL(c.req.url).origin;
}

type Assets = { fetch: (request: Request) => Promise<Response> };

/** 上游：`(_static_dir / full_path).resolve()` 是文件则返回该文件，否则回落 index.html。 */
async function fetchStaticFile(c: Context, fullPath: string): Promise<Response> {
  const segments = resolveInsideStaticRoot(fullPath);
  const assets = c.env.ASSETS as Assets;
  if (segments) {
    // 用解析后的路径取资产（/assets/../assets/app.js 这类在静态根内可解析的路径上游会命中真实文件）
    const target = new URL(encodeStaticPath(segments), c.req.url);
    const res = await assets.fetch(new Request(target, c.req.raw));
    if (res.status === 200) return res;
  }
  return assets.fetch(new Request(`${originOf(c)}/index.html`, { method: 'GET' }));
}

/** 上游 serve_spa(full_path)：full_path 为解码后去掉前导 `/` 的路径。 */
export async function serveSpa(c: Context, fullPath: string): Promise<Response> {
  if (PROTECTED_PREFIXES.some((p) => fullPath.startsWith(p))) {
    return httpError(c, 404, 'Not found');
  }
  // percent-decode 后越出静态根（`..` / 编码的绝对路径）→ 404；非法转义（%ZZ）只是普通文件名
  if (!resolveInsideStaticRoot(fullPath)) {
    return httpError(c, 404, 'Not found');
  }
  if (SETUP_ENTRY_PATHS.includes(fullPath) && !(await setupCompleted(c))) {
    return c.redirect('/app/setup', 302);
  }
  return fetchStaticFile(c, fullPath);
}

/** 上游 serve_root：GET / 直接返回 index.html（Workers 首次部署未完成向导时例外）。 */
export async function serveRoot(c: Context, setupPage: () => Response): Promise<Response> {
  if (!(await setupCompleted(c))) return setupPage();
  const assets = c.env.ASSETS as Assets;
  return assets.fetch(new Request(`${originOf(c)}/index.html`, { method: 'GET' }));
}

/**
 * 兜底 SPA 中间件：正常流量已在 upstreamRouter 里按上游路由表分流（405 / 404 / SPA），
 * 走到这里的是 Worker 独有路由未命中等情况，同样按上游语义处理。
 */
export const spaMiddleware = async (c: Context, next: Next) => {
  const path = decodedRequestPath(c.req.url);
  const match = matchUpstreamRoute(c.req.method, path);
  if (match.kind === 'full') return next();
  if (match.kind === 'method-not-allowed') {
    return c.body(JSON.stringify({ detail: 'Method Not Allowed' }), 405, {
      'Content-Type': 'application/json',
      Allow: match.allow,
    });
  }
  return serveSpa(c, path.slice(1));
};
