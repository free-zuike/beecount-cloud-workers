/**
 * PAT 路由模块 - 实现 Personal Access Token 管理接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /profile/pats 端点：
 * - GET    /profile/pats          - 列出当前用户的 PAT
 * - POST   /profile/pats           - 创建新 PAT
 * - DELETE /profile/pats/:id     - 撤销 PAT
 *
 * 功能说明：
 * - PAT 用于外部 LLM 客户端（Claude Desktop / Cursor / Cline）通过 MCP 协议访问账本
 * - Token 格式：bcmcp_<32 字节 base64url>
 * - 只有创建时返回明文 token，之后只存储 sha256 哈希
 * - 支持自定义过期时间和权限范围
 *
 * @module routes/pats
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { httpError, validationError } from '../lib/http-error';
import { coercePydanticInt, zodIssuesToPydantic } from '../lib/api-validator';
import { requireAnyScopes } from '../middleware/scope';
import { toPythonUtcIso } from '../lib/datetime';

// ===========================
// 辅助函数
// ===========================

/** 获取当前 UTC 时间 */
function nowUtc(): string {
  return new Date().toISOString();
}

/** 生成 PAT token */
function generatePatToken(): { prefix: string; token: string } {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const base64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  const token = 'bcmcp_' + base64;
  // 上游 PAT_DISPLAY_PREFIX_LEN = 14（含 bcmcp_ 前缀）
  const prefix = token.slice(0, 14);
  return { prefix, token };
}

/** 计算 SHA256 哈希 */
async function hashToken(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = new Uint8Array(hashBuffer);
  return Array.from(hashArray)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ===========================
// Schema 定义
// ===========================

/** 创建 PAT 请求 */
const PatCreateSchema = z.object({
  name: z.string().min(1).max(128),
  scopes: z.array(z.enum(['mcp:read', 'mcp:write'])).default(['mcp:read']),
  expires_in_days: z.preprocess(
    (value) => coercePydanticInt(value),
    z.number().int().min(1).max(3650).nullable(),
  ).optional().default(90),
});

/** 更新 PAT 请求 */
const PatUpdateSchema = z.object({
  name: z.string().min(1).max(128).nullable().optional(),
  scopes: z.array(z.enum(['mcp:read', 'mcp:write'])).nullable().optional(),
});

function patJsonValidator<T extends z.ZodTypeAny>(schema: T) {
  return zValidator('json', schema, (result, c) => {
    if (result.success) return;
    return validationError(c, zodIssuesToPydantic(result.error.issues, 'body') as any);
  });
}

/** 对齐 Python json.dumps(list[str]) 的 scopes_json 存储格式。 */
function dumpScopesJson(scopes: string[]): string {
  return `[${scopes.map(s => JSON.stringify(s)).join(', ')}]`;
}


function patTs(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : (toPythonUtcIso(value) as string);
}

function parseScopesJson(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// ===========================
// 类型定义
// ===========================

/** PAT 输出 */
interface PatOut {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

// ===========================
// 路由定义
// ===========================

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
};

type Variables = {
  userId: string;
};

const patsRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ---------------------------------------------------------------------------
// GET /profile/pats - 列出当前用户的 PAT
// ---------------------------------------------------------------------------

/**
 * 获取当前用户的所有 PAT 列表
 *
 * 功能说明：
 * - 返回所有未撤销的 PAT
 * - 不返回完整 token（只返回 prefix 用于识别）
 * - 按创建时间倒序
 */
patsRouter.get('/', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;

  const rows = await db
    .prepare(
      `SELECT id, name, prefix, scopes_json, expires_at, last_used_at, last_used_ip, revoked_at, created_at
       FROM personal_access_tokens
       WHERE user_id = ?
       ORDER BY created_at DESC`
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      prefix: string;
      scopes_json: string;
      expires_at: string | null;
      last_used_at: string | null;
      last_used_ip: string | null;
      revoked_at: string | null;
      created_at: string;
    }>();

  const result: PatOut[] = rows.results.map((row) => ({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseScopesJson(row.scopes_json),
    expires_at: patTs(row.expires_at),
    last_used_at: patTs(row.last_used_at),
    last_used_ip: row.last_used_ip,
    revoked_at: patTs(row.revoked_at),
    created_at: patTs(row.created_at) as string,
  }));

  return c.json(result);
});

// ---------------------------------------------------------------------------
// POST /profile/pats - 创建新 PAT
// ---------------------------------------------------------------------------

/**
 * 创建新的 Personal Access Token
 *
 * 功能说明：
 * - 生成随机 token
 * - 计算 SHA256 哈希存储
 * - 返回明文 token（只有这一次机会，需要用户保存）
 *
 * 请求字段：
 * - name: Token 名称（如 "Claude Desktop"）
 * - scopes: 权限范围数组（['mcp:read'] 或 ['mcp:read', 'mcp:write']）
 * - expires_in_days: 过期天数（可选，null 表示永不过期）
 *
 * 响应：
 * - 成功时返回 token（明文）和元数据
 */
patsRouter.post('/', patJsonValidator(PatCreateSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const serverNow = nowUtc();

  if (req.scopes.length === 0) {
    return httpError(c, 422, 'At least one scope required');
  }
  const { prefix, token } = generatePatToken();
  const tokenHash = await hashToken(token);
  const name = req.name.trim();

  let expiresAt: string | null = null;
  if (req.expires_in_days) {
    const expiresDate = new Date(Date.now() + req.expires_in_days * 24 * 60 * 60 * 1000);
    expiresAt = expiresDate.toISOString();
  }

  const patId = randomUUID();

  await db
    .prepare(
      `INSERT INTO personal_access_tokens
       (id, user_id, name, token_hash, prefix, scopes_json, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      patId,
      userId,
      name,
      tokenHash,
      prefix,
      dumpScopesJson(req.scopes),
      expiresAt,
      serverNow,
    )
    .run();

  return c.json({
    id: patId,
    name,
    // ⚠️ 注意：明文 token 只有这一次返回机会
    token,
    prefix,
    scopes: req.scopes,
    expires_at: patTs(expiresAt),
    created_at: patTs(serverNow) as string,
  }, 201);
});

// ---------------------------------------------------------------------------
// PATCH /profile/pats/:id - 更新 PAT
// ---------------------------------------------------------------------------

/**
 * 更新指定的 PAT
 *
 * 功能说明：
 * - 支持更新名称、过期时间和授权范围
 * - 只有未撤销的 PAT 才能更新
 */
patsRouter.patch('/:id', patJsonValidator(PatUpdateSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const patId = c.req.param('id');
  const req = c.req.valid('json');
  const serverNow = nowUtc();

  // 验证归属 + 存在性（已撤销的也算找到，后续单独判断 409）
  const pat = await db
    .prepare(
      'SELECT id, revoked_at FROM personal_access_tokens WHERE id = ? AND user_id = ?'
    )
    .bind(patId, userId)
    .first<{ id: string; revoked_at: string | null }>();

  if (!pat) {
    return httpError(c, 404, 'PAT not found');
  }

  // 已撤销的 PAT 不能编辑（对齐上游：返回 409）
  if (pat.revoked_at) {
    return httpError(c, 409, 'Cannot edit a revoked token');
  }

  // 构建更新语句（对齐上游：trim 后为空或不变化则跳过）
  const current = await db
    .prepare('SELECT name, scopes_json FROM personal_access_tokens WHERE id = ? AND user_id = ?')
    .bind(patId, userId)
    .first<{ name: string; scopes_json: string }>();
  const updates: string[] = [];
  const bindings: (string | number | null)[] = [];

  if (req.name != null) {
    const newName = req.name.trim();
    if (newName && newName !== current?.name) {
      updates.push('name = ?');
      bindings.push(newName);
    }
  }

  if (req.scopes != null) {
    if (req.scopes.length === 0) {
      return httpError(c, 422, 'At least one scope required');
    }
    const scopesJson = dumpScopesJson(req.scopes);
    if (scopesJson !== current?.scopes_json) {
      updates.push('scopes_json = ?');
      bindings.push(scopesJson);
    }
  }

  if (updates.length > 0) {
    bindings.push(patId);
    await db
      .prepare(`UPDATE personal_access_tokens SET ${updates.join(', ')} WHERE id = ?`)
      .bind(...bindings)
      .run();
  }

  // 返回更新后的 PAT
  const updatedPat = await db
    .prepare(
      `SELECT id, name, prefix, scopes_json, expires_at, last_used_at, last_used_ip,
              revoked_at, created_at
       FROM personal_access_tokens WHERE id = ?`
    )
    .bind(patId)
    .first<{
      id: string;
      name: string;
      prefix: string;
      scopes_json: string;
      expires_at: string | null;
      last_used_at: string | null;
      last_used_ip: string | null;
      revoked_at: string | null;
      created_at: string;
    }>();

  if (!updatedPat) {
    return httpError(c, 500, 'PAT not found after update');
  }

  return c.json({
    id: updatedPat.id,
    name: updatedPat.name,
    prefix: updatedPat.prefix,
    scopes: parseScopesJson(updatedPat.scopes_json),
    expires_at: patTs(updatedPat.expires_at),
    last_used_at: patTs(updatedPat.last_used_at),
    last_used_ip: updatedPat.last_used_ip,
    created_at: patTs(updatedPat.created_at) as string,
    revoked_at: patTs(updatedPat.revoked_at),
  });
});

// ---------------------------------------------------------------------------
// DELETE /profile/pats/:id - 撤销 PAT
// ---------------------------------------------------------------------------

/**
 * 删除 PAT（物理删除，与原版 Python 一致）
 */
patsRouter.delete('/:id', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const patId = c.req.param('id');

  // 验证归属
  const pat = await db
    .prepare(
      'SELECT id FROM personal_access_tokens WHERE id = ? AND user_id = ?'
    )
    .bind(patId, userId)
    .first<{ id: string }>();

  if (!pat) {
    return httpError(c, 404, 'PAT not found');
  }

  await db
    .prepare('DELETE FROM personal_access_tokens WHERE id = ? AND user_id = ?')
    .bind(patId, userId)
    .run();

  return c.body(null, 204);
});

export default patsRouter;
