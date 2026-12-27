/**
 * MCP Streamable HTTP 传输层的 JSON-RPC 消息校验与错误文案
 * （Python MCP SDK 1.30.0：mcp.types.JSONRPCMessage，Pydantic 2.14 智能 union）。
 *
 * POST 的 body 经 json.loads 后先过 JSONRPCMessage.model_validate：四个成员按顺序
 * JSONRPCRequest / JSONRPCNotification / JSONRPCResponse / JSONRPCError 逐一校验，任一通过即成功
 * （取第一个通过的），全部失败时把四个成员的 Pydantic 错误合并成一段 ValidationError 原文：
 * `Validation error: {n} validation errors for JSONRPCMessage\n...`。
 */
import { laxInt, laxStr, strictInt, pyIsInt } from '../lib/pydantic-lax';
import { pydanticToJsonCompact } from '../lib/python-json';
import { isPyFloat, isPyInt, pyInt, pyReprTruncated, pythonTypeName, type PyInt } from '../lib/py-repr';
import { renderValidationError, type Issue } from './arg-model';

export type RequestId = string | PyInt;

export type JsonRpcMessage =
  | { kind: 'request'; id: RequestId; method: string; params: Record<string, unknown> | null }
  | { kind: 'notification'; method: string; params: Record<string, unknown> | null }
  | { kind: 'response'; id: RequestId; result: Record<string, unknown> }
  | { kind: 'error'; id: RequestId | number; error: { code: number; message: string; data?: unknown } };

export type JsonRpcValidation = { ok: true; message: JsonRpcMessage } | { ok: false; text: string };

function isDict(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !isPyInt(v) && !isPyFloat(v);
}

function isLiteral2dot(v: unknown): boolean {
  return typeof v === 'string' && v === '2.0';
}

/**
 * 校验 JSONRPCMessage（输入为 json.loads 的结果：整数字面量 PyInt、浮点字面量 PyFloat）。
 */
export function validateJsonRpcMessage(input: unknown): JsonRpcValidation {
  if (!isDict(input)) {
    const issues: Issue[] = (['JSONRPCRequest', 'JSONRPCNotification', 'JSONRPCResponse', 'JSONRPCError'] as const).map((m) => ({
      loc: [m],
      type: 'model_type',
      msg: `Input should be a valid dictionary or instance of ${m}`,
      input,
    }));
    return { ok: false, text: `Validation error: ${renderValidationError('JSONRPCMessage', issues)}` };
  }

  const has = (k: string) => Object.prototype.hasOwnProperty.call(input, k);
  const issues: Issue[] = [];
  let passed: JsonRpcMessage | null = null;
  const pass = (m: JsonRpcMessage) => {
    if (passed === null) passed = m;
  };

  const checkMethod = (model: string): boolean => {
    if (!has('method')) {
      issues.push({ loc: [model, 'method'], type: 'missing', msg: 'Field required', input });
      return false;
    }
    const r = laxStr(input.method);
    if (!r.ok) {
      issues.push({ loc: [model, 'method'], type: r.type, msg: r.msg, input: input.method });
      return false;
    }
    return true;
  };
  const checkParams = (model: string): boolean => {
    if (!has('params') || input.params === null) return true;
    if (isDict(input.params)) return true;
    issues.push({ loc: [model, 'params'], type: 'dict_type', msg: 'Input should be a valid dictionary', input: input.params });
    return false;
  };
  const checkJsonrpc = (model: string): boolean => {
    if (!has('jsonrpc')) {
      issues.push({ loc: [model, 'jsonrpc'], type: 'missing', msg: 'Field required', input });
      return false;
    }
    if (!isLiteral2dot(input.jsonrpc)) {
      issues.push({ loc: [model, 'jsonrpc'], type: 'literal_error', msg: "Input should be '2.0'", input: input.jsonrpc });
      return false;
    }
    return true;
  };
  /** Annotated[int, Field(strict=True)] | str：失败时 `.id.int`（int_type）与 `.id.str`（string_type）两条 */
  const checkStrictId = (model: string): RequestId | null => {
    if (!has('id')) {
      issues.push({ loc: [model, 'id'], type: 'missing', msg: 'Field required', input });
      return null;
    }
    const v = input.id;
    if (typeof v === 'string') return v;
    const r = strictInt(v);
    if (r.ok) return r.value as PyInt;
    issues.push({ loc: [model, 'id', 'int'], type: 'int_type', msg: 'Input should be a valid integer', input: v });
    issues.push({ loc: [model, 'id', 'str'], type: 'string_type', msg: 'Input should be a valid string', input: v });
    return null;
  };

  // JSONRPCRequest：method, params, jsonrpc, id
  {
    const m = 'JSONRPCRequest';
    const before = issues.length;
    const methodOk = checkMethod(m);
    checkParams(m);
    checkJsonrpc(m);
    const id = checkStrictId(m);
    if (issues.length === before && methodOk && id !== null && typeof input.method === 'string') {
      pass({ kind: 'request', id, method: input.method, params: has('params') && isDict(input.params) ? input.params : null });
    }
  }
  // JSONRPCNotification：method, params, jsonrpc
  {
    const m = 'JSONRPCNotification';
    const before = issues.length;
    const methodOk = checkMethod(m);
    checkParams(m);
    checkJsonrpc(m);
    if (issues.length === before && methodOk && typeof input.method === 'string') {
      pass({ kind: 'notification', method: input.method, params: has('params') && isDict(input.params) ? input.params : null });
    }
  }
  // JSONRPCResponse：jsonrpc, id, result
  {
    const m = 'JSONRPCResponse';
    const before = issues.length;
    checkJsonrpc(m);
    const id = checkStrictId(m);
    if (!has('result')) {
      issues.push({ loc: [m, 'result'], type: 'missing', msg: 'Field required', input });
    } else if (!isDict(input.result)) {
      issues.push({ loc: [m, 'result'], type: 'dict_type', msg: 'Input should be a valid dictionary', input: input.result });
    }
    if (issues.length === before && id !== null && isDict(input.result)) {
      pass({ kind: 'response', id, result: input.result });
    }
  }
  // JSONRPCError：jsonrpc, id (str | int 宽松), error (ErrorData{code, message})
  {
    const m = 'JSONRPCError';
    const before = issues.length;
    checkJsonrpc(m);
    let id: RequestId | number | null = null;
    if (!has('id')) {
      issues.push({ loc: [m, 'id'], type: 'missing', msg: 'Field required', input });
    } else if (typeof input.id === 'string') {
      id = input.id;
    } else {
      const r = laxInt(input.id);
      if (r.ok) {
        id = pyIsInt(r.value) ? (r.value as PyInt) : Number(r.value);
      } else {
        issues.push({ loc: [m, 'id', 'str'], type: 'string_type', msg: 'Input should be a valid string', input: input.id });
        issues.push({ loc: [m, 'id', 'int'], type: r.type, msg: r.msg, input: input.id });
      }
    }
    if (!has('error')) {
      issues.push({ loc: [m, 'error'], type: 'missing', msg: 'Field required', input });
    } else if (!isDict(input.error)) {
      issues.push({ loc: [m, 'error'], type: 'model_type', msg: 'Input should be a valid dictionary or instance of ErrorData', input: input.error });
    } else {
      const err = input.error;
      let code: PyInt | null = null;
      if (!('code' in err)) {
        issues.push({ loc: [m, 'error', 'code'], type: 'missing', msg: 'Field required', input: err });
      } else {
        const r = laxInt(err.code);
        if (r.ok) code = pyIsInt(r.value) ? (r.value as PyInt) : pyInt(String(r.value));
        else issues.push({ loc: [m, 'error', 'code'], type: r.type, msg: r.msg, input: err.code });
      }
      let message: string | null = null;
      if (!('message' in err)) {
        issues.push({ loc: [m, 'error', 'message'], type: 'missing', msg: 'Field required', input: err });
      } else {
        const r = laxStr(err.message);
        if (r.ok) message = r.value as string;
        else issues.push({ loc: [m, 'error', 'message'], type: r.type, msg: r.msg, input: err.message });
      }
      if (issues.length === before && id !== null && code !== null && message !== null) {
        pass({ kind: 'error', id, error: { code: Number(code.value), message, data: 'data' in err ? err.data : undefined } });
      }
    }
  }

  if (passed) return { ok: true, message: passed };
  return { ok: false, text: `Validation error: ${renderValidationError('JSONRPCMessage', issues)}` };
}

/** Python `str(json.JSONDecodeError)`：`{msg}: line {L} column {C} (char {pos})`。 */
export function jsonDecodeErrorText(text: string, pos: number, msg: string): string {
  const line = 1 + (text.slice(0, pos).match(/\n/g) || []).length;
  const col = pos - text.lastIndexOf('\n', pos - 1);
  return `${msg}: line ${line} column ${col} (char ${pos})`;
}

/**
 * JSON-RPC 响应序列化：等价 pydantic `model_dump_json(by_alias=True, exclude_none=True)`
 * （紧凑、不转义非 ASCII、浮点按 ryu 文本、任意精度 int 原样）。顶层为 null/undefined 的字段省略；
 * 模型里值为 None 的字段由各构造处省略。
 */
export function jsonRpcResponse(id: RequestId | string, body: Record<string, unknown>): string {
  const out: Record<string, unknown> = { jsonrpc: '2.0', id };
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    out[k] = v;
  }
  return pydanticToJsonCompact(out);
}
