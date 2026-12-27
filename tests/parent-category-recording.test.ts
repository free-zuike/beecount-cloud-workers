import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';
import readRouter from '../src/routes/read';
import workspaceRouter from '../src/routes/workspace';
import writeRouter from '../src/routes/write';
import { analyzeTransactions } from '../src/mcp/analysis-tools';
import { getAnalyticsSummary, listTransactions } from '../src/mcp/tools/read-tools';
import type { McpContext } from '../src/mcp/types';
import { loadLedgerContext } from '../src/routes/ai';
import { buildParseTxTextMessages } from '../src/services/ai/prompts';
import { toPlainJson } from '../src/lib/py-repr';

// 移植上游 tests/test_parent_category_recording.py（#157：父分类支持直接记账 + 层级统计）：
// 1. /read/workspace/analytics 一级归并（direct_total / direct_tx_count / sub_categories）
//    + 年度 anomaly_months 按一级分类归因 + 同名收支分类不混计 tx_count
// 2. /read/workspace/transactions & transactions.csv：默认 include_children 展开父+子，
//    direct_only / include_children=false 仅命中父分类直挂；共享账本按账本 Owner（而非 caller）
//    的分类树展开
// 3. /read/workspace/attachments：父分类展开 + direct_only
// 4. /sync/push L2→L1 升级时清空 parentSyncId / parentName（落 NULL）
// 5. AI 上下文：保留有二级子分类的一级父分类，并在 prompt 中结构化展示父子层级
// 6. MCP list_transactions / analyze_transactions / get_analytics_summary 层级口径
const OWNER = 'user-owner';
const EDITOR = 'user-editor';

let sqlite: DatabaseSync;
let db: D1Database;
let currentUser = OWNER;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;
let txSeq = 0;

type Json = Record<string, any>;

async function push(ledgerId: string, entityType: string, syncId: string, payload: Record<string, unknown>) {
  return pushAt(ledgerId, entityType, syncId, payload, new Date().toISOString());
}

async function pushAt(ledgerId: string, entityType: string, syncId: string, payload: Record<string, unknown>, updatedAt: string) {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: `d-${currentUser}`,
      changes: [{
        ledger_id: ledgerId, entity_type: entityType, entity_sync_id: syncId,
        action: 'upsert', updated_at: updatedAt, payload,
      }],
    }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return await res.json() as Json;
}

// 对齐上游 _seed_hierarchy_ledger：支出父分类「餐饮」+ 2 个二级（外卖、咖啡）、无子分类的「交通」、
// 同名的支出/收入分类「其他」（验证收支不混计）
async function seedHierarchyLedger(ledgerId = 'lg1') {
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES (?, ?, ?, '测试账本', 'CNY', 1, '2025-01-01T00:00:00Z')")
    .run(`${ledgerId}-i`, OWNER, ledgerId);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?, ?, 'owner', '2025-01-01T00:00:00Z')").run(`${ledgerId}-i`, OWNER);
  await push(ledgerId, 'ledger', ledgerId, { syncId: ledgerId, ledgerName: '测试账本', currency: 'CNY' });
  await push(ledgerId, 'category', 'cat_food', { syncId: 'cat_food', name: '餐饮', kind: 'expense', level: 1, sortOrder: 1 });
  await push(ledgerId, 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 2, parentSyncId: 'cat_food', parentName: '餐饮', sortOrder: 2 });
  await push(ledgerId, 'category', 'cat_coffee', { syncId: 'cat_coffee', name: '咖啡', kind: 'expense', level: 2, parentSyncId: 'cat_food', parentName: '餐饮', sortOrder: 3 });
  await push(ledgerId, 'category', 'cat_transit', { syncId: 'cat_transit', name: '交通', kind: 'expense', level: 1, sortOrder: 4 });
  await push(ledgerId, 'category', 'cat_other_exp', { syncId: 'cat_other_exp', name: '其他', kind: 'expense', level: 1, sortOrder: 5 });
  await push(ledgerId, 'category', 'cat_other_inc', { syncId: 'cat_other_inc', name: '其他', kind: 'income', level: 1, sortOrder: 6 });
}

async function pushTx(
  syncId: string, categoryId: string, categoryName: string, txType: string, amount: number, happenedAt: string,
  extra: Record<string, unknown> = {},
) {
  // updated_at 严格递增，保证同设备连续写入逐条落投影
  const updatedAt = new Date(Date.UTC(2026, 5, 20, 0, 0, 0, txSeq++ * 1000)).toISOString();
  return pushAt('lg1', 'transaction', syncId, {
    syncId, type: txType, amount, categoryId, categoryName, happenedAt, ...extra,
  }, updatedAt);
}

async function web(method: string, path: string, body?: Record<string, unknown>) {
  return app.request(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  }, { DB: db, JWT_SECRET: 'x' });
}

async function readJson(path: string): Promise<{ status: number; body: Json }> {
  const res = await web('GET', path);
  return { status: res.status, body: await res.json() as Json };
}

async function readCsv(path: string): Promise<string> {
  const res = await web('GET', path);
  expect(res.status).toBe(200);
  return await res.text();
}

function mcpCtxFor(userId: string): McpContext {
  return { db, userId, jwtSecret: 'x', baseUrl: 'https://beecount.test' } as unknown as McpContext;
}

const categoryRow = (syncId: string) => sqlite.prepare(
  'SELECT name, level, parent_name, parent_sync_id FROM user_category_projection WHERE user_id = ? AND sync_id = ?',
).get(OWNER, syncId) as { name: string; level: number; parent_name: string | null; parent_sync_id: string | null };

const itemIds = async (path: string): Promise<string[]> => {
  const res = await readJson(path);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.items as Json[]).map((item) => item.id);
};

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  txSeq = 0;
  currentUser = OWNER;
  for (const [id, email] of [[OWNER, 'owner@x.com'], [EDITOR, 'editor@x.com']]) {
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(id, email, 'x');
    sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES (?, ?, 'app', 'ios', '4.1.0', '2025-01-01T00:00:00Z')").run(`d-${id}`, id);
  }
  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', currentUser);
    c.set('scopes', ['app_write', 'web_read', 'web_write']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/read', readRouter);
  app.route('/api/v1/read/workspace', workspaceRouter);
  app.route('/api/v1', workspaceRouter);
  app.route('/api/v1/write', writeRouter);
});

afterEach(() => sqlite.close());

describe('父分类直接记账与层级统计（移植上游 test_parent_category_recording.py，#157）', () => {
  it('workspace/analytics 一级归并：L2 并入 L1，带 direct_total / direct_tx_count / sub_categories', async () => {
    await seedHierarchyLedger();

    // 直接记在父分类「餐饮」100 + 外卖 60 + 咖啡 40 + 交通 50 + 其他(支出) 20 + 其他(收入) 300
    await pushTx('tx_food_direct', 'cat_food', '餐饮', 'expense', 100, '2026-06-10T08:00:00+00:00', { categoryKind: 'expense' });
    await pushTx('tx_delivery', 'cat_delivery', '外卖', 'expense', 60, '2026-06-11T08:00:00+00:00', { categoryKind: 'expense' });
    await pushTx('tx_coffee', 'cat_coffee', '咖啡', 'expense', 40, '2026-06-12T08:00:00+00:00', { categoryKind: 'expense' });
    await pushTx('tx_transit', 'cat_transit', '交通', 'expense', 50, '2026-06-13T08:00:00+00:00', { categoryKind: 'expense' });
    await pushTx('tx_other_exp', 'cat_other_exp', '其他', 'expense', 20, '2026-06-14T08:00:00+00:00', { categoryKind: 'expense' });
    await pushTx('tx_other_inc', 'cat_other_inc', '其他', 'income', 300, '2026-06-15T08:00:00+00:00', { categoryKind: 'income' });

    const r = await readJson('/api/v1/read/workspace/analytics?ledger_id=lg1&scope=month&period=2026-06&metric=expense');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ranks = r.body.category_ranks as Json[];
    expect(ranks.map((row) => row.category_name)).toEqual(['餐饮', '交通', '其他']);

    const food = ranks[0];
    expect(food.category_id).toBe('cat_food');
    expect(food.total).toBe(200);
    expect(food.tx_count).toBe(3);
    expect(food.direct_total).toBe(100);
    expect(food.direct_tx_count).toBe(1);
    expect(food.sub_categories.map((sub: Json) => sub.category_name)).toEqual(['外卖', '咖啡']);
    expect(food.sub_categories[0].category_id).toBe('cat_delivery');
    expect(food.sub_categories[0].total).toBe(60);
    expect(food.sub_categories[1].total).toBe(40);

    // 同名收入不污染支出「其他」的 tx_count
    const otherExp = ranks[2];
    expect(otherExp.category_id).toBe('cat_other_exp');
    expect(otherExp.total).toBe(20);
    expect(otherExp.tx_count).toBe(1);

    // 收入维度独立返回
    const rInc = await readJson('/api/v1/read/workspace/analytics?ledger_id=lg1&scope=month&period=2026-06&metric=income');
    expect(rInc.status).toBe(200);
    const incRanks = rInc.body.category_ranks as Json[];
    expect(incRanks).toHaveLength(1);
    expect(incRanks[0].category_id).toBe('cat_other_inc');
    expect(incRanks[0].tx_count).toBe(1);
    expect(incRanks[0].total).toBe(300);
  });

  it('年度 anomaly_months 归因到一级分类（含子分类金额）', async () => {
    await seedHierarchyLedger();

    // 1~3 月正常月：餐饮直挂 50 + 外卖 50 = 100
    for (const month of ['01', '02', '03']) {
      await pushTx(`tx_m${month}_d`, 'cat_food', '餐饮', 'expense', 50, `2026-${month}-10T08:00:00+00:00`, { categoryKind: 'expense' });
      await pushTx(`tx_m${month}_s`, 'cat_delivery', '外卖', 'expense', 50, `2026-${month}-11T08:00:00+00:00`, { categoryKind: 'expense' });
    }
    // 4 月异常月：餐饮直挂 300 + 外卖 400 + 咖啡 200 = 900（应整体归因到一级分类「餐饮」）
    for (const [sid, cid, cname, amt] of [
      ['tx_m04_d', 'cat_food', '餐饮', 300],
      ['tx_m04_s1', 'cat_delivery', '外卖', 400],
      ['tx_m04_s2', 'cat_coffee', '咖啡', 200],
    ] as Array<[string, string, string, number]>) {
      await pushTx(sid, cid, cname, 'expense', amt, '2026-04-10T08:00:00+00:00', { categoryKind: 'expense' });
    }

    const r = await readJson('/api/v1/read/workspace/analytics?ledger_id=lg1&scope=year&period=2026&metric=expense');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const anomalies = r.body.anomaly_months as Json[];
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0].bucket).toBe('2026-04');
    const topAttr = anomalies[0].top_attributions[0];
    expect(topAttr.category_name).toBe('餐饮');
    expect(topAttr.amount).toBe(900);
  });

  it('transactions / CSV：子分类展开、direct_only、共享账本按 Owner 分类树过滤', async () => {
    await seedHierarchyLedger('lg_shared');
    const pushShared = async (syncId: string, categoryId: string, categoryName: string, amount: number, day: string, note: string) => {
      const updatedAt = new Date(Date.UTC(2026, 5, 20, 0, 0, 0, txSeq++ * 1000)).toISOString();
      await pushAt('lg_shared', 'transaction', syncId, {
        syncId, type: 'expense', amount, categoryId, categoryName, categoryKind: 'expense', note,
        happenedAt: `2026-06-${day}T08:00:00+00:00`,
      }, updatedAt);
    };
    await pushShared('tx_p', 'cat_food', '餐饮', 80, '10', '父分类直挂');
    await pushShared('tx_c', 'cat_delivery', '外卖', 35, '11', '二级外卖');
    await pushShared('tx_other', 'cat_transit', '交通', 15, '12', '地铁');

    // Editor 名下存在同名分类，且历史流水缺失 category_sync_id
    currentUser = EDITOR;
    const ledgerRes = await web('POST', '/api/v1/write/ledgers', { ledger_id: 'lg_private', ledger_name: '个人账本', currency: 'CNY' });
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200);
    const categoryRes = await web('POST', '/api/v1/write/ledgers/lg_private/categories', { base_change_id: 0, name: '餐饮', kind: 'expense' });
    expect(categoryRes.status, await categoryRes.clone().text()).toBe(200);
    const editorCategoryId = (await categoryRes.json() as Json).entity_id as string;
    const txRes = await web('POST', '/api/v1/write/ledgers/lg_private/transactions', {
      base_change_id: 0, tx_type: 'expense', amount: 10, category_id: editorCategoryId,
      note: '其他Owner的历史交易', happened_at: '2026-06-12T08:00:00+00:00',
    });
    expect(txRes.status, await txRes.clone().text()).toBe(200);
    const privateSyncId = (await txRes.json() as Json).entity_id as string;
    // 仅提交分类 ID 时，流水显示名称从同一 Owner 的分类树读取
    const privateRead = await readJson('/api/v1/read/workspace/transactions?ledger_id=lg_private');
    expect(privateRead.status).toBe(200);
    expect((privateRead.body.items as Json[])[0].category_name).toBe('餐饮');

    // 把 editor 加入 lg_shared；两条历史流水缺 category_sync_id（仅名称）
    sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg_shared-i', ?, 'editor', '2025-01-02T00:00:00Z')").run(EDITOR);
    sqlite.prepare('UPDATE read_tx_projection SET category_sync_id = NULL WHERE sync_id = ?').run('tx_c');
    sqlite.prepare("UPDATE read_tx_projection SET category_sync_id = NULL, category_name = '餐饮', category_kind = 'expense' WHERE sync_id = ?").run(privateSyncId);

    // 1. Owner 默认 include_children=true 查父分类 → 命中父 + 子
    currentUser = OWNER;
    expect(new Set(await itemIds('/api/v1/read/workspace/transactions?ledger_id=lg_shared&category_sync_id=cat_food')))
      .toEqual(new Set(['tx_p', 'tx_c']));
    // 2. Owner direct_only=true → 仅命中父分类直挂
    expect(await itemIds('/api/v1/read/workspace/transactions?ledger_id=lg_shared&category_sync_id=cat_food&direct_only=true'))
      .toEqual(['tx_p']);

    // 3. Editor 查共享账本父分类 → 按 Owner 分类树展开（即使 Editor 自己无分类）
    currentUser = EDITOR;
    expect(new Set(await itemIds('/api/v1/read/workspace/transactions?ledger_id=lg_shared&category_sync_id=cat_food')))
      .toEqual(new Set(['tx_p', 'tx_c']));
    expect(new Set(await itemIds('/api/v1/read/workspace/transactions?category_sync_id=cat_food')))
      .toEqual(new Set(['tx_p', 'tx_c']));
    const csvEditor = await readCsv('/api/v1/read/workspace/transactions.csv?category_sync_id=cat_food');
    expect(csvEditor).toContain('餐饮,外卖,');
    expect(csvEditor).not.toContain('其他Owner的历史交易');
    expect(await itemIds('/api/v1/read/workspace/transactions?ledger_id=lg_shared&category_sync_id=cat_food&include_children=false'))
      .toEqual(['tx_p']);

    // 4. CSV 导出同步遵守 include_children / direct_only
    currentUser = OWNER;
    const csvAll = await readCsv('/api/v1/read/workspace/transactions.csv?ledger_id=lg_shared&category_sync_id=cat_food&lang=zh-CN');
    expect(csvAll).toContain('父分类直挂');
    expect(csvAll).toContain('二级外卖');
    expect(csvAll).not.toContain('地铁');
    const csvDirect = await readCsv('/api/v1/read/workspace/transactions.csv?ledger_id=lg_shared&category_sync_id=cat_food&direct_only=true&lang=zh-CN');
    expect(csvDirect).toContain('父分类直挂');
    expect(csvDirect).not.toContain('二级外卖');
  });

  it('sync push：L2 → L1 升级时清空 parentSyncId / parentName', async () => {
    await seedHierarchyLedger();
    expect(categoryRow('cat_delivery')).toMatchObject({ level: 2, parent_sync_id: 'cat_food', parent_name: '餐饮' });

    // 将二级分类 cat_delivery 升级为一级分类，不带 parentSyncId/parentName
    await push('lg1', 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 1 });

    const row = categoryRow('cat_delivery');
    expect(row.level).toBe(1);
    expect(row.parent_sync_id).toBeNull();
    expect(row.parent_name).toBeNull();
  });

  it('AI 上下文保留有子分类的一级父分类，并在 prompt 中结构化展示层级', async () => {
    await seedHierarchyLedger();
    const ctx = await loadLedgerContext(db, OWNER, 'lg1');
    expect(ctx.categories).toEqual(expect.arrayContaining(['餐饮', '外卖', '咖啡', '交通']));
    expect(ctx.ledgerCurrency).toBe('CNY');

    // 上游 _load_ledger_context_with_hierarchy 与 _load_ledger_context 返回同一份分类名列表
    const ctx2 = await loadLedgerContext(db, OWNER, 'lg1');
    expect(ctx2.categories).toEqual(ctx.categories);
    const messages = buildParseTxTextMessages({
      text: '吃饭花了 58',
      categories: ctx2.categories,
      categoryHierarchy: ctx2.categoryHierarchy,
      accounts: ctx.accounts,
      ledgerCurrency: ctx.ledgerCurrency,
      now: new Date('2026-06-15T00:00:00Z'),
      locale: 'zh',
    });
    const prompt = String(messages[0].content);
    expect(prompt).toContain('餐饮（子类: 外卖、咖啡）');
    expect(prompt).toContain('可直接选一级父分类');
  });

  it('MCP list / analyze / analytics summary 支持父分类层级', async () => {
    await seedHierarchyLedger();
    await pushTx('tx_p', 'cat_food', '餐饮', 'expense', 120, '2026-06-10T08:00:00+00:00', { categoryKind: 'expense' });
    await pushTx('tx_c', 'cat_delivery', '外卖', 'expense', 45, '2026-06-11T08:00:00+00:00', { categoryKind: 'expense' });
    const ctx = mcpCtxFor(OWNER);
    const list = listTransactions as unknown as (c: McpContext, o: Record<string, unknown>) => Promise<Json>;
    const analyze = analyzeTransactions as unknown as (c: McpContext, o: Record<string, unknown>) => Promise<Json>;
    const summarize = getAnalyticsSummary as unknown as (c: McpContext, o: Record<string, unknown>) => Promise<Json>;
    const syncIds = async (opts: Record<string, unknown>) =>
      new Set(((await list(ctx, opts)).items as Json[]).map((item) => item.sync_id));
    const directIds = async (opts: Record<string, unknown>) =>
      ((await list(ctx, opts)).items as Json[]).map((item) => item.sync_id);

    // 1. MCP list_transactions：按 category_id / 分类名，默认展开、direct_only 直属
    expect(await syncIds({ ledger_id: 'lg1', category_id: 'cat_food' })).toEqual(new Set(['tx_p', 'tx_c']));
    expect(await directIds({ ledger_id: 'lg1', category_id: 'cat_food', direct_only: true })).toEqual(['tx_p']);
    expect(await syncIds({ ledger_id: 'lg1', category: '餐饮' })).toEqual(new Set(['tx_p', 'tx_c']));
    expect(await directIds({ ledger_id: 'lg1', category: '餐饮', direct_only: true })).toEqual(['tx_p']);

    // 2. MCP analyze_transactions：过滤展开父分类 + category_level="top" 汇总
    const anTop = toPlainJson(await analyze(ctx, {
      ledger_id: 'lg1', filters: { category_ids: ['cat_food'] }, group_by: 'category', category_level: 'top',
    })) as any;
    expect(anTop.totals.expense).toBe(165);
    expect(anTop.groups).toHaveLength(1);
    const g = anTop.groups[0];
    expect(g.key).toBe('cat_food');
    expect(g.category_name).toBe('餐饮');
    expect(g.expense).toBe(165);
    expect(g.direct_expense).toBe(120);
    expect(g.direct_tx_count).toBe(1);
    expect(g.sub_categories[0].category_id).toBe('cat_delivery');
    expect(g.sub_categories[0].expense).toBe(45);
    expect(anTop.drill_down.include_children).toBe(true);
    expect(anTop.drill_down.direct_only).toBe(false);

    const anDirect = toPlainJson(await analyze(ctx, {
      ledger_id: 'lg1', filters: { category_ids: ['cat_food'], direct_only: true }, group_by: 'category',
    })) as any;
    expect(anDirect.totals.expense).toBe(120);
    expect(anDirect.drill_down.direct_only).toBe(true);

    // 3. MCP get_analytics_summary 暴露 direct_total + sub_categories
    const summary = toPlainJson(await summarize(ctx, { scope: 'month', period: '2026-06', ledger_id: 'lg1' })) as Json;
    expect(summary.top_categories[0].category_id).toBe('cat_food');
    expect(summary.top_categories[0].name).toBe('餐饮');
    expect(summary.top_categories[0].total).toBe(165);
    expect(summary.top_categories[0].direct_total).toBe(120);
    expect(summary.top_categories[0].sub_categories[0].category_name).toBe('外卖');

    // 4. 下钻一致性：analyze 的 drill_down 原样喂给 list_transactions，结果集与合计一致；
    //    常规检索默认包含「不计入统计」的交易
    await pushTx('tx_other', 'cat_transit', '交通', 'expense', 15, '2026-06-12T08:00:00+00:00');
    await pushTx('tx_excluded', 'cat_food', '餐饮', 'expense', 99, '2026-06-12T08:00:00+00:00', { excludeFromStats: true });
    for (const [ids, directOnly, expected] of [
      [['cat_food'], false, new Set(['tx_p', 'tx_c'])],
      [['cat_food'], true, new Set(['tx_p'])],
      [['cat_food', 'cat_transit'], false, new Set(['tx_p', 'tx_c', 'tx_other'])],
    ] as Array<[string[], boolean, Set<string>]>) {
      const analysis = toPlainJson(await analyze(ctx, {
        ledger_id: 'lg1', group_by: 'category',
        filters: { category_ids: ids, direct_only: directOnly, tx_type: 'expense' },
      })) as any;
      const { tool: _tool, revision: _revision, ...args } = analysis.drill_down as Record<string, unknown>;
      const rows = (await list(ctx, args)).items as Json[];
      expect(new Set(rows.map((row) => row.sync_id))).toEqual(expected);
      const total = rows.reduce((sum, row) => sum + Number(row.native_amount ?? row.amount), 0);
      expect(total).toBe(analysis.totals.expense);
    }
    expect(await syncIds({ ledger_id: 'lg1', category_id: 'cat_food' })).toEqual(new Set(['tx_p', 'tx_c', 'tx_excluded']));
  });

  it('票据墙按父分类展开并遵守 direct_only', async () => {
    await seedHierarchyLedger();
    await pushTx('tx_att_parent', 'cat_food', '餐饮', 'expense', 90, '2026-06-10T08:00:00+00:00', {
      categoryKind: 'expense', attachments: [{ fileName: 'parent_receipt.jpg' }],
    });
    await pushTx('tx_att_child', 'cat_delivery', '外卖', 'expense', 40, '2026-06-11T08:00:00+00:00', {
      categoryKind: 'expense', attachments: [{ fileName: 'child_receipt.jpg' }],
    });
    await pushTx('tx_att_other', 'cat_transit', '交通', 'expense', 20, '2026-06-12T08:00:00+00:00', {
      categoryKind: 'expense', attachments: [{ fileName: 'transit_receipt.jpg' }],
    });

    // 默认 include_children=true 查父分类 → 返回父 + 子共 2 张
    const family = await readJson('/api/v1/read/workspace/attachments?ledger_id=lg1&category_sync_id=cat_food');
    expect(family.status, JSON.stringify(family.body)).toBe(200);
    expect(new Set((family.body.items as Json[]).map((item) => item.attachment.fileName)))
      .toEqual(new Set(['parent_receipt.jpg', 'child_receipt.jpg']));

    // direct_only=true 仅返回父分类直挂 1 张
    const direct = await readJson('/api/v1/read/workspace/attachments?ledger_id=lg1&category_sync_id=cat_food&direct_only=true');
    expect(direct.status, JSON.stringify(direct.body)).toBe(200);
    expect((direct.body.items as Json[]).map((item) => item.attachment.fileName)).toEqual(['parent_receipt.jpg']);
  });
});

// 上游 #157 没有单测覆盖、但由 src/sync_applier.py::merge_with_existing_user +
// src/projection.py::upsert_category 决定的父级合并契约：父字段落 NULL；payload 缺键沿用现有行
describe('sync push 分类父级合并契约（对齐上游 merge_with_existing_user / upsert_category）', () => {
  it('缺 parent 键的部分更新（如仅改名）保留现有父级', async () => {
    await seedHierarchyLedger();
    await push('lg1', 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖改名', kind: 'expense', level: 2 });
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖改名', level: 2, parent_sync_id: 'cat_food', parent_name: '餐饮' });
    // 连 kind/level 都不带的最小 payload 同样保留
    await push('lg1', 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖再改名' });
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖再改名', level: 2, parent_sync_id: 'cat_food', parent_name: '餐饮' });
    // 仍挂在父分类下：按父分类展开能查到该分类的交易
    await pushTx('tx_delivery', 'cat_delivery', '外卖再改名', 'expense', 40, '2026-06-12T08:00:00+00:00', { categoryKind: 'expense' });
    expect(await itemIds('/api/v1/read/workspace/transactions?ledger_id=lg1&category_sync_id=cat_food')).toEqual(['tx_delivery']);
  });

  it('二级分类显式空串父级被拒绝；提升为一级才能清空父级', async () => {
    await seedHierarchyLedger();
    const clear = await push('lg1', 'category', 'cat_delivery', {
      syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 2, parentSyncId: '', parentName: '',
    });
    expect(clear.accepted).toBe(0);
    expect(clear.rejected).toBe(1);
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖', level: 2, parent_sync_id: 'cat_food', parent_name: '餐饮' });
    const promote = await push('lg1', 'category', 'cat_delivery', {
      syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 1,
    });
    expect(promote.accepted).toBe(1);
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖', level: 1, parent_sync_id: null, parent_name: null });
  });

  it('只带 parentName：唯一命中另一顶级分类才改挂；过期名保留现有父级', async () => {
    await seedHierarchyLedger();
    // 旧客户端只带 parentName 挪到「交通」
    await push('lg1', 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 2, parentName: '交通' });
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖', level: 2, parent_sync_id: 'cat_transit', parent_name: '交通' });
    // 不存在的父名：保留原父级，不按名字瞎挂
    await push('lg1', 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 2, parentName: '不存在' });
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖', level: 2, parent_sync_id: 'cat_transit', parent_name: '交通' });
    // 新建二级分类指向不存在的父级：按 #171 完整性校验拒绝
    const orphan = await push('lg1', 'category', 'cat_legacy', { syncId: 'cat_legacy', name: '打车', kind: 'expense', level: 2, parentName: '不存在的父' });
    expect(orphan.accepted).toBe(0);
    expect(orphan.rejected).toBe(1);
    expect(categoryRow('cat_legacy')).toBeUndefined();
    // 新建二级分类按唯一 parentName 解析：补齐 parentSyncId
    await push('lg1', 'category', 'cat_legacy', { syncId: 'cat_legacy', name: '打车', kind: 'expense', level: 2, parentName: '交通' });
    expect(categoryRow('cat_legacy')).toEqual({ name: '打车', level: 2, parent_sync_id: 'cat_transit', parent_name: '交通' });
  });

  it('新建一级分类携带父级引用被拒绝', async () => {
    await seedHierarchyLedger();
    const res = await push('lg1', 'category', 'cat_new', { syncId: 'cat_new', name: '新一级', kind: 'expense', level: 1, parentSyncId: 'cat_food', parentName: '餐饮' });
    expect(res.accepted).toBe(0);
    expect(res.rejected).toBe(1);
    expect(categoryRow('cat_new')).toBeUndefined();
  });

  it('显式 null 的父级字段等同缺键：沿用现有父级，不按名反查', async () => {
    await seedHierarchyLedger();
    await push('lg1', 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 2, parentSyncId: null, parentName: null });
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖', level: 2, parent_sync_id: 'cat_food', parent_name: '餐饮' });
    // 只把 parentName 置 null：ID 仍在，父名以父分类的实际名称为准
    await push('lg1', 'category', 'cat_delivery', { syncId: 'cat_delivery', name: '外卖', kind: 'expense', level: 2, parentName: null });
    expect(categoryRow('cat_delivery')).toEqual({ name: '外卖', level: 2, parent_sync_id: 'cat_food', parent_name: '餐饮' });
  });
});
