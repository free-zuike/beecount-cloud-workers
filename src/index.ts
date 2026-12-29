import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { initializeDatabase, SCHEMA_VERSION } from './db/schema';
import { APP_NAME, resolveVersionPolicy } from './version';
import { authMiddleware } from './middleware/auth';
import { scopeGuard } from './middleware/scope';
import { validateAccessToken, createAccessToken } from './auth';
import { setSelfCall } from './mcp/transaction-service';
import { spaMiddleware, serveRoot } from './middleware/spa';
import { parseCorsOrigins, starletteCors } from './middleware/cors';
import { createUpstreamRouter } from './middleware/upstream-router';
import { restFloatJsonMiddleware } from './lib/rest-json-floats';
import { processBackupSchedule } from './services/backup-scheduler';
import { initLogger, serverLogger } from './lib/logger';
import { getFirstEnabledS3Config } from './routes/sys_config';
import { signRequest } from './lib/s3';
import { downloadFromStorage, deleteFromStorage } from './lib/storage-adapter';
import { detectSafeImageMime } from './lib/image-mime';
import { DEFAULT_API_PREFIX, resolveApiPrefix, publicApiUrl, rewriteApiPrefixRequest } from './lib/api-prefix';
import { httpError, httpErrorPayload, validationError } from './lib/http-error';
import { envBool } from './lib/env';
import { incMetric, renderPrometheusMetrics } from './lib/metrics';
import { getRequestId, newRequestId } from './lib/request-id';
import { decodedRequestPath, pythonUnquote, rawPathFromUrl } from './lib/python-path';

import setupRouter from './routes/setup';
import authRouter from './routes/auth';
import twoFactorRouter from './routes/two_factor';
import syncRouter from './routes/sync';
import readRouter from './routes/read';
import summaryRouter from './routes/summary';
import workspaceRouter, { workspaceLedgerRouter } from './routes/workspace';
import writeRouter from './routes/write';
import batchWriteRouter from './routes/batch_write';
import transactionMoveRouter from './routes/transactions_move';
import recurringRouter from './routes/recurring';
import notificationsRouter from './routes/notifications';
import devicesRouter from './routes/devices';
import profileRouter from './routes/profile';
import patsRouter from './routes/pats';
import attachmentsRouter from './routes/attachments';
import importRouter from './routes/import_data';
import aiRouter from './routes/ai';
import backupRouter from './routes/backup';
import adminBackupRouter, { adminBackupsRouter } from './routes/admin_backup';
import mcpCallsRouter from './routes/mcp_calls';
import { mcpTransportHandler } from './routes/mcp';
import docsRouter from './routes/openapi-docs';
import adminRouter from './routes/admin';
import sysConfigRouter from './routes/sys_config';

import { BeeCountDO } from './do';

type Bindings = {
  DB: D1Database;
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  BEECOUNT_DO: DurableObjectNamespace;
  R2?: R2Bucket;
  API_PREFIX?: string;
  JWT_SECRET: string;
  CORS_ORIGINS?: string;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_BUCKET_NAME?: string;
  S3_PATH_STYLE?: string;
  S3_CDN_DOMAIN?: string;
  CLOUDFLARE_API_TOKEN?: string;
  REGISTRATION_ENABLED?: string;
  PROJECT_PARTNERSHIPS_ENABLED?: string;
  BACKUP_WORKFLOW?: any;
  RAG_INDEX_SOURCE_URL?: string;
  RAG_INDEX_REFRESH_INTERVAL_SECONDS?: string;
  EMBEDDING_MODEL?: string;
  EMBEDDING_BASE_URL?: string;
  EMBEDDING_API_KEY?: string;
  AI_DOMESTIC_ONLY?: string;
  INTERNAL_CRON_TOKEN?: string;
  MCP_RECURRING_ENABLED?: string;
};

type Variables = {
  userId: string;
  deviceId: string | null;
};

type AppVariables = Variables & { requestId: string; unhandledError?: boolean };

/**
 * Hono 默认按 percent-encode 的原始路径匹配；ASGI 服务器（uvicorn）在进入路由前已
 * unquote 整个路径（`%2F` 也会变成真正的分隔符），Starlette 用解码后的路径匹配。
 * 这里用 Python unquote 语义解码后再交路由；`%` 重编码为 `%25`，让 Hono 对路径参数的
 * decodeURIComponent 还原成上游同样的参数值。
 */
const getPath = (request: Request): string => pythonUnquote(rawPathFromUrl(request.url)).replace(/%/g, '%25');

const app = new Hono<{ Bindings: Bindings; Variables: AppVariables }>({ getPath });

/**
 * 安装 MCP 工具「自调用 write 路由」默认实现（移植缺口修复）：
 * transaction-service 的 selfCallAdapter 默认抛 'selfCall not configured'，
 * 此前只有测试注入 mock —— 生产上 cron 周期规则入账、MCP 写入工具全部失败。
 *
 * 实现方式：进程内 app.fetch（同 isolate 直接调用 Hono 应用）——
 * 不依赖公开域名、fork 用户零配置，比 HTTP 自调用少一跳。
 */
function installDefaultSelfCall(env: { JWT_SECRET?: string }) {
  setSelfCall(async (method, path, userId, body) => {
    const token = await createAccessToken(userId, env.JWT_SECRET || '', ['app_write'], 60);
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
    const res = await app.fetch(
      new Request(`https://self.internal${path}`, {
        method,
        headers: isForm
          ? { Authorization: `Bearer ${token}` }
          : { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: isForm ? (body as unknown as FormData) : JSON.stringify(body),
      }),
      env as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never,
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Write request failed: ${res.status} ${text.slice(0, 500)}`);
    }
    return res.json() as Promise<Record<string, unknown>>;
  });
}

// 最外层：CORS（对齐上游 app.add_middleware(CORSMiddleware) 的位置）。
// 预检请求在 CORS 中间件直接应答，不进入请求观测中间件（没有 X-Request-ID、不计 metrics）。
app.use('*', (c, next) => {
  installDefaultSelfCall(c.env);
  return starletteCors({ allowOrigins: parseCorsOrigins(c.env.CORS_ORIGINS) })(c, next);
});

// Hono 的 text/html、text/plain 响应默认 `charset=UTF-8`；Starlette 是小写 `charset=utf-8`。
app.use('*', async (c, next) => {
  await next();
  const contentType = c.res.headers.get('Content-Type');
  if (contentType && /charset=UTF-8/i.test(contentType)) {
    c.res.headers.set('Content-Type', contentType.replace(/charset=UTF-8/i, 'charset=utf-8'));
  }
});

// FastAPI/Starlette QueryParams.get 对重复查询参数取最后一个值；Hono 的 c.req.query
// 默认返回第一个，这里统一为“最后一个”，保证业务值与参数校验输入一致。
app.use('*', async (c, next) => {
  const req = c.req as any;
  if (!req.__pydanticLastQuery) {
    const origQuery = req.query.bind(req);
    req.query = (key?: string) => {
      if (!key) return origQuery(key);
      const values = req.queries?.(key);
      if (Array.isArray(values) && values.length > 0) return values[values.length - 1];
      return undefined;
    };
    req.__pydanticLastQuery = true;
  }
  await next();
});

// ---- 请求观测中间件（对齐上游 observability.install_request_middleware）----
// X-Request-ID 取请求头，否则 uuid4().hex；X-Response-Time-Ms 两位小数；
// metrics：每个请求计 requests_total，按状态码百位计 status_Nxx，异常计 errors_total。
app.use('*', async (c, next) => {
  const requestId = c.req.header('X-Request-ID') || newRequestId();
  c.set('requestId', requestId);
  const start = performance.now();
  incMetric('beecount_http_requests_total');
  let status = 500;
  try {
    await next();
    status = c.res.status;
  } catch (err) {
    incMetric('beecount_http_errors_total');
    throw err;
  } finally {
    const elapsed = performance.now() - start;
    if (c.get('unhandledError')) incMetric('beecount_http_errors_total');
    incMetric(`beecount_http_status_${Math.floor(status / 100)}xx_total`);
    try {
      const userId = c.get('userId') || '-';
      console.log(`[ACCESS] ${c.req.method} ${c.req.path} → ${status} ${elapsed.toFixed(1)}ms req=${requestId} user=${userId}`);
      // 未捕获异常走 ServerErrorMiddleware（最外层）的 500 处理器：响应不经过观测 / CORS 中间件的
      // 后置处理（上游实测：没有 X-Request-ID / X-Response-Time-Ms / Vary 头）
      if (!c.get('unhandledError')) {
        const res = c.res;
        res.headers.set('X-Request-ID', requestId);
        res.headers.set('X-Response-Time-Ms', elapsed.toFixed(2));
        // Starlette Response 自带 content-length；Hono 对 HEAD 请求会丢弃 body（new Response(null, res)），
        // 这里按 GET 语义把 content-length 补上，保证 HEAD 响应的头与上游一致
        if (c.req.method === 'HEAD' && !res.headers.has('Content-Length')) {
          const len = (await res.clone().arrayBuffer()).byteLength;
          res.headers.set('Content-Length', String(len));
        }
      }
    } catch { /* 日志记录失败不影响请求 */ }
  }
});

let initialized = false;
let setupCompleted = false;

async function waitForSchemaVersion(db: D1Database, timeoutMs = 30000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const meta = await db.prepare("SELECT value FROM app_metadata WHERE key = 'schema_version'").first<{ value: string }>();
      if (meta?.value === String(SCHEMA_VERSION)) return true;
    } catch { /* first boot: table may not exist yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function initializeOnce(db: D1Database, coordination?: DurableObjectNamespace): Promise<void> {
  let lockStub: DurableObjectStub | null = null;
  let lockHolder: string | null = null;
  let acquired = false;

  if (coordination) {
    try {
      lockHolder = `schema-${SCHEMA_VERSION}-${crypto.randomUUID()}`;
      const lockId = coordination.idFromName(`schema-migration-v${SCHEMA_VERSION}`);
      lockStub = coordination.get(lockId);
      const lockResult = await lockStub.fetch('http://do/lock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ holder: lockHolder, ttlMs: 10 * 60 * 1000 }),
      }).then((r) => r.json<{ acquired: boolean }>());
      acquired = Boolean(lockResult.acquired);
    } catch {
      // DO coordination failure should not make a healthy D1 unusable. The
      // per-isolate promise still prevents duplicate work locally.
      lockStub = null;
      lockHolder = null;
    }
  }

  if (lockStub && !acquired) {
    if (!(await waitForSchemaVersion(db))) {
      throw new Error(`Timed out waiting for schema migration v${SCHEMA_VERSION}`);
    }
    return;
  }

  try {
    await initializeDatabase(db);
  } finally {
    if (lockStub && acquired && lockHolder) {
      try {
        await lockStub.fetch('http://do/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ holder: lockHolder }),
        });
      } catch { /* lock TTL is the final safety net */ }
    }
  }
}

async function ensureInitialized(db: D1Database, coordination?: DurableObjectNamespace): Promise<void> {
  if (!initialized) {
    // 注意：不能把初始化 Promise 缓存在模块级跨请求复用！
    // Workers 的 handle_cross_request_promise_resolution 语义：请求内创建的 Promise
    // 若在该请求结束后才 settle 会被丢弃并抛 "This promise was created by a request
    // that has since ended"；首个请求被取消/中断时缓存里的 Promise 永不 settle，
    // 该 isolate 后续所有请求 await 它都会 500（实测线上事故）。
    // 改为每个请求自行执行多实例安全的 initializeOnce（内部靠 DO 锁串行 +
    // waitForSchemaVersion 轮询），成功后仅用布尔 `initialized` 跳过后续请求
    // （initializeDatabase 命中 schema_version 时 1 次查询即返回，开销极小）。
    await initializeOnce(db, coordination);
    initLogger(db, coordination);
    initialized = true;
  }
  if (!setupCompleted) {
    try {
      const settings = await db.prepare("SELECT setup_completed FROM system_settings WHERE id = ?").bind('default').first<{ setup_completed: number }>();
      if (settings?.setup_completed === 1) setupCompleted = true;
    } catch { /* transient D1 error, retry next request */ }
  }
}
app.use('*', async (c, next) => {
  await ensureInitialized(c.env.DB, c.env.BEECOUNT_DO);
  await next();
});

// REST JSON 浮点文本对齐（FastAPI/Pydantic：整数值 float 输出 8000.0）
app.use('*', restFloatJsonMiddleware());

// 路由层判定先于鉴权：方法不匹配 405、未知路径走 SPA 兜底（对齐 Starlette），
// 否则 `/api/v1/*` 鉴权中间件会抢先把这些请求变成 401。
app.use('*', createUpstreamRouter(app));

app.get('/healthz', (c) => c.json({ status: 'ok' }));

// 就绪探针（对齐原版）：查 DB 确认可用
app.get('/ready', async (c) => {
  await c.env.DB.prepare('SELECT 1').run();
  return c.json({ status: 'ready' });
});

// Prometheus 指标（对齐上游 metrics.render_prometheus：counter → gauge → 带标签，按名排序）
app.get('/metrics', (c) => c.text(renderPrometheusMetrics(), 200, { 'Content-Type': 'text/plain; charset=utf-8' }));

// OAuth 2.0 Protected Resource Metadata (RFC 9728) — MCP 客户端（Claude /
// Cursor / Cline）连接前会探测此端点。我们只有静态 PAT、无 OAuth server，
// 所以声明 authorization_servers=[] + bearer header，让客户端走 Bearer 鉴权。
// 该端点必须存在且是可解析 JSON，否则 SDK 握手会因 schema 不匹配报错。
export function oauthProtectedResourceJson(base: string, apiPrefix: string = DEFAULT_API_PREFIX): Record<string, unknown> {
  return {
    resource: `${base}${apiPrefix}/mcp`,
    authorization_servers: [],
    bearer_methods_supported: ['header'],
    resource_documentation: 'https://github.com/TNT-Likely/BeeCount-Cloud/blob/main/docs/MCP.md',
  };
}
app.get('/.well-known/oauth-protected-resource', (c) => {
  const base = new URL(c.req.url).origin;
  return c.json(oauthProtectedResourceJson(base, resolveApiPrefix(c.env.API_PREFIX)));
});
// 部分 SDK 会按 oauth-protected-resource/<resource_path> 形式探测，同样返回
app.get('/.well-known/oauth-protected-resource/*', (c) => {
  const base = new URL(c.req.url).origin;
  return c.json(oauthProtectedResourceJson(base, resolveApiPrefix(c.env.API_PREFIX)));
});

// ---- 公共路由（无需鉴权）----
app.route('/api/v1/setup', setupRouter);
app.route('/api/v1/auth', authRouter);
app.route('/api/v1/auth/2fa', twoFactorRouter); // 对齐原版 /api/v1/auth/2fa
app.get('/api/v1/version', (c) => {
  // #151：下发 App 版本兼容策略（env 可覆盖，对齐上游 main.py public_version）
  const policy = resolveVersionPolicy(c.env as { APP_VERSION?: string; MIN_APP_VERSION?: string; RECOMMENDED_APP_VERSION?: string });
  return c.json({
    name: APP_NAME,
    version: policy.version,
    min_app_version: policy.minAppVersion,
    recommended_app_version: policy.recommendedAppVersion,
    capabilities: ['transaction_move_v1', 'recurring_rules_v1'],
  });
});

// 公开 Web 展示开关（对齐原版 /web-config）：仅暴露合作入口等开关，不泄漏实例配置。
// 原版 Settings.project_partnerships_enabled 默认 True，由环境变量控制；
// 这里同样读 vars（PROJECT_PARTNERSHIPS_ENABLED=false 关闭），fork 部署可控。
app.get('/api/v1/web-config', (c) =>
  c.json({
    project_partnerships_enabled: envBool(c.env.PROJECT_PARTNERSHIPS_ENABLED, true),
    ai_domestic_only: envBool(c.env.AI_DOMESTIC_ONLY, false),
  })
);

// 头像下载公开访问（与原版一致）
app.get('/api/v1/profile/avatar/:userId', async (c) => {
  const userId = c.req.param('userId');
  const db = c.env.DB;
  const r2 = c.env.R2;

  const profile = await db.prepare('SELECT avatar_file_id, avatar_version FROM user_profiles WHERE user_id = ?').bind(userId).first<{ avatar_file_id: string; avatar_version: number }>();
  if (!profile?.avatar_file_id) return httpError(c, 404, 'Profile avatar not found');

  const key = profile.avatar_file_id;

  // 统一走 downloadFromStorage（R2 优先 + 自动 beecount/ 前缀 + 所有备份远端回退），
  // 与上传端 uploadToStorage(prefixKey) 的 key 语义一致；兼容 avatar_file_id 为
  // 纯文件名（原版恢复导入）或已带前缀（beecount/avatars/...）的存量。
  const data = await downloadFromStorage(db, c.env, key.replace(/^beecount\//, ''));
  if (!data) return httpError(c, 404, 'Profile avatar not found');
  const imgType = detectSafeImageMime(data) || 'application/octet-stream';
  const fileName = String(key).split('/').pop() || String(key);
  const vParam = (c.req.query('v') || '').trim();
  return new Response(data, {
    headers: {
      'Content-Type': imgType,
      'Cache-Control': vParam ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Content-Disposition': `attachment; filename="${fileName.replace(/"/g, '')}"`,
    },
  });
});

// ---- OAuth2 回调（OAuth 提供商直接调用，GET 本身保持公开） ----
const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

app.get('/api/v1/admin/backup/remotes/oauth2/callback', async (c) => {
  const apiPrefix = resolveApiPrefix(c.env.API_PREFIX);
  const code = c.req.query('code');
  const provider = c.req.query('provider') || c.req.query('state') || '';
  if (!code) return c.text('Missing authorization code', 400);
  // 授权链接应带 state=<provider>（或 provider=<provider>），否则无法确定换 token 端点。
  // 缺失时页面提供下拉选择兜底，避免把 Dropbox 的 code 发到 Google 端点报 invalid_client。
  const providerOptions = ['drive', 'onedrive', 'dropbox']
    .map(p => `<option value="${p}"${p === provider ? ' selected' : ''}>${p}</option>`)
    .join('');
  // 跳转到回调页面，用前端 POST 换取 token
  c.header('Cache-Control', 'no-store');
  return c.html(`<!DOCTYPE html><html><body>
    <h2>授权成功</h2>
    <p>已收到授权码，请在几分钟内完成 Token 交换。</p>
    <code id="oauth-code" hidden>${escapeHtml(code)}</code>
    <p style="color:#c00">此操作要求当前浏览器已登录 BeeCount 管理员账户。</p>
    <form id="oauth-form">
      <p>Provider: <select id="oauth-provider">${providerOptions}</select></p>
      <p>Client ID: <input id="oauth-cid" size="60" style="font-family:monospace"></p>
      <p>Client Secret: <input id="oauth-csec" size="60" style="font-family:monospace"></p>
      <p><button type="submit">换取 Token</button></p>
    </form>
    <pre id="oauth-out" style="white-space:pre-wrap;word-break:break-all;border:1px solid #ccc;padding:8px"></pre>
    <script>
      const code = document.getElementById('oauth-code').textContent;
      const findAccessToken = () => {
        const legacy = localStorage.getItem('beecount.token');
        if (legacy) return legacy;
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith('beecount.token.')) {
            const value = localStorage.getItem(key);
            if (value) return value;
          }
        }
        return '';
      };
      document.getElementById('oauth-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const out = document.getElementById('oauth-out');
        out.textContent = '换取中...';
        try {
          const accessToken = findAccessToken();
          if (!accessToken) throw new Error('请先在当前站点登录管理员账户');
          const r = await fetch('${apiPrefix}/admin/backup/remotes/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + accessToken },
            body: JSON.stringify({
              code,
              provider: document.getElementById('oauth-provider').value,
              client_id: document.getElementById('oauth-cid').value.trim(),
              client_secret: document.getElementById('oauth-csec').value.trim(),
            }),
          });
          const j = await r.json();
          out.textContent = r.ok ? JSON.stringify(j, null, 2) : ('失败: ' + JSON.stringify(j));
        } catch (err) {
          out.textContent = '请求错误: ' + err.message;
        }
      });
    </script>
  </body></html>`);
});
app.post('/api/v1/admin/backup/remotes/oauth2/token', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ') || !c.env.JWT_SECRET) {
    return httpError(c, 401, 'Unauthorized');
  }
  const validation = await validateAccessToken(authHeader.slice(7), c.env.JWT_SECRET);
  if (!validation || !('userId' in validation) || !validation.userId) {
    return httpError(c, 401, 'Unauthorized');
  }
  const admin = await c.env.DB.prepare('SELECT is_admin, is_enabled FROM users WHERE id = ?')
    .bind(validation.userId).first<{ is_admin: number; is_enabled: number }>();
  if (!admin?.is_admin || !admin.is_enabled) return httpError(c, 403, 'Forbidden');

  let body: Record<string, string>;
  try {
    body = await c.req.json();
  } catch (_) {
    return httpError(c, 400, 'Invalid JSON body');
  }
  const { code, provider, client_id, client_secret } = body;
  if (!code || !client_id || !client_secret) return httpError(c, 400, 'Missing required fields');
  const tokenEndpoints: Record<string, string> = { drive: 'https://oauth2.googleapis.com/token', onedrive: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', dropbox: 'https://api.dropbox.com/oauth2/token' };
  const tokenUrl = tokenEndpoints[provider || 'drive'];
  if (!tokenUrl) return httpError(c, 400, `Unsupported provider: ${provider}`);
  try {
    const redirectUri = publicApiUrl(c, '/admin/backup/remotes/oauth2/callback');
    const params = new URLSearchParams({ code, client_id, client_secret, redirect_uri: redirectUri, grant_type: 'authorization_code' });
    if (provider === 'onedrive') params.set('scope', 'offline_access Files.ReadWrite');
    const resp = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const tokenData = await resp.json();
    // fork 扩展端点（上游无 oauth2/token 交换）：统一 envelope，details 作为顶层额外字段
    if (!resp.ok) {
      return c.json({
        ...httpErrorPayload(400, 'Token exchange failed', getRequestId(c)),
        details: tokenData,
      }, 400);
    }
    return c.json({ message: 'Token obtained successfully', token: tokenData });
  } catch (e) {
    return httpError(c, 500, (e as Error).message);
  }
});

// ---- 鉴权中间件 ----
app.use('/api/v1/*', authMiddleware);
app.use('/api/v1/attachments/*', authMiddleware);
app.use('/api/v1/import/*', authMiddleware);

// ---- Scope 门禁(对齐上游 require_scopes;默认宽松 ALLOW_APP_RW_SCOPES=true 与生产一致) ----
app.use('/api/v1/read/*', scopeGuard);
app.use('/api/v1/write/*', scopeGuard);
app.use('/api/v1/devices/*', scopeGuard);

// ---- 受保护路由 ----
app.route('/api/v1/sync', syncRouter);
app.route('/api/v1/read', readRouter);
app.route('/api/v1/read/summary', summaryRouter);
app.route('/api/v1/read/workspace', workspaceRouter);
// 共享账本成员管理端点（与原版 /api/v1/ledgers/{ext}/members 对齐）
app.route('/api/v1', workspaceLedgerRouter);
app.route('/api/v1/write', writeRouter);
app.route('/api/v1/write', batchWriteRouter);
app.route('/api/v1/write', transactionMoveRouter);
// 周期规则 REST（#148）：上游挂在 api_prefix 根下（/api/v1/ledgers/{id}/recurring-rules），
// 不在 /write 下 —— App 端/前端都按此路径请求
app.route('/api/v1', recurringRouter);
app.route('/api/v1/devices', devicesRouter);
app.route('/api/v1/notifications', notificationsRouter);
app.route('/api/v1/profile', profileRouter);
app.route('/api/v1/profile/pats', patsRouter);
app.route('/api/v1/attachments', attachmentsRouter);
app.route('/api/v1/import', importRouter);
app.route('/api/v1/ai', aiRouter);
app.route('/api/v1/backup', backupRouter);
app.route('/api/v1/admin/backup', adminBackupRouter);
// 上游的历史命名：/admin/backups/upload-db、/admin/backups/upload-snapshot（复数）
app.route('/api/v1/admin', adminBackupsRouter);
app.route('/api/v1/admin', adminRouter);
app.route('/api/v1/sys-config', sysConfigRouter);
app.route('/api/v1/profile/mcp-calls', mcpCallsRouter);
// MCP Streamable HTTP：上游是挂在这两个精确路径上的 ASGI 端点（任意方法放行，
// 不支持的方法由 MCP 传输层回 405 + Allow）。/api/v1/mcp/ 下的其他路径上游不存在。
app.all('/api/v1/mcp', mcpTransportHandler as never);
app.all('/api/v1/mcp/', mcpTransportHandler as never);
// FastAPI 自带文档端点（/openapi.json、/docs、/redoc、/docs/oauth2-redirect）
app.route('/', docsRouter);

app.onError((err, c) => {
  // Hono zod-validator 对空 JSON body 抛 HTTPException(400, Malformed JSON)；
  // FastAPI 语义是 422 missing body（非空畸形 JSON 已在上方中间件拦成 json_invalid）。
  if (err instanceof HTTPException && err.status === 400) {
    const msg = typeof err.message === 'string' ? err.message : '';
    if (msg.includes('Malformed JSON')) {
      return validationError(c, [{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }]);
    }
  }
  // 其余异常 = 上游未捕获异常（ServerErrorMiddleware 最外层 500：无观测/CORS 头）
  try { c.set('unhandledError', true); } catch { /* ignore */ }
  try {
    serverLogger.error('app', `[ERROR] ${c.req.method} ${c.req.path} → ${err.message}\n${err.stack ?? ''}`);
  } catch { console.error('[ERROR]', err.message); }
  const requestId = getRequestId(c);
  // 对齐原版 _unhandled_exception_handler：message "Internal server error"
  return c.json(httpErrorPayload(500, 'Internal server error', requestId), 500);
});

// 未匹配路由的 404（对齐原版生产形态：SPA catch-all 对 api/、ws 等前缀抛
// HTTPException(404, "Not found")，由 _http_exception_handler 包装成统一 envelope。
// 原版未部署静态目录时是 FastAPI 默认 {"detail": "Not Found"}；Workers 部署恒带
// 静态资源，取生产形态。非 API 路径由 spaMiddleware 回落 index.html，到不了这里）
app.notFound((c) => httpError(c, 404, 'Not found'));

// 根路径（对齐上游 serve_root：直接返回 index.html）。
// 架构例外：Workers 没有 ensure_admin 启动引导，首次部署未完成向导时输出 setup 页面。
const SETUP_PAGE_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>BeeCount - 初始化</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:-apple-system,system-ui,sans-serif;max-width:420px;margin:60px auto;padding:0 20px}h1{font-size:22px;margin-bottom:4px}p{color:#666;margin-bottom:28px;font-size:14px}label{display:block;margin-bottom:4px;font-weight:600;font-size:13px;color:#374151}input,select{width:100%;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;margin-bottom:16px;font-size:15px;box-sizing:border-box;outline:none}input:focus,select:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.15)}button{background:#2563eb;color:#fff;border:none;padding:11px;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;width:100%}button:hover{background:#1d4ed8}.error{color:#dc2626;font-size:13px;margin-top:10px;text-align:center}.success{color:#16a34a;font-size:13px;margin-top:10px;text-align:center}</style></head><body><h1>初始化系统</h1><p>创建管理员账户，开始使用 BeeCount</p><form id="f"><label>管理员邮箱</label><input type="email" id="e" placeholder="admin@example.com" required><label>密码</label><input type="password" id="p" minlength="8" placeholder="至少 8 位" required><label>时区</label><select id="t"><option value="-720">-12:00</option><option value="-660">-11:00</option><option value="-600">-10:00</option><option value="-540">-09:00</option><option value="-480" selected>UTC+8 北京时间</option><option value="-420">+07:00</option><option value="-360">+06:00</option><option value="-300">+05:00</option><option value="-240">+04:00</option><option value="-180">+03:00</option><option value="-120">+02:00</option><option value="-60">+01:00</option><option value="0">UTC</option></select><button type="submit">完成初始化</button></form><p id="m"></p><script>document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();const r=await fetch('/api/v1/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({admin_email:document.getElementById('e').value,admin_password:document.getElementById('p').value,timezone_offset:parseInt(document.getElementById('t').value),admin_mode:'manual'})});const d=await r.json();if(d.success){document.getElementById('m').className='success';document.getElementById('m').textContent='初始化成功，即将跳转...';setTimeout(()=>window.location.href='/app',1500)}else{document.getElementById('m').className='error';document.getElementById('m').textContent=d.error||'设置失败'}}</script></body></html>`;
app.get('/', (c) => serveRoot(c, () => c.html(SETUP_PAGE_HTML)));
app.use('*', spaMiddleware);

export { BeeCountDO };
export { app };

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const start = Date.now();

    // 部署可配置的 API 前缀（wrangler [vars] API_PREFIX，默认 /api/v1）：入口先把外部前缀
    // 重写回 Hono 静态注册的 canonical /api/v1。自定义前缀生效时，旧默认前缀不再暴露。
    const requestToDispatch = rewriteApiPrefixRequest(request, resolveApiPrefix(env.API_PREFIX));
    if (requestToDispatch === null) {
      return new Response(
        JSON.stringify(httpErrorPayload(404, 'Not found', request.headers.get('X-Request-ID') || 'unknown')),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // WebSocket 升级必须在 Worker 层处理（Hono 中间件会丢失 Upgrade 头）。
    // 对齐上游 websocket_endpoint：握手一律接受，token 缺失/无效/scope 不足/用户不存在
    // 时以 1008 关闭连接（不是 HTTP 4xx）。
    if (url.pathname === '/ws' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const token = url.searchParams.get('token') || '';
      try {
        // WebSocket 请求绕过 Hono 中间件，这里手动初始化 DB 和 logger
        await ensureInitialized(env.DB, env.BEECOUNT_DO);
        const { validateAccessToken } = await import('./auth');
        const result = token ? await validateAccessToken(token, env.JWT_SECRET) : null;
        let userId: string | null = null;
        if (result && 'userId' in result && result.userId) {
          const scopes = Array.isArray(result.scopes) ? result.scopes.map(String) : [];
          if (scopes.includes('app_write') || scopes.includes('web_write')) userId = result.userId;
        }
        let exists = false;
        if (userId) {
          exists = Boolean(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first<{ id: string }>());
        }
        if (!userId || !exists) {
          const pair = new WebSocketPair();
          const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
          server.accept();
          server.close(1008);
          return new Response(null, { status: 101, webSocket: client });
        }
        const doId = env.BEECOUNT_DO.idFromName(`ws-${userId}`);
        const doStub = env.BEECOUNT_DO.get(doId);
        serverLogger.info('src.routers.ws', `WS ${url.pathname} → upgrade 200`);
        return doStub.fetch(request);
      } catch (error) {
        serverLogger.error('src.routers.ws', `WS ${url.pathname} → upgrade failed ${(error as Error).message}`);
        try {
          const pair = new WebSocketPair();
          const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
          server.accept();
          server.close(1008);
          return new Response(null, { status: 101, webSocket: client });
        } catch {
          return new Response(null, { status: 101 });
        }
      }
    }

    // 兜底日志：记录所有经过 Hono 的 HTTP 请求（中间件也可能记录，但这里确保不遗漏）
    const response = await app.fetch(requestToDispatch, env, ctx);
    const elapsed = Date.now() - start;
    ctx.waitUntil((async () => {
      try {
        await serverLogger.info('beecount.access', `${request.method} ${url.pathname} → ${response.status} ${elapsed}ms`);
      } catch { /* 日志失败不阻塞 */ }
    })());
    return response;
  },
  
  async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    console.log('[CRON] Scheduled event triggered:', new Date().toISOString());

    const db = env.DB;

    // MCP 自调用默认实现（进程内 app.fetch，无需域名配置）
    installDefaultSelfCall(env);

    // MCP 周期规则调度（对齐上游 main.py 的 asyncio tick；MCP_RECURRING_ENABLED=false 跳过）
    if ((env.MCP_RECURRING_ENABLED ?? 'true') !== 'false') {
      try {
        const { executeDueRules } = await import('./mcp/rule-tools');
        const results = await executeDueRules({ db, userId: '', jwtSecret: env.JWT_SECRET || '', baseUrl: 'https://internal', scopes: ['mcp:write'] }, { limit: 20 });
        if (results.length > 0) console.log('[CRON] MCP recurring rules ran:', results.length);
      } catch (error) {
        console.error('[CRON] MCP recurring rules error:', error);
      }
    }

    // #150 延迟附件 GC（对齐上游 _start_pending_attachment_gc：每 5 分钟批量过期处理）
    try {
      const { expirePendingAttachmentGc } = await import('./services/attachment-gc');
      const processed = await expirePendingAttachmentGc(db, { R2: env.R2 });
      if (processed > 0) console.log('[CRON] Pending attachment GC processed:', processed);
    } catch (error) {
      console.error('[CRON] Pending attachment GC error:', error);
    }

    // #150 ws_relay 帧剪枝（对齐上游 RETENTION 5min + MAX_FRAMES 8192 backlog 上限）
    try {
      await db.prepare('DELETE FROM ws_relay_frames WHERE created_at < ?')
        .bind(new Date(Date.now() - 5 * 60 * 1000).toISOString())
        .run();
      await db.prepare('DELETE FROM ws_relay_frames WHERE id <= (SELECT MAX(id) FROM ws_relay_frames) - 8192')
        .run();
    } catch {
      // 表不存在（未迁移旧库）静默跳过
    }

    try {
      await ensureInitialized(db, env.BEECOUNT_DO);
      const schedulesResult = await db
        .prepare('SELECT * FROM backup_schedules WHERE enabled = 1')
        .all();
      
      const schedules = schedulesResult.results || [];
      console.log(`[CRON] Found ${schedules.length} enabled backup schedules`);
      
      for (const schedule of schedules) {
        try {
          await processBackupSchedule(db, schedule, env.BEECOUNT_DO, env.R2, {
            CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
            BEECOUNT_DO: env.BEECOUNT_DO,
            BACKUP_WORKFLOW: env.BACKUP_WORKFLOW,
          });
        } catch (scheduleError) {
          console.error(`[CRON] Error processing schedule ${schedule.id}:`, scheduleError);
        }
      }
      
      console.log('[CRON] Scheduled event completed');
    } catch (error) {
      console.error('[CRON] Error in scheduled event:', error);
    }

    // RAG 文档索引周期刷新（对齐原版启动后台循环；R2 记录上次刷新时间做节流）
    try {
      if (env.RAG_INDEX_SOURCE_URL) {
        const { getRagService } = await import('./services/rag-refresh');
        const intervalSec = Number(env.RAG_INDEX_REFRESH_INTERVAL_SECONDS) || 21600;
        const markerKey = 'beecount/rag-index/last-refresh-ts';
        let lastTs = 0;
        if (env.R2) {
          const marker = await env.R2.get(markerKey);
          if (marker) lastTs = Number(await marker.text()) || 0;
        }
        if (Date.now() - lastTs >= intervalSec * 1000) {
          const service = getRagService(env);
          await service.init();
          await service.refresh();
          if (env.R2) await env.R2.put(markerKey, String(Date.now()));
          console.log('[CRON] RAG index refresh done');
        }
      }
    } catch (error) {
      console.error('[CRON] RAG refresh error:', error);
    }
  }
};

export { BackupWorkflow } from './workflows/backup';
