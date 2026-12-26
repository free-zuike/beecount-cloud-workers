/**
 * Workspace 路由模块 - 实现跨账本聚合查询接口 + 共享账本管理
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /read/workspace 端点：
 * - GET /read/workspace/transactions       - 跨账本交易列表（支持复杂过滤）
 * - GET /read/workspace/accounts          - 跨账本账户聚合
 * - GET /read/workspace/categories         - 跨账本分类聚合
 * - GET /read/workspace/tags             - 跨账本标签聚合
 * - GET /read/workspace/budgets          - 跨账本预算聚合
 * - GET /read/workspace/ledger-counts    - 账本总览统计
 * - GET /read/workspace/analytics         - 收支分析（series + category ranks）
 *
 * 共享账本端点：
 * - POST   /workspace/ledgers/:id/invite           - 生成邀请码
 * - GET    /workspace/ledgers/:id/invites          - 列出活跃邀请
 * - DELETE /workspace/ledgers/:id/invites/:code     - 撤销邀请
 * - POST   /workspace/ledgers/join                 - 通过邀请码加入账本
 * - POST   /workspace/invites/:code/preview         - 预览邀请详情
 * - GET    /workspace/ledgers/:id/members           - 列出成员
 * - DELETE /workspace/ledgers/:id/members/:userId   - 移除成员
 * - PATCH  /workspace/ledgers/:id                   - 修改账本元数据
 * - GET    /workspace/ledgers/:id/member-stats      - 成员统计
 * - GET    /workspace/ledgers/:id/shared-resources   - 共享资源
 * - POST   /workspace/ledgers/:id/transfer          - 转让 Owner
 *
 * @module routes/workspace
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { CSV_HEADERS, TX_TYPE_LABELS, normalizeLang, tagsList, attachmentNames, csvField, sanitizeFilename } from '../lib/csv-export';
import { resolveApiPrefix } from '../lib/api-prefix';
import {
  loadOwnerHierarchies,
  resolveTxCategory,
  workspaceCategoryFilterSql,
} from '../lib/category-hierarchy';
import { httpError, validationError } from '../lib/http-error';
import { apiValidator, coercePydanticInt } from '../lib/api-validator';
import { requireAnyScopes } from '../middleware/scope';
import { roundCurrencyAmount } from '../lib/money';
import { isValidPydanticDatetimeString, toPydanticUtcIso, toPythonUtcIso } from '../lib/datetime';
import { serverLogger } from '../lib/logger';
import { incLabeledMetric, incMetric } from '../lib/metrics';
import {
  inviteRateLimiter,
  type InviteRateLimitDecision,
} from '../services/invite-rate-limit';

// ===========================
// 辅助函数
// ===========================

/** 严格解析 query integer（对齐 FastAPI/Pydantic int query 422）。 */
function parseQueryInt(
  c: any, name: string, def: number, min?: number, max?: number,
): number | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return def;
  const trimmed = String(raw).trim();
  const intMatch = /^[+-]?\d+$/.test(trimmed) ? trimmed : (() => {
    const m = /^([+-]?\d+)\.0+$/.exec(trimmed);
    return m ? m[1] : null;
  })();
  if (intMatch === null) {
    return validationError(c, [{
      type: 'int_parsing', loc: ['query', name],
      msg: 'Input should be a valid integer, unable to parse string as an integer',
      input: raw,
    }]);
  }
  const parsed = Number(intMatch);
  if (!Number.isFinite(parsed)) {
    return validationError(c, [{
      type: 'int_parsing', loc: ['query', name],
      msg: 'Input should be a valid integer, unable to parse string as an integer',
      input: raw,
    }]);
  }
  if (min !== undefined && parsed < min) {
    return validationError(c, [{
      type: 'greater_than_equal', loc: ['query', name],
      msg: `Input should be greater than or equal to ${min}`, input: String(parsed),
    }]);
  }
  if (max !== undefined && parsed > max) {
    return validationError(c, [{
      type: 'less_than_equal', loc: ['query', name],
      msg: `Input should be less than or equal to ${max}`, input: String(parsed),
    }]);
  }
  return parsed;
}

/** 严格解析 Pydantic bool query；非法返回 null。 */
function parseBoolQuery(raw: string | undefined, def: boolean): boolean | null {
  if (raw === undefined) return def;
  const value = String(raw).toLowerCase();
  if (['true', '1', 'yes', 'on', 'y', 't'].includes(value)) return true;
  if (['false', '0', 'no', 'off', 'n', 'f'].includes(value)) return false;
  return null;
}

function nowUtc(): string {
  return new Date().toISOString();
}

function safeJsonParse<T = Record<string, unknown>>(jsonStr: string | null): T | null {
  if (!jsonStr) return null;
  try {
    return JSON.parse(jsonStr) as T;
  } catch {
    return null;
  }
}

function parseTagsList(csv: string | null): string[] {
  if (!csv) return [];
  return csv.split(',').filter((t) => t.trim().length > 0);
}

function parseQueryFloat(c: any, name: string, min?: number, max?: number): number | null | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  const parsed = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)
    ? Number(trimmed) : Number.NaN;
  if (!trimmed || !Number.isFinite(parsed)) {
    return validationError(c, [{
      type: 'float_parsing', loc: ['query', name],
      msg: 'Input should be a valid number, unable to parse string as a number',
      input: raw,
    }]);
  }
  if (min !== undefined && parsed < min) {
    return validationError(c, [{
      type: 'greater_than_equal', loc: ['query', name],
      msg: `Input should be greater than or equal to ${min}`, input: String(parsed),
    }]);
  }
  if (max !== undefined && parsed > max) {
    return validationError(c, [{
      type: 'less_than_equal', loc: ['query', name],
      msg: `Input should be less than or equal to ${max}`, input: String(parsed),
    }]);
  }
  return parsed;
}

function parseQueryDateTimeRaw(c: any, name: string): string | null | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return null;
  const trimmed = String(raw);
  if (!isValidPydanticDatetimeString(trimmed)) {
    return validationError(c, [{
      type: 'datetime_parsing', loc: ['query', name],
      msg: 'Input should be a valid datetime, invalid date or time', input: raw,
    }]);
  }
  return trimmed;
}

/** Python datetime.isoformat() 风格 UTC（+00:00，毫秒非 0 补 6 位） */
function toUtcIsoWorkspace(value: string | number | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const iso = d.toISOString();
  return iso.replace(/\.(\d{3})Z$/, (_m, ms: string) =>
    ms === '000' ? '+00:00' : `.${ms}000+00:00`,
  );
}

/** 对齐上游 _resolve_ledger_name（workspace 读路径需要 ledger_name 兜底） */
async function resolveReadLedgerName(
  db: D1Database,
  ledger: { id: string; external_id: string; name?: string | null },
): Promise<string> {
  const current = typeof ledger.name === 'string' ? ledger.name.trim() : '';
  if (current) return current;
  try {
    const recentLedger = await db.prepare(
      `SELECT payload_json FROM sync_changes
       WHERE ledger_id = ? AND entity_type = 'ledger' AND action = 'upsert'
       ORDER BY change_id DESC LIMIT 1`
    ).bind(ledger.id).first<{ payload_json: unknown }>();
    if (recentLedger?.payload_json) {
      let payload: any = recentLedger.payload_json;
      if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
      const name = payload && typeof payload === 'object' ? String(payload.ledgerName ?? '').trim() : '';
      if (name) return name;
    }
  } catch { /* ignore */ }
  try {
    const recentSnap = await db.prepare(
      `SELECT payload_json FROM sync_changes
       WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'upsert'
       ORDER BY change_id DESC LIMIT 1`
    ).bind(ledger.id).first<{ payload_json: unknown }>();
    if (recentSnap?.payload_json) {
      let payload: any = recentSnap.payload_json;
      if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
      const content = payload && typeof payload === 'object' ? payload.content : null;
      if (typeof content === 'string' && content.trim()) {
        const snap = JSON.parse(content);
        const name = snap && typeof snap === 'object' ? String(snap.ledgerName ?? '').trim() : '';
        if (name) return name;
      }
    }
  } catch { /* ignore */ }
  return ledger.external_id;
}

/** 把各种 happened_at 字符串按 UTC 解析为毫秒（naive 值按 UTC，对齐 _to_utc） */
function parseUtcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  let text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)) text = text.replace(' ', 'T');
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) text += 'Z';
  const ms = new Date(text).getTime();
  return Number.isNaN(ms) ? null : ms;
}

const ANOMALY_MIN_MONTHS = 3;
const ANOMALY_DEVIATION_MULT = 1.2;
const ANOMALY_DEVIATION_ABS = 200;
const ANOMALY_TOP_ATTRIBUTIONS = 2;

/**
 * 分析周期范围的 month_start_day 契约(移植上游 read/_shared.py _analytics_range)。
 * 周期按起始月命名:"2026-06"(msd=10) = 本地 2026-06-10 ~ 2026-07-10。
 * 年 = [当年1月周期起点, 次年1月周期起点)。默认 month_start_day=1 行为不变。
 */
export function analyticsRange(
  scope: string,
  period: string | null,
  tzOffsetMinutes: number,
  monthStartDay: number,
  now: Date = new Date(),
): { startAt: string | null; endAt: string | null; normalizedPeriod: string | null } {
  if (scope === 'all') return { startAt: null, endAt: null, normalizedPeriod: null };

  // 对齐上游 read/_shared.py `_clamp_month_start_day`：钳到 [1, 28]，0/空 → 1
  const day = Math.max(1, Math.min(28, monthStartDay || 1));
  const rawPeriod = typeof period === 'string' ? period.trim() : '';
  const intPart = (text: string): number | null =>
    /^[+-]?\d+$/.test(text) ? Number(text) : null;
  const invalid = () => new Error('Invalid analytics period');

  let normalized: string | null = rawPeriod || null;

  if (scope === 'month') {
    if (!normalized) {
      // 默认 = 当前周期：今天还没到起始日时属上个标签月
      const localNow = new Date(now.getTime() + tzOffsetMinutes * 60000);
      let targetYear = localNow.getUTCFullYear();
      let targetMonth = localNow.getUTCMonth() + 1;
      if (localNow.getUTCDate() < day) {
        if (targetMonth === 1) { targetYear--; targetMonth = 12; }
        else targetMonth--;
      }
      normalized = `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
    }
    // 上游用 target.split("-", 1)：只切第一个 '-'，任一段不可 int() → 400
    const dash = normalized.indexOf('-');
    const year = dash < 0 ? null : intPart(normalized.slice(0, dash));
    const month = dash < 0 ? null : intPart(normalized.slice(dash + 1));
    if (year === null || month === null) throw invalid();
    if (month < 1 || month > 12) throw invalid();
    const startAt = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - tzOffsetMinutes * 60000).toISOString();
    const endAt = new Date(Date.UTC(year, month, day, 0, 0, 0) - tzOffsetMinutes * 60000).toISOString();
    // 上游归一化用 f"{year:04d}-{month:02d}"，所以 "2026-5" → "2026-05"
    return { startAt, endAt, normalizedPeriod: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}` };
  }

  // scope === 'year'
  if (!normalized) {
    const localNow = new Date(now.getTime() + tzOffsetMinutes * 60000);
    let targetYear = localNow.getUTCFullYear();
    if (localNow.getUTCMonth() === 0 && localNow.getUTCDate() < day) targetYear--;
    normalized = String(targetYear);
  }
  const year = intPart(normalized);
  if (year === null) throw invalid();
  const startAt = new Date(Date.UTC(year, 0, day, 0, 0, 0) - tzOffsetMinutes * 60000).toISOString();
  const endAt = new Date(Date.UTC(year + 1, 0, day, 0, 0, 0) - tzOffsetMinutes * 60000).toISOString();
  return { startAt, endAt, normalizedPeriod: String(year).padStart(4, '0') };
}

/**
 * 分析分桶键(移植上游 read/_shared.py _bucket_key):
 * month scope 按日分桶(YYYY-MM-DD,与起始日无关);year/all 按月分桶且按
 * month_start_day 切桶。tz_offset 先应用到本地再切。
 */
export function bucketKey(
  scope: string,
  iso: string,
  tzOffsetMinutes: number,
  monthStartDay: number,
): string {
  const baseMs = parseUtcMs(iso) ?? new Date(iso).getTime();
  const localDate = new Date(baseMs + tzOffsetMinutes * 60000);
  if (scope === 'month') {
    return `${localDate.getUTCFullYear()}-${String(localDate.getUTCMonth() + 1).padStart(2, '0')}-${String(localDate.getUTCDate()).padStart(2, '0')}`;
  }
  if (localDate.getUTCDate() < monthStartDay) {
    const prevMonth = localDate.getUTCMonth() === 0 ? 11 : localDate.getUTCMonth() - 1;
    const prevYear = localDate.getUTCMonth() === 0 ? localDate.getUTCFullYear() - 1 : localDate.getUTCFullYear();
    return `${prevYear}-${String(prevMonth + 1).padStart(2, '0')}`;
  }
  return `${localDate.getUTCFullYear()}-${String(localDate.getUTCMonth() + 1).padStart(2, '0')}`;
}

function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function computeAnomalyMonths(
  series: Array<{ bucket: string; expense: number; income: number; balance: number }>,
  categoryByBucket: Record<string, Record<string, number>>
): Array<{
  bucket: string;
  expense: number;
  baseline: number;
  deviation_pct: number;
  top_attributions: Array<{ category_name: string; amount: number; median_others: number; multiplier: number | null }>;
}> {
  const occurred = series.filter(s => s.expense > 0);
  if (occurred.length < ANOMALY_MIN_MONTHS) return [];

  const baseline = median(occurred.map(s => s.expense));
  const out: Array<any> = [];
  const otherBucketsCache: Record<string, string[]> = {};

  const othersFor = (bucket: string): string[] => {
    if (otherBucketsCache[bucket]) return otherBucketsCache[bucket];
    const result = occurred.filter(o => o.bucket !== bucket).map(o => o.bucket);
    otherBucketsCache[bucket] = result;
    return result;
  };

  for (const s of occurred) {
    if (s.expense <= baseline * ANOMALY_DEVIATION_MULT) continue;
    if (s.expense - baseline <= ANOMALY_DEVIATION_ABS) continue;

    const thisMonthCats = categoryByBucket[s.bucket] || {};
    const otherBuckets = othersFor(s.bucket);
    const attributions: Array<[number, any]> = [];

    for (const [catName, catAmount] of Object.entries(thisMonthCats)) {
      const others = otherBuckets.map(b => (categoryByBucket[b] || {})[catName] || 0);
      const medianOthers = median(others);
      const diff = catAmount - medianOthers;
      if (diff <= 0) continue;
      const multiplier = medianOthers > 0 ? catAmount / medianOthers : null;
      attributions.push([diff, { category_name: catName, amount: catAmount, median_others: medianOthers, multiplier }]);
    }

    attributions.sort(([a], [b]) => b - a);
    const topAttributions = attributions.slice(0, ANOMALY_TOP_ATTRIBUTIONS).map(([, a]) => a);

    out.push({
      bucket: s.bucket,
      expense: s.expense,
      baseline,
      deviation_pct: baseline > 0 ? (s.expense - baseline) / baseline : 0,
      top_attributions: topAttributions,
    });
  }

  out.sort((a, b) => (b.expense - b.baseline) - (a.expense - a.baseline));
  return out;
}

const INVITE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const INVITE_CHARS_SET = new Set(INVITE_CHARS);
const INVITE_CODE_LENGTH = 6;

function generateInviteCode(): string {
  const rand = crypto.getRandomValues(new Uint8Array(6));
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += INVITE_CHARS[rand[i] % INVITE_CHARS.length];
  }
  return code;
}

function formatInviteCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  return code;
}

/** 大写 + 去掉空白/横线（对齐上游 _normalize_code）；畸形/超长码在查库前按同等 404 拒绝。 */
function normalizeInviteCode(code: string): string {
  return (code || '').replace(/[\s-]+/g, '').toUpperCase();
}

function isValidInviteCodeFormat(code: string): boolean {
  return code.length === INVITE_CODE_LENGTH && [...code].every((ch) => INVITE_CHARS_SET.has(ch));
}

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  BEECOUNT_DO: DurableObjectNamespace;
  INVITE_SHARE_ORIGIN?: string;
  API_PREFIX?: string;
  INVITE_RATE_LIMIT_WINDOW_SECONDS?: string | number;
  INVITE_RATE_LIMIT_MAX_REQUESTS?: string | number;
  INVITE_IP_RATE_LIMIT_MAX_REQUESTS?: string | number;
  INVITE_LOCKOUT_WINDOW_SECONDS?: string | number;
  INVITE_LOCKOUT_MAX_FAILURES?: string | number;
  INVITE_IP_LOCKOUT_MAX_FAILURES?: string | number;
  INVITE_LOCKOUT_DURATION_SECONDS?: string | number;
};

type InviteRateLimitSettings = {
  windowSeconds: number;
  userMaxRequests: number;
  ipMaxRequests: number;
  lockoutWindowSeconds: number;
  userMaxFailures: number;
  ipMaxFailures: number;
  lockoutDurationSeconds: number;
};

function envPositiveInt(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  }
  return fallback;
}

function inviteRateLimitSettings(env: Bindings): InviteRateLimitSettings {
  return {
    windowSeconds: envPositiveInt(env.INVITE_RATE_LIMIT_WINDOW_SECONDS, 60),
    userMaxRequests: envPositiveInt(env.INVITE_RATE_LIMIT_MAX_REQUESTS, 10),
    ipMaxRequests: envPositiveInt(env.INVITE_IP_RATE_LIMIT_MAX_REQUESTS, 30),
    lockoutWindowSeconds: envPositiveInt(env.INVITE_LOCKOUT_WINDOW_SECONDS, 900),
    userMaxFailures: envPositiveInt(env.INVITE_LOCKOUT_MAX_FAILURES, 10),
    ipMaxFailures: envPositiveInt(env.INVITE_IP_LOCKOUT_MAX_FAILURES, 30),
    lockoutDurationSeconds: envPositiveInt(env.INVITE_LOCKOUT_DURATION_SECONDS, 900),
  };
}

function inviteClientIp(c: { req: { header: (name: string) => string | undefined } }): string {
  const cfIp = c.req.header('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  const forwarded = c.req.header('X-Forwarded-For')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  return 'unknown';
}

type InviteAction = 'preview' | 'accept';

async function checkInviteRequestAllowed(
  c: any,
  userId: string,
  action: InviteAction,
): Promise<{ decision: InviteRateLimitDecision; clientIp: string; settings: InviteRateLimitSettings }> {
  const env = c.env as Bindings;
  const settings = inviteRateLimitSettings(env);
  const clientIp = inviteClientIp(c);
  let decision: InviteRateLimitDecision | null = null;
  const namespace = env.BEECOUNT_DO;
  if (namespace && typeof namespace.idFromName === 'function') {
    try {
      const stub = namespace.get(namespace.idFromName('invite-rate-limit-global'));
      const resp = await stub.fetch('http://do/invite-rate-limit/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          clientIp,
          windowSeconds: settings.windowSeconds,
          userMaxRequests: settings.userMaxRequests,
          ipMaxRequests: settings.ipMaxRequests,
        }),
      });
      if (resp.ok) {
        const data = await resp.json<Record<string, unknown>>();
        if (data && typeof data.allowed === 'boolean') {
          decision = {
            allowed: data.allowed,
            reason: (data.reason as InviteRateLimitDecision['reason']) ?? null,
            scope: (data.scope as InviteRateLimitDecision['scope']) ?? null,
            retry_after_seconds: Number(data.retry_after_seconds ?? 0),
          };
        }
      }
    } catch {
      decision = null;
    }
  }
  if (!decision) {
    decision = inviteRateLimiter.checkAndRecordRequest(userId, clientIp, {
      windowSeconds: settings.windowSeconds,
      userMaxRequests: settings.userMaxRequests,
      ipMaxRequests: settings.ipMaxRequests,
    });
  }
  return { decision, clientIp, settings };
}

async function enforceInviteRateLimit(
  c: any,
  userId: string,
  action: InviteAction,
): Promise<Response | null> {
  const { decision, clientIp } = await checkInviteRequestAllowed(c, userId, action);
  if (decision.allowed) return null;
  const reason = decision.reason ?? 'rate_limit';
  const scope = decision.scope ?? 'user';
  const retryAfter = Math.max(1, Math.floor(decision.retry_after_seconds || 0));
  incLabeledMetric('beecount_shared_ledger_invites_rate_limited_total', {
    action, reason, scope,
  });
  serverLogger.warn(
    'invite.rate_limited',
    `invite.rate_limited action=${action} reason=${reason} scope=${scope} user=${userId} ip=${clientIp} retry_after=${retryAfter}`,
  );
  const detail = reason === 'lockout'
    ? 'Too many failed invite attempts. Please try again later.'
    : 'Too many invite requests. Please try again later.';
  return httpError(c, 429, detail, { 'Retry-After': String(retryAfter) });
}

async function recordInviteFailure(
  c: any,
  userId: string,
  action: InviteAction,
): Promise<void> {
  const env = c.env as Bindings;
  const settings = inviteRateLimitSettings(env);
  const clientIp = inviteClientIp(c);
  let triggered: Array<'user' | 'ip'> = [];
  let recordedByDo = false;
  const namespace = env.BEECOUNT_DO;
  if (namespace && typeof namespace.idFromName === 'function') {
    try {
      const stub = namespace.get(namespace.idFromName('invite-rate-limit-global'));
      const resp = await stub.fetch('http://do/invite-rate-limit/failure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          clientIp,
          lockoutWindowSeconds: settings.lockoutWindowSeconds,
          userMaxFailures: settings.userMaxFailures,
          ipMaxFailures: settings.ipMaxFailures,
          lockoutDurationSeconds: settings.lockoutDurationSeconds,
        }),
      });
      if (resp.ok) {
        const data = await resp.json<{ triggered?: Array<'user' | 'ip'> }>();
        triggered = Array.isArray(data.triggered) ? data.triggered : [];
        recordedByDo = true;
      }
    } catch {
      recordedByDo = false;
    }
  }
  if (!recordedByDo) {
    triggered = inviteRateLimiter.recordFailure(userId, clientIp, {
      lockoutWindowSeconds: settings.lockoutWindowSeconds,
      userMaxFailures: settings.userMaxFailures,
      ipMaxFailures: settings.ipMaxFailures,
      lockoutDurationSeconds: settings.lockoutDurationSeconds,
    });
  }
  for (const scope of triggered) {
    incLabeledMetric('beecount_shared_ledger_invites_lockouts_total', { scope });
    serverLogger.warn(
      'invite.lockout.triggered',
      `invite.lockout.triggered action=${action} scope=${scope} user=${userId} ip=${clientIp} duration=${settings.lockoutDurationSeconds}s`,
    );
  }
}

type Variables = {
  userId: string;
};

const pyStrCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const workspaceRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();
// 共享账本管理端点（/api/v1/ledgers/:id/...、/api/v1/invites/:code/...，对齐上游路径）。
// 与上面的跨账本聚合端点分开挂载，避免聚合端点被暴露到 /api/v1 根路径下。
const workspaceLedgerRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ===========================
// 辅助：查找账本（支持 owner + member）
// ===========================

async function findLedgerForUser(
  db: D1Database,
  ledgerExternalId: string,
  userId: string,
): Promise<{ id: string; user_id: string; external_id: string; name: string | null; currency: string; month_start_day: number } | null> {
  // 对齐上游 get_accessible_ledger_by_external_id：按 caller 成员关系解析，
  // 避免不同用户拥有同名 external_id 时取错账本。
  return db
    .prepare(
      `SELECT l.id, l.user_id, l.external_id, l.name, l.currency, l.month_start_day
       FROM ledgers l
       JOIN ledger_members lm ON lm.ledger_id = l.id
       WHERE l.external_id = ? AND lm.user_id = ?
       LIMIT 1`
    )
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string; external_id: string; name: string | null; currency: string; month_start_day: number }>();
}

async function getUserRoleInLedger(
  db: D1Database,
  ledgerId: string,
  userId: string,
): Promise<'owner' | 'editor' | null> {
  const ledger = await db
    .prepare('SELECT user_id FROM ledgers WHERE id = ?')
    .bind(ledgerId)
    .first<{ user_id: string }>();

  if (!ledger) return null;
  if (ledger.user_id === userId) return 'owner';

  const member = await db
    .prepare('SELECT role FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
    .bind(ledgerId, userId)
    .first<{ role: string }>();

  return member ? (member.role as 'editor') : null;
}

// ===========================================================================
// GET /read/workspace/transactions.csv - CSV 导出（前端调用路径别名）
// ===========================================================================

workspaceRouter.get('/transactions.csv', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;

  const ledgerId = c.req.query('ledger_id');
  const langKey = normalizeLang(c.req.query('lang') ?? null);
  const headers = CSV_HEADERS[langKey];
  const typeLabels = TX_TYPE_LABELS[langKey];

  // Pydantic/FastAPI 查询参数校验（先于任何业务/权限逻辑）
  const tzParsed = parseQueryInt(c, 'tz_offset_minutes', 0);
  if (tzParsed instanceof Response) return tzParsed;
  const tzOffset = tzParsed;
  const includeChildrenParsed = parseBoolQuery(c.req.query('include_children'), true);
  if (includeChildrenParsed === null) {
    return validationError(c, [{
      type: 'bool_parsing', loc: ['query', 'include_children'],
      msg: 'Input should be a valid boolean, unable to interpret input',
      input: c.req.query('include_children'),
    }]);
  }
  const includeChildren = includeChildrenParsed;
  const directOnlyParsed = parseBoolQuery(c.req.query('direct_only'), false);
  if (directOnlyParsed === null) {
    return validationError(c, [{
      type: 'bool_parsing', loc: ['query', 'direct_only'],
      msg: 'Input should be a valid boolean, unable to interpret input',
      input: c.req.query('direct_only'),
    }]);
  }
  const directOnly = directOnlyParsed;
  const dateFromParsed = parseQueryDateTimeRaw(c, 'date_from');
  if (dateFromParsed instanceof Response) return dateFromParsed;
  const dateFrom = dateFromParsed;
  const dateToParsed = parseQueryDateTimeRaw(c, 'date_to');
  if (dateToParsed instanceof Response) return dateToParsed;
  const dateTo = dateToParsed;
  const amountMinParsed = parseQueryFloat(c, 'amount_min');
  if (amountMinParsed instanceof Response) return amountMinParsed;
  const amountMin = amountMinParsed;
  const amountMaxParsed = parseQueryFloat(c, 'amount_max');
  if (amountMaxParsed instanceof Response) return amountMaxParsed;
  const amountMax = amountMaxParsed;

  const softDeleteCond = `NOT EXISTS (
    SELECT 1 FROM sync_changes sc
    WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
      AND sc.action = 'delete'
      AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                          WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
  )`;
  let ledgerQuery = `SELECT l.id, l.external_id, l.name, l.currency, l.user_id FROM ledgers l
    JOIN ledger_members lm ON l.id = lm.ledger_id
    WHERE lm.user_id = ? AND ${softDeleteCond}`;
  const ledgerParams: string[] = [userId];
  if (ledgerId) {
    ledgerQuery += ' AND l.external_id = ?';
    ledgerParams.push(ledgerId);
  }
  const ledgers = await db.prepare(ledgerQuery).bind(...ledgerParams)
    .all<{ id: string; external_id: string; name: string | null; currency: string | null; user_id: string }>();

  const ledgerInternalIds = ledgers.results.map((l) => l.id);
  const primaryName = ledgers.results.length > 0
    ? sanitizeFilename(await resolveReadLedgerName(db, ledgers.results[0]))
    : 'ledger';
  const ledgerCurrencyMap = new Map(ledgers.results.map((l) => [l.id, l.currency || 'CNY']));

  const ownerByLedger = new Map(ledgers.results.map((l) => [l.id, l.user_id]));
  const ledgerIdsByOwner = new Map<string, string[]>();
  for (const l of ledgers.results) {
    const list = ledgerIdsByOwner.get(l.user_id) ?? [];
    list.push(l.id);
    ledgerIdsByOwner.set(l.user_id, list);
  }
  const hierarchies = ledgerIdsByOwner.size > 0
    ? await loadOwnerHierarchies(db, ledgerIdsByOwner.keys())
    : new Map();

  const hasTxIds = new URL(c.req.url).searchParams.has('tx_ids');
  const txIdsRaw = c.req.queries('tx_ids') ?? [];
  const cleanedTxIds = txIdsRaw.map(v => String(v).trim()).filter(Boolean);

  let txRows: Array<Record<string, any>> = [];
  if (ledgerInternalIds.length > 0) {
    const ledgerPlaceholders = ledgerInternalIds.map(() => '?').join(',');
    let txQuery = `SELECT tx.* FROM read_tx_projection tx
      WHERE tx.ledger_id IN (${ledgerPlaceholders})`;
    const params: (string | number)[] = [...ledgerInternalIds];

    if (hasTxIds) {
      // tx_ids 模式：忽略其它所有过滤参数；空列表直接空结果
      if (cleanedTxIds.length === 0) {
        txQuery += ' AND 1 = 0';
      } else {
        const placeholders = cleanedTxIds.map(() => '?').join(',');
        txQuery += ` AND tx.sync_id IN (${placeholders})`;
        params.push(...cleanedTxIds);
      }
    } else {
      const txType = c.req.query('tx_type');
      if (txType) { txQuery += ' AND tx.tx_type = ?'; params.push(txType); }
      const accountName = c.req.query('account_name');
      if (accountName) {
        txQuery += ' AND (tx.account_name LIKE ? OR tx.from_account_name LIKE ? OR tx.to_account_name LIKE ?)';
        params.push(`%${accountName}%`, `%${accountName}%`, `%${accountName}%`);
      }
      const q = c.req.query('q');
      if (q) {
        txQuery += ' AND (tx.note LIKE ? OR tx.category_name LIKE ? OR tx.account_name LIKE ? OR tx.from_account_name LIKE ? OR tx.to_account_name LIKE ? OR tx.tags_csv LIKE ?)';
        params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
      }
      const tagSyncId = c.req.query('tag_sync_id');
      if (tagSyncId) { txQuery += ' AND tx.tag_sync_ids_json LIKE ?'; params.push(`%"${tagSyncId}"%`); }
      const categorySyncId = c.req.query('category_sync_id');
      if (categorySyncId) {
        const catFilter = workspaceCategoryFilterSql({
          categorySyncId,
          ledgerIdsByOwner,
          hierarchies,
          includeChildren,
          directOnly,
          ledgerIdCol: 'tx.ledger_id',
          syncIdCol: 'tx.category_sync_id',
          nameCol: 'tx.category_name',
          kindCol: 'COALESCE(tx.category_kind, tx.tx_type)',
        });
        txQuery += ` AND ${catFilter.sql}`;
        params.push(...(catFilter.params as (string | number)[]));
      }
      const accountSyncId = c.req.query('account_sync_id');
      if (accountSyncId) {
        txQuery += ' AND (tx.account_sync_id = ? OR tx.from_account_sync_id = ? OR tx.to_account_sync_id = ?)';
        params.push(accountSyncId, accountSyncId, accountSyncId);
      }
      const txSyncId = c.req.query('tx_sync_id');
      if (txSyncId) { txQuery += ' AND tx.sync_id = ?'; params.push(txSyncId); }
      if (amountMin !== null) { txQuery += ' AND tx.amount >= ?'; params.push(amountMin); }
      if (amountMax !== null) { txQuery += ' AND tx.amount <= ?'; params.push(amountMax); }
      // 对齐上游 SQLAlchemy SQLite DateTime 绑定：保留小数秒、忽略时区偏移按墙钟比较
      const toWallClockSql = (raw: string): string => {
        const text = raw.trim();
        const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,9})?)/.exec(text);
        if (m) return `${m[1]} ${m[2]}`;
        const d = /^(\d{4}-\d{2}-\d{2})$/.exec(text);
        return d ? `${d[1]} 00:00:00` : text;
      };
      if (dateFrom) { txQuery += ' AND julianday(tx.happened_at) >= julianday(?)'; params.push(toWallClockSql(dateFrom)); }
      if (dateTo) { txQuery += ' AND julianday(tx.happened_at) < julianday(?)'; params.push(toWallClockSql(dateTo)); }
    }

    txQuery += ' ORDER BY tx.happened_at DESC, tx.tx_index DESC';
    const queried = await db.prepare(txQuery).bind(...params).all<Record<string, any>>();
    txRows = queried.results;
  }

  const rows: string[] = [];
  for (const tx of txRows) {
    const isTransfer = tx.tx_type === 'transfer';
    let categoryCol = '';
    let subCategoryCol = '';
    if (!isTransfer) {
      const hierarchy = (hierarchies as Map<string, any>).get(ownerByLedger.get(String(tx.ledger_id)) ?? '');
      const { category, parent } = resolveTxCategory(hierarchy, {
        categorySyncId: tx.category_sync_id as string | null,
        categoryName: tx.category_name as string | null,
        categoryKind: (tx.category_kind || tx.tx_type) as string | null,
      });
      const name = String((tx.category_name as string | null) || category?.name || '');
      let parentName: string | null = parent?.name ?? null;
      if (!parentName && category && category.level === 2) parentName = category.parent_name;
      if (parentName) {
        categoryCol = parentName;
        subCategoryCol = name;
      } else {
        categoryCol = name;
      }
    }
    const typeLabel = typeLabels[String(tx.tx_type ?? '')] ?? String(tx.tx_type ?? '');
    const amount = tx.amount != null ? Number(tx.amount).toFixed(2) : '';
    const currency = String(
      (tx.currency_code as string | null) || ledgerCurrencyMap.get(String(tx.ledger_id)) || 'CNY',
    ).toUpperCase();
    const happenedMs = parseUtcMs(tx.happened_at as string | null);
    let timeStr = '';
    if (happenedMs !== null) {
      const local = new Date(happenedMs + tzOffset * 60000);
      const pad = (n: number) => String(n).padStart(2, '0');
      timeStr = `  ${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}  `;
    }
    const row = [
      csvField(typeLabel),
      csvField(categoryCol),
      csvField(subCategoryCol),
      amount,
      csvField(currency),
      csvField(isTransfer ? '' : (tx.account_name as string)),
      csvField(isTransfer ? (tx.from_account_name as string) : ''),
      csvField(isTransfer ? (tx.to_account_name as string) : ''),
      csvField(tx.note as string),
      csvField(timeStr),
      csvField(tagsList(tx.tags_csv as string | null).join(',')),
      csvField(attachmentNames(tx.attachments_json as string | null).join(',')),
    ].join(',');
    rows.push(row);
  }

  const csvContent = '\uFEFF' + headers.join(',') + '\n' + rows.map(r => r + '\n').join('');
  const now = new Date();
  let periodSegment: string;
  if (!dateFrom && !dateTo) {
    const localNow = new Date(now.getTime() + tzOffset * 60000);
    const pad = (n: number) => String(n).padStart(2, '0');
    periodSegment = `${localNow.getUTCFullYear()}${pad(localNow.getUTCMonth() + 1)}${pad(localNow.getUTCDate())}-${pad(localNow.getUTCHours())}${pad(localNow.getUTCMinutes())}${pad(localNow.getUTCSeconds())}`;
  } else {
    const periodFrom = dateFrom ? String(dateFrom).slice(0, 10) : 'all';
    const periodTo = dateTo ? String(dateTo).slice(0, 10) : 'all';
    periodSegment = `${periodFrom}_${periodTo}`;
  }
  const filename = `beecount-${primaryName}-${periodSegment}.csv`;
  const asciiFilename = filename.replace(/[^\x00-\x7F]/g, '?');
  const encodedFilename = encodeURIComponent(filename)
    .replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());

  return new Response(csvContent, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodedFilename}`,
      'Cache-Control': 'no-store',
    },
  });
});

// ===========================================================================
// GET /read/workspace/accounts - 跨账本账户聚合
// ===========================================================================

workspaceRouter.get('/accounts', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerId = c.req.query('ledger_id') ?? null;
  const filterUserId = c.req.query('user_id') ?? null;
  const q = c.req.query('q') ?? null;
  const limitParsed = parseQueryInt(c, 'limit', 500, 1, 5000);
  if (limitParsed instanceof Response) return limitParsed;
  const offsetParsed = parseQueryInt(c, 'offset', 0, 0);
  if (offsetParsed instanceof Response) return offsetParsed;
  const limit = limitParsed;
  const offset = offsetParsed;

  // 含共享账本；未指定 ledger_id 时仅聚合自有账本（排除加入的他人共享账本）
  let ledgerQuery = `SELECT DISTINCT l.id, l.external_id, l.name, l.user_id FROM ledgers l
    JOIN ledger_members lm ON l.id = lm.ledger_id
    WHERE lm.user_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM sync_changes sc
        WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
          AND sc.action = 'delete'
          AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                              WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
      )`;
  const ledgerParams: string[] = [userId];

  if (ledgerId) {
    ledgerQuery += ' AND l.external_id = ?';
    ledgerParams.push(ledgerId);
  }

  const rawLedgers = await db.prepare(ledgerQuery).bind(...ledgerParams).all<{ id: string; external_id: string; name: string | null; user_id?: string }>();
  const ledgers = {
    results: ledgerId
      ? rawLedgers.results
      : rawLedgers.results.filter((l) => String(l.user_id ?? userId) === userId),
  };

  if (ledgers.results.length === 0) {
    return c.json([]);
  }

  const ledgerInternalIds = ledgers.results.map((l) => l.id);
  const ledgerMeta: Record<string, { external_id: string; name: string | null }> = {};
  ledgers.results.forEach((l) => {
    ledgerMeta[l.id] = { external_id: l.external_id, name: l.name };
  });

  // 对齐上游 _is_admin 恒 false：user_id query 参数不生效，永远只看 caller 自己的账户
  let acctQuery = `SELECT * FROM user_account_projection WHERE user_id = ?`;
  const acctParams: string[] = [userId];

  if (q) {
    acctQuery += ' AND name LIKE ?';
    acctParams.push(`%${q}%`);
  }

  const acctRows = await db.prepare(acctQuery).bind(...acctParams).all<Record<string, unknown>>();

  // 获取当前用户信息（用于 created_by_user_id/created_by_email）
  const currentUser = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(userId).first<{ id: string; email: string }>();

  // 用户级 account 变更 max change_id(前端缓存失效 key,对齐原版 workspace.py:633-640)
  const targetUserId = userId;
  const accountLastChange = await db.prepare(
    "SELECT COALESCE(MAX(change_id), 0) as last FROM sync_changes WHERE user_id = ? AND scope = 'user' AND entity_type = 'account'"
  ).bind(targetUserId).first<{ last: number }>();
  const accountLastChangeId = accountLastChange?.last ?? 0;

  // 跨账本聚合(对齐原版 workspace.py 的 main_stats/transfer_from/transfer_to 三条 GROUP BY,
  // 取代旧实现"逐账户一条全账本 SUM"的 N+1;账户维度读 amount 原币,与原版一致)
  const plh = ledgerInternalIds.map(() => '?').join(',');

  const mainStats = await db.prepare(`
    SELECT account_sync_id,
           COUNT(*) as cnt,
           COALESCE(SUM(CASE WHEN tx_type = 'income' THEN amount ELSE 0 END), 0) as income,
           COALESCE(SUM(CASE WHEN tx_type = 'expense' THEN amount ELSE 0 END), 0) as expense
    FROM read_tx_projection
    WHERE ledger_id IN (${plh}) AND account_sync_id IS NOT NULL
      AND tx_type IN ('income','expense')
    GROUP BY account_sync_id
  `).bind(...ledgerInternalIds).all<{ account_sync_id: string; cnt: number; income: number; expense: number }>();

  const transferFrom = await db.prepare(`
    SELECT from_account_sync_id as account_sync_id, COUNT(*) as cnt, COALESCE(SUM(amount), 0) as amt
    FROM read_tx_projection
    WHERE ledger_id IN (${plh}) AND tx_type = 'transfer' AND from_account_sync_id IS NOT NULL
    GROUP BY from_account_sync_id
  `).bind(...ledgerInternalIds).all<{ account_sync_id: string; cnt: number; amt: number }>();

  const transferTo = await db.prepare(`
    SELECT to_account_sync_id as account_sync_id, COUNT(*) as cnt, COALESCE(SUM(amount), 0) as amt
    FROM read_tx_projection
    WHERE ledger_id IN (${plh}) AND tx_type = 'transfer' AND to_account_sync_id IS NOT NULL
    GROUP BY to_account_sync_id
  `).bind(...ledgerInternalIds).all<{ account_sync_id: string; cnt: number; amt: number }>();

  // 合并 per-account 统计：income/expense 类型计入收支,转账影响计入 movement(与原版 stats dict 同逻辑)
  const stats: Record<string, { count: number; income: number; expense: number; movement: number }> = {};
  for (const r of mainStats.results) {
    stats[r.account_sync_id] = { count: Number(r.cnt), income: Number(r.income), expense: Number(r.expense), movement: Number(r.income) - Number(r.expense) };
  }
  for (const r of transferFrom.results) {
    const b = stats[r.account_sync_id] ??= { count: 0, income: 0, expense: 0, movement: 0 };
    b.count += Number(r.cnt);
    b.movement -= Number(r.amt);
  }
  for (const r of transferTo.results) {
    const b = stats[r.account_sync_id] ??= { count: 0, income: 0, expense: 0, movement: 0 };
    b.count += Number(r.cnt);
    b.movement += Number(r.amt);
  }

  const items = [];
  for (const row of acctRows.results) {
    // 对齐原版 workspace.py:650-652:trim 空白并跳过空名账户
    const name = String(row.name ?? '').trim();
    if (!name) continue;

    const ledExtId = ''; // user-global 不挂账本
    const accountSyncId = row.sync_id as string;
    const initialBalance = (row.initial_balance as number) ?? 0;
    const bucket = stats[accountSyncId];
    // income_total/expense_total 仅统计 income/expense 类型交易(对齐原版);转账收支影响进 balance
    // 尾差修整(issue #165):SQLite REAL SUM + number 合并会产生分以下尾差
    // (如 -7.275957614183426e-12 / 368.03000000000003)，输出前按账户币种精度
    // 舍入并归一负零。
    const acctCurrency = (row.currency as string | null) ?? null;
    const incomeTotal = roundCurrencyAmount(bucket?.income ?? 0, acctCurrency);
    const expenseTotal = roundCurrencyAmount(bucket?.expense ?? 0, acctCurrency);
    const balance = roundCurrencyAmount(initialBalance + (bucket?.movement ?? 0), acctCurrency);

    items.push({
      id: accountSyncId,
      name,
      account_type: row.account_type,
      currency: row.currency,
      initial_balance: initialBalance,
      last_change_id: accountLastChangeId, // 用户级 max change_id(原版缓存失效 key)
      ledger_id: ledExtId,
      ledger_name: '',
      created_by_user_id: currentUser?.id ?? null,
      created_by_email: currentUser?.email ?? null,
      note: row.note,
      credit_limit: row.credit_limit,
      billing_day: row.billing_day,
      payment_due_day: row.payment_due_day,
      billing_day_rule: (row.billing_day_rule as string | null) ?? null,
      bank_name: row.bank_name,
      card_last_four: row.card_last_four,
      hidden: Boolean(row.hidden),
      exclude_from_total: Boolean(row.exclude_from_total),
      tx_count: bucket?.count ?? 0,
      income_total: incomeTotal,
      expense_total: expenseTotal,
      balance,
    });
  }

  items.sort((a, b) => pyStrCmp(String(a.name).toLowerCase(), String(b.name).toLowerCase()));
  return c.json(items.slice(offset, offset + limit));
});

// ===========================================================================
// GET /read/workspace/categories - 跨账本分类聚合
// ===========================================================================

workspaceRouter.get('/categories', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerId = c.req.query('ledger_id') ?? null;
  const filterUserId = c.req.query('user_id') ?? null;
  const q = c.req.query('q') ?? null;
  const limitParsed = parseQueryInt(c, 'limit', 500, 1, 5000);
  if (limitParsed instanceof Response) return limitParsed;
  const offsetParsed = parseQueryInt(c, 'offset', 0, 0);
  if (offsetParsed instanceof Response) return offsetParsed;
  const limit = limitParsed;
  const offset = offsetParsed;

  // 含共享账本
  let ledgerQuery = `SELECT DISTINCT l.id, l.external_id, l.name FROM ledgers l
    JOIN ledger_members lm ON l.id = lm.ledger_id
    WHERE lm.user_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM sync_changes sc
        WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
          AND sc.action = 'delete'
          AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                              WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
      )`;
  const ledgerParams: string[] = [userId];

  if (ledgerId) {
    ledgerQuery += ' AND l.external_id = ?';
    ledgerParams.push(ledgerId);
  }

  const ledgers = await db.prepare(ledgerQuery).bind(...ledgerParams).all<{ id: string; external_id: string; name: string | null }>();

  if (ledgers.results.length === 0) {
    return c.json([]);
  }

  const ledgerInternalIds = ledgers.results.map((l) => l.id);
  const ledgerMeta: Record<string, { external_id: string; name: string | null }> = {};
  ledgers.results.forEach((l) => {
    ledgerMeta[l.id] = { external_id: l.external_id, name: l.name };
  });

  let catQuery = `SELECT * FROM user_category_projection WHERE user_id = ?`;
  const catParams: string[] = [userId];

  if (q) {
    catQuery += ' AND name LIKE ?';
    catParams.push(`%${q}%`);
  }

  const catRows = await db.prepare(catQuery).bind(...catParams).all<Record<string, unknown>>();

  // 预聚合每个 category 的 tx_count
  const txCountMap: Record<string, number> = {};
  const txCountQuery = `SELECT category_sync_id, COUNT(*) as cnt FROM read_tx_projection WHERE ledger_id IN (${ledgerInternalIds.map(() => '?').join(',')}) AND category_sync_id IS NOT NULL GROUP BY category_sync_id`;
  const txCountRows = await db.prepare(txCountQuery).bind(...ledgerInternalIds).all<{ category_sync_id: string; cnt: number }>();
  for (const r of txCountRows.results) {
    txCountMap[r.category_sync_id] = r.cnt;
  }

  const currentUser = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(userId).first<{ id: string; email: string }>();

  // 用户级 category 变更 max change_id(前端缓存失效 key,对齐上游)
  const catLastChange = await db.prepare(
    "SELECT COALESCE(MAX(change_id), 0) as last FROM sync_changes WHERE user_id = ? AND scope = 'user' AND entity_type = 'category'"
  ).bind(userId).first<{ last: number }>();
  const catLastChangeId = catLastChange?.last ?? 0;

  const items = catRows.results.map((row) => {
    const ledExtId = ''; // user-global 不挂账本
    const name = String(row.name ?? '').trim();
    if (!name) return null; // 对齐上游:跳过空名分类

    return {
      id: row.sync_id,
      name,
      kind: (row.kind as string) || 'expense',
      level: Number(row.level) || 1,
      sort_order: (row.sort_order as number) ?? 0,
      icon: row.icon,
      icon_type: row.icon_type,
      custom_icon_path: row.custom_icon_path,
      icon_cloud_file_id: row.icon_cloud_file_id,
      icon_cloud_sha256: row.icon_cloud_sha256,
      parent_name: row.parent_name,
      parent_sync_id: row.parent_sync_id,
      last_change_id: catLastChangeId,
      ledger_id: ledExtId,
      ledger_name: '',
      created_by_user_id: currentUser?.id ?? null,
      created_by_email: currentUser?.email ?? null,
      tx_count: txCountMap[row.sync_id as string] ?? 0,
    };
  }).filter((x): x is NonNullable<typeof x> => x !== null);
  items.sort((a, b) => pyStrCmp(String(a.kind ?? ''), String(b.kind ?? ''))
    || Number(a.sort_order) - Number(b.sort_order)
    || pyStrCmp(String(a.name).toLowerCase(), String(b.name).toLowerCase()));

  return c.json(items.slice(offset, offset + limit));
});

// ===========================================================================
// GET /read/workspace/tags - 跨账本标签聚合
// ===========================================================================

workspaceRouter.get('/tags', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerId = c.req.query('ledger_id') ?? null;
  const filterUserId = c.req.query('user_id') ?? null;
  const q = c.req.query('q') ?? null;
  const limitParsed = parseQueryInt(c, 'limit', 500, 1, 5000);
  if (limitParsed instanceof Response) return limitParsed;
  const offsetParsed = parseQueryInt(c, 'offset', 0, 0);
  if (offsetParsed instanceof Response) return offsetParsed;
  const limit = limitParsed;
  const offset = offsetParsed;

  // 含共享账本
  let ledgerQuery = `SELECT DISTINCT l.id, l.external_id, l.name FROM ledgers l
    JOIN ledger_members lm ON l.id = lm.ledger_id
    WHERE lm.user_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM sync_changes sc
        WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
          AND sc.action = 'delete'
          AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                              WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
      )`;
  const ledgerParams: string[] = [userId];

  if (ledgerId) {
    ledgerQuery += ' AND l.external_id = ?';
    ledgerParams.push(ledgerId);
  }

  const ledgers = await db.prepare(ledgerQuery).bind(...ledgerParams).all<{ id: string; external_id: string; name: string | null }>();

  // 无账本时标签仍返回(上游允许 user-global 标签独立存在,stats 为空集)
  const ledgerInternalIds = ledgers.results.map((l) => l.id);
  const ledgerMeta: Record<string, { external_id: string; name: string | null }> = {};
  ledgers.results.forEach((l) => {
    ledgerMeta[l.id] = { external_id: l.external_id, name: l.name };
  });

  let tagQuery = `SELECT * FROM user_tag_projection WHERE user_id = ?`;
  const tagParams: string[] = [userId];

  if (q) {
    tagQuery += ' AND name LIKE ?';
    tagParams.push(`%${q}%`);
  }

  const tagRows = await db.prepare(tagQuery).bind(...tagParams).all<Record<string, unknown>>();

  // 预聚合每个 tag 的 tx 统计 — 单次查询代替 N+1（与原版对齐）
  const tagStats: Record<string, { tx_count: number; expense_total: number; income_total: number }> = {};
  const tagRowsForStats = { results: tagRows.results as Array<{ sync_id: string; name: string | null }> };
  const tagSyncIds = tagRowsForStats.results.map(r => String(r.sync_id));

  if (ledgerInternalIds.length > 0 && tagSyncIds.length > 0) {
    // 单次扫描所有交易(与原版对齐;exclude_from_stats = false 排除 NULL 行)
    const allTxRows = await db.prepare(
      `SELECT sync_id, tx_type, COALESCE(native_amount, amount) as effective_amount, tag_sync_ids_json, tags_csv 
       FROM read_tx_projection 
       WHERE ledger_id IN (${ledgerInternalIds.map(() => '?').join(',')}) 
       AND exclude_from_stats = false`
    ).bind(...ledgerInternalIds).all<{ sync_id: string; tx_type: string; effective_amount: number; tag_sync_ids_json: string | null; tags_csv: string | null }>();

    // 初始化所有 tag 统计
    for (const tagId of tagSyncIds) {
      tagStats[tagId] = { tx_count: 0, expense_total: 0, income_total: 0 };
    }

    const nameToTagId = new Map<string, string>();
    for (const tagRow of tagRowsForStats.results) {
      if (tagRow.name) nameToTagId.set(String(tagRow.name).trim().toLowerCase(), tagRow.sync_id);
    }
    // 遍历交易匹配 tag(主匹配 JSON tag ids；无 id 命中时才回退 tags_csv 名称)
    for (const tx of allTxRows.results) {
      const matchedIds = new Set<string>();
      if (tx.tag_sync_ids_json) {
        try {
          const ids = JSON.parse(String(tx.tag_sync_ids_json));
          if (Array.isArray(ids)) {
            for (const tid of ids) {
              const s = String(tid).trim();
              if (s && tagStats[s]) matchedIds.add(s);
            }
          }
        } catch { /* ignore */ }
      }
      if (matchedIds.size === 0 && tx.tags_csv) {
        for (const part of String(tx.tags_csv).split(',')) {
          const key = part.trim().toLowerCase();
          const tid = key ? nameToTagId.get(key) : undefined;
          if (tid) matchedIds.add(tid);
        }
      }
      for (const tid of matchedIds) {
        tagStats[tid].tx_count++;
        if (tx.tx_type === 'expense') tagStats[tid].expense_total += tx.effective_amount;
        else if (tx.tx_type === 'income') tagStats[tid].income_total += tx.effective_amount;
      }
    }
  }

  const currentUser = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(userId).first<{ id: string; email: string }>();

  // 用户级 tag 变更 max change_id(前端缓存失效 key,对齐上游)
  const tagLastChange = await db.prepare(
    "SELECT COALESCE(MAX(change_id), 0) as last FROM sync_changes WHERE user_id = ? AND scope = 'user' AND entity_type = 'tag'"
  ).bind(userId).first<{ last: number }>();
  const tagLastChangeId = tagLastChange?.last ?? 0;

  const items = tagRows.results.map((row) => {
    const ledExtId = ''; // user-global 不挂账本
    const name = String(row.name ?? '').trim();
    if (!name) return null; // 对齐上游:跳过空名 tag
    const stats = tagStats[row.sync_id as string] ?? { tx_count: 0, expense_total: 0, income_total: 0 };

    return {
      id: row.sync_id,
      name,
      color: row.color,
      last_change_id: tagLastChangeId,
      ledger_id: ledExtId,
      ledger_name: '',
      created_by_user_id: currentUser?.id ?? null,
      created_by_email: currentUser?.email ?? null,
      tx_count: stats.tx_count,
      expense_total: stats.expense_total,
      income_total: stats.income_total,
    };
  }).filter((x): x is NonNullable<typeof x> => x !== null);
  items.sort((a, b) => pyStrCmp(String(a.name).toLowerCase(), String(b.name).toLowerCase()));

  return c.json(items.slice(offset, offset + limit));
});

// ===========================================================================
// GET /read/workspace/budgets - 跨账本预算聚合
// ===========================================================================


// ===========================================================================
// GET /read/workspace/ledger-counts - 账本总览统计
// ===========================================================================

workspaceRouter.get('/ledger-counts', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerId = c.req.query('ledger_id') ?? null;
  const filterUserId = c.req.query('user_id') ?? null;

  // 含共享账本
  let ledgerQuery = `SELECT DISTINCT l.id FROM ledgers l
    JOIN ledger_members lm ON l.id = lm.ledger_id
    WHERE lm.user_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM sync_changes sc
        WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
          AND sc.action = 'delete'
          AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                              WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
      )`;
  const ledgerParams: string[] = [userId];

  if (ledgerId) {
    ledgerQuery += ' AND l.external_id = ?';
    ledgerParams.push(ledgerId);
  }

  const ledgers = await db.prepare(ledgerQuery).bind(...ledgerParams).all<{ id: string }>();

  if (ledgers.results.length === 0) {
    return c.json({ tx_count: 0, days_since_first_tx: 0, distinct_days: 0, first_tx_at: null });
  }

  const ledgerInternalIds = ledgers.results.map((l) => l.id);

  const txCountRow = await db
    .prepare(`SELECT COUNT(*) as cnt FROM read_tx_projection WHERE ledger_id IN (${ledgerInternalIds.map(() => '?').join(',')})`)
    .bind(...ledgerInternalIds)
    .first<{ cnt: number }>();

  const txCount = txCountRow?.cnt ?? 0;
  const daySet = new Set<string>();
  let firstMs: number | null = null;
  if (txCount > 0) {
    const tsRows = await db
      .prepare(`SELECT happened_at FROM read_tx_projection WHERE ledger_id IN (${ledgerInternalIds.map(() => '?').join(',')})`)
      .bind(...ledgerInternalIds)
      .all<{ happened_at: string | null }>();
    for (const row of tsRows.results) {
      if (!row.happened_at) continue;
      const ms = parseUtcMs(row.happened_at);
      if (ms === null) continue;
      daySet.add(new Date(ms).toISOString().slice(0, 10));
      if (firstMs === null || ms < firstMs) firstMs = ms;
    }
  }
  const distinctDays = daySet.size;
  const first_at = firstMs !== null ? toPydanticUtcIso(new Date(firstMs)) as string : null;

  let daysSinceFirstTx = 0;
  if (firstMs !== null) {
    // 对齐上游 workspace.py:按 UTC 日历日差(非 24h 整除)
    const firstDate = new Date(firstMs);
    const now = new Date();
    const firstDayUtc = Date.UTC(firstDate.getUTCFullYear(), firstDate.getUTCMonth(), firstDate.getUTCDate());
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    daysSinceFirstTx = Math.floor((todayUtc - firstDayUtc) / (1000 * 60 * 60 * 24)) + 1;
  }

  return c.json({
    tx_count: txCount,
    days_since_first_tx: daysSinceFirstTx,
    distinct_days: distinctDays,
    first_tx_at: first_at,
  });
});

// ===========================================================================
// GET /read/workspace/analytics - 收支分析
// ===========================================================================

workspaceRouter.get('/analytics', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerId = c.req.query('ledger_id') ?? null;
  const filterUserId = c.req.query('user_id') ?? null;
  const scope = c.req.query('scope') ?? 'month';
  const metric = c.req.query('metric') ?? 'expense';
  const period = c.req.query('period') ?? null;
  if (!['month', 'year', 'all'].includes(scope)) {
    return validationError(c, [{
      type: 'literal_error', loc: ['query', 'scope'],
      msg: "Input should be 'month', 'year' or 'all'", input: scope,
    }]);
  }
  if (!['expense', 'income', 'balance'].includes(metric)) {
    return validationError(c, [{
      type: 'literal_error', loc: ['query', 'metric'],
      msg: "Input should be 'expense', 'income' or 'balance'", input: metric,
    }]);
  }
  const tzParsed = parseQueryInt(c, 'tz_offset_minutes', 0, -720, 840);
  if (tzParsed instanceof Response) return tzParsed;
  const tzOffsetMinutes = tzParsed;
  const naturalMonthParsed = parseBoolQuery(c.req.query('natural_month'), false);
  if (naturalMonthParsed === null) {
    return validationError(c, [{
      type: 'bool_parsing', loc: ['query', 'natural_month'],
      msg: 'Input should be a valid boolean, unable to interpret input',
      input: c.req.query('natural_month'),
    }]);
  }
  const naturalMonth = naturalMonthParsed;

  // 含共享账本
  let ledgerQuery = `SELECT DISTINCT l.id, l.user_id FROM ledgers l
    JOIN ledger_members lm ON l.id = lm.ledger_id
    WHERE lm.user_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM sync_changes sc
        WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
          AND sc.action = 'delete'
          AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                              WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
      )`;
  const ledgerParams: string[] = [userId];

  if (ledgerId) {
    ledgerQuery += ' AND l.external_id = ?';
    ledgerParams.push(ledgerId);
  }

  const ledgers = await db.prepare(ledgerQuery).bind(...ledgerParams).all<{ id: string; user_id: string }>();

  const ledgerInternalIds = ledgers.results.map((l) => l.id);

  // 获取 month_start_day（单账本时使用该账本的设置，多账本默认 1）
  let monthStartDay = 1;
  if (!naturalMonth && ledgerInternalIds.length === 1) {
    const msdRow = await db.prepare('SELECT month_start_day FROM ledgers WHERE id = ?').bind(ledgerInternalIds[0]).first<{ month_start_day: number }>();
    if (msdRow?.month_start_day) monthStartDay = Math.min(Math.max(msdRow.month_start_day, 1), 28);
  }

  // 计算日期范围（移植原版 _analytics_range + month_start_day 契约）——先于空账本分支，
  // 保持 period 校验与 range 输出一致
  let range: { startAt: string | null; endAt: string | null; normalizedPeriod: string | null };
  try {
    range = analyticsRange(scope, period, tzOffsetMinutes, monthStartDay);
  } catch (err) {
    if ((err as Error).message === 'Invalid analytics period') {
      return httpError(c, 400, 'Invalid analytics period');
    }
    throw err;
  }
  const { startAt, endAt, normalizedPeriod } = range;

  if (ledgers.results.length === 0) {
    return c.json({
      summary: { transaction_count: 0, income_total: 0, expense_total: 0, balance: 0, distinct_days: 0, first_tx_at: null, last_tx_at: null },
      series: [],
      category_ranks: [],
      anomaly_months: [],
      range: {
        scope, metric, period: normalizedPeriod,
        start_at: startAt ? toPydanticUtcIso(startAt) : null,
        end_at: endAt ? toPydanticUtcIso(new Date(new Date(endAt).getTime() - 1000)) : null,
      },
    });
  }

  // exclude_from_stats=true 的交易不计入收支统计（与原版对齐）
  let txQuery = `SELECT tx_type, COALESCE(native_amount, amount) as effective_amount, happened_at,
       ledger_id, category_sync_id, category_name, category_kind
    FROM read_tx_projection WHERE ledger_id IN (${ledgerInternalIds.map(() => '?').join(',')}) AND (exclude_from_stats IS NULL OR exclude_from_stats = 0 OR exclude_from_stats = false)`;
  const txParams: (string | number)[] = [...ledgerInternalIds];

  // #157：按 owner 分类树解析 L1 汇总（共享账本用 owner 字典）
  const ledgerOwnerById = new Map(ledgers.results.map((l) => [l.id, l.user_id]));
  const hierarchies = await loadOwnerHierarchies(db, ledgerOwnerById.values());

  if (startAt && endAt) {
    txQuery += ' AND datetime(happened_at) >= datetime(?) AND datetime(happened_at) < datetime(?)';
    txParams.push(startAt, endAt);
  }

  const txRows = await db
    .prepare(txQuery)
    .bind(...txParams)
    .all<{
      tx_type: string;
      effective_amount: number;
      amount: number;
      happened_at: string;
      ledger_id: string;
      category_sync_id: string | null;
      category_name: string | null;
      category_kind: string | null;
    }>();

  let incomeTotal = 0;
  let expenseTotal = 0;
  const seriesMap: Record<string, { expense: number; income: number }> = {};
  interface SubRank { category_id: string | null; category_name: string; total: number; tx_count: number }
  interface CategoryBucket {
    category_id: string | null;
    category_name: string;
    total: number;
    tx_count: number;
    direct_total: number;
    direct_tx_count: number;
    subs: Map<string, SubRank>;
    kind: string;
  }
  // #157：按 (owner, tx_type, L1 分类) 汇总；L2 子分类并入父分类并单独保留明细
  const categoryBuckets = new Map<string, CategoryBucket>();
  const categoryByBucket: Record<string, Record<string, number>> = {};
  const distinctDays = new Set<string>();
  let transactionCount = 0;
  let firstTxMs: number | null = null;
  let lastTxMs: number | null = null;

  for (const tx of txRows.results) {
    const amt = Number(tx.effective_amount ?? tx.amount ?? 0);
    const happenedMs = parseUtcMs(tx.happened_at);
    if (happenedMs === null) continue;
    transactionCount += 1;

    const localDate = new Date(happenedMs + tzOffsetMinutes * 60000);
    // 分桶（移植原版 _bucket_key：month 日粒度/year+all 月粒度按 msd 切桶）
    const bucket = bucketKey(scope, tx.happened_at, tzOffsetMinutes, monthStartDay);

    // distinct_days 用时区调整后的日期
    distinctDays.add(localDate.toISOString().slice(0, 10));

    // 记录首尾交易时间
    if (firstTxMs === null || happenedMs < firstTxMs) firstTxMs = happenedMs;
    if (lastTxMs === null || happenedMs > lastTxMs) lastTxMs = happenedMs;

    if (!seriesMap[bucket]) {
      seriesMap[bucket] = { expense: 0, income: 0 };
    }
    if (!categoryByBucket[bucket]) {
      categoryByBucket[bucket] = {};
    }

    if (tx.tx_type === 'income') {
      incomeTotal += amt;
      seriesMap[bucket].income += amt;
    } else if (tx.tx_type === 'expense') {
      expenseTotal += amt;
      seriesMap[bucket].expense += amt;
    } else {
      continue;
    }

    const ownerId = ledgerOwnerById.get(tx.ledger_id) ?? null;
    const { category: resolvedCat, parent: resolvedParent } = resolveTxCategory(
      ownerId ? hierarchies.get(ownerId) : undefined,
      {
        categorySyncId: tx.category_sync_id,
        categoryName: tx.category_name,
        categoryKind: tx.category_kind || tx.tx_type,
      },
    );
    let topId: string | null;
    let topName: string;
    let isChild = false;
    let childId: string | null = null;
    let childName = '';
    if (resolvedParent && resolvedCat) {
      topId = resolvedParent.sync_id;
      topName = (resolvedParent.name ?? '').trim() || 'Uncategorized';
      isChild = true;
      childId = resolvedCat.sync_id;
      childName = (resolvedCat.name ?? '').trim() || 'Uncategorized';
    } else if (resolvedCat) {
      topId = resolvedCat.sync_id;
      topName = (resolvedCat.name ?? '').trim() || 'Uncategorized';
    } else {
      topId = (tx.category_sync_id ?? '').trim() || null;
      topName = (tx.category_name ?? '').trim() || 'Uncategorized';
    }

    const groupKey = `${ownerId ?? ''}\u0000${tx.tx_type}\u0000${topId ?? `name:${topName}`}`;
    let catBucket = categoryBuckets.get(groupKey);
    if (!catBucket) {
      catBucket = {
        category_id: topId,
        category_name: topName,
        total: 0,
        tx_count: 0,
        direct_total: 0,
        direct_tx_count: 0,
        subs: new Map(),
        kind: tx.tx_type,
      };
      categoryBuckets.set(groupKey, catBucket);
    }
    catBucket.total += amt;
    catBucket.tx_count += 1;
    if (isChild) {
      const subKey = childId ?? `name:${childName}`;
      let sub = catBucket.subs.get(subKey);
      if (!sub) {
        sub = { category_id: childId, category_name: childName, total: 0, tx_count: 0 };
        catBucket.subs.set(subKey, sub);
      }
      sub.total += amt;
      sub.tx_count += 1;
    } else {
      catBucket.direct_total += amt;
      catBucket.direct_tx_count += 1;
    }

    if (tx.tx_type === 'expense') {
      // 同步累加 per-bucket 一级分类 → anomaly 归因输入
      categoryByBucket[bucket][topName] = (categoryByBucket[bucket][topName] ?? 0) + amt;
    }
  }

  const series = Object.entries(seriesMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, data]) => ({
      bucket,
      expense: data.expense,
      income: data.income,
      balance: data.income - data.expense,
    }));

  // 异常月份检测（与原版 _compute_anomaly_months 对齐）
  const anomalyMonths = scope === 'year' ? computeAnomalyMonths(series, categoryByBucket) : [];

  const metricKey = metric === 'income' ? 'income' : 'expense';
  const codePointCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const categoryRanks = metric === 'balance' ? [] : [...categoryBuckets.values()]
    .filter((b) => b.kind === metricKey && b.total > 0)
    .map((b) => ({
      category_id: b.category_id,
      category_name: b.category_name,
      total: b.total,
      tx_count: b.tx_count,
      direct_total: b.direct_total,
      direct_tx_count: b.direct_tx_count,
      sub_categories: [...b.subs.values()]
        .filter((sub) => sub.total > 0)
        .sort((x, y) => y.total - x.total || codePointCompare(x.category_name, y.category_name)),
    }))
    .sort((a, b) => b.total - a.total || codePointCompare(a.category_name, b.category_name));

  return c.json({
    summary: {
      transaction_count: transactionCount,
      income_total: incomeTotal,
      expense_total: expenseTotal,
      balance: incomeTotal - expenseTotal,
      distinct_days: distinctDays.size,
      first_tx_at: firstTxMs !== null ? toPydanticUtcIso(new Date(firstTxMs)) : null,
      last_tx_at: lastTxMs !== null ? toPydanticUtcIso(new Date(lastTxMs)) : null,
    },
    series,
    category_ranks: categoryRanks,
    anomaly_months: anomalyMonths,
    range: {
      scope, metric, period: normalizedPeriod,
      // 对齐原版 WorkspaceAnalyticsRangeOut:end_at 取上一秒(含首尾 -1s)
      start_at: startAt ? toPydanticUtcIso(startAt) : null,
      end_at: endAt ? toPydanticUtcIso(new Date(new Date(endAt).getTime() - 1000)) : null,
    },
  });
});

// ===========================
// Shared Ledger Schemas
// ===========================

const PydanticCoercedInt = z.preprocess((value) => coercePydanticInt(value), z.number().int());

const InviteSchema = z.object({
  expires_in_hours: PydanticCoercedInt.pipe(z.number().int().min(1).max(168)).default(24),
  role: z.enum(['editor']).default('editor'),
});

const JoinSchema = z.object({
  invite_code: z.string().min(6).max(12),
});

const UpdateLedgerSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  currency: z.string().min(1).max(16).optional(),
});

const TransferSchema = z.object({
  new_owner_user_id: z.string().min(1),
});

const MemberStatsQuerySchema = z.object({
  scope: z.enum(['month', 'year', 'all']).default('month'),
  period: z.string().optional(),
  tz_offset_minutes: PydanticCoercedInt.pipe(z.number().int().min(-720).max(840)).default(0),
});

// ===========================================================================
// POST /workspace/ledgers/:id/invite - 生成邀请码（仅 Owner）
// ===========================================================================

workspaceLedgerRouter.post('/ledgers/:id/invites', apiValidator('json', InviteSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');
  const req = c.req.valid('json');

  const ledger = await db
    .prepare(`SELECT l.id, l.user_id FROM ledgers l
      WHERE l.external_id = ? AND EXISTS (
        SELECT 1 FROM ledger_members lm
        WHERE lm.ledger_id = l.id AND lm.user_id = ? AND lm.role = 'owner'
      )`)
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string }>();

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  if (ledger.user_id !== userId) {
    return httpError(c, 404, 'Ledger not found');
  }

  const activeInviteCount = await db
    .prepare(
      `SELECT COUNT(*) as cnt FROM ledger_invites
       WHERE ledger_id = ? AND used_at IS NULL AND expires_at > ?`
    )
    .bind(ledger.id, nowUtc())
    .first<{ cnt: number }>();

  if ((activeInviteCount?.cnt ?? 0) >= 10) {
    return httpError(c, 409, 'Too many active invites for this ledger');
  }

  let inviteCode = generateInviteCode();
  let attempts = 0;
  for (; attempts < 3; attempts++) {
    const existing = await db
      .prepare('SELECT code FROM ledger_invites WHERE code = ?')
      .bind(inviteCode)
      .first();
    if (!existing) break;
    inviteCode = generateInviteCode();
  }
  if (attempts >= 3) {
    return httpError(c, 503, 'Failed to allocate unique invite code; please retry');
  }

  const now = nowUtc();
  const expiresAt = new Date(Date.now() + req.expires_in_hours * 3600 * 1000).toISOString();

  await db
    .prepare(
      `INSERT INTO ledger_invites (code, ledger_id, target_role, invited_by, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(inviteCode, ledger.id, req.role, userId, expiresAt, now)
    .run();
  incMetric('beecount_shared_ledger_invites_created_total');

  const shareOrigin = (c.env as any).INVITE_SHARE_ORIGIN || 'https://count.beejz.com';
  const shareUrl = `${String(shareOrigin).replace(/\/+$/, '')}/invite/${inviteCode}`;

  return c.json({
    code: inviteCode,
    formatted_code: formatInviteCode(inviteCode),
    expires_at: toPythonUtcIso(expiresAt),
    created_at: toPythonUtcIso(now),
    target_role: req.role,
    share_url: shareUrl,
  }, 201);
});

// ===========================================================================
// GET /workspace/ledgers/:id/invites - 列出未过期未使用的邀请
// ===========================================================================

workspaceLedgerRouter.get('/ledgers/:id/invites', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');

  const ledger = await db
    .prepare(`SELECT l.id, l.user_id FROM ledgers l
      WHERE l.external_id = ? AND EXISTS (
        SELECT 1 FROM ledger_members lm
        WHERE lm.ledger_id = l.id AND lm.user_id = ? AND lm.role = 'owner'
      )`)
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string }>();

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  if (ledger.user_id !== userId) {
    return httpError(c, 404, 'Ledger not found');
  }

  const invites = await db
    .prepare(
      `SELECT code, target_role, invited_by, expires_at, used_at, used_by, created_at
       FROM ledger_invites
       WHERE ledger_id = ? AND used_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC`
    )
    .bind(ledger.id, nowUtc())
    .all<{
      code: string;
      target_role: string;
      invited_by: string;
      expires_at: string;
      used_at: string | null;
      used_by: string | null;
      created_at: string;
    }>();

  const shareOrigin = (c.env as any).INVITE_SHARE_ORIGIN || 'https://count.beejz.com';
  const result = invites.results.map((inv) => ({
      code: inv.code,
      formatted_code: formatInviteCode(inv.code),
      target_role: inv.target_role,
      invited_by_user_id: inv.invited_by,
      expires_at: toPythonUtcIso(inv.expires_at),
      created_at: toPythonUtcIso(inv.created_at),
      share_url: `${shareOrigin.replace(/\/+$/, '')}/invite/${inv.code}`,
    }));

  return c.json(result);
});

// ===========================================================================
// DELETE /workspace/ledgers/:id/invites/:code - 撤销邀请
// ===========================================================================

workspaceLedgerRouter.delete('/ledgers/:id/invites/:code', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');
  const inviteCode = normalizeInviteCode(c.req.param('code'));

  const ledger = await db
    .prepare(`SELECT l.id, l.user_id FROM ledgers l
      WHERE l.external_id = ? AND EXISTS (
        SELECT 1 FROM ledger_members lm
        WHERE lm.ledger_id = l.id AND lm.user_id = ? AND lm.role = 'owner'
      )`)
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string }>();

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  if (ledger.user_id !== userId) {
    return httpError(c, 404, 'Ledger not found');
  }

  // 对齐原版 revoke_invite：先查后改，区分 404 Invite not found / 409 Invite already used
  // （ledger_invites 以 code 为主键，没有 id 列）
  const inviteRow = await db
    .prepare('SELECT used_at FROM ledger_invites WHERE ledger_id = ? AND code = ?')
    .bind(ledger.id, inviteCode)
    .first<{ used_at: string | null }>();
  if (!inviteRow) {
    return httpError(c, 404, 'Invite not found');
  }
  if (inviteRow.used_at !== null) {
    return httpError(c, 409, 'Invite already used');
  }

  await db
    .prepare(
      `UPDATE ledger_invites SET expires_at = ?
       WHERE ledger_id = ? AND code = ? AND used_at IS NULL`
    )
    .bind(nowUtc(), ledger.id, inviteCode)
    .run();
  incMetric('beecount_shared_ledger_invites_revoked_total');

  return new Response(null, { status: 204 });
});

// ===========================================================================
// POST /workspace/invites/:code/preview - 预览邀请详情（公开端点）
// ===========================================================================

workspaceLedgerRouter.post('/invites/:code/preview', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const limited = await enforceInviteRateLimit(c, userId, 'preview');
  if (limited) return limited;
  const inviteCode = normalizeInviteCode(c.req.param('code'));
  if (!isValidInviteCodeFormat(inviteCode)) {
    await recordInviteFailure(c, userId, 'preview');
    return httpError(c, 404, 'Invalid or expired invite');
  }

  const invite = await db
    .prepare(
      `SELECT li.code, li.target_role, li.expires_at, li.used_at, li.invited_by,
              l.external_id, l.name as ledger_name, l.currency,
              u.email as inviter_email,
              p.display_name as inviter_display_name
       FROM ledger_invites li
       JOIN ledgers l ON li.ledger_id = l.id
       LEFT JOIN users u ON li.invited_by = u.id
       LEFT JOIN user_profiles p ON p.user_id = li.invited_by
       WHERE li.code = ?`
    )
    .bind(inviteCode)
    .first<{
      id: string;
      code: string;
      target_role: string;
      expires_at: string;
      used_at: string | null;
      invited_by: string;
      external_id: string;
      ledger_name: string | null;
      currency: string | null;
      inviter_email: string | null;
      inviter_display_name: string | null;
    }>();

  if (!invite || invite.used_at || new Date(invite.expires_at).getTime() <= Date.now()) {
    await recordInviteFailure(c, userId, 'preview');
    return httpError(c, 404, 'Invalid or expired invite');
  }

  return c.json({
    code: invite.code,
    target_role: invite.target_role,
    ledger_external_id: invite.external_id,
    ledger_name: invite.ledger_name,
    ledger_currency: invite.currency || 'CNY',
    invited_by_display: invite.inviter_display_name
      || (invite.inviter_email ? invite.inviter_email.split('@')[0] : '')
      || 'Unknown',
    expires_at: toPythonUtcIso(invite.expires_at),
  });
});

// ===========================================================================
// POST /workspace/ledgers/join - 通过邀请码加入账本
// ===========================================================================


// ===========================================================================
// POST /workspace/invites/:code/accept - 前端加入共享账本（别名）
// ===========================================================================

workspaceLedgerRouter.post('/invites/:code/accept', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const limited = await enforceInviteRateLimit(c, userId, 'accept');
  if (limited) return limited;
  const inviteCode = normalizeInviteCode(c.req.param('code'));
  if (!isValidInviteCodeFormat(inviteCode)) {
    await recordInviteFailure(c, userId, 'accept');
    return httpError(c, 404, 'Invalid or expired invite');
  }

  const invite = await db
    .prepare(
      `SELECT li.ledger_id, li.code, li.target_role, li.expires_at, li.used_at, li.invited_by,
              l.external_id, l.name as ledger_name, l.user_id as owner_user_id
       FROM ledger_invites li
       JOIN ledgers l ON li.ledger_id = l.id
       WHERE li.code = ?`
    )
    .bind(inviteCode)
    .first<{
      id: string;
      ledger_id: string;
      code: string;
      target_role: string;
      expires_at: string;
      used_at: string | null;
      invited_by: string;
      external_id: string;
      ledger_name: string | null;
      owner_user_id: string;
    }>();

  if (!invite || invite.used_at || new Date(invite.expires_at).getTime() <= Date.now()) {
    await recordInviteFailure(c, userId, 'accept');
    return httpError(c, 404, 'Invalid or expired invite');
  }

  // 对齐上游 accept_invite：已是成员 → 409（不消耗邀请码），再校验自己邀请
  const existingMember = await db
    .prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
    .bind(invite.ledger_id, userId)
    .first();
  if (existingMember) {
    return httpError(c, 409, 'Already a member of this ledger');
  }
  if (invite.invited_by === userId) {
    return httpError(c, 409, 'Cannot accept your own invite');
  }

  // 对齐原版 accept_invite：成员上限（_MEMBER_LIMIT=5）与目标角色校验
  const memberCount = await db
    .prepare('SELECT COUNT(*) as cnt FROM ledger_members WHERE ledger_id = ?')
    .bind(invite.ledger_id)
    .first<{ cnt: number }>();
  if ((memberCount?.cnt ?? 0) >= 5) {
    return httpError(c, 409, 'Ledger has reached the 5-member limit');
  }
  if (invite.target_role !== 'editor') {
    return httpError(c, 409, `Unsupported invite role: ${invite.target_role}`);
  }

  // 消费邀请 + 写入成员同一批原子执行；先条件更新邀请行，再用 used_at/used_by
  // 守卫插入成员（对齐上游 with_for_update + 单 commit 的原子语义）。
  const acceptedAt = nowUtc();
  // 条件更新作为消费守卫：并发接受时只有一个请求能拿到 changes=1。
  const consumeResult = await db
    .prepare('UPDATE ledger_invites SET used_at = ?, used_by = ? WHERE code = ? AND used_at IS NULL')
    .bind(acceptedAt, userId, invite.code)
    .run();
  const inviteUpdated = Number((consumeResult as any)?.meta?.changes ?? 0);
  if (inviteUpdated === 0) {
    await recordInviteFailure(c, userId, 'accept');
    return httpError(c, 404, 'Invalid or expired invite');
  }
  try {
    await db
      .prepare('INSERT INTO ledger_members (ledger_id, user_id, role, invited_by, joined_at) VALUES (?, ?, ?, ?, ?)')
      .bind(invite.ledger_id, userId, invite.target_role, invite.invited_by, acceptedAt)
      .run();
  } catch (err) {
    if ((err as Error).message?.includes('UNIQUE')) {
      // 恢复邀请码，避免成员写入失败时把一次性邀请白白消耗
      try {
        await db.prepare('UPDATE ledger_invites SET used_at = NULL, used_by = NULL WHERE code = ? AND used_by = ?')
          .bind(invite.code, userId).run();
      } catch { /* best-effort */ }
      return httpError(c, 409, 'Already a member of this ledger');
    }
    throw err;
  }

  const updatedCount = await db.prepare('SELECT COUNT(*) as cnt FROM ledger_members WHERE ledger_id = ?').bind(invite.ledger_id).first<{ cnt: number }>();
  const ledgerInfo = await db.prepare('SELECT currency FROM ledgers WHERE id = ?').bind(invite.ledger_id).first<{ currency: string }>();
  incMetric('beecount_shared_ledger_invites_accepted_total');

  // WS 广播 member_change（对齐上游 joined payload）
  try {
    const selfInfo = await db
      .prepare('SELECT u.email, p.display_name FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = ?')
      .bind(userId)
      .first<{ email: string | null; display_name: string | null }>();
    const displayName = selfInfo?.display_name
      || (selfInfo?.email ? selfInfo.email.split('@')[0] : '')
      || 'Unknown';
    const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?').bind(invite.ledger_id).all<{ user_id: string }>();
    const memberPayload = {
      type: 'member_change',
      ledgerId: invite.external_id,
      changeType: 'joined',
      userId,
      displayName,
      role: invite.target_role,
    };
    const { getWsManager } = await import('../lib/ws-manager');
    for (const m of members.results) {
      await getWsManager().broadcastToUser(m.user_id, memberPayload);
      try {
        const doId = c.env.BEECOUNT_DO.idFromName(`ws-${m.user_id}`);
        const doStub = c.env.BEECOUNT_DO.get(doId);
        await doStub.fetch(new Request('https://dummy/broadcast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: JSON.stringify(memberPayload) }),
        }));
      } catch { /* DO best-effort */ }
    }
  } catch {}

  return c.json({
    ledger_external_id: invite.external_id,
    ledger_name: invite.ledger_name,
    ledger_currency: ledgerInfo?.currency || 'CNY',
    role: invite.target_role,
    member_count: (updatedCount?.cnt ?? 0),
  });
});

// ===========================================================================
// GET /workspace/ledgers/:id/members - 列出成员
// ===========================================================================

workspaceLedgerRouter.get('/ledgers/:id/members', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');

  // is_shared 由成员表派生：owner 或任一成员可访问（修复双来源不一致）
  const ledger = await db
    .prepare(
      `SELECT l.id, l.user_id FROM ledgers l
       JOIN ledger_members lm ON lm.ledger_id = l.id
       WHERE l.external_id = ? AND lm.user_id = ?`
    )
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string }>();

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  const members = await db
    .prepare(`
      SELECT lm.user_id, lm.role, lm.joined_at, lm.invited_by, u.email,
             p.display_name, p.avatar_file_id, p.avatar_version
      FROM ledger_members lm
      LEFT JOIN users u ON lm.user_id = u.id
      LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE lm.ledger_id = ?
      ORDER BY lm.joined_at ASC
    `)
    .bind(ledger.id)
    .all<{ user_id: string; role: string; joined_at: string | null; invited_by: string | null; email: string | null; display_name: string | null; avatar_file_id: string | null; avatar_version: number | null }>();

  // 对齐上游 MemberOut:补齐 display_name/invited_by_user_id/is_self/avatar_*
  return c.json(members.results.map((m) => ({
    user_id: m.user_id,
    email: m.email ?? '',
    display_name: m.display_name,
    role: m.role,
    joined_at: formatJoinedAt(m.joined_at),
    invited_by_user_id: m.invited_by,
    is_self: m.user_id === userId,
    avatar_url: m.avatar_file_id ? `${resolveApiPrefix(c.env.API_PREFIX)}/profile/avatar/${m.user_id}?v=${m.avatar_version ?? 0}` : null,
    avatar_version: m.avatar_version ?? 0,
  })));
});

/** 对齐上游 _utc_iso：naive 时间按 UTC 解释，输出 +00:00（微秒非 0 保留 6 位）。 */
function formatJoinedAt(value: string | null | undefined): string | null {
  if (!value) return null;
  const converted = toPythonUtcIso(String(value));
  return converted === undefined ? null : converted;
}

/** 取单个成员并水合成上游 MemberOut（9 字段），用于 change-role / transfer 响应对齐。 */
async function hydrateMember(
  db: D1Database, ledgerId: string, userId: string, callerUserId: string, apiPrefix: string,
): Promise<Record<string, unknown> | null> {
  const row = await db.prepare(
    `SELECT lm.user_id, lm.role, lm.joined_at, lm.invited_by, u.email,
            up.display_name, up.avatar_file_id, up.avatar_version
     FROM ledger_members lm
     LEFT JOIN users u ON u.id = lm.user_id
     LEFT JOIN user_profiles up ON up.user_id = u.id
     WHERE lm.ledger_id = ? AND lm.user_id = ?`
  ).bind(ledgerId, userId).first<{
    user_id: string; role: string; joined_at: string | null; invited_by: string | null;
    email: string | null; display_name: string | null; avatar_file_id: string | null; avatar_version: number | null;
  }>();
  if (!row) return null;
  return {
    user_id: row.user_id,
    role: row.role,
    email: row.email ?? '',
    display_name: row.display_name ?? null,
    joined_at: formatJoinedAt(row.joined_at),
    invited_by_user_id: row.invited_by ?? null,
    is_self: row.user_id === callerUserId,
    avatar_url: row.avatar_file_id ? `${apiPrefix}/profile/avatar/${row.user_id}?v=${row.avatar_version ?? 0}` : null,
    avatar_version: row.avatar_version ?? 0,
  };
}

// ===========================================================================
// PATCH /workspace/ledgers/:id/members/:memberUserId - 修改成员角色（仅 Owner）
// 对齐原版 Phase 1：只允许 editor → editor（no-op 写回），owner 切换走 transfer，
// 不允许把成员改成 owner。变更后 WS 广播 member_change。
// ===========================================================================

const MemberRoleUpdateSchema = z.object({
  role: z.literal('editor'),
});

workspaceLedgerRouter.patch('/ledgers/:id/members/:memberUserId', apiValidator('json', MemberRoleUpdateSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');
  const memberUserId = c.req.param('memberUserId');
  const req = c.req.valid('json');

  const ledger = await db
    .prepare(`SELECT l.id, l.user_id FROM ledgers l
      WHERE l.external_id = ? AND EXISTS (
        SELECT 1 FROM ledger_members lm
        WHERE lm.ledger_id = l.id AND lm.user_id = ? AND lm.role = 'owner'
      )`)
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string }>();

  if (!ledger || ledger.user_id !== userId) {
    return httpError(c, 404, 'Ledger not found');
  }

  if (memberUserId === userId) {
    return httpError(c, 409, 'Owner cannot change own role; use transfer endpoint');
  }

  const target = await db
    .prepare('SELECT user_id, role FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
    .bind(ledger.id, memberUserId)
    .first<{ user_id: string; role: string }>();
  if (!target) {
    return httpError(c, 404, 'Member not found');
  }

  // Phase 1 仅允许 editor → editor（no-op 写回），未来扩展角色体系
  if (req.role !== 'editor') {
    return httpError(c, 400, `Unsupported role: ${req.role}`);
  }
  await db.prepare('UPDATE ledger_members SET role = ? WHERE ledger_id = ? AND user_id = ?')
    .bind('editor', ledger.id, memberUserId).run();

  // WS 广播 member_change（角色变更）给账本所有成员
  try {
    const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?').bind(ledger.id).all<{ user_id: string }>();
    const allUserIds = new Set([userId, ...members.results.map(m => m.user_id)]);
    const payload = { type: 'member_change', ledgerId: ledgerExternalId, changeType: 'role_changed', userId: memberUserId, newRole: req.role };
    for (const uid of allUserIds) {
      try {
        const doId = c.env.BEECOUNT_DO.idFromName(`ws-${uid}`);
        const doStub = c.env.BEECOUNT_DO.get(doId);
        await doStub.fetch(new Request('https://dummy/broadcast', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: JSON.stringify(payload) }) }));
      } catch {}
      try {
        const { getWsManager } = await import('../lib/ws-manager');
        await getWsManager().broadcastToUser(uid, payload);
      } catch {}
    }
  } catch {}

  return c.json(await hydrateMember(db, ledger.id, memberUserId, userId, resolveApiPrefix(c.env.API_PREFIX)));
});

// ===========================================================================
// DELETE /workspace/ledgers/:id/members/:memberUserId - 移除成员（仅 Owner）
// ===========================================================================

workspaceLedgerRouter.delete('/ledgers/:id/members/:memberUserId', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');
  const memberUserId = c.req.param('memberUserId');

  const ledger = await db
    .prepare(
      `SELECT l.id, l.user_id, lm.role AS role FROM ledgers l
       JOIN ledger_members lm ON lm.ledger_id = l.id
       WHERE l.external_id = ? AND lm.user_id = ?
       LIMIT 1`
    )
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string; role: string }>();
  if (!ledger) return httpError(c, 404, 'Ledger not found');
  const callerRole = ledger.role;

  const target = await db
    .prepare('SELECT user_id, role FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
    .bind(ledger.id, memberUserId)
    .first<{ user_id: string; role: string }>();
  if (!target) return httpError(c, 404, 'Member not found');

  const isSelf = memberUserId === userId;
  if (!isSelf && callerRole !== 'owner') {
    return httpError(c, 404, 'Member not found');
  }
  if (target.role === 'owner') {
    return httpError(c, 409, 'Cannot remove owner; transfer ownership first');
  }

  const result = await db
    .prepare('DELETE FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
    .bind(ledger.id, memberUserId)
    .run();

  if (result.meta.changes === 0) {
    return httpError(c, 404, 'Member not found');
  }
  incLabeledMetric('beecount_shared_ledger_member_removed_total', {
    self_leave: isSelf ? 'true' : 'false',
  });

  // WS 广播 member_change（与原版 broadcast_to_ledger + extra_user_ids 对齐）
  try {
    const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?').bind(ledger.id).all<{ user_id: string }>();
    const allUserIds = new Set([userId, ...members.results.map(m => m.user_id), memberUserId]);
    const payload = { type: 'member_change', ledgerId: ledgerExternalId, changeType: 'removed', userId: memberUserId, isSelf };
    for (const uid of allUserIds) {
      try {
        const doId = c.env.BEECOUNT_DO.idFromName(`ws-${uid}`);
        const doStub = c.env.BEECOUNT_DO.get(doId);
        await doStub.fetch(new Request('https://dummy/broadcast', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: JSON.stringify(payload) }) }));
      } catch {}
      try {
        const { getWsManager } = await import('../lib/ws-manager');
        await getWsManager().broadcastToUser(uid, payload);
      } catch {}
    }
  } catch {}

  // 对齐原版：踢成员成功返回 204 No Content（前端 removeLedgerMember 只看 res.ok）
  return new Response(null, { status: 204 });
});

// ===========================================================================
// PATCH /workspace/ledgers/:id - 修改账本元数据（仅 Owner）
// ===========================================================================


// ===========================================================================
// GET /workspace/ledgers/:id/member-stats - 成员统计
// ===========================================================================

workspaceLedgerRouter.get('/ledgers/:id/member-stats', apiValidator('query', MemberStatsQuerySchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');
  const { scope, period, tz_offset_minutes } = c.req.valid('query');

  const ledger = await findLedgerForUser(db, ledgerExternalId, userId);
  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  // 计算日期范围（移植原版 _analytics_range + month_start_day 契约）
  const monthStartDay = Math.min(Math.max(ledger.month_start_day ?? 1, 1), 28);
  let startAt: string | null = null;
  let endAt: string | null = null;
  let normalizedPeriod: string | null = null;
  try {
    const range = analyticsRange(scope, period ?? null, tz_offset_minutes, monthStartDay);
    startAt = range.startAt;
    endAt = range.endAt;
    normalizedPeriod = range.normalizedPeriod;
  } catch (err) {
    if ((err as Error).message === 'Invalid analytics period') {
      return httpError(c, 400, 'Invalid analytics period');
    }
    throw err;
  }

  // 全成员名单（上游 list_ledger_members 只读 ledger_members）
  const memberRows = await db
    .prepare('SELECT user_id, role FROM ledger_members WHERE ledger_id = ?')
    .bind(ledger.id)
    .all<{ user_id: string; role: string }>();

  const roleByUid: Record<string, string> = {};
  const allUserIds = new Set<string>();
  for (const m of memberRows.results) {
    allUserIds.add(m.user_id);
    roleByUid[m.user_id] = m.role;
  }

  // 交易统计：按 created_by_user_id 聚合（不预先限制成员，已退成员有本期 tx 时标 removed）
  let dateFilter = '';
  const dateParams: string[] = [];
  if (startAt && endAt) {
    dateFilter = 'AND datetime(happened_at) >= datetime(?) AND datetime(happened_at) < datetime(?)';
    dateParams.push(startAt, endAt);
  }
  const txRows = await db
    .prepare(
      `SELECT created_by_user_id, tx_type, COALESCE(native_amount, amount) as effective_amount
       FROM read_tx_projection
       WHERE ledger_id = ? AND created_by_user_id IS NOT NULL
         AND tx_type IN ('income', 'expense')
         AND exclude_from_stats = 0
         ${dateFilter}`
    )
    .bind(ledger.id, ...dateParams)
    .all<{ created_by_user_id: string | null; tx_type: string; effective_amount: number }>();

  const stats: Record<string, { income: number; expense: number; tx_count: number }> = {};
  for (const tx of txRows.results) {
    if (!tx.created_by_user_id) continue;
    allUserIds.add(tx.created_by_user_id);
    if (!stats[tx.created_by_user_id]) {
      stats[tx.created_by_user_id] = { income: 0, expense: 0, tx_count: 0 };
    }
    const st = stats[tx.created_by_user_id];
    st.tx_count += 1;
    if (tx.tx_type === 'income') st.income += tx.effective_amount;
    else if (tx.tx_type === 'expense') st.expense += tx.effective_amount;
  }

  // 查询用户信息
  const uidList = [...allUserIds];
  const userInfo: Record<string, { email: string | null; display_name: string | null; avatar_file_id: string | null; avatar_version: number }> = {};
  if (uidList.length > 0) {
    const placeholders = uidList.map(() => '?').join(',');
    const users = await db
      .prepare(`SELECT u.id, u.email, p.display_name, p.avatar_file_id, p.avatar_version
                FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
                WHERE u.id IN (${placeholders})`)
      .bind(...uidList)
      .all<{ id: string; email: string | null; display_name: string | null; avatar_file_id: string | null; avatar_version: number }>();
    for (const u of users.results) {
      userInfo[u.id] = { email: u.email, display_name: u.display_name, avatar_file_id: u.avatar_file_id, avatar_version: u.avatar_version || 0 };
    }
  }

  // 构建响应（与原版对齐）
  const items = uidList.map((uid) => {
    const info = userInfo[uid] || { email: null, display_name: null, avatar_file_id: null, avatar_version: 0 };
    const st = stats[uid] || { income: 0, expense: 0, tx_count: 0 };
    return {
      user_id: uid,
      email: info.email,
      display_name: info.display_name,
      avatar_url: info.avatar_file_id ? `${resolveApiPrefix(c.env.API_PREFIX)}/profile/avatar/${uid}?v=${info.avatar_version}` : null,
      avatar_version: info.avatar_file_id ? info.avatar_version : 0,
      role: roleByUid[uid] || 'removed',
      income_total: st.income,
      expense_total: st.expense,
      tx_count: st.tx_count,
    };
  });

  // 排序：支出降序、收入降序、笔数降序、user_id 兜底
  items.sort((a, b) => b.expense_total - a.expense_total || b.income_total - a.income_total || b.tx_count - a.tx_count || pyStrCmp(a.user_id, b.user_id));

  return c.json({
    ledger_id: ledgerExternalId,
    ledger_currency: ledger.currency || 'CNY',
    scope,
    period: normalizedPeriod,
    start_at: startAt ? toPydanticUtcIso(startAt) : null,
    end_at: endAt ? toPydanticUtcIso(endAt) : null,
    items,
  });
});

// ===========================================================================
// GET /workspace/ledgers/:id/shared-resources - 共享资源
// ===========================================================================

workspaceLedgerRouter.get('/ledgers/:id/shared-resources', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');

  const ledger = await db
    .prepare(
      `SELECT l.id, l.user_id, lm.role AS role FROM ledgers l
       JOIN ledger_members lm ON lm.ledger_id = l.id
       WHERE l.external_id = ? AND lm.user_id = ?
       LIMIT 1`
    )
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string; role?: string }>();

  if (!ledger) {
    // 对齐上游:不存在或非成员统一 404(不泄露账本存在性)
    return httpError(c, 404, 'Ledger not found');
  }

  const ownerId = ledger.user_id;
  const isOwner = ledger.user_id === userId || ledger.role === 'owner';

  const ownerCategories = await db
    .prepare(
      `SELECT sync_id, name, kind, level, sort_order, icon, icon_type,
              icon_cloud_file_id, icon_cloud_sha256, parent_name, parent_sync_id
       FROM user_category_projection
       WHERE user_id = ?
       ORDER BY sort_order ASC NULLS LAST`
    )
    .bind(ownerId)
    .all<{ sync_id: string; name: string | null; kind: string | null; level: number | null; sort_order: number | null; icon: string | null; icon_type: string | null; icon_cloud_file_id: string | null; icon_cloud_sha256: string | null; parent_name: string | null; parent_sync_id: string | null }>();

  const ownerAccounts = await db
    .prepare(
      `SELECT sync_id, name, account_type, currency, initial_balance, note,
              credit_limit, billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four,
              hidden, exclude_from_total
       FROM user_account_projection
       WHERE user_id = ?`
    )
    .bind(ownerId)
    .all<{ sync_id: string; name: string | null; account_type: string | null; currency: string | null; initial_balance: number | null; note: string | null; credit_limit: number | null; billing_day: number | null; payment_due_day: number | null; bank_name: string | null; card_last_four: string | null; hidden: number | null; exclude_from_total: number | null }>();

  const ownerTags = await db
    .prepare(
      `SELECT sync_id, name, color
       FROM user_tag_projection
       WHERE user_id = ?`
    )
    .bind(ownerId)
    .all<{ sync_id: string; name: string | null; color: string | null }>();

  return c.json({
    owner_user_id: ownerId,
    categories: ownerCategories.results.map((cat) => ({
      sync_id: cat.sync_id,
      name: cat.name,
      kind: cat.kind,
      level: cat.level,
      sort_order: cat.sort_order,
      icon: cat.icon,
      icon_type: cat.icon_type,
      icon_cloud_file_id: cat.icon_cloud_file_id,
      icon_cloud_sha256: cat.icon_cloud_sha256,
      parent_name: cat.parent_name,
      parent_sync_id: cat.parent_sync_id,
    })),
    accounts: ownerAccounts.results.map((acct) => ({
      sync_id: acct.sync_id,
      name: acct.name,
      account_type: acct.account_type,
      currency: acct.currency,
      initial_balance: isOwner ? acct.initial_balance : 0.0,
      note: acct.note,
      credit_limit: acct.credit_limit,
      billing_day: acct.billing_day,
      payment_due_day: acct.payment_due_day,
      billing_day_rule: (acct as Record<string, unknown>).billing_day_rule ?? null,
      bank_name: acct.bank_name,
      card_last_four: acct.card_last_four,
      hidden: Boolean(acct.hidden),
      exclude_from_total: Boolean(acct.exclude_from_total),
    })),
    tags: ownerTags.results.map((tag) => ({
      sync_id: tag.sync_id,
      name: tag.name,
      color: tag.color,
    })),
  });
});

// ===========================================================================
// POST /workspace/ledgers/:id/transfer - 转让 Owner
// ===========================================================================

workspaceLedgerRouter.post('/ledgers/:id/transfer', apiValidator('json', TransferSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('id');
  const req = c.req.valid('json');

  const ledger = await db
    .prepare(`SELECT l.id, l.user_id FROM ledgers l
      WHERE l.external_id = ? AND EXISTS (
        SELECT 1 FROM ledger_members lm
        WHERE lm.ledger_id = l.id AND lm.user_id = ? AND lm.role = 'owner'
      )`)
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string }>();

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  if (ledger.user_id !== userId) {
    return httpError(c, 404, 'Ledger not found');
  }

  const targetUserId = req.new_owner_user_id.trim();
  if (!targetUserId) {
    return httpError(c, 400, 'new_owner_user_id is required');
  }
  if (targetUserId === userId) {
    return httpError(c, 409, 'Target is already the owner');
  }

  const targetMember = await db
    .prepare('SELECT user_id, role FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
    .bind(ledger.id, targetUserId)
    .first<{ user_id: string; role: string }>();

  if (!targetMember) {
    return httpError(c, 404, 'Target user is not a member of this ledger');
  }

  // 单事务双更新（对齐上游 transfer_ownership）：原 owner(u1) → editor，目标(u2) → owner。
  // 不删除成员、不改动 ledger_members 行的存在性，仅翻转两个角色；ledger.user_id 同步为新 owner。
  const currentOwnerRow = await db
    .prepare("SELECT user_id FROM ledger_members WHERE ledger_id = ? AND user_id = ? AND role = 'owner'")
    .bind(ledger.id, userId)
    .first<{ user_id: string }>();
  if (!currentOwnerRow) {
    return httpError(c, 500, 'Owner row missing');
  }

  await db.batch([
    db.prepare('UPDATE ledger_members SET role = ? WHERE ledger_id = ? AND user_id = ?')
      .bind('editor', ledger.id, userId),
    db.prepare('UPDATE ledger_members SET role = ? WHERE ledger_id = ? AND user_id = ?')
      .bind('owner', ledger.id, targetUserId),
    db.prepare('UPDATE ledgers SET user_id = ? WHERE id = ?')
      .bind(targetUserId, ledger.id),
  ]);

  const ownerCount = await db
    .prepare("SELECT COUNT(*) AS cnt FROM ledger_members WHERE ledger_id = ? AND role = 'owner'")
    .bind(ledger.id)
    .first<{ cnt: number }>();
  if (Number(ownerCount?.cnt ?? 0) !== 1) {
    return httpError(c, 500, 'Invariant violated: ledger must have exactly one owner');
  }

  // WS 广播双 role_changed（与原版对齐）
  try {
    const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?').bind(ledger.id).all<{ user_id: string }>();
    const allUserIds = new Set([userId, ...members.results.map(m => m.user_id)]);
    const events = [
      { type: 'member_change', ledgerId: ledgerExternalId, changeType: 'role_changed', userId: targetUserId, newRole: 'owner' },
      { type: 'member_change', ledgerId: ledgerExternalId, changeType: 'role_changed', userId: userId, newRole: 'editor' },
    ];
    for (const uid of allUserIds) {
      for (const payload of events) {
        try {
          const doId = c.env.BEECOUNT_DO.idFromName(`ws-${uid}`);
          const doStub = c.env.BEECOUNT_DO.get(doId);
          await doStub.fetch(new Request('https://dummy/broadcast', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: JSON.stringify(payload) }) }));
        } catch {}
        try {
          const { getWsManager } = await import('../lib/ws-manager');
          await getWsManager().broadcastToUser(uid, payload);
        } catch {}
      }
    }
  } catch {}

  const memberRows = await db
    .prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ? ORDER BY joined_at ASC')
    .bind(ledger.id)
    .all<{ user_id: string }>();
  const members = [];
  for (const m of memberRows.results) {
    const h = await hydrateMember(db, ledger.id, m.user_id, userId, resolveApiPrefix(c.env.API_PREFIX));
    if (h) members.push(h);
  }
  return c.json(members);
});

// ===========================================================================
// GET /read/workspace/net-worth-history - 净资产历史
// ===========================================================================

workspaceRouter.get('/net-worth-history', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerId = c.req.query('ledger_id') ?? null;
  const tzParsed = parseQueryInt(c, 'tz_offset_minutes', 0, -720, 840);
  if (tzParsed instanceof Response) return tzParsed;
  const tzOffsetMinutes = tzParsed;

  const rawLedgers = await db
    .prepare(`SELECT DISTINCT l.id, l.external_id, l.currency, l.user_id FROM ledgers l
      JOIN ledger_members lm ON l.id = lm.ledger_id
      WHERE lm.user_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM sync_changes sc
          WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot'
            AND sc.action = 'delete'
            AND sc.change_id = (SELECT MAX(sc2.change_id) FROM sync_changes sc2
                                WHERE sc2.ledger_id = l.id AND sc2.entity_type = 'ledger_snapshot')
        )${ledgerId ? ' AND l.external_id = ?' : ''}`)
    .bind(userId, ...(ledgerId ? [ledgerId] : []))
    .all<{ id: string; external_id: string; currency: string; user_id?: string }>();
  const ledgers = {
    results: ledgerId
      ? rawLedgers.results
      : rawLedgers.results.filter((l) => String(l.user_id ?? userId) === userId),
  };

  const ledgerInternalIds = ledgers.results.map(l => l.id);
  if (ledgerInternalIds.length === 0) {
    return c.json({ series: [], multi_currency: false });
  }

  const accounts = await db
    .prepare(`SELECT sync_id, initial_balance, currency, account_type FROM user_account_projection
      WHERE user_id = ? AND exclude_from_total = 0`)
    .bind(userId)
    .all<{ sync_id: string; initial_balance: number | null; currency: string | null; account_type: string | null }>();

  const initByAcc: Record<string, number> = {};
  const isLiab: Record<string, boolean> = {};
  const accCurrency: Record<string, string> = {};
  for (const a of accounts.results) {
    initByAcc[a.sync_id] = Number(a.initial_balance ?? 0);
    isLiab[a.sync_id] = a.account_type === 'credit_card' || a.account_type === 'loan';
    accCurrency[a.sync_id] = String(a.currency || 'CNY').trim().toUpperCase() || 'CNY';
  }
  const currencies = new Set(Object.values(accCurrency));
  const multiCurrency = currencies.size > 1;

  const profile = await db.prepare('SELECT primary_currency FROM user_profiles WHERE user_id = ?')
    .bind(userId).first<{ primary_currency: string | null }>();
  let base = String(profile?.primary_currency || '').trim().toUpperCase();
  if (!base && currencies.size === 1) base = [...currencies][0];

  const ratesToBase: Record<string, number> = {};
  if (base) {
    ratesToBase[base] = 1.0;
    const cache = await db.prepare('SELECT payload_json FROM exchange_rate_cache WHERE base_currency = ?')
      .bind(base).first<{ payload_json: unknown }>();
    if (cache?.payload_json) {
      try {
        let payload: any = cache.payload_json;
        if (typeof payload === 'string') payload = JSON.parse(payload);
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          for (const [q, x] of Object.entries(payload)) {
            const xf = Number(x);
            if (Number.isFinite(xf) && xf > 0) ratesToBase[String(q).toUpperCase()] = 1.0 / xf;
          }
        }
      } catch { /* ignore */ }
    }
    const overrides = await db.prepare(
      'SELECT quote_currency, rate FROM user_exchange_rate_projection WHERE user_id = ? AND base_currency = ?'
    ).bind(userId, base).all<{ quote_currency: string | null; rate: string | null }>();
    for (const ov of overrides.results) {
      const r = Number.parseFloat(String(ov.rate ?? ''));
      if (Number.isFinite(r) && r > 0) {
        ratesToBase[String(ov.quote_currency || '').toUpperCase()] = r;
      }
    }
  }

  const placeholders = ledgerInternalIds.map(() => '?').join(',');
  const txs = await db.prepare(
    `SELECT tx_type, amount, happened_at, account_sync_id, from_account_sync_id, to_account_sync_id
     FROM read_tx_projection WHERE ledger_id IN (${placeholders})
     ORDER BY happened_at ASC`
  ).bind(...ledgerInternalIds).all<{
    tx_type: string; amount: number | null; happened_at: string | null;
    account_sync_id: string | null; from_account_sync_id: string | null; to_account_sync_id: string | null;
  }>();

  const bal: Record<string, number> = { ...initByAcc };
  const applyTx = (
    txType: string, amt: number, acc: string | null, fromAcc: string | null, toAcc: string | null,
  ): void => {
    if (txType === 'income' && acc && acc in bal) bal[acc] += amt;
    else if (txType === 'expense' && acc && acc in bal) bal[acc] -= amt;
    else if (txType === 'transfer') {
      const fa = fromAcc || acc;
      if (fa && fa in bal) bal[fa] -= amt;
      if (toAcc && toAcc in bal) bal[toAcc] += amt;
    }
  };
  const netValues = (): { assets: number; liabilities: number } => {
    let assets = 0;
    let liabilities = 0;
    for (const [k, v] of Object.entries(bal)) {
      const rate = ratesToBase[accCurrency[k] ?? base];
      if (rate === undefined) continue;
      const vb = v * rate;
      if (isLiab[k] && vb <= 0) liabilities += vb;
      else assets += vb;
    }
    return { assets, liabilities };
  };

  const series: Array<{ bucket: string; net_worth: number; assets: number; liabilities: number }> = [];
  let lastBucket: string | null = null;
  const bucketFor = (ms: number): string => {
    const d = new Date(ms + tzOffsetMinutes * 60000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  for (const tx of txs.results) {
    if (tx.happened_at === null || tx.happened_at === undefined) continue;
    const ms = parseUtcMs(tx.happened_at);
    if (ms === null) continue;
    const bucket = bucketFor(ms);
    if (lastBucket !== null && bucket !== lastBucket) {
      const { assets, liabilities } = netValues();
      series.push({ bucket: lastBucket, net_worth: assets + liabilities, assets, liabilities });
    }
    applyTx(tx.tx_type, Number(tx.amount ?? 0), tx.account_sync_id, tx.from_account_sync_id, tx.to_account_sync_id);
    lastBucket = bucket;
  }
  if (lastBucket !== null) {
    const { assets, liabilities } = netValues();
    series.push({ bucket: lastBucket, net_worth: assets + liabilities, assets, liabilities });
  }
  if (series.length === 0 && Object.keys(initByAcc).length > 0) {
    const now = new Date();
    const bucket = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const { assets, liabilities } = netValues();
    series.push({ bucket, net_worth: assets + liabilities, assets, liabilities });
  }

  // 稀疏序列补全为连续月序列（存量口径：缺月沿用上月末值）
  if (series.length > 0) {
    const sparse = new Map(series.map(x => [x.bucket, x]));
    const filled: typeof series = [];
    const firstYm = series[0].bucket;
    const nowLocal = new Date(Date.now() + tzOffsetMinutes * 60000);
    const nowYm = `${nowLocal.getUTCFullYear()}-${String(nowLocal.getUTCMonth() + 1).padStart(2, '0')}`;
    const endYm = series[series.length - 1].bucket > nowYm ? series[series.length - 1].bucket : nowYm;
    const [sy, sm] = firstYm.split('-').map(Number);
    const [ey, em] = endYm.split('-').map(Number);
    let y = sy;
    let m = sm;
    let prev: typeof series[number] | null = null;
    while (y < ey || (y === ey && m <= em)) {
      const ym = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
      const hit = sparse.get(ym);
      if (hit) {
        prev = hit;
        filled.push(hit);
      } else if (prev) {
        filled.push({
          bucket: ym, net_worth: prev.net_worth,
          assets: prev.assets, liabilities: prev.liabilities,
        });
      }
      m++;
      if (m > 12) { m = 1; y++; }
    }
    series.splice(0, series.length, ...filled);
  }

  return c.json({ series, multi_currency: multiCurrency });
});

export { workspaceLedgerRouter };
export default workspaceRouter;
