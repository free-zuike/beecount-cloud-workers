/**
 * 数值「种类」差分：区分 Python int 与 float（JSON 文本里 `208` vs `208.0`）。
 *
 * JSON.parse 会把 `208.0` 读成 JS number 208，和整数 208 混为一谈；MCP 工具结果里的
 * content 文本用 pydantic_core 序列化，整数值 float 必须输出 `208.0`，所以类型本身
 * 也是对外契约。golden 文件按原始 JSON 文本用 pythonNumbers 解码保留 int/float 标记，
 * 本地结果里的 pyInt()/pyFloat() 标记同样保留，两侧逐路径比种类。
 */
import { decodeJsonFastApi } from '../src/lib/pydantic-validation';
import { isPyFloat, isPyInt } from '../src/lib/py-repr';
import { pydanticToJsonCompact } from '../src/lib/python-json';

const SKIP_KEYS = new Set([
  'revision', 'last_change_id', 'source_change_id', 'created_at', 'updated_at',
  'next_due_at', 'generated_at', 'file_sha256', 'duration_ms', 'operation_id',
  'server_timestamp', 'server_time', 'joined_at', 'created_revisions',
  'base_revision', 'change_id', 'new_change_id',
]);

export function parseGoldenTyped(raw: string): unknown {
  const res = decodeJsonFastApi(raw, { pythonNumbers: true });
  if (!res.ok) throw new Error(`invalid golden JSON: ${res.msg} at ${res.pos}`);
  return res.value;
}

function kindOf(v: unknown): 'float' | 'int' | null {
  if (isPyFloat(v)) return 'float';
  if (isPyInt(v)) return 'int';
  if (typeof v === 'number') return Number.isInteger(v) && !Object.is(v, -0) ? 'int' : 'float';
  return null;
}

function sortArrays(v: unknown, sortAll: boolean): unknown {
  if (Array.isArray(v)) {
    const mapped = v.map((x) => sortArrays(x, sortAll));
    return sortAll ? [...mapped].sort((a, b) => pydanticToJsonCompact(a).localeCompare(pydanticToJsonCompact(b))) : mapped;
  }
  if (v && typeof v === 'object' && !isPyInt(v) && !isPyFloat(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>)) out[k] = sortArrays((v as Record<string, unknown>)[k], sortAll);
    return out;
  }
  return v;
}

/** 返回 "路径: upstream=float(0) local=int(0)" 形式的差异列表。 */
export function numericKindDiffs(
  upstream: unknown,
  local: unknown,
  opts: { sortTopArrays?: boolean; skipKeys?: Set<string> } = {},
): string[] {
  const out: string[] = [];
  const skip = opts.skipKeys ?? SKIP_KEYS;
  const up = opts.sortTopArrays && Array.isArray(upstream) ? sortArrays(upstream, true) : upstream;
  const lo = opts.sortTopArrays && Array.isArray(local) ? sortArrays(local, true) : local;
  const walk = (u: unknown, l: unknown, path: string): void => {
    const ku = kindOf(u);
    const kl = kindOf(l);
    if (ku !== null || kl !== null) {
      if (ku !== null && kl !== null) {
        if (ku !== kl) {
          const num = (x: unknown) => (isPyInt(x) ? x.digits : isPyFloat(x) ? String(x.value) : String(x));
          out.push(`${path}: upstream=${ku}(${num(u)}) local=${kl}(${num(l)})`);
        }
      }
      return;
    }
    if (Array.isArray(u) && Array.isArray(l)) {
      for (let i = 0; i < Math.min(u.length, l.length); i++) walk(u[i], l[i], `${path}[${i}]`);
      return;
    }
    if (u && l && typeof u === 'object' && typeof l === 'object') {
      const uo = u as Record<string, unknown>;
      const loObj = l as Record<string, unknown>;
      for (const k of Object.keys(uo)) {
        if (skip.has(k)) continue;
        if (k in loObj) walk(uo[k], loObj[k], `${path}.${k}`);
      }
    }
  };
  walk(up, lo, '$');
  return out;
}
