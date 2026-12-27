import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import {
  makeHarness, registerUser, createLedger, addMember, registerDevice,
  setPrimaryCurrency, insertRow, mcpCtx, bindSelfCall, asObj, type Harness,
} from './mcp-harness';
import syncRouter from '../src/routes/sync';
import readRouter from '../src/routes/read';
import workspaceRouter, { workspaceLedgerRouter } from '../src/routes/workspace';
import writeRouter from '../src/routes/write';
import { loadLedgerContext } from '../src/routes/ai';
import { snapshotCache } from '../src/routes/sync/snapshot';
import { rebuildProjectionFromSnapshot } from '../src/lib/projection-rebuild';
import * as capabilities from '../src/mcp/capability-tools';
import * as rt from '../src/mcp/tools/read-tools';
import * as workflows from '../src/mcp/workflow-tools';
import { setSelfCall } from '../src/mcp/tools/write-tools';
import { toPlainJson } from '../src/lib/py-repr';

// 移植上游 tests/test_account_exclude_from_total_sync.py（#180 统一账户体系 & 不计入总资产）。

type App = ReturnType<typeof buildApp>;

function buildApp(db: D1Database): Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string } }> {
  const a = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string } }>();
  a.use('*', async (c, next) => {
    c.set('userId', c.req.header('X-Test-User') || 'u1');
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  a.route('/api/v1/sync', syncRouter as never);
  a.route('/api/v1/read', readRouter as never);
  a.route('/api/v1/read/workspace', workspaceRouter as never);
  a.route('/api/v1/write', writeRouter as never);
  a.route('/api/v1', workspaceLedgerRouter as never);
  return a;
}

function req(app: App, h: Harness, userId: string, path: string, init: RequestInit = {}) {
  return app.request(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'X-Test-User': userId, ...(init.headers ?? {}) },
  }, { DB: h.db, JWT_SECRET: 'test-secret' });
}

async function push(
  app: App, h: Harness, userId: string, deviceId: string, ledgerId: string,
  entityType: string, syncId: string, payload: Record<string, unknown>, action = 'upsert',
) {
  const res = await req(app, h, userId, '/api/v1/sync/push', {
    method: 'POST',
    headers: { 'X-Device-ID': deviceId },
    body: JSON.stringify({
      device_id: deviceId,
      changes: [{
        ledger_id: ledgerId, entity_type: entityType, entity_sync_id: syncId,
        action, payload, updated_at: new Date().toISOString(),
      }],
    }),
  });
  expect(res.status).toBe(200);
  return await res.json() as Record<string, unknown>;
}

let h: Harness;
let app: App;
let selfCallReal: ReturnType<typeof bindSelfCall>;

beforeEach(() => {
  h = makeHarness();
  registerUser(h, 'u1', 'owner@example.com');
  registerUser(h, 'u2', 'editor@example.com');
  registerDevice(h, 'u1', 'dev-u1');
  registerDevice(h, 'u2', 'dev-u2');
  setPrimaryCurrency(h, 'u1', 'CNY');
  setPrimaryCurrency(h, 'u2', 'CNY');
  app = buildApp(h.db);
  selfCallReal = bindSelfCall(h, setSelfCall);
});

afterEach(() => {
  snapshotCache.clear();
  setSelfCall(selfCallReal);
  h.sqlite.close();
});

function accountRow(userId: string, syncId: string): Record<string, unknown> {
  return h.sqlite.prepare(
    'SELECT * FROM user_account_projection WHERE user_id = ? AND sync_id = ?'
  ).get(userId, syncId) as Record<string, unknown>;
}

function insertRate(userId: string, syncId: string, base: string, quote: string, rate: string) {
  insertRow(h.sqlite, 'user_exchange_rate_projection', {
    user_id: userId, sync_id: syncId, base_currency: base, quote_currency: quote, rate, updated_at: '2026-01-01T00:00:00Z',
  });
}

describe('账户 excludeFromTotal 与统一账户体系（#180）', () => {
  it('sync push/merge 保留 excludeFromTotal，pull/snapshot/rebuild 全链路透传', async () => {
    createLedger(h, 'u1', 'led-1', 'L1', '账本');
    await push(app, h, 'u1', 'dev-u1', 'L1', 'ledger', 'L1', { syncId: 'L1', ledgerName: '账本', currency: 'CNY' });
    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-1', {
      syncId: 'acc-1', name: '个税', type: 'deposit', currency: 'CNY', excludeFromTotal: true,
    });
    expect(Number(accountRow('u1', 'acc-1').exclude_from_total)).toBe(1);

    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-1', { syncId: 'acc-1', name: '个税改名' });
    expect(accountRow('u1', 'acc-1').name).toBe('个税改名');
    expect(Number(accountRow('u1', 'acc-1').exclude_from_total)).toBe(1);

    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-1', { syncId: 'acc-1', excludeFromTotal: false });
    expect(Number(accountRow('u1', 'acc-1').exclude_from_total)).toBe(0);

    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-2', {
      syncId: 'acc-2', name: '现金', type: 'cash', currency: 'CNY',
    });
    expect(Number(accountRow('u1', 'acc-2').exclude_from_total)).toBe(0);

    // pull 透传原始 payload
    const pull = await req(app, h, 'u1', '/api/v1/sync/pull?since=0');
    expect(pull.status).toBe(200);
    const pullBody = await pull.json() as { changes: Array<{ entity_sync_id: string; payload: Record<string, unknown> }> };
    expect(pullBody.changes.find((c) => c.entity_sync_id === 'acc-1')).toBeDefined();

    // full snapshot 显式输出 excludeFromTotal
    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-ex', {
      syncId: 'acc-ex', name: '三年定存', type: 'deposit', currency: 'CNY', initialBalance: 50000, excludeFromTotal: true,
    });
    const full = await req(app, h, 'u1', '/api/v1/sync/full?ledger_id=L1');
    expect(full.status).toBe(200);
    const fullBody = await full.json() as { snapshot: { payload: { content: string } } };
    const snap = JSON.parse(fullBody.snapshot.payload.content) as { accounts: Array<Record<string, unknown>> };
    const byId = Object.fromEntries(snap.accounts.map((a) => [a.syncId, a]));
    expect(byId['acc-ex'].excludeFromTotal).toBe(true);
    expect(byId['acc-ex'].type).toBe('deposit');

    // rebuild_from_snapshot 保留 exclude_from_total
    h.sqlite.prepare("DELETE FROM user_account_projection WHERE user_id = 'u1'").run();
    await rebuildProjectionFromSnapshot(h.db, { ledgerId: 'led-1', userId: 'u1', snapshot: snap, sourceChangeId: 99 });
    expect(Number(accountRow('u1', 'acc-ex').exclude_from_total)).toBe(1);
    expect(accountRow('u1', 'acc-ex').account_type).toBe('deposit');
  });

  it('pre-0029 快照 rebuild 缺键保留既有 exclude_from_total，snake_case 兼容', async () => {
    createLedger(h, 'u1', 'led-1', 'L1', '账本');
    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-keep', {
      syncId: 'acc-keep', name: '老不计入户', type: 'deposit', currency: 'CNY', initialBalance: 1000, excludeFromTotal: true,
    });
    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-false', {
      syncId: 'acc-false', name: '显式重置户', type: 'cash', currency: 'CNY', initialBalance: 500, excludeFromTotal: true,
    });
    const legacySnapshot = {
      ledgerName: '账本', currency: 'CNY', items: [],
      accounts: [
        { syncId: 'acc-keep', name: '老不计入户(备份)', type: 'deposit', currency: 'CNY', initialBalance: 1000 },
        { syncId: 'acc-false', name: '显式重置户', type: 'cash', currency: 'CNY', initialBalance: 500, excludeFromTotal: false },
        { syncId: 'acc-new', name: '备份新户', type: 'cash', currency: 'CNY', initialBalance: 200 },
        { syncId: 'acc-snake', name: '下划线键户', type: 'cash', currency: 'CNY', initialBalance: 300, exclude_from_total: true },
      ],
      categories: [], tags: [], budgets: [],
    };
    await rebuildProjectionFromSnapshot(h.db, { ledgerId: 'led-1', userId: 'u1', snapshot: legacySnapshot, sourceChangeId: 123 });
    expect(Number(accountRow('u1', 'acc-keep').exclude_from_total)).toBe(1);
    expect(Number(accountRow('u1', 'acc-false').exclude_from_total)).toBe(0);
    expect(Number(accountRow('u1', 'acc-new').exclude_from_total)).toBe(0);
    expect(Number(accountRow('u1', 'acc-snake').exclude_from_total)).toBe(1);
  });

  it('web 创建/更新账户字段、币种归一、资产/负债跨方向切换守卫与读端点输出', async () => {
    createLedger(h, 'u1', 'led-1', 'L1', '主账本');
    const post = await req(app, h, 'u1', '/api/v1/write/ledgers/L1/accounts', {
      method: 'POST',
      body: JSON.stringify({
        base_change_id: 0, name: '招行定期', account_type: ' deposit ', currency: ' cny ',
        initial_balance: 10000, exclude_from_total: true,
      }),
    });
    expect(post.status).toBe(200);
    const depositId = (await post.json() as any).entity_id as string;
    expect(Number(accountRow('u1', depositId).exclude_from_total)).toBe(1);
    expect(accountRow('u1', depositId).account_type).toBe('deposit');
    expect(accountRow('u1', depositId).currency).toBe('CNY');

    const patchKeep = await req(app, h, 'u1', `/api/v1/write/ledgers/L1/accounts/${depositId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, note: '不可提前支取' }),
    });
    expect(patchKeep.status).toBe(200);
    expect(Number(accountRow('u1', depositId).exclude_from_total)).toBe(1);

    const patchOff = await req(app, h, 'u1', `/api/v1/write/ledgers/L1/accounts/${depositId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, exclude_from_total: false }),
    });
    expect(patchOff.status).toBe(200);
    expect(Number(accountRow('u1', depositId).exclude_from_total)).toBe(0);
    const latest = h.sqlite.prepare(
      "SELECT payload_json FROM sync_changes WHERE entity_type = 'account' AND entity_sync_id = ? ORDER BY change_id DESC LIMIT 1"
    ).get(depositId) as { payload_json: string };
    expect(JSON.parse(latest.payload_json).excludeFromTotal).toBe(false);

    const patchOn = await req(app, h, 'u1', `/api/v1/write/ledgers/L1/accounts/${depositId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, exclude_from_total: true }),
    });
    expect(patchOn.status).toBe(200);

    const bank = await req(app, h, 'u1', '/api/v1/write/ledgers/L1/accounts', {
      method: 'POST', body: JSON.stringify({ base_change_id: 0, name: '银行卡', account_type: 'bank_card', currency: 'CNY' }),
    });
    const bankId = (await bank.json() as any).entity_id;
    const bad = await req(app, h, 'u1', `/api/v1/write/ledgers/L1/accounts/${bankId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, account_type: 'credit_card' }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('cannot switch between asset and liability account types');
    const ok = await req(app, h, 'u1', `/api/v1/write/ledgers/L1/accounts/${bankId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, account_type: 'deposit' }),
    });
    expect(ok.status).toBe(200);

    const accounts = await req(app, h, 'u1', '/api/v1/read/ledgers/L1/accounts');
    const list = await accounts.json() as Array<Record<string, unknown>>;
    expect(list.find((a) => a.id === depositId)?.exclude_from_total).toBe(true);
    const ws = await req(app, h, 'u1', '/api/v1/read/workspace/accounts');
    const wsList = await ws.json() as Array<Record<string, unknown>>;
    expect(wsList.find((a) => a.id === depositId)?.exclude_from_total).toBe(true);
  });

  it('shared-resources 非 Owner 脱敏 initial_balance 且透传 hidden/exclude_from_total', async () => {
    createLedger(h, 'u1', 'shared-1', 'S1', '家庭账本');
    addMember(h, 'shared-1', 'u2', 'editor');
    for (const [sid, bal, hidden, excl] of [
      ['acc-normal', 88888, 0, 0],
      ['acc-hidden', 12345, 1, 0],
      ['acc-private', 500000, 0, 1],
    ] as const) {
      insertRow(h.sqlite, 'user_account_projection', {
        sync_id: sid, user_id: 'u1', name: sid, account_type: 'bank_card', currency: 'CNY',
        initial_balance: bal, hidden, exclude_from_total: excl,
      });
    }
    const ed = await req(app, h, 'u2', '/api/v1/ledgers/S1/shared-resources');
    expect(ed.status).toBe(200);
    const edBody = await ed.json() as { accounts: Array<Record<string, unknown>> };
    const byId = Object.fromEntries(edBody.accounts.map((a) => [a.sync_id, a]));
    expect(byId['acc-normal'].initial_balance).toBe(0);
    expect(byId['acc-hidden'].hidden).toBe(true);
    expect(byId['acc-private'].exclude_from_total).toBe(true);

    const ow = await req(app, h, 'u1', '/api/v1/ledgers/S1/shared-resources');
    const owBody = await ow.json() as { accounts: Array<Record<string, unknown>> };
    const owById = Object.fromEntries(owBody.accounts.map((a) => [a.sync_id, a]));
    expect(owById['acc-normal'].initial_balance).toBe(88888);
    expect(owById['acc-private'].initial_balance).toBe(500000);
  });

  it('sync/full 对非 Owner 脱敏 initialBalance 且不污染 snapshot 缓存', async () => {
    createLedger(h, 'u1', 'shared-1', 'S1', '家庭');
    addMember(h, 'shared-1', 'u2', 'editor');
    await push(app, h, 'u1', 'dev-u1', 'S1', 'ledger', 'S1', { syncId: 'S1', ledgerName: '家庭', currency: 'CNY' });
    await push(app, h, 'u1', 'dev-u1', 'S1', 'account', 'acc-secret', {
      syncId: 'acc-secret', name: '私房存款', type: 'deposit', currency: 'CNY',
      initialBalance: 123456, excludeFromTotal: true,
    });
    await push(app, h, 'u1', 'dev-u1', 'S1', 'account', 'acc-shared', {
      syncId: 'acc-shared', name: '家用卡', type: 'bank_card', currency: 'CNY', initialBalance: 8888,
    });
    await push(app, h, 'u1', 'dev-u1', 'S1', 'transaction', 'tx-1', {
      syncId: 'tx-1', type: 'expense', amount: 50, accountId: 'acc-shared', happenedAt: '2026-03-01T00:00:00+00:00',
    });

    async function fetchAccounts(userId: string) {
      const res = await req(app, h, userId, '/api/v1/sync/full?ledger_id=S1');
      expect(res.status).toBe(200);
      const body = await res.json() as { snapshot: { payload: { content: string } } };
      const snap = JSON.parse(body.snapshot.payload.content) as { accounts: Array<Record<string, unknown>> };
      return Object.fromEntries(snap.accounts.map((a) => [a.syncId, a]));
    }
    snapshotCache.clear();
    const edFirst = await fetchAccounts('u2');
    expect(edFirst['acc-secret'].initialBalance).toBe(0);
    expect(edFirst['acc-secret'].excludeFromTotal).toBe(true);
    const owAfterEd = await fetchAccounts('u1');
    expect(owAfterEd['acc-secret'].initialBalance).toBe(123456);

    snapshotCache.clear();
    const owFirst = await fetchAccounts('u1');
    expect(owFirst['acc-secret'].initialBalance).toBe(123456);
    const edSecond = await fetchAccounts('u2');
    expect(edSecond['acc-secret'].initialBalance).toBe(0);
    const owThird = await fetchAccounts('u1');
    expect(owThird['acc-secret'].initialBalance).toBe(123456);
  });

  it('workspace accounts/net-worth 排除加入的共享账本，跳过 exclude 账户，loan 溢缴计资产', async () => {
    createLedger(h, 'u1', 'led-1', 'L1', '账本');
    createLedger(h, 'u2', 'led-2', 'E1', '个人');
    addMember(h, 'led-1', 'u2', 'editor');

    await push(app, h, 'u2', 'dev-u2', 'E1', 'account', 'acc-collide', {
      syncId: 'acc-collide', name: '个人卡', type: 'bank_card', currency: 'CNY', initialBalance: 2000,
    });
    await push(app, h, 'u2', 'dev-u2', 'E1', 'transaction', 'tx-ed-1', {
      syncId: 'tx-ed-1', type: 'expense', amount: 100, accountId: 'acc-collide', happenedAt: '2026-02-15T00:00:00+00:00',
    });
    await push(app, h, 'u1', 'dev-u1', 'L1', 'account', 'acc-collide', {
      syncId: 'acc-collide', name: '家庭卡', type: 'bank_card', currency: 'USD', initialBalance: 100,
    });
    await push(app, h, 'u1', 'dev-u1', 'L1', 'transaction', 'tx-shared', {
      syncId: 'tx-shared', type: 'expense', amount: 900, accountId: 'acc-collide', happenedAt: '2026-02-10T00:00:00+00:00',
    });

    const ws = await req(app, h, 'u2', '/api/v1/read/workspace/accounts');
    const wsRows = await ws.json() as Array<Record<string, unknown>>;
    const edAcc = wsRows.find((a) => a.id === 'acc-collide')!;
    expect(edAcc.balance).toBe(1900);
    expect(edAcc.tx_count).toBe(1);

    const nwh = await req(app, h, 'u2', '/api/v1/read/workspace/net-worth-history');
    const nwhBody = await nwh.json() as { series: Array<{ bucket: string; net_worth: number }> };
    const byBucket = Object.fromEntries(nwhBody.series.map((s) => [s.bucket, s.net_worth]));
    expect(byBucket['2026-02']).toBe(1900);

    for (const [sid, atype, bal, excluded] of [
      ['acc-bank', 'bank_card', 10000, 0],
      ['acc-cc', 'credit_card', -1000, 0],
      ['acc-loan', 'loan', -500, 0],
      ['acc-tax', 'cash', 5000, 1],
      ['acc-ex-loan', 'loan', -3000, 1],
    ] as const) {
      await push(app, h, 'u2', 'dev-u2', 'E1', 'account', sid, {
        syncId: sid, name: sid, type: atype, currency: 'CNY', initialBalance: bal, excludeFromTotal: !!excluded,
      });
    }
    await push(app, h, 'u2', 'dev-u2', 'E1', 'transaction', 'tx-nw-1', {
      syncId: 'tx-nw-1', type: 'transfer', amount: 300, fromAccountId: 'acc-bank', toAccountId: 'acc-tax',
      happenedAt: '2026-01-15T00:00:00+00:00',
    });
    const nwh2 = await req(app, h, 'u2', '/api/v1/read/workspace/net-worth-history');
    const nwh2Body = await nwh2.json() as { series: Array<{ bucket: string; assets: number; liabilities: number; net_worth: number }> };
    const last = nwh2Body.series[nwh2Body.series.length - 1];
    expect(last.assets).toBe(11600);
    expect(last.liabilities).toBe(-1500);
    expect(last.net_worth).toBe(10100);
  });

  it('共享账本写交易拒绝非 Owner 传入外部账户/分类 ID', async () => {
    createLedger(h, 'u1', 'shared-1', 'S1', '家庭账本');
    createLedger(h, 'u2', 'ed-1', 'EP', '编辑者个人');
    addMember(h, 'shared-1', 'u2', 'editor');
    await push(app, h, 'u1', 'dev-u1', 'S1', 'account', 'ow-acc-1', {
      syncId: 'ow-acc-1', name: '家用卡', type: 'bank_card', currency: 'CNY',
    });
    await push(app, h, 'u1', 'dev-u1', 'S1', 'category', 'ow-cat-1', {
      syncId: 'ow-cat-1', name: '买菜', kind: 'expense',
    });
    await push(app, h, 'u2', 'dev-u2', 'EP', 'account', 'ed-acc-priv', {
      syncId: 'ed-acc-priv', name: '私卡', type: 'bank_card', currency: 'CNY',
    });
    await push(app, h, 'u2', 'dev-u2', 'EP', 'category', 'ed-cat-priv', {
      syncId: 'ed-cat-priv', name: '私分类', kind: 'expense',
    });

    const base = { base_change_id: 0, tx_type: 'expense', amount: 35, happened_at: '2026-04-01T00:00:00+00:00' };
    const badAcc = await req(app, h, 'u2', '/api/v1/write/ledgers/S1/transactions', {
      method: 'POST', body: JSON.stringify({ ...base, account_id: 'ed-acc-priv' }),
    });
    expect(badAcc.status).toBe(400);
    const badCat = await req(app, h, 'u2', '/api/v1/write/ledgers/S1/transactions', {
      method: 'POST', body: JSON.stringify({ ...base, account_id: 'ow-acc-1', category_id: 'ed-cat-priv' }),
    });
    expect(badCat.status).toBe(400);
    const okRes = await req(app, h, 'u2', '/api/v1/write/ledgers/S1/transactions', {
      method: 'POST', body: JSON.stringify({ ...base, account_id: 'ow-acc-1', category_id: 'ow-cat-1' }),
    });
    expect(okRes.status).toBe(200);
    const txId = (await okRes.json() as any).entity_id as string;
    const badPatch = await req(app, h, 'u2', `/api/v1/write/ledgers/S1/transactions/${txId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, account_id: 'ed-acc-priv' }),
    });
    expect(badPatch.status).toBe(400);
    const okPatch = await req(app, h, 'u2', `/api/v1/write/ledgers/S1/transactions/${txId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, note: '合法更新' }),
    });
    expect(okPatch.status).toBe(200);
  });

  it('MCP 账户/余额/净值/共享隐私/币种归一/reconcile 权限', async () => {
    createLedger(h, 'u1', 'led-1', 'L1', '个人总账');
    createLedger(h, 'u2', 'led-2', 'E1', '编辑者个人账本');
    addMember(h, 'led-1', 'u2', 'editor');
    const owner = mcpCtx(h, 'u1');
    const editor = mcpCtx(h, 'u2');

    const dep = asObj<{ status: string; sync_ids: string[] }>(await capabilities.manageAccount(owner, {
      action: 'create', ledger_id: 'L1',
      data: { name: '专属定存', account_type: 'deposit', currency: ' usd ', initial_balance: 5000, exclude_from_total: true },
    }));
    expect(dep.status).toBe('completed');
    const depId = dep.sync_ids[0];
    expect(accountRow('u1', depId).currency).toBe('USD');
    const renamed = asObj<{ status: string }>(await capabilities.manageAccount(owner, {
      action: 'update', ledger_id: 'L1', account_id: depId, data: { name: '专属三年定存' },
    }));
    expect(renamed.status).toBe('completed');
    expect(Number(accountRow('u1', depId).exclude_from_total)).toBe(1);

    for (const [name, atype, bal, excl] of [
      ['主银行卡', 'bank_card', 10000, false],
      ['招行信用卡', 'credit_card', -1000, false],
      ['结清溢缴贷', 'loan', 200, false],
      ['排除负债户', 'loan', -4000, true],
    ] as const) {
      const res = asObj<{ status: string }>(await capabilities.manageAccount(owner, {
        action: 'create', ledger_id: 'L1',
        data: { name, account_type: atype, currency: 'CNY', initial_balance: bal, exclude_from_total: excl },
      }));
      expect(res.status).toBe('completed');
    }

    const ownerList = toPlainJson(await rt.listAccounts(owner, { ledger_id: 'L1' })) as Array<Record<string, any>>;
    const depListed = ownerList.find((a) => a.id === depId)!;
    expect(depListed.exclude_from_total).toBe(true);
    expect(depListed.initial_balance).toBe(5000);

    const balances = asObj<{ accounts: Array<Record<string, unknown>>; totals_by_currency: Record<string, any> }>(
      await capabilities.getAccountBalances(owner),
    );
    const slot = balances.accounts.find((a) => a.account_id === depId)!;
    expect(slot.balance).toBe(5000);
    expect(slot.exclude_from_total).toBe(true);
    expect(balances.totals_by_currency.USD).toBeUndefined();
    expect(balances.totals_by_currency.CNY.assets).toBe(10200);
    expect(balances.totals_by_currency.CNY.liabilities).toBe(1000);
    expect(balances.totals_by_currency.CNY.net_worth).toBe(9200);

    const edAcc = await capabilities.manageAccount(editor, {
      action: 'create', ledger_id: 'E1',
      data: { name: '编辑者现金', account_type: 'cash', currency: 'CNY', initial_balance: 500 },
    });
    const edAccId = (edAcc as any).sync_ids[0];
    const edRead = toPlainJson(await rt.listAccounts(editor, { ledger_id: 'L1' })) as Array<Record<string, any>>;
    expect(edRead.map((a) => a.name).sort()).toEqual(['主银行卡', '招行信用卡', '结清溢缴贷'].sort());
    expect(edRead.every((a) => a.initial_balance === 0)).toBe(true);
    for (const scope of ['personal', 'visible']) {
      const bal = asObj<{ accounts: Array<{ account_id: string }> }>(
        await capabilities.getAccountBalances(editor, { scope }),
      );
      expect(bal.accounts.map((a) => a.account_id)).toEqual([edAccId]);
    }
    await expect(capabilities.getAccountBalances(editor, { ledger_id: 'L1' })).rejects.toThrow('Insufficient ledger role');
    await expect(capabilities.getNetWorthHistory(editor, { ledger_id: 'L1' })).rejects.toThrow('Insufficient ledger role');
    const ownNormal = ownerList.find((a) => a.name === '主银行卡')!;
    await expect(workflows.reconcileAccount(editor, {
      ledger_id: 'L1', account_id: String(ownNormal.id), at: '2026-12-31', actual_balance: 10000,
    })).rejects.toThrow('Insufficient ledger role');
    const rec = asObj<{ reconciled: boolean }>(await workflows.reconcileAccount(owner, {
      ledger_id: 'L1', account_id: String(ownNormal.id), at: '2026-12-31', actual_balance: 10000,
    }));
    expect(rec.reconciled).toBe(true);

    const edChanges = toPlainJson(await capabilities.listChanges(editor, { ledger_id: 'L1' })) as Record<string, any>;
    const edAcctChanges = (edChanges.items as Array<Record<string, any>>).filter((c) => c.entity_type === 'account');
    expect(edAcctChanges.length).toBeGreaterThanOrEqual(4);
    for (const c of edAcctChanges) expect(c.payload.initialBalance).toBe(0);
    const owChanges = toPlainJson(await capabilities.listChanges(owner, { ledger_id: 'L1' })) as Record<string, any>;
    const owPayload = (owChanges.items as Array<Record<string, any>>).find((c) => c.sync_id === depId)!.payload;
    expect(owPayload.initialBalance).toBe(5000);
  });

  it('AI 账本上下文对共享 Editor 过滤 exclude_from_total，Owner 保留', async () => {
    createLedger(h, 'u1', 'shared-1', 'S1', '家庭');
    addMember(h, 'shared-1', 'u2', 'editor');
    for (const [sid, name, hidden, excl] of [
      ['acc-ai-normal', '家用卡', 0, 0],
      ['acc-ai-hidden', '旧卡', 1, 0],
      ['acc-ai-private', '私人基金', 0, 1],
    ] as const) {
      insertRow(h.sqlite, 'user_account_projection', {
        sync_id: sid, user_id: 'u1', name, account_type: 'bank_card', currency: 'CNY',
        hidden, exclude_from_total: excl,
      });
    }
    const ed = await loadLedgerContext(h.db, 'u2', 'S1');
    expect(ed.accounts.map(([n]) => n)).toEqual(['家用卡']);
    const ow = await loadLedgerContext(h.db, 'u1', 'S1');
    expect(ow.accounts.map(([n]) => n).sort()).toEqual(['家用卡', '私人基金'].sort());
    const owAll = await loadLedgerContext(h.db, 'u1', undefined);
    expect(owAll.accounts.map(([n]) => n).sort()).toEqual(['家用卡', '私人基金'].sort());
  });

  it('币种归一：legacy 小写/带空格币种在 MCP 余额和净值历史按大写口径聚合', async () => {
    createLedger(h, 'u1', 'led-1', 'L1', '账本');
    insertRate('u1', 'rate-eur', 'CNY', 'EUR', '8.0');
    insertRow(h.sqlite, 'user_account_projection', {
      sync_id: 'acc-legacy-eur', user_id: 'u1', name: '老欧元户', account_type: 'cash',
      currency: ' eur ', initial_balance: 50, source_change_id: 10,
    });
    const owner = mcpCtx(h, 'u1');
    const balances = asObj<{ accounts: Array<Record<string, unknown>>; totals_by_currency: Record<string, any> }>(
      await capabilities.getAccountBalances(owner),
    );
    expect(Object.keys(balances.totals_by_currency)).toEqual(['EUR']);
    expect(balances.totals_by_currency.EUR.net_worth).toBe(50);
    expect(balances.accounts.every((a) => a.currency === 'EUR')).toBe(true);
    const hist = asObj<{ currency: string; conversion_complete: boolean; series: Array<{ net_worth: number }>; series_by_currency: Array<{ by_currency: Record<string, unknown> }> }>(
      await capabilities.getNetWorthHistory(owner, { base_currency: ' cny ' }),
    );
    expect(hist.currency).toBe('CNY');
    expect(hist.conversion_complete).toBe(true);
    expect(hist.series[hist.series.length - 1].net_worth).toBe(400);
    expect(Object.keys(hist.series_by_currency[hist.series_by_currency.length - 1].by_currency)).toEqual(['EUR']);
  });
});
