/**
 * MCP Server - Streamable HTTP 协议端点 /api/v1/mcp 的业务实现层。
 *
 * 传输 / 协议层见 src/mcp/transport.ts（对齐上游官方 Python MCP SDK 1.30.0 FastMCP）；
 * 工具目录 / 参数校验见 src/mcp/arg-model.ts。这里提供：工具执行（scope 检查 + 审计落库）、
 * 资源读取、write 路由自调用以及若干工具共用的账本 / 附件 / 时间解析辅助。
 */

import { Hono } from 'hono';
import type { Context, Handler } from 'hono';
import { serverLogger } from '../lib/logger';
import { randomUUID } from 'crypto';
import { createAccessToken } from '../auth';
import { uploadToStorage, r2ObjectExists } from '../lib/storage-adapter';
import { REGISTERED_TOOLS, getRegisteredTool } from '../mcp/registry';
import { ensureProductionBytesSource, attachmentBytes as fileAttachmentBytes } from '../mcp/file-tools';
import * as readTools from '../mcp/tools/read-tools';
import * as writeTools from '../mcp/tools/write-tools';
import type { McpContext } from '../mcp/types';
import { isPyFloat, isPyInt, isPyModel, pyFloat, pyRepr } from '../lib/py-repr';
import { withAiDraftFloats } from '../lib/ai-draft-floats';
import { MCP_TOOLS, type ToolCatalogEntry } from '../mcp/arg-model';
import {
  createMcpTransport, MCP_INSTRUCTIONS, SUPPORTED_PROTOCOL_VERSIONS, LATEST_PROTOCOL_VERSION, SERVER_INFO,
  type McpAuth, type McpHost,
} from '../mcp/transport';

function nowUtc(): string { return new Date().toISOString(); }

export {
  MCP_INSTRUCTIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  LATEST_PROTOCOL_VERSION,
  SERVER_INFO,
};

/** 最新协议版本（上游 LATEST_PROTOCOL_VERSION）。 */
export const PROTOCOL_VERSION = LATEST_PROTOCOL_VERSION;

// ===========================
// 工具定义：tools/list 目录来自 src/mcp/upstream-tools-catalog.json（上游 FastMCP 注册表导出）
// ===========================

export interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, boolean> }

/** server.py 里手写的 19 个基础工具（分发到 LEGACY_TOOLS / 内联实现） */
export const BASE_TOOL_NAMES = [
  'list_ledgers', 'get_active_ledger', 'list_transactions', 'get_transaction',
  'list_categories', 'list_accounts', 'list_tags', 'list_budgets', 'get_ledger_stats',
  'get_analytics_summary', 'search', 'upload_attachment', 'create_transaction',
  'create_transactions', 'update_transaction', 'delete_transaction', 'create_category',
  'update_budget', 'parse_and_create_from_text',
];

/** 基础工具里需要 mcp:write 的那几个（对齐上游 server.py 的 SCOPE_MCP_WRITE） */
export const BASE_WRITE_TOOLS = [
  'create_transaction', 'update_transaction', 'delete_transaction', 'create_category',
  'update_budget', 'create_transactions', 'parse_and_create_from_text', 'upload_attachment',
];

/** tools/list 的完整清单（与上游注册顺序一致） */
export const ALL_TOOL_DEFS: ToolDef[] = MCP_TOOLS as ToolCatalogEntry[] as unknown as ToolDef[];

export const TOOL_DEFS: ToolDef[] = ALL_TOOL_DEFS;
export const TOOL_NAMES: string[] = ALL_TOOL_DEFS.map((t) => t.name);

// 上游 _summarize_args 等价:args_summary 用 k=v、join ', ',跳过敏感字段
// (note/text/None),单字段 str 截 29 字符 + '…'(共 30),list/tuple → [n],
// dict → {...n},嵌套模型 → {fields:N}(N = model_fields_set),总长 ≤200(截 199 + '…');
// 其余按 Python repr(bool → True/False、float 带 .0);全跳过/空 → null。
export function summarizeArgs(args: Record<string, unknown> | undefined | null): string | null {
  if (!args) return null;
  // 对齐上游 _ARG_SKIP_FIELDS：note/text/content_base64/file_name 整字段跳过
  const SENSITIVE = new Set(['note', 'text', 'content_base64', 'file_name']);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (SENSITIVE.has(k)) continue;
    if (v === null || v === undefined) continue;
    let shown: string;
    if (typeof v === 'string') {
      shown = v.length <= 30 ? v : v.slice(0, 29) + '…';
    } else if (Array.isArray(v)) {
      shown = `[${v.length}]`;
    } else if (isPyModel(v)) {
      shown = `{fields:${v.fieldsSet.length}}`;
    } else if (typeof v === 'object' && !isPyInt(v) && !isPyFloat(v)) {
      shown = `{...${Object.keys(v).length}}`;
    } else {
      shown = pyRepr(v);
    }
    parts.push(`${k}=${shown}`);
  }
  if (parts.length === 0) return null;
  let out = parts.join(', ');
  if (out.length > 200) out = out.slice(0, 199) + '…';
  return out;
}

/**
 * 资源读取的审计落库（对齐上游 attachment_resource / export_resource 都走 _logged_call）。
 * 失败静默，不影响读取结果。
 */
async function logResourceRead(
  db: D1Database,
  meta: { userId: string; patId: string; patPrefix: string; patName: string; clientIp?: string | null },
  toolName: string,
  argsSummary: string | null,
  startedAt: number,
  error?: unknown,
): Promise<void> {
  const duration = Date.now() - startedAt;
  try {
    if (error) {
      await db.prepare(
        `INSERT INTO mcp_call_logs (user_id, pat_id, pat_prefix, pat_name, tool_name, status, error_message, args_summary, duration_ms, client_ip, called_at) VALUES (?, ?, ?, ?, ?, 'error', ?, ?, ?, ?, ?)`,
      ).bind(meta.userId, meta.patId, meta.patPrefix, meta.patName, toolName, summarizeError(error), argsSummary, duration, meta.clientIp ?? null, nowUtc()).run();
    } else {
      await db.prepare(
        `INSERT INTO mcp_call_logs (user_id, pat_id, pat_prefix, pat_name, tool_name, status, args_summary, duration_ms, client_ip, called_at) VALUES (?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?)`,
      ).bind(meta.userId, meta.patId, meta.patPrefix, meta.patName, toolName, argsSummary, duration, meta.clientIp ?? null, nowUtc()).run();
    }
  } catch (e) {
    serverLogger.error('src.routers.mcp', `Failed to log MCP resource read: ${(e as Error).message}`);
  }
}

/** 对齐上游 _write_call_log：错误记 `类名: 消息`，截断到 500 字符 */
export function summarizeError(err: unknown): string | null {
  if (!err) return null;
  const e = err as Error;
  const detail = `${e?.constructor?.name ?? 'Error'}: ${e?.message ?? String(err)}`;
  return detail.slice(0, 500);
}

// ===========================
// 工具执行
// ===========================

// 软删除检查：最新 ledger_snapshot 为 delete 则视为已软删（原版 _is_ledger_deleted）
export async function isLedgerDeleted(db: D1Database, ledgerId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT action FROM sync_changes WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'delete' ORDER BY change_id DESC LIMIT 1`).bind(ledgerId).first<{ action: string }>();
  return row?.action === 'delete';
}

// 多币种折算（原版 _build_currency_fields）：currency 参数 > 账户币种 > 账本本位币
async function buildCurrencyFields(db: D1Database, userId: string, ledgerBase: string, accountCurrency: string | null | undefined, currencyArg: string | null | undefined, amount: number): Promise<{ currency_code?: string; native_amount?: number; }> {
  const base = (ledgerBase || 'CNY').trim().toUpperCase();
  const cc = ((currencyArg || accountCurrency || base) || 'CNY').trim().toUpperCase();
  if (cc === base) return {};
  // override 优先
  const ov = await db.prepare('SELECT rate FROM user_exchange_rate_projection WHERE user_id = ? AND base_currency = ? AND quote_currency = ?').bind(userId, base, cc).first<{ rate: string }>();
  let native: number | null = null;
  if (ov) {
    const r = parseFloat(ov.rate);
    if (r > 0) native = amount * r;
  }
  if (native === null) {
    const cache = await db.prepare('SELECT payload_json FROM exchange_rate_cache WHERE base_currency = ?').bind(base).first<{ payload_json: string }>();
    if (cache) {
      try {
        const payload = JSON.parse(cache.payload_json) as Record<string, string>;
        const raw = payload[cc] ?? payload[cc.toLowerCase()];
        const x = parseFloat(raw ?? '');
        native = x > 0 ? amount / x : amount;
      } catch { native = amount; }
    } else {
      native = amount;
    }
  }
  return { currency_code: cc, native_amount: native };
}

export async function resolveLedger(db: D1Database, userId: string, ledgerId?: string | null): Promise<{ id: string; external_id: string; name: string; currency: string | null } | null> {
  if (ledgerId) {
    const led = await db.prepare(`SELECT l.id, l.external_id, l.name, l.currency FROM ledgers l LEFT JOIN ledger_members lm ON l.id = lm.ledger_id WHERE (l.user_id = ? OR lm.user_id = ?) AND l.external_id = ?`).bind(userId, userId, ledgerId).first<{ id: string; external_id: string; name: string; currency: string | null }>();
    if (!led) return null;
    if (await isLedgerDeleted(db, led.id)) return null;
    return led;
  }
  const ledgers = await db.prepare(`SELECT l.id, l.external_id, l.name, l.currency FROM ledgers l LEFT JOIN ledger_members lm ON l.id = lm.ledger_id WHERE (l.user_id = ? OR lm.user_id = ?) ORDER BY l.created_at ASC`).bind(userId, userId).all<{ id: string; external_id: string; name: string; currency: string | null }>();
  for (const l of ledgers.results) {
    if (!(await isLedgerDeleted(db, l.id))) return l;
  }
  return null;
}

// B5: 多账本写操作歧义拒绝 — 不指定 ledger_id 且有多个账本时返回候选列表（原版行为）
export async function resolveWriteLedger(db: D1Database, userId: string, ledgerId?: string | null): Promise<{ ledger: { id: string; external_id: string; name: string; currency: string | null } | null; status: any }> {
  if (ledgerId) {
    const led = await resolveLedger(db, userId, ledgerId);
    if (!led) return { ledger: null, status: { status: 'ledger_not_found', message: `Ledger not found or has been deleted: ${ledgerId}`, ledger_id: ledgerId } };
    return { ledger: led, status: null };
  }
  const ledgers = await db.prepare(`SELECT l.id, l.external_id, l.name, l.currency FROM ledgers l LEFT JOIN ledger_members lm ON l.id = lm.ledger_id WHERE (l.user_id = ? OR lm.user_id = ?) ORDER BY l.created_at ASC`).bind(userId, userId).all<{ id: string; external_id: string; name: string; currency: string | null }>();
  const live: typeof ledgers.results = [];
  for (const l of ledgers.results) {
    if (!(await isLedgerDeleted(db, l.id))) live.push(l);
  }
  if (live.length === 0) return { ledger: null, status: { status: 'no_ledger', message: 'You have no ledger yet. Create one in BeeCount first.' } };
  if (live.length === 1) return { ledger: live[0], status: null };
  return { ledger: null, status: { status: 'ledger_required', message: 'You have multiple ledgers — refusing to guess which one to write to. Re-call this tool with an explicit `ledger_id` (the `id` field of one of the candidates below).', candidates: live.map(l => ({ id: l.external_id, name: l.name })) } };
}

// ── 附件（对齐原版 mcp/attachments.py + write_tools.upload_attachment）─────

/** 从文件名推断 MIME（对齐 Python mimetypes.guess_type 常见结果）。 */
function guessMimeType(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'png': return 'image/png';
    case 'jpg': case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'pdf': return 'application/pdf';
    case 'svg': return 'image/svg+xml';
    case 'heic': return 'image/heic';
    case 'txt': return 'text/plain';
    case 'csv': return 'text/csv';
    case 'json': return 'application/json';
    case 'zip': return 'application/zip';
    default: return 'application/octet-stream';
  }
}

/** 严格 base64 解码：拒绝空白、非法字符、错误 padding（对齐 b64decode(validate=True)）。 */
export function decodeStrictBase64(b64: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new Error('content_base64 is not valid base64');
  }
  let bin: string;
  try { bin = atob(b64); } catch { throw new Error('content_base64 is not valid base64'); }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * 将已上传文件的权威元数据转换为 App/Web 共用的交易附件引用（对齐原版
 * resolve_transaction_attachments）：保持传入顺序；不允许引用其他账本、
 * 分类图标或未知文件；缺失时不泄露文件是否在其他用户/账本中存在。
 */
export async function resolveTransactionAttachments(
  db: D1Database,
  ledgerId: string,
  fileIds: string[],
): Promise<Array<Record<string, unknown>>> {
  if (fileIds.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new Error('attachments must contain non-empty uploaded file IDs');
  }
  const ids = fileIds.map((v) => v.trim());
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate attachment file IDs are not allowed');
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = await db.prepare(`SELECT id, file_name, size_bytes, mime_type, sha256 FROM attachment_files WHERE id IN (${placeholders}) AND ledger_id = ? AND attachment_kind = 'transaction'`).bind(...ids, ledgerId).all<{ id: string; file_name: string | null; size_bytes: number; mime_type: string | null; sha256: string }>();
  const byId = new Map(rows.results.map((row) => [row.id, row]));
  if (byId.size !== ids.length) {
    throw new Error('Attachment not found in the target ledger; upload it there first');
  }
  return ids.map((fileId, index) => {
    const row = byId.get(fileId)!;
    return {
      fileName: `${row.id}_${row.file_name || 'attachment.bin'}`,
      originalName: row.file_name || 'attachment.bin',
      fileSize: row.size_bytes,
      mimeType: row.mime_type,
      cloudFileId: row.id,
      cloudSha256: row.sha256,
      sortOrder: index,
    };
  });
}

// MCP 默认标签工具
const MCP_DEFAULT_TAG = 'MCP';
const MCP_DEFAULT_TAG_COLOR = '#00BCD4';

function mergeDefaultTag(tags: string[] | null | undefined): string[] {
  const seen: string[] = [];
  if (tags) { for (const t of tags) { const v = (t || '').trim(); if (v) seen.push(v); } }
  if (!seen.includes(MCP_DEFAULT_TAG)) seen.push(MCP_DEFAULT_TAG);
  return seen;
}

async function ensureMcpTag(db: D1Database, userId: string, ledgerExternalId: string): Promise<void> {
  const existing = await db.prepare('SELECT sync_id FROM user_tag_projection WHERE user_id = ? AND name = ?').bind(userId, MCP_DEFAULT_TAG).first<any>();
  if (existing) return;
  const sid = randomUUID();
  await db.prepare(`INSERT INTO sync_changes (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'web-console', 'ledger')`).bind(userId, '', 'tag', sid, 'upsert', JSON.stringify({ syncId: sid, name: MCP_DEFAULT_TAG, color: MCP_DEFAULT_TAG_COLOR, sortOrder: 0 }), nowUtc(), userId).run();
}

// AI 解析文本（对齐原版 _parse_dt）
// ── 交易时间解析（对齐原版 mcp/datetime_utils.py）─────────────────────────
// 语义：带时区偏移 → 保留瞬间转 UTC；裸时间（无偏移）→ 按 Cloud 时区当地零点解释再转
// UTC（仅日期 = 当日 00:00）；两者都没有可用的时区 → 报错（不猜、不补 Z）。
// 时区来源优先级：工具参数 time_zone > 环境变量（CLOUD_TIMEZONE / TZ）> system_settings.timezone_offset。

/** Intl 计算的 IANA 时区在指定时刻的 UTC 偏移（分钟，东八区 = 480）。 */
function tzOffsetMinutes(timeZone: string, at: Date = new Date()): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(at)
      .find((p) => p.type === 'timeZoneName')?.value;
    // 形如 "GMT+08:00" / "GMT" / "GMT-05:30"
    const m = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(parts || '');
    if (!m) return null;
    if (!m[1]) return 0;
    const sign = m[1] === '+' ? 1 : -1;
    return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10));
  } catch {
    return null;
  }
}

/** 解析 time_zone 参数：IANA 名（Asia/Shanghai）或 UTC±H(:MM) / ±HH:MM / 纯分钟数。 */
function parseTimeZoneArg(timeZone?: string | null): number | null {
  if (!timeZone) return null;
  const tz = timeZone.trim();
  if (/^[+-]\d{1,2}(:\d{2})?$/.test(tz)) {
    const neg = tz.startsWith('-');
    const body = tz.replace(/^[+-]/, '');
    const [h, m = '0'] = body.split(':');
    const total = parseInt(h, 10) * 60 + parseInt(m, 10);
    return neg ? -total : total;
  }
  if (/^UTC([+-]\d{1,2}(:\d{2})?)?$/i.test(tz)) {
    const m = /UTC([+-]\d{1,2}(:\d{2})?)?$/i.exec(tz);
    if (!m || !m[1]) return 0;
    const neg = m[1].startsWith('-');
    const body = m[1].replace(/^[+-]/, '');
    const [hh, mm = '0'] = body.split(':');
    const total = parseInt(hh, 10) * 60 + parseInt(mm, 10);
    return neg ? -total : total;
  }
  // IANA 名：用 Intl 求当年 1 月 15 日（避开 DST 切换日的二义）
  const jan = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 15, 12));
  return tzOffsetMinutes(tz, jan);
}

/** 解析部署级 Cloud 时区偏移（分钟）：环境变量 CLOUD_TIMEZONE/TZ → system_settings.timezone_offset。 */
async function resolveCloudTzOffset(
  db: D1Database,
  env: { CLOUD_TIMEZONE?: string; TZ?: string; SCHEDULER_TIMEZONE?: string },
): Promise<number | null> {
  const fromEnv = parseTimeZoneArg((env as Record<string, unknown>).SCHEDULER_TIMEZONE as string | undefined ?? env.CLOUD_TIMEZONE ?? env.TZ ?? null);
  if (fromEnv !== null) return fromEnv;
  try {
    const row = await db.prepare('SELECT value FROM system_settings WHERE key = ?')
      .bind('timezone_offset').first<{ value: string | number }>();
    if (row && row.value !== null && row.value !== undefined) {
      const n = Number(row.value);
      if (Number.isFinite(n)) return -n; // 存储为 getTimezoneOffset()（UTC+8 = -480）
    }
  } catch {
    /* 读不到就用 null（届时裸时间报错，与上游「不猜」一致） */
  }
  return null;
}

/** 交易时间解析核心：返回 UTC ISO 字符串。导出供测试（对齐原版 datetime_utils 语义）。 */
export async function parseTransactionDatetime(
  db: D1Database,
  env: { CLOUD_TIMEZONE?: string; TZ?: string; SCHEDULER_TIMEZONE?: string },
  value?: string | null,
  timeZoneArg?: string | null,
): Promise<string> {
  if (!value) return nowUtc();
  // 带时区偏移（Z 或 ±HH:MM）→ 保留瞬间
  if (/[Tt ]\d{2}:\d{2}(:\d{2})?([+-]\d{2}:?\d{2}|Z)$/.test(value.trim()) || value.trim().endsWith('Z')) {
    const ts = Date.parse(value);
    if (Number.isNaN(ts)) throw new Error(`Invalid happened_at: "${value}"`);
    return new Date(ts).toISOString();
  }
  // 裸时间 → 需要时区
  const tzOffset = parseTimeZoneArg(timeZoneArg ?? null) ?? (await resolveCloudTzOffset(db, env));
  if (tzOffset === null) {
    throw new Error('happened_at without timezone requires a time_zone argument (e.g. "Asia/Shanghai" or "UTC+8") or a server timezone setting');
  }
  const s = value.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const dt = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(:(\d{2}))?$/.exec(s);
  if (!dateOnly && !dt) throw new Error(`Invalid happened_at: "${value}"`);
  let y: number, mo: number, d: number, h = 0, mi = 0, sec = 0;
  if (dt) {
    [y, mo, d, h, mi] = [Number(dt[1]), Number(dt[2]), Number(dt[3]), Number(dt[4]), Number(dt[5])];
    if (dt[7]) sec = Number(dt[7]);
  } else {
    [y, mo, d] = [Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))];
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 60) {
    throw new Error(`Invalid happened_at: "${value}"`);
  }
  // 当地时间减去偏移得到 UTC
  const utc = Date.UTC(y, mo - 1, d, h, mi, sec) - tzOffset * 60000;
  return new Date(utc).toISOString();
}

/** 按名称解析分类/账户，重名返回 ambiguous（对齐原版 write_tools lookup）。 */
async function lookupUnique<T>(db: D1Database, query: string, params: unknown[], label: string): Promise<T> {
  const rows = await db.prepare(query).bind(...params).all<T>();
  const uniq = new Map<string, T>();
  for (const r of rows.results) uniq.set((r as any).sync_id, r);
  const list = [...uniq.values()];
  if (list.length === 0) throw new Error(`${label} not found`);
  if (list.length > 1) throw new Error(`Ambiguous ${label}: multiple match "${params[0]}" — use the exact name`);
  return list[0];
}

function extractJson(text: string): any {
  try {
    const m = text.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch { return null; }
}

// 原版 _self_call：用 JWT 调用 write router 端点，确保走完整写路径（验证 + 审计 + WS 广播）
export async function selfCall(method: string, path: string, env: { JWT_SECRET: string }, baseUrl: string, userId: string, body: any): Promise<any> {
  const token = await createAccessToken(userId, env.JWT_SECRET, ['app_write'], 60);
  const url = `${baseUrl}${path}`;
  // FormData（parse_receipt 的 multipart）直接透传，boundary 由 fetch 自动设置
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const res = await fetch(url, {
    method,
    headers: isForm
      ? { Authorization: `Bearer ${token}` }
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: isForm ? (body as unknown as FormData) : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Write request failed: ${res.status} ${text.slice(0, 500)}`);
  }
  return res.json();
}

// 单笔创建的公共逻辑（对齐原版 write_tools.create_transaction）:
// 校验 + MCP 默认标签 + 多币种折算 + self-call write router。
// 返回 ({ok:true, tx}) 或 ({ok:false, status}) —— status 是给 LLM 看的结构化信号。
async function createTxViaWriteRouter(
  db: D1Database,
  env: { JWT_SECRET: string; CLOUD_TIMEZONE?: string; TZ?: string },
  baseUrl: string,
  userId: string,
  args: { amount: number; tx_type?: string; category?: string; account?: string; happened_at?: string; note?: string | null; tags?: string[] | null; currency?: string | null; ledger_id?: string | null; time_zone?: string | null; attachments?: string[] | null },
): Promise<{ ok: true; tx: any } | { ok: false; status: any }> {
  const { ledger: led, status: ledgerStatus } = await resolveWriteLedger(db, userId, args.ledger_id);
  if (ledgerStatus) return { ok: false, status: ledgerStatus };
  if (!led) throw new Error('No ledger found');
  const txAmount = args.amount;
  if (typeof txAmount !== 'number' || !Number.isFinite(txAmount) || txAmount <= 0) throw new Error('amount must be a positive finite number');
  const txType = args.tx_type || 'expense';
  if (!['expense', 'income', 'transfer'].includes(txType)) throw new Error(`Invalid tx_type: ${txType}`);
  if (args.category) {
    await lookupUnique(db, 'SELECT sync_id FROM user_category_projection WHERE user_id = ? AND name = ? AND kind = ?', [userId, args.category, txType], `Category "${args.category}" (${txType})`);
  }
  if (args.account) {
    await lookupUnique(db, 'SELECT sync_id FROM user_account_projection WHERE user_id = ? AND name = ?', [userId, args.account], `Account "${args.account}"`);
  }
  await ensureMcpTag(db, userId, led.external_id);
  const finalTags = mergeDefaultTag(args.tags);
  const happenedAt = await parseTransactionDatetime(db, env, args.happened_at, args.time_zone);
  const body: any = { base_change_id: 0, tx_type: txType, amount: txAmount, happened_at: happenedAt, note: args.note || null, tags: finalTags };
  if (args.category) { body.category_name = args.category; body.category_kind = txType; }
  if (args.account) {
    if (txType === 'transfer') body.from_account_name = args.account;
    else body.account_name = args.account;
  }
  if (args.attachments !== undefined && args.attachments !== null) {
    body.attachments = await resolveTransactionAttachments(db, led.id, args.attachments);
  }
  // v30 多币种:非转账才折算(转账币种恒=账户币种,本阶段不支持跨币种转账)。
  // 币种优先级:currency 参数 > 账户币种 > 账本本位币。
  if (txType !== 'transfer') {
    const accCurrency = args.account ? (await db.prepare('SELECT currency FROM user_account_projection WHERE user_id = ? AND name = ?').bind(userId, args.account).first<{ currency: string }>())?.currency : null;
    const ccyFields = await buildCurrencyFields(db, userId, led.currency || 'CNY', accCurrency, args.currency || null, txAmount);
    Object.assign(body, ccyFields);
  }
  const result = await selfCall('POST', `/api/v1/write/ledgers/${led.external_id}/transactions`, env, baseUrl, userId, body);
  return {
    ok: true,
    tx: { sync_id: result.entity_id, ledger: led.name, tx_type: txType, amount: pyFloat(txAmount), happened_at: happenedAt, category: args.category || null, account: args.account || null, _meta: result },
  };
}

// 旧的 19 个非注册工具中,除 upload_attachment/parse_and_create_from_text 保留内联实现外,
// 其余分发到 read-tools / write-tools 模块（对齐上游 server.py 的 @mcp.tool() 定义）。
type LegacyHandler = (c: McpContext, args: Record<string, unknown>) => Promise<unknown>;

const LEGACY_TOOLS: Record<string, LegacyHandler> = {
  list_ledgers: (c) => readTools.listLedgers(c),
  get_active_ledger: (c) => readTools.getActiveLedger(c),
  list_transactions: (c, a) => readTools.listTransactions(c, a as never),
  get_transaction: (c, a) => readTools.getTransaction(c, a as never),
  list_categories: (c, a) => readTools.listCategories(c, a as never),
  list_accounts: (c, a) => readTools.listAccounts(c, a as never),
  list_tags: (c, a) => readTools.listTags(c, a as never),
  list_budgets: (c, a) => readTools.listBudgets(c, a as never),
  get_ledger_stats: (c, a) => readTools.getLedgerStats(c, a as never),
  get_analytics_summary: (c, a) => readTools.getAnalyticsSummary(c, a as never),
  search: (c, a) => readTools.search(c, a as never),
  create_transaction: (c, a) => writeTools.createTransaction(c, a as never),
  update_transaction: (c, a) => writeTools.updateTransaction(c, a as never),
  delete_transaction: (c, a) => writeTools.deleteTransaction(c, a as never),
  create_category: (c, a) => writeTools.createCategory(c, a as never),
  update_budget: (c, a) => writeTools.updateBudget(c, a as never),
  create_transactions: (c, a) => writeTools.createTransactions(c, a as never),
};

/**
 * 执行工具（对齐上游 _logged_call）：scope 检查在 try 之前（失败不落日志）；无论成功失败都写
 * mcp_call_logs。返回工具函数的原始结果，由传输层包成 CallToolResult 信封。
 * values 为参数模型校验后的完整参数（含默认值、带类型），仅用于审计摘要；未提供时退回原始 args。
 */
export async function execTool(db: D1Database, env: { JWT_SECRET: string; CLOUD_TIMEZONE?: string; TZ?: string; R2?: R2Bucket }, baseUrl: string, userId: string, scopes: string[], name: string, args: Record<string, unknown>, patId: string, patPrefix: string, patName: string, clientIp?: string | null, values?: Record<string, unknown>): Promise<unknown> {
  const summarySource = values ?? args;
  const t = Date.now();
  const registeredWrite = new Set(REGISTERED_TOOLS.filter(tool => tool.scope === 'write').map(tool => tool.name));
  const isWrite = BASE_WRITE_TOOLS.includes(name) || registeredWrite.has(name);
  if (isWrite && !scopes.includes('mcp:write')) throw new Error('PAT missing required scope: mcp:write');
  // 对齐上游 require_mcp_scope：读工具必须 mcp:read，只允许 mcp:write 的 PAT 不能读数据
  if (!isWrite && !scopes.includes('mcp:read')) throw new Error('PAT missing required scope: mcp:read');

  let r: any;
  try {
    switch (name) {
      
      
      
      
      
      
      
      
      
      
      
      
      
      
      case 'upload_attachment': {
        const rawName = (args.file_name as string) || '';
        if (!rawName.trim()) throw new Error('file_name must not be empty');
        // 对齐上游 upload_attachment：先按 base64 长度粗判（4/3 膨胀），再解码，最后按字节判
        const MAX_UPLOAD_BYTES = Number((env as Record<string, unknown>).MAX_ATTACHMENT_BYTES ?? 64 * 1024 * 1024);
        const b64 = (args.content_base64 as string) || '';
        if (b64.length > 4 * Math.floor((MAX_UPLOAD_BYTES + 2) / 3)) {
          throw new Error('Attachment upload too large');
        }
        let bytes: Uint8Array;
        try {
          bytes = decodeStrictBase64(b64);
        } catch {
          throw new Error('content_base64 must be valid standard Base64, without a data URL prefix');
        }
        if (bytes.length === 0) throw new Error('Attachment file is empty');
        if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('Attachment upload too large');
        const { ledger: led, status: ledgerStatus } = await resolveWriteLedger(db, userId, args.ledger_id as string);
        if (ledgerStatus) { r = ledgerStatus; break; }
        if (!led) throw new Error('No ledger found');
        // 文件名安全处理（对齐 attachments.ts /upload）
        const safeName = rawName.replace(/^.*[/\\]/, '').substring(0, 255).replace(/[^\w\s.\-()]/g, '_') || 'unnamed';
        const mimeType = (args.mime_type as string) || guessMimeType(safeName);
        const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
        const sha256Hash = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
        const existing = await db.prepare(`SELECT id, created_at, storage_path, mime_type FROM attachment_files WHERE sha256 = ? AND ledger_id = ? AND attachment_kind = 'transaction' ORDER BY created_at ASC, id ASC LIMIT 1`).bind(sha256Hash, led.id).first<{ id: string; created_at: string; storage_path: string | null; mime_type: string | null }>();
        let now: string;
        let effectiveFileId: string;
        if (existing) {
          if (existing.storage_path) {
            const storagePath = existing.storage_path.replace(/^beecount\//, '');
            const available = await r2ObjectExists(env, storagePath);
            if (available === false) {
              const repair = await uploadToStorage(db, env, storagePath, bytes, existing.mime_type || mimeType);
              if (!repair.ok) throw new Error('Failed to upload attachment (no available storage)');
            }
          }
          now = existing.created_at;
          effectiveFileId = existing.id;
        } else {
          const fileId = randomUUID();
          const storageKey = `attachments/${led.external_id}/${fileId}_${safeName}`;
          const up = await uploadToStorage(db, env, storageKey, bytes, mimeType);
          if (!up.ok) throw new Error('Failed to upload attachment (no available storage)');
          now = new Date().toISOString();
          await db.prepare(`INSERT INTO attachment_files (id, ledger_id, user_id, sha256, size_bytes, mime_type, file_name, storage_path, attachment_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'transaction', ?)`).bind(fileId, led.id, userId, sha256Hash, bytes.length, mimeType, safeName, storageKey, now).run();
          const canonical = await db.prepare(`SELECT id FROM attachment_files WHERE sha256 = ? AND ledger_id = ? AND attachment_kind = 'transaction' ORDER BY created_at ASC, id ASC LIMIT 1`).bind(sha256Hash, led.id).first<{ id: string }>();
          effectiveFileId = canonical?.id ?? fileId;
        }
        // 不在上传时立即 sweep 重复附件：客户端尚未 sync 交易引用，先删会误删在途附件。
        r = { file_id: effectiveFileId, ledger_id: led.external_id, sha256: sha256Hash, size: bytes.length, mime_type: mimeType, file_name: safeName, created_at: now };
        break;
      }
      
      
      
      case 'parse_and_create_from_text': {
        if (!args.text) throw new Error('text required');
        const ledResult = await resolveWriteLedger(db, userId, args.ledger_id as string);
        if (ledResult.status) { r = ledResult.status; break; }
        const led = ledResult.ledger;
        if (!led) throw new Error('No ledger found');
        // 对齐上游：把账本先定死，再 self-call 生产 /api/v1/ai/parse-tx-text
        // （复用服务端 prompt 与账本上下文，跟 web/mobile 完全同一条代码路径）
        const parsed = await selfCall(
          'POST', '/api/v1/ai/parse-tx-text', env, baseUrl, userId,
          { text: args.text as string, ledger_id: led.external_id, locale: 'zh' },
        );
        const parsedTagged = withAiDraftFloats(parsed as Record<string, unknown>);
        const drafts = (parsed as Record<string, unknown>)?.tx_drafts as Array<Record<string, unknown>> | undefined;
        if (!drafts?.length) { r = { status: 'parse_failed', message: 'AI did not extract any draft', parsed: parsedTagged }; break; }
        const draft = drafts[0];
        const draftTagged = (withAiDraftFloats({ tx_drafts: [draft] }) as { tx_drafts?: Array<Record<string, unknown>> }).tx_drafts?.[0] ?? draft;
        const draftAmount = draft.amount;
        if (typeof draftAmount !== 'number' || draftAmount === 0) {
          r = { status: 'parse_failed', message: 'No valid amount in draft', parsed: draftTagged }; break;
        }
        const created = await createTxViaWriteRouter(db, env, baseUrl, userId, {
          amount: Math.abs(draftAmount),
          tx_type: (draft.tx_type as string) || 'expense',
          category: (draft.category_name as string | null) ?? undefined,
          account: (draft.account_name as string | null) ?? undefined,
          happened_at: (draft.happened_at as string | null) ?? undefined,
          note: (draft.note as string) || (args.text as string),
          tags: null,
          currency: ((draft.currency as string | undefined) || '').trim().toUpperCase() || null,
          ledger_id: led.external_id,
        });
        if (!created.ok) { r = created.status; break; }
        r = { status: 'created', parsed: draftTagged, transaction: created.tx };
        break;
      }
      default: {
        const registered = getRegisteredTool(name);
        if (registered) {
          const ctx: McpContext = { db, userId, jwtSecret: env.JWT_SECRET, baseUrl, scopes, configuredTimeZone: (env as Record<string, unknown>).SCHEDULER_TIMEZONE as string | undefined ?? env.CLOUD_TIMEZONE ?? env.TZ ?? null, env: env as unknown as Record<string, unknown> };
          r = await registered.handler(ctx, args);
          break;
        }
        const legacy = LEGACY_TOOLS[name];
        if (legacy) {
          const ctx: McpContext = { db, userId, jwtSecret: env.JWT_SECRET, baseUrl, scopes, configuredTimeZone: (env as Record<string, unknown>).SCHEDULER_TIMEZONE as string | undefined ?? env.CLOUD_TIMEZONE ?? env.TZ ?? null, env: env as unknown as Record<string, unknown> };
          r = await legacy(ctx, args);
          break;
        }
        throw new Error(`Unknown tool: ${name}`);
      }
    }
    const d = Date.now() - t;
    try { await db.prepare(`INSERT INTO mcp_call_logs (user_id, pat_id, pat_prefix, pat_name, tool_name, status, args_summary, duration_ms, client_ip, called_at) VALUES (?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?)`).bind(userId, patId, patPrefix, patName, name, summarizeArgs(summarySource), d, clientIp ?? null, nowUtc()).run(); } catch (e) { serverLogger.error('src.routers.mcp', `Failed to log MCP call: ${(e as Error).message}`); }
    return r;
  } catch (err) {
    const d = Date.now() - t;
    try { await db.prepare(`INSERT INTO mcp_call_logs (user_id, pat_id, pat_prefix, pat_name, tool_name, status, error_message, args_summary, duration_ms, client_ip, called_at) VALUES (?, ?, ?, ?, ?, 'error', ?, ?, ?, ?, ?)`).bind(userId, patId, patPrefix, patName, name, summarizeError(err), summarizeArgs(summarySource), d, clientIp ?? null, nowUtc()).run(); } catch (e) { serverLogger.error('src.routers.mcp', `Failed to log MCP error call: ${(e as Error).message}`); }
    throw err; // 抛出异常，由传输层包成 FastMCP ToolError（isError 结果）
  }
}

// ===========================
// Hono 路由：Streamable HTTP 端点（任意方法；协议语义全部在 src/mcp/transport.ts）
// ===========================

type McpBindings = { DB: D1Database; JWT_SECRET: string; CLOUD_TIMEZONE?: string; TZ?: string; SCHEDULER_TIMEZONE?: string; R2?: R2Bucket; [k: string]: unknown };

function mcpContext(c: Context, db: D1Database, auth: McpAuth, scopes: string[]): McpContext {
  const env = c.env as unknown as McpBindings;
  return {
    db,
    userId: auth.userId,
    jwtSecret: env.JWT_SECRET,
    baseUrl: new URL(c.req.url).origin,
    scopes,
    configuredTimeZone: (env.SCHEDULER_TIMEZONE as string | undefined) ?? env.CLOUD_TIMEZONE ?? env.TZ ?? null,
    env: env as unknown as Record<string, unknown>,
  };
}

function clientIp(c: Context): string | null {
  return c.req.header('CF-Connecting-IP') || c.req.header('x-real-ip') || null;
}

const host: McpHost = {
  async runTool(c, name, args, values, auth) {
    return execTool(
      c.env.DB as D1Database,
      c.env as unknown as McpBindings,
      new URL(c.req.url).origin,
      auth.userId,
      auth.scopes,
      name,
      args,
      auth.patId,
      auth.patPrefix,
      auth.patName,
      clientIp(c),
      values,
    );
  },
  // 对齐上游 attachment_resource：先 _logged_call 的 scope 检查，再 file_tools.attachment_bytes
  async readAttachmentResource(c, fileId, auth) {
    const db = c.env.DB as D1Database;
    if (!auth.scopes.includes('mcp:read')) throw new Error('PAT missing required scope: mcp:read');
    await ensureProductionBytesSource(db, c.env as never);
    const ctx = mcpContext(c, db, auth, auth.scopes);
    const startedAt = Date.now();
    const logMeta = { userId: auth.userId, patId: auth.patId, patPrefix: auth.patPrefix, patName: auth.patName, clientIp: clientIp(c) };
    const summary = summarizeArgs({ file_id: fileId });
    try {
      const { bytes } = await fileAttachmentBytes(ctx, { file_id: fileId });
      await logResourceRead(db, logMeta, 'read_attachment_resource', summary, startedAt);
      return bytes;
    } catch (err) {
      await logResourceRead(db, logMeta, 'read_attachment_resource', summary, startedAt, err);
      throw err;
    }
  },
  // 对齐上游 export_resource：workflow_tools.load_record(db, user, export_id, kind="export") → data_json["csv"]
  async readExportResource(c, exportId, auth) {
    const db = c.env.DB as D1Database;
    if (!auth.scopes.includes('mcp:read')) throw new Error('PAT missing required scope: mcp:read');
    const logMeta = { userId: auth.userId, patId: auth.patId, patPrefix: auth.patPrefix, patName: auth.patName, clientIp: clientIp(c) };
    const startedAt = Date.now();
    const summary = summarizeArgs({ export_id: exportId });
    try {
      const row = await db.prepare('SELECT ledger_id, data_json FROM mcp_state_records WHERE id = ? AND kind = ?').bind(exportId, 'export').first<{ ledger_id: string; data_json: string }>();
      if (!row) throw new Error('Record not found');
      const ledger = await db.prepare('SELECT external_id FROM ledgers WHERE id = ?').bind(row.ledger_id).first<{ external_id: string }>();
      if (!ledger) throw new Error('Record not found');
      // require_ledger：当前用户必须是（未软删的）账本成员
      if (!(await resolveLedger(db, auth.userId, ledger.external_id))) throw new Error('Ledger not found');
      const parsed = JSON.parse(row.data_json) as Record<string, unknown>;
      if (parsed === null || typeof parsed !== 'object' || !('csv' in parsed)) throw new Error("'csv'");
      const csv = parsed.csv as string;
      await logResourceRead(db, logMeta, 'read_export_resource', summary, startedAt);
      return csv;
    } catch (err) {
      await logResourceRead(db, logMeta, 'read_export_resource', summary, startedAt, err);
      throw err;
    }
  },
};

const mcpTransport = createMcpTransport(host);

const router = new Hono<{ Bindings: McpBindings }>();
router.all('/', mcpTransport as never);

/** 挂在 /api/v1/mcp 与 /api/v1/mcp/ 的 Streamable HTTP 处理器（任意方法） */
export const mcpTransportHandler: Handler<{ Bindings: McpBindings }> = mcpTransport as never;

export default router;
