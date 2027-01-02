/**
 * 导入路由模块 - 对齐原版 Python routers/import_data/endpoints.py
 *
 * 端点：
 * - POST /import/upload             - 上传文件，解析行列，返回预览
 * - POST /import/{token}/preview    - 字段映射预览
 * - POST /import/{token}/execute    - 执行导入（SSE 进度流）
 * - DELETE /import/{token}          - 取消导入 token
 *
 * 支持格式：CSV / TSV / XLSX
 * 来源识别：BeeCount 自家格式 / 通用（支付宝/微信/银行账单等）
 */

import { Hono } from 'hono';
import { pythonJsonDumps } from '../lib/python-json';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { newSyncId } from '../lib/sync-id';
import { parseCsvText, buildImportDataFromRows, detectSourceFormat, suggestMapping } from '../services/import_data/parser';
import { applyMappingDetailed } from '../services/import_data/transformer';
import { buildExistingSets, computeEntityDiffStats, computeImportTypeStats, computeStats, importDedupKey } from '../services/import_data/stats';
import {
  categoryEntityKey,
  collectNewAccounts,
  collectNewCategories,
  collectNewTags,
} from '../services/import_data/entities';
import type {
  ImportFieldMapping,
  ImportData,
  ImportTransaction,
  ImportError,
  ParseWarning,
} from '../services/import_data/schema';
import { makeDefaultMapping, isMappingComplete } from '../services/import_data/schema';
import { ensureMaterialCategoryIcon } from '../services/category_icon';
import { serverLogger } from '../lib/logger';
import { normalizeTransactionAccounts } from '../lib/transaction-normalization';
import { httpError, httpErrorPayload, validationError } from '../lib/http-error';
import { formFileValue, formIntValue, formStringValue, readFormDataSafe } from '../lib/pydantic-form';
import { pydanticJsonValidator } from '../lib/api-validator';
import { allowAppRwScopes, requireAnyScopes } from '../middleware/scope';
import { toPydanticUtcIso, toPythonUtcIso, toStorageUtcIso } from '../lib/datetime';
import { getRequestId } from '../lib/request-id';

function nowUtc(): string { return new Date().toISOString(); }

/**
 * 导入 execute 每批写入的行数：每行 2 条语句（sync_changes + 投影），一批 = 2*N 条语句 /
 * 1 次 db.batch()（D1 计 1 次查询）。逐行 db.batch 在大文件导入时会撞 Workers 单次调用的
 * D1 查询上限（免费档 1000 次）→ "Too many API requests by single Worker invocation"，
 * 且回滚也会因配额耗尽失败留下半导入数据。100 行/批 → 5 万行（上限）约 500 次查询。
 */
const IMPORT_BATCH_ROWS = 100;

type Bindings = { DB: D1Database; BEECOUNT_DO: DurableObjectNamespace; JWT_SECRET: string };
type Variables = { userId: string };

const importRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ==================== KV Session Helpers ====================

interface ImportSession {
  token: string;
  userId: string;
  fileName: string;
  data: ImportData;
  mapping: ImportFieldMapping;
  targetLedgerId: string | null;
  dedupStrategy: string;
  autoTagNames: string[];
  status: 'pending' | 'previewed' | 'executing' | 'done' | 'cancelled';
  createdAt: string;
  expiresAt: string;
}

async function saveSession(env: Bindings, userId: string, session: ImportSession): Promise<void> {
  const doId = env.BEECOUNT_DO.idFromName(`ws-${userId}`);
  const doStub = env.BEECOUNT_DO.get(doId);
  await doStub.fetch('http://do/import/save', {
    method: 'POST',
    body: JSON.stringify({ token: session.token, data: session }),
    headers: { 'Content-Type': 'application/json' },
  });
}

async function getSession(env: Bindings, userId: string, token: string): Promise<ImportSession | null> {
  const doId = env.BEECOUNT_DO.idFromName(`ws-${userId}`);
  const doStub = env.BEECOUNT_DO.get(doId);
  const res = await doStub.fetch(`http://do/import/get?token=${token}`);
  const { data } = await res.json<{ data: ImportSession | null }>();
  return data;
}

async function deleteSession(env: Bindings, userId: string, token: string): Promise<void> {
  const doId = env.BEECOUNT_DO.idFromName(`ws-${userId}`);
  const doStub = env.BEECOUNT_DO.get(doId);
  const res = await doStub.fetch('http://do/import/delete', {
    method: 'POST',
    body: JSON.stringify({ token }),
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`delete session failed: ${res.status}`);
}

// ==================== Schemas ====================

const FieldMappingSchema = z.object({
  tx_type: z.string().nullable().optional(),
  amount: z.string().nullable().optional(),
  happened_at: z.string().nullable().optional(),
  category_name: z.string().nullable().optional(),
  subcategory_name: z.string().nullable().optional(),
  account_name: z.string().nullable().optional(),
  from_account_name: z.string().nullable().optional(),
  to_account_name: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  currency: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  datetime_format: z.string().nullable().optional(),
  strip_currency_symbols: z.boolean().optional(),
  expense_is_negative: z.boolean().optional(),
  tz_offset_minutes: z.number().int().nullable().optional(),
});

const ImportPreviewSchema = z.object({
  mapping: FieldMappingSchema.optional(),
  target_ledger_id: z.string().nullable().optional(),
  dedup_strategy: z.enum(['skip_duplicates', 'insert_all']).optional(),
  auto_tag_names: z.array(z.string()).optional(),
});

const ImportExecuteSchema = z.object({
  mapping: FieldMappingSchema.optional(),
  target_ledger_id: z.string(),
  dedup_strategy: z.enum(['skip_duplicates', 'insert_all']).optional(),
  auto_tag_names: z.array(z.string()).optional(),
});

function importJsonValidator<T extends z.ZodTypeAny>(schema: T) {
  return pydanticJsonValidator(schema);
}

// ==================== Helpers ====================

function mappingToInternal(m: Record<string, unknown>): ImportFieldMapping {
  return {
    txType: (m.tx_type as string) ?? null,
    amount: (m.amount as string) ?? null,
    happenedAt: (m.happened_at as string) ?? null,
    categoryName: (m.category_name as string) ?? null,
    subcategoryName: (m.subcategory_name as string) ?? null,
    accountName: (m.account_name as string) ?? null,
    fromAccountName: (m.from_account_name as string) ?? null,
    toAccountName: (m.to_account_name as string) ?? null,
    note: (m.note as string) ?? null,
    currency: (m.currency as string) ?? null,
    tags: (m.tags as string[]) ?? [],
    datetimeFormat: (m.datetime_format as string) ?? null,
    stripCurrencySymbols: (m.strip_currency_symbols as boolean) ?? true,
    expenseIsNegative: (m.expense_is_negative as boolean) ?? false,
    tzOffsetMinutes: (m.tz_offset_minutes as number) ?? null,
  };
}

function mappingToPayload(m: ImportFieldMapping): Record<string, unknown> {
  return {
    tx_type: m.txType,
    amount: m.amount,
    happened_at: m.happenedAt,
    category_name: m.categoryName,
    subcategory_name: m.subcategoryName,
    account_name: m.accountName,
    from_account_name: m.fromAccountName,
    to_account_name: m.toAccountName,
    note: m.note,
    currency: m.currency,
    tags: m.tags,
    datetime_format: m.datetimeFormat,
    strip_currency_symbols: m.stripCurrencySymbols,
    expense_is_negative: m.expenseIsNegative,
    tz_offset_minutes: m.tzOffsetMinutes,
  };
}

async function importTargetLedgerAccessible(
  db: D1Database,
  userId: string,
  ledgerExternalId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT l.id FROM ledgers l
       JOIN ledger_members lm ON l.id = lm.ledger_id
       WHERE l.external_id = ? AND lm.user_id = ?
       LIMIT 1`
    )
    .bind(ledgerExternalId, userId)
    .first();
  return Boolean(row);
}

function importLedgerNotFound(c: any) {
  return c.json({
    ...httpErrorPayload(404, 'Request failed', getRequestId(c)),
    error_code: 'IMPORT_LEDGER_NOT_FOUND',
  }, 404);
}

function serializeParseErrors(errors: ImportError[]) {
  return errors.slice(0, 50).map(e => ({
    code: e.code,
    row_number: e.rowNumber,
    field_name: e.fieldName ?? null,
    message: e.message,
  }));
}

function serializeParseWarnings(warnings: ParseWarning[]) {
  return warnings.slice(0, 50).map(w => ({
    code: w.code,
    row_number: w.rowNumber,
    message: w.message,
  }));
}

/** 合并用户标签 + auto tags（trim、去空、去重保序），对齐上游 _normalize_tx_tags。 */
function mergeImportTags(tx: ImportTransaction, autoTags: string[]): string[] {
  const merged: string[] = [];
  for (const raw of [...tx.tagNames, ...autoTags]) {
    const value = String(raw ?? '').trim();
    if (value && !merged.includes(value)) merged.push(value);
  }
  return merged;
}

/** 对齐上游 import _build_tx_payload → snapshot_mutator.create_transaction →
 *  full_transaction_change + normalize_transaction_accounts 后的最终 SyncChange payload。 */
function buildTxPayload(
  tx: ImportTransaction,
  syncId: string,
  autoTags: string[],
  categoryId: string | null,
  actorUserId: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    note: tx.note ?? null,
    tags: mergeImportTags(tx, autoTags).join(','),
    tagIds: [],
    syncId,
    type: tx.txType,
    amount: tx.amount,
    happenedAt: tx.happenedAt,
    excludeFromStats: tx.excludeFromStats ?? false,
    excludeFromBudget: tx.excludeFromBudget ?? false,
    createdByUserId: actorUserId,
    updatedByUserId: actorUserId,
  };
  if (tx.currencyCode != null) payload.currencyCode = String(tx.currencyCode).toUpperCase();
  if (tx.categoryName != null) payload.categoryName = tx.categoryName;
  if (tx.txType !== 'transfer') payload.categoryKind = tx.txType;
  if (categoryId != null) payload.categoryId = categoryId;
  // _build_tx_payload 原样传入三组账户名；create_transaction 只写入非 None 的字段，
  // normalize_transaction_accounts 再把无效组显式写 null（告诉旧客户端清理关联）。
  if (tx.txType === 'transfer') {
    if (tx.fromAccountName) payload.fromAccountName = tx.fromAccountName;
    if (tx.toAccountName) payload.toAccountName = tx.toAccountName;
    payload.accountId = null;
    payload.accountName = null;
  } else {
    if (tx.accountName) payload.accountName = tx.accountName;
    payload.fromAccountId = null;
    payload.fromAccountName = null;
    payload.toAccountId = null;
    payload.toAccountName = null;
  }
  return payload;
}

/** Python str(float) 口径：科学计数指数至少两位、阈值 1e-4 / 1e16。 */
function pythonFloatStr(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e16)) {
    const raw = value.toExponential();
    const [mantissa, exp] = raw.split('e');
    const sign = exp.startsWith('-') ? '-' : '+';
    const digits = exp.replace(/^[+-]/, '').padStart(2, '0');
    return `${mantissa}e${sign}${digits}`;
  }
  return String(value);
}

/** xlsx 数值单元格 → Python openpyxl _format_number 口径（整数不带 .0）。 */
function formatXlsxNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) {
    // Python int(float) 大数转整数文本；安全整数外先走 BigInt
    if (Number.isSafeInteger(value)) return String(value);
    try {
      return BigInt(value).toString();
    } catch {
      return String(value);
    }
  }
  return pythonFloatStr(value);
}

/** Excel 日期序列号 → 对齐 openpyxl datetime/time 的 Python str() 输出。 */
function formatXlsxDateSerial(value: number, fmt: string, XLSX: any, date1904 = false): string {
  const dc = XLSX.SSF.parse_date_code(value, date1904 ? { date1904: true } : undefined);
  if (!dc) return formatXlsxNumber(value);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  let sec = Number(dc.S) || 0;
  let ms = Math.round((Number(dc.u) || 0) * 1000);
  if (ms >= 1000) { sec += 1; ms -= 1000; }
  let min = Number(dc.M) || 0;
  let hour = Number(dc.H) || 0;
  if (sec >= 60) { min += 1; sec -= 60; }
  if (min >= 60) { hour += 1; min -= 60; }
  const frac = ms > 0 ? `.${pad(ms, 3)}000` : '';
  const timePart = `${pad(hour)}:${pad(min)}:${pad(sec)}${frac}`;
  // 纯时间格式（无 y/d 日期 token）openpyxl 返回 datetime.time，否则 datetime.datetime
  const stripped = String(fmt || '')
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '');
  const hasDate = /[yd]/i.test(stripped);
  if (!hasDate) return timePart;
  return `${pad(Number(dc.y) || 0, 4)}-${pad(Number(dc.m) || 0)}-${pad(Number(dc.d) || 0)} ${timePart}`;
}

/** xlsx 单元格对象 → 字符串（对齐上游 openpyxl data_only=True 读取结果）。 */
function formatXlsxCell(cell: any, XLSX: any, date1904 = false): string {
  if (!cell || cell.v === null || cell.v === undefined) return '';
  const value = cell.v;
  if (cell.t === 'n') {
    if (typeof value === 'number' && cell.z && XLSX.SSF?.is_date?.(cell.z)) {
      return formatXlsxDateSerial(value, cell.z, XLSX, date1904);
    }
    return typeof value === 'number' ? formatXlsxNumber(value) : String(value);
  }
  if (cell.t === 'b' || typeof value === 'boolean') return value ? 'True' : 'False';
  if (cell.t === 'd' && value instanceof Date) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())} `
      + `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`;
  }
  if (cell.t === 'e') return String(cell.w ?? value);
  // openpyxl/共享字符串读取时换行统一为 \n
  return String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 直接把 sheet 按范围展开成二维字符串表，保留原始单元格内容。 */
function xlsxSheetToRows2d(sheet: any, XLSX: any, date1904 = false): string[][] {
  if (!sheet || !sheet['!ref']) return [];
  const range = XLSX.utils.decode_range(sheet['!ref']);
  const rows: string[][] = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row: string[] = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      row.push(formatXlsxCell(sheet[addr], XLSX, date1904));
    }
    rows.push(row);
  }
  return rows;
}

class ImportExecuteError extends Error {
  constructor(
    readonly code: string,
    readonly rowNumber: number,
    readonly fieldName: string | null,
    message: string,
    readonly rawLine: string,
  ) {
    super(message);
    this.name = 'ImportExecuteError';
  }
}

interface CreatedUserEntity {
  entityType: 'account' | 'category' | 'tag';
  syncId: string;
  changeId: number;
}

interface InsertedTxRecord {
  syncId: string;
  changeId: number;
}

interface CategorySnapshotRow {
  syncId: string;
  name: string;
  kind: string;
  level: number | null;
  parentSyncId: string | null;
  parentName: string | null;
}

const USER_ENTITY_TABLES: Record<CreatedUserEntity['entityType'], string> = {
  account: 'user_account_projection',
  category: 'user_category_projection',
  tag: 'user_tag_projection',
};

async function insertImportUserEntity(
  db: D1Database,
  actorUserId: string,
  entityType: CreatedUserEntity['entityType'],
  syncId: string,
  payload: Record<string, unknown>,
  projectionStatement: D1PreparedStatement,
  now: string,
): Promise<number> {
  const [changeId] = await insertImportUserEntitiesBatch(
    db, actorUserId, entityType, [{ syncId, payload, projectionStatement }], now,
  );
  return changeId;
}

/** 批量写入用户级实体（账户/分类/标签）：每实体 2 条语句（sync_changes + 投影），一次 db.batch。 */
async function insertImportUserEntitiesBatch(
  db: D1Database,
  actorUserId: string,
  entityType: CreatedUserEntity['entityType'],
  entries: Array<{ syncId: string; payload: Record<string, unknown>; projectionStatement: D1PreparedStatement }>,
  now: string,
): Promise<number[]> {
  if (entries.length === 0) return [];
  const statements: D1PreparedStatement[] = [];
  for (const entry of entries) {
    statements.push(
      db.prepare(
        `INSERT INTO sync_changes
         (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
         VALUES (?, NULL, ?, ?, 'upsert', ?, ?, ?, 'web-import', 'user')`
      ).bind(actorUserId, entityType, entry.syncId, JSON.stringify(entry.payload), now, actorUserId),
      entry.projectionStatement,
    );
  }
  const results = await db.batch(statements);
  return entries.map((_, idx) => Number(results[idx * 2]?.meta?.last_row_id ?? 0));
}

async function rollbackImportWrites(
  db: D1Database,
  ledgerId: string,
  actorUserId: string,
  createdEntities: CreatedUserEntity[],
  insertedTxs: InsertedTxRecord[],
): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  // 按 sync_id IN (最多 90 个/语句，避开 D1 单查询 100 绑定参数上限) 批量删除：
  // 逐条 2 语句在 5 万行导入失败时会触发上千次 D1 查询，回滚自己也会撞配额而静默失败。
  const txIds = insertedTxs.map(t => t.syncId);
  for (let i = 0; i < txIds.length; i += 90) {
    const chunk = txIds.slice(i, i + 90);
    const ph = chunk.map(() => '?').join(',');
    stmts.push(
      db.prepare(`DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id IN (${ph})`).bind(ledgerId, ...chunk),
      db.prepare(`DELETE FROM sync_changes WHERE ledger_id = ? AND entity_type = 'transaction' AND entity_sync_id IN (${ph})`).bind(ledgerId, ...chunk),
    );
  }
  for (const entityType of ['account', 'category', 'tag'] as const) {
    const ids = createdEntities.filter(e => e.entityType === entityType).map(e => e.syncId);
    const table = USER_ENTITY_TABLES[entityType];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const ph = chunk.map(() => '?').join(',');
      stmts.push(
        db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND sync_id IN (${ph})`).bind(actorUserId, ...chunk),
        db.prepare(`DELETE FROM sync_changes WHERE user_id = ? AND scope = 'user' AND entity_type = ? AND entity_sync_id IN (${ph})`).bind(actorUserId, entityType, ...chunk),
      );
    }
  }
  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100));
  }
}

// ==================== POST /upload ====================

importRouter.post('/upload', async (c) => {
  const denied = requireAnyScopes(c, ['web_write'], allowAppRwScopes(c) ? ['app_write'] : []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;

  const { formData, error: formError } = await readFormDataSafe(c);
  if (formError) return c.json({ detail: formError }, 400);
  const fileResult = formFileValue(formData.get('file'), 'file');
  const targetResult = formStringValue(formData.get('target_ledger_id'), 'target_ledger_id', false);
  const tzResult = formIntValue(formData.get('tz_offset_minutes'), 'tz_offset_minutes');
  const formIssues = [...fileResult.issues, ...targetResult.issues, ...tzResult.issues];
  if (formIssues.length) return validationError(c, formIssues);
  const file = fileResult.value!;

  const fileName = file.name || 'import.csv';
  const fileBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(fileBuffer);

  // 对齐原版：空文件 → IMPORT_EMPTY_FILE（dict detail 无 message 键 → "Request failed"）
  if (!bytes.length) {
    return c.json({
      ...httpErrorPayload(400, 'Request failed', getRequestId(c)),
      error_code: 'IMPORT_EMPTY_FILE',
    }, 400);
  }

  // 对齐原版 import 上传错误：dict detail 无 message 键 → envelope message "Request failed"，
  // error_code 等作为顶层额外字段（_http_exception_handler 的 extra_fields 语义）
  if (bytes.length > 10 * 1024 * 1024) {
    return c.json({
      ...httpErrorPayload(413, 'Request failed', getRequestId(c)),
      error_code: 'IMPORT_FILE_TOO_LARGE',
      limit_bytes: 10 * 1024 * 1024,
    }, 413);
  }

  // 读取前端的 target_ledger_id（原版 Python 支持从 formData 获取）
  const formTargetLedgerId = targetResult.value && targetResult.value.trim()
    ? targetResult.value.trim()
    : null;
  // 客户端本地时区相对 UTC 的分钟偏移（东为正，UTC+8 = 480）— issue #314
  const formTzOffset = tzResult.value;

  const isXlsx = fileName.toLowerCase().endsWith('.xlsx') ||
    (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04);

  let importData: ImportData;
  if (isXlsx) {
    // 使用 xlsx 库解析 Excel 文件，直接构建二维表后走 buildImportDataFromRows
    // （不再 join(',') 转 CSV，避免单元格内逗号/引号/换行被破坏）
    let rows2d: string[][];
    try {
      const XLSX = require('xlsx');
      const wb = XLSX.read(fileBuffer, { type: 'array', cellNF: true });
      // 对齐原版 parse_excel_bytes：无 sheet → 空 rows（走到下方 IMPORT_NO_ROWS）；
      // 多 sheet 只取第一个，后续 sheet 静默忽略
      const firstSheet = wb.Sheets[wb.SheetNames[0]];
      rows2d = firstSheet ? xlsxSheetToRows2d(firstSheet, XLSX, Boolean(wb.Workbook?.WBProps?.date1904)) : [];
    } catch (exc) {
      // 对齐原版 except RuntimeError：detail={"error_code":…, "message": str(exc)}
      // → envelope message 为异常原文
      serverLogger.warn('import.xlsx', `import.xlsx parse failed: ${(exc as Error).message}`);
      return c.json({
        ...httpErrorPayload(400, (exc as Error).message, getRequestId(c)),
        error_code: 'IMPORT_XLSX_PARSE_FAILED',
      }, 400);
    }
    importData = buildImportDataFromRows(rows2d);
  } else {
    // 对齐上游 payload.decode("utf-8-sig") → fallback gbk；必须 strict 解码，
    // 否则非法字节会被 JS 替换成 U+FFFD 而不是报错/走 GBK
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      try {
        text = new TextDecoder('gbk', { fatal: true, ignoreBOM: false }).decode(bytes);
      } catch {
        // 对齐原版：dict detail 无 message 键 → "Request failed"
        return c.json({
          ...httpErrorPayload(400, 'Request failed', getRequestId(c)),
          error_code: 'IMPORT_DECODE_FAILED',
        }, 400);
      }
    }
    importData = parseCsvText(text);
  }

  if (!importData.rows.length) {
    // 对齐原版：dict detail 无 message 键 → "Request failed"
    return c.json({
      ...httpErrorPayload(400, 'Request failed', getRequestId(c)),
      error_code: 'IMPORT_NO_ROWS',
    }, 400);
  }

  if (importData.rows.length > 50000) {
    // 对齐原版：413 + dict detail（无 message）→ "Request failed" + limit_rows 额外字段；
    // _STATUS_ERROR_CODE_MAP 无 413 → code 兜底 INTERNAL_ERROR，与原版一致
    return c.json({
      ...httpErrorPayload(413, 'Request failed', getRequestId(c)),
      error_code: 'IMPORT_TOO_MANY_ROWS',
      limit_rows: 50000,
    }, 413);
  }

  // 对齐上游 upload：显式指定目标账本时校验可访问（owner 或共享成员）
  if (formTargetLedgerId && !(await importTargetLedgerAccessible(db, userId, formTargetLedgerId))) {
    return importLedgerNotFound(c);
  }

  // 把客户端时区偏移写进 suggested_mapping — sample_transactions / 后续
  // preview / execute 全程继承（对齐原版 endpoints.py upload）
  if (formTzOffset !== null) {
    importData.suggestedMapping.tzOffsetMinutes = formTzOffset;
  }

  const token = `imp_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const expiresAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 30 * 60 * 1000).toISOString();

  const session: ImportSession = {
    token, userId, fileName,
    data: importData,
    mapping: importData.suggestedMapping,
    targetLedgerId: formTargetLedgerId,
    dedupStrategy: 'skip_duplicates',
    autoTagNames: [],
    status: 'pending',
    createdAt: nowUtc(),
    expiresAt,
  };

  await saveSession(c.env, userId, session);

  // Apply mapping to get sample transactions
  const mappingResult = applyMappingDetailed(importData.rows, importData.suggestedMapping);
  const sampleTxs = mappingResult.txs;
  const parseWarnings = [...importData.parseWarnings, ...mappingResult.warnings];
  const sampleTransactions = sampleTxs.slice(0, 10).map(tx => ({
    tx_type: tx.txType,
    amount: tx.amountText ?? String(tx.amount),
    happened_at: tx.happenedAt,
    note: tx.note ?? null,
    category_name: tx.categoryName ?? null,
    parent_category_name: tx.parentCategoryName ?? null,
    account_name: tx.accountName ?? null,
    from_account_name: tx.fromAccountName ?? null,
    to_account_name: tx.toAccountName ?? null,
    tag_names: tx.tagNames,
    source_row_number: tx.sourceRowNumber,
  }));

  // 计算完整统计（如果有目标账本，则计算匹配数）
  let skippedDedup = 0;

  let existing = {
    txKeys: new Set<string>(), categoryNames: new Set<string>(), categoryKeys: new Set<string>(),
    accountNames: new Set<string>(), tagNames: new Set<string>(),
  };
  if (formTargetLedgerId) {
    existing = await buildExistingSets(db, formTargetLedgerId, userId);
  }

  for (const tx of sampleTxs) {
    // 计算匹配数
    if (formTargetLedgerId) {
      const key = importDedupKey(tx.txType, tx.amount, tx.happenedAt, tx.amountText);
      if (existing.txKeys.has(key)) skippedDedup++;
    }
  }
  const entityDiffs = computeEntityDiffStats(sampleTxs, existing, []);
  const stats = computeImportTypeStats(sampleTxs);

  return c.json({
    import_token: token,
    expires_at: toPydanticUtcIso(expiresAt) ?? expiresAt,
    source_format: importData.sourceFormat,
    headers: importData.headers,
    suggested_mapping: mappingToPayload(importData.suggestedMapping),
    current_mapping: mappingToPayload(importData.suggestedMapping),
    target_ledger_id: formTargetLedgerId,
    dedup_strategy: 'skip_duplicates',
    auto_tag_names: [],
    stats: {
      total_rows: sampleTxs.length,
      time_range_start: stats.timeRangeStart,
      time_range_end: stats.timeRangeEnd,
      total_signed_amount: stats.totalSignedAmount,
      by_type: stats.byType,
      accounts: {
        new_names: entityDiffs.accounts.newNames,
        matched_names: entityDiffs.accounts.matchedNames,
      },
      categories: {
        new_names: entityDiffs.categories.newNames,
        matched_names: entityDiffs.categories.matchedNames,
      },
      tags: {
        new_names: entityDiffs.tags.newNames,
        matched_names: entityDiffs.tags.matchedNames,
      },
      skipped_dedup: skippedDedup,
      parse_errors: serializeParseErrors(mappingResult.errors),
      parse_errors_total: mappingResult.errors.length,
      parse_warnings: serializeParseWarnings(parseWarnings),
      parse_warnings_total: parseWarnings.length,
    },
    sample_rows: importData.rows.slice(0, 5).map(r => r.cells),
    sample_transactions: sampleTransactions,
  });
});

// ==================== POST /{token}/preview ====================

importRouter.post('/:token/preview', importJsonValidator(ImportPreviewSchema), async (c) => {
  const denied = requireAnyScopes(c, ['web_write'], allowAppRwScopes(c) ? ['app_write'] : []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const token = c.req.param('token');
  const req = c.req.valid('json');

  const session = await getSession(c.env, userId, token);
  // 对齐原版：410 + dict detail 无 message 键 → "Request failed"
  if (!session) return c.json({ ...httpErrorPayload(410, 'Request failed', getRequestId(c)), error_code: 'IMPORT_TOKEN_EXPIRED' }, 410);
  if (session.status === 'cancelled' || session.status === 'done') return c.json({ ...httpErrorPayload(410, 'Request failed', getRequestId(c)), error_code: 'IMPORT_TOKEN_EXPIRED' }, 410);

  const mapping = req.mapping ? mappingToInternal(req.mapping as Record<string, unknown>) : session.mapping;
  // 对齐上游 preview：仅非 None 的 target_ledger_id 覆盖旧值（显式 null 保留原目标）
  const targetLedgerId = req.target_ledger_id ?? session.targetLedgerId;
  const dedupStrategy = req.dedup_strategy ?? session.dedupStrategy;
  const autoTagNames = req.auto_tag_names ?? session.autoTagNames;

  // 对齐上游 preview：指定目标账本时校验可访问
  if (targetLedgerId && !(await importTargetLedgerAccessible(db, userId, targetLedgerId))) {
    return importLedgerNotFound(c);
  }

  console.log('[IMPORT] Preview targetLedgerId:', targetLedgerId, 'req:', req.target_ledger_id, 'session:', session.targetLedgerId);

  // Apply mapping
  const mappingResult = applyMappingDetailed(session.data.rows, mapping);
  const txs = mappingResult.txs;
  const parseWarnings = [...session.data.parseWarnings, ...mappingResult.warnings];

  // Compute stats
  let existing = {
    txKeys: new Set<string>(), categoryNames: new Set<string>(), categoryKeys: new Set<string>(),
    accountNames: new Set<string>(), tagNames: new Set<string>(),
  };
  if (targetLedgerId) {
    existing = await buildExistingSets(db, targetLedgerId, userId);
  }
  const stats = computeStats(txs, existing, session.data.rows, mapping);
  const entityDiffs = computeEntityDiffStats(txs, existing, autoTagNames);

  // Update session
  session.mapping = mapping;
  session.targetLedgerId = targetLedgerId;
  session.dedupStrategy = dedupStrategy;
  session.autoTagNames = autoTagNames;
  session.status = 'previewed';
  await saveSession(c.env, userId, session);

  // 计算新增字段
  const typeStats = computeImportTypeStats(txs);

  return c.json({
    import_token: token,
    // 对齐上游 _expires_at_for：preview 每次返回 now + 30min（内部 TTL 仍从 upload 起算）
    expires_at: toPydanticUtcIso(new Date(Date.now() + 30 * 60 * 1000)) as string,
    source_format: session.data.sourceFormat,
    headers: session.data.headers,
    suggested_mapping: mappingToPayload(session.data.suggestedMapping),
    current_mapping: mappingToPayload(mapping),
    target_ledger_id: targetLedgerId,
    dedup_strategy: dedupStrategy,
    auto_tag_names: autoTagNames,
    stats: {
      total_rows: txs.length,
      time_range_start: typeStats.timeRangeStart,
      time_range_end: typeStats.timeRangeEnd,
      total_signed_amount: typeStats.totalSignedAmount,
      by_type: typeStats.byType,
      accounts: { new_names: entityDiffs.accounts.newNames, matched_names: entityDiffs.accounts.matchedNames },
      categories: { new_names: entityDiffs.categories.newNames, matched_names: entityDiffs.categories.matchedNames },
      tags: { new_names: entityDiffs.tags.newNames, matched_names: entityDiffs.tags.matchedNames },
      skipped_dedup: stats.duplicateCount,
      parse_errors: serializeParseErrors(mappingResult.errors),
      parse_errors_total: mappingResult.errors.length,
      parse_warnings: serializeParseWarnings(parseWarnings),
      parse_warnings_total: parseWarnings.length,
    },
    sample_rows: session.data.rows.slice(0, 5).map(r => r.cells),
    sample_transactions: txs.slice(0, 10).map(tx => ({
      tx_type: tx.txType,
      amount: tx.amountText ?? String(tx.amount),
      happened_at: tx.happenedAt,
      note: tx.note ?? null,
      category_name: tx.categoryName ?? null,
      parent_category_name: tx.parentCategoryName ?? null,
      account_name: tx.accountName ?? null,
      from_account_name: tx.fromAccountName ?? null,
      to_account_name: tx.toAccountName ?? null,
      tag_names: tx.tagNames,
      source_row_number: tx.sourceRowNumber,
    })),
  });
});

// ==================== POST /{token}/execute ====================

importRouter.post('/:token/execute', async (c) => {
  const denied = requireAnyScopes(c, ['web_write'], allowAppRwScopes(c) ? ['app_write'] : []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  const token = c.req.param('token');

  const session = await getSession(c.env, userId, token);
  // 对齐原版：取消即删 token，token 不存在/已取消 → 410 IMPORT_TOKEN_EXPIRED（"Request failed"）
  if (!session || session.status === 'cancelled' || session.status === 'done') {
    return c.json({ ...httpErrorPayload(410, 'Request failed', getRequestId(c)), error_code: 'IMPORT_TOKEN_EXPIRED' }, 410);
  }
  if (session.status === 'executing') return httpError(c, 409, 'Import already in progress');

  const mapping = session.mapping;
  const targetLedgerId = session.targetLedgerId;
  const dedupStrategy = session.dedupStrategy;
  const autoTagNames = session.autoTagNames;

  if (!targetLedgerId) {
    // 对齐原版 execute：IMPORT_NO_TARGET_LEDGER（dict 无 message → "Request failed"）
    return c.json({
      ...httpErrorPayload(400, 'Request failed', getRequestId(c)),
      error_code: 'IMPORT_NO_TARGET_LEDGER',
    }, 400);
  }

  // Validate ledger access（支持所有者 + 共享成员）
  const ledger = await db
    .prepare('SELECT l.id, l.external_id, l.user_id, l.currency FROM ledgers l JOIN ledger_members lm ON l.id = lm.ledger_id WHERE l.external_id = ? AND lm.user_id = ?')
    .bind(targetLedgerId, userId)
    .first<{ id: string; external_id: string; user_id: string; currency: string | null }>();

  if (!ledger) {
    // 对齐原版 _resolve_target_ledger：404 + dict 无 message → "Request failed"（code 走 404 → NOT_FOUND）
    return c.json({
      ...httpErrorPayload(404, 'Request failed', getRequestId(c)),
      error_code: 'IMPORT_LEDGER_NOT_FOUND',
    }, 404);
  }

  // Apply mapping（对齐上游：存在行级解析错误时返回 SSE error，不开始写入事务）
  const mappingResult = applyMappingDetailed(session.data.rows, mapping);
  if (mappingResult.errors.length > 0) {
    const first = mappingResult.errors[0];
    const errorPayload = pythonJsonDumps({
      code: first.code,
      row_number: first.rowNumber,
      field_name: first.fieldName ?? null,
      message: first.message,
      raw_line: (first.rawLine ?? '').slice(0, 300),
      total_errors: mappingResult.errors.length,
    });
    return new Response(`event: error\ndata: ${errorPayload}\n\n`, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }
  const txs = mappingResult.txs;

  // Mark as executing
  session.status = 'executing';
  session.mapping = mapping;
  session.targetLedgerId = targetLedgerId;
  session.dedupStrategy = dedupStrategy;
  session.autoTagNames = autoTagNames;
  await saveSession(c.env, userId, session);

  // Get existing sets for dedup
  const existing = await buildExistingSets(db, targetLedgerId, userId);

  // SSE stream for execution progress
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event: string, data: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${pythonJsonDumps(data)}\n\n`));
        } catch { /* ignore */ }
      };

      const actorUserId = userId;
      const serverNow = nowUtc();
      const createdEntities: CreatedUserEntity[] = [];
      const insertedTxs: InsertedTxRecord[] = [];

      try {
        let imported = 0;
        let skipped = 0;
        let newAccounts: string[] = [];
        let newCategoriesCount = 0;
        let newTagsCount = 0;

        // 已有分类快照（owner user-global），用于分类去重/父级解析与新字典索引。
        // 对齐上游 _do_execute：创建出来的分类会追加到 snapshot.categories，
        // 且 parent 永远先于 child 创建。
        const categoryRows: CategorySnapshotRow[] = (await db.prepare(
          `SELECT sync_id, name, kind, level, parent_sync_id, parent_name
           FROM user_category_projection
           WHERE user_id = ?
           ORDER BY sort_order ASC, name ASC`
        ).bind(ledger.user_id).all<{
          sync_id: string; name: string | null; kind: string | null;
          level: number | null; parent_sync_id: string | null; parent_name: string | null;
        }>()).results.map((row) => ({
          syncId: String(row.sync_id ?? ''),
          name: String(row.name ?? '').trim(),
          // 对齐 snapshot_iter.ensure_snapshot_v2：空 kind 的旧分类按 expense 规范化
          kind: String(row.kind ?? '').trim() || 'expense',
          level: row.level,
          parentSyncId: row.parent_sync_id ? String(row.parent_sync_id) : null,
          parentName: row.parent_name ? String(row.parent_name) : null,
        }));

        // 1. accounts（按批写入：每批最多 IMPORT_BATCH_ROWS 个实体，避免实体多时撞 D1 单次调用查询上限）
        newAccounts = collectNewAccounts(txs, existing.accountNames);
        const accountSeenLower = new Set([...existing.accountNames].map(n => n.toLowerCase()));
        for (let start = 0; start < newAccounts.length; start += IMPORT_BATCH_ROWS) {
          const end = Math.min(newAccounts.length, start + IMPORT_BATCH_ROWS);
          const entries: Array<{ syncId: string; payload: Record<string, unknown>; projectionStatement: D1PreparedStatement; name: string }> = [];
          for (let i = start; i < end; i++) {
            const name = newAccounts[i];
            if (accountSeenLower.has(name.toLowerCase())) {
              throw new ImportExecuteError(
                'WRITE_ACCOUNT_FAILED', 0, 'account_name',
                `create account '${name}' failed: write validation failed: duplicated account name`, '',
              );
            }
            accountSeenLower.add(name.toLowerCase());
            const syncId = newSyncId('acc');
            const payload: Record<string, unknown> = {
              syncId,
              name,
              type: null,
              currency: ledger.currency ? String(ledger.currency) : null,
              initialBalance: 0,
              createdByUserId: actorUserId,
              updatedByUserId: actorUserId,
            };
            const projectionStatement = db.prepare(
              `INSERT INTO user_account_projection
               (sync_id, user_id, name, account_type, currency, initial_balance, hidden, source_change_id)
               VALUES (?, ?, ?, ?, ?, ?, 0, (SELECT last_insert_rowid()))`
            ).bind(syncId, actorUserId, name, null, payload.currency, 0);
            entries.push({ syncId, payload, projectionStatement, name });
          }
          try {
            const changeIds = await insertImportUserEntitiesBatch(db, actorUserId, 'account', entries, serverNow);
            for (let k = 0; k < entries.length; k++) {
              createdEntities.push({ entityType: 'account', syncId: entries[k].syncId, changeId: changeIds[k] });
            }
          } catch (err) {
            if (err instanceof ImportExecuteError) throw err;
            // 回退逐条执行以定位失败实体并保持原错误语义
            for (const e of entries) {
              let changeId: number;
              try {
                changeId = await insertImportUserEntity(db, actorUserId, 'account', e.syncId, e.payload, e.projectionStatement, serverNow);
              } catch (err2) {
                if (err2 instanceof ImportExecuteError) throw err2;
                throw new ImportExecuteError(
                  'WRITE_ACCOUNT_FAILED', 0, 'account_name',
                  `create account '${e.name}' failed: ${err2 instanceof Error ? err2.message : String(err2)}`, '',
                );
              }
              createdEntities.push({ entityType: 'account', syncId: e.syncId, changeId });
            }
          }
          for (let i = start; i < end; i++) {
            sendEvent('stage', { stage: 'accounts', done: i + 1, total: newAccounts.length });
          }
        }

        // 2. categories
        const newCategories = collectNewCategories(txs, existing.categoryKeys);
        newCategoriesCount = newCategories.length;
        const categorySeenKeys = new Set<string>();
        for (const row of categoryRows) {
          if (row.name) categorySeenKeys.add(categoryEntityKey(row.name.toLowerCase(), row.kind));
        }
        for (let start = 0; start < newCategories.length; start += IMPORT_BATCH_ROWS) {
          const end = Math.min(newCategories.length, start + IMPORT_BATCH_ROWS);
          const entries: Array<{
            syncId: string; payload: Record<string, unknown>; projectionStatement: D1PreparedStatement;
            name: string; kind: string;
          }> = [];
          for (let i = start; i < end; i++) {
            const spec = newCategories[i];
            const dupKey = categoryEntityKey(spec.name.toLowerCase(), spec.kind);
            if (categorySeenKeys.has(dupKey)) {
              throw new ImportExecuteError(
                'WRITE_CATEGORY_FAILED', 0, 'category_name',
                `create category '${spec.name}'/'${spec.kind}' failed: write validation failed: duplicated category`, '',
              );
            }
            let parent: CategorySnapshotRow | null = null;
            if (spec.parentName) {
              const matches = categoryRows.filter((row) =>
                row.kind === spec.kind
                && Number(row.level || 1) === 1
                && !row.parentSyncId
                && !row.parentName
                && row.name === spec.parentName
              );
              if (matches.length !== 1) {
                throw new ImportExecuteError(
                  'WRITE_CATEGORY_FAILED', 0, 'category_name',
                  `create category '${spec.name}'/'${spec.kind}' failed: write validation failed: invalid category parent`, '',
                );
              }
              parent = matches[0];
            }
            const syncId = newSyncId('cat');
            const payload: Record<string, unknown> = ensureMaterialCategoryIcon({
              syncId,
              name: spec.name,
              kind: spec.kind,
              level: spec.parentName ? 2 : 1,
              sortOrder: null,
              icon: null,
              iconType: null,
              customIconPath: null,
              iconCloudFileId: null,
              iconCloudSha256: null,
              parentSyncId: parent ? parent.syncId : null,
              parentName: parent ? parent.name : null,
              createdByUserId: actorUserId,
              updatedByUserId: actorUserId,
            });
            const projectionStatement = db.prepare(
              `INSERT INTO user_category_projection
               (sync_id, user_id, name, kind, level, sort_order, icon, icon_type,
                custom_icon_path, icon_cloud_file_id, icon_cloud_sha256,
                parent_name, parent_sync_id, source_change_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT last_insert_rowid()))`
            ).bind(
              syncId, actorUserId, payload.name, payload.kind, payload.level, payload.sortOrder,
              payload.icon, payload.iconType, payload.customIconPath, payload.iconCloudFileId,
              payload.iconCloudSha256, payload.parentName, payload.parentSyncId,
            );
            entries.push({ syncId, payload, projectionStatement, name: spec.name, kind: spec.kind });
            // 父分类可能在同一批内：构建阶段就写入内存快照，供后续子分类解析 parent
            categorySeenKeys.add(dupKey);
            categoryRows.push({
              syncId,
              name: String(payload.name),
              kind: String(payload.kind),
              level: Number(payload.level),
              parentSyncId: payload.parentSyncId ? String(payload.parentSyncId) : null,
              parentName: payload.parentName ? String(payload.parentName) : null,
            });
          }
          try {
            const changeIds = await insertImportUserEntitiesBatch(db, actorUserId, 'category', entries, serverNow);
            for (let k = 0; k < entries.length; k++) {
              createdEntities.push({ entityType: 'category', syncId: entries[k].syncId, changeId: changeIds[k] });
            }
          } catch (err) {
            if (err instanceof ImportExecuteError) throw err;
            for (const e of entries) {
              let changeId: number;
              try {
                changeId = await insertImportUserEntity(db, actorUserId, 'category', e.syncId, e.payload, e.projectionStatement, serverNow);
              } catch (err2) {
                if (err2 instanceof ImportExecuteError) throw err2;
                throw new ImportExecuteError(
                  'WRITE_CATEGORY_FAILED', 0, 'category_name',
                  `create category '${e.name}'/'${e.kind}' failed: ${err2 instanceof Error ? err2.message : String(err2)}`, '',
                );
              }
              createdEntities.push({ entityType: 'category', syncId: e.syncId, changeId });
            }
          }
          for (let i = start; i < end; i++) {
            sendEvent('stage', { stage: 'categories', done: i + 1, total: newCategories.length });
          }
        }

        // 3. tags（包含 autoTagNames）
        const newTags = collectNewTags(txs, autoTagNames, existing.tagNames);
        newTagsCount = newTags.length;
        const tagSeenLower = new Set([...existing.tagNames].map(n => n.toLowerCase()));
        for (let start = 0; start < newTags.length; start += IMPORT_BATCH_ROWS) {
          const end = Math.min(newTags.length, start + IMPORT_BATCH_ROWS);
          const entries: Array<{ syncId: string; payload: Record<string, unknown>; projectionStatement: D1PreparedStatement; name: string }> = [];
          for (let i = start; i < end; i++) {
            const name = newTags[i];
            if (tagSeenLower.has(name.toLowerCase())) {
              throw new ImportExecuteError(
                'WRITE_TAG_FAILED', 0, 'tag',
                `create tag '${name}' failed: write validation failed: duplicated tag`, '',
              );
            }
            tagSeenLower.add(name.toLowerCase());
            const syncId = newSyncId('tag');
            const payload: Record<string, unknown> = {
              syncId,
              name,
              color: null,
              createdByUserId: actorUserId,
              updatedByUserId: actorUserId,
            };
            const projectionStatement = db.prepare(
              `INSERT INTO user_tag_projection (sync_id, user_id, name, color, source_change_id)
               VALUES (?, ?, ?, ?, (SELECT last_insert_rowid()))`
            ).bind(syncId, actorUserId, name, null);
            entries.push({ syncId, payload, projectionStatement, name });
          }
          try {
            const changeIds = await insertImportUserEntitiesBatch(db, actorUserId, 'tag', entries, serverNow);
            for (let k = 0; k < entries.length; k++) {
              createdEntities.push({ entityType: 'tag', syncId: entries[k].syncId, changeId: changeIds[k] });
            }
          } catch (err) {
            if (err instanceof ImportExecuteError) throw err;
            for (const e of entries) {
              let changeId: number;
              try {
                changeId = await insertImportUserEntity(db, actorUserId, 'tag', e.syncId, e.payload, e.projectionStatement, serverNow);
              } catch (err2) {
                if (err2 instanceof ImportExecuteError) throw err2;
                throw new ImportExecuteError(
                  'WRITE_TAG_FAILED', 0, 'tag',
                  `create tag '${e.name}' failed: ${err2 instanceof Error ? err2.message : String(err2)}`, '',
                );
              }
              createdEntities.push({ entityType: 'tag', syncId: e.syncId, changeId });
            }
          }
          for (let i = start; i < end; i++) {
            sendEvent('stage', { stage: 'tags', done: i + 1, total: newTags.length });
          }
        }

        // #157（对齐上游 _do_execute）：建 (name, kind, parentName) → syncId 索引，导入的交易
        // 带出 category_id（含直接记在一级分类与二级子分类的混合场景）。
        const catExact = new Map<string, string>();
        const catByNameKind = new Map<string, string>();
        for (const row of categoryRows) {
          const sid = row.syncId.trim();
          const cname = row.name.trim();
          const ckind = row.kind.trim();
          const pname = (row.parentName ?? '').trim();
          if (!sid || !cname || !ckind) continue;
          catExact.set(`${cname}\u0000${ckind}\u0000${pname}`, sid);
          const nk = `${cname}\u0000${ckind}`;
          if (!catByNameKind.has(nk)) catByNameKind.set(nk, sid);
        }

        // #41（对齐上游 projection.upsert_tx）：导入交易的账户只带名字，投影按
        //用户级唯一同名补全 account_sync_id（创建完账户后重新查询）。
        const accountRows = await db.prepare(
          'SELECT sync_id, name FROM user_account_projection WHERE user_id = ?'
        ).bind(ledger.user_id).all<{ sync_id: string; name: string | null }>();
        const accountIdsByName = new Map<string, string[]>();
        for (const row of accountRows.results) {
          if (!row.name) continue;
          const name = String(row.name);
          const ids = accountIdsByName.get(name) ?? [];
          ids.push(String(row.sync_id));
          accountIdsByName.set(name, ids);
        }
        const resolveAccountIdByName = (name: string | null | undefined): string | null => {
          if (!name) return null;
          const ids = accountIdsByName.get(name);
          return ids && ids.length === 1 ? ids[0] : null;
        };

        // 4. transactions（按批写入：每批最多 IMPORT_BATCH_ROWS 行；每行 2 条语句 =
        // sync_changes INSERT + read_tx_projection INSERT（source_change_id 取同批上一条
        // last_insert_rowid），整批一次 db.batch 原子执行；逐行 db.batch 会在大文件导入时
        // 撞 Workers 单次调用的 D1 查询上限）
        // 对齐上游 seen_keys：包含已有账本交易 + 本文件即将写入的交易，防止文件内重复行绕过 dedup
        const seenTxKeys = new Set(existing.txKeys);
        let lastStageEmit = 0;
        interface PendingTxInsert {
          syncId: string;
          payload: Record<string, unknown>;
          projectionStatement: D1PreparedStatement;
          sourceRowNumber: number;
          sourceRawLine: string;
        }
        const pendingTxBatch: PendingTxInsert[] = [];
        const flushPendingTxBatch = async (): Promise<void> => {
          if (pendingTxBatch.length === 0) return;
          const entries = pendingTxBatch.splice(0, pendingTxBatch.length);
          const statements: D1PreparedStatement[] = [];
          for (const e of entries) {
            statements.push(
              db.prepare(
                `INSERT INTO sync_changes
                 (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
                 VALUES (?, ?, ?, ?, 'upsert', ?, ?, ?, 'web-import', 'ledger')`
              ).bind(
                ledger.user_id, ledger.id, 'transaction',
                e.syncId, JSON.stringify(e.payload), serverNow, actorUserId,
              ),
              e.projectionStatement,
            );
          }
          try {
            const results = await db.batch(statements);
            for (let k = 0; k < entries.length; k++) {
              const changeId = Number(results[k * 2]?.meta?.last_row_id ?? 0);
              insertedTxs.push({ syncId: entries[k].syncId, changeId });
              imported++;
            }
          } catch (err) {
            if (err instanceof ImportExecuteError) throw err;
            // 回退逐条执行以定位失败交易并保持原错误语义（WRITE_TX_FAILED + 精确 source row）
            for (const e of entries) {
              try {
                const batchResults = await db.batch([
                  db.prepare(
                    `INSERT INTO sync_changes
                     (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_user_id, updated_by_device_id, scope)
                     VALUES (?, ?, ?, ?, 'upsert', ?, ?, ?, 'web-import', 'ledger')`
                  ).bind(
                    ledger.user_id, ledger.id, 'transaction',
                    e.syncId, JSON.stringify(e.payload), serverNow, actorUserId,
                  ),
                  e.projectionStatement,
                ]);
                const changeId = Number(batchResults[0]?.meta?.last_row_id ?? 0);
                insertedTxs.push({ syncId: e.syncId, changeId });
                imported++;
              } catch (err2) {
                if (err2 instanceof ImportExecuteError) throw err2;
                throw new ImportExecuteError(
                  'WRITE_TX_FAILED', e.sourceRowNumber, null,
                  `create transaction failed: ${err2 instanceof Error ? err2.message : String(err2)}`,
                  e.sourceRawLine ?? '',
                );
              }
            }
          }
        };
        for (let i = 0; i < txs.length; i++) {
          const tx = txs[i];

          // Check dedup
          const key = importDedupKey(tx.txType, tx.amount, tx.happenedAt, tx.amountText);
          if (dedupStrategy === 'skip_duplicates' && seenTxKeys.has(key)) {
            skipped++;
          } else {
            seenTxKeys.add(key);
            try {
              // 解析 category_id：精确 (name, kind, parentName) 优先，其次 (name, kind)；转账无分类
              let resolvedCategoryId: string | null = null;
              if (tx.txType !== 'transfer' && tx.categoryName) {
                const pname = (tx.parentCategoryName ?? '').trim();
                resolvedCategoryId = catExact.get(`${tx.categoryName}\u0000${tx.txType}\u0000${pname}`)
                  ?? catByNameKind.get(`${tx.categoryName}\u0000${tx.txType}`)
                  ?? null;
              }
              const categoryId = tx.categoryId ?? resolvedCategoryId;
              const syncId = newSyncId('tx');
              const payload = buildTxPayload(tx, syncId, autoTagNames, categoryId, actorUserId);
              const happenedAt = tx.happenedAt || serverNow;
              const happenedAtStored = toStorageUtcIso(happenedAt) ?? happenedAt;
              const mergedTags = mergeImportTags(tx, autoTagNames);
              const tagsCsv = mergedTags.length ? mergedTags.join(',') : null;
              // 与原版 transaction_normalization 对齐：按交易类型清空无效账户列
              const txAccountCols = normalizeTransactionAccounts(tx.txType, {
                account_sync_id: tx.accountId ?? null,
                account_name: tx.accountName ?? null,
                from_account_sync_id: tx.fromAccountId ?? null,
                from_account_name: tx.fromAccountName ?? null,
                to_account_sync_id: tx.toAccountId ?? null,
                to_account_name: tx.toAccountName ?? null,
              });
              if (!txAccountCols.account_sync_id && txAccountCols.account_name) {
                txAccountCols.account_sync_id = resolveAccountIdByName(txAccountCols.account_name);
              }
              if (!txAccountCols.from_account_sync_id && txAccountCols.from_account_name) {
                txAccountCols.from_account_sync_id = resolveAccountIdByName(txAccountCols.from_account_name);
              }
              if (!txAccountCols.to_account_sync_id && txAccountCols.to_account_name) {
                txAccountCols.to_account_sync_id = resolveAccountIdByName(txAccountCols.to_account_name);
              }

              // sync_changes + projection 同批原子写入（source_change_id 取同批上一条
              // sync_changes INSERT 的 last_insert_rowid()）
              const projectionStatement = db.prepare(
                `INSERT INTO read_tx_projection
                 (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note,
                  category_sync_id, category_name, category_kind,
                  account_sync_id, account_name,
                  from_account_sync_id, from_account_name,
                  to_account_sync_id, to_account_name,
                  tags_csv, tag_sync_ids_json, tx_index, source_change_id,
                  exclude_from_stats, exclude_from_budget,
                  created_by_user_id, last_edited_by_user_id,
                  currency_code, native_amount)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT last_insert_rowid()),
                  ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(ledger_id, sync_id) DO UPDATE SET
                  user_id = excluded.user_id,
                  tx_type = excluded.tx_type,
                  amount = excluded.amount,
                  happened_at = excluded.happened_at,
                  note = excluded.note,
                  category_sync_id = excluded.category_sync_id,
                  category_name = excluded.category_name,
                  category_kind = excluded.category_kind,
                  account_sync_id = excluded.account_sync_id,
                  account_name = excluded.account_name,
                  from_account_sync_id = excluded.from_account_sync_id,
                  from_account_name = excluded.from_account_name,
                  to_account_sync_id = excluded.to_account_sync_id,
                  to_account_name = excluded.to_account_name,
                  tags_csv = excluded.tags_csv,
                  tag_sync_ids_json = excluded.tag_sync_ids_json,
                  tx_index = excluded.tx_index,
                  source_change_id = excluded.source_change_id,
                  exclude_from_stats = excluded.exclude_from_stats,
                  exclude_from_budget = excluded.exclude_from_budget,
                  created_by_user_id = excluded.created_by_user_id,
                  last_edited_by_user_id = excluded.last_edited_by_user_id,
                  currency_code = excluded.currency_code,
                  native_amount = excluded.native_amount`
              ).bind(
                ledger.id, syncId, ledger.user_id,
                tx.txType, tx.amount, happenedAtStored,
                tx.note ?? null,
                categoryId, tx.categoryName ?? null, tx.categoryKind ?? (tx.txType !== 'transfer' ? tx.txType : null),
                txAccountCols.account_sync_id, txAccountCols.account_name,
                txAccountCols.from_account_sync_id, txAccountCols.from_account_name,
                txAccountCols.to_account_sync_id, txAccountCols.to_account_name,
                tagsCsv, tx.tagIds ? JSON.stringify(tx.tagIds) : null,
                0,
                // 对齐上游导入（缺省 False）；列是 NOT NULL，缺省不能绑 NULL
                tx.excludeFromStats ? 1 : 0,
                tx.excludeFromBudget ? 1 : 0,
                userId, userId,
                // 对齐上游 _build_tx_payload：导入有意不填 native_amount，
                // 读取端 COALESCE 回退 amount；App 可后续按汇率补折算
                tx.currencyCode ?? null, tx.nativeAmount ?? null,
              );
              pendingTxBatch.push({
                syncId,
                payload,
                projectionStatement,
                sourceRowNumber: tx.sourceRowNumber,
                sourceRawLine: tx.sourceRawLine ?? '',
              });
              if (pendingTxBatch.length >= IMPORT_BATCH_ROWS) {
                await flushPendingTxBatch();
              }
            } catch (err) {
              if (err instanceof ImportExecuteError) throw err;
              throw new ImportExecuteError(
                'WRITE_TX_FAILED', tx.sourceRowNumber, null,
                `create transaction failed: ${err instanceof Error ? err.message : String(err)}`,
                tx.sourceRawLine ?? '',
              );
            }
          }

          const processed = i + 1;
          if (processed - lastStageEmit >= 100 || processed === txs.length) {
            lastStageEmit = processed;
            sendEvent('stage', {
              stage: 'transactions',
              done: processed,
              total: txs.length,
              skipped,
            });
          }
        }
        await flushPendingTxBatch();

        // 5. new_change_id：本次写入的最大 change_id；无写入时回退 ledger 最新值
        const emittedIds = [
          ...createdEntities.map(e => e.changeId),
          ...insertedTxs.map(t => t.changeId),
        ].filter(id => Number.isFinite(id) && id > 0);
        let newChangeId = emittedIds.length ? Math.max(...emittedIds) : 0;
        if (!newChangeId) {
          const latest = await db.prepare(
            'SELECT MAX(change_id) AS max_id FROM sync_changes WHERE ledger_id = ?'
          ).bind(ledger.id).first<{ max_id: number | null }>();
          newChangeId = Number(latest?.max_id ?? 0);
        }

        try {
          await db.prepare(
            `INSERT INTO audit_logs (user_id, ledger_id, action, metadata_json)
             VALUES (?, ?, 'web_import_csv', ?)`
          ).bind(
            userId,
            ledger.id,
            JSON.stringify({
              ledgerId: ledger.external_id,
              newChangeId,
              createdTxCount: imported,
              skippedCount: skipped,
              newAccounts,
              newCategoriesCount,
              newTagsCount,
              dedupStrategy,
              autoTagNames,
            }),
          ).run();
        } catch (auditErr) {
          serverLogger.warn('import.execute', `audit log failed: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`);
        }

        // 对齐上游：成功完成后 consume token（后续 preview/execute 返回 410）
        session.status = 'done';
        try {
          await deleteSession(c.env, userId, token);
        } catch {
          // 清理失败时至少保留 done 状态，preview/execute 仍会拒绝复用 token
          try { await saveSession(c.env, userId, session); } catch { /* ignore */ }
        }

        // 对齐上游：commit 后广播 sync_change 给账本 owner
        try {
          const wsPayload = {
            type: 'sync_change',
            ledgerId: ledger.external_id,
            serverTimestamp: toPythonUtcIso(new Date()),
          };
          const doId = c.env.BEECOUNT_DO.idFromName(`ws-${ledger.user_id}`);
          const doStub = c.env.BEECOUNT_DO.get(doId);
          await doStub.fetch(new Request('https://dummy/broadcast', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: JSON.stringify(wsPayload) }),
          }));
        } catch { /* broadcast best-effort */ }

        sendEvent('complete', {
          created_tx_count: imported,
          skipped_count: skipped,
          new_change_id: newChangeId,
        });
        controller.close();
      } catch (err) {
        try {
          await rollbackImportWrites(db, ledger.id, actorUserId, createdEntities, insertedTxs);
        } catch { /* ignore rollback errors */ }
        session.status = 'pending';
        try {
          await saveSession(c.env, userId, session);
        } catch { /* ignore save errors */ }
        if (err instanceof ImportExecuteError) {
          sendEvent('error', {
            code: err.code,
            row_number: err.rowNumber,
            field_name: err.fieldName,
            message: err.message,
            raw_line: err.rawLine.slice(0, 300),
          });
        } else {
          serverLogger.warn('import.execute', `unknown error: ${err instanceof Error ? err.message : String(err)}`);
          sendEvent('error', {
            code: 'WRITE_UNKNOWN',
            row_number: 0,
            field_name: null,
            message: err instanceof Error ? err.message : String(err),
            raw_line: '',
          });
        }
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
});

// ==================== DELETE /{token} ====================

importRouter.delete('/:token', async (c) => {
  const denied = requireAnyScopes(c, ['web_write'], allowAppRwScopes(c) ? ['app_write'] : []);
  if (denied) return denied;
  const userId = c.get('userId');
  const token = c.req.param('token');

  // 对齐原版 cancel_token:删除 token,返回 cancelled 布尔
  const session = await getSession(c.env, userId, token);
  let cancelled = false;
  if (session) {
    await deleteSession(c.env, userId, token);
    cancelled = true;
  }

  return c.json({ cancelled });
});

export default importRouter;