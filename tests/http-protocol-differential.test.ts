/**
 * HTTP 协议层差分测试（golden：tests/fixtures/upstream-http-protocol-golden.json）。
 *
 * golden 由 scripts/parity/gen_http_protocol.py 对真实 uvicorn 形态的上游应用生成：
 * 每条路由的 wrong-method 405 / HEAD / OPTIONS 预检与普通 OPTIONS / 尾斜杠，
 * 特殊路径（SPA 回落、静态文件边界、路径解码、点段、双斜杠）、CORS 变体、
 * X-Request-ID、最后一条 /metrics（整段请求序列的计数器必须逐字节一致）。
 * 本地对着完整 Worker 应用（src/index.ts 的 app + 真实 SQLite + 模拟 ASSETS）按同样顺序重放。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createFullAppHarness, fetchApp, type FullAppHarness } from './helpers/full-app';
import { initializeDatabase } from '../src/db/schema';
import { APP_VERSION } from '../src/version';
import { pythonUnquote } from '../src/lib/python-path';

interface GoldenCase {
  name: string;
  method: string;
  path: string;
  req: Record<string, string>;
  status: number;
  headers: Record<string, string[]>;
  body: string;
}

const GOLDEN_PATH = join(process.cwd(), 'tests/fixtures/upstream-http-protocol-golden.json');
const hasGolden = existsSync(GOLDEN_PATH);
const cases: GoldenCase[] = hasGolden ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf-8')) : [];

/** 忽略的响应头：易变头（上游录制时已剔除）+ Workers/undici 传输层差异 */
const IGNORED_RESPONSE_HEADERS = new Set(['x-response-time-ms', 'date', 'etag', 'last-modified', 'connection', 'transfer-encoding', 'server']);

let h: FullAppHarness;

/** 归一化服务端自身版本号的差异（上游构建期 VERSION 文件 vs 本项目烘焙的 APP_VERSION）与测试基址。 */
function normalizeBody(path: string, text: string): string {
  const pathname = pythonUnquote(path.split('?')[0]);
  if (pathname === '/api/v1/version' && text.startsWith('{')) {
    return text.replace(/"version":"[^"]*"/, `"version":"${APP_VERSION}"`);
  }
  if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
    return text.replace(/http:\/\/127\.0\.0\.1:(?:\d+|\{PORT\})/g, 'https://app.test');
  }
  if (pathname === '/openapi.json') {
    const infoIdx = text.indexOf('"info": {');
    if (infoIdx >= 0) {
      const vIdx = text.indexOf('"version": "', infoIdx);
      if (vIdx >= 0) {
        const start = vIdx + '"version": "'.length;
        const end = text.indexOf('"', start);
        return `${text.slice(0, start)}${APP_VERSION}${text.slice(end)}`;
      }
    }
  }
  return text;
}

function normalizeAllow(value: string): string {
  return value.split(',').map((s) => s.trim()).filter(Boolean).sort().join(', ');
}

/** 体内容做部署相关归一化（版本号长度不同 / 测试基址）的路径：content-length 不比对（由 body 比对覆盖）。 */
function skipsContentLength(path: string): boolean {
  const pathname = pythonUnquote(path.split('?')[0]);
  return pathname === '/api/v1/version' || pathname === '/openapi.json' || pathname.startsWith('/.well-known/oauth-protected-resource');
}

function actualHeaders(res: Response, bodyBytes: number, ridPlaceholder: boolean, skipLen: boolean): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  res.headers.forEach((v, k) => {
    const key = k.toLowerCase();
    if (IGNORED_RESPONSE_HEADERS.has(key)) return;
    if (skipLen && key === 'content-length') return;
    out[key] = [key === 'allow' ? normalizeAllow(v) : ridPlaceholder && key === 'x-request-id' ? '{RID}' : v];
  });
  if (!skipLen) out['content-length'] = [res.headers.get('content-length') ?? String(bodyBytes)];
  return out;
}

function expectedHeaders(g: GoldenCase, ridPlaceholder: boolean, skipLen: boolean): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(g.headers)) {
    if (IGNORED_RESPONSE_HEADERS.has(k)) continue;
    if (skipLen && k === 'content-length') continue;
    if (ridPlaceholder && k === 'x-request-id') { out[k] = ['{RID}']; continue; }
    out[k] = k === 'allow' ? [normalizeAllow(v[0])] : v;
  }
  return out;
}

describe.skipIf(!hasGolden)('HTTP 协议层差分（上游 uvicorn 全站矩阵）', () => {
  beforeAll(async () => {
    h = createFullAppHarness();
    await initializeDatabase(h.db);
    // 跳过首次部署向导：上游由 ensure_admin 启动引导，Workers 用 setup 页面（架构例外），
    // 测试按"已完成初始化"的常态运行，SPA 行为与上游生产形态一致。
    h.sqlite.prepare("INSERT OR REPLACE INTO system_settings (id, timezone_offset, setup_completed) VALUES ('default', -480, 1)").run();
  });

  it('golden 用例齐全', () => {
    expect(cases.length).toBeGreaterThan(600);
  });

  cases.forEach((g, idx) => {
    it(`#${idx} ${g.name} ${g.method} ${g.path}`, async () => {
      const res = await fetchApp(h.env, g.method, g.path, g.req);
      const isMetrics = g.name === 'metrics';
      // 请求没带 X-Request-ID 时两侧的随机 request_id 都归一化成 {RID}
      const ridPlaceholder = !('x-request-id' in g.req);
      const bytes = new Uint8Array(await res.arrayBuffer());
      let actualText = new TextDecoder().decode(bytes);
      if (ridPlaceholder) actualText = actualText.replace(/"request_id":"[0-9a-f]{32}"/g, '"request_id":"{RID}"');
      expect(res.status, `${g.method} ${g.path} status`).toBe(g.status);
      // 响应头：字段集合与取值（content-length 用实际 body 字节数计算）
      const skipLen = skipsContentLength(g.path);
      const expected = expectedHeaders(g, ridPlaceholder, skipLen);
      const actual = actualHeaders(res, bytes.length, ridPlaceholder, skipLen);
      expect(actual, `${g.method} ${g.path} headers`).toEqual(expected);
      if (g.method === 'HEAD') return;
      if (isMetrics) {
        expect(actualText).toBe(g.body);
        return;
      }
      const want = normalizeBody(g.path, g.body);
      const got = normalizeBody(g.path, actualText);
      expect(got.slice(0, 600), `${g.method} ${g.path} body (len ${got.length} vs ${want.length})`).toBe(want.slice(0, 600));
      expect(got.length, `${g.method} ${g.path} body length`).toBe(want.length);
      expect(got).toBe(want);
    });
  });
});
