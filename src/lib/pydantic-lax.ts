/**
 * Pydantic v2 宽松（lax）模式下标量校验的 TypeScript 复刻，以及严格 int。
 *
 * 只接受 JSON 可表达的值；整数 / 浮点用 py-repr 的 PyInt / PyFloat 区分（json.loads 语义），
 * 没有标记的整数 JS number 视为 int、非整数 number 视为 float。错误 type / msg 与
 * pydantic-core 2.14 逐字一致。
 */
import { isPyFloat, isPyInt, pyFloat, pyInt } from './py-repr';

export type LaxResult = { ok: true; value: unknown } | { ok: false; type: string; msg: string };

export function pyIsInt(v: unknown): boolean {
  return isPyInt(v) || (typeof v === 'number' && Number.isInteger(v));
}

export function pyIsFloat(v: unknown): boolean {
  return isPyFloat(v) || (typeof v === 'number' && !Number.isInteger(v));
}

export function pyNumber(v: unknown): number {
  if (isPyInt(v) || isPyFloat(v)) return v.value;
  return v as number;
}

/** 任意精度整数字符串 → 规范十进制（去掉正号与前导零）。 */
function intDigits(text: string): string {
  try {
    return BigInt(text).toString();
  } catch {
    return text;
  }
}

const INT_STR = /^[+-]?\d+$/;
const INT_FLOAT_STR = /^[+-]?\d+\.0+$/;

export function strictInt(v: unknown): LaxResult {
  if (pyIsInt(v)) return { ok: true, value: isPyInt(v) ? v : pyInt(String(v)) };
  return { ok: false, type: 'int_type', msg: 'Input should be a valid integer' };
}

export function laxInt(v: unknown): LaxResult {
  if (typeof v === 'boolean') return { ok: true, value: pyInt(v ? '1' : '0') };
  if (pyIsInt(v)) return { ok: true, value: isPyInt(v) ? v : pyInt(String(v)) };
  if (pyIsFloat(v)) {
    const n = pyNumber(v);
    if (!Number.isFinite(n)) return { ok: false, type: 'finite_number', msg: 'Input should be a finite number' };
    if (Number.isInteger(n)) return { ok: true, value: pyInt(String(n)) };
    return { ok: false, type: 'int_from_float', msg: 'Input should be a valid integer, got a number with a fractional part' };
  }
  if (typeof v === 'string') {
    const cleaned = v.trim().replace(/_/g, '');
    if (INT_STR.test(cleaned)) return { ok: true, value: pyInt(intDigits(cleaned)) };
    if (INT_FLOAT_STR.test(cleaned)) return { ok: true, value: pyInt(intDigits(cleaned.split('.')[0])) };
    return { ok: false, type: 'int_parsing', msg: 'Input should be a valid integer, unable to parse string as an integer' };
  }
  return { ok: false, type: 'int_type', msg: 'Input should be a valid integer' };
}

const FLOAT_STR = /^[+-]?(?:(?:\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function laxFloat(v: unknown): LaxResult {
  if (typeof v === 'boolean') return { ok: true, value: pyFloat(v ? 1 : 0) };
  if (pyIsInt(v)) return { ok: true, value: pyFloat(pyNumber(v)) };
  if (pyIsFloat(v)) return { ok: true, value: v };
  if (typeof v === 'string') {
    const cleaned = v.trim().replace(/_/g, '');
    const lower = cleaned.toLowerCase();
    if (lower === 'inf' || lower === '+inf' || lower === 'infinity' || lower === '+infinity') return { ok: true, value: pyFloat(Infinity) };
    if (lower === '-inf' || lower === '-infinity') return { ok: true, value: pyFloat(-Infinity) };
    if (['nan', '+nan', '-nan'].includes(lower)) return { ok: true, value: pyFloat(Number.NaN) };
    if (FLOAT_STR.test(cleaned)) return { ok: true, value: pyFloat(Number(cleaned)) };
    return { ok: false, type: 'float_parsing', msg: 'Input should be a valid number, unable to parse string as a number' };
  }
  return { ok: false, type: 'float_type', msg: 'Input should be a valid number' };
}

const BOOL_TRUE = new Set(['true', 't', 'yes', 'y', 'on', '1']);
const BOOL_FALSE = new Set(['false', 'f', 'no', 'n', 'off', '0']);

export function laxBool(v: unknown): LaxResult {
  // 整数 0/1 以外的 int、不认识的字符串 → bool_parsing；None / 非整值 float / 容器 → bool_type
  const parsing: LaxResult = { ok: false, type: 'bool_parsing', msg: 'Input should be a valid boolean, unable to interpret input' };
  const wrongType: LaxResult = { ok: false, type: 'bool_type', msg: 'Input should be a valid boolean' };
  if (typeof v === 'boolean') return { ok: true, value: v };
  if (pyIsInt(v)) {
    const n = pyNumber(v);
    if (n === 0) return { ok: true, value: false };
    if (n === 1) return { ok: true, value: true };
    return parsing;
  }
  if (pyIsFloat(v)) {
    const n = pyNumber(v);
    if (n === 0) return { ok: true, value: false };
    if (n === 1) return { ok: true, value: true };
    return wrongType;
  }
  if (typeof v === 'string') {
    const lower = v.toLowerCase();
    if (BOOL_TRUE.has(lower)) return { ok: true, value: true };
    if (BOOL_FALSE.has(lower)) return { ok: true, value: false };
    return parsing;
  }
  return wrongType;
}

export function laxStr(v: unknown): LaxResult {
  if (typeof v === 'string') return { ok: true, value: v };
  return { ok: false, type: 'string_type', msg: 'Input should be a valid string' };
}
