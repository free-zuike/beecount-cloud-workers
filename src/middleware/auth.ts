import { Context, Next } from 'hono';
import { validateAccessToken } from '../auth';
import { httpError, httpErrorPayload } from '../lib/http-error';
import { getRequestId } from '../lib/request-id';

function isPathOrChild(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

export const authMiddleware = async (c: any, next: Next) => {
  const path = c.req.path;
  // Only these exact route trees are self-authenticating/public. Bare startsWith
  // would also exempt siblings such as /api/v1/mcp-calls.
  // 头像例外仅限 GET 下载（<img> 不带 Authorization）；POST /profile/avatar 上传
  // 与原版一致需鉴权（上游 Depends(get_current_user)）。
  if (
    isPathOrChild(path, '/api/v1/auth') ||
    isPathOrChild(path, '/api/v1/mcp') ||
    isPathOrChild(path, '/api/v1/setup') ||
    (c.req.method === 'GET' && isPathOrChild(path, '/api/v1/profile/avatar'))
  ) {
    return next();
  }

  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    // 对齐原版：OAuth2 scheme 无凭据 → 401 "Not authenticated"
    return httpError(c, 401, 'Not authenticated', { 'WWW-Authenticate': 'Bearer' });
  }

  const token = authHeader.slice(7);

  // 对齐上游 get_current_user：PAT 只能用于 MCP endpoint
  if (token.startsWith('bcmcp_')) {
    return httpError(c, 403, 'PAT can only be used for MCP endpoints');
  }

  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      console.log(`[AUTH-MW] Invalid token format: parts=${parts.length}`);
      return httpError(c, 401, 'Invalid token');
    }
  } catch {
    return httpError(c, 401, 'Invalid token');
  }

  if (!c.env?.JWT_SECRET) {
    // fork 部署守卫（原版 secret 恒在 env）：envelope + hint 额外字段提示部署者
    return c.json({
      ...httpErrorPayload(500, 'Server configuration: JWT_SECRET not configured', getRequestId(c)),
      hint: 'Please set JWT_SECRET in your Cloudflare Worker environment variables',
    }, 500);
  }

  const validationResult = await validateAccessToken(token, c.env.JWT_SECRET);
  if (!validationResult) {
    console.log(`[AUTH-MW] Token rejected for ${path}: validation failed`);
    return httpError(c, 401, 'Invalid token');
  }
  if ('wrongType' in validationResult && validationResult.wrongType) {
    return httpError(c, 401, 'Invalid token type');
  }
  if ('expired' in validationResult && validationResult.expired) {
    console.log(`[AUTH-MW] Token expired for ${path}`);
    // 对齐上游 decode_token：过期 access token 统一报 Invalid token
    return httpError(c, 401, 'Invalid token');
  }
  if (!('userId' in validationResult) || !validationResult.userId) {
    return httpError(c, 401, 'Invalid token');
  }

  const userId = validationResult.userId;

  // 检查用户是否存在于数据库中（数据库被删后旧 token 不能继续使用）
  try {
    const user = await (c.env.DB as D1Database).prepare('SELECT id, is_enabled FROM users WHERE id = ?').bind(userId).first<{ id: string; is_enabled: number }>();
    if (!user) {
      console.log(`[AUTH-MW] User ${userId} not found in database, rejecting token`);
      return httpError(c, 401, 'User not found');
    }
    if (!user.is_enabled) {
      return httpError(c, 403, 'User disabled');
    }
  } catch {
    return httpError(c, 401, 'Invalid token');
  }

  const deviceId = c.req.header('X-Device-ID') || c.req.header('x-device-id');

  // 心跳：Hono 的 c.executionCtx 在没有执行上下文时**抛异常**（不是返回 undefined），
  // 必须 try/catch 包裹，否则测试环境/特殊调用路径会 500；失败也要留日志可观测。
  let execCtx: ExecutionContext | null = null;
  try { execCtx = c.executionCtx ?? null; } catch { execCtx = null; }
  if (deviceId && execCtx) {
    const now = new Date().toISOString();
    execCtx.waitUntil(
      c.env.DB
        .prepare('UPDATE devices SET last_seen_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
        .bind(now, deviceId, userId)
        .run()
        .catch((err: unknown) => console.error('[DEVICE-BUMP] failed:', deviceId, (err as Error)?.message))
    );
  }

  let effectiveScopes = validationResult.scopes ?? ['app_write'];
  // 兼容历史 Worker 签发的旧 Web access token（无 client_type、scope 仅 app_write）：
  // 浏览器会带 X-Device-ID；确认该设备是 Web 后恢复完整 Web scope，避免设备/健康页
  // 一直 403 AUTH_INSUFFICIENT_SCOPE，旧 token 一小时内自然过期。
  if (
    !validationResult.clientType
    && deviceId
    && effectiveScopes.length === 1
    && effectiveScopes[0] === 'app_write'
    && (path.startsWith('/api/v1/admin/') || path.startsWith('/api/v1/devices'))
  ) {
    try {
      const legacyDevice = await (c.env.DB as D1Database)
        .prepare('SELECT platform, name FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
        .bind(deviceId, userId)
        .first<{ platform: string | null; name: string | null }>();
      const isWeb = String(legacyDevice?.platform || '').toLowerCase() === 'web'
        || String(legacyDevice?.name || '').toLowerCase() === 'beecount web';
      if (isWeb) effectiveScopes = ['web_read', 'web_write', 'ops_write'];
    } catch { /* best-effort legacy migration */ }
  }

  c.set('userId', userId);
  c.set('deviceId', deviceId ?? null);
  // scopes 供 scope 门禁中间件使用(对齐上游 get_current_scopes)
  c.set('scopes', effectiveScopes);
  return next();
};
