/**
 * Python 文本格式复刻（src/lib/py-repr.ts、src/lib/python-json.ts）：
 * float repr（pythonFloatStr）与 pydantic_core ryu 文本（ryuFloatStr）逐值对拍 CPython / pydantic-core；
 * pyRepr / pyReprTruncated 复刻 Pydantic 错误文案里的 input_value（含 50 字节截断边界）。
 */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { pyFloat, pyInt, pyRepr, pyReprTruncated, pythonFloatStr, ryuFloatStr } from '../src/lib/py-repr';
import { pydanticToJson, pythonJsonDumps } from '../src/lib/python-json';

function hasPython(): boolean {
  try {
    execFileSync('python', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execFileSync('python3', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}

function pythonReprs(vals: string[]): string[] {
  const code = 'import json,sys; print(json.dumps([repr(float(x)) for x in json.loads(sys.argv[1])]))';
  const bin = (() => { try { execFileSync('python', ['--version'], { stdio: 'ignore' }); return 'python'; } catch { return 'python3'; } })();
  return JSON.parse(execFileSync(bin, ['-c', code, JSON.stringify(vals)], { encoding: 'utf8' })) as string[];
}

const FLOAT_VALUES = [
  0, 1, -1, 2.5, 1e15, 1e16, 123456789012345680000, 1.5e-7, 1e-7, 0.1, 0.3, 123.456, 1e21, 1e22,
  5e-324, 1.7976931348623157e308, 0.0001, 0.00001, 123456.789, 2 ** 53, 2 ** 53 + 2, -2.5, 1e100,
  3.141592653589793, 2.220446049250313e-16, 9007199254740991, 9007199254740992, 1e-5,
  1.2345678901234567e-5, 9999999999999998, 9999999999999999, 1e-4, 123e-5, 1.0000000000000002,
  0.30000000000000004, 123456789012345.6, 65504.0, 0.5, -1e-7,
];

describe('pythonFloatStr（CPython repr(float)）', () => {
  it.skipIf(!hasPython())('与 CPython repr 逐值一致', () => {
    const py = pythonReprs(FLOAT_VALUES.map(String));
    const bad = FLOAT_VALUES.map((v, i) => [String(v), pythonFloatStr(v), py[i]]).filter(([, a, b]) => a !== b);
    expect(bad).toEqual([]);
  });

  it('固定样例（无 Python 环境也能跑）', () => {
    expect(pythonFloatStr(-0)).toBe('-0.0');
    expect(pythonFloatStr(100)).toBe('100.0');
    expect(pythonFloatStr(3.5)).toBe('3.5');
    expect(pythonFloatStr(1e16)).toBe('1e+16');
    expect(pythonFloatStr(1e-5)).toBe('1e-05');
    expect(pythonFloatStr(1e-4)).toBe('0.0001');
    expect(pythonFloatStr(0.1 + 0.2)).toBe('0.30000000000000004');
    expect(pythonFloatStr(NaN)).toBe('nan');
    expect(pythonFloatStr(Infinity)).toBe('inf');
  });
});

// 由 pydantic_core.to_json(float) 实测（2.14.4 / ryu）：
const RYU_EXPECTED: Array<[number, string]> = [
  [1e16, '1e+16'], [1e21, '1e+21'], [1e-7, '1e-7'], [1e15, '1000000000000000.0'],
  [123456789012345678.0, '1.2345678901234568e+17'], [1e-6, '1e-6'], [1e-5, '0.00001'], [5e-324, '5e-324'],
  [1.7976931348623157e308, '1.7976931348623157e+308'], [100.0, '100.0'], [0.1, '0.1'], [12.34, '12.34'],
  [9007199254740992.0, '9007199254740992.0'], [1e22, '1e+22'], [1.5e300, '1.5e+300'], [123456.789, '123456.789'],
  [1.234e-6, '1.234e-6'], [0.000001234, '1.234e-6'],
];

describe('ryuFloatStr（pydantic_core.to_json 的 float 文本）', () => {
  it('与 pydantic_core 实测输出一致', () => {
    const bad = RYU_EXPECTED.filter(([v, want]) => ryuFloatStr(v) !== want).map(([v, want]) => [v, ryuFloatStr(v), want]);
    expect(bad).toEqual([]);
    expect(ryuFloatStr(-0)).toBe('-0.0');
    expect(ryuFloatStr(NaN)).toBe('NaN');
    expect(ryuFloatStr(Infinity)).toBe('Infinity');
    expect(ryuFloatStr(-Infinity)).toBe('-Infinity');
  });
});

describe('pyRepr / pyReprTruncated（Pydantic input_value）', () => {
  it('基础 repr', () => {
    expect(pyRepr(null)).toBe('None');
    expect(pyRepr(true)).toBe('True');
    expect(pyRepr(5)).toBe('5');
    expect(pyRepr(pyInt('1000000000000000000000000000000'))).toBe('1000000000000000000000000000000');
    expect(pyRepr(pyFloat(1.5))).toBe('1.5');
    expect(pyRepr(pyFloat(2))).toBe('2.0');
    expect(pyRepr('x')).toBe("'x'");
    expect(pyRepr(`it's "both"`)).toBe("'it\\'s \"both\"'");
    expect(pyRepr('say "hi"')).toBe("'say \"hi\"'");
    expect(pyRepr("it's")).toBe('"it\'s"');
    expect(pyRepr([1, pyFloat(2), true, null])).toBe('[1, 2.0, True, None]');
    expect(pyRepr({ a: 1, b: [1, 2] })).toBe("{'a': 1, 'b': [1, 2]}");
    expect(pyRepr({ 'control\x01\x1f\x7f': 1 })).toBe("{'control\\x01\\x1f\\x7f': 1}");
  });

  it('50 字节截断（前 25 + ... + 后 24）与探针实测一致', () => {
    // 实测（pydantic 2.14.4）：
    // {'jsonrpc': '2.0', 'id': 1, 'method': 'm', 'params': 5} 的截断
    const dict = { jsonrpc: '2.0', id: 1, method: 'x'.repeat(60), params: 5 };
    expect(pyReprTruncated(dict)).toBe("{'jsonrpc': '2.0', 'id': ...xxxxxxxxx', 'params': 5}");
    // UTF-8 多字节在边界处按字符切
    expect(pyReprTruncated({ jsonrpc: '2.0', id: '中'.repeat(40), method: 5 })).toBe("{'jsonrpc': '2.0', 'id': ...中中中', 'method': 5}");
    // 字符串字段（长度 > 50）的截断：probe 实测 'y' * 200 → 前 25 字节（含起始引号）+ ... + 后 24 字节（含结束引号）
    expect(pyReprTruncated('y'.repeat(200))).toBe("'yyyyyyyyyyyyyyyyyyyyyyyy...yyyyyyyyyyyyyyyyyyyyyyy'");
    // 不超长不截断
    expect(pyReprTruncated(42)).toBe('42');
  });
});

describe('pydanticToJson / pythonJsonDumps', () => {
  it('缩进 2 空格、空容器、浮点 .0、非 ASCII 不转义', () => {
    expect(pydanticToJson({ a: [1, pyFloat(2.5), {}], b: {}, c: [], d: 'x' }, 2)).toBe(
      '{\n  "a": [\n    1,\n    2.5,\n    {}\n  ],\n  "b": {},\n  "c": [],\n  "d": "x"\n}',
    );
    expect(pydanticToJson({ amount: pyFloat(30), n: 5, s: 'é中😀', ctl: '\x01' }, 2)).toBe(
      '{\n  "amount": 30.0,\n  "n": 5,\n  "s": "é中😀",\n  "ctl": "\\u0001"\n}',
    );
    expect(pydanticToJson([pyFloat(100), pyFloat(0.00001)], 2)).toBe('[\n  100.0,\n  0.00001\n]');
    expect(pyReprTruncated(undefined)).toBe('None');
  });

  it('pythonJsonDumps（json.dumps ensure_ascii=False 默认分隔符）', () => {
    expect(pythonJsonDumps({ file_id: 'f1', size_bytes: 5, ratio: pyFloat(1.5) })).toBe('{"file_id": "f1", "size_bytes": 5, "ratio": 1.5}');
    expect(pythonJsonDumps([1, 2])).toBe('[1, 2]');
  });
});
