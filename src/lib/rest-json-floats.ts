/**
 * REST JSON 响应的 Python 浮点文本对齐（FastAPI/Pydantic response_model 语义）。
 *
 * JS 的 `JSON.stringify` 对整数值浮点只输出 `8000`，上游 Pydantic/FastAPI 输出 `8000.0`。
 * 上游接口的字段类型是公开契约（已在 `src/openapi/upstream-docs-snapshot.json` 的
 * OpenAPI 组件 schema 中给出），这里按路由匹配 response schema，把 `type: number`
 * 的字段标成 pyFloat，再用 Python 风格 JSON 序列化器输出。
 *
 * 少数 schema 为 `dict[str, Any]` 的字段（附件画廊 transactions、sync change payload、
 * 跨账本转移 prepare transaction）用补充规则按已知字段名补 float 标记。
 */
import type { Context, Next } from 'hono';
import snapshot from '../openapi/upstream-docs-snapshot.json';
import { decodedRequestPath } from './python-path';
import { pyFloat } from './py-repr';
import { pythonJsonDumpsCompact } from './python-json';
import { tagAiDraftAmounts } from './ai-draft-floats';

interface OpenApiSpec {
  paths: Record<string, Record<string, any>>;
  components?: { schemas?: Record<string, any> };
}

interface FloatRoute {
  method: string;
  template: string;
  regex: RegExp;
  responses: Record<string, any>;
  supplement?: (body: any) => boolean;
}

type Supplement = (body: any) => boolean;

const SUPPLEMENT_KEYS = [
  'GET /api/v1/read/workspace/attachments',
  'GET /api/v1/sync/pull',
  'GET /api/v1/sync/full',
  'POST /api/v1/sync/push',
  'POST /api/v1/write/ledgers/{ledger_id}/transactions/batch/move/prepare',
  'POST /api/v1/ai/parse-tx-image',
  'POST /api/v1/ai/parse-tx-text',
];

function tagNumberKeys(obj: unknown, keys: string[]): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const o = obj as Record<string, unknown>;
  let changed = false;
  for (const key of keys) {
    if (typeof o[key] === 'number') {
      o[key] = pyFloat(o[key] as number);
      changed = true;
    }
  }
  return changed;
}

function tagSyncPayload(entityType: unknown, payload: unknown): boolean {
  const keys = entityType === 'transaction' ? ['amount', 'nativeAmount', 'native_amount']
    : entityType === 'account' ? ['initialBalance', 'creditLimit', 'initial_balance', 'credit_limit']
    : entityType === 'budget' ? ['amount']
    : [];
  if (keys.length === 0) return false;
  return tagNumberKeys(payload, keys);
}

function tagSyncChange(change: any): boolean {
  if (!change || typeof change !== 'object') return false;
  return tagSyncPayload(change.entity_type, change.payload);
}

const SUPPLEMENTS: Record<string, Supplement> = {
  'GET /api/v1/read/workspace/attachments': (body) => {
    let changed = false;
    for (const item of Array.isArray(body?.items) ? body.items : []) {
      for (const tx of Array.isArray(item?.transactions) ? item.transactions : []) {
        if (tagNumberKeys(tx, ['amount', 'native_amount'])) changed = true;
      }
    }
    return changed;
  },
  'GET /api/v1/sync/pull': (body) => {
    let changed = false;
    for (const change of Array.isArray(body?.changes) ? body.changes : []) {
      if (tagSyncChange(change)) changed = true;
    }
    return changed;
  },
  'GET /api/v1/sync/full': (body) => tagSyncChange(body?.snapshot),
  'POST /api/v1/sync/push': (body) => {
    let changed = false;
    for (const result of Array.isArray(body?.results) ? body.results : []) {
      if (tagSyncChange(result?.winner)) changed = true;
    }
    return changed;
  },
  'POST /api/v1/write/ledgers/{ledger_id}/transactions/batch/move/prepare': (body) => {
    let changed = false;
    for (const item of Array.isArray(body) ? body : []) {
      if (tagNumberKeys(item?.transaction, ['amount', 'nativeAmount'])) changed = true;
    }
    return changed;
  },
  'POST /api/v1/ai/parse-tx-image': (body) => tagAiDraftAmounts(body),
  'POST /api/v1/ai/parse-tx-text': (body) => tagAiDraftAmounts(body),
  'GET /api/v1/ledgers/{ledger_id}/recurring-rules': (body) => {
    let changed = false;
    for (const item of Array.isArray(body?.items) ? body.items : []) {
      if (tagNumberKeys(item?.data?.rule?.transaction, ['amount', 'native_amount'])) changed = true;
    }
    return changed;
  },
  'POST /api/v1/ledgers/{ledger_id}/recurring-rules': (body) =>
    tagNumberKeys(body?.data?.rule?.transaction, ['amount', 'native_amount']),
};

function deref(schema: any, spec: OpenApiSpec): any {
  let cur = schema;
  let guard = 0;
  while (cur && typeof cur === 'object' && typeof cur.$ref === 'string' && guard++ < 32) {
    const name = cur.$ref.split('/').pop() as string;
    cur = spec.components?.schemas?.[name];
  }
  return cur;
}

function schemaHasNumber(schemaIn: any, spec: OpenApiSpec, seen = new Set<string>()): boolean {
  if (!schemaIn || typeof schemaIn !== 'object') return false;
  if (typeof schemaIn.$ref === 'string') {
    const name = schemaIn.$ref.split('/').pop() as string;
    if (seen.has(name)) return false;
    seen.add(name);
    return schemaHasNumber(spec.components?.schemas?.[name], spec, seen);
  }
  const type = schemaIn.type;
  if (type === 'number' || (Array.isArray(type) && type.includes('number'))) return true;
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schemaIn[key]) && schemaIn[key].some((b: any) => schemaHasNumber(b, spec, seen))) return true;
  }
  if (schemaIn.properties && typeof schemaIn.properties === 'object') {
    for (const v of Object.values(schemaIn.properties)) if (schemaHasNumber(v, spec, seen)) return true;
  }
  if (schemaIn.items && schemaHasNumber(schemaIn.items, spec, seen)) return true;
  if (schemaIn.additionalProperties && typeof schemaIn.additionalProperties === 'object'
    && schemaHasNumber(schemaIn.additionalProperties, spec, seen)) return true;
  return false;
}

function compileTemplate(template: string): RegExp {
  const parts = template.split('/').map((seg) => {
    if (/^\{[^}]+\}$/.test(seg)) return seg.includes(':path') ? '.*' : '[^/]+';
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${parts.join('/')}$`);
}

let specCache: OpenApiSpec | null = null;
let routesCache: FloatRoute[] | null = null;

function getOpenApiSpec(): OpenApiSpec {
  if (!specCache) {
    const snap = snapshot as unknown as { openapi: string };
    specCache = JSON.parse(snap.openapi) as OpenApiSpec;
  }
  return specCache;
}

function getFloatRoutes(): FloatRoute[] {
  if (routesCache) return routesCache;
  const spec = getOpenApiSpec();
  const routes: FloatRoute[] = [];
  for (const [template, pathItem] of Object.entries(spec.paths ?? {})) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = pathItem?.[method];
      if (!op) continue;
      const responses: Record<string, any> = {};
      let hasFloatSchema = false;
      for (const [status, resp] of Object.entries(op.responses ?? {})) {
        const schema = (resp as any)?.content?.['application/json']?.schema;
        if (!schema) continue;
        responses[status] = schema;
        if (schemaHasNumber(schema, spec)) hasFloatSchema = true;
      }
      const supplementKey = `${method.toUpperCase()} ${template}`;
      const supplement = SUPPLEMENTS[supplementKey];
      if (!hasFloatSchema && !supplement) continue;
      routes.push({ method: method.toUpperCase(), template, regex: compileTemplate(template), responses, supplement });
    }
  }
  routesCache = routes;
  return routes;
}

function transformAnyOf(branches: any[], value: any, spec: OpenApiSpec, depth: number): { value: any; changed: boolean } {
  const resolved = branches.map((b) => deref(b, spec)).filter((b) => b && typeof b === 'object');
  if (value === null) return { value, changed: false };
  if (typeof value === 'number') {
    if (resolved.some((b) => b.type === 'number' || (Array.isArray(b.type) && b.type.includes('number')))) {
      return { value: pyFloat(value), changed: true };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    const branch = resolved.find((b) => b.type === 'array' || b.items);
    if (branch) return transformValue(branch, value, spec, depth + 1);
    return { value, changed: false };
  }
  if (typeof value === 'object') {
    const candidates = resolved.filter((b) => b.type === 'object' || b.properties || b.additionalProperties);
    if (candidates.length === 0) return { value, changed: false };
    let chosen = candidates[0];
    if (candidates.length > 1) {
      // 优先按 discriminator/const/enum 匹配（如通知列表的 union 模型）
      let bestScore = -1;
      for (const cand of candidates) {
        let score = 0;
        for (const [k, propSchemaRaw] of Object.entries(cand.properties ?? {})) {
          if (!(k in (value as Record<string, unknown>))) continue;
          const propSchema = deref(propSchemaRaw, spec);
          const val = (value as Record<string, unknown>)[k];
          if (propSchema?.const !== undefined) {
            score += propSchema.const === val ? 100 : -100;
          } else if (Array.isArray(propSchema?.enum) && propSchema.enum.includes(val)) {
            score += 100;
          } else {
            score += 1;
          }
        }
        if (score > bestScore) { bestScore = score; chosen = cand; }
      }
    }
    return transformValue(chosen, value, spec, depth + 1);
  }
  return { value, changed: false };
}

function transformValue(schemaIn: any, value: any, spec: OpenApiSpec, depth: number): { value: any; changed: boolean } {
  if (depth > 64 || schemaIn == null || value === null || value === undefined) return { value, changed: false };
  if (typeof value !== 'number' && typeof value !== 'object') return { value, changed: false };
  const schema = deref(schemaIn, spec);
  if (!schema || typeof schema !== 'object') return { value, changed: false };

  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key])) return transformAnyOf(schema[key], value, spec, depth);
  }
  if (Array.isArray(schema.allOf)) {
    let cur = value;
    let changed = false;
    for (const branch of schema.allOf) {
      const r = transformValue(branch, cur, spec, depth + 1);
      cur = r.value;
      changed = changed || r.changed;
    }
    return { value: cur, changed };
  }

  const types: string[] = Array.isArray(schema.type)
    ? schema.type
    : typeof schema.type === 'string' ? [schema.type] : [];

  if (typeof value === 'number') {
    if (types.includes('number')) return { value: pyFloat(value), changed: true };
    return { value, changed: false };
  }

  if (Array.isArray(value)) {
    if (schema.items) {
      let changed = false;
      const out = value.map((item) => {
        const r = transformValue(schema.items, item, spec, depth + 1);
        if (r.changed) changed = true;
        return r.value;
      });
      return { value: changed ? out : value, changed };
    }
    return { value, changed: false };
  }

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const props: Record<string, any> = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const ap = schema.additionalProperties;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      let schemaForKey: any = props[k];
      if (!schemaForKey && ap && typeof ap === 'object') schemaForKey = ap;
      if (!schemaForKey) {
        out[k] = v;
        continue;
      }
      const r = transformValue(schemaForKey, v, spec, depth + 1);
      out[k] = r.value;
      if (r.changed) changed = true;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

/** 对已解析 JSON body 按路由 schema + 补充规则打 float 标记；返回是否发生变化。 */
export function tagRestResponseFloats(method: string, path: string, status: number, body: any): boolean {
  const route = getFloatRoutes().find((r) => r.method === method && r.regex.test(path));
  if (!route) return false;
  let changed = false;
  const schema = route.responses[String(status)];
  if (schema) {
    const r = transformValue(schema, body, getOpenApiSpec(), 0);
    if (r.changed && r.value !== body) {
      // 原地替换为带标记的版本（调用方持有 body 引用时也能看到变化）
      if (body && typeof body === 'object' && r.value && typeof r.value === 'object') {
        if (Array.isArray(body) && Array.isArray(r.value)) {
          body.splice(0, body.length, ...r.value);
        } else if (!Array.isArray(body) && !Array.isArray(r.value)) {
          for (const k of Object.keys(body)) delete body[k];
          Object.assign(body, r.value);
        }
      }
      changed = true;
    }
  }
  if (route.supplement && route.supplement(body)) changed = true;
  return changed;
}

/** Hono 中间件：仅处理命中 OpenAPI float schema/补充规则的 JSON 响应。 */
export function restFloatJsonMiddleware() {
  return async (c: Context, next: Next) => {
    await next();
    const res = c.res;
    if (!res || !res.body) return;
    const method = c.req.method;
    if (method === 'HEAD') return;
    const contentType = res.headers.get('Content-Type') || '';
    if (!contentType.toLowerCase().startsWith('application/json')) return;
    const path = decodedRequestPath(c.req.url);
    if (!path.startsWith('/api/v1/')) return;
    const route = getFloatRoutes().find((r) => r.method === method && r.regex.test(path));
    if (!route) return;
    let text: string;
    try {
      text = await res.clone().text();
    } catch {
      return;
    }
    if (!text) return;
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      return;
    }
    const changed = tagRestResponseFloats(method, path, res.status, body);
    if (!changed) return;
    const out = pythonJsonDumpsCompact(body);
    const headers = new Headers(res.headers);
    headers.delete('Content-Length');
    c.res = new Response(out, { status: res.status, statusText: res.statusText, headers });
  };
}
