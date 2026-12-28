/**
 * REST 数据响应的「原始字节」差分（golden：upstream-rest-raw-golden.json）。
 *
 * 除解析后的 JSON 语义外，还逐字节比对上游 FastAPI JSONResponse 的原始响应体：
 * 浮点整数值 `.0`、字段顺序、时间格式（Z / +00:00）、null 字段等全部一致。
 * 夹具与 scripts/parity/gen_rest_raw.py 的 seed_db 一一对应。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createFullAppHarness, initFullApp, fetchApp, type FullAppHarness } from './helpers/full-app';
import { insertRow } from './mcp-harness';

interface RawCase {
  name: string; method?: string; path: string; status: number; content_type: string;
  body: string; request_body?: string; auth?: 'web' | 'app';
}
interface RawGolden { cases: RawCase[] }

const GOLDEN_PATH = join(process.cwd(), 'tests/fixtures/upstream-rest-raw-golden.json');
const hasGolden = existsSync(GOLDEN_PATH);
const golden: RawGolden = hasGolden
  ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf-8')) as RawGolden
  : { cases: [] };

const VOLATILE_FIELDS = ['exported_at', 'updated_at', 'generated_at', 'server_time'];

function normalizeBody(text: string, uid: string): string {
  let out = text.split(uid).join('{UID}');
  for (const key of VOLATILE_FIELDS) {
    out = out.replace(new RegExp(`("${key}"\\s*:\\s*")[^"]*(")`, 'g'), `$1{TIME}$2`);
  }
  out = out.replace(/"request_id":"[0-9a-f]{32}"/g, '"request_id":"{RID}"');
  return out;
}

let h: FullAppHarness;
let uid = '';

function seedFixture(): void {
  const s = h.sqlite;
  insertRow(s, 'ledgers', {
    id: 'L1-i', user_id: uid, external_id: 'L1', name: '主账本', currency: 'CNY',
    month_start_day: 1, created_at: '2026-05-01T00:00:00Z',
  });
  insertRow(s, 'ledger_members', {
    ledger_id: 'L1-i', user_id: uid, role: 'owner', joined_at: '2026-05-01T00:00:00Z',
  });
  insertRow(s, 'ledgers', {
    id: 'L2-i', user_id: uid, external_id: 'L2', name: '目标账本', currency: 'CNY',
    month_start_day: 1, created_at: '2026-05-02T00:00:00Z',
  });
  insertRow(s, 'ledger_members', {
    ledger_id: 'L2-i', user_id: uid, role: 'owner', joined_at: '2026-05-02T00:00:00Z',
  });
  insertRow(s, 'user_category_projection', {
    sync_id: 'c1', user_id: uid, name: '餐饮', kind: 'expense', sort_order: 1, icon: '🍜',
    source_change_id: 0,
  });
  insertRow(s, 'user_category_projection', {
    sync_id: 'c2', user_id: uid, name: '工资', kind: 'income', sort_order: 2,
    source_change_id: 0,
  });
  insertRow(s, 'user_account_projection', {
    sync_id: 'a1', user_id: uid, name: '现金', account_type: 'cash', currency: 'CNY',
    initial_balance: 100, credit_limit: 500, hidden: 0, source_change_id: 0,
  });
  insertRow(s, 'user_account_projection', {
    sync_id: 'a2', user_id: uid, name: '招行', account_type: 'bank', currency: 'CNY',
    initial_balance: 0, credit_limit: 2000, hidden: 0, source_change_id: 0,
  });
  insertRow(s, 'user_tag_projection', { sync_id: 'g1', user_id: uid, name: '出差', color: '#00bcf2', source_change_id: 0 });
  insertRow(s, 'user_tag_projection', { sync_id: 'g2', user_id: uid, name: '客户', color: '#ff9800', source_change_id: 0 });
  const txs = [
    ['t1', 'expense', 38, '2026-05-02T03:30:00Z', 'c1', 'a1', '星巴克', null, 'CNY', null],
    ['t2', 'expense', 12.5, '2026-05-02T03:30:00Z', 'c1', 'a1', '同秒第二笔', null, 'CNY', null],
    ['t3', 'income', 8000, '2026-05-10T02:30:00Z', 'c2', 'a2', null, null, 'CNY', null],
    ['t4', 'expense', 100, '2026-05-11T02:30:00Z', 'c1', 'a1', null, null, 'CNY', null],
    ['t5', 'expense', 20, '2026-05-12T02:30:00Z', 'c1', 'a1', null, null, 'CNY', null],
    ['t6', 'expense', 7.5, '2026-05-13T02:30:00Z', null, 'a1', null, null, 'USD', 1.03],
    ['t7', 'expense', 30, '2026-05-14T02:30:00Z', 'c1', 'a1', null, '出差,客户', 'CNY', null],
  ] as const;
  txs.forEach(([sync, kind, amount, happened, cat, acc, note, tags, cur, native], idx) => {
    insertRow(s, 'read_tx_projection', {
      sync_id: sync, user_id: uid, ledger_id: 'L1-i', tx_type: kind, amount,
      happened_at: happened, category_sync_id: cat, account_sync_id: acc,
      category_name: cat === 'c1' ? '餐饮' : cat === 'c2' ? '工资' : null,
      category_kind: cat === 'c1' ? 'expense' : cat === 'c2' ? 'income' : null,
      account_name: acc === 'a1' ? '现金' : acc === 'a2' ? '招行' : null,
      note, tags_csv: tags, currency_code: cur, native_amount: native,
      attachments_json: sync === 't1' ? '[{"fileName":"receipt.jpg","originalName":"receipt.jpg"}]' : null,
      tx_index: idx, created_by_user_id: uid, source_change_id: 1,
      exclude_from_stats: sync === 't4' ? 1 : 0,
      exclude_from_budget: sync === 't5' ? 1 : 0,
    });
  });
  insertRow(s, 'read_budget_projection', {
    ledger_id: 'L1-i', sync_id: 'b1', user_id: uid, budget_type: 'total',
    category_sync_id: null, amount: 500, period: 'monthly', start_day: 1, enabled: 1, source_change_id: 0,
  });
  insertRow(s, 'read_budget_projection', {
    ledger_id: 'L1-i', sync_id: 'b2', user_id: uid, budget_type: 'category',
    category_sync_id: 'c1', amount: 100, period: 'monthly', start_day: 1, enabled: 1, source_change_id: 0,
  });
  insertRow(s, 'sync_changes', {
    user_id: uid, ledger_id: 'L1-i', scope: 'ledger', entity_type: 'transaction',
    entity_sync_id: 't1', action: 'upsert',
    payload_json: JSON.stringify({
      syncId: 't1', type: 'expense', amount: 38,
      happenedAt: '2026-05-02T03:30:00Z', note: '星巴克',
      excludeFromStats: false, excludeFromBudget: false,
      categoryId: 'c1', categoryName: '餐饮', categoryKind: 'expense',
      accountId: 'a1', accountName: '现金',
      currencyCode: 'CNY', nativeAmount: null,
      createdByUserId: uid, updatedByUserId: uid,
    }),
    updated_at: '2026-05-01T00:00:00Z', updated_by_user_id: uid, updated_by_device_id: null,
  });
}

describe.skipIf(!hasGolden)('REST 原始响应字节差分 vs 上游', () => {
  beforeAll(async () => {
    h = createFullAppHarness();
    await initFullApp(h);
    const email = 'rest-raw@example.com';
    const reg = await fetchApp(h.env, 'POST', '/api/v1/auth/register',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ email, password: 'password123', client_type: 'web', device_name: 'CI' }));
    expect(reg.status).toBeLessThan(300);
    const login = await fetchApp(h.env, 'POST', '/api/v1/auth/login',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ email, password: 'password123', client_type: 'web' }));
    const loginBody = (await login.json()) as { access_token?: string };
    expect(loginBody.access_token).toBeTruthy();
    const appLogin = await fetchApp(h.env, 'POST', '/api/v1/auth/login',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ email, password: 'password123', client_type: 'app', device_name: 'CI' }));
    const appLoginBody = (await appLogin.json()) as { access_token?: string };
    expect(appLoginBody.access_token).toBeTruthy();
    uid = (h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string }).id;
    seedFixture();
    token = loginBody.access_token as string;
    appToken = appLoginBody.access_token as string;
  });

  afterAll(() => {
    h?.sqlite.close();
  });

  let token = '';
  let appToken = '';

  it('golden 用例齐全', () => {
    expect(golden.cases.length).toBeGreaterThan(15);
  });

  for (const c of golden.cases) {
    it(`${c.name} ${c.path}`, async () => {
      const headers: Record<string, string> = { Authorization: `Bearer ${c.auth === 'app' ? appToken : token}` };
      if (c.request_body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetchApp(h.env, c.method ?? 'GET', c.path, headers, c.request_body ?? null);
      expect(res.status, c.name).toBe(c.status);
      const body = normalizeBody(await res.text(), uid);
      expect(body, `${c.name} body`).toBe(c.body);
    });
  }
});
