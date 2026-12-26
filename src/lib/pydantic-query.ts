/**
 * FastAPI/Pydantic 查询参数/路径参数校验辅助。
 *
 * 查询参数与路径参数在 FastAPI 里由 ModelField.validate 处理字符串原值，
 * 错误 input 保留原始字符串；这里统一生成与 Pydantic v2 一致的 422 issue。
 */
import { validationError } from './http-error';
import { pydanticDatetimeError, type PydanticIssue } from './pydantic-validation';

export function pydanticLiteralChoices(values: string[]): string {
  const quoted = values.map((v) => `'${v}'`);
  if (quoted.length <= 1) return quoted.join('');
  if (quoted.length === 2) return `${quoted[0]} or ${quoted[1]}`;
  return `${quoted.slice(0, -1).join(', ')} or ${quoted[quoted.length - 1]}`;
}

function parsePydanticIntString(raw: string): { ok: true; big: bigint } | { ok: false } {
  const trimmed = String(raw).trim().replace(/_/g, '');
  const m = /^([+-]?\d+)(?:\.0+)?$/.exec(trimmed);
  if (!m) return { ok: false };
  try {
    const str = m[1].replace(/^\+/, '');
    return { ok: true, big: BigInt(str) };
  } catch {
    return { ok: false };
  }
}

export function queryInt(
  c: any, name: string, def: number, min?: number, max?: number,
): number | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return def;
  const parsed = parsePydanticIntString(raw);
  if (!parsed.ok) {
    return validationError(c, [{
      type: 'int_parsing', loc: ['query', name],
      msg: 'Input should be a valid integer, unable to parse string as an integer',
      input: raw,
    }]);
  }
  if (min !== undefined && parsed.big < BigInt(min)) {
    return validationError(c, [{
      type: 'greater_than_equal', loc: ['query', name],
      msg: `Input should be greater than or equal to ${min}`, input: raw, ctx: { ge: min },
    }]);
  }
  if (max !== undefined && parsed.big > BigInt(max)) {
    return validationError(c, [{
      type: 'less_than_equal', loc: ['query', name],
      msg: `Input should be less than or equal to ${max}`, input: raw, ctx: { le: max },
    }]);
  }
  const n = Number(parsed.big);
  return Number.isFinite(n) ? n : def;
}

export function queryFloat(
  c: any, name: string, min?: number, max?: number,
): number | null | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  const cleaned = trimmed.replace(/_/g, '');
  const lower = cleaned.toLowerCase();
  let parsed: number;
  let valid = true;
  if (['inf', '+inf', 'infinity', '+infinity'].includes(lower)) parsed = Infinity;
  else if (['-inf', '-infinity'].includes(lower)) parsed = -Infinity;
  else if (['nan', '+nan', '-nan'].includes(lower)) parsed = Number.NaN;
  else if (/^[+-]?(?:(?:\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned)) {
    parsed = Number(cleaned);
  } else {
    parsed = Number.NaN;
    valid = false;
  }
  if (!valid) {
    return validationError(c, [{
      type: 'float_parsing', loc: ['query', name],
      msg: 'Input should be a valid number, unable to parse string as a number',
      input: raw,
    }]);
  }
  if (min !== undefined && !(parsed >= min)) {
    return validationError(c, [{
      type: 'greater_than_equal', loc: ['query', name],
      msg: `Input should be greater than or equal to ${min}`, input: raw, ctx: { ge: min },
    }]);
  }
  if (max !== undefined && !(parsed <= max)) {
    return validationError(c, [{
      type: 'less_than_equal', loc: ['query', name],
      msg: `Input should be less than or equal to ${max}`, input: raw, ctx: { le: max },
    }]);
  }
  return parsed;
}

export function queryBool(c: any, name: string, def: boolean): boolean | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return def;
  const value = String(raw).toLowerCase();
  if (['true', '1', 't', 'yes', 'y', 'on'].includes(value)) return true;
  if (['false', '0', 'f', 'no', 'n', 'off'].includes(value)) return false;
  return validationError(c, [{
    type: 'bool_parsing', loc: ['query', name],
    msg: 'Input should be a valid boolean, unable to interpret input', input: raw,
  }]);
}

export function queryLiteral<T extends string>(
  c: any, name: string, values: readonly T[], def: T,
): T | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return def;
  const found = values.find((v) => v === raw);
  if (found !== undefined) return found;
  const expected = pydanticLiteralChoices([...values]);
  return validationError(c, [{
    type: 'literal_error', loc: ['query', name],
    msg: `Input should be ${expected}`, input: raw, ctx: { expected },
  }]);
}

export function queryDateTime(c: any, name: string): string | null | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return null;
  const err = pydanticDatetimeError(raw);
  if (err) {
    return validationError(c, [{
      type: err.type, loc: ['query', name], msg: err.msg, input: raw,
      ...(err.ctx ? { ctx: err.ctx } : {}),
    }]);
  }
  return raw;
}

export function pathIntIssues(raw: string | undefined, alias: string): PydanticIssue[] {
  const parsed = parsePydanticIntString(raw ?? '');
  if (parsed.ok) return [];
  return [{
    type: 'int_parsing', loc: ['path', alias],
    msg: 'Input should be a valid integer, unable to parse string as an integer',
    input: raw ?? null,
  }];
}

export function pathInt(c: any, paramName: string, alias: string): number | Response {
  const raw = c.req.param(paramName);
  const issues = pathIntIssues(raw, alias);
  if (issues.length) return validationError(c, issues);
  const parsed = parsePydanticIntString(raw ?? '');
  if (!parsed.ok) return validationError(c, issues);
  const n = Number(parsed.big);
  return Number.isFinite(n) ? n : 0;
}
