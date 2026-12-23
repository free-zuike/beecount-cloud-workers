/**
 * 最小 Decimal 实现 —— 对齐 Python decimal.Decimal 的解析 / 加减 / 字符串化，
 * 用于导入预览统计金额与 sample_transactions（保留输入小数位数）。
 */

export interface DecimalVal {
  sign: 1 | -1;
  coeff: bigint;
  exp: number;
}

/** 解析已去除货币符号/下划线的十进制字符串；非法返回 null。 */
export function parseDecimalString(raw: string): DecimalVal | null {
  const m = /^([+-]?)(?:(\d*)(?:\.(\d*))?)(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!m) return null;
  const intPart = m[2] ?? '';
  const fracPart = m[3] ?? '';
  if (!intPart && !fracPart) return null;
  if (m[2] === undefined && m[3] === undefined) return null;
  const expPart = m[4] ? parseInt(m[4], 10) : 0;
  if (!Number.isFinite(expPart) || Math.abs(expPart) > 10000) return null;
  const sign: 1 | -1 = m[1] === '-' ? -1 : 1;
  const digits = (intPart + fracPart).replace(/^0+/, '') || '0';
  return {
    sign,
    coeff: BigInt(digits),
    exp: expPart - fracPart.length,
  };
}

/** Python str(Decimal) 规则：adjusted >= -6 且 exp <= 0 用定点，否则科学计数。 */
export function decimalToString(d: DecimalVal): string {
  const digits = d.coeff.toString();
  const prefix = d.sign < 0 ? '-' : '';
  const adjusted = d.exp + digits.length - 1;
  if (d.exp <= 0 && adjusted >= -6) {
    if (d.exp === 0) return prefix + digits;
    if (digits.length > -d.exp) {
      const split = digits.length + d.exp;
      return prefix + digits.slice(0, split) + '.' + digits.slice(split);
    }
    return prefix + '0.' + '0'.repeat(-d.exp - digits.length) + digits;
  }
  const mantissa = digits.length > 1 ? digits[0] + '.' + digits.slice(1) : digits;
  return prefix + mantissa + 'E' + (adjusted >= 0 ? '+' : '-') + Math.abs(adjusted);
}

export function decimalFromString(raw: string): DecimalVal {
  const parsed = parseDecimalString(raw);
  if (parsed) return parsed;
  return { sign: 1, coeff: 0n, exp: 0 };
}

export function decimalFromNumber(n: number): DecimalVal {
  return decimalFromString(String(n));
}

export function decimalAbs(d: DecimalVal): DecimalVal {
  return d.coeff === 0n ? { sign: 1, coeff: 0n, exp: d.exp } : { ...d, sign: 1 };
}

export function decimalNeg(d: DecimalVal): DecimalVal {
  if (d.coeff === 0n) return { sign: 1, coeff: 0n, exp: d.exp };
  return { ...d, sign: d.sign === 1 ? -1 : 1 };
}

function alignPair(a: DecimalVal, b: DecimalVal): { sa: bigint; sb: bigint; exp: number } {
  const exp = Math.min(a.exp, b.exp);
  const sa = (a.sign < 0 ? -a.coeff : a.coeff) * 10n ** BigInt(a.exp - exp);
  const sb = (b.sign < 0 ? -b.coeff : b.coeff) * 10n ** BigInt(b.exp - exp);
  return { sa, sb, exp };
}

export function decimalAdd(a: DecimalVal, b: DecimalVal): DecimalVal {
  const { sa, sb, exp } = alignPair(a, b);
  const sum = sa + sb;
  return {
    sign: sum < 0n ? -1 : 1,
    coeff: sum < 0n ? -sum : sum,
    exp,
  };
}

export function decimalSub(a: DecimalVal, b: DecimalVal): DecimalVal {
  return decimalAdd(a, decimalNeg(b));
}
