/** 对齐 Pydantic Settings 的 bool 解析（true/false/1/0/yes/no/on/off 大小写不敏感）。 */
export function envBool(value: unknown, defaultValue: boolean): boolean {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['false', '0', 'no', 'off', 'n', 'f'].includes(s)) return false;
  if (['true', '1', 'yes', 'on', 'y', 't'].includes(s)) return true;
  return defaultValue;
}
