/**
 * FastMCP 工具参数校验的 TypeScript 复刻（Pydantic v2 宽松模式，schema 驱动）。
 *
 * 上游 tools/call 在调用工具函数前执行（mcp/server/fastmcp/utilities/func_metadata.py）：
 *   1. pre_parse_json：字符串值若能 json.loads 成 list / dict / null 则替换成解析结果；
 *   2. arg_model.model_validate(args)：各工具的 `{name}Arguments` 模型（inputSchema 即其 JSON Schema）；
 *   3. model_dump_one_level：顶层字段原样返回（嵌套模型保持模型实例）。
 * 校验失败抛 ToolError，文案是 Pydantic ValidationError 原文：
 *   `Error executing tool {name}: {n} validation error(s) for {name}Arguments\n...`
 *
 * schema 来自 src/mcp/upstream-tools-catalog.json（gen_mcp_tools_catalog.py 从上游 FastMCP 注册表
 * 导出）；JSON Schema 表达不了的约束（allow_inf_nan=False、拒绝 boolean 的 before 校验器）在
 * argMeta 里。tests/mcp-args-differential.test.ts 用上游真实模型的输出逐字对拍。
 */
import catalogJson from './upstream-tools-catalog.json';
import { decodeJsonFastApi } from '../lib/pydantic-validation';
import { laxBool, laxFloat, laxInt, laxStr, pyNumber, strictInt } from '../lib/pydantic-lax';
import { isPyFloat, isPyInt, isPyModel, pyFloat, pyInt, pyRepr, pyReprTruncated, pythonTypeName, toPlainJson, type PyModel } from '../lib/py-repr';

export interface ToolCatalogEntry {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  outputSchema?: Record<string, any>;
  annotations?: Record<string, boolean>;
}

type FieldMeta = { finite?: boolean; rejectBool?: boolean; strict?: boolean; defaultFactory?: unknown[] | Record<string, never> };
interface CatalogFile { mcpVersion: string; tools: ToolCatalogEntry[]; argMeta: Record<string, Record<string, FieldMeta>> }

const catalog = catalogJson as unknown as CatalogFile;

/** tools/list 的目录（与上游 FastMCP 注册顺序一致）。 */
export const MCP_TOOLS: ToolCatalogEntry[] = catalog.tools;

/** 上游 FastMCP 上报的 serverInfo.version（已安装 mcp 包版本；随目录快照一起生成）。 */
export const MCP_SERVER_VERSION: string = catalog.mcpVersion;

export function getToolCatalog(name: string): ToolCatalogEntry | undefined {
  return MCP_TOOLS.find((t) => t.name === name);
}

/** 工具结果信封形态（由 outputSchema 推断）：wrap = {"result": r}，dict = r 本身，none = 仅 content。 */
export function outputKind(tool: ToolCatalogEntry): 'wrap' | 'dict' | 'none' {
  const out = tool.outputSchema;
  if (!out) return 'none';
  return out.properties && 'result' in out.properties ? 'wrap' : 'dict';
}

export interface Issue { loc: Array<string | number>; type: string; msg: string; input: unknown }

export type ArgValidation =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; text: string };

const DOCS = '    For further information visit https://errors.pydantic.dev/2.14/v/';

/** Pydantic ValidationError 的 str()：`{n} validation error(s) for {title}` + 逐行错误。 */
export function renderValidationError(title: string, issues: Issue[]): string {
  const n = issues.length;
  const lines = issues.map(
    (i) => `${i.loc.join('.')}\n  ${i.msg} [type=${i.type}, input_value=${pyReprTruncated(i.input)}, input_type=${pythonTypeName(i.input)}]\n${DOCS}${i.type}`,
  );
  return `${n} validation error${n === 1 ? '' : 's'} for ${title}\n${lines.join('\n')}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !isPyInt(v) && !isPyFloat(v) && !isPyModel(v);
}

const MISSING = Symbol('missing');

class Ctx {
  issues: Issue[] = [];
  constructor(
    public readonly defs: Record<string, any>,
    public readonly meta: Record<string, FieldMeta>,
  ) {}

  metaAt(path: string): FieldMeta {
    return this.meta[path] ?? {};
  }

  /** 记录一条错误并返回 MISSING 哨兵（调用方直接 return）。 */
  fail(loc: Array<string | number>, type: string, msg: string, input: unknown): typeof MISSING {
    this.issues.push({ loc, type, msg, input });
    return MISSING;
  }
}

/** 展开 `$ref`。 */
function deref(node: any, ctx: Ctx): any {
  if (node && typeof node.$ref === 'string') return ctx.defs[node.$ref.split('/').pop()];
  return node;
}

/** Literal 的 expected 文案：`'a'`、`'a' or 'b'`、`'a', 'b' or 'c'` */
function renderExpected(values: unknown[]): string {
  const parts = values.map((v) => pyRepr(v));
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`;
}

function codePointLength(s: string): number {
  return [...s].length;
}

/** 与 schema 边界比较（PyInt 用任意精度比较，其余按数值）。 */
function cmpNumber(a: unknown, bound: unknown): number {
  if (isPyInt(a) && typeof bound === 'number' && Number.isInteger(bound)) {
    const av = BigInt(a.digits);
    const bv = BigInt(bound);
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  const x = pyNumber(a);
  const y = typeof bound === 'number' ? bound : pyNumber(bound);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** metaPath：该字段在 argMeta 里的键（根模型为 `/properties/<name>`，嵌套模型为 `$defs/<Model>/properties/<name>`）。 */
function validateNode(nodeIn: any, value: unknown, loc: Array<string | number>, metaPath: string, ctx: Ctx): unknown {
  const node = deref(nodeIn, ctx);
  if (!node) return value;

  // Optional[X] = anyOf [X, null]；多成员 union 只出现在最终 -32601 的方法里，文案不可见
  if (Array.isArray(node.anyOf)) {
    const members = node.anyOf;
    if (value === null && members.some((m: any) => m && m.type === 'null')) return null;
    const real = members.filter((m: any) => !(m && m.type === 'null'));
    if (real.length === 1) return validateNode(real[0], value, loc, metaPath, ctx);
    for (const m of real) {
      const probe = new Ctx(ctx.defs, ctx.meta);
      validateNode(m, value, loc, metaPath, probe);
      if (probe.issues.length === 0) return value;
    }
    return ctx.fail(loc, 'model_type', 'Input should be a valid dictionary or instance of the expected model', value);
  }

  const meta = ctx.metaAt(metaPath);

  if (Array.isArray(node.enum)) {
    const hit = node.enum.some((e: unknown) => (typeof e === 'string' ? typeof value === 'string' && value === e : value === e));
    if (!hit) return ctx.fail(loc, 'literal_error', `Input should be ${renderExpected(node.enum)}`, value);
    return value;
  }

  switch (node.type) {
    case 'string': {
      const r = laxStr(value);
      if (!r.ok) return ctx.fail(loc, r.type, r.msg, value);
      const s = r.value as string;
      const len = codePointLength(s);
      if (node.minLength !== undefined && len < node.minLength) {
        return ctx.fail(loc, 'string_too_short', `String should have at least ${node.minLength} character${node.minLength === 1 ? '' : 's'}`, value);
      }
      if (node.maxLength !== undefined && len > node.maxLength) {
        return ctx.fail(loc, 'string_too_long', `String should have at most ${node.maxLength} character${node.maxLength === 1 ? '' : 's'}`, value);
      }
      return s;
    }
    case 'integer': {
      const r = meta.strict ? strictInt(value) : laxInt(value);
      if (!r.ok) return ctx.fail(loc, r.type, r.msg, value);
      if ((node.minimum ?? node.ge) !== undefined && cmpNumber(r.value, node.minimum ?? node.ge) < 0) {
        const bound = node.minimum ?? node.ge;
        return ctx.fail(loc, 'greater_than_equal', `Input should be greater than or equal to ${bound}`, value);
      }
      if ((node.maximum ?? node.le) !== undefined && cmpNumber(r.value, node.maximum ?? node.le) > 0) {
        const bound = node.maximum ?? node.le;
        return ctx.fail(loc, 'less_than_equal', `Input should be less than or equal to ${bound}`, value);
      }
      if ((node.exclusiveMinimum ?? node.gt) !== undefined && cmpNumber(r.value, node.exclusiveMinimum ?? node.gt) <= 0) {
        const bound = node.exclusiveMinimum ?? node.gt;
        return ctx.fail(loc, 'greater_than', `Input should be greater than ${bound}`, value);
      }
      if ((node.exclusiveMaximum ?? node.lt) !== undefined && cmpNumber(r.value, node.exclusiveMaximum ?? node.lt) >= 0) {
        const bound = node.exclusiveMaximum ?? node.lt;
        return ctx.fail(loc, 'less_than', `Input should be less than ${bound}`, value);
      }
      return r.value;
    }
    case 'number': {
      if (meta.rejectBool && typeof value === 'boolean') {
        return ctx.fail(loc, 'value_error', 'Value error, amount must be a number, not a boolean', value);
      }
      const r = laxFloat(value);
      if (!r.ok) return ctx.fail(loc, r.type, r.msg, value);
      if (meta.finite && !Number.isFinite(pyNumber(r.value))) {
        return ctx.fail(loc, 'finite_number', 'Input should be a finite number', value);
      }
      if ((node.exclusiveMinimum ?? node.gt) !== undefined && cmpNumber(r.value, node.exclusiveMinimum ?? node.gt) <= 0) {
        const bound = node.exclusiveMinimum ?? node.gt;
        return ctx.fail(loc, 'greater_than', `Input should be greater than ${bound}`, value);
      }
      if ((node.exclusiveMaximum ?? node.lt) !== undefined && cmpNumber(r.value, node.exclusiveMaximum ?? node.lt) >= 0) {
        const bound = node.exclusiveMaximum ?? node.lt;
        return ctx.fail(loc, 'less_than', `Input should be less than ${bound}`, value);
      }
      if ((node.minimum ?? node.ge) !== undefined && cmpNumber(r.value, node.minimum ?? node.ge) < 0) {
        const bound = node.minimum ?? node.ge;
        return ctx.fail(loc, 'greater_than_equal', `Input should be greater than or equal to ${bound}`, value);
      }
      if ((node.maximum ?? node.le) !== undefined && cmpNumber(r.value, node.maximum ?? node.le) > 0) {
        const bound = node.maximum ?? node.le;
        return ctx.fail(loc, 'less_than_equal', `Input should be less than or equal to ${bound}`, value);
      }
      return r.value;
    }
    case 'boolean': {
      const r = laxBool(value);
      if (!r.ok) return ctx.fail(loc, r.type, r.msg, value);
      return r.value;
    }
    case 'array': {
      if (!Array.isArray(value)) return ctx.fail(loc, 'list_type', 'Input should be a valid list', value);
      const out: unknown[] = [];
      value.forEach((item, idx) => {
        const v = validateNode(node.items ?? {}, item, [...loc, idx], metaPath, ctx);
        out.push(v === MISSING ? null : v);
      });
      if (node.maxItems !== undefined && value.length > node.maxItems) {
        return ctx.fail(loc, 'too_long', `List should have at most ${node.maxItems} items after validation, not ${value.length}`, value);
      }
      if (node.minItems !== undefined && value.length < node.minItems) {
        return ctx.fail(loc, 'too_short', `List should have at least ${node.minItems} items after validation, not ${value.length}`, value);
      }
      return out;
    }
    case 'object': {
      if (node.properties) return validateModel(node, value, loc, `$defs/${node.title}`, ctx);
      // dict[str, Any] / dict[str, str]
      if (!isPlainObject(value)) return ctx.fail(loc, 'dict_type', 'Input should be a valid dictionary', value);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (node.additionalProperties && typeof node.additionalProperties === 'object') {
          const rv = validateNode(node.additionalProperties, v, [...loc, k], metaPath, ctx);
          out[k] = rv === MISSING ? null : rv;
        } else {
          out[k] = v;
        }
      }
      return out;
    }
    case 'null':
      return value === null ? null : ctx.fail(loc, 'null_type', 'Input should be None', value);
    default:
      return value;
  }
}

/** 字段默认值按类型还原成 Python 值（整数 → PyInt，数值 → PyFloat；default_factory 取 argMeta）。 */
function defaultValue(nodeIn: any, metaPath: string, ctx: Ctx): unknown {
  if (!('default' in nodeIn)) {
    const factory = ctx.metaAt(metaPath).defaultFactory;
    if (Array.isArray(factory)) return [...factory];
    if (factory && typeof factory === 'object') return { ...factory };
    return null;
  }
  const d = nodeIn.default;
  if (d === null || typeof d !== 'number') return d;
  const node = deref(nodeIn, ctx);
  if (node?.type === 'integer') return pyInt(String(d));
  if (node?.type === 'number') return pyFloat(d);
  return d;
}

/** 嵌套模型：必须是 dict；逐字段校验，extra="forbid" 时拒绝未知键。modelPrefix 为该模型的 argMeta 前缀。 */
function validateModel(node: any, value: unknown, loc: Array<string | number>, modelPrefix: string, ctx: Ctx): PyModel | typeof MISSING {
  const title: string = node.title ?? 'Model';
  if (!isPlainObject(value)) {
    return ctx.fail(loc, 'model_type', `Input should be a valid dictionary or instance of ${title}`, value);
  }
  const full: Record<string, unknown> = {};
  const fieldsSet: string[] = [];
  const properties: Record<string, any> = node.properties ?? {};
  const required: string[] = node.required ?? [];
  for (const [name, prop] of Object.entries(properties)) {
    const propMetaPath = `${modelPrefix}/properties/${name}`;
    const provided = Object.prototype.hasOwnProperty.call(value, name);
    if (!provided && required.includes(name)) {
      ctx.fail([...loc, name], 'missing', 'Field required', value);
      continue;
    }
    if (!provided) {
      full[name] = defaultValue(prop, propMetaPath, ctx);
      continue;
    }
    const v = validateNode(prop, value[name], [...loc, name], propMetaPath, ctx);
    if (v !== MISSING) {
      full[name] = v;
      fieldsSet.push(name);
    }
  }
  if (node.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in properties)) ctx.fail([...loc, key], 'extra_forbidden', 'Extra inputs are not permitted', value[key]);
    }
  }
  return { __py: 'model', name: title, fieldsSet, value: full };
}

/**
 * pre_parse_json：已知字段的字符串值若 json.loads 得到 list / dict / null 则替换
 * （str / int / float / bool 结果保持原字符串，对应 Python 里 isinstance(x, str | int | float)）。
 * 注解本身是 str / Literal[str] 的字段不做预解析；Optional[str] 的注解不是 str，仍会尝试。
 */
function preParseJson(schema: any, data: Record<string, unknown>): Record<string, unknown> {
  const props: Record<string, any> = schema.properties ?? {};
  const out: Record<string, unknown> = { ...data };
  const ctx = new Ctx(schema.$defs ?? {}, {});
  for (const key of Object.keys(data)) {
    if (!(key in props)) continue;
    const raw = data[key];
    if (typeof raw !== 'string') continue;
    const node = deref(props[key], ctx);
    const annotationIsStr = !Array.isArray(node?.anyOf) && node?.type === 'string' && !Array.isArray(node?.enum);
    if (annotationIsStr) continue;
    const parsed = decodeJsonFastApi(raw, { pythonNumbers: true });
    if (!parsed.ok) continue;
    const v = parsed.value;
    if (typeof v === 'string' || typeof v === 'boolean' || isPyInt(v) || isPyFloat(v)) continue;
    out[key] = v;
  }
  return out;
}

/**
 * 校验 tools/call 的 arguments（FastMCP call_fn_with_arg_validation 的前两步）。
 * 成功返回按模型字段顺序排列的全部字段（含默认值），数字为 PyInt / PyFloat，嵌套模型为 PyModel；
 * 失败返回 Pydantic ValidationError 原文。
 */
export function validateToolArguments(toolName: string, rawArgs: Record<string, unknown> | null | undefined): ArgValidation {
  const tool = getToolCatalog(toolName);
  if (!tool) return { ok: false, text: `Unknown tool: ${toolName}` };
  const schema = tool.inputSchema;
  const ctx = new Ctx(schema.$defs ?? {}, catalog.argMeta[toolName] ?? {});
  const data = preParseJson(schema, rawArgs ?? {});
  const values: Record<string, unknown> = {};
  const properties: Record<string, any> = schema.properties ?? {};
  const required: string[] = schema.required ?? [];
  for (const [name, prop] of Object.entries(properties)) {
    const propMetaPath = `/properties/${name}`;
    const provided = Object.prototype.hasOwnProperty.call(data, name);
    if (!provided && required.includes(name)) {
      ctx.fail([name], 'missing', 'Field required', data);
      continue;
    }
    if (!provided) {
      values[name] = defaultValue(prop, propMetaPath, ctx);
      continue;
    }
    const v = validateNode(prop, data[name], [name], propMetaPath, ctx);
    if (v !== MISSING) values[name] = v;
  }
  if (ctx.issues.length > 0) return { ok: false, text: renderValidationError(`${toolName}Arguments`, ctx.issues) };
  return { ok: true, values };
}

/** 已校验参数 → 传给工具实现的普通对象（数字还原为 JS number，嵌套模型只保留入参给出的字段）。 */
export function argsForHandler(values: Record<string, unknown>): Record<string, unknown> {
  return toPlainJson(values) as Record<string, unknown>;
}

/** Python `str(kwargs)`（嵌套模型按 pydantic repr）。 */
export function pyReprArgs(v: unknown): string {
  return pyRepr(v);
}
