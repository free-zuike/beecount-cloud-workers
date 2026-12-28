/**
 * Pydantic v2 / FastAPI 校验语义适配层（Workers 端）。
 *
 * Zod 负责结构/约束声明，这里补齐：
 * - JSON 解析错误与 Python json.loads 相同的 loc/offset 与 ctx.error；
 * - Pydantic 宽松类型转换（int/float/bool 的字符串/bool/整值浮点规则）；
 * - Pydantic v2 风格的 validation[]（type/loc/msg/input/ctx）映射与 union 分支错误。
 */
import { z } from 'zod';
import { pyFloat, pyInt } from './py-repr';

export interface PydanticIssue {
  type: string;
  loc: Array<string | number>;
  msg: string;
  input?: unknown;
  ctx?: Record<string, unknown>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ===========================================================================
// Python json.loads 兼容解析（错误位置/文案）
// ===========================================================================

interface JsonError {
  __jsonError: true;
  pos: number;
  msg: string;
}

function jsonErr(pos: number, msg: string): JsonError {
  return { __jsonError: true, pos, msg };
}

/**
 * pythonNumbers：按 Python json.loads 的值语义返回数字 —— 整数字面量是 PyInt（保留任意精度），
 * 带小数点/指数的是 PyFloat，并接受 NaN / Infinity / -Infinity 常量。默认关闭（FastAPI 422 路径
 * 只关心错误位置，不需要区分 int/float）。
 */
export function decodeJsonFastApi(
  text: string,
  opts: { pythonNumbers?: boolean } = {},
): { ok: true; value: unknown } | { ok: false; pos: number; msg: string } {
  const pythonNumbers = opts.pythonNumbers === true;
  let i = 0;
  const n = text.length;
  const skipWs = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const isDigit = (ch: string | undefined) => ch !== undefined && ch >= '0' && ch <= '9';

  const parseString = (): string => {
    const start = i;
    i++; // opening quote
    let out = '';
    while (i < n) {
      const ch = text[i];
      if (ch === '"') { i++; return out; }
      if (ch === '\\') {
        const escPos = i;
        i++;
        if (i >= n) throw jsonErr(start, 'Unterminated string starting at');
        const esc = text[i++];
        if (esc === '"' || esc === '\\' || esc === '/') out += esc;
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'u') {
          const hex = text.slice(i, i + 4);
          if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw jsonErr(escPos + 1, 'Invalid \\uXXXX escape');
          }
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          throw jsonErr(escPos, 'Invalid \\escape');
        }
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) throw jsonErr(i, 'Invalid control character at');
      out += ch;
      i++;
    }
    throw jsonErr(start, 'Unterminated string starting at');
  };

  const parseNumber = (): unknown => {
    const start = i;
    if (text[i] === '-') {
      i++;
      if (!isDigit(text[i])) throw jsonErr(start, 'Expecting value');
    }
    if (text[i] === '0') {
      i++;
    } else {
      if (!isDigit(text[i])) throw jsonErr(start, 'Expecting value');
      while (isDigit(text[i])) i++;
    }
    if (text[i] === '.' && isDigit(text[i + 1])) {
      i++;
      while (isDigit(text[i])) i++;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      const save = i;
      i++;
      if (text[i] === '+' || text[i] === '-') i++;
      if (!isDigit(text[i])) {
        i = save;
      } else {
        while (isDigit(text[i])) i++;
      }
    }
    const token = text.slice(start, i);
    if (pythonNumbers) {
      // Python json.loads：整数字面量是任意精度 int，浮点字面量溢出得到 inf（不报错）
      if (/^-?\d+$/.test(token)) return pyInt(/^-0+$/.test(token) ? '0' : token);
      return pyFloat(Number(token));
    }
    // Python 浮点字面量溢出（1e400）得到 inf，下溢得到 0.0；这里不能当成解析错误
    return Number(token);
  };

  const parseValue = (): unknown => {
    skipWs();
    if (i >= n) throw jsonErr(i, 'Expecting value');
    const ch = text[i];
    if (ch === '{') {
      i++;
      const obj: Record<string, unknown> = {};
      skipWs();
      if (text[i] === '}') { i++; return obj; }
      for (;;) {
        skipWs();
        if (i >= n || text[i] !== '"') {
          throw jsonErr(i, 'Expecting property name enclosed in double quotes');
        }
        const key = parseString();
        skipWs();
        if (text[i] !== ':') throw jsonErr(i, "Expecting ':' delimiter");
        i++;
        obj[key] = parseValue();
        skipWs();
        if (text[i] === ',') {
          i++;
          skipWs();
          if (text[i] === '}') {
            throw jsonErr(i, 'Expecting property name enclosed in double quotes');
          }
          continue;
        }
        if (text[i] === '}') { i++; return obj; }
        throw jsonErr(i, "Expecting ',' delimiter");
      }
    }
    if (ch === '[') {
      i++;
      const arr: unknown[] = [];
      skipWs();
      if (text[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(parseValue());
        skipWs();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        throw jsonErr(i, "Expecting ',' delimiter");
      }
    }
    if (ch === '"') return parseString();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    if (pythonNumbers && text.startsWith('NaN', i)) { i += 3; return pyFloat(Number.NaN); }
    if (pythonNumbers && text.startsWith('Infinity', i)) { i += 8; return pyFloat(Infinity); }
    if (pythonNumbers && text.startsWith('-Infinity', i)) { i += 9; return pyFloat(-Infinity); }
    if (ch === '-' || isDigit(ch)) return parseNumber();
    throw jsonErr(i, 'Expecting value');
  };

  try {
    const value = parseValue();
    skipWs();
    if (i < n) throw jsonErr(i, 'Extra data');
    return { ok: true, value };
  } catch (err) {
    if (err && typeof err === 'object' && (err as JsonError).__jsonError) {
      const e = err as JsonError;
      return { ok: false, pos: e.pos, msg: e.msg };
    }
    return { ok: false, pos: i, msg: 'Expecting value' };
  }
}

// ===========================================================================
// Pydantic 宽松类型转换（仅 JSON 可表达的值）
// ===========================================================================

export function coercePydanticInt(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const cleaned = trimmed.replace(/_/g, '');
    // int: [+-]?digits 或 [+-]?digits.0+
    const m = /^([+-]?\d+)(?:\.0+)?$/.exec(cleaned);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return value;
}

export function coercePydanticFloat(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const cleaned = trimmed.replace(/_/g, '');
    const lower = cleaned.toLowerCase();
    if (['inf', '+inf', 'infinity', '+infinity'].includes(lower)) return Infinity;
    if (['-inf', '-infinity'].includes(lower)) return -Infinity;
    if (['nan', '+nan', '-nan'].includes(lower)) return Number.NaN;
    if (/^[+-]?(?:(?:\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned)) {
      return Number(cleaned);
    }
  }
  return value;
}

export function coercePydanticBool(value: unknown): unknown {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 0) return false;
    if (value === 1) return true;
    return value;
  }
  if (typeof value === 'string') {
    const v = value.toLowerCase();
    if (['true', 't', 'yes', 'y', 'on', '1'].includes(v)) return true;
    if (['false', 'f', 'no', 'n', 'off', '0'].includes(v)) return false;
  }
  return value;
}

function unwrapForTraversal(schema: any): any {
  let s = schema;
  let guard = 0;
  while (s && s._def && guard++ < 30) {
    const t = s._def.typeName;
    if (t === 'ZodOptional' || t === 'ZodNullable' || t === 'ZodDefault') {
      s = s._def.innerType;
      continue;
    }
    if (t === 'ZodEffects') {
      if (s._def.effect?.type === 'refinement') { s = s._def.schema; continue; }
      return s;
    }
    if (t === 'ZodBranded') { s = s._def.type; continue; }
    break;
  }
  return s;
}

type PydanticScalarMarker = 'datetime' | 'date' | 'uuid' | 'amount_bool_reject';
const pydanticScalarMarkers = new WeakMap<object, PydanticScalarMarker>();

function markPydanticScalar<T extends z.ZodTypeAny>(schema: T, marker: PydanticScalarMarker): T {
  pydanticScalarMarkers.set(schema as unknown as object, marker);
  return schema;
}

function getPydanticScalarMarker(schema: any): PydanticScalarMarker | undefined {
  let s = schema;
  const seen = new Set<unknown>();
  while (s && s._def && !seen.has(s)) {
    seen.add(s);
    const marked = pydanticScalarMarkers.get(s as object);
    if (marked) return marked;
    const t = s._def.typeName;
    if (t === 'ZodOptional' || t === 'ZodNullable' || t === 'ZodDefault' || t === 'ZodBranded') {
      s = s._def.innerType ?? s._def.type;
      continue;
    }
    if (t === 'ZodEffects') {
      s = s._def.schema;
      continue;
    }
    if (t === 'ZodPipeline') {
      s = s._def.out ?? s._def.in;
      continue;
    }
    break;
  }
  return undefined;
}

function schemaHasFiniteCheck(schema: any): boolean {
  let s = schema;
  const seen = new Set<unknown>();
  while (s && s._def && !seen.has(s)) {
    seen.add(s);
    const t = s._def.typeName;
    if (t === 'ZodOptional' || t === 'ZodNullable' || t === 'ZodDefault' || t === 'ZodBranded') {
      s = s._def.innerType ?? s._def.type;
      continue;
    }
    if (t === 'ZodEffects') {
      s = s._def.schema;
      continue;
    }
    if (t === 'ZodPipeline') {
      s = s._def.out ?? s._def.in;
      continue;
    }
    if (t === 'ZodNumber') {
      return Array.isArray(s._def.checks) && s._def.checks.some((c: any) => c.kind === 'finite');
    }
    return false;
  }
  return false;
}

function isIntNumberSchema(schema: any): boolean {
  let s = schema;
  const seen = new Set<unknown>();
  while (s && s._def && !seen.has(s)) {
    seen.add(s);
    const t = s._def.typeName;
    if (t === 'ZodOptional' || t === 'ZodNullable' || t === 'ZodDefault' || t === 'ZodBranded') {
      s = s._def.innerType ?? s._def.type;
      continue;
    }
    if (t === 'ZodEffects') {
      s = s._def.schema;
      continue;
    }
    if (t === 'ZodPipeline') {
      s = s._def.out ?? s._def.in;
      continue;
    }
    if (t === 'ZodNumber') {
      return Array.isArray(s._def.checks) && s._def.checks.some((c: any) => c.kind === 'int');
    }
    return false;
  }
  return false;
}

export function coerceForSchema(schema: any, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (!schema || !schema._def) return value;
  const rawType = schema._def.typeName;
  if (rawType === 'ZodOptional' || rawType === 'ZodNullable' || rawType === 'ZodDefault') {
    if (rawType === 'ZodNullable' && value === null) return null;
    return coerceForSchema(schema._def.innerType, value);
  }
  if (rawType === 'ZodEffects') {
    if (schema._def.effect?.type === 'refinement') {
      return coerceForSchema(schema._def.schema, value);
    }
    // preprocess / transform 自带语义（如 PydanticIntNumber / email 归一化），交给 schema 本身
    return value;
  }
  if (rawType === 'ZodPipeline') {
    // 保留既有 preprocess+pipe 链路，避免重复/绕过其严格约束
    return value;
  }
  if (rawType === 'ZodNumber') {
    return isIntNumberSchema(schema) ? coercePydanticInt(value) : coercePydanticFloat(value);
  }
  if (rawType === 'ZodBoolean') {
    return coercePydanticBool(value);
  }
  if (rawType === 'ZodArray') {
    if (!Array.isArray(value)) return value;
    const itemSchema = schema._def.type;
    let changed = false;
    const out = value.map((item) => {
      const next = coerceForSchema(itemSchema, item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (rawType === 'ZodObject') {
    if (!isPlainObject(value)) return value;
    const shape = typeof schema._def.shape === 'function' ? schema._def.shape() : schema._def.shape;
    let changed = false;
    const out: Record<string, unknown> = { ...value };
    for (const [key, fieldSchema] of Object.entries(shape ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const cur = value[key];
      if (cur === undefined) continue;
      const next = coerceForSchema(fieldSchema, cur);
      if (next !== cur) { out[key] = next; changed = true; }
    }
    return changed ? out : value;
  }
  if (rawType === 'ZodRecord') {
    if (!isPlainObject(value)) return value;
    const valueSchema = schema._def.valueType ?? schema._def.type;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const next = coerceForSchema(valueSchema, v);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  if (rawType === 'ZodUnion') {
    const options: any[] = schema._def.options ?? [];
    for (const opt of options) {
      const coerced = coerceForSchema(opt, value);
      try {
        const res = opt.safeParse(coerced);
        if (res.success) return coerced;
      } catch { /* ignore */ }
    }
    return value;
  }
  return value;
}

// ===========================================================================
// Schema 路径解析 / Pydantic 类型名
// ===========================================================================

export function resolveSchemaAtPath(schema: any, path: Array<string | number>): any {
  let s = schema;
  for (const key of path) {
    s = unwrapForTraversal(s);
    if (!s || !s._def) return undefined;
    const t = s._def.typeName;
    if (t === 'ZodEffects') s = s._def.schema;
    else if (t === 'ZodPipeline') s = s._def.out ?? s._def.in;
    else if (t === 'ZodObject') {
      const shape = typeof s._def.shape === 'function' ? s._def.shape() : s._def.shape;
      s = shape?.[key as string];
    } else if (t === 'ZodArray') {
      s = typeof key === 'number' ? s._def.type : undefined;
    } else if (t === 'ZodRecord') {
      s = s._def.valueType ?? s._def.type;
    } else if (t === 'ZodUnion') {
      const options: any[] = s._def.options ?? [];
      s = options.find((o) => resolveSchemaAtPath(o, [key]) !== undefined) ?? options[0];
    } else {
      return undefined;
    }
  }
  return s;
}

function pydanticTypeName(schema: any): string {
  const s = unwrapForTraversal(schema);
  if (!s || !s._def) return 'any';
  const t = s._def.typeName;
  if (t === 'ZodString') return 'str';
  if (t === 'ZodNumber') return isIntNumberSchema(s) ? 'int' : 'float';
  if (t === 'ZodBoolean') return 'bool';
  if (t === 'ZodArray') return `list[${pydanticTypeName(s._def.type)}]`;
  if (t === 'ZodObject') return 'dict';
  if (t === 'ZodRecord') return 'dict';
  if (t === 'ZodDate') return 'datetime';
  if (t === 'ZodNull') return 'NoneType';
  if (t === 'ZodEnum') return 'literal';
  if (t === 'ZodLiteral') return 'literal';
  if (t === 'ZodUnion') return 'Union';
  return 'any';
}

function getAtPath(root: unknown, path: Array<string | number>): unknown {
  let cur: any = root;
  for (const p of path) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof p === 'number' && Array.isArray(cur)) cur = cur[p];
    else if (isPlainObject(cur)) cur = cur[String(p)];
    else return undefined;
  }
  return cur;
}

function quoteLiteral(value: unknown): string {
  if (typeof value === 'string') return `'${value}'`;
  return String(value);
}

function joinChoices(values: string[]): string {
  if (values.length <= 1) return values.join('');
  if (values.length === 2) return `${values[0]} or ${values[1]}`;
  return `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]}`;
}

function stringTypeForExpected(expected: string, schema: any): string {
  if (expected === 'string') return 'string';
  if (expected === 'boolean') return 'bool';
  if (expected === 'array') return 'list';
  if (expected === 'object') {
    const s = unwrapForTraversal(schema);
    return s?._def?.typeName === 'ZodObject' ? 'model' : 'dict';
  }
  if (expected === 'number') return isIntNumberSchema(schema) ? 'int' : 'float';
  return expected;
}

export function mapZodIssuesToPydantic(
  issues: z.ZodIssue[],
  locPrefix: string,
  root: unknown,
  schemaRoot: any,
): PydanticIssue[] {
  const out: PydanticIssue[] = [];

  const mapIssue = (
    issue: z.ZodIssue,
    schema: any,
    inputPath: Array<string | number>,
    locPath: Array<string | number>,
  ): void => {
    const loc = [locPrefix, ...locPath];
    const input = getAtPath(root, inputPath);
    const issueSchema = schema ?? resolveSchemaAtPath(schemaRoot, inputPath);

    if (issue.code === 'invalid_type') {
      const received = (issue as any).received as string;
      if (received === 'undefined') {
        const parentPath = locPath.slice(0, -1);
        const parentInput = getAtPath(root, parentPath);
        out.push({ type: 'missing', loc, msg: 'Field required', input: parentInput });
        return;
      }
      const scalarMarker = getPydanticScalarMarker(issueSchema);
      if (scalarMarker === 'amount_bool_reject' && typeof input === 'boolean') {
        out.push({
          type: 'value_error', loc,
          msg: 'Value error, amount must be a number, not a boolean',
          input, ctx: { error: 'amount must be a number, not a boolean' },
        });
        return;
      }
      if (scalarMarker === 'datetime') {
        if (typeof input === 'number' && Number.isFinite(input)) {
          if (input > 9223372036854) {
            const detail = 'dates after 9999 are not supported as unix timestamps';
            out.push({
              type: 'datetime_parsing', loc,
              msg: `Input should be a valid datetime, ${detail}`,
              input, ctx: { error: detail },
            });
            return;
          }
          if (input < -9223372036854) {
            const detail = 'dates before 1 are not supported as unix timestamps';
            out.push({
              type: 'datetime_parsing', loc,
              msg: `Input should be a valid datetime, ${detail}`,
              input, ctx: { error: detail },
            });
            return;
          }
        }
        out.push({ type: 'datetime_type', loc, msg: 'Input should be a valid datetime', input });
        return;
      }
      if (scalarMarker === 'date') {
        if (typeof input === 'number' && Number.isFinite(input)) {
          if (Math.abs(input) > 9223372036854) {
            const detail = input > 0
              ? 'dates after 9999 are not supported as unix timestamps'
              : 'dates before 1 are not supported as unix timestamps';
            out.push({
              type: 'date_from_datetime_parsing', loc,
              msg: `Input should be a valid date or datetime, ${detail}`,
              input, ctx: { error: detail },
            });
            return;
          }
          if (((input % 86400) + 86400) % 86400 !== 0) {
            out.push({
              type: 'date_from_datetime_inexact', loc,
              msg: 'Datetimes provided to dates should have zero time - e.g. be exact dates',
              input,
            });
            return;
          }
        }
        out.push({ type: 'date_type', loc, msg: 'Input should be a valid date', input });
        return;
      }
      if (scalarMarker === 'uuid') {
        out.push({
          type: 'uuid_type', loc,
          msg: 'UUID input should be a string, bytes or UUID object', input,
        });
        return;
      }
      const rawSchema = unwrapForTraversal(issueSchema);
      const rawType = rawSchema?._def?.typeName;
      if (rawType === 'ZodEnum') {
        const opts = (rawSchema._def.values ?? []) as unknown[];
        const expected = joinChoices(opts.map(quoteLiteral));
        out.push({ type: 'literal_error', loc, msg: `Input should be ${expected}`, input, ctx: { expected } });
        return;
      }
      if (rawType === 'ZodLiteral') {
        const expected = quoteLiteral(rawSchema._def.value);
        out.push({ type: 'literal_error', loc, msg: `Input should be ${expected}`, input, ctx: { expected } });
        return;
      }
      const expected = (issue as any).expected as string;
      if (expected === 'string') {
        out.push({ type: 'string_type', loc, msg: 'Input should be a valid string', input });
        return;
      }
      if (expected === 'boolean') {
        if (typeof input === 'string') {
          out.push({ type: 'bool_parsing', loc, msg: 'Input should be a valid boolean, unable to interpret input', input });
        } else if (typeof input === 'number' && Number.isInteger(input)) {
          out.push({ type: 'bool_parsing', loc, msg: 'Input should be a valid boolean, unable to interpret input', input });
        } else {
          out.push({ type: 'bool_type', loc, msg: 'Input should be a valid boolean', input });
        }
        return;
      }
      if (expected === 'array') {
        out.push({ type: 'list_type', loc, msg: 'Input should be a valid list', input });
        return;
      }
      if (expected === 'object') {
        const s = unwrapForTraversal(issueSchema);
        const isModel = s?._def?.typeName === 'ZodObject';
        if (isModel) {
          out.push({
            type: 'model_attributes_type', loc,
            msg: 'Input should be a valid dictionary or object to extract fields from', input,
          });
        } else {
          out.push({ type: 'dict_type', loc, msg: 'Input should be a valid dictionary', input });
        }
        return;
      }
      if (expected === 'number' || expected === 'integer' || received === 'float') {
        if (received === 'nan') {
          if (schemaHasFiniteCheck(issueSchema)) {
            out.push({ type: 'finite_number', loc, msg: 'Input should be a finite number', input });
            return;
          }
          out.push({ type: 'float_type', loc, msg: 'Input should be a valid number', input });
          return;
        }
        const isInt = expected === 'integer' || isIntNumberSchema(issueSchema);
        if (isInt) {
          if (received === 'string') {
            out.push({
              type: 'int_parsing', loc,
              msg: 'Input should be a valid integer, unable to parse string as an integer', input,
            });
          } else if (received === 'float') {
            out.push({
              type: 'int_from_float', loc,
              msg: 'Input should be a valid integer, got a number with a fractional part', input,
            });
          } else {
            out.push({ type: 'int_type', loc, msg: 'Input should be a valid integer', input });
          }
        } else if (received === 'string') {
          out.push({
            type: 'float_parsing', loc,
            msg: 'Input should be a valid number, unable to parse string as a number', input,
          });
        } else {
          out.push({ type: 'float_type', loc, msg: 'Input should be a valid number', input });
        }
        return;
      }
      out.push({ type: 'value_error', loc, msg: issue.message, input });
      return;
    }

    if (issue.code === 'too_small') {
      const kind = (issue as any).type as string;
      const minimum = (issue as any).minimum as number;
      const inclusive = (issue as any).inclusive !== false;
      if (kind === 'string') {
        out.push({
          type: 'string_too_short', loc,
          msg: `String should have at least ${minimum} character${minimum === 1 ? '' : 's'}`,
          input, ctx: { min_length: minimum },
        });
      } else if (kind === 'array') {
        const actual = Array.isArray(input) ? input.length : 0;
        out.push({
          type: 'too_short', loc,
          msg: `List should have at least ${minimum} item${minimum === 1 ? '' : 's'} after validation, not ${actual}`,
          input, ctx: { field_type: 'List', min_length: minimum, actual_length: actual },
        });
      } else if (inclusive) {
        out.push({
          type: 'greater_than_equal', loc,
          msg: `Input should be greater than or equal to ${minimum}`,
          input, ctx: { ge: minimum },
        });
      } else {
        out.push({
          type: 'greater_than', loc,
          msg: `Input should be greater than ${minimum}`,
          input, ctx: { gt: minimum },
        });
      }
      return;
    }

    if (issue.code === 'too_big') {
      const kind = (issue as any).type as string;
      const maximum = (issue as any).maximum as number;
      const inclusive = (issue as any).inclusive !== false;
      if (kind === 'string') {
        out.push({
          type: 'string_too_long', loc,
          msg: `String should have at most ${maximum} character${maximum === 1 ? '' : 's'}`,
          input, ctx: { max_length: maximum },
        });
      } else if (kind === 'array') {
        const actual = Array.isArray(input) ? input.length : 0;
        out.push({
          type: 'too_long', loc,
          msg: `List should have at most ${maximum} item${maximum === 1 ? '' : 's'} after validation, not ${actual}`,
          input, ctx: { field_type: 'List', max_length: maximum, actual_length: actual },
        });
      } else if (inclusive) {
        out.push({
          type: 'less_than_equal', loc,
          msg: `Input should be less than or equal to ${maximum}`,
          input, ctx: { le: maximum },
        });
      } else {
        out.push({
          type: 'less_than', loc,
          msg: `Input should be less than ${maximum}`,
          input, ctx: { lt: maximum },
        });
      }
      return;
    }

    if (issue.code === 'not_finite') {
      out.push({ type: 'finite_number', loc, msg: 'Input should be a finite number', input });
      return;
    }

    if (issue.code === 'invalid_string') {
      const validation = (issue as any).validation;
      if (validation === 'regex') {
        const s = unwrapForTraversal(issueSchema);
        const regexCheck = s?._def?.checks?.find((c: any) => c.kind === 'regex');
        const pattern = regexCheck?.regex instanceof RegExp ? regexCheck.regex.source : '';
        out.push({
          type: 'string_pattern_mismatch', loc,
          msg: `String should match pattern '${pattern}'`,
          input, ctx: { pattern },
        });
      } else if (validation === 'uuid') {
        const raw = typeof input === 'string' ? input : String(input ?? '');
        out.push({
          type: 'uuid_parsing', loc,
          msg: `Input should be a valid UUID, invalid length: found ${raw.length}`,
          input, ctx: { error: `invalid length: found ${raw.length}` },
        });
      } else {
        out.push({ type: 'value_error', loc, msg: issue.message, input });
      }
      return;
    }

    if (issue.code === 'invalid_enum_value') {
      const opts = (issue as any).options as unknown[];
      const expected = joinChoices(opts.map(quoteLiteral));
      out.push({
        type: 'literal_error', loc,
        msg: `Input should be ${expected}`, input, ctx: { expected },
      });
      return;
    }

    if (issue.code === 'invalid_literal') {
      if (inputPath.length > 0) {
        const parentPath = inputPath.slice(0, -1);
        const parent = getAtPath(root, parentPath);
        const lastKey = inputPath[inputPath.length - 1];
        if (isPlainObject(parent) && typeof lastKey === 'string'
          && !Object.prototype.hasOwnProperty.call(parent, lastKey)) {
          out.push({ type: 'missing', loc, msg: 'Field required', input: parent });
          return;
        }
      }
      const expectedRaw = (issue as any).expected;
      const expected = quoteLiteral(expectedRaw);
      out.push({
        type: 'literal_error', loc,
        msg: `Input should be ${expected}`, input, ctx: { expected },
      });
      return;
    }

    if (issue.code === 'invalid_union') {
      // 缺失字段在 union 字段上应报单个 missing（Pydantic 不会展开 union 分支）
      if (inputPath.length > 0) {
        const parentPath = inputPath.slice(0, -1);
        const parent = getAtPath(root, parentPath);
        const lastKey = inputPath[inputPath.length - 1];
        if (isPlainObject(parent) && typeof lastKey === 'string' && !Object.prototype.hasOwnProperty.call(parent, lastKey)) {
          out.push({ type: 'missing', loc, msg: 'Field required', input: parent });
          return;
        }
      }
      const unionSchema = unwrapForTraversal(issueSchema ?? schemaRoot);
      const options: any[] = unionSchema?._def?.options ?? [];
      const unionErrors: any[] = (issue as any).unionErrors ?? [];
      unionErrors.forEach((ze: any, idx: number) => {
        const opt = options[idx];
        const label = pydanticTypeName(opt);
        for (const sub of (ze.issues ?? []) as z.ZodIssue[]) {
          const subPath = sub.path;
          const insertAt = Math.min(issue.path.length, subPath.length);
          const branchLocPath = [
            ...subPath.slice(0, insertAt),
            label,
            ...subPath.slice(insertAt),
          ];
          mapIssue(sub, opt, subPath, branchLocPath);
        }
      });
      return;
    }

    if (issue.code === 'unrecognized_keys') {
      const keys: string[] = (issue as any).keys ?? [];
      const obj = getAtPath(root, inputPath);
      for (const key of keys) {
        out.push({
          type: 'extra_forbidden',
          loc: [...loc, key],
          msg: 'Extra inputs are not permitted',
          input: isPlainObject(obj) ? obj[key] : undefined,
        });
      }
      return;
    }

    if (issue.code === 'custom') {
      const meta = (issue as any).pydantic ?? (issue as any).params?.pydantic;
      if (meta && typeof meta === 'object') {
        out.push({
          type: String(meta.type ?? 'value_error'),
          loc: meta.loc ? [locPrefix, ...meta.loc] : loc,
          msg: String(meta.msg ?? issue.message),
          input,
          ...(meta.ctx ? { ctx: meta.ctx } : {}),
        });
        return;
      }
      const msg = issue.message;
      let ctx: Record<string, unknown> | undefined;
      if (msg.startsWith('Value error, ')) {
        ctx = { error: msg.slice('Value error, '.length) };
      }
      out.push({ type: 'value_error', loc, msg, input, ...(ctx ? { ctx } : {}) });
      return;
    }

    out.push({ type: 'value_error', loc, msg: issue.message, input });
  };

  const orderKey = (path: Array<string | number>): number[] => {
    const parts: number[] = [];
    let s: any = schemaRoot;
    for (const seg of path) {
      s = unwrapForTraversal(s);
      if (s?._def?.typeName === 'ZodEffects') s = s._def.schema;
      if (s?._def?.typeName === 'ZodPipeline') s = s._def.out ?? s._def.in;
      s = unwrapForTraversal(s);
      const tn = s?._def?.typeName;
      if (tn === 'ZodObject') {
        const shape = typeof s._def.shape === 'function' ? s._def.shape() : s._def.shape;
        const keys = Object.keys(shape ?? {});
        const idx = typeof seg === 'string' ? keys.indexOf(seg) : -1;
        if (idx < 0) { parts.push(100000); break; }
        parts.push(idx);
        s = shape[seg];
      } else if (tn === 'ZodArray') {
        if (typeof seg === 'number') { parts.push(seg); s = s._def.type; }
        else { parts.push(100000); break; }
      } else if (tn === 'ZodRecord') {
        parts.push(0);
        s = s._def.valueType ?? s._def.type;
      } else if (tn === 'ZodUnion') {
        parts.push(0);
      } else {
        parts.push(0);
        break;
      }
    }
    return parts;
  };
  const stringLengthPaths = new Set(
    issues
      .filter((i) => (i.code === 'too_small' || i.code === 'too_big')
        && ((i as any).type === 'string'))
      .map((i) => JSON.stringify(i.path)),
  );
  const notFinitePaths = new Set(
    issues
      .filter((i) => i.code === 'not_finite')
      .map((i) => JSON.stringify(i.path)),
  );
  // Pydantic 在标量类型校验失败（如 float 传给 int 字段）后不再继续跑数值边界约束。
  const intTypeFailedPaths = new Set(
    issues
      .filter((i) => i.code === 'invalid_type' && (i as any).expected === 'integer')
      .map((i) => JSON.stringify(i.path)),
  );
  const filteredIssues = issues.filter((i) => {
    if (i.code === 'invalid_string' && (i as any).validation === 'regex'
      && stringLengthPaths.has(JSON.stringify(i.path))) return false;
    if ((i.code === 'too_small' || i.code === 'too_big')
      && (notFinitePaths.has(JSON.stringify(i.path)) || intTypeFailedPaths.has(JSON.stringify(i.path)))) return false;
    return true;
  });
  const ordered = filteredIssues.map((issue, idx) => ({ issue, idx, key: orderKey(issue.path) }))
    .sort((a, b) => {
      const len = Math.min(a.key.length, b.key.length);
      for (let i = 0; i < len; i++) {
        if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
      }
      if (a.key.length !== b.key.length) return a.key.length - b.key.length;
      return a.idx - b.idx;
    })
    .map((x) => x.issue);
  for (const issue of ordered) {
    mapIssue(issue, resolveSchemaAtPath(schemaRoot, issue.path), issue.path, issue.path);
  }
  return out;
}

// ===========================================================================
// 日期/UUID 自定义 Zod schema（带 Pydantic 专属错误参数）
// ===========================================================================

export function isValidPydanticDateString(raw: string): boolean {
  if (!raw || raw !== raw.trim()) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|[+-]\d{2}:?\d{2})?)?$/.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > days) return false;
  if (m[4] !== undefined) {
    if (Number(m[4]) !== 0 || Number(m[5]) !== 0) return false;
    if (m[6] !== undefined && Number(m[6]) !== 0) return false;
    if (m[7] !== undefined && !/^0+$/.test(m[7])) return false;
  }
  return true;
}

export function isValidPydanticDatetimeString(raw: string): boolean {
  if (raw !== raw.trim() || !raw) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|([+-])(\d{2}):?(\d{2}))?)?$/.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > days) return false;
  if (m[4] !== undefined) {
    const hh = Number(m[4]);
    const mm = Number(m[5]);
    const ss = m[6] !== undefined ? Number(m[6]) : 0;
    if (hh > 23 || mm > 59 || ss > 59) return false;
  }
  if (m[10] !== undefined) {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return false;
  }
  return true;
}

/** Pydantic datetime 字符串解析错误（供 refine 透传精确 type/msg/ctx）。 */
function pydanticDatePartError(
  raw: string,
  kind: 'datetime' | 'date',
): { type: string; msg: string; ctx?: Record<string, unknown> } | null {
  const type = kind === 'datetime' ? 'datetime_from_date_parsing' : 'date_from_datetime_parsing';
  const prefix = kind === 'datetime'
    ? 'Input should be a valid datetime or date'
    : 'Input should be a valid date or datetime';
  const fail = (detail: string, customType?: string, customMsg?: string) => ({
    type: customType ?? type,
    msg: customMsg ?? `${prefix}, ${detail}`,
    ctx: { error: detail },
  });
  if (raw.length < 10) return fail('input is too short');
  if (!/^\d{4}$/.test(raw.slice(0, 4))) return fail('invalid character in year');
  if (raw[4] !== '-') return fail('invalid date separator, expected `-`');
  if (!/^\d{2}$/.test(raw.slice(5, 7))) return fail('invalid character in month');
  if (raw[7] !== '-') return fail('invalid date separator, expected `-`');
  if (!/^\d{2}$/.test(raw.slice(8, 10))) return fail('invalid character in day');
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (year === 0) {
    return kind === 'datetime'
      ? fail('year 0 is out of range', 'datetime_parsing', 'Input should be a valid datetime, year 0 is out of range')
      : fail('year 0 is out of range', 'date_parsing', 'Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range');
  }
  if (month < 1 || month > 12) return fail('month value is outside expected range of 1-12');
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > days) return fail('day value is outside expected range');
  return null;
}

export function pydanticDatetimeError(raw: unknown): { type: string; msg: string; ctx?: Record<string, unknown> } | null {
  if (typeof raw !== 'string') return null;
  const prefix = 'Input should be a valid datetime or date';
  const unexpected = {
    type: 'datetime_from_date_parsing',
    msg: `${prefix}, unexpected extra characters at the end of the input`,
    ctx: { error: 'unexpected extra characters at the end of the input' },
  };
  const dateErr = pydanticDatePartError(raw, 'datetime');
  if (dateErr) return dateErr;
  if (raw.length === 10) return null;
  const sep = raw[10];
  if (sep !== 'T' && sep !== 't' && sep !== ' ') return unexpected;
  const timePart = raw.slice(11);
  const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|[+-]\d{2}:?\d{2})?$/.exec(timePart);
  if (!m) return unexpected;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] !== undefined ? Number(m[3]) : 0;
  if (hh > 23 || mm > 59 || ss > 59) return unexpected;
  if (m[5] && m[5] !== 'Z' && m[5] !== 'z') {
    const sign = m[5][0];
    const digits = m[5].slice(1).replace(':', '');
    const oh = Number(digits.slice(0, 2));
    const om = Number(digits.slice(2, 4));
    if (oh > 23 || om > 59 || (sign === '+' && oh === 24)) return unexpected;
    if (oh === 24) return unexpected;
  }
  return null;
}

export function pydanticDateError(raw: unknown): { type: string; msg: string; ctx?: Record<string, unknown> } | null {
  if (typeof raw !== 'string') return null;
  const prefix = 'Input should be a valid date or datetime';
  const fail = (detail: string, type = 'date_from_datetime_parsing') => ({
    type,
    msg: type === 'date_from_datetime_inexact'
      ? 'Datetimes provided to dates should have zero time - e.g. be exact dates'
      : `${prefix}, ${detail}`,
    ...(type === 'date_from_datetime_inexact' ? {} : { ctx: { error: detail } }),
  });
  const dateErr = pydanticDatePartError(raw, 'date');
  if (dateErr) return dateErr;
  if (raw.length === 10) return null;
  const sep = raw[10];
  if (sep !== 'T' && sep !== 't' && sep !== ' ') {
    return fail('unexpected extra characters at the end of the input');
  }
  const timePart = raw.slice(11);
  if (timePart.length < 5) return fail('input is too short');
  if (!/^\d{2}:\d{2}/.test(timePart)) return fail('input is too short');
  const hh = Number(timePart.slice(0, 2));
  const mm = Number(timePart.slice(3, 5));
  if (hh > 23) return fail('hour value is outside expected range of 0-23');
  if (mm > 59) return fail('minute value is outside expected range of 0-59');
  let rest = timePart.slice(5);
  let ss = 0;
  let fraction = '';
  let tz = '';
  if (rest.startsWith(':')) {
    if (!/^\d{2}/.test(rest.slice(1))) return fail('input is too short');
    ss = Number(rest.slice(1, 3));
    if (ss > 59) return fail('second value is outside expected range of 0-59');
    rest = rest.slice(3);
  }
  if (rest.startsWith('.')) {
    const fm = /^\.(\d+)/.exec(rest);
    if (!fm) return fail('input is too short');
    fraction = fm[1];
    rest = rest.slice(fm[0].length);
  }
  if (rest) {
    if (rest === 'Z' || rest === 'z') {
      tz = rest;
      rest = '';
    } else if (rest[0] === '+' || rest[0] === '-') {
      const tm = /^([+-])(\d{2}):?(\d{2})/.exec(rest);
      if (!tm) {
        const tmShort = /^([+-])(\d{2})/.exec(rest);
        if (tmShort) {
          if (Number(tmShort[2]) >= 24) return fail('timezone offset must be less than 24 hours');
          return fail('invalid timezone minute');
        }
        return fail('unexpected extra characters at the end of the input');
      }
      const oh = Number(tm[2]);
      const om = Number(tm[3]);
      if (oh >= 24) return fail('timezone offset must be less than 24 hours');
      if (om > 59) return fail('invalid timezone minute');
      tz = tm[0];
      rest = rest.slice(tm[0].length);
    }
  }
  if (rest) return fail('unexpected extra characters at the end of the input');
  if (hh !== 0 || mm !== 0 || ss !== 0 || /[1-9]/.test(fraction) || tz) {
    return fail('', 'date_from_datetime_inexact');
  }
  return null;
}

export function pydanticPositiveFloatSchema(options: { rejectBoolean?: boolean } = {}) {
  const inner = z.number().finite().gt(0);
  const pre = z.preprocess((value) => {
    if (options.rejectBoolean && typeof value === 'boolean') return value;
    return coercePydanticFloat(value);
  }, inner);
  if (options.rejectBoolean) {
    markPydanticScalar(pre, 'amount_bool_reject');
  }
  return pre as unknown as z.ZodType<number>;
}

export function pydanticDatetimeSchema() {
  const inner = z.string().superRefine((val, ctx) => {
    const err = pydanticDatetimeError(val);
    if (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err.msg,
        params: { pydantic: { type: err.type, msg: err.msg, ...(err.ctx ? { ctx: err.ctx } : {}) } },
      });
    }
  });
  const schema = z.preprocess((value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const d = new Date(value * 1000);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return value;
  }, inner);
  (schema as any).__pydanticType = 'datetime';
  return markPydanticScalar(schema, 'datetime') as unknown as z.ZodType<string>;
}

export function pydanticDateSchema() {
  const inner = z.string().superRefine((val, ctx) => {
    const err = pydanticDateError(val);
    if (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err.msg,
        params: { pydantic: { type: err.type, msg: err.msg, ...(err.ctx ? { ctx: err.ctx } : {}) } },
      });
    }
  });
  const schema = z.preprocess((value) => {
    if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 9223372036854) {
      if (((value % 86400) + 86400) % 86400 === 0) {
        const d = new Date(value * 1000);
        if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
      }
    }
    return value;
  }, inner);
  (schema as any).__pydanticType = 'date';
  return markPydanticScalar(schema, 'date') as unknown as z.ZodType<string>;
}

export function pydanticUuidStringError(raw: string): string | null {
  const hyphenated = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  if (hyphenated.test(raw)
    || /^[0-9a-fA-F]{32}$/.test(raw)
    || (raw.startsWith('{') && raw.endsWith('}') && hyphenated.test(raw.slice(1, -1)))
    || (raw.startsWith('urn:uuid:') && hyphenated.test(raw.slice(9)))) return null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!/[0-9a-fA-F-]/.test(ch)) {
      return `invalid character: found \`${ch}\` at ${i}`;
    }
  }
  if (raw.includes('-')) {
    const groups = raw.split('-');
    if (groups.length !== 5) {
      return `invalid group count: expected 5, found ${groups.length}`;
    }
  }
  const validGroups = raw.length === 36
    && raw.split('-').map((g) => g.length).join(',') === '8,4,4,4,12';
  if (!validGroups && raw.length !== 32) {
    return `invalid length: found ${raw.length}`;
  }
  return 'invalid UUID format';
}

/** Pydantic 宽松 UUID 字符串校验（支持 32 位 hex 与标准 36 位带连字符形式）。 */
export function pydanticUuidSchema() {
  const schema = z.string().superRefine((val, ctx) => {
    const detail = pydanticUuidStringError(val);
    if (detail) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Input should be a valid UUID, ${detail}`,
        params: {
          pydantic: {
            type: 'uuid_parsing',
            msg: `Input should be a valid UUID, ${detail}`,
            ctx: { error: detail },
          },
        },
      });
    }
  });
  (schema as any).__pydanticType = 'uuid';
  return markPydanticScalar(schema, 'uuid') as unknown as z.ZodType<string>;
}
