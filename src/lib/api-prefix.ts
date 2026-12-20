/**
 * 部署可配置的 API 前缀（wrangler [vars] API_PREFIX，默认 /api/v1）。
 *
 * Workers 里 env 是请求级的，而 Hono 路由在模块加载时静态注册，所以 Worker 入口
 * （src/index.ts 的 default.fetch）读到配置后把外部前缀重写到 canonical /api/v1；
 * 同时所有“对外可见的 URL”（头像、OAuth 回调、.well-known resource）用
 * resolveApiPrefix 拼回配置值。内部 self-call 直接走 canonical app，不受影响。
 */
export const DEFAULT_API_PREFIX = '/api/v1';

/** 归一化部署配置的前缀；非法值回退默认（'/api/v1'），保证不会生成 '/api/v1/api/v1'。 */
export function resolveApiPrefix(raw?: string | null): string {
  if (typeof raw !== 'string') return DEFAULT_API_PREFIX;
  let prefix = raw.trim();
  if (!prefix) return DEFAULT_API_PREFIX;
  if (!prefix.startsWith('/')) prefix = '/' + prefix;
  prefix = prefix.replace(/\/+$/, '');
  // 拒绝空白/查询串/片段/连续斜杠，以及单独一个 '/'
  if (!prefix || prefix === '/' || /[\s?#]/.test(prefix) || prefix.includes('//')) return DEFAULT_API_PREFIX;
  return prefix;
}

/** 把 canonical 路由路径拼成对外可访问的绝对 URL（origin + 配置前缀 + path）。 */
export function publicApiUrl(
  c: { req: { url: string }; env?: { API_PREFIX?: string } },
  path: string,
): string {
  const origin = new URL(c.req.url).origin;
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${origin}${resolveApiPrefix(c.env?.API_PREFIX)}${suffix}`;
}
/**
 * Worker 入口用：把外部配置前缀重写回 canonical /api/v1。
 * 返回 null 表示该请求命中旧默认前缀、在自定义前缀部署下应被屏蔽（404）。
 */
export function rewriteApiPrefixRequest(request: Request, apiPrefix: string): Request | null {
  if (apiPrefix === DEFAULT_API_PREFIX) return request;
  const url = new URL(request.url);
  if (url.pathname === apiPrefix || url.pathname.startsWith(apiPrefix + '/')) {
    const rewritten = new URL(request.url);
    rewritten.pathname = DEFAULT_API_PREFIX + url.pathname.slice(apiPrefix.length);
    return new Request(rewritten.toString(), request);
  }
  if (url.pathname === DEFAULT_API_PREFIX || url.pathname.startsWith(DEFAULT_API_PREFIX + '/')) {
    return null;
  }
  return request;
}
