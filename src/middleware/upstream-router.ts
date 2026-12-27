/**
 * 按**上游路由表**在鉴权之前完成路由层判定（Starlette 语义）。
 *
 * Hono 对"路径存在但方法不对"一律 404，而且 `/api/v1/*` 鉴权中间件先于路由匹配执行；
 * 上游则是路由匹配先于一切依赖：方法不匹配 → 405 + Allow，未知路径 → SPA 兜底
 * （受保护前缀 404 "Not found"，其余回落 index.html）。这个中间件在鉴权前复刻该行为。
 *
 * Worker 独有路由（/api/v1/setup、/invite/:code、OAuth2 回调等）不在上游表里，
 * 它们按 Hono 自己的注册匹配，其余路径一律以上游表为准。
 */
import type { Context, Hono, Next } from 'hono';
import { matchUpstreamRoute, UPSTREAM_ROUTES } from '../lib/upstream-router';
import { decodedRequestPath } from '../lib/python-path';
import { serveSpa } from './spa';

interface LocalRoute {
  method: string;
  regex: RegExp;
}

/** Starlette `Route.handle`：405 + `{"detail":"Method Not Allowed"}` + Allow。 */
export function methodNotAllowed(c: Context, allow: string): Response {
  return c.body(JSON.stringify({ detail: 'Method Not Allowed' }), 405, {
    'Content-Type': 'application/json',
    Allow: allow,
  });
}

function honoPathRegex(pattern: string): RegExp {
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === ':') {
      const m = /^:([A-Za-z0-9_]+)(?:\{(.+)\})?/.exec(pattern.slice(i));
      if (m) {
        re += m[2] ? `(${m[2]})` : '([^/]+)';
        i += m[0].length;
        continue;
      }
    }
    if (ch === '*') {
      re += '.*';
      i += 1;
      continue;
    }
    re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  return new RegExp(`${re}$`);
}

function toHonoPattern(upstreamPath: string): string {
  return upstreamPath.replace(/\{[A-Za-z_][A-Za-z0-9_]*:path\}/g, '*').replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, (_, name: string) => `:${name}`);
}

export function createUpstreamRouter(app: Hono<any, any, any>) {
  const upstreamPatterns = new Set(UPSTREAM_ROUTES.map((r) => toHonoPattern(r.path)));
  let localRoutes: LocalRoute[] | null = null;

  const hasLocalRoute = (method: string, path: string): boolean => {
    if (!localRoutes) {
      localRoutes = [];
      for (const r of app.routes as Array<{ method: string; path: string }>) {
        if (r.method === 'ALL' || r.method === 'USE') continue;
        if (upstreamPatterns.has(r.path)) continue;
        localRoutes.push({ method: r.method, regex: honoPathRegex(r.path) });
      }
    }
    return localRoutes.some((r) => r.method === method && r.regex.test(path));
  };

  return async (c: Context, next: Next) => {
    const method = c.req.method;
    const path = decodedRequestPath(c.req.url);
    const match = matchUpstreamRoute(method, path);
    if (match.kind === 'full') return next();
    if (hasLocalRoute(method, path)) return next();
    if (match.kind === 'spa') return serveSpa(c, path.slice(1));
    return methodNotAllowed(c, match.allow);
  };
}
