/**
 * Starlette 1.10 `CORSMiddleware` 的逐行移植（上游 main.py 的配置：
 * allow_credentials=True、allow_methods=["*"]、allow_headers=["*"]、expose_headers=["Retry-After"]）。
 *
 * 不用 hono/cors：它返回 204、不回显 Origin、不输出 Allow-Credentials，且预检头与上游不同。
 */
import type { Context, Next } from 'hono';

const ALL_METHODS = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'QUERY'];
const SAFELISTED_HEADERS = ['Accept', 'Accept-Language', 'Content-Language', 'Content-Type'];
const PREFLIGHT_VARY =
  'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network';

export interface CorsOptions {
  allowOrigins: string[];
  allowCredentials?: boolean;
  allowMethods?: string[];
  allowHeaders?: string[];
  exposeHeaders?: string[];
  maxAge?: number;
}

/** 上游 config.py：`cors_origins` 默认 "http://localhost:8080,http://localhost:5173,http://localhost:3000" */
export const DEFAULT_CORS_ORIGINS = 'http://localhost:8080,http://localhost:5173,http://localhost:3000';

/** 同 settings.cors_origin_list：按逗号切分、strip、丢弃空项 */
export function parseCorsOrigins(raw: string | undefined | null): string[] {
  const s = typeof raw === 'string' ? raw : DEFAULT_CORS_ORIGINS;
  return s.split(',').map((x) => x.trim()).filter((x) => x !== '');
}

interface Compiled {
  allowOrigins: string[];
  allowMethods: string[];
  allowHeaders: string[];
  allowAllOrigins: boolean;
  allowAllHeaders: boolean;
  allowCredentials: boolean;
  preflightExplicitAllowOrigin: boolean;
  simpleHeaders: Record<string, string>;
  preflightHeaders: Record<string, string>;
}

const cache = new Map<string, Compiled>();

function compile(opts: CorsOptions): Compiled {
  const key = JSON.stringify(opts);
  const hit = cache.get(key);
  if (hit) return hit;
  // 默认值即上游 FastAPI 的 CORSMiddleware 参数（allow_credentials=True 等）
  let allowMethods = opts.allowMethods ?? ['*'];
  if (allowMethods.includes('*')) allowMethods = ALL_METHODS;
  const allowHeadersIn = opts.allowHeaders ?? ['*'];
  const allowAllHeaders = allowHeadersIn.includes('*');
  const allowAllOrigins = opts.allowOrigins.includes('*');
  const allowCredentials = opts.allowCredentials ?? true;
  const exposeHeaders = opts.exposeHeaders ?? ['Retry-After'];
  const maxAge = opts.maxAge ?? 600;
  const preflightExplicitAllowOrigin = !allowAllOrigins || allowCredentials;

  const simpleHeaders: Record<string, string> = {};
  if (allowAllOrigins) simpleHeaders['Access-Control-Allow-Origin'] = '*';
  if (allowCredentials) simpleHeaders['Access-Control-Allow-Credentials'] = 'true';
  if (exposeHeaders.length) simpleHeaders['Access-Control-Expose-Headers'] = exposeHeaders.join(', ');

  const preflightHeaders: Record<string, string> = { Vary: PREFLIGHT_VARY };
  if (!preflightExplicitAllowOrigin) preflightHeaders['Access-Control-Allow-Origin'] = '*';
  preflightHeaders['Access-Control-Allow-Methods'] = allowMethods.join(', ');
  preflightHeaders['Access-Control-Max-Age'] = String(maxAge);
  const allowHeaders = [...new Set([...SAFELISTED_HEADERS, ...allowHeadersIn])].sort();
  if (allowHeaders.length && !allowAllHeaders) preflightHeaders['Access-Control-Allow-Headers'] = allowHeaders.join(', ');
  if (allowCredentials) preflightHeaders['Access-Control-Allow-Credentials'] = 'true';

  const compiled: Compiled = {
    allowOrigins: opts.allowOrigins,
    allowMethods,
    allowHeaders: allowHeaders.map((h) => h.toLowerCase()),
    allowAllOrigins,
    allowAllHeaders,
    allowCredentials,
    preflightExplicitAllowOrigin,
    simpleHeaders,
    preflightHeaders,
  };
  cache.set(key, compiled);
  return compiled;
}

/** Hono 的 c.res 在处理器返回后可能不可变（例如 ASSETS.fetch 的响应），需要时克隆。 */
export function ensureMutableResponse(c: Context): Response {
  const res = c.res;
  try {
    res.headers.set('x-hono-probe', '1');
    res.headers.delete('x-hono-probe');
    return res;
  } catch {
    const clone = new Response(res.body, res);
    c.res = clone;
    return clone;
  }
}

function isAllowedOrigin(c: Compiled, origin: string): boolean {
  return c.allowAllOrigins || c.allowOrigins.includes(origin);
}

export function starletteCors(opts: CorsOptions) {
  const cfg = compile(opts);
  return async (c: Context, next: Next) => {
    const originHeader = c.req.header('Origin');
    const origin = originHeader === undefined ? undefined : originHeader;
    const acrm = c.req.header('Access-Control-Request-Method');

    if (origin !== undefined && c.req.method === 'OPTIONS' && acrm !== undefined) {
      // 预检完全由 CORS 中间件应答：不经过请求观测中间件（没有 X-Request-ID，也不计入 metrics）
      const headers: Record<string, string> = { ...cfg.preflightHeaders };
      const failures: string[] = [];
      if (isAllowedOrigin(cfg, origin)) {
        if (cfg.preflightExplicitAllowOrigin) headers['Access-Control-Allow-Origin'] = origin;
      } else {
        failures.push('origin');
      }
      if (!cfg.allowMethods.includes(acrm)) failures.push('method');
      const requestedHeaders = c.req.header('Access-Control-Request-Headers');
      if (cfg.allowAllHeaders && requestedHeaders !== undefined) {
        // allow_headers=["*"]：原样回显 Access-Control-Request-Headers（Starlette 不去重/不改大小写）
        headers['Access-Control-Allow-Headers'] = requestedHeaders;
      } else if (requestedHeaders !== undefined) {
        for (const header of requestedHeaders.split(',').map((h) => h.trim().toLowerCase())) {
          if (header === '' || !cfg.allowHeaders.includes(header)) {
            failures.push('headers');
            break;
          }
        }
      }
      const privateNetwork = c.req.header('Access-Control-Request-Private-Network');
      if (privateNetwork !== undefined) failures.push('private-network');
      if (failures.length) {
        return c.body(`Disallowed CORS ${failures.join(', ')}`, 400, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
      }
      return c.body('OK', 200, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
    }

    await next();

    // 未捕获异常（app.onError 未设置 unhandledError=false 之外的路径）：上游的 500 由最外层
    // ServerErrorMiddleware 直接产出，不经过 CORSMiddleware 的后置处理（无 Vary / CORS 头）
    let unhandled = false;
    try {
      unhandled = Boolean((c as unknown as { get?: (k: string) => unknown }).get?.('unhandledError'));
    } catch {
      unhandled = false;
    }
    if (unhandled) return c.res;

    const res = ensureMutableResponse(c);
    if (origin !== undefined) {
      for (const [k, v] of Object.entries(cfg.simpleHeaders)) res.headers.set(k, v);
    }
    const vary = res.headers.get('Vary');
    const appendVary = () => res.headers.set('Vary', vary ? `${vary}, Origin` : 'Origin');
    if (origin !== undefined && isAllowedOrigin(cfg, origin)) {
      if (cfg.preflightExplicitAllowOrigin) res.headers.set('Access-Control-Allow-Origin', origin);
      appendVary();
    } else {
      appendVary();
    }
    return res;
  };
}
