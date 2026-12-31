/**
 * 时间字符串规范化辅助（对齐 Python / Pydantic 的序列化行为）。
 *
 * 上游 FastAPI 响应模型里的 datetime 字段（ReadTransactionOut.happened_at、
 * ReadSummaryOut.latest_happened_at、WorkspaceAnalytics*.start_at 等）由 Pydantic
 * 序列化为 UTC RFC3339 `...Z`；SQLite 里可能带 +00:00 或 naive（按 UTC 解释）。
 */

interface ParsedUtcParts {
  date: Date;
  micros: number;
}

const ISO_DT_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|([+-])(\d{2}):?(\d{2}))?)?$/;

/** 解析 ISO 字符串并保留 1..9 位小数秒中的前 6 位微秒；时区偏移换算到 UTC。 */
function parseIsoParts(raw: string): ParsedUtcParts | null {
  const m = ISO_DT_RE.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = m[4] !== undefined ? Number(m[4]) : 0;
  const minute = m[5] !== undefined ? Number(m[5]) : 0;
  const second = m[6] !== undefined ? Number(m[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > daysInMonth) return null;
  let epoch = Date.UTC(year, month - 1, day, hour, minute, second);
  if (m[8] && m[8] !== 'Z' && m[8] !== 'z') {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return null;
    const offsetMinutes = (oh * 60 + om) * (m[9] === '-' ? -1 : 1);
    epoch -= offsetMinutes * 60000;
  }
  const date = new Date(epoch);
  if (Number.isNaN(date.getTime())) return null;
  const frac = m[7] ?? '';
  const micros = frac ? Number((frac + '000000').slice(0, 6)) : 0;
  return { date, micros };
}

function parseUtc(value: string | number | Date): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  let text = String(value).trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)) text = text.replace(' ', 'T');
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) text += 'Z';
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatUtcParts(date: Date, micros: number, suffix: 'Z' | '+00:00' | ''): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hour = String(date.getUTCHours()).padStart(2, '0');
  const minute = String(date.getUTCMinutes()).padStart(2, '0');
  const second = String(date.getUTCSeconds()).padStart(2, '0');
  const frac = micros > 0 ? `.${String(micros).padStart(6, '0')}` : '';
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${frac}${suffix}`;
}

/** Pydantic v2 datetime JSON 序列化：UTC `Z`；微秒非 0 保留 6 位，0 省略小数。 */
export function toPydanticUtcIso(value: string | number | Date | null | undefined): string | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const parts = parseIsoParts(value);
    if (parts) return formatUtcParts(parts.date, parts.micros, 'Z');
  }
  const d = parseUtc(value);
  if (!d) return typeof value === 'string' ? value : null;
  const micros = d.getUTCMilliseconds() * 1000;
  return formatUtcParts(d, micros, 'Z');
}

/** 统一写入投影表 happened_at 的存储格式：固定 3 位毫秒 + Z（与 JS toISOString / App 一致）。
 * 固定宽度保证 SQLite 文本字典序 == 时间顺序，避免 `.000Z` / `+00:00` /
 * 无小数格式混存导致排序和日期边界比较出错。 */
export function toStorageUtcIso(value: string | number | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  let date: Date | null = null;
  let ms = 0;
  if (typeof value === 'string') {
    const parts = parseIsoParts(value);
    if (parts) { date = parts.date; ms = Math.floor(parts.micros / 1000); }
  }
  if (!date) {
    date = parseUtc(value);
    if (!date) return null;
    ms = date.getUTCMilliseconds();
  }
  const base = formatUtcParts(date, 0, '');
  return `${base}.${String(ms).padStart(3, '0')}Z`;
}

/** Python datetime.isoformat() 风格 UTC（`_utc_iso` 显式序列化器用，带 +00:00）。 */
export function toPythonUtcIso(value: string | number | Date | null | undefined): string | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const parts = parseIsoParts(value);
    if (parts) return formatUtcParts(parts.date, parts.micros, '+00:00');
  }
  const d = parseUtc(value);
  if (!d) return typeof value === 'string' ? value : null;
  const micros = d.getUTCMilliseconds() * 1000;
  return formatUtcParts(d, micros, '+00:00');
}

/** 按 UTC 解析（naive 视作 UTC）为毫秒时间戳，无效返回 null。 */
export function parseUtcMs(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const d = parseUtc(value);
  return d ? d.getTime() : null;
}


/** 上游 SQLAlchemy SQLite naive datetime 经 Pydantic 序列化：无时区后缀的 UTC ISO。 */
export function toNaiveUtcIso(value: string | number | Date | null | undefined): string | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const parts = parseIsoParts(value);
    if (parts) return formatUtcParts(parts.date, parts.micros, '');
  }
  const d = parseUtc(value);
  if (!d) return typeof value === 'string' ? value : null;
  const micros = d.getUTCMilliseconds() * 1000;
  return formatUtcParts(d, micros, '');
}

/** 校验 Pydantic v2 可解析的 datetime 字符串（时区可选，拒绝 padded/非法日历日/24 点）。 */
export function isValidPydanticDatetimeString(raw: string): boolean {
  if (raw !== raw.trim() || !raw) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|([+-])(\d{2}):?(\d{2}))?)?$/.exec(raw);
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

/** 校验 Pydantic v2 date 可解析字符串：YYYY-MM-DD，或时间为 00:00 的 datetime 字符串。 */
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
