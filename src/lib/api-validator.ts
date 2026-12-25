import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import type { Context } from 'hono';

// FastAPI 兼容校验错误:zValidator 默认 400,原版 Pydantic 语义是 422
// VALIDATION_ERROR + 结构化 issues(对齐 admin_backup.ts 的 apiValidator)。
export function zodIssueToPydantic(issue: z.ZodIssue, locPrefix: string, input?: unknown) {
  const base: Record<string, unknown> = {
    loc: [locPrefix, ...issue.path],
  };
  if (issue.code === 'invalid_type') {
    if ((issue as any).received === 'undefined') {
      return { ...base, type: 'missing', msg: 'Field required', ...(input !== undefined ? { input } : { input: null }) };
    }
    if (issue.expected === 'string') {
      if ((issue as any).received === 'number' || (issue as any).received === 'boolean') {
        return { ...base, type: 'string_type', msg: 'Input should be a valid string', input: (issue as any).received };
      }
      return { ...base, type: 'string_type', msg: issue.message, input: (issue as any).received };
    }
    if (issue.expected === 'number' || issue.expected === 'integer') {
      if ((issue as any).received === 'float') {
        return { ...base, type: 'int_from_float', msg: 'Input should be a valid integer, got a number with a fractional part', input: (issue as any).received };
      }
      return { ...base, type: 'int_type', msg: 'Input should be a valid integer', input: (issue as any).received };
    }
    if (issue.expected === 'boolean') {
      return { ...base, type: 'bool_parsing', msg: 'Input should be a valid boolean', input: (issue as any).received };
    }
    return { ...base, type: 'value_error', msg: issue.message };
  }
  if (issue.code === 'too_small') {
    const origin = (issue as any).origin ?? 'number';
    if (origin === 'string') {
      return { ...base, type: 'string_too_short', msg: `String should have at least ${issue.minimum} character${Number(issue.minimum) === 1 ? '' : 's'}` };
    }
    if (origin === 'array') {
      return { ...base, type: 'too_short', msg: `List should have at least ${issue.minimum} item${Number(issue.minimum) === 1 ? '' : 's'}`, ctx: { min_length: issue.minimum } };
    }
    return { ...base, type: 'greater_than_equal', msg: `Input should be greater than or equal to ${issue.minimum}`, ctx: { ge: issue.minimum } };
  }
  if (issue.code === 'too_big') {
    const origin = (issue as any).origin ?? 'number';
    if (origin === 'string') {
      return { ...base, type: 'string_too_long', msg: `String should have at most ${issue.maximum} character${Number(issue.maximum) === 1 ? '' : 's'}` };
    }
    if (origin === 'array') {
      return { ...base, type: 'too_long', msg: `List should have at most ${issue.maximum} item${Number(issue.maximum) === 1 ? '' : 's'}`, ctx: { max_length: issue.maximum } };
    }
    return { ...base, type: 'less_than_equal', msg: `Input should be less than or equal to ${issue.maximum}`, ctx: { le: issue.maximum } };
  }
  if (issue.code === 'invalid_enum_value') {
    const opts = issue.options;
    const quoted = opts.map((v) => `'${String(v)}'`);
    const msg = quoted.length <= 1 ? `Input should be ${quoted.join(', ')}` : `Input should be ${quoted.slice(0, -1).join(', ')} or ${quoted[quoted.length - 1]}`;
    return { ...base, type: 'literal_error', msg, input: input ?? issue.received };
  }
  if (issue.code === 'invalid_literal') {
    return { ...base, type: 'literal_error', msg: `Input should be '${String((issue as any).expected)}'`, input: input ?? (issue as any).received };
  }
  return { ...base, type: 'value_error', msg: issue.message };
}

export function jsonBodyPrecheck(c: any): Response | null {
  const contentType = (c.req.header('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return c.json({
      error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', request_id: c.req.header('cf-ray') || '' },
      detail: 'Request validation failed',
      validation: [{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }],
    }, 422);
  }
  return null;
}

export async function jsonBodyParsePrecheck(c: any): Promise<Response | null> {
  // 使用 HonoRequest.text() 而不是 raw.clone()：body 可能已被前置中间件通过
  // c.req.json() 读取并缓存，Hono 会在 bodyCache 间转换；raw.clone() 会抛 unusable。
  let text = '';
  try {
    text = await c.req.text();
  } catch {
    text = '';
  }
  if (!text.trim()) {
    return c.json({
      error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', request_id: c.req.header('cf-ray') || '' },
      detail: 'Request validation failed',
      validation: [{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }],
    }, 422);
  }
  try {
    const parsed = JSON.parse(text);
    try { (c as any).set('__pydanticBodyRoot', parsed); } catch { /* ignore */ }
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Invalid JSON';
    return c.json({
      error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', request_id: c.req.header('cf-ray') || '' },
      detail: 'Request validation failed',
      validation: [{ type: 'json_invalid', loc: ['body', 1], msg: 'JSON decode error', input: {}, ctx: { error: detail } }],
    }, 422);
  }
  return null;
}

export function apiValidator<T extends z.ZodTypeAny>(
  target: 'json' | 'query' | 'form',
  schema: T,
) {
  const validator = zValidator(target, schema, (result, c) => {
    if (result.success) return;
    const locPrefix = target === 'query' ? 'query' : 'body';
    let root: unknown;
    if (target === 'json') {
      try { root = (c as any).get('__pydanticBodyRoot'); } catch { /* ignore */ }
    }
    return c.json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        request_id: c.req.header('cf-ray') || '',
      },
      detail: 'Request validation failed',
      validation: zodIssuesToPydantic(result.error.issues, locPrefix, root),
    }, 422);
  });
  if (target !== 'json') return validator;
  return async (c: any, next: any) => {
    const pre = await jsonBodyParsePrecheck(c);
    if (pre) return pre;
    return validator(c, next);
  };
}

export type { Context };

/** 将 Zod issues 映射为 Pydantic v2 风格 error 列表；root 用于补齐 input。 */
export function zodIssuesToPydantic(
  issues: z.ZodIssue[],
  locPrefix: string,
  root?: unknown,
): Array<Record<string, unknown>> {
  return issues.map((issue) => {
    let input: unknown = undefined;
    if (root !== undefined && typeof root === 'object' && root !== null) {
      let cur: any = root;
      const missing = issue.code === 'invalid_type' && (issue as any).received === 'undefined';
      const path = missing && issue.path.length > 0 ? issue.path.slice(0, -1) : issue.path;
      for (const key of path) {
        if (cur && typeof cur === 'object' && key in cur) cur = cur[key];
        else { cur = undefined; break; }
      }
      input = cur;
    }
    if (input === undefined && issue.code === 'invalid_type' && (issue as any).received === 'undefined') {
      return zodIssueToPydantic(issue, locPrefix, root);
    }
    return zodIssueToPydantic(issue, locPrefix, input);
  });
}


/** Pydantic v2 lax int coercion（字符串数字/整值浮点/bool）。 */
export function coercePydanticInt(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return value;
    return Number.isInteger(value) ? value : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[+-]?\d+$/.test(trimmed)) return Number(trimmed);
    const m = /^([+-]?\d+)\.0+$/.exec(trimmed);
    if (m) return Number(m[1]);
  }
  return value;
}
