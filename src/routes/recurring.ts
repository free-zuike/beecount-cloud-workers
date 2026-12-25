/**
 * 周期规则 REST 路由（对齐上游 1.10.1+ routers/recurring.py，#148）。
 *
 * 挂载在 /api/v1 根下（与上游 app.include_router(recurring.router, prefix=api_prefix) 一致，
 * 路由自带 /ledgers/{ledger_id}/recurring-rules 前缀）：
 * - GET  /api/v1/ledgers/:ledgerId/recurring-rules       — 列表（含 next_local/can_edit）
 * - POST /api/v1/ledgers/:ledgerId/recurring-rules       — 创建/更新/暂停/恢复/删除（含迁移交接）
 */

import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { apiValidator } from '../lib/api-validator';
import { z } from 'zod';
import { httpError } from '../lib/http-error';
import { ValueError } from '../lib/value-error';
import { isValidPydanticDateString } from '../lib/datetime';

import { requireAnyScopes } from '../middleware/scope';
import { lastImportedDates } from '../services/recurring-handoff';
import { changeRecurringRule, type RecurringRule } from '../mcp/rule-tools';
import { recordOut } from '../mcp/workflow-tools';
import type { McpContext } from '../mcp/types';

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
};

type Variables = {
  userId: string;
  scopes?: string[];
};

const recurringRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

function mcpContext(c: { env: { DB: D1Database; JWT_SECRET: string }; get(key: string): unknown }): McpContext {
  return {
    db: c.env.DB,
    userId: c.get('userId') as string,
    jwtSecret: c.env.JWT_SECRET,
    baseUrl: '',
    scopes: (c.get('scopes') as string[]) ?? [],
  } as McpContext;
}

const LocalOccurrenceSchema = z.object({
  sync_id: z.string().min(1).max(255),
  date: z.string().refine(isValidPydanticDateString, 'Input should be a valid date'),
});

const PydanticStrictBool = z.preprocess((v) => {
  if (v === null || v === undefined || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (v === 0) return false;
    if (v === 1) return true;
    return v;
  }
  if (typeof v === 'string') {
    const t = v.toLowerCase();
    if (['true', '1', 'yes', 'y', 'on', 't'].includes(t)) return true;
    if (['false', '0', 'no', 'n', 'off', 'f'].includes(t)) return false;
  }
  return v;
}, z.boolean());

const PydanticFloatNumber = z.preprocess((v) => {
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return Number(t);
  }
  return v;
}, z.number().finite());

const PydanticIntNumber = z.preprocess((v) => {
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^[+-]?\d+$/.test(t)) return Number(t);
    const m = /^([+-]?\d+)\.0+$/.exec(t);
    if (m) return Number(m[1]);
  }
  return v;
}, z.number().int());

const RecurringTxItemSchema = z.object({
  amount: PydanticFloatNumber.refine((v) => v > 0 && !Number.isNaN(v), 'Input should be greater than 0'),
  tx_type: z.enum(['expense', 'income', 'transfer']).default('expense'),
  happened_at: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  account: z.string().nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  tag_ids: z.array(z.string()).nullable().optional(),
  currency: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  account_id: z.string().nullable().optional(),
  from_account_id: z.string().nullable().optional(),
  to_account_id: z.string().nullable().optional(),
  from_account: z.string().nullable().optional(),
  to_account: z.string().nullable().optional(),
  native_amount: z.union([
    PydanticFloatNumber.refine((v) => v > 0, 'Input should be greater than 0'),
    z.null(),
  ]).optional(),
  exclude_from_stats: PydanticStrictBool.default(false),
  exclude_from_budget: PydanticStrictBool.default(false),
  attachments: z.array(z.string()).nullable().optional(),
}).strict();

const RecurringDataSchema = z.object({
  name: z.string().min(1).max(255),
  transaction: RecurringTxItemSchema,
  frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
  interval: PydanticIntNumber.refine((v) => v >= 1 && v <= 365, 'Input should be between 1 and 365').default(1),
  starts_at: z.string(),
  time_zone: z.string(),
  day_of_month: PydanticIntNumber.refine((v) => v >= 1 && v <= 31, 'Input should be between 1 and 31').nullable().optional(),
  day_of_week: PydanticIntNumber.refine((v) => v >= 1 && v <= 7, 'Input should be between 1 and 7').nullable().optional(),
  month_of_year: PydanticIntNumber.refine((v) => v >= 1 && v <= 12, 'Input should be between 1 and 12').nullable().optional(),
  ends_at: z.string().nullable().optional(),
  enabled: PydanticStrictBool.default(true),
  allow_backfill: PydanticStrictBool.default(false),
  dst_policy: z.enum(['skip', 'first', 'second']).default('skip'),
}).strict();

const RuleChangeSchema = z.object({
  action: z.enum(['create', 'update', 'pause', 'resume', 'delete']),
  data: RecurringDataSchema.nullable().optional(),
  // 旧 MCP 写入的规则 ID 不是 UUID 格式 —— 上游 REST 路由也不校验 uuid，
  // 只要求非空；宽松为普通字符串
  record_id: z.string().uuid().nullable().optional(),
  expected_revision: PydanticIntNumber.refine((v) => v >= 1, 'Input should be greater than or equal to 1').nullable().optional(),
  client_id: z.string().uuid().nullable().optional(),
  confirm: PydanticStrictBool.default(false),
  migrate: PydanticStrictBool.default(false),
  automatic: PydanticStrictBool.default(false),
  consumed_through: z.string().refine(isValidPydanticDateString, 'Input should be a valid date').nullable().optional(),
  last_generated_date: z.string().refine(isValidPydanticDateString, 'Input should be a valid date').nullable().optional(),
  distinct: PydanticStrictBool.default(false),
  local_transactions: z.array(LocalOccurrenceSchema).max(50000).default([]),
  reviewed_mapping: z.string().nullable().optional(),
});

function envBool(value: unknown, defaultValue: boolean): boolean {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['false', '0', 'no', 'off', 'n', 'f'].includes(s)) return false;
  if (['true', '1', 'yes', 'on', 'y', 't'].includes(s)) return true;
  return defaultValue;
}

function parseUtcDate(raw: string): Date | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const normalized = hasTz ? trimmed.replace(' ', 'T') : `${trimmed.replace(' ', 'T')}Z`;
  const d = new Date(normalized);
  return isNaN(d.getTime()) ? null : d;
}

/** 对齐 Python datetime.astimezone(ZoneInfo(tz)).isoformat() 输出本地时间+偏移。 */
function isoInTimeZone(raw: string, tz: string): string | null {
  const d = parseUtcDate(raw);
  if (!d) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
    const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0');
    const y = get('year'), mo = get('month'), da = get('day');
    let h = get('hour');
    const mi = get('minute'), se = get('second');
    if (h === 24) h = 0;
    const localAsUtc = Date.UTC(y, mo - 1, da, h, mi, se, d.getUTCMilliseconds());
    const offsetMin = Math.round((localAsUtc - d.getTime()) / 60000);
    const sign = offsetMin >= 0 ? '+' : '-';
    const absMin = Math.abs(offsetMin);
    const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
    const offM = String(absMin % 60).padStart(2, '0');
    const pad = (n: number) => String(n).padStart(2, '0');
    const ms = d.getUTCMilliseconds();
    const frac = ms > 0 ? `.${String(ms).padStart(3, '0')}000` : '';
    return `${String(y).padStart(4, '0')}-${pad(mo)}-${pad(da)}T${pad(h)}:${pad(mi)}:${pad(se)}${frac}${sign}${offH}:${offM}`;
  } catch {
    return null;
  }
}

/** 错误消息 → HTTP 状态码（对齐上游 routers/recurring.py except ValueError 映射）。 */
function errorStatus(message: string): number {
  if (
    message.startsWith('REVISION_CONFLICT')
    || message.startsWith('SIMILAR_RULE')
    || message.startsWith('HISTORY_CONFLICT')
    || message.startsWith('Already synchronized copies')
  ) return 409;
  if (message === 'Record not found' || message === 'Ledger not found') return 404;
  if (message.startsWith('Only the schedule creator') || message.startsWith('Insufficient ledger role')) return 403;
  return 422;
}

/**
 * 上游 error_handling 信封由 lib/http-error 统一产出（HTTPException 包装为
 * {error:{code,message,request_id}, detail}）。前端 extractApiError 读
 * error.code / error.message —— 裸 {detail} 会被显示成 [INTERNAL_ERROR]。
 */

// ---------------------------------------------------------------------------
// GET /write/ledgers/:ledgerId/recurring-rules - 列表
// ---------------------------------------------------------------------------

recurringRouter.get('/ledgers/:ledgerId/recurring-rules', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read'], []);
  if (denied) return denied;

  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.param('ledgerId');

  const ledger = await db
    .prepare(
      `SELECT l.id, l.user_id, l.external_id FROM ledgers l
       JOIN ledger_members lm ON l.id = lm.ledger_id
       WHERE l.external_id = ? AND lm.user_id = ?`
    )
    .bind(ledgerExternalId, userId)
    .first<{ id: string; user_id: string; external_id: string }>();
  if (!ledger) return httpError(c, 404, 'Ledger not found');

  // 确定角色（owner/editor）
  const member = await db
    .prepare('SELECT role FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
    .bind(ledger.id, userId)
    .first<{ role: string }>();
  const role = member?.role ?? 'owner';
  const writableRoles = new Set(['owner', 'editor']);

  const rows = await db
    .prepare(
      `SELECT id, data_json, next_due_at, status, user_id, created_at, updated_at, revision FROM mcp_state_records
       WHERE ledger_id = ? AND kind = 'recurring_rule' AND status != 'deleted'
       ORDER BY created_at, id`
    )
    .bind(ledger.id)
    .all<{ id: string; data_json: string; next_due_at: string | null; status: string; user_id: string; created_at: string; updated_at: string | null; revision: number | null }>();

  // 对齐上游 last_imported_dates + last_generated_local_date + next_local
  const imported = await lastImportedDates(db, ledger.id);

  const env = c.env as Record<string, unknown>;
  const schedulerEnabled = envBool(env.MCP_RECURRING_ENABLED, true);
  const timeZone = String(env.SCHEDULER_TIMEZONE || env.CLOUD_TIMEZONE || env.TZ || 'UTC');

  const items = (rows.results ?? []).map((row) => {
    const out = recordOut(row as never);
    let data: Record<string, unknown> = {};
    try { data = JSON.parse(row.data_json) as Record<string, unknown>; } catch { /* ignore */ }
    const rule = (data.rule ?? {}) as Record<string, unknown>;

    const importedDate = imported[row.id] ?? null;
    const localDate = (data.last_local_generated_date as string | undefined) ?? importedDate;
    const lastDue = (data.last_due_at as string | undefined) ?? null;
    let lastGeneratedLocalDate: string | null = localDate;
    if (lastDue && rule.time_zone) {
      try {
        const cloudDate = new Date(lastDue).toLocaleDateString('sv-SE', { timeZone: rule.time_zone as string });
        lastGeneratedLocalDate = localDate && localDate >= cloudDate ? localDate : cloudDate;
      } catch { /* invalid date */ }
    }

    const nextLocal = row.next_due_at && rule.time_zone
      ? isoInTimeZone(row.next_due_at, String(rule.time_zone))
      : null;

    return {
      ...out,
      can_edit: writableRoles.has(role) && row.user_id === userId,
      last_generated_local_date: lastGeneratedLocalDate,
      next_local: nextLocal,
    };
  });

  return c.json({
    items,
    can_create: writableRoles.has(role),
    scheduler_enabled: schedulerEnabled,
    tag_ids_supported: true,
    time_zone: timeZone,
  });
});

// ---------------------------------------------------------------------------
// POST /write/ledgers/:ledgerId/recurring-rules - 变更规则
// ---------------------------------------------------------------------------

recurringRouter.post(
  '/ledgers/:ledgerId/recurring-rules',
  apiValidator('json', RuleChangeSchema),
  async (c) => {
    const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
    if (denied) return denied;

    const userId = c.get('userId');
    const args = c.req.valid('json');
    const ledgerExternalId = c.req.param('ledgerId');

    // 路由级参数校验（对齐上游 change_rule 前置检查）
    if (args.action === 'create' && !args.client_id) {
      return httpError(c, 422, 'client_id required');
    }
    if (args.action !== 'create' && !(args.record_id && args.expected_revision)) {
      return httpError(c, 422, 'record_id and expected_revision required');
    }
    if (args.migrate && ((args.action !== 'create' && args.action !== 'update') || !args.client_id)) {
      return httpError(c, 422, 'A migration requires a stable client_id');
    }

    const ctx = mcpContext(c);
    try {
      const result = await changeRecurringRule(ctx, {
        action: args.action,
        ledger_id: ledgerExternalId,
        data: (args.data ?? null) as RecurringRule | null,
        record_id: args.record_id ?? null,
        expected_revision: args.expected_revision ?? null,
        confirm: args.confirm,
        client_id: args.client_id ?? null,
        consumed_through: args.migrate ? (args.consumed_through ?? null) : null,
        last_generated_date: args.migrate ? (args.last_generated_date ?? null) : null,
        migration: args.migrate,
        automatic: args.automatic,
        distinct: args.distinct,
        local_transactions: args.migrate ? (args.local_transactions ?? []) : [],
        reviewed_mapping: args.reviewed_mapping ?? null,
      });
      if ((result as Record<string, unknown>).status === 'operation_pending') {
        return httpError(c, 409, 'OCCURRENCE_PENDING');
      }
      return c.json(result);
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      if (status) {
        return httpError(c, status as ContentfulStatusCode, err instanceof Error ? err.message : String(err));
      }
      if (err instanceof ValueError) {
        return httpError(c, errorStatus(err.message) as ContentfulStatusCode, err.message);
      }
      return httpError(c, 500, 'Internal server error');
    }
  }
);

export default recurringRouter;
