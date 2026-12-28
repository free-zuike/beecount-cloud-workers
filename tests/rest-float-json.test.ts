/**
 * REST JSON 浮点文本对齐（FastAPI/Pydantic：整数值 float 输出 8000.0）。
 * 中间件按 OpenAPI 路由 response schema 的 type:number 字段打 pyFloat，
 * schema 为 opaque dict 的少数端点用补充规则覆盖。
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { restFloatJsonMiddleware, tagRestResponseFloats } from '../src/lib/rest-json-floats';
import { createFullAppHarness, initFullApp, fetchApp } from './helpers/full-app';
import { insertRow, makeHarness, seed, buildRouterApp } from './mcp-harness';
import { workspaceLedgerRouter } from '../src/routes/workspace';

function makeApp(handler: (c: any) => Response | Promise<Response>, path = '/api/v1/read/summary') {
  const app = new Hono();
  app.use('*', restFloatJsonMiddleware());
  app.on(['GET', 'POST'], path, async (c) => handler(c) as never);
  return app;
}

describe('REST JSON float 文本对齐', () => {
  it('summary：income_total/expense_total/balance 输出 .0，整数计数保持整数', async () => {
    const app = makeApp((c) => c.json({
      ledger_id: 'L1', transaction_count: 7, income_total: 8000,
      expense_total: 101.53, balance: 7798.47, latest_happened_at: null,
    }));
    const res = await app.request('/api/v1/read/summary?ledger_id=L1');
    expect(await res.text()).toBe(
      '{"ledger_id":"L1","transaction_count":7,"income_total":8000.0,"expense_total":101.53,"balance":7798.47,"latest_happened_at":null}',
    );
  });

  it('transactions 数组：amount 浮点化、native_amount null、tx_index 保持整数', async () => {
    const app = makeApp((c) => c.json([
      { id: 't1', tx_index: 0, tx_type: 'expense', amount: 38, native_amount: null, happened_at: '2026-05-02T03:30:00Z' },
    ]), '/api/v1/read/ledgers/:id/transactions');
    const res = await app.request('/api/v1/read/ledgers/L1/transactions');
    const text = await res.text();
    expect(text).toContain('"amount":38.0');
    expect(text).toContain('"tx_index":0,');
    expect(text).toContain('"native_amount":null');
  });

  it('嵌套对象/数组 schema（workspace analytics summary/series）', async () => {
    const app = makeApp((c) => c.json({
      summary: { income_total: 0, expense_total: 0, balance: 0 },
      series: [{ bucket: '2026-05', income: 0, expense: 0, balance: 0 }],
    }), '/api/v1/read/workspace/analytics');
    const res = await app.request('/api/v1/read/workspace/analytics');
    const text = await res.text();
    expect(text).toContain('"income_total":0.0');
    expect(text).toContain('"expense_total":0.0');
    expect(text).toContain('"balance":0.0');
    expect(text).toContain('"income":0.0');
  });

  it('附件画廊（opaque transactions[]）：amount / native_amount 补 float', async () => {
    const app = makeApp((c) => c.json({
      items: [{ key: 'k', attachment: {}, happened_at: '2026-05-02T03:30:00Z', mime_type: null, status: 'pending',
        transactions: [{ id: 't1', amount: 38, native_amount: null }] }],
      total: 1, transaction_total: 1, limit: 40, offset: 0,
    }), '/api/v1/read/workspace/attachments');
    const res = await app.request('/api/v1/read/workspace/attachments');
    const text = await res.text();
    expect(text).toContain('"amount":38.0');
    expect(text).toContain('"native_amount":null');
    expect(text).toContain('"total":1');
  });

  it('sync pull payload（transaction/account/budget）补 float', async () => {
    const app = makeApp((c) => c.json({
      changes: [
        { change_id: 1, entity_type: 'transaction', payload: { amount: 38, nativeAmount: 12.5 } },
        { change_id: 2, entity_type: 'account', payload: { initialBalance: 0, creditLimit: 500 } },
        { change_id: 3, entity_type: 'budget', payload: { amount: 100 } },
      ],
      server_cursor: 3, has_more: false,
    }), '/api/v1/sync/pull');
    const res = await app.request('/api/v1/sync/pull');
    const text = await res.text();
    expect(text).toContain('"amount":38.0');
    expect(text).toContain('"nativeAmount":12.5');
    expect(text).toContain('"initialBalance":0.0');
    expect(text).toContain('"creditLimit":500.0');
    expect(text).toContain('"amount":100.0');
    expect(text).toContain('"change_id":1');
  });

  it('move prepare transaction snapshot 补 float', async () => {
    const changed = tagRestResponseFloats('POST', '/api/v1/write/ledgers/A/transactions/batch/move/prepare', 200, [
      { sync_id: 't1', revision: 2, transaction: { syncId: 't1', amount: 0, nativeAmount: 10 } },
    ]);
    expect(changed).toBe(true);
    const app = makeApp((c) => c.json([
      { sync_id: 't1', revision: 2, transaction: { syncId: 't1', amount: 0, nativeAmount: 10 } },
    ]), '/api/v1/write/ledgers/:id/transactions/batch/move/prepare');
    const res = await app.request('/api/v1/write/ledgers/A/transactions/batch/move/prepare', { method: 'POST' });
    const text = await res.text();
    expect(text).toContain('"amount":0.0');
    expect(text).toContain('"nativeAmount":10.0');
    expect(text).toContain('"revision":2');
  });

  it('完整 Worker 应用：中间件链上的 /api/v1/read/summary 输出 8000.0', async () => {
    const h = createFullAppHarness();
    await initFullApp(h);
    const email = 'rest-float@example.com';
    const reg = await fetchApp(h.env, 'POST', '/api/v1/auth/register',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ email, password: 'password123', client_type: 'web', device_name: 'CI' }));
    expect(reg.status).toBeLessThan(300);
    const login = await fetchApp(h.env, 'POST', '/api/v1/auth/login',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ email, password: 'password123', client_type: 'web' }));
    const token = ((await login.json()) as { access_token: string }).access_token;
    const uid = (h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string }).id;
    insertRow(h.sqlite, 'ledgers', {
      id: 'L1-i', user_id: uid, external_id: 'L1', name: '主账本', currency: 'CNY',
      month_start_day: 1, created_at: '2026-05-01T00:00:00Z',
    });
    insertRow(h.sqlite, 'ledger_members', {
      ledger_id: 'L1-i', user_id: uid, role: 'owner', joined_at: '2026-05-01T00:00:00Z',
    });
    insertRow(h.sqlite, 'read_tx_projection', {
      sync_id: 't1', user_id: uid, ledger_id: 'L1-i', tx_type: 'income', amount: 8000,
      happened_at: '2026-05-10T02:30:00Z', note: null, category_sync_id: null, category_name: null,
      category_kind: null, account_sync_id: null, account_name: null,
      from_account_sync_id: null, from_account_name: null, to_account_sync_id: null, to_account_name: null,
      tags_csv: null, tag_sync_ids_json: null, attachments_json: '[]', tx_index: 0,
      created_by_user_id: uid, last_edited_by_user_id: uid, source_change_id: 0,
      currency_code: 'CNY', native_amount: null, exclude_from_stats: 0, exclude_from_budget: 0,
    });
    const res = await fetchApp(h.env, 'GET', '/api/v1/read/summary?ledger_id=L1',
      { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"income_total":8000.0');
    expect(text).toContain('"transaction_count":1');
    h.sqlite.close();
  });

  it('真实 workspace 路由：member-stats 的 income_total 输出 8000.0', async () => {
    const h = makeHarness();
    seed(h);
    const app = buildRouterApp(workspaceLedgerRouter as never, '/api/v1', h.db);
    const res = await app.request('/api/v1/ledgers/L1/member-stats?scope=all', {
      headers: { 'X-Test-User': 'u1' },
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"income_total":8000.0');
    expect(text).toContain('"expense_total":101.53');
    expect(text).toContain('"tx_count":6');
    h.sqlite.close();
  });

  it('AI 草稿（tx_drafts[].amount）补充规则：整数值金额输出 38.0', async () => {
    const app = makeApp((c) => c.json({ tx_drafts: [{ type: 'expense', amount: 38, currency: '' }] }),
      '/api/v1/ai/parse-tx-text');
    const res = await app.request('/api/v1/ai/parse-tx-text', { method: 'POST' });
    const text = await res.text();
    expect(text).toContain('"amount":38.0');
  });

  it('无 float 字段的响应/未匹配路由保持原样（不重排不重写）', async () => {
    const app = makeApp((c) => c.json({ detail: 'Not Found', code: 404 }), '/api/v1/read/summary');
    const res = await app.request('/api/v1/read/summary', { headers: { 'X-Test': '1' } });
    // 非 200 无 schema → 不处理
    expect(await res.text()).toBe('{"detail":"Not Found","code":404}');
    const other = makeApp((c) => c.json({ x: 1 }), '/api/v1/not-a-schema-route');
    const r2 = await other.request('/api/v1/not-a-schema-route');
    expect(await r2.text()).toBe('{"x":1}');
  });
});
