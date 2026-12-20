import { Context, Next } from 'hono';
import { httpError } from '../lib/http-error';

// 对齐原版 serve_spa 的 protected_prefixes = ("api/", "docs", "redoc",
// "openapi.json", "healthz", "ws")：这些前缀未匹配到路由时直接 404（由
// app.notFound 输出统一 envelope），不回落到 SPA index.html。
// 本项目无 OpenAPI 页面（docs/redoc/openapi.json 不适用）。此前这里还列着
// 已移除的无前缀别名（/sync、/read 等），它们回落 SPA 会拿到 200 首页，
// 与原版行为不一致，故一并清理。
const API_PATHS = [
  '/api/',
  '/healthz',
  '/ws',
];

const STATIC_PREFIXES = [
  '/assets/',
  '/branding/',
  '/icons/',
];

/**
 * 对齐原版 #169 serve_spa 的静态根边界校验：
 * 请求路径按 percent-decode 后可能带 `..` / `.` 段，或以 `/` 开头（绝对路径
 * 会丢弃静态根）。解析后必须仍落在静态根内，否则 404（不回落 index.html）。
 * Workers 侧静态资产走 ASSETS 绑定（无真实文件系统），此校验用于行为对齐
 * （编码穿越路径 → 404 而非 SPA 首页）与纵深防御。
 */
function isPathInsideStaticRoot(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false; // 非法编码（如 %zz）→ 视同越界
  }
  if (decoded.includes('\0')) return false;
  // 去掉 URL 固有前导 '/'；若其余部分仍以 '/' 开头（编码的绝对路径 %2F...），
  // pathlib 语义下为绝对路径 → 直接越界
  const rel = decoded.replace(/^\//, '');
  if (rel.startsWith('/')) return false;
  const stack: string[] = [];
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return false; // 出根
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return true;
}

export const spaMiddleware = async (c: any, next: Next) => {
  const url = new URL(c.req.url);
  const pathname = url.pathname;

  if (API_PATHS.some(p => pathname.startsWith(p))) {
    return await next();
  }

  // 对齐原版 #169：路径越出静态根 → 404（Not found envelope），不回落 index.html
  if (!isPathInsideStaticRoot(pathname)) {
    return httpError(c, 404, 'Not found');
  }

  if (pathname === '/' || pathname === '/app' || pathname === '/app/') {
    try {
      const settings = await (c.env.DB as D1Database).prepare("SELECT setup_completed FROM system_settings WHERE id = ?").bind('default').first<{ setup_completed: number }>();
      if (!settings || settings.setup_completed !== 1) {
        console.log('[SPA] Setup not completed, redirecting to /app/setup');
        return c.redirect('/app/setup', 302);
      }
    } catch (e) {
      console.error('[SPA] Setup check error:', (e as Error).message);
      return c.redirect('/app/setup', 302);
    }
  }

  const isStaticAsset = STATIC_PREFIXES.some(p => pathname.startsWith(p)) ||
                        pathname === '/manifest.webmanifest' ||
                        pathname === '/sw.js';

  const res = await c.env.ASSETS.fetch(c.req.raw);

  if (isStaticAsset) {
    return res;
  }

  if (res.status === 404) {
    const indexRes = await c.env.ASSETS.fetch(new Request(`${url.origin}/index.html`, { method: 'GET' }));
    return indexRes;
  }

  return res;
};