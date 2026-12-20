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
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { newSyncId } from '../lib/sync-id';
import { parseCsvText, detectSourceFormat, suggestMapping } from '../services/import_data/parser';
import { applyMapping } from '../services/import_data/transformer';
import { buildExistingSets, computeStats } from '../services/import_data/stats';
import type { ImportFieldMapping, ImportData, ImportTransaction } from '../services/import_data/schema';
import { makeDefaultMapping, isMappingComplete } from '../services/import_data/schema';
import { serverLogger } from '../lib/logger';
import { normalizeTransactionAccounts } from '../lib/transaction-normalization';
import { httpError, httpErrorPayload, validationError } from '../lib/http-error';

function nowUtc(): string { return new Date().toISOString(); }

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
  await doStub.fetch('http://do/import/delete', {
    method: 'POST',
    body: JSON.stringify({ token }),
    headers: { 'Content-Type': 'application/json' },
  });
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
  tz_offset_minutes: z.number().nullable().optional(),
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

function buildTxPayload(tx: ImportTransaction, autoTags: string[], categoryId: string | null = null): Record<string, unknown> {
  const allTags = [...new Set([...tx.tagNames, ...autoTags])];
  return {
    type: tx.txType,
    amount: tx.amount,
    happenedAt: tx.happenedAt.slice(0, 10),
    note: tx.note ?? null,
    categoryName: tx.categoryName ?? null,
    // #157：导入交易带出 category_id（能解析到字典时），App 端按 ID 关联分类
    ...(categoryId ? { categoryId } : {}),
    accountName: tx.accountName ?? null,
    fromAccountName: tx.fromAccountName ?? null,
    toAccountName: tx.toAccountName ?? null,
    currencyCode: tx.currencyCode ?? null,
    tags: allTags.length ? allTags : undefined,
  };
}

// ==================== POST /upload ====================

importRouter.post('/upload', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;

  const formData = await c.req.formData();
  const file = formData.get('file') as File | null;
  // 对齐原版 File(...) 必填：缺失 → 422 验证 envelope
  if (!file) return validationError(c, [{
    type: 'missing',
    loc: ['body', 'file'],
    msg: 'Field required',
    input: null,
  }]);

  const fileName = file.name || 'import.csv';
  const fileBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(fileBuffer);

  // 对齐原版：空文件 → IMPORT_EMPTY_FILE（dict detail 无 message 键 → "Request failed"）
  if (!bytes.length) {
    return c.json({
      ...httpErrorPayload(400, 'Request failed', c.req.header('cf-ray') || ''),
      error_code: 'IMPORT_EMPTY_FILE',
    }, 400);
  }

  // 对齐原版 import 上传错误：dict detail 无 message 键 → envelope message "Request failed"，
  // error_code 等作为顶层额外字段（_http_exception_handler 的 extra_fields 语义）
  if (bytes.length > 10 * 1024 * 1024) {
    return c.json({
      ...httpErrorPayload(413, 'Request failed', c.req.header('cf-ray') || ''),
      error_code: 'IMPORT_FILE_TOO_LARGE',
      limit_bytes: 10 * 1024 * 1024,
    }, 413);
  }

  // 读取前端的 target_ledger_id（原版 Python 支持从 formData 获取）
  const formTargetLedgerId = (formData.get('target_ledger_id') as string) || null;
  // 客户端本地时区相对 UTC 的分钟偏移（东为正，UTC+8 = 480）— issue #314
  const formTzOffset = (formData.get('tz_offset_minutes') as string) || null;

  const isXlsx = fileName.toLowerCase().endsWith('.xlsx') ||
    (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04);

  let importData: ImportData;
  if (isXlsx) {
    // 使用 xlsx 库解析 Excel 文件
    let text: string;
    try {
      const XLSX = require('xlsx');
      const wb = XLSX.read(fileBuffer, { type: 'array' });
      // 对齐原版 parse_excel_bytes：无 sheet → 空 rows（走到下方 IMPORT_NO_ROWS）；
      // 多 sheet 只取第一个，后续 sheet 静默忽略
      const firstSheet = wb.Sheets[wb.SheetNames[0]];
      const jsonData = firstSheet ? XLSX.utils.sheet_to_json(firstSheet, { header: 1 }) : [];
      // 转换为 CSV 格式文本，再用 parseCsvText 解析
      text = (jsonData as any[]).map((row: any) => (Array.isArray(row) ? row.join(',') : '')).join('\n');
    } catch (exc) {
      // 对齐原版 except RuntimeError：detail={"error_code":…, "message": str(exc)}
      // → envelope message 为异常原文
      serverLogger.warn('import.xlsx', `import.xlsx parse failed: ${(exc as Error).message}`);
      return c.json({
        ...httpErrorPayload(400, (exc as Error).message, c.req.header('cf-ray') || ''),
        error_code: 'IMPORT_XLSX_PARSE_FAILED',
      }, 400);
    }
    importData = parseCsvText(text);
  } else {
    // Try UTF-8 first, then GBK
    let text: string;
    try {
      text = new TextDecoder('utf-8').decode(bytes);
      // 验证是否为有效 UTF-8（含有非法替换字符则 fallback 到 GBK）
      if (text.includes('\uFFFD')) throw new Error('invalid utf-8');
    } catch {
      try {
        text = new TextDecoder('gbk').decode(bytes);
      } catch {
        // 对齐原版：dict detail 无 message 键 → "Request failed"
        return c.json({
          ...httpErrorPayload(400, 'Request failed', c.req.header('cf-ray') || ''),
          error_code: 'IMPORT_DECODE_FAILED',
        }, 400);
      }
    }
    importData = parseCsvText(text);
  }

  if (!importData.rows.length) {
    // 对齐原版：dict detail 无 message 键 → "Request failed"
    return c.json({
      ...httpErrorPayload(400, 'Request failed', c.req.header('cf-ray') || ''),
      error_code: 'IMPORT_NO_ROWS',
    }, 400);
  }

  if (importData.rows.length > 50000) {
    // 对齐原版：413 + dict detail（无 message）→ "Request failed" + limit_rows 额外字段；
    // _STATUS_ERROR_CODE_MAP 无 413 → code 兜底 INTERNAL_ERROR，与原版一致
    return c.json({
      ...httpErrorPayload(413, 'Request failed', c.req.header('cf-ray') || ''),
      error_code: 'IMPORT_TOO_MANY_ROWS',
      limit_rows: 50000,
    }, 413);
  }

  // 把客户端时区偏移写进 suggested_mapping — sample_transactions / 后续
  // preview / execute 全程继承（对齐原版 endpoints.py upload）
  if (formTzOffset !== null && formTzOffset !== '') {
    const tzNum = Number(formTzOffset);
    if (Number.isFinite(tzNum)) importData.suggestedMapping.tzOffsetMinutes = tzNum;
  }

  const token = randomUUID();
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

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
  const sampleTxs = applyMapping(importData.rows, importData.suggestedMapping);
  const sampleTransactions = sampleTxs.slice(0, 10).map(tx => ({
    tx_type: tx.txType,
    amount: String(tx.amount),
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
  let expenseTotal = 0, incomeTotal = 0, transferCount = 0;
  let timeMin: string | null = null, timeMax: string | null = null;
  const catSet = new Set<string>(), acctSet = new Set<string>(), tagSet = new Set<string>();
  let matchedAccountNames: string[] = [];
  let matchedCategoryNames: string[] = [];
  let matchedTagNames: string[] = [];
  let skippedDedup = 0;

  let existing = { txKeys: new Set<string>(), categoryNames: new Set<string>(), accountNames: new Set<string>(), tagNames: new Set<string>() };
  if (formTargetLedgerId) {
    existing = await buildExistingSets(db, formTargetLedgerId);
  }

  for (const tx of sampleTxs) {
    const amt = Number(tx.amount) || 0;
    if (tx.txType === 'expense') expenseTotal += amt;
    else if (tx.txType === 'income') incomeTotal += amt;
    else if (tx.txType === 'transfer') transferCount++;
    if (!timeMin || tx.happenedAt < timeMin) timeMin = tx.happenedAt;
    if (!timeMax || tx.happenedAt > timeMax) timeMax = tx.happenedAt;
    if (tx.categoryName) catSet.add(tx.categoryName);
    if (tx.accountName) acctSet.add(tx.accountName);
    if (tx.fromAccountName) acctSet.add(tx.fromAccountName);
    if (tx.toAccountName) acctSet.add(tx.toAccountName);
    for (const t of tx.tagNames) tagSet.add(t);

    // 计算匹配数
    if (formTargetLedgerId) {
      const key = `${tx.amount}|${(tx.happenedAt || '').slice(0, 10)}`;
      if (existing.txKeys.has(key)) skippedDedup++;
      if (tx.accountName && existing.accountNames.has(tx.accountName)) matchedAccountNames.push(tx.accountName);
      if (tx.categoryName && existing.categoryNames.has(tx.categoryName)) matchedCategoryNames.push(tx.categoryName);
      for (const t of tx.tagNames) {
        if (existing.tagNames.has(t)) matchedTagNames.push(t);
      }
    }
  }

  const newAccountNames = [...acctSet].filter(n => !existing.accountNames.has(n));

  return c.json({
    import_token: token,
    expires_at: expiresAt,
    source_format: importData.sourceFormat,
    headers: importData.headers,
    suggested_mapping: mappingToPayload(importData.suggestedMapping),
    current_mapping: mappingToPayload(importData.suggestedMapping),
    target_ledger_id: formTargetLedgerId,
    dedup_strategy: 'skip_duplicates',
    auto_tag_names: [],
    stats: {
      total_rows: importData.rows.length,
      time_range_start: timeMin ? timeMin.slice(0, 10) : null,
      time_range_end: timeMax ? timeMax.slice(0, 10) : null,
      total_signed_amount: String(incomeTotal - expenseTotal),
      by_type: {
        expense_count: sampleTxs.filter(t => t.txType === 'expense').length,
        expense_total: String(expenseTotal),
        income_count: sampleTxs.filter(t => t.txType === 'income').length,
        income_total: String(incomeTotal),
        transfer_count: transferCount,
      },
      accounts: {
        new_names: [...new Set(formTargetLedgerId ? newAccountNames : [...acctSet])],
        matched_names: [...new Set(matchedAccountNames)],
      },
      categories: {
        new_names: [...new Set(formTargetLedgerId ? [...catSet].filter(n => !existing.categoryNames.has(n)) : [...catSet])],
        matched_names: [...new Set(matchedCategoryNames)],
      },
      tags: {
        new_names: [...new Set(formTargetLedgerId ? [...tagSet].filter(t => !existing.tagNames.has(t)) : [...tagSet])],
        matched_names: [...new Set(matchedTagNames)],
      },
      skipped_dedup: skippedDedup,
      parse_errors: [],
      parse_errors_total: 0,
      parse_warnings: importData.parseWarnings,
      parse_warnings_total: importData.parseWarnings.length,
    },
    sample_rows: importData.rows.slice(0, 10).map(r => r.cells),
    sample_transactions: sampleTransactions,
  });
});

// ==================== POST /{token}/preview ====================

importRouter.post('/:token/preview', zValidator('json', ImportPreviewSchema), async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const token = c.req.param('token');
  const req = c.req.valid('json');

  const session = await getSession(c.env, userId, token);
  // 对齐原版：410 + dict detail 无 message 键 → "Request failed"
  if (!session) return c.json({ ...httpErrorPayload(410, 'Request failed', c.req.header('cf-ray') || ''), error_code: 'IMPORT_TOKEN_EXPIRED' }, 410);
  if (session.status === 'cancelled') return c.json({ ...httpErrorPayload(410, 'Request failed', c.req.header('cf-ray') || ''), error_code: 'IMPORT_TOKEN_EXPIRED' }, 410);

  const mapping = req.mapping ? mappingToInternal(req.mapping as Record<string, unknown>) : session.mapping;
  const targetLedgerId = req.target_ledger_id ?? session.targetLedgerId;
  const dedupStrategy = req.dedup_strategy ?? session.dedupStrategy;
  const autoTagNames = req.auto_tag_names ?? session.autoTagNames;

  console.log('[IMPORT] Preview targetLedgerId:', targetLedgerId, 'req:', req.target_ledger_id, 'session:', session.targetLedgerId);

  // Apply mapping
  const txs = applyMapping(session.data.rows, mapping);

  // Compute stats
  let existing = { txKeys: new Set<string>(), categoryNames: new Set<string>(), accountNames: new Set<string>(), tagNames: new Set<string>() };
  if (targetLedgerId) {
    existing = await buildExistingSets(db, targetLedgerId);
  }
  const stats = computeStats(txs, existing, session.data.rows, mapping);

  // Update session
  session.mapping = mapping;
  session.targetLedgerId = targetLedgerId;
  session.dedupStrategy = dedupStrategy;
  session.autoTagNames = autoTagNames;
  session.status = 'previewed';
  await saveSession(c.env, userId, session);

  // 计算新增字段
  let expenseTotal = 0, incomeTotal = 0, transferCount = 0;
  let timeMin: string | null = null, timeMax: string | null = null;
  for (const tx of txs) {
    const amt = Number(tx.amount) || 0;
    if (tx.txType === 'expense') expenseTotal += amt;
    else if (tx.txType === 'income') incomeTotal += amt;
    else if (tx.txType === 'transfer') transferCount++;
    if (!timeMin || tx.happenedAt < timeMin) timeMin = tx.happenedAt;
    if (!timeMax || tx.happenedAt > timeMax) timeMax = tx.happenedAt;
  }

  // 计算新账/匹配账
  const newAccountNames: string[] = [];
  const matchedAccountNames: string[] = [];
  const newCategoryNames: string[] = [];
  const matchedCategoryNames: string[] = [];
  const newTagNames: string[] = [];
  const matchedTagNames: string[] = [];
  if (targetLedgerId) {
    for (const tx of txs) {
      if (tx.accountName) {
        if (existing.accountNames.has(tx.accountName)) matchedAccountNames.push(tx.accountName);
        else newAccountNames.push(tx.accountName);
      }
      if (tx.categoryName) {
        if (existing.categoryNames.has(tx.categoryName)) matchedCategoryNames.push(tx.categoryName);
        else newCategoryNames.push(tx.categoryName);
      }
      for (const t of tx.tagNames) {
        if (existing.tagNames.has(t)) matchedTagNames.push(t);
        else newTagNames.push(t);
      }
    }
  }

  return c.json({
    import_token: token,
    expires_at: session.expiresAt,
    source_format: session.data.sourceFormat,
    headers: session.data.headers,
    suggested_mapping: mappingToPayload(session.data.suggestedMapping),
    current_mapping: mappingToPayload(mapping),
    target_ledger_id: targetLedgerId,
    dedup_strategy: dedupStrategy,
    auto_tag_names: autoTagNames,
    stats: {
      total_rows: txs.length,
      time_range_start: timeMin ? timeMin.slice(0, 10) : null,
      time_range_end: timeMax ? timeMax.slice(0, 10) : null,
      total_signed_amount: String(incomeTotal - expenseTotal),
      by_type: {
        expense_count: txs.filter(t => t.txType === 'expense').length,
        expense_total: String(expenseTotal),
        income_count: txs.filter(t => t.txType === 'income').length,
        income_total: String(incomeTotal),
        transfer_count: transferCount,
      },
      accounts: { new_names: [...new Set(newAccountNames)], matched_names: [...new Set(matchedAccountNames)] },
      categories: { new_names: [...new Set(newCategoryNames)], matched_names: [...new Set(matchedCategoryNames)] },
      tags: { new_names: [...new Set(newTagNames)], matched_names: [...new Set(matchedTagNames)] },
      skipped_dedup: stats.duplicateCount,
      parse_errors: [],
      parse_errors_total: 0,
      parse_warnings: session.data.parseWarnings,
      parse_warnings_total: session.data.parseWarnings.length,
    },
    sample_transactions: txs.slice(0, 10).map(tx => ({
      tx_type: tx.txType,
      amount: String(tx.amount),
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
    time_range: {
      start: timeMin ? timeMin.slice(0, 10) : null,
      end: timeMax ? timeMax.slice(0, 10) : null,
    },
  });
});

// ==================== POST /{token}/execute ====================

importRouter.post('/:token/execute', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const token = c.req.param('token');

  const session = await getSession(c.env, userId, token);
  // 对齐原版：取消即删 token，token 不存在/已取消 → 410 IMPORT_TOKEN_EXPIRED（"Request failed"）
  if (!session || session.status === 'cancelled') {
    return c.json({ ...httpErrorPayload(410, 'Request failed', c.req.header('cf-ray') || ''), error_code: 'IMPORT_TOKEN_EXPIRED' }, 410);
  }
  if (session.status === 'executing') return httpError(c, 409, 'Import already in progress');

  const mapping = session.mapping;
  const targetLedgerId = session.targetLedgerId;
  const dedupStrategy = session.dedupStrategy;
  const autoTagNames = session.autoTagNames;

  if (!targetLedgerId) {
    // 对齐原版 execute：IMPORT_NO_TARGET_LEDGER（dict 无 message → "Request failed"）
    return c.json({
      ...httpErrorPayload(400, 'Request failed', c.req.header('cf-ray') || ''),
      error_code: 'IMPORT_NO_TARGET_LEDGER',
    }, 400);
  }

  // Validate ledger access（支持所有者 + 共享成员）
  const ledger = await db
    .prepare('SELECT l.id, l.external_id, l.user_id FROM ledgers l WHERE l.external_id = ? AND (l.user_id = ? OR l.id IN (SELECT ledger_id FROM ledger_members WHERE user_id = ?))')
    .bind(targetLedgerId, userId, userId)
    .first<{ id: string; external_id: string; user_id: string }>();

  if (!ledger) {
    // 对齐原版 _resolve_target_ledger：404 + dict 无 message → "Request failed"（code 走 404 → NOT_FOUND）
    return c.json({
      ...httpErrorPayload(404, 'Request failed', c.req.header('cf-ray') || ''),
      error_code: 'IMPORT_LEDGER_NOT_FOUND',
    }, 404);
  }

  // Mark as executing
  session.status = 'executing';
  session.mapping = mapping;
  session.targetLedgerId = targetLedgerId;
  session.dedupStrategy = dedupStrategy;
  session.autoTagNames = autoTagNames;
  await saveSession(c.env, userId, session);

  // Apply mapping
  const txs = applyMapping(session.data.rows, mapping);

  // Get existing sets for dedup
  const existing = await buildExistingSets(db, targetLedgerId);

  // SSE stream for execution progress
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event: string, data: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch { /* ignore */ }
      };

      let insertedChangeIds: number[] = [];
      let insertedSyncIds: string[] = [];
      try {
        let imported = 0;
        let skipped = 0;
        let errors: Array<{ row: number; message: string }> = [];
        insertedChangeIds = [];
        insertedSyncIds = [];

        // #157（对齐上游 _do_execute）：建 (name, kind, parentName) → syncId 索引，导入的交易
        // 带出 category_id（含直接记在一级分类与二级子分类的混合场景）。分类按账本 owner 字典。
        const ownerCatRows = await db.prepare(
          'SELECT sync_id, name, kind, parent_name FROM user_category_projection WHERE user_id = ?'
        ).bind(ledger.user_id).all<{ sync_id: string; name: string | null; kind: string | null; parent_name: string | null }>();
        const catExact = new Map<string, string>();
        const catByNameKind = new Map<string, string>();
        for (const row of ownerCatRows.results) {
          const sid = String(row.sync_id ?? '').trim();
          const cname = String(row.name ?? '').trim();
          const ckind = String(row.kind ?? '').trim();
          const pname = String(row.parent_name ?? '').trim();
          if (!sid || !cname || !ckind) continue;
          catExact.set(`${cname}\u0000${ckind}\u0000${pname}`, sid);
          const nk = `${cname}\u0000${ckind}`;
          if (!catByNameKind.has(nk)) catByNameKind.set(nk, sid);
        }

        for (let i = 0; i < txs.length; i++) {
          const tx = txs[i];

          // Check dedup
          const key = `${tx.amount}|${(tx.happenedAt || '').slice(0, 10)}`;
          if (dedupStrategy === 'skip_duplicates' && existing.txKeys.has(key)) {
            skipped++;
            continue;
          }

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
            const payload = buildTxPayload(tx, autoTagNames, categoryId);
            const syncId = newSyncId('tx');
            const now = nowUtc();
            const happenedAt = (tx.happenedAt || now).slice(0, 10);
            const allTags = [...new Set([...tx.tagNames, ...autoTagNames])];
            const tagsCsv = allTags.length ? allTags.join(',') : null;
            // 与原版 transaction_normalization 对齐：按交易类型清空无效账户列
            const txAccountCols = normalizeTransactionAccounts(tx.txType, {
              account_sync_id: tx.accountId ?? null,
              account_name: tx.accountName ?? null,
              from_account_sync_id: tx.fromAccountId ?? null,
              from_account_name: tx.fromAccountName ?? null,
              to_account_sync_id: tx.toAccountId ?? null,
              to_account_name: tx.toAccountName ?? null,
            });

            // sync_changes + projection 同事务原子写入
            const batchResults = await db.batch([
              db.prepare(
                `INSERT INTO sync_changes
                 (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_device_id, scope)
                 VALUES (?, ?, ?, ?, 'upsert', ?, ?, 'web-import', 'ledger')`
              ).bind(
                userId, ledger.id, 'transaction',
                syncId, JSON.stringify(payload), now,
              ),
              db.prepare(
                `INSERT OR REPLACE INTO read_tx_projection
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
                  ?, ?, ?, ?, ?, ?)`
              ).bind(
                ledger.id, syncId, userId,
                tx.txType, tx.amount, happenedAt,
                tx.note ?? null,
                categoryId, tx.categoryName ?? null, tx.categoryKind ?? (categoryId ? tx.txType : null),
                txAccountCols.account_sync_id, txAccountCols.account_name,
                txAccountCols.from_account_sync_id, txAccountCols.from_account_name,
                txAccountCols.to_account_sync_id, txAccountCols.to_account_name,
                tagsCsv, tx.tagIds ? JSON.stringify(tx.tagIds) : null,
                0,
                // 对齐上游导入（缺省 False）；列是 NOT NULL，缺省不能绑 NULL
                tx.excludeFromStats ? 1 : 0,
                tx.excludeFromBudget ? 1 : 0,
                userId, userId,
                tx.currencyCode ?? null, tx.nativeAmount ?? tx.amount,
              ),
            ]);

            const changeId = batchResults[0].meta.last_row_id as number;
            if (changeId) {
              insertedChangeIds.push(changeId);
              insertedSyncIds.push(syncId);
            }

            imported++;
          } catch (err) {
            errors.push({ row: tx.sourceRowNumber, message: String(err) });
          }

          // Send progress every 10 rows
          if (i % 10 === 0 || i === txs.length - 1) {
            sendEvent('progress', {
              total: txs.length,
              imported,
              skipped,
              errors: errors.length,
              errors_detail: errors.slice(-5),
            });
          }
        }

        // 如果有错误且已导入部分数据，回滚（分块批量删除，同事务原子）
        if (errors.length > 0 && insertedChangeIds.length > 0) {
          const rollbackStmts: any[] = [];
          for (let i = 0; i < insertedChangeIds.length; i++) {
            rollbackStmts.push(
              db.prepare('DELETE FROM sync_changes WHERE change_id = ?').bind(insertedChangeIds[i]),
            );
            if (insertedSyncIds[i]) {
              rollbackStmts.push(
                db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?').bind(ledger.id, insertedSyncIds[i]),
              );
            }
          }
          for (let i = 0; i < rollbackStmts.length; i += 100) {
            await db.batch(rollbackStmts.slice(i, i + 100));
          }
          sendEvent('error', {
            message: `Import failed after ${imported} rows. Rolled back ${insertedChangeIds.length} changes.`,
            errors_detail: errors.slice(0, 20),
          });
          controller.close();
          return;
        }

        // 完成回滚后标记 session
        if (errors.length > 0) {
          session.status = 'pending';
        } else {
          session.status = 'done';
        }
        await saveSession(c.env, userId, session);

        sendEvent('complete', {
          created_tx_count: imported,
          skipped_count: skipped,
          new_change_id: 0,
        });
        controller.close();
      } catch (err) {
        // 回滚已插入的数据
        try {
          for (let i = 0; i < insertedChangeIds.length; i++) {
            await db.prepare('DELETE FROM sync_changes WHERE change_id = ?').bind(insertedChangeIds[i]).run();
            if (insertedSyncIds[i]) {
              await db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?').bind(ledger.id, insertedSyncIds[i]).run();
            }
          }
        } catch { /* ignore rollback errors */ }
        session.status = 'pending';
        await saveSession(c.env, userId, session);
        sendEvent('error', { message: String(err), rolled_back: insertedChangeIds.length });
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