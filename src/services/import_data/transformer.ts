/**
 * 字段映射转换器 — 对齐原版 Python services/import_data/transformer.py
 * 将 ParsedRow + ImportFieldMapping → ImportTransaction[]
 */

import type {
  ParsedRow,
  ImportFieldMapping,
  ImportTransaction,
  ImportError,
  ParseWarning,
} from './schema';
import { isMappingComplete } from './schema';
import {
  decimalAbs,
  decimalNeg,
  decimalToString,
  parseDecimalString,
} from './decimal';

export interface ApplyMappingResult {
  txs: ImportTransaction[];
  errors: ImportError[];
  warnings: ParseWarning[];
}

/** 对齐上游 _parse_amount：严格数字解析；返回 null 表示非法金额。 */
function parseAmount(
  value: string,
  stripCurrency: boolean,
): { amount: number; text: string; isNegative: boolean } | null {
  let cleaned = (value || '').trim();
  if (!cleaned) return null;
  const isNegative = cleaned.startsWith('-') || cleaned.startsWith('−');
  if (stripCurrency) {
    cleaned = cleaned.replace(/[¥￥$€£,\s]/g, '');
  }
  cleaned = cleaned.replace(/−/g, '-'); // U+2212 → ASCII '-'
  // Python Decimal 允许并忽略数字中的下划线（如 1_000）
  cleaned = cleaned.replace(/_/g, '');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  const dec = parseDecimalString(cleaned);
  if (!dec) return null;
  return { amount: num, text: decimalToString(dec), isNegative };
}

// 候选时间格式 — 对齐原版 transformer.py _DATETIME_CANDIDATES
const AUTO_DATETIME_FORMATS = [
  'YYYY-MM-DD HH:mm:ss',
  'YYYY-MM-DD HH:mm',
  'YYYY-MM-DDTHH:mm:ss',
  'YYYY-MM-DDTHH:mm:ssZ',
  'YYYY-MM-DDTHH:mm:ss%z',
  'YYYY/MM/DD HH:mm:ss',
  'YYYY/MM/DD HH:mm',
  'YYYY-MM-DD',
  'YYYY/MM/DD',
  'DD/MM/YYYY HH:mm',
  'DD/MM/YYYY',
  'MM/DD/YYYY HH:mm',
  'MM/DD/YYYY',
];

interface DateParts {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
  s: number;
  micros: number;
  tzMinutes: number | null;
}

const TOKEN_RE = /(YYYY|YY|MM|DD|HH|mm|ss|%f|%z)/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Python strptime 格式(%m/%d/%Y)与人类可读格式(MM/DD/YYYY)统一成 token 格式
function normalizeFormat(fmt: string): string {
  return fmt
    .replace(/%M/g, 'mm') // 分钟先于 %m(月),避免误替换
    .replace(/%m/g, 'MM')
    .replace(/%Y/g, 'YYYY')
    .replace(/%y/g, 'YY')
    .replace(/%d/g, 'DD')
    .replace(/%H/g, 'HH')
    .replace(/%S/g, 'ss');
}

function parseWithFormat(s: string, fmt: string): DateParts | null {
  const f = normalizeFormat(fmt);
  let tzMinutes: number | null = null;
  // 字面量 Z 在 strptime 中只是普通匹配字符，不产生 tzinfo（仍按客户端 offset 本地化）
  const caps: Array<'y' | 'm' | 'd' | 'h' | 'min' | 's' | 'f' | 'tz'> = [];
  let re = '';
  let last = 0;
  let twoDigitYear = false;
  for (const m of f.matchAll(TOKEN_RE)) {
    re += escapeRegExp(f.slice(last, m.index));
    const tok = m[0];
    if (tok === 'YYYY') {
      re += '(\\d{4})';
      caps.push('y');
    } else if (tok === 'YY') {
      re += '(\\d{2})';
      caps.push('y');
      twoDigitYear = true;
    } else if (tok === '%z') {
      // Python strptime %z：大写 Z 或 ±HHMM/±HH:MM[:SS[.ffffff]]（冒号须一致）
      re += '(Z|[+-]\\d{2}(?:\\d{2}(?:\\d{2}(?:\\.\\d{1,6})?)?|:\\d{2}(?::\\d{2}(?:\\.\\d{1,6})?)?)?)';
      caps.push('tz');
    } else if (tok === '%f') {
      re += '(\\d{1,6})';
      caps.push('f');
    } else {
      re += '(\\d{1,2})';
      caps.push(tok === 'MM' ? 'm' : tok === 'DD' ? 'd' : tok === 'HH' ? 'h' : tok === 'mm' ? 'min' : 's');
    }
    last = m.index + tok.length;
  }
  re += escapeRegExp(f.slice(last));
  const m = s.match(new RegExp('^' + re + '$', 'i'));
  if (!m) return null;
  const num = (name: 'y' | 'm' | 'd' | 'h' | 'min' | 's') => {
    const idx = caps.indexOf(name);
    return idx >= 0 ? parseInt(m[idx + 1], 10) : (name === 'y' || name === 'm' || name === 'd' ? NaN : 0);
  };
  let y = num('y');
  // Python strptime %y：00-68 → 2000-2068，69-99 → 1969-1999（只作用于两位年份）
  if (twoDigitYear && y >= 0 && y < 100) y += y >= 69 ? 1900 : 2000;
  const mo = num('m');
  const d = num('d');
  const h = num('h');
  const min = num('min');
  const sec = num('s');
  const fracIdx = caps.indexOf('f');
  let micros = 0;
  if (fracIdx >= 0) {
    const frac = (m[fracIdx + 1] ?? '').padEnd(6, '0').slice(0, 6);
    micros = parseInt(frac || '0', 10);
  }
  const tzIdx = caps.indexOf('tz');
  if (tzIdx >= 0) {
    const parsedTz = parseTzOffset(m[tzIdx + 1], false);
    if (parsedTz === null) return null;
    tzMinutes = parsedTz;
  }
  if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31
    || h < 0 || h > 23 || min < 0 || min > 59 || sec < 0 || sec > 59) return null;
  // 非法日期(如 2 月 30 日)校验 — Date.UTC 会 rollover,须还原比对
  const dt = makeUtcDate(y, mo, d, h, min, sec, 0);
  if (isNaN(dt.getTime())) return null;
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, m: mo, d, h, min, s: sec, micros, tzMinutes };
}

/** Date.UTC 会把 0-99 年映射为 1900+year；这里显式支持 Python 的 1-9999 年。 */
function makeUtcDate(y: number, mo: number, d: number, h: number, min: number, s: number, ms: number): Date {
  const dt = new Date(Date.UTC(2000, mo - 1, d, h, min, s, ms));
  dt.setUTCFullYear(y);
  return dt;
}

// 把墙钟组件换算成 UTC:格式自带时区用自带;naive 按客户端 offset(东为正)减偏移;
// offset 为 null(老客户端)→ 当 UTC,向后兼容
function toIso(p: DateParts, tzOffset: number | null | undefined): string {
  const tz = p.tzMinutes ?? tzOffset ?? 0;
  const offsetUs = Math.round(tz * 60 * 1_000_000);
  const offWholeSeconds = Math.trunc(offsetUs / 1_000_000);
  const offRemainderUs = offsetUs - offWholeSeconds * 1_000_000;
  let micros = p.micros - offRemainderUs;
  let extraSeconds = 0;
  if (micros < 0) { micros += 1_000_000; extraSeconds = -1; }
  else if (micros >= 1_000_000) { micros -= 1_000_000; extraSeconds = 1; }
  const baseMs = makeUtcDate(p.y, p.m, p.d, p.h, p.min, p.s, 0).getTime()
    - offWholeSeconds * 1000 + extraSeconds * 1000;
  const iso = new Date(baseMs).toISOString();
  const frac = micros === 0 ? '' : `.${String(micros).padStart(6, '0')}`;
  return `${iso.slice(0, 19)}${frac}+00:00`;
}

/** 对齐上游 _parse_datetime：无法解析返回 null（不静默退化成当前时间）。 */
function parseDateValue(
  value: string,
  format?: string | null,
  tzOffset?: number | null,
): string | null {
  const cleaned = (value || '').trim();
  if (!cleaned) return null;

  if (format) {
    const p = parseWithFormat(cleaned, format);
    return p ? toIso(p, tzOffset) : null;
  }
  for (const f of AUTO_DATETIME_FORMATS) {
    const p = parseWithFormat(cleaned, f);
    if (p) return toIso(p, tzOffset);
  }
  // 兜底:对齐上游 datetime.fromisoformat(s.replace("Z", "+00:00"))
  const p = parseFromIsoFormat(cleaned);
  return p ? toIso(p, tzOffset) : null;
}

/** 解析 Python strptime %z 捕获值；返回分钟偏移（可含秒的小数）。 */
function parseTzOffset(raw: string, fromIso: boolean): number | null {
  if (raw === 'Z') return 0;
  if (/^[zZ]$/.test(raw)) return null; // %z 只接受大写 Z；fromisoformat 已替换为 +00:00
  const colon = /^([+-])(\d{2})(?::(\d{2})(?::(\d{2}))?)?(?:[.,](\d+))?$/.exec(raw);
  const basic = !colon
    ? /^([+-])(\d{2})(?:(\d{2})(?:(\d{2}))?)?(?:[.,](\d+))?$/.exec(raw)
    : null;
  const m = colon ?? basic;
  if (!m) return null;
  // strptime 的 %z 必须带分钟（±HHMM / ±HH:MM）；fromisoformat 才允许 ±HH
  if (!fromIso && m[3] === undefined) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const h = parseInt(m[2], 10);
  const min = parseInt(m[3] ?? '0', 10);
  const sec = parseInt(m[4] ?? '0', 10);
  if (fromIso) {
    // CPython 3.12 fromisoformat 允许 MM/SS 到 99，再按总和归一（如 +08:60 → +09:00）
    if (min > 99 || sec > 99) return null;
  } else {
    if (h > 23 || min > 59 || sec > 59) return null;
  }
  let fracSec = 0;
  if (m[5]) {
    const digits = m[5].padEnd(6, '0').slice(0, 6);
    fracSec = parseInt(digits || '0', 10) / 1e6;
  }
  const offsetMs = sign * (h * 3600000 + min * 60000 + sec * 1000 + fracSec * 1000);
  if (Math.abs(offsetMs) >= 24 * 3600000) return null;
  return offsetMs / 60000;
}

/** 对齐 CPython 3.12 datetime.fromisoformat：支持紧凑/扩展日期、ISO 周日期、
 *  任意单字符日期时间分隔符、紧凑时间、逗号小数秒、±HH 短时区偏移。 */
function parseFromIsoFormat(raw: string): DateParts | null {
  const s = raw.replace(/Z/g, '+00:00');
  let y = 0, mo = 0, d = 0;
  let pos = 0;

  const weekExt = /^(\d{4})-W(\d{2})(?:-(\d))?/.exec(s);
  const weekBasic = !weekExt ? /^(\d{4})W(\d{2})(\d)?/.exec(s) : null;
  const dateExt = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  const dateBasic = /^(\d{4})(\d{2})(\d{2})/.exec(s);

  if (weekExt || weekBasic) {
    const wm = (weekExt ?? weekBasic)!;
    const wy = parseInt(wm[1], 10);
    const week = parseInt(wm[2], 10);
    const weekday = parseInt(wm[3] ?? '1', 10);
    if (wy < 1 || wy > 9999 || week < 1 || weekday < 1 || weekday > 7) return null;
    const jan1 = makeUtcDate(wy, 1, 1, 0, 0, 0, 0);
    const jan1Dow = jan1.getUTCDay() === 0 ? 7 : jan1.getUTCDay();
    const jan1Thu = jan1Dow === 4 || (jan1Dow === 3 && isLeapYear(wy));
    const weeks = jan1Thu ? 53 : 52;
    if (week > weeks) return null;
    const jan4 = makeUtcDate(wy, 1, 4, 0, 0, 0, 0);
    const jan4Dow = jan4.getUTCDay() === 0 ? 7 : jan4.getUTCDay();
    const week1MondayMs = jan4.getTime() - (jan4Dow - 1) * 86400000;
    const result = new Date(week1MondayMs + ((week - 1) * 7 + (weekday - 1)) * 86400000);
    y = result.getUTCFullYear();
    mo = result.getUTCMonth() + 1;
    d = result.getUTCDate();
    pos = wm[0].length;
  } else if (dateExt && dateExt[0].length === 10) {
    y = parseInt(dateExt[1], 10);
    mo = parseInt(dateExt[2], 10);
    d = parseInt(dateExt[3], 10);
    pos = 10;
  } else if (dateBasic && dateBasic[0].length === 8) {
    y = parseInt(dateBasic[1], 10);
    mo = parseInt(dateBasic[2], 10);
    d = parseInt(dateBasic[3], 10);
    pos = 8;
  } else {
    return null;
  }
  if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dateCheck = makeUtcDate(y, mo, d, 0, 0, 0, 0);
  if (dateCheck.getUTCFullYear() !== y || dateCheck.getUTCMonth() !== mo - 1 || dateCheck.getUTCDate() !== d) {
    return null;
  }

  let h = 0, min = 0, sec = 0, micros = 0;
  let tzMinutes: number | null = null;
  const rest = s.slice(pos);
  if (rest) {
    // 任意单字符作为日期/时间分隔符（数字不作分隔符）
    if (/^\d$/.test(rest[0])) return null;
    const timeAndZone = rest.slice(1);
    const tm = /^(?:(\d{2}):(\d{2})(?::(\d{2}))?|(\d{2})(?:(\d{2})(?:(\d{2}))?)?)(?:[.,](\d+))?(.*)$/.exec(timeAndZone);
    if (!tm) return null;
    const colonForm = tm[1] !== undefined;
    h = parseInt(colonForm ? tm[1] : tm[4], 10);
    min = parseInt((colonForm ? tm[2] : tm[5]) ?? '0', 10);
    sec = parseInt((colonForm ? tm[3] : tm[6]) ?? '0', 10);
    if (h > 23 || min > 59 || sec > 59) return null;
    const frac = tm[7];
    if (frac) {
      micros = parseInt(frac.padEnd(6, '0').slice(0, 6), 10);
    }
    const zone = tm[8];
    if (zone) {
      if (!/^[+-]/.test(zone)) return null;
      const parsedTz = parseTzOffset(zone, true);
      if (parsedTz === null) return null;
      tzMinutes = parsedTz;
    }
  }
  return { y, m: mo, d, h, min, s: sec, micros, tzMinutes };
}

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

const TYPE_EXPENSE = new Set(['expense', '支出', '消费', '出', '-', '支']);
const TYPE_INCOME = new Set(['income', '收入', '收', '+', '入']);
const TYPE_TRANSFER = new Set(['transfer', '转账', '转出转入', '转']);

/** 对齐上游 _parse_tx_type：精确集合 → 子串 fallback；空值仅在 expenseIsNegative 时默认 expense。 */
function parseTxType(
  value: string,
  expenseIsNegative: boolean,
): 'expense' | 'income' | 'transfer' | null {
  const raw = (value || '').trim();
  if (!raw) return expenseIsNegative ? 'expense' : null;
  const s = raw.toLowerCase();
  if (TYPE_EXPENSE.has(s)) return 'expense';
  if (TYPE_INCOME.has(s)) return 'income';
  if (TYPE_TRANSFER.has(s)) return 'transfer';
  for (const kw of ['支出', 'expense', '消费']) {
    if (s.includes(kw)) return 'expense';
  }
  for (const kw of ['收入', 'income']) {
    if (s.includes(kw)) return 'income';
  }
  for (const kw of ['转账', 'transfer']) {
    if (s.includes(kw)) return 'transfer';
  }
  return null;
}

function pythonRepr(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function transformRow(
  row: ParsedRow,
  mapping: ImportFieldMapping,
): { tx?: ImportTransaction; error?: ImportError } {
  const cells = row.cells;
  const get = (field: string | null) => field ? (cells[field] ?? '') : '';

  const rawType = mapping.txType ? (get(mapping.txType) || '').trim() : '';
  let txType = parseTxType(rawType, mapping.expenseIsNegative);
  if (txType === null) {
    return {
      error: {
        code: 'PARSE_INVALID_FIELD',
        rowNumber: row.rowNumber,
        fieldName: 'tx_type',
        message: `unrecognized tx_type ${pythonRepr(rawType)}`,
        rawLine: row.rawLine,
      },
    };
  }

  const rawAmount = mapping.amount ? (get(mapping.amount) || '').trim() : '';
  if (!rawAmount) {
    return {
      error: {
        code: 'PARSE_MISSING_REQUIRED',
        rowNumber: row.rowNumber,
        fieldName: 'amount',
        message: 'amount is empty',
        rawLine: row.rawLine,
      },
    };
  }
  const parsedAmount = parseAmount(rawAmount, mapping.stripCurrencySymbols);
  if (parsedAmount === null) {
    return {
      error: {
        code: 'PARSE_INVALID_FIELD',
        rowNumber: row.rowNumber,
        fieldName: 'amount',
        message: `invalid amount ${pythonRepr(rawAmount)}: [<class 'decimal.ConversionSyntax'>]`,
        rawLine: row.rawLine,
      },
    };
  }
  let amount = parsedAmount.amount;
  let amountText = parsedAmount.text;
  const decValue = parseDecimalString(amountText)!;
  // 对齐原版符号语义:expense_is_negative 时负数(原始带负号)→expense + 取绝对值;
  // 未开启时负数一律视为支出并取绝对值(transfer 除外)
  if (mapping.expenseIsNegative) {
    if (parsedAmount.isNegative) txType = 'expense';
    amount = Math.abs(amount);
    amountText = decimalToString(decimalAbs(decValue));
  } else if (amount < 0) {
    amount = -amount;
    amountText = decimalToString(decimalNeg(decValue));
    if (txType !== 'transfer') txType = 'expense';
  }

  const rawDt = mapping.happenedAt ? (get(mapping.happenedAt) || '').trim() : '';
  if (!rawDt) {
    return {
      error: {
        code: 'PARSE_MISSING_REQUIRED',
        rowNumber: row.rowNumber,
        fieldName: 'happened_at',
        message: 'happened_at is empty',
        rawLine: row.rawLine,
      },
    };
  }
  const happenedAt = parseDateValue(rawDt, mapping.datetimeFormat, mapping.tzOffsetMinutes);
  if (!happenedAt) {
    return {
      error: {
        code: 'PARSE_INVALID_FIELD',
        rowNumber: row.rowNumber,
        fieldName: 'happened_at',
        message: `could not parse datetime ${pythonRepr(rawDt)}`,
        rawLine: row.rawLine,
      },
    };
  }

  const opt = (field: string | null): string | null => {
    if (!field) return null;
    const value = get(field).trim();
    return value || null;
  };
  const categoryValue = opt(mapping.categoryName);
  const subcategoryValue = opt(mapping.subcategoryName);
  const accountName = opt(mapping.accountName);
  const fromAccountName = opt(mapping.fromAccountName);
  const toAccountName = opt(mapping.toAccountName);
  const note = opt(mapping.note);
  // 对齐上游 transformer.py：币种值须像 ISO code（3-8 位字母）才被采纳，否则回落
  // 为 None（账本基础币种）；采纳时大写。非字母/位数不符（如"人民币"、"CNY1"、"US"）
  // 一律丢弃。
  const rawCurrency = opt(mapping.currency);
  const currencyCode =
    rawCurrency && /^[A-Za-z]{3,8}$/.test(rawCurrency) ? rawCurrency.toUpperCase() : null;

  // Tags: 可以多列合并（同上游跨列/列内去重且保序）
  const tagNames: string[] = [];
  for (const tagField of mapping.tags) {
    const val = get(tagField);
    if (!val) continue;
    for (const piece of val.split(/[,，、;；]/).map(t => t.trim()).filter(Boolean)) {
      if (!tagNames.includes(piece)) tagNames.push(piece);
    }
  }

  // 对齐上游：category_name 是一级分类，subcategory_name 是二级叶子；
  // 有 sub 时交易记 sub 为 leaf、category 为 parent；只有 category 时记 leaf。
  const finalCategory = subcategoryValue ?? categoryValue;
  const finalParent = subcategoryValue ? categoryValue : null;

  // 对齐上游 transformer：账户字段原样保留，交易类型对应的无效列清空在创建交易时做
  return {
    tx: {
      txType,
      amount,
      amountText,
      happenedAt,
      currencyCode: currencyCode,
      note: note || undefined,
      categoryName: finalCategory || undefined,
      parentCategoryName: finalParent || undefined,
      accountName: accountName || undefined,
      fromAccountName: fromAccountName || undefined,
      toAccountName: toAccountName || undefined,
      tagNames,
      sourceRowNumber: row.rowNumber,
      sourceRawLine: row.rawLine,
    },
  };
}

/** 上游 apply_mapping 的带错误返回版本：逐行收集行级解析错误。 */
export function applyMappingDetailed(
  rows: ParsedRow[],
  mapping: ImportFieldMapping,
): ApplyMappingResult {
  const txs: ImportTransaction[] = [];
  const errors: ImportError[] = [];
  const warnings: ParseWarning[] = [];

  if (!isMappingComplete(mapping)) {
    const missing: string[] = [];
    if (!mapping.txType) missing.push('tx_type');
    if (!mapping.amount) missing.push('amount');
    if (!mapping.happenedAt) missing.push('happened_at');
    if (!mapping.categoryName) missing.push('category_name');
    errors.push({
      code: 'PARSE_MAPPING_INCOMPLETE',
      rowNumber: 0,
      message: `required mapping fields missing: ${missing.join(', ')}`,
    });
    return { txs, errors, warnings };
  }

  for (const row of rows) {
    const result = transformRow(row, mapping);
    if (result.error) errors.push(result.error);
    else if (result.tx) txs.push(result.tx);
  }
  return { txs, errors, warnings };
}

export function applyMapping(rows: ParsedRow[], mapping: ImportFieldMapping): ImportTransaction[] {
  return applyMappingDetailed(rows, mapping).txs;
}
