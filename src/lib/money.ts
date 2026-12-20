/**
 * 金额舍入的共享工具（对齐上游 src/money.py，issue #165）。
 *
 * SQLite REAL 金额在分组 SUM 与 JS number 合并后可能带分以下尾差
 * （如 `368.03000000000003`、`-7.275957614183426e-12`），读端点返回前
 * 统一按两位小数舍入，避免科学计数法 / `-0.00` 直出到客户端。
 *
 * 为什么用十进制字符串半进位而不是 `toFixed` / 内置 `Math.round`：
 * - `Number.prototype.toFixed` 的舍入作用于二进制浮点，边界值行为与十进制
 *   记账直觉不符（如 `1.005` 会得到 `1.00`）；
 * - 这里先取 double 的最短十进制表示（`String(value)`，与 Python
 *   `Decimal(str(value))` 同源），再按十进制 ROUND_HALF_UP（tie 远离零）
 *   舍入：聚合尾差（最短表示如 `368.03000000000003`）会精确落回 `368.03`，
 *   真值恰在 .xx5 边界上的三位小数金额（如 `1.005`）按惯例进位为 `1.01`；
 * - 与前端展示层舍入方向一致（`Intl.NumberFormat` 默认 halfExpand）。
 *
 * 所有币种统一按两位小数舍入，不做 ISO 4217 零小数位币种（JPY / KRW 等）的
 * 特殊映射：App（`format_money`）与 Web 的现行展示对所有币种都是两位小数，
 * 零小数位币种的小数金额（如 100.50 日元）原值保留，不被改成整数。
 */

// 全仓金额统一的小数位，与 App / Web 现行展示一致。
const AMOUNT_DECIMALS = 2;

/**
 * 金额小数位：所有币种统一返回 2。
 *
 * `currency` 形参保留（调用点不变），当前不参与判断；如日后需要按币种
 * 区分小数位，只改这一处。
 */
export function currencyDecimals(_currency?: string | null): number {
  return AMOUNT_DECIMALS;
}

/** 解析 `String(value)` 的最短十进制表示 → (符号, 整数尾数, 十进制指数)。 */
function parseDecimalString(s: string): { neg: boolean; digits: bigint; exp10: number } {
  let t = s.trim();
  let neg = false;
  if (t.startsWith('-')) { neg = true; t = t.slice(1); }
  else if (t.startsWith('+')) { t = t.slice(1); }
  let exp = 0;
  const eIdx = t.search(/[eE]/);
  if (eIdx >= 0) {
    exp = parseInt(t.slice(eIdx + 1), 10);
    t = t.slice(0, eIdx);
  }
  const dot = t.indexOf('.');
  let intPart = t;
  let fracPart = '';
  if (dot >= 0) {
    intPart = t.slice(0, dot);
    fracPart = t.slice(dot + 1);
  }
  exp -= fracPart.length;
  const digitsStr = ((intPart + fracPart).replace(/^0+(?=\d)/, '')) || '0';
  return { neg, digits: BigInt(digitsStr), exp10: exp };
}

/**
 * 按两位小数舍入金额，舍入为零时归一为 +0（去负零）。
 *
 * 非有限值（NaN / Infinity）原样返回，交由上层 schema 校验兜底，不在本函数
 * 静默改写。
 */
export function roundCurrencyAmount(value: number, currency?: string | null): number {
  if (!Number.isFinite(value)) return value;
  const decimals = currencyDecimals(currency);
  const { neg, digits, exp10 } = parseDecimalString(String(value));

  // 目标：把 |value| 舍入到 decimals 位（十进制 HALF_UP，tie 远离零）
  const shift = exp10 + decimals;
  let q: bigint;
  if (shift >= 0) {
    q = digits * (10n ** BigInt(shift));
  } else {
    const divisor = 10n ** BigInt(-shift);
    q = digits / divisor;
    const rem = digits % divisor;
    if (rem * 2n >= divisor) q += 1n;
  }
  if (q === 0n) return 0; // 归一 +0（-0.0 / 负尾差舍入到零）

  // 组装十进制字符串 → Number（就近双精度，等价 Python float(Decimal)）
  const ds = q.toString();
  let outStr: string;
  if (decimals === 0) outStr = ds;
  else if (ds.length <= decimals) outStr = '0.' + '0'.repeat(decimals - ds.length) + ds;
  else outStr = ds.slice(0, ds.length - decimals) + '.' + ds.slice(ds.length - decimals);
  const out = Number(outStr);
  return neg ? -out : out;
}
