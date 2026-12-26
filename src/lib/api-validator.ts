import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import type { Context } from 'hono';
import { validationError } from './http-error';
import {
  coerceForSchema, coercePydanticInt, decodeJsonFastApi, mapZodIssuesToPydantic,
  type PydanticIssue,
} from './pydantic-validation';

export { coercePydanticInt };
export type { Context };

export function isFastApiJsonContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const media = contentType.split(';', 1)[0].trim().toLowerCase();
  const slash = media.indexOf('/');
  if (slash <= 0 || slash === media.length - 1) return false;
  const main = media.slice(0, slash).trim();
  const sub = media.slice(slash + 1).trim();
  if (main !== 'application') return false;
  return sub === 'json' || sub.endsWith('+json');
}

export function pythonBytesRepr(bytes: Uint8Array): string {
  const hasSingle = bytes.includes(39);
  const hasDouble = bytes.includes(34);
  const quote = hasSingle && !hasDouble ? '"' : "'";
  const quoteCode = quote.charCodeAt(0);
  let out = `b${quote}`;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 92) out += '\\\\';
    else if (b === quoteCode) out += '\\' + quote;
    else if (b === 9) out += '\\t';
    else if (b === 10) out += '\\n';
    else if (b === 13) out += '\\r';
    else if (b >= 32 && b <= 126) out += String.fromCharCode(b);
    else out += `\\x${b.toString(16).padStart(2, '0')}`;
  }
  return out + quote;
}

export async function readRawRequestBody(c: any): Promise<{
  bytes: Uint8Array;
  text: string;
  validUtf8: boolean;
}> {
  const hreq = c.req;
  hreq.bodyCache = hreq.bodyCache || {};
  const cache = hreq.bodyCache;
  let buffer: ArrayBuffer | null = null;
  try {
    if (cache.arrayBuffer) {
      buffer = await cache.arrayBuffer;
    } else if (cache.json) {
      const value = await cache.json;
      const encoded = new TextEncoder().encode(JSON.stringify(value));
      buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
      cache.arrayBuffer = Promise.resolve(buffer);
    } else if (cache.text) {
      const text = await cache.text;
      const encoded = new TextEncoder().encode(text);
      buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
      cache.arrayBuffer = Promise.resolve(buffer);
    } else if (!hreq.raw.bodyUsed) {
      const p = hreq.raw.arrayBuffer();
      cache.arrayBuffer = p;
      buffer = await p;
    } else {
      const text = await hreq.text();
      const encoded = new TextEncoder().encode(text);
      buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
      cache.arrayBuffer = Promise.resolve(buffer);
    }
  } catch {
    buffer = new ArrayBuffer(0);
  }
  if (!buffer) buffer = new ArrayBuffer(0);
  if (!cache.arrayBuffer) cache.arrayBuffer = Promise.resolve(buffer);
  const bytes = new Uint8Array(buffer);
  let validUtf8 = true;
  let text = '';
  try {
    // Python json.loads(bytes) 支持 UTF-8/16/32 BOM 自动检测；UTF-8 BOM 等价 utf-8-sig
    if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff) {
      text = new TextDecoder('utf-32be', { fatal: true, ignoreBOM: false }).decode(bytes);
    } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) {
      text = new TextDecoder('utf-32le', { fatal: true, ignoreBOM: false }).decode(bytes);
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      text = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: false }).decode(bytes);
    } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      text = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: false }).decode(bytes);
    } else {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
      if (text.startsWith('\uFEFF')) text = text.slice(1);
    }
  } catch {
    validUtf8 = false;
    text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(bytes);
  }
  if (!cache.text) cache.text = Promise.resolve(text);
  return { bytes, text, validUtf8 };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** FastAPI 模型 body 根非 object 时的校验错误。 */
export function modelAttributesError(c: any, input: unknown): Response {
  return validationError(c, [{
    type: 'model_attributes_type',
    loc: ['body'],
    msg: 'Input should be a valid dictionary or object to extract fields from',
    input,
  }]);
}

export type DecodedJsonBodyState =
  | { kind: 'fatal'; response: Response }
  | { kind: 'empty' }
  | { kind: 'nonjson'; input: string }
  | { kind: 'root_invalid'; input: unknown }
  | { kind: 'object'; root: Record<string, unknown>; coerced: unknown };

/** 读取并解析请求体，供 body 校验与 path/header 组合错误合并使用。 */
export async function decodeJsonBodyState(c: any, schema: any): Promise<DecodedJsonBodyState> {
  const contentType = c.req.header('content-type') || '';
  const isJson = isFastApiJsonContentType(contentType);
  const rawBody = await readRawRequestBody(c);
  const text = rawBody.text;

  if (rawBody.bytes.length === 0) return { kind: 'empty' };
  if (!isJson) {
    return { kind: 'nonjson', input: pythonBytesRepr(rawBody.bytes) };
  }
  if (!rawBody.validUtf8) {
    return { kind: 'fatal', response: c.json({ detail: 'There was an error parsing the body' }, 400) };
  }
  const decoded = decodeJsonFastApi(text);
  if (!decoded.ok) {
    return {
      kind: 'fatal',
      response: validationError(c, [{
        type: 'json_invalid', loc: ['body', decoded.pos], msg: 'JSON decode error',
        input: {}, ctx: { error: decoded.msg },
      }]),
    };
  }
  const original = decoded.value;
  if (!isPlainObject(original)) return { kind: 'root_invalid', input: original };
  const coerced = coerceForSchema(schema, original);
  return { kind: 'object', root: original, coerced };
}

/** 对解码后的 body 状态执行 schema 校验，返回 Pydantic issues 或校验后的数据。 */
export async function validateDecodedJsonState(
  c: any, schema: any, state: DecodedJsonBodyState,
): Promise<{ issues: PydanticIssue[]; data?: unknown }> {
  if (state.kind === 'fatal') return { issues: [] };
  if (state.kind === 'empty') {
    return { issues: [{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }] };
  }
  if (state.kind === 'nonjson' || state.kind === 'root_invalid') {
    return {
      issues: [{
        type: 'model_attributes_type', loc: ['body'],
        msg: 'Input should be a valid dictionary or object to extract fields from',
        input: state.input,
      }],
    };
  }
  try { (c as any).set('__pydanticBodyRoot', state.root); } catch { /* ignore */ }
  try { (c as any).set('__pydanticCoercedBody', state.coerced); } catch { /* ignore */ }
  try {
    (c.req as any).bodyCache = (c.req as any).bodyCache || {};
    (c.req as any).bodyCache.text = Promise.resolve(JSON.stringify(state.coerced));
  } catch { /* ignore */ }
  const result = await schema.safeParseAsync(state.coerced);
  if (!result.success) {
    return {
      issues: mapZodIssuesToPydantic(result.error.issues, 'body', state.root, schema) as PydanticIssue[],
    };
  }
  return { issues: [], data: result.data };
}

/**
 * 完整对齐 FastAPI/Pydantic 的 JSON body 预处理：
 * - 空 body / 非 JSON Content-Type / 畸形 JSON / 根非 object；
 * - 对 object 根按 Zod schema 预转换（Pydantic 宽松 int/float/bool）；
 * - 将转换后的对象写入 Hono bodyCache，供其他读取方拿到转换后的对象。
 */
export async function preparePydanticJson(c: any, schema: any): Promise<Response | null> {
  const state = await decodeJsonBodyState(c, schema);
  if (state.kind === 'fatal') return state.response;
  const { issues } = await validateDecodedJsonState(c, schema, state);
  if (issues.length) return validationError(c, issues);
  return null;
}

/** Pydantic 风格 422 响应（供 apiValidator 与各自定义 validator 共用）。 */
export function pydanticValidationErrorResponse(
  c: any,
  issues: z.ZodIssue[],
  schema: any,
  locPrefix: 'body' | 'query' = 'body',
  rootOverride?: unknown,
): Response {
  let root = rootOverride;
  if (root === undefined && locPrefix === 'body') {
    try { root = (c as any).get('__pydanticBodyRoot'); } catch { /* ignore */ }
  }
  const validation = mapZodIssuesToPydantic(issues, locPrefix, root, schema) as unknown as Array<{
    type: string; loc: Array<string | number>; msg: string; input?: unknown; ctx?: Record<string, unknown>;
  }>;
  return validationError(c, validation);
}

/** 旧名称兼容：根据 Zod issues 生成 Pydantic validation[]。 */
export function zodIssuesToPydantic(
  issues: z.ZodIssue[],
  locPrefix: string,
  root?: unknown,
  schema?: any,
): Array<Record<string, unknown>> {
  return mapZodIssuesToPydantic(issues, locPrefix, root, schema ?? {}) as unknown as Array<Record<string, unknown>>;
}


/** 直接基于已解析/转换后的 body 执行 Zod 校验，并把结果写入 Hono validatedData。 */
export function jsonBodyValidator<T extends z.ZodTypeAny>(schema: T) {
  return async (c: any, next: any) => {
    const state = await decodeJsonBodyState(c, schema);
    if (state.kind === 'fatal') return state.response;
    const { issues, data } = await validateDecodedJsonState(c, schema, state);
    if (issues.length) return validationError(c, issues);
    (c.req as any).addValidatedData('json', data);
    await next();
  };
}

/** 带 FastAPI JSON 预处理 + Pydantic 错误映射的 zValidator（保留原 validator 泛型）。 */
export function pydanticJsonValidator<T extends z.ZodTypeAny>(schema: T) {
  const validator = zValidator('json', schema);
  return jsonBodyValidator(schema) as unknown as typeof validator;
}

export function apiValidator<T extends z.ZodTypeAny>(
  target: 'json' | 'query' | 'form',
  schema: T,
) {
  const validator = zValidator(target, schema, (result, c) => {
    if (result.success) return;
    const locPrefix = target === 'query' ? 'query' : 'body';
    const rawRoot = target === 'query' ? (result as any).data : undefined;
    return pydanticValidationErrorResponse(c, result.error.issues, schema, locPrefix, rawRoot);
  });
  if (target !== 'json') return validator;
  return jsonBodyValidator(schema) as unknown as typeof validator;
}

/** 兼容旧调用：仅做 body 缺失/Content-Type 预检（无 schema 时不做类型转换）。 */
export function jsonBodyPrecheck(c: any): Response | null {
  const contentType = (c.req.header('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return validationError(c, [{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }]);
  }
  return null;
}

export async function jsonBodyParsePrecheck(c: any): Promise<Response | null> {
  return preparePydanticJson(c, {});
}

export type { PydanticIssue };
