/**
 * Python 侧 JSON 文本复刻，用于 MCP 工具结果的 content 文本：
 *  - `pydanticToJson`：pydantic_core.to_json（FastMCP `_convert_to_content`，indent=2）；
 *  - `pythonJsonDumps`：标准库 json.dumps(ensure_ascii=False)（默认分隔符 `", "` / `": "`）。
 * JS 的 JSON.stringify 对整数值浮点输出 `100`，Python 输出 `100.0`，所以 float 值必须用
 * pyFloat() 标记；未标记的整数按 Python int 输出。
 */
import { isPyFloat, isPyInt, pythonFloatStr, ryuFloatStr } from './py-repr';

type Style = 'ryu' | 'python';

function numberToken(value: unknown, style: Style): string {
  if (isPyInt(value)) return value.digits;
  if (isPyFloat(value)) {
    // 已标记为 Python float：即使整数值也保留 `.0`
    return style === 'ryu' ? ryuFloatStr(value.value) : pythonFloatStr(value.value);
  }
  const n = value;
  if (typeof n !== 'number') return 'null';
  // 两种风格对非有限浮点都原样输出字面量（NaN / Infinity），只是 float 文本格式不同
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  if (Number.isInteger(n) && !Object.is(n, -0)) return String(n);
  return style === 'ryu' ? ryuFloatStr(n) : pythonFloatStr(n);
}

/** 字符串字面量：pydantic / json.dumps(ensure_ascii=False) 都不转义非 ASCII，控制字符转义规则与 JS 相同。 */
function stringToken(value: string): string {
  return JSON.stringify(value);
}

function renderCompact(value: unknown, style: Style, separator: string, colon: string): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return stringToken(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (isPyInt(value) || isPyFloat(value) || typeof value === 'number') return numberToken(value, style);
  if (Array.isArray(value)) return `[${value.map((v) => renderCompact(v, style, separator, colon)).join(separator)}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${stringToken(k)}${colon}${renderCompact(v, style, separator, colon)}`);
  return `{${entries.join(separator)}}`;
}

/** Python `json.dumps(value, ensure_ascii=False)`（默认分隔符 `", "` 与 `": "`）。 */
export function pythonJsonDumps(value: unknown): string {
  return renderCompact(value, 'python', ', ', ': ');
}

/** Python `json.dumps(value, ensure_ascii=False, separators=(",", ":"))`。 */
export function pythonJsonDumpsCompact(value: unknown): string {
  return renderCompact(value, 'python', ',', ':');
}

function renderIndented(value: unknown, indent: number, depth: number): string {
  const pad = ' '.repeat(indent * (depth + 1));
  const closePad = ' '.repeat(indent * depth);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => `${pad}${renderIndented(v, indent, depth + 1)}`);
    return `[\n${items.join(',\n')}\n${closePad}]`;
  }
  if (value !== null && typeof value === 'object' && !isPyInt(value) && !isPyFloat(value)) {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    const items = entries.map(([k, v]) => `${pad}${stringToken(k)}: ${renderIndented(v, indent, depth + 1)}`);
    return `{\n${items.join(',\n')}\n${closePad}}`;
  }
  return renderCompact(value, 'ryu', ',', ':');
}

/** pydantic_core.to_json(value, fallback=str, indent=2)：MCP 工具结果里的文本内容。 */
export function pydanticToJson(value: unknown, indent = 2): string {
  return renderIndented(value, indent, 0);
}

/** pydantic_core.to_json 紧凑形式。 */
export function pydanticToJsonCompact(value: unknown): string {
  return renderCompact(value, 'ryu', ',', ':');
}
