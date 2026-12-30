/**
 * 按**上游路由注册顺序**复刻 Starlette `Router.app` 的分发语义。
 *
 * 上游（生产形态，带 web 静态目录）对任意 HTTP 请求：
 *  1. 依次扫描路由，第一条 method+path 都匹配的路由处理请求；
 *  2. 没有完全匹配时，取**第一条**仅 path 匹配的路由，返回 405 `{"detail":"Method Not Allowed"}`，
 *     Allow 头为该路由的方法（APIRoute 只有 GET 时不含 HEAD，所以 HEAD 请求 API 也是 405）；
 *  3. 末尾的 `GET /{full_path:path}` 兜底一切路径：GET 落到 SPA，其他方法 405 + `Allow: GET`。
 *
 * 路由表由 scripts/parity/gen_route_table.py 从上游应用导出（upstream-route-table.json），
 * check.mjs 每次同步都会重新生成比对，漂移即失败。
 */
import table from './upstream-route-table.json';

export interface UpstreamRoute {
  /** null = ASGI 端点（如 MCP Streamable HTTP），任意方法放行 */
  methods: string[] | null;
  path: string;
}

export type UpstreamRouteMatch =
  | { kind: 'full' }
  | { kind: 'spa' }
  | { kind: 'method-not-allowed'; allow: string };

export const UPSTREAM_ROUTES: readonly UpstreamRoute[] = table;
export const UPSTREAM_CATCH_ALL_PATH = '/{full_path:path}';

/** Starlette compile_path：字面量 re.escape，`{name}` → `[^/]+`，`{name:path}` → `.*`。 */
export function starlettePathRegex(pattern: string): RegExp {
  const paramRe = /\{([a-zA-Z_][a-zA-Z0-9_]*)(?::([a-zA-Z_][a-zA-Z0-9_]*))?\}/g;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = '^';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = paramRe.exec(pattern)) !== null) {
    out += esc(pattern.slice(last, m.index));
    // 上游路由未使用 int/uuid 等转换器；出现新转换器时 gen_route_table 会带入 path
    out += m[2] === 'path' ? '(.*)' : '([^/]+)';
    last = paramRe.lastIndex;
  }
  out += esc(pattern.slice(last));
  return new RegExp(`${out}$`);
}

interface Compiled extends UpstreamRoute {
  regex: RegExp;
  isWebsocket: boolean;
  isCatchAll: boolean;
}

const COMPILED: readonly Compiled[] = UPSTREAM_ROUTES.map((r) => ({
  ...r,
  regex: starlettePathRegex(r.path),
  isWebsocket: Array.isArray(r.methods) && r.methods.includes('WEBSOCKET'),
  isCatchAll: r.path === UPSTREAM_CATCH_ALL_PATH,
}));

/** 解码后的请求路径（ASGI scope["path"]）+ HTTP 方法 → 上游路由层结论。 */
export function matchUpstreamRoute(method: string, decodedPath: string): UpstreamRouteMatch {
  let firstPartial: UpstreamRoute | null = null;
  let headFallback: Compiled | null = null;
  for (const route of COMPILED) {
    if (route.isWebsocket) continue; // WebSocketRoute 只匹配 websocket scope
    if (!route.regex.test(decodedPath)) continue;
    if (route.methods === null) return { kind: 'full' }; // ASGI 端点：不限方法
    if (route.methods.includes(method)) {
      return route.isCatchAll ? { kind: 'spa' } : { kind: 'full' };
    }
    // FastAPI 0.170+：HEAD 请求可回落到同路径 GET 路由（显式 HEAD 路由优先）
    if (method === 'HEAD' && route.methods.includes('GET') && !headFallback) {
      headFallback = route;
    }
    if (!firstPartial) firstPartial = route;
  }
  if (headFallback) {
    return headFallback.isCatchAll ? { kind: 'spa' } : { kind: 'full' };
  }
  const methods = firstPartial?.methods ?? ['GET'];
  let allow = methods.join(', ');
  // FastAPI 0.170+：GET 路由的 405 Allow 自动补 HEAD
  if (methods.includes('GET') && !methods.includes('HEAD')) allow += ', HEAD';
  return { kind: 'method-not-allowed', allow };
}
