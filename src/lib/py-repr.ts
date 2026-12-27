/**
 * Python 值的 repr / 类型名复刻，用于逐字还原 Pydantic `ValidationError` 文案里的
 * `input_value=...`、`input_type=...`（MCP 传输层的 JSONRPCMessage 校验错误）。
 *
 * json.loads 的整数 / 浮点在 JS 里都成了 Number，丢失了 `2` 与 `2.0`、大整数的区别；
 * decodeJsonFastApi({ pythonNumbers: true }) 会把它们标成 PyInt / PyFloat。
 */
interface ShortestDigits { digits: string; exp: number; sign: string }

/** JS Number#toString 给出的就是最短往返十进制数字；从这里取出有效数字与十进制指数。 */
function shortestDigits(n: number): ShortestDigits {
  const text = String(Math.abs(n));
  let mant: string;
  let exp: number;
  const e = text.indexOf('e');
  if (e >= 0) {
    mant = text.slice(0, e).replace('.', '');
    exp = Number(text.slice(e + 1));
  } else {
    const dot = text.indexOf('.');
    mant = text.replace('.', '');
    const firstSig = mant.search(/[1-9]/);
    exp = (dot < 0 ? text.length : dot) - 1 - firstSig;
  }
  return { digits: mant.slice(mant.search(/[1-9]/)).replace(/0+$/, '') || '0', exp, sign: n < 0 ? '-' : '' };
}

/** 定点表示：point 为小数点相对有效数字串起点的位置。 */
function fixedNotation(digits: string, point: number, sign: string): string {
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}.0`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Python `repr(float)` / `str(float)`：整数值浮点带 `.0`，指数 < -4 或 >= 16 时用 `1e+16` 形式。 */
export function pythonFloatStr(n: number): string {
  if (Number.isNaN(n)) return 'nan';
  if (n === Infinity) return 'inf';
  if (n === -Infinity) return '-inf';
  if (Object.is(n, -0)) return '-0.0';
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return `${n}.0`;
  const { digits, exp, sign } = shortestDigits(n);
  if (exp < -4 || exp >= 16) {
    const expSign = exp < 0 ? '-' : '+';
    return `${sign}${digits[0]}${digits.length > 1 ? `.${digits.slice(1)}` : ''}e${expSign}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  // 定点表示（CPython：指数在 [-4, 16) 内用小数）
  return fixedNotation(digits, exp + 1, sign);
}

/**
 * pydantic_core（ryu）序列化 float 的文本：同为最短往返数字，但定点/指数分界是 [-5, 16)
 * （`1e-05` 输出 `0.00001`），指数不补零（`1e-7` / `1e+16`），NaN / inf 输出 `NaN` / `Infinity`。
 */
export function ryuFloatStr(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  if (Object.is(n, -0)) return '-0.0';
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return `${n}.0`;
  const { digits, exp, sign } = shortestDigits(n);
  if (exp >= -5 && exp < 16) return fixedNotation(digits, exp + 1, sign);
  return `${sign}${digits[0]}${digits.length > 1 ? `.${digits.slice(1)}` : ''}${exp < 0 ? `e-${Math.abs(exp)}` : `e+${exp}`}`;
}

export interface PyInt {
  readonly __py: 'int';
  readonly digits: string; // 十进制整数字符串（任意精度）
  readonly value: number;
}

export interface PyFloat {
  readonly __py: 'float';
  readonly value: number;
}

export const isPyInt = (v: unknown): v is PyInt => typeof v === 'object' && v !== null && (v as { __py?: string }).__py === 'int';
export const isPyFloat = (v: unknown): v is PyFloat => typeof v === 'object' && v !== null && (v as { __py?: string }).__py === 'float';

/**
 * Pydantic 模型实例（FastMCP 把嵌套模型原样传给工具函数：kwargs 里是模型而不是 dict）。
 * value 是全部字段（含默认值）的已校验值；fieldsSet 是入参显式给出的字段名。
 */
export interface PyModel {
  readonly __py: 'model';
  readonly name: string;
  readonly fieldsSet: string[];
  readonly value: Record<string, unknown>;
}

export const isPyModel = (v: unknown): v is PyModel => typeof v === 'object' && v !== null && (v as { __py?: string }).__py === 'model';

/**
 * 标记对象都带非枚举的 valueOf / toJSON：
 *  - valueOf：让业务代码里的 Number(x) / 算术 / Math.* / 比较在拿到带标记的值时不至于变 NaN；
 *  - toJSON：JSON.stringify 时退回普通数字（例如工具结果被写入 JSON 列时不会泄漏 __py 标记）。
 */
function attachNumberProtocol<T extends object>(obj: T, numeric: number): T {
  Object.defineProperty(obj, 'valueOf', { value: () => numeric, enumerable: false });
  Object.defineProperty(obj, 'toJSON', { value: () => numeric, enumerable: false });
  return obj;
}

export function pyInt(digits: string): PyInt {
  return attachNumberProtocol({ __py: 'int' as const, digits, value: Number(digits) }, Number(digits));
}

export function pyFloat(value: number): PyFloat {
  return attachNumberProtocol({ __py: 'float' as const, value }, value);
}

/**
 * 还原成普通 JSON 值（供业务代码使用）。嵌套模型（PyModel）只保留入参给出的字段
 * （exclude_unset），与上游工具函数里 `data.model_dump(exclude_unset=True)` 一致。
 */
export function toPlainJson<T = unknown>(v: T): T {
  if (isPyInt(v) || isPyFloat(v)) return v.value as unknown as T;
  if (isPyModel(v)) {
    const out: Record<string, unknown> = {};
    for (const f of v.fieldsSet) out[f] = toPlainJson(v.value[f]);
    return out as unknown as T;
  }
  if (Array.isArray(v)) return v.map((x) => toPlainJson(x)) as unknown as T;
  if (v !== null && typeof v === 'object') {
    // 只递归普通对象：Date / Map / 类实例等原样返回（否则会被对象展开清空）
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = toPlainJson(x);
    return out as T;
  }
  return v;
}

/** Python `type(value).__name__`。 */
export function pythonTypeName(v: unknown): string {
  if (v === null || v === undefined) return 'NoneType';
  if (isPyInt(v)) return 'int';
  if (isPyFloat(v)) return 'float';
  if (isPyModel(v)) return v.name;
  if (Array.isArray(v)) return 'list';
  return typeof v === 'object' ? 'dict' : typeof v === 'string' ? 'str' : typeof v === 'boolean' ? 'bool' : typeof v === 'number' ? 'int' : 'str';
}

// Python str.isprintable() 为假的类别：控制/格式/代理/私用/未分配、行/段/空格分隔符（ASCII 空格除外）
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function isPrintable(ch: string): boolean {
  return ch === ' ' || !NON_PRINTABLE.test(ch);
}

function codePointHex(cp: number): string {
  if (cp < 0x100) return `\\x${cp.toString(16).padStart(2, '0')}`;
  if (cp < 0x10000) return `\\u${cp.toString(16).padStart(4, '0')}`;
  return `\\U${cp.toString(16).padStart(8, '0')}`;
}

function pyStringRepr(s: string): string {
  const body = (quote: string): string => {
    let out = '';
    for (const ch of s) {
      if (ch === '\\') out += '\\\\';
      else if (ch === quote) out += `\\${ch}`;
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else if (isPrintable(ch)) out += ch;
      else out += codePointHex(ch.codePointAt(0)!);
    }
    return out;
  };
  // Python 优先单引号；含单引号且不含双引号时改用双引号
  if (!s.includes("'")) return `'${body("'")}'`;
  if (!s.includes('"')) return `"${body('"')}"`;
  return `'${body("'")}'`;
}

const utf8ByteLength = (s: string): number => new TextEncoder().encode(s).length;

/** 按 UTF-8 字节数在字符边界处截取字符串的前 / 后 maxBytes 字节。 */
function cutBytes(s: string, fromStart: boolean, maxBytes: number): string {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= maxBytes) return s;
  if (fromStart) {
    let end = maxBytes;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
    return new TextDecoder().decode(bytes.subarray(0, end));
  }
  let start = bytes.length - maxBytes;
  while ((bytes[start] & 0xc0) === 0x80) start += 1;
  return new TextDecoder().decode(bytes.subarray(start));
}

/** Python `repr(value)`；pydantic 模型实例按 `Name(field=value, ...)` 呈现全部字段。 */
export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return 'None';
  if (isPyInt(v)) return v.digits;
  if (isPyFloat(v)) return pythonFloatStr(v.value);
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : pythonFloatStr(v);
  if (typeof v === 'string') return pyStringRepr(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  if (isPyModel(v)) return `${v.name}(${Object.entries(v.value).map(([k, x]) => `${k}=${pyRepr(x)}`).join(', ')})`;
  if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>).map(([k, x]) => `${pyStringRepr(k)}: ${pyRepr(x)}`);
    return `{${entries.join(', ')}}`;
  }
  return String(v);
}

/**
 * Pydantic 错误文案里的 input_value：repr 超过 50 个（UTF-8）字节时截成
 * 前 25 字节 + `...` + 后 24 字节。
 */
export function pyReprTruncated(v: unknown): string {
  const full = pyRepr(v);
  if (utf8ByteLength(full) <= 50) return full;
  return `${cutBytes(full, true, 25)}...${cutBytes(full, false, 24)}`;
}
