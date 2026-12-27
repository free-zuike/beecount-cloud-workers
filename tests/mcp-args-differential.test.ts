/**
 * MCP 工具参数校验差分测试（golden：tests/fixtures/upstream-mcp-args-golden.json）。
 *
 * 上游 FastMCP 的 tools/call 在调用工具函数前做 pre_parse_json + arg_model.model_validate，
 * 失败时把 Pydantic ValidationError 原文放进 `Error executing tool {name}: ...` 的 isError 结果。
 * golden 由 scripts/parity/gen_mcp_arg_validation.py 对上游真实的 `{tool}Arguments` 模型跑
 * 237 个用例生成：记录失败时的错误原文 / 成功时 model_dump_one_level() 的 Python repr。
 * 这里用 Worker 侧 schema 驱动的校验器（src/mcp/arg-model.ts）逐字对拍。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateToolArguments } from '../src/mcp/arg-model';
import { pyFloat, pyInt, pyRepr } from '../src/lib/py-repr';

interface GoldenCase { tool: string; args: unknown; ok: boolean; text?: string; values?: string }

const GOLDEN_PATH = join(process.cwd(), 'tests/fixtures/upstream-mcp-args-golden.json');
const hasGolden = existsSync(GOLDEN_PATH);
const cases: GoldenCase[] = hasGolden ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf-8')) : [];

/** 还原 golden 里的数字标记：{'__int__': '...'} → PyInt，{'__float__': '1.5'|'inf'|'nan'} → PyFloat。 */
function decode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decode);
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === '__int__') return pyInt(String(o.__int__));
    if (keys.length === 1 && keys[0] === '__float__') {
      const raw = String(o.__float__);
      const n = raw === 'inf' ? Infinity : raw === '-inf' ? -Infinity : raw === 'nan' ? NaN : Number(raw);
      return pyFloat(n);
    }
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = decode(x);
    return out;
  }
  return v;
}

describe('MCP 工具参数校验差分（Pydantic Arguments 模型）', () => {
  it('golden 存在且用例齐全', () => {
    expect(hasGolden).toBe(true);
    expect(cases.length).toBeGreaterThan(200);
  });

  it.each(cases.map((c, i) => [`#${i} ${c.tool} ${JSON.stringify(c.args)}`, c] as const))('%s', (_name, kase) => {
    const args = decode(kase.args) as Record<string, unknown> | null;
    const result = validateToolArguments(kase.tool, args);
    if (kase.ok) {
      expect(result.ok, `expected ok, got: ${result.ok ? '' : result.text}`).toBe(true);
      if (result.ok) expect(pyRepr(result.values)).toBe(kase.values);
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.text).toBe(kase.text);
    }
  });
});
