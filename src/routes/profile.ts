/**
 * 个人资料路由模块
 */
import { Hono } from 'hono';
import { serverLogger } from '../lib/logger';
import { z } from 'zod';
import { DEFAULT_AI_CONFIG } from '../lib/defaults';
import { uploadToStorage, downloadFromStorage, deleteFromStorage } from '../lib/storage-adapter';
import { resolveApiPrefix } from '../lib/api-prefix';
import { httpError, validationError } from '../lib/http-error';
import { coercePydanticInt, pydanticJsonValidator } from '../lib/api-validator';
import { formFileValue, readFormDataSafe } from '../lib/pydantic-form';
import { requireAnyScopes } from '../middleware/scope';

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  R2?: R2Bucket;
  BEECOUNT_DO: DurableObjectNamespace;
  API_PREFIX?: string;
};

type Variables = {
  userId: string;
  deviceId: string | null;
};

const profileRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

function nowUtc(): string {
  return new Date().toISOString();
}

// appearance 做纯 JSON 透传，与原版 Python _dump_appearance_json / _parse_appearance_json 对齐
const APPEARANCE_KEYS = ['theme_primary_color', 'income_is_red', 'sidebar_collapsed', 'compact_mode'] as const;

// #158：记账分类排序偏好独立同步（存放在 appearance.recording_category_sort）
const RECORDING_CATEGORY_SORT_KEY = 'recording_category_sort';

function parseJsonObjectOrNull(
  savedJson: string | null | undefined,
  fieldName = 'appearance_json',
  redactOnError = false,
): Record<string, unknown> | null {
  if (!savedJson) return null;
  try {
    const parsed = JSON.parse(savedJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    if (redactOnError) {
      serverLogger.warn('src.routers.profile', `profile ${fieldName} parse failed: len=${savedJson.trim().length}`);
    } else {
      serverLogger.warn('src.routers.profile', `profile ${fieldName} parse failed: ${savedJson.trim().slice(0, 80)}`);
    }
    return null;
  }
}

function parseAppearance(savedJson: string | null | undefined): Record<string, unknown> {
  return parseJsonObjectOrNull(savedJson) ?? {};
}

// Python json.dumps(value, ensure_ascii=False, sort_keys=True) 的等价序列化
// （默认分隔符带空格、递归排序对象 key）
function pythonJsonDumps(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonJsonDumps).join(', ')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}: ${pythonJsonDumps(obj[k])}`).join(', ')}}`;
  }
  return 'null';
}

// 对齐上游 _dump_appearance_json：None / 空 dict 存 NULL；否则按 key 排序序列化
// （与 Python json.dumps(sort_keys=True) 的落库字符串一致）
function dumpAppearanceJson(value: Record<string, unknown> | null | undefined): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) return null;
  return pythonJsonDumps(value);
}

/**
 * 对齐上游 _patched_appearance：
 * - 老设备上报不完整的 appearance 快照时，服务端已有的新排序偏好不被覆盖；
 * - appearance 显式 {} 视为清空整个 appearance（返回 null），null/缺省视为不改；
 * - recording_category_sort 独立字段优先于 appearance 内的同名字段。
 */
function patchedAppearance(
  savedJson: string | null | undefined,
  body: {
    appearance?: Record<string, unknown> | null;
    recording_category_sort?: 'custom' | 'count' | 'recent' | null;
  },
): string | null {
  if (body.appearance == null && body.recording_category_sort == null) return savedJson ?? null;
  const saved = parseAppearance(savedJson);
  const incoming = body.appearance ?? null;
  const appearance: Record<string, unknown> = incoming === null ? { ...saved } : { ...incoming };
  // 上游 `if incoming and key in saved`：Python 空字典为假 —— 传 {} 必须整体清空，
  // 不能把排序键从旧值里捞回来（JS 空对象恒为真，需显式判非空）
  if (incoming && Object.keys(incoming).length > 0 && RECORDING_CATEGORY_SORT_KEY in saved) {
    appearance[RECORDING_CATEGORY_SORT_KEY] = saved[RECORDING_CATEGORY_SORT_KEY];
  }
  if (body.recording_category_sort != null) {
    appearance[RECORDING_CATEGORY_SORT_KEY] = body.recording_category_sort;
  }
  return dumpAppearanceJson(appearance);
}

const DisplayNameSchema = z.string().nullable().optional()
  .transform(v => (typeof v === 'string' ? v.trim() : v))
  .superRefine((v, ctx) => {
    if (v == null) return;
    if (!v) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Value error, Display name cannot be empty' });
    else if ([...v].length > 32) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Value error, Display name too long' });
  });

const ThemeColorSchema = z.string().nullable().optional()
  .transform(v => (typeof v === 'string' ? v.trim().toUpperCase() : v))
  .superRefine((v, ctx) => {
    if (v == null) return;
    if (!/^#[0-9A-F]{6}$/.test(v)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Value error, theme_primary_color must be #RRGGBB hex' });
    }
  });

const CoercedBoolSchema = z.preprocess((value) => {
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 0) return false;
    if (value === 1) return true;
    return value;
  }
  if (typeof value === 'string') {
    const text = value.toLowerCase();
    if (['true', '1', 'yes', 'y', 'on', 't'].includes(text)) return true;
    if (['false', '0', 'no', 'n', 'off', 'f'].includes(text)) return false;
  }
  return value;
}, z.boolean()).nullable().optional();

const ProfilePatchSchema = z.object({
  display_name: DisplayNameSchema,
  income_is_red: CoercedBoolSchema,
  theme_primary_color: ThemeColorSchema,
  appearance: z.record(z.unknown()).nullable().optional(),
  recording_category_sort: z.enum(['custom', 'count', 'recent']).nullable().optional(),
  ai_config: z.record(z.unknown()).nullable().optional(),
  primary_currency: z.string().regex(/^[A-Za-z]{3,8}$/).nullable().optional(),
  github_community: z.record(z.unknown()).nullable().optional(),
});

profileRouter.get('/me', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write', 'ops_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const user = await db.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>();
  const profile = await db.prepare('SELECT * FROM user_profiles WHERE user_id = ?').bind(userId).first() as any;

  return c.json({
    user_id: userId,
    email: user?.email || '',
    display_name: profile?.display_name ?? null,
    avatar_url: profile?.avatar_file_id ? `${resolveApiPrefix(c.env.API_PREFIX)}/profile/avatar/${userId}${profile.avatar_version != null ? `?v=${profile.avatar_version}` : ''}` : null,
    avatar_version: profile?.avatar_version || 0,
    income_is_red: profile?.income_is_red != null ? Boolean(profile.income_is_red) : null,
    theme_primary_color: profile?.theme_primary_color ?? null,
    appearance: parseJsonObjectOrNull(profile?.appearance_json),
    ai_config: parseJsonObjectOrNull(profile?.ai_config_json, 'ai_config_json', true),
    primary_currency: profile?.primary_currency || null,
    github_community: parseJsonObjectOrNull(profile?.github_community_json, 'github_community_json', true),
  });
});

// PATCH /me
// 校验失败返回 422 + FastAPI VALIDATION_ERROR 格式(对齐原版 Pydantic 422)
profileRouter.patch('/me', pydanticJsonValidator(ProfilePatchSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write', 'ops_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const body = c.req.valid('json');
  const serverNow = nowUtc();

  let profile = await db.prepare('SELECT * FROM user_profiles WHERE user_id = ?').bind(userId).first() as any;
  if (!profile) {
    await db.prepare('INSERT INTO user_profiles (user_id) VALUES (?)').bind(userId).run();
    profile = await db.prepare('SELECT * FROM user_profiles WHERE user_id = ?').bind(userId).first() as any;
  }

  const updates: string[] = [];
  const values: unknown[] = [];

  // 对齐上游 PATCH：仅非 None 字段更新（显式 null 视为未提供，不清空旧值）
  if (body.display_name != null) { updates.push('display_name = ?'); values.push(body.display_name); }
  if (body.income_is_red != null) { updates.push('income_is_red = ?'); values.push(body.income_is_red ? 1 : 0); }
  if (body.theme_primary_color != null) { updates.push('theme_primary_color = ?'); values.push(body.theme_primary_color); }
  if (body.appearance != null || body.recording_category_sort != null) {
    updates.push('appearance_json = ?');
    values.push(patchedAppearance(profile?.appearance_json ?? null, body));
  }
  if (body.ai_config != null) {
    updates.push('ai_config_json = ?');
    values.push(dumpAppearanceJson(body.ai_config as Record<string, unknown>));
  }
  if (body.primary_currency != null) { updates.push('primary_currency = ?'); values.push(body.primary_currency.toUpperCase()); }
  if (body.github_community != null) {
    updates.push('github_community_json = ?');
    values.push(dumpAppearanceJson(body.github_community as Record<string, unknown>));
  }

  // 上游每次 PATCH 都刷新 updated_at（即使只传 {}），并广播 profile_change
  updates.push('updated_at = ?');
  values.push(serverNow);
  values.push(userId);
  await db.prepare(`UPDATE user_profiles SET ${updates.join(', ')} WHERE user_id = ?`).bind(...values).run();

  const updated = await db.prepare('SELECT * FROM user_profiles WHERE user_id = ?').bind(userId).first() as any;
  const user = await db.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>();

  // 广播 profile_change 给其他端实时同步（与原版对齐：发送完整 payload）
  const profilePayload: Record<string, unknown> = {
    avatar_version: updated?.avatar_version ?? 0,
    display_name: updated?.display_name ?? null,
    income_is_red: updated?.income_is_red != null ? Boolean(updated.income_is_red) : null,
    theme_primary_color: updated?.theme_primary_color ?? null,
    appearance: parseJsonObjectOrNull(updated?.appearance_json),
    primary_currency: updated?.primary_currency ?? null,
  };
  if (body.github_community != null) {
    profilePayload.github_community_updated = true;
  }
  try {
    const { getWsManager } = await import('../lib/ws-manager');
    await getWsManager().broadcastToUser(userId, { type: 'profile_change', ...profilePayload });
  } catch {}
  try {
    const doId = c.env.BEECOUNT_DO.idFromName(`ws-${userId}`);
    const doStub = c.env.BEECOUNT_DO.get(doId);
    await doStub.fetch(new Request('https://dummy/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: JSON.stringify({ type: 'profile_change', ...profilePayload }) }),
    }));
  } catch {}

  return c.json({
    user_id: userId,
    email: user?.email || '',
    display_name: updated?.display_name ?? null,
    avatar_url: updated?.avatar_file_id ? `${resolveApiPrefix(c.env.API_PREFIX)}/profile/avatar/${userId}${updated.avatar_version != null ? `?v=${updated.avatar_version}` : ''}` : null,
    avatar_version: updated?.avatar_version || 0,
    income_is_red: updated?.income_is_red != null ? Boolean(updated.income_is_red) : null,
    theme_primary_color: updated?.theme_primary_color,
    appearance: parseJsonObjectOrNull(updated?.appearance_json),
    ai_config: parseJsonObjectOrNull(updated?.ai_config_json, 'ai_config_json', true),
    primary_currency: updated?.primary_currency || null,
    github_community: parseJsonObjectOrNull(updated?.github_community_json, 'github_community_json', true),
  });
});

// POST /me/change-password

const ALLOWED_MIME: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const FILE_EXT_MIME: Record<string, string> = { 'jpg': 'jpg', 'jpeg': 'jpg', 'png': 'png', 'webp': 'webp' };
const MAX_AVATAR_BYTES = 1 * 1024 * 1024;

// POST /avatar - 上传头像（支持 R2 + 所有备份远端）
profileRouter.post('/avatar', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write', 'ops_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  if (!userId) return httpError(c, 401, 'Not authenticated', { 'WWW-Authenticate': 'Bearer' });

  try {
    const { formData, error: formError } = await readFormDataSafe(c);
    if (formError) return c.json({ detail: formError }, 400);
    const fileResult = formFileValue(formData.get('file'), 'file');
    if (fileResult.issues.length) return validationError(c, fileResult.issues);
    const file = fileResult.value!;

    const mimeLower = (file.type || '').trim().toLowerCase();
    const fileName = (file.name || '').toLowerCase();
    const fileExt = fileName.includes('.') ? fileName.split('.').pop() || '' : '';
    const ext = ALLOWED_MIME[mimeLower] || FILE_EXT_MIME[fileExt];
    if (!ext) return httpError(c, 400, 'Profile avatar format invalid');

    const fileBuffer = await file.arrayBuffer();
    if (fileBuffer.byteLength === 0) return httpError(c, 400, 'Profile avatar file is empty');
    if (fileBuffer.byteLength > MAX_AVATAR_BYTES) {
      return httpError(c, 413, 'Profile avatar upload too large');
    }

    const fileId = crypto.randomUUID();
    const storagePath = `avatars/${userId}/${fileId}`;

    // 上游在上传头像时会懒创建 profile 行；失败时不留下半成品/不删旧头像
    const oldProfile = await db.prepare('SELECT avatar_file_id FROM user_profiles WHERE user_id = ?').bind(userId).first<{ avatar_file_id: string }>();

    // 上传到新位置
    const uploadResult = await uploadToStorage(db, c.env, storagePath, new Uint8Array(fileBuffer), mimeLower);
    if (!uploadResult.ok) return httpError(c, 503, 'Avatar upload failed (no available storage)');

    // 上传成功后再清理旧头像
    if (oldProfile?.avatar_file_id) {
      const oldKey = oldProfile.avatar_file_id.startsWith('avatars/') ? oldProfile.avatar_file_id : `avatars/${userId}/${oldProfile.avatar_file_id}`;
      await deleteFromStorage(db, c.env, oldKey);
    }
    if (!oldProfile) {
      await db.prepare('INSERT INTO user_profiles (user_id, avatar_version) VALUES (?, 0)').bind(userId).run();
    }

    const serverNow = nowUtc();
    await db.prepare('UPDATE user_profiles SET avatar_file_id = ?, avatar_version = avatar_version + 1, updated_at = ? WHERE user_id = ?').bind(storagePath, serverNow, userId).run();

    const profile = await db.prepare('SELECT avatar_version FROM user_profiles WHERE user_id = ?').bind(userId).first<{ avatar_version: number }>();
    const ver = profile?.avatar_version ?? 1;

    // 广播 profile_change
    const profileData = await db.prepare('SELECT display_name, income_is_red, theme_primary_color, appearance_json FROM user_profiles WHERE user_id = ?').bind(userId).first();
    const avatarPayload = {
      avatar_version: ver,
      display_name: profileData?.display_name ?? null,
      income_is_red: profileData?.income_is_red != null ? Boolean(profileData.income_is_red) : null,
      theme_primary_color: profileData?.theme_primary_color ?? null,
    };
    try {
      const { getWsManager } = await import('../lib/ws-manager');
      await getWsManager().broadcastToUser(userId, { type: 'profile_change', ...avatarPayload });
    } catch {}
    try {
      const doId = c.env.BEECOUNT_DO.idFromName(`ws-${userId}`);
      const doStub = c.env.BEECOUNT_DO.get(doId);
      await doStub.fetch(new Request('https://dummy/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: JSON.stringify({ type: 'profile_change', ...avatarPayload }) }),
      }));
    } catch {}

    return c.json({ avatar_url: `${resolveApiPrefix(c.env.API_PREFIX)}/profile/avatar/${userId}?v=${ver}`, avatar_version: ver });
  } catch (error) {
    serverLogger.error('src.routers.profile', '[Avatar] Upload error:', error);
    return httpError(c, 500, 'Avatar upload failed');
  }
});

const AnnualReminderActionSchema = z.object({
  action: z.enum(['status', 'claim', 'hide', 'view', 'mute', 'enable', 'undo']),
  year: z.preprocess((v) => coercePydanticInt(v), z.number().int().min(1901).max(9997)),
});

// POST /annual-reminder - 原子共享年度邀请状态（对齐上游 annual_reminder.py）
profileRouter.post('/annual-reminder', pydanticJsonValidator(AnnualReminderActionSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const { action, year } = c.req.valid('json') as { action: string; year: number };
  c.header('Cache-Control', 'private, no-store');

  let granted = false;
  if (action !== 'status') {
    await db.prepare('INSERT OR IGNORE INTO annual_reminders (user_id) VALUES (?)').bind(userId).run();
    if (action === 'claim') {
      const result = await db.prepare(
        `UPDATE annual_reminders
         SET shown_year = ?, shown_at = ?
         WHERE user_id = ? AND muted = 0
           AND shown_year < ? AND hidden_year < ? AND viewed_year < ?`
      ).bind(year, Date.now(), userId, year, year, year).run();
      granted = Number((result as { meta?: { changes?: number } })?.meta?.changes ?? 0) === 1;
    } else if (action === 'hide') {
      await db.prepare(
        'UPDATE annual_reminders SET hidden_year = ? WHERE user_id = ? AND hidden_year < ?'
      ).bind(year, userId, year).run();
    } else if (action === 'view') {
      await db.prepare(
        'UPDATE annual_reminders SET viewed_year = ? WHERE user_id = ? AND viewed_year < ?'
      ).bind(year, userId, year).run();
    } else if (action === 'enable') {
      await db.prepare(
        'UPDATE annual_reminders SET hidden_year = shown_year WHERE user_id = ? AND hidden_year < shown_year'
      ).bind(userId).run();
      await db.prepare('UPDATE annual_reminders SET muted = 0 WHERE user_id = ?').bind(userId).run();
    } else {
      await db.prepare(
        'UPDATE annual_reminders SET muted = ? WHERE user_id = ?'
      ).bind(action === 'mute' ? 1 : 0, userId).run();
    }
  }

  const row = await db.prepare(
    `SELECT muted, shown_year, shown_at, viewed_year, hidden_year
     FROM annual_reminders WHERE user_id = ?`
  ).bind(userId).first<{
    muted: number | boolean; shown_year: number; shown_at: number;
    viewed_year: number; hidden_year: number;
  }>();
  return c.json({
    granted,
    muted: row ? Boolean(row.muted) : false,
    shownYear: row?.shown_year ?? 0,
    shownAt: row?.shown_at ?? 0,
    viewedYear: row?.viewed_year ?? 0,
    hiddenYear: row?.hidden_year ?? 0,
  });
});

export default profileRouter;
