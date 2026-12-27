import type { Context } from 'hono';

/**
 * 请求 ID：对齐上游 observability.install_request_middleware —— 取请求头 X-Request-ID，
 * 没有则生成 uuid4().hex（32 位小写十六进制，不带连字符）。错误 envelope 里的
 * request_id 与响应头 X-Request-ID 是同一个值。
 *
 * 未经 index.ts 请求观测中间件的子应用（单测直接挂路由）没有这个上下文变量，
 * 回退为请求头或空串。
 */
/** 只需要能读 context 变量与请求头的最小形状（部分调用方只有 { req } 桩）。 */
export interface RequestIdContext {
  get?: (key: string) => unknown;
  req: { header(name: string): string | undefined };
}

export function getRequestId(c: RequestIdContext | Context): string {
  let value: unknown;
  try {
    value = typeof (c as RequestIdContext).get === 'function' ? (c as RequestIdContext).get!('requestId') : undefined;
  } catch {
    value = undefined;
  }
  if (typeof value === 'string' && value) return value;
  return c.req.header('X-Request-ID') || '';
}

export function newRequestId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}
