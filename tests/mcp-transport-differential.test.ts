/**
 * MCP Streamable HTTP 传输层差分测试（golden：tests/fixtures/upstream-mcp-transport-golden.json）。
 *
 * golden 由 scripts/parity/gen_mcp_transport.py 对真实 uvicorn 形态的上游应用生成（295 条）：
 * 鉴权 / HTTP 方法 / Accept / Content-Type / JSON 解析错误 / JSONRPCMessage Pydantic 文案 /
 * 协议版本头 / 通知 202 / 分发与错误形态 / GET SSE / 资源 / 提示词 / 工具参数校验 /
 * 作用域隔离 / 以及带夹具数据的 tools/call（content 文本 + structuredContent 逐字节比对）。
 * 本地对着完整 Worker 应用（src/index.ts 的 app + 真实 SQLite）按同样顺序重放。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createFullAppHarness, fetchApp, initFullApp, type FullAppHarness } from './helpers/full-app';
import { insertRow } from './mcp-harness';

interface GoldenCase {
  name: string;
  method: string;
  path: string;
  req: Record<string, string>;
  status: number;
  headers: Record<string, string[]>;
  resp: string | null;
  stream: boolean;
  body?: string | null;
  body_b64?: string;
}

const GOLDEN_PATH = join(process.cwd(), 'tests/fixtures/upstream-mcp-transport-golden.json');
const hasGolden = existsSync(GOLDEN_PATH);
const cases: GoldenCase[] = hasGolden ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf-8')) : [];

const IGNORED_RESPONSE_HEADERS = new Set(['x-response-time-ms', 'x-request-id', 'date', 'etag', 'last-modified', 'connection', 'transfer-encoding', 'server']);

let h: FullAppHarness;
let tokens: Record<string, string> = {};
let uid = '';

async function createPat(access: string, name: string, scopes: string[]): Promise<string> {
  const res = await fetchApp(h.env, 'POST', '/api/v1/profile/pats', { 'Content-Type': 'application/json', Authorization: `Bearer ${access}` }, JSON.stringify({ name, scopes, expires_in_days: null }));
  const body = (await res.json()) as { token?: string };
  expect(res.status, `create PAT ${name}`).toBeLessThan(300);
  expect(body.token, `PAT token for ${name}`).toBeTruthy();
  return body.token as string;
}

/** 与上游生成器 seed_db() 等价的夹具（账本 L1 + 分类 / 账户 / 标签 / 7 笔交易）。 */
function seedFixture(sqlite: FullAppHarness['sqlite'], userId: string): void {
  insertRow(sqlite, 'ledgers', { id: 'L1-i', external_id: 'L1', user_id: userId, name: '主账本', currency: 'CNY', month_start_day: 1, created_at: '2026-05-01T00:00:00Z' });
  insertRow(sqlite, 'ledger_members', { ledger_id: 'L1-i', user_id: userId, role: 'owner', joined_at: '2026-05-01T00:00:00Z' });
  insertRow(sqlite, 'user_category_projection', { sync_id: 'c1', user_id: userId, name: '餐饮', kind: 'expense', sort_order: 1, icon: '🍜' });
  insertRow(sqlite, 'user_category_projection', { sync_id: 'c2', user_id: userId, name: '工资', kind: 'income', sort_order: 2 });
  insertRow(sqlite, 'user_account_projection', { sync_id: 'a1', user_id: userId, name: '现金', account_type: 'cash', currency: 'CNY', initial_balance: 100, credit_limit: 500, hidden: 0 });
  insertRow(sqlite, 'user_account_projection', { sync_id: 'a2', user_id: userId, name: '招行', account_type: 'bank', currency: 'CNY', hidden: 0 });
  insertRow(sqlite, 'user_tag_projection', { sync_id: 'g1', user_id: userId, name: '出差', color: '#00bcf2' });
  insertRow(sqlite, 'user_tag_projection', { sync_id: 'g2', user_id: userId, name: '客户', color: '#ff9800' });
  const txs = [
    ['t1', 'expense', 38.0, '2026-05-02T03:30:00Z', 'c1', 'a1', '星巴克', null, 'CNY', null],
    ['t2', 'expense', 12.5, '2026-05-02T03:30:00Z', 'c1', 'a1', '同秒第二笔', null, 'CNY', null],
    ['t3', 'income', 8000.0, '2026-05-10T02:30:00Z', 'c2', 'a2', null, null, 'CNY', null],
    ['t4', 'expense', 100.0, '2026-05-11T02:30:00Z', 'c1', 'a1', null, null, 'CNY', null],
    ['t5', 'expense', 20.0, '2026-05-12T02:30:00Z', 'c1', 'a1', null, null, 'CNY', null],
    ['t6', 'expense', 7.5, '2026-05-13T02:30:00Z', null, 'a1', null, null, 'USD', 1.03],
    ['t7', 'expense', 30.0, '2026-05-14T02:30:00Z', 'c1', 'a1', null, '出差,客户', 'CNY', null],
  ] as const;
  txs.forEach(([sync, kind, amount, happened, cat, acc, note, tags, cur, native], idx) => {
    insertRow(sqlite, 'read_tx_projection', {
      sync_id: sync, user_id: userId, ledger_id: 'L1-i', tx_type: kind, amount,
      happened_at: happened, category_sync_id: cat, account_sync_id: acc,
      category_name: cat === 'c1' ? '餐饮' : cat === 'c2' ? '工资' : null,
      category_kind: cat === 'c1' ? 'expense' : cat === 'c2' ? 'income' : null,
      account_name: acc === 'a1' ? '现金' : acc === 'a2' ? '招行' : null,
      note, tags_csv: tags, currency_code: cur, native_amount: native,
      attachments_json: sync === 't1' ? '[{"fileName":"receipt.jpg","originalName":"receipt.jpg"}]' : null,
      tx_index: idx, created_by_user_id: userId, source_change_id: 1,
      exclude_from_stats: sync === 't4' ? 1 : 0,
      exclude_from_budget: sync === 't5' ? 1 : 0,
    });
  });
  insertRow(sqlite, 'mcp_state_records', {
    id: 'cp1', user_id: userId, ledger_id: 'L1-i', kind: 'checkpoint', revision: 1, status: 'confirmed',
    data_json: JSON.stringify({
      account: {
        account_id: 'a1', owner_user_id: userId, name: '现金',
        account_type: 'cash', currency: 'CNY', initial_balance: 100,
        income: 0, expense: 0, transfer_in: 0, transfer_out: 0,
        balance: 100, hidden: false, exclude_from_total: false,
      },
      actual_balance: 1000, calculated_balance: 100, difference: 900,
      reconciled: false, at: '2026-05-02T23:59:59Z',
      cutoff_exclusive: '2026-05-03T00:00:00+00:00', time_zone: 'UTC',
      coverage: {
        ledger_ids: ['L1'], revision: 0,
        opening_balance_effective_date: 'legacy opening balance has no effective date',
      },
      unassigned_candidates: [],
      source_system: 'bank', coverage_from: '2026-05-01',
      confirmed_by_user_id: userId,
    }),
    next_due_at: null, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z',
  });
}

/** Python set repr 顺序受哈希随机化影响：Missing required arguments 的集合按排序归一化。 */
function normalizeSetRepr(text: string): string {
  return text.replace(/Missing required arguments: \{([^}]*)\}/g, (_m, inner: string) => {
    const items = inner.split(',').map((s) => s.trim()).sort();
    return `Missing required arguments: {${items.join(', ')}}`;
  });
}

function normalizeResp(text: string): string {
  return normalizeSetRepr(text)
    .replace(/"server_time": "[^"]*"/g, '"server_time": "{TIME}"')
    .replace(/"request_id":"[0-9a-f]{32}"/g, '"request_id":"{RID}"');
}

function actualHeaders(res: Response, bodyBytes: number, isStream: boolean): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  res.headers.forEach((v, k) => {
    const key = k.toLowerCase();
    if (IGNORED_RESPONSE_HEADERS.has(key)) return;
    out[key] = [key === 'allow' ? v.split(',').map((s) => s.trim()).sort().join(', ') : v];
  });
  if (!isStream) out['content-length'] = [res.headers.get('content-length') ?? String(bodyBytes)];
  return out;
}

function expectedHeaders(g: GoldenCase): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(g.headers)) {
    if (IGNORED_RESPONSE_HEADERS.has(k)) continue;
    if (g.stream && g.status === 200 && k === 'content-length') continue;
    out[k] = k === 'allow' ? [v[0].split(',').map((s) => s.trim()).sort().join(', ')] : v;
  }
  return out;
}

describe.skipIf(!hasGolden)('MCP Streamable HTTP 传输层差分（上游 FastMCP 1.30.0）', () => {
  beforeAll(async () => {
    h = createFullAppHarness();
    await initFullApp(h);
    const email = 'mcp-transport@example.com';
    const password = 'password123';
    const reg = await fetchApp(h.env, 'POST', '/api/v1/auth/register', { 'Content-Type': 'application/json' }, JSON.stringify({ email, password, client_type: 'web', device_name: 'CI' }));
    expect(reg.status).toBeLessThan(300);
    const login = await fetchApp(h.env, 'POST', '/api/v1/auth/login', { 'Content-Type': 'application/json' }, JSON.stringify({ email, password, client_type: 'web' }));
    const loginBody = (await login.json()) as { access_token?: string };
    expect(loginBody.access_token).toBeTruthy();
    const jwt = loginBody.access_token as string;
    const pat = await createPat(jwt, 'ci', ['mcp:read', 'mcp:write']);
    const patRead = await createPat(jwt, 'ci-read', ['mcp:read']);
    const patWrite = await createPat(jwt, 'ci-write', ['mcp:write']);
    const row = h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string } | undefined;
    expect(row?.id).toBeTruthy();
    uid = row!.id;
    tokens = { '{PAT}': pat, '{PAT_READ}': patRead, '{PAT_WRITE}': patWrite, '{JWT}': jwt };
  });

  it('golden 用例齐全', () => {
    expect(cases.length).toBeGreaterThan(250);
  });

  let seeded = false;
  cases.forEach((g, idx) => {
    it(`#${idx} ${g.name} ${g.method} ${g.path}`, async () => {
      // 上游生成器在跑完空库矩阵之后才灌数据夹具（data-* 用例）
      if (g.name.startsWith('data-') && !seeded) {
        seedFixture(h.sqlite, uid);
        seeded = true;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(g.req)) {
        let value = v;
        for (const [placeholder, token] of Object.entries(tokens)) value = value.split(placeholder).join(token);
        headers[k] = value;
      }
      const body: BodyInit | undefined = g.body_b64 !== undefined ? Buffer.from(g.body_b64, 'base64') : g.body === null || g.body === undefined ? undefined : g.body;
      const res = await fetchApp(h.env, g.method, g.path, headers, body);
      const isStream = g.stream && g.status === 200;
      if (isStream || g.method === 'HEAD') {
        expect(res.status, `${g.name} status`).toBe(g.status);
        expect(actualHeaders(res, 0, isStream), `${g.name} headers`).toEqual(expectedHeaders(g));
        await res.body?.cancel();
        return;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const actualText = normalizeResp(new TextDecoder().decode(bytes)).split(uid).join('{UID}');
      expect(res.status, `${g.name} status`).toBe(g.status);
      const want = normalizeResp(g.resp ?? '');
      if (actualText !== want) {
        let at = 0;
        while (at < actualText.length && at < want.length && actualText[at] === want[at]) at++;
        const from = Math.max(0, at - 80);
        throw new Error(`${g.name} body mismatch at ${at}
  actual: ${JSON.stringify(actualText.slice(from, at + 160))}
  golden: ${JSON.stringify(want.slice(from, at + 160))}`);
      }
      expect(actualHeaders(res, bytes.length, false), `${g.name} headers`).toEqual(expectedHeaders(g));
    });
  });
});
