/**
 * Scope 门禁中间件（对齐上游 deps.require_scopes / require_any_scopes + routers
 * read/_shared.py _READ_SCOPE_DEP、write/_shared.py _WRITE_SCOPE_DEP、devices.py）。
 *
 * 默认（ALLOW_APP_RW_SCOPES 未设 / true，与上游生产默认一致）：read 需要
 * web_read 或 app_write；write 需要 web_write 或 app_write；devices 需要
 * ops_write 或 app_write。
 * 开启严格模式（ALLOW_APP_RW_SCOPES=false，对齐上游 conftest.py）：read 只认
 * web_read、write 只认 web_write、devices 只认 ops_write——app token（只有
 * app_write）访问 read/write/devices → 403。
 *
 * 依赖 authMiddleware 已把 scopes 写入 c.get('scopes')。
 */
import { Context, Next } from 'hono';
import { httpError } from '../lib/http-error';
import { envBool } from '../lib/env';

export function allowAppRwScopes(c: any): boolean {
  return envBool((c.env as any)?.ALLOW_APP_RW_SCOPES, true);
}

export function requireAnyScopes(c: any, required: string[], allowed: string[]): Response | null {
  const scopes = new Set<string>(c.get('scopes') ?? []);
  if (required.some((s) => scopes.has(s))) return null;
  if (allowed.some((s) => scopes.has(s))) return null;
  return httpError(c, 403, 'Insufficient scope');
}

export const scopeGuard = async (c: Context, next: Next) => {
  const path = c.req.path;
  const loose = allowAppRwScopes(c);
  const scopes = new Set<string>(c.get('scopes') ?? []);

  let required: string[];
  let allowed: string[] = [];
  if (path.startsWith('/read/') || path === '/read' || path.startsWith('/api/v1/read/') || path === '/api/v1/read') {
    required = ['web_read'];
    allowed = loose ? ['app_write'] : [];
  } else if (
    /^\/api\/v1\/write\/ledgers\/[^/]+\/transactions\/batch\/move(?:\/prepare)?$/.test(path)
    || /^\/write\/ledgers\/[^/]+\/transactions\/batch\/move(?:\/prepare)?$/.test(path)
  ) {
    // 上游 transactions_move.py 用 require_scopes(SCOPE_APP_WRITE)：不接受 web_write，也不受 loose 开关影响
    required = ['app_write'];
    allowed = [];
  } else if (path.startsWith('/write/') || path === '/write' || path.startsWith('/api/v1/write/') || path === '/api/v1/write') {
    required = ['web_write'];
    allowed = loose ? ['app_write'] : [];
  } else if (path.startsWith('/devices/') || path === '/devices' || path.startsWith('/api/v1/devices/') || path === '/api/v1/devices') {
    if (/\/sync-health$/.test(path)) {
      required = ['web_read'];
      allowed = [];
    } else {
      required = ['ops_write'];
      allowed = loose ? ['app_write'] : [];
    }
  } else {
    return next();
  }

  if (required.some((s) => scopes.has(s)) || allowed.some((s) => scopes.has(s))) {
    return next();
  }
  return httpError(c, 403, 'Insufficient scope');
};