/**
 * 时间字符串规范化辅助（对齐 Python / Pydantic 的序列化行为）。
 *
 * 上游 FastAPI 响应模型里的 datetime 字段（ReadTransactionOut.happened_at、
 * ReadSummaryOut.latest_happened_at、WorkspaceAnalytics*.start_at 等）由 Pydantic
 * 序列化为 UTC RFC3339 `...Z`；SQLite 里可能带 +00:00 或 naive（按 UTC 解释）。
 */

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

/** Pydantic v2 datetime JSON 序列化：UTC `Z`；微秒非 0 保留 6 位，0 省略小数。 */
export function toPydanticUtcIso(value: string | number | Date | null | undefined): string | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  const d = parseUtc(value);
  if (!d) return typeof value === 'string' ? value : null;
  const iso = d.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  return iso.replace(/\.(\d{3})Z$/, (_m, ms: string) =>
    ms === '000' ? 'Z' : `.${ms}000Z`,
  );
}

/** Python datetime.isoformat() 风格 UTC（`_utc_iso` 显式序列化器用，带 +00:00）。 */
export function toPythonUtcIso(value: string | number | Date | null | undefined): string | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  const d = parseUtc(value);
  if (!d) return typeof value === 'string' ? value : null;
  const iso = d.toISOString();
  return iso.replace(/\.(\d{3})Z$/, (_m, ms: string) =>
    ms === '000' ? '+00:00' : `.${ms}000+00:00`,
  );
}

/** 按 UTC 解析（naive 视作 UTC）为毫秒时间戳，无效返回 null。 */
export function parseUtcMs(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const d = parseUtc(value);
  return d ? d.getTime() : null;
}


/** 上游 SQLAlchemy SQLite naive datetime 经 Pydantic 序列化：无时区后缀的 UTC ISO。 */
export function toNaiveUtcIso(value: string | number | Date | null | undefined): string | null | undefined {
  const py = toPythonUtcIso(value);
  if (py === null || py === undefined) return py;
  return py.replace(/\+00:00$/, '');
}
