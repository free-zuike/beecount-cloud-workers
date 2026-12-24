/**
 * CSV 导入执行阶段自动创建缺失账户/分类/标签（对齐上游 import_data endpoints）。
 *
 * 覆盖：
 * - 上游 #175 CSV 导入创建分类补齐默认 Material 图标（投影 + sync_changes）；
 * - 账户继承账本币种、分类父子/同 kind 去重、标签与 auto_tag_names 创建、交易关联；
 * - SSE stage 进度、完成 new_change_id、审计日志；
 * - 交易写入失败时账户/分类/标签/交易/变更整体回滚。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import importRouter from '../src/routes/import_data';

const USER = 'u-import';
const LEDGER_ID = 'ledger-1';
const LEDGER_EXT = 'L-import';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let sessions: Map<string, any>;
let app: Hono<{ Bindings: never; Variables: { userId: string } }>;

function makeFakeDo(store: Map<string, any>) {
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get: () => ({
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const url = new URL(typeof input === 'string' ? input : String(input));
        if (url.pathname === '/import/save') {
          const body = JSON.parse(String(init?.body ?? '{}'));
          store.set(body.token, body.data);
          return Response.json({ ok: true });
        }
        if (url.pathname === '/import/get') {
          const token = url.searchParams.get('token') || '';
          return Response.json({ data: store.get(token) ?? null });
        }
        if (url.pathname === '/import/delete') {
          const body = JSON.parse(String(init?.body ?? '{}'));
          store.delete(body.token);
          return new Response('ok');
        }
        return new Response('{}', { status: 404 });
      },
    }),
  } as unknown as DurableObjectNamespace;
}

const env = () => ({ DB: db, BEECOUNT_DO: makeFakeDo(sessions), JWT_SECRET: 'x' } as never);

async function upload(csv: string, form: Record<string, string> = {}): Promise<any> {
  const data = new FormData();
  data.append('file', new Blob([csv], { type: 'text/csv' }), 'test.csv');
  data.append('target_ledger_id', LEDGER_EXT);
  for (const [k, v] of Object.entries(form)) data.append(k, v);
  const res = await app.request('/api/v1/import/upload', {
    method: 'POST',
    headers: { 'X-Device-ID': 'd-web', 'CF-Connecting-IP': '127.0.0.1' },
    body: data,
  }, env());
  expect(res.status).toBe(200);
  return res.json();
}

async function preview(token: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await app.request(`/api/v1/import/${token}/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, env());
  expect(res.status).toBe(200);
  return res.json();
}

interface SseEvent { event: string; data: Record<string, any> }

async function execute(token: string): Promise<{ text: string; events: SseEvent[] }> {
  const res = await app.request(`/api/v1/import/${token}/execute`, {
    method: 'POST',
    headers: { 'X-Device-ID': 'd-web', 'CF-Connecting-IP': '127.0.0.1' },
  }, env());
  expect(res.status).toBe(200);
  const text = await res.text();
  const events = text.split('\n\n').map(block => block.trim()).filter(Boolean).map(block => {
    let event = '';
    let payload = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) payload += line.slice(5).trim();
    }
    return { event, data: JSON.parse(payload || '{}') };
  });
  return { text, events };
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sessions = new Map();
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, 'imp@test.local', 'x', 0)").run(USER);
  sqlite.prepare(
    "INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES (?, ?, ?, 'Import', 'CNY', 1, '2026-01-01T00:00:00Z')"
  ).run(LEDGER_ID, USER, LEDGER_EXT);
  sqlite.prepare(
    "INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?, ?, 'owner', '2026-01-01T00:00:00Z')"
  ).run(LEDGER_ID, USER);
  app = new Hono<{ Bindings: never; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/import', importRouter);
});

afterEach(() => sqlite.close());

describe('导入 execute 自动创建缺失实体', () => {
  it('上游 #175：创建分类补齐默认 Material 图标，投影/事件一致且交易关联新实体', async () => {
    const csv = '类型,金额,时间,分类,账户,备注\n'
      + '支出,35.00,2026-05-01 12:30,餐饮,微信,午饭\n'
      + '收入,8000.00,2026-05-05 18:00,工资,招商银行,发薪\n';
    const up = await upload(csv);
    const { text, events } = await execute(up.import_token);
    expect(text).not.toContain('event: error');
    const complete = events.find(e => e.event === 'complete');
    expect(complete?.data.created_tx_count).toBe(2);

    const categoryRows = sqlite.prepare(
      `SELECT sync_id, user_id, name, kind, level, icon, icon_type, parent_name, parent_sync_id, source_change_id
       FROM user_category_projection WHERE user_id = ?`
    ).all(USER) as Array<Record<string, any>>;
    const byCatName = new Map(categoryRows.map(r => [r.name, r]));
    expect(categoryRows).toHaveLength(2);
    expect(byCatName.get('餐饮')).toMatchObject({
      kind: 'expense', level: 1, icon: 'restaurant', icon_type: null,
      parent_name: null, parent_sync_id: null,
    });
    expect(byCatName.get('工资')).toMatchObject({
      kind: 'income', level: 1, icon: 'attach_money', icon_type: null,
      parent_name: null, parent_sync_id: null,
    });

    const accountRows = sqlite.prepare(
      'SELECT sync_id, user_id, name, account_type, currency, initial_balance, hidden, source_change_id FROM user_account_projection WHERE user_id = ?'
    ).all(USER) as Array<Record<string, any>>;
    const byAccName = new Map(accountRows.map(r => [r.name, r]));
    expect(accountRows).toHaveLength(2);
    expect(byAccName.get('微信')).toMatchObject({
      account_type: null, currency: 'CNY', initial_balance: 0, hidden: 0,
    });
    expect(byAccName.get('招商银行')).toMatchObject({
      account_type: null, currency: 'CNY', initial_balance: 0, hidden: 0,
    });

    const changes = sqlite.prepare(
      'SELECT change_id, user_id, ledger_id, entity_type, entity_sync_id, action, scope, payload_json, updated_by_user_id, updated_by_device_id FROM sync_changes ORDER BY change_id'
    ).all() as Array<Record<string, any>>;
    const categoryChanges = changes.filter(c => c.entity_type === 'category');
    expect(categoryChanges).toHaveLength(2);
    const categoryPayloads = new Map(categoryChanges.map(c => {
      const p = JSON.parse(c.payload_json);
      return [p.name, p];
    }));
    expect(categoryPayloads.get('餐饮')).toMatchObject({
      icon: 'restaurant', kind: 'expense', level: 1,
      parentName: null, parentSyncId: null, createdByUserId: USER, updatedByUserId: USER,
    });
    expect(categoryPayloads.get('工资')).toMatchObject({ icon: 'attach_money', kind: 'income' });
    expect(categoryPayloads.get('餐饮').syncId).toBe(byCatName.get('餐饮')?.sync_id);
    expect(categoryPayloads.get('工资').syncId).toBe(byCatName.get('工资')?.sync_id);

    const accountChanges = changes.filter(c => c.entity_type === 'account');
    expect(accountChanges).toHaveLength(2);
    const accountPayloads = new Map(accountChanges.map(c => {
      const p = JSON.parse(c.payload_json);
      return [p.name, p];
    }));
    expect(accountPayloads.get('微信')).toMatchObject({
      type: null, currency: 'CNY', initialBalance: 0,
      createdByUserId: USER, updatedByUserId: USER,
    });

    for (const change of [...categoryChanges, ...accountChanges]) {
      expect(change.user_id).toBe(USER);
      expect(change.ledger_id).toBeNull();
      expect(change.action).toBe('upsert');
      expect(change.scope).toBe('user');
      expect(change.updated_by_device_id).toBe('web-import');
      expect(change.updated_by_user_id).toBe(USER);
    }
    for (const row of [...categoryRows, ...accountRows]) {
      const change = changes.find(c => c.change_id === row.source_change_id);
      expect(change?.entity_sync_id).toBe(row.sync_id);
    }

    const txRows = sqlite.prepare(
      `SELECT sync_id, note, tx_type, amount, happened_at, category_sync_id, category_name, category_kind,
              account_sync_id, account_name, from_account_name, to_account_name, tags_csv,
              native_amount, source_change_id
       FROM read_tx_projection WHERE ledger_id = ? ORDER BY amount DESC`
    ).all(LEDGER_ID) as Array<Record<string, any>>;
    expect(txRows).toHaveLength(2);
    expect(txRows[0]).toMatchObject({
      note: '发薪', tx_type: 'income', amount: 8000, happened_at: '2026-05-05T18:00:00+00:00',
      category_sync_id: byCatName.get('工资')?.sync_id, category_name: '工资', category_kind: 'income',
      account_sync_id: byAccName.get('招商银行')?.sync_id, account_name: '招商银行',
    });
    expect(txRows[1]).toMatchObject({
      note: '午饭', tx_type: 'expense', amount: 35, happened_at: '2026-05-01T12:30:00+00:00',
      category_sync_id: byCatName.get('餐饮')?.sync_id, category_name: '餐饮', category_kind: 'expense',
      account_sync_id: byAccName.get('微信')?.sync_id, account_name: '微信',
    });
    // 对齐上游 _build_tx_payload：导入有意不写 native_amount（NULL 由读取端 COALESCE amount）
    expect(txRows.map(t => t.native_amount)).toEqual([null, null]);

    const txChanges = changes.filter(c => c.entity_type === 'transaction');
    expect(txChanges).toHaveLength(2);
    for (const change of txChanges) {
      expect(change).toMatchObject({
        user_id: USER, ledger_id: LEDGER_ID, scope: 'ledger',
        updated_by_device_id: 'web-import', updated_by_user_id: USER,
      });
    }
    for (const tx of txRows) {
      expect(txChanges.some(c => c.change_id === tx.source_change_id)).toBe(true);
    }

    const stages = events.filter(e => e.event === 'stage').map(e => e.data);
    expect(stages).toContainEqual({ stage: 'accounts', done: 2, total: 2 });
    expect(stages).toContainEqual({ stage: 'categories', done: 2, total: 2 });
    expect(stages).toContainEqual({ stage: 'transactions', done: 2, total: 2, skipped: 0 });

    const maxChangeId = Math.max(...changes.map(c => Number(c.change_id)));
    expect(complete?.data.new_change_id).toBe(maxChangeId);

    const auditRows = sqlite.prepare(
      "SELECT action, metadata_json FROM audit_logs WHERE ledger_id = ? AND action = 'web_import_csv'"
    ).all(LEDGER_ID) as Array<{ action: string; metadata_json: string }>;
    expect(auditRows).toHaveLength(1);
    expect(JSON.parse(auditRows[0].metadata_json)).toMatchObject({
      ledgerId: LEDGER_EXT,
      newChangeId: maxChangeId,
      createdTxCount: 2,
      skippedCount: 0,
      newAccounts: ['微信', '招商银行'],
      newCategoriesCount: 2,
      newTagsCount: 0,
      dedupStrategy: 'skip_duplicates',
      autoTagNames: [],
    });
  });

  it('交易 SyncChange payload 对齐上游 full_transaction_change 与账户列规范化', async () => {
    const csv = '类型,金额,时间,分类,账户,转出账户,转入账户,备注\n'
      + '支出,35.00,2026-05-01 12:30,餐饮,招行,,,午饭\n'
      + '转账,500.00,2026-05-02 10:00,,,钱包,银行,转账\n';
    const up = await upload(csv);
    const { events } = await execute(up.import_token);
    expect(events.find(e => e.event === 'complete')?.data.created_tx_count).toBe(2);

    const rows = sqlite.prepare(
      `SELECT change_id, user_id, ledger_id, entity_sync_id, payload_json,
              updated_by_user_id, updated_by_device_id
       FROM sync_changes WHERE entity_type = 'transaction' ORDER BY change_id`
    ).all() as Array<Record<string, any>>;
    expect(rows).toHaveLength(2);
    const payloads = new Map(rows.map(r => [JSON.parse(r.payload_json).note, JSON.parse(r.payload_json)]));
    const category = sqlite.prepare(
      "SELECT sync_id FROM user_category_projection WHERE user_id = ? AND name = '餐饮'"
    ).get(USER) as { sync_id: string };

    const expense = payloads.get('午饭');
    expect(expense).toMatchObject({
      syncId: rows[0].entity_sync_id,
      type: 'expense', amount: 35, happenedAt: '2026-05-01T12:30:00+00:00',
      note: '午饭', tags: '', tagIds: [],
      categoryId: category.sync_id, categoryName: '餐饮', categoryKind: 'expense',
      accountName: '招行',
      fromAccountId: null, fromAccountName: null, toAccountId: null, toAccountName: null,
      excludeFromStats: false, excludeFromBudget: false,
      createdByUserId: USER, updatedByUserId: USER,
    });
    expect('accountId' in expense).toBe(false);
    expect('currencyCode' in expense).toBe(false);

    const transfer = payloads.get('转账');
    expect(transfer).toMatchObject({
      syncId: rows[1].entity_sync_id,
      type: 'transfer', amount: 500, happenedAt: '2026-05-02T10:00:00+00:00',
      note: '转账', tags: '', tagIds: [],
      accountId: null, accountName: null,
      fromAccountName: '钱包', toAccountName: '银行',
      excludeFromStats: false, excludeFromBudget: false,
      createdByUserId: USER, updatedByUserId: USER,
    });
    expect('categoryName' in transfer).toBe(false);
    expect('categoryKind' in transfer).toBe(false);
    expect('categoryId' in transfer).toBe(false);

    for (const row of rows) {
      expect(row.user_id).toBe(USER);
      expect(row.ledger_id).toBe(LEDGER_ID);
      expect(row.updated_by_user_id).toBe(USER);
      expect(row.updated_by_device_id).toBe('web-import');
    }
  });

  it('已有实体匹配不重复；分类父子、同 kind 区分、标签/auto tags 与转账账户自动关联', async () => {
    sqlite.prepare(
      "INSERT INTO user_account_projection (sync_id, user_id, name, account_type, currency) VALUES ('acc-existing', ?, '招行', 'debit', 'CNY')"
    ).run(USER);
    sqlite.prepare(
      "INSERT INTO user_category_projection (sync_id, user_id, name, kind, level, icon) VALUES ('cat-food-exp', ?, '餐饮', 'expense', 1, 'restaurant')"
    ).run(USER);
    sqlite.prepare(
      "INSERT INTO user_tag_projection (sync_id, user_id, name, color) VALUES ('tag-biz', ?, '商务', '#fff')"
    ).run(USER);

    const csv = 'Type,Category,Subcategory,Amount,Account,From Account,To Account,Note,Time,Tags,Attachments\n'
      + 'Expense,餐饮,午餐,35.00,招行,,,午饭,2026-05-01 12:30:00,"商务,午餐",\n'
      + 'Expense,餐饮,晚餐,28.00,招行,,,晚饭,2026-05-02 09:15:00,商务,\n'
      + 'Income,餐饮,,8000.00,招行,,,工资,2026-05-05 18:00:00,,\n'
      + 'Transfer,,,500.00,,钱包,银行,转账,2026-05-06 10:00:00,,\n';
    const up = await upload(csv);
    const pv = await preview(up.import_token, { auto_tag_names: ['导入标签'] });
    expect(pv.stats.accounts.new_names).toEqual(['钱包', '银行'].sort());
    expect(pv.stats.accounts.matched_names).toEqual(['招行']);
    expect(pv.stats.categories.new_names).toEqual(['午餐', '晚餐', '餐饮'].sort());
    expect(pv.stats.categories.matched_names).toEqual(['餐饮']);
    expect(pv.stats.tags.new_names).toEqual(['导入标签', '午餐'].sort());
    expect(pv.stats.tags.matched_names).toEqual(['商务']);
    // 子分类映射：Category=一级, Subcategory=叶子
    expect(pv.sample_transactions[0]).toMatchObject({
      category_name: '午餐', parent_category_name: '餐饮',
    });

    const { text, events } = await execute(up.import_token);
    expect(text).not.toContain('event: error');
    expect(events.find(e => e.event === 'complete')?.data.created_tx_count).toBe(4);

    const categories = sqlite.prepare(
      `SELECT sync_id, name, kind, level, icon, parent_name, parent_sync_id
       FROM user_category_projection WHERE user_id = ?`
    ).all(USER) as Array<Record<string, any>>;
    const lunch = categories.find(c => c.name === '午餐');
    const dinner = categories.find(c => c.name === '晚餐');
    const incomeFood = categories.find(c => c.name === '餐饮' && c.kind === 'income');
    const expenseFood = categories.find(c => c.name === '餐饮' && c.kind === 'expense');
    expect(categories).toHaveLength(4);
    expect(expenseFood?.sync_id).toBe('cat-food-exp');
    expect(lunch).toMatchObject({
      kind: 'expense', level: 2, icon: 'restaurant',
      parent_name: '餐饮', parent_sync_id: 'cat-food-exp',
    });
    expect(dinner).toMatchObject({
      kind: 'expense', level: 2, icon: 'restaurant',
      parent_name: '餐饮', parent_sync_id: 'cat-food-exp',
    });
    expect(incomeFood).toMatchObject({
      kind: 'income', level: 1, icon: 'restaurant',
      parent_name: null, parent_sync_id: null,
    });

    const accounts = sqlite.prepare(
      'SELECT sync_id, name, currency FROM user_account_projection WHERE user_id = ?'
    ).all(USER) as Array<Record<string, any>>;
    expect(accounts).toHaveLength(3);
    expect(accounts.find(a => a.name === '招行')?.sync_id).toBe('acc-existing');
    const wallet = accounts.find(a => a.name === '钱包');
    const bank = accounts.find(a => a.name === '银行');
    expect(wallet).toMatchObject({ currency: 'CNY' });
    expect(bank).toMatchObject({ currency: 'CNY' });

    const tags = sqlite.prepare(
      'SELECT sync_id, name, color FROM user_tag_projection WHERE user_id = ?'
    ).all(USER) as Array<Record<string, any>>;
    expect(tags).toHaveLength(3);
    expect(tags.find(t => t.name === '商务')).toMatchObject({ sync_id: 'tag-biz', color: '#fff' });
    expect(tags.find(t => t.name === '午餐')).toMatchObject({ color: null });
    expect(tags.find(t => t.name === '导入标签')).toMatchObject({ color: null });

    const txs = sqlite.prepare(
      `SELECT note, tx_type, category_sync_id, category_name, category_kind,
              account_sync_id, account_name, from_account_sync_id, from_account_name,
              to_account_sync_id, to_account_name, tags_csv, source_change_id
       FROM read_tx_projection WHERE ledger_id = ?`
    ).all(LEDGER_ID) as Array<Record<string, any>>;
    const byNote = new Map(txs.map(t => [t.note, t]));
    expect(txs).toHaveLength(4);
    expect(byNote.get('午饭')).toMatchObject({
      category_sync_id: lunch?.sync_id, category_name: '午餐', category_kind: 'expense',
      account_sync_id: 'acc-existing', account_name: '招行',
      tags_csv: '商务,午餐,导入标签',
    });
    expect(byNote.get('晚饭')).toMatchObject({
      category_sync_id: dinner?.sync_id, category_name: '晚餐', category_kind: 'expense',
      account_sync_id: 'acc-existing', tags_csv: '商务,导入标签',
    });
    expect(byNote.get('工资')).toMatchObject({
      category_sync_id: incomeFood?.sync_id, category_name: '餐饮', category_kind: 'income',
      account_sync_id: 'acc-existing', tags_csv: '导入标签',
    });
    expect(byNote.get('转账')).toMatchObject({
      tx_type: 'transfer', category_sync_id: null, category_name: null, category_kind: null,
      account_sync_id: null, account_name: null,
      from_account_sync_id: wallet?.sync_id, from_account_name: '钱包',
      to_account_sync_id: bank?.sync_id, to_account_name: '银行',
      tags_csv: '导入标签',
    });

    // 被引用实体先于交易写入（change_id 顺序保证 App 逐条 apply 能解析分类/账户）
    const entityChangeIds = sqlite.prepare(
      "SELECT MAX(change_id) AS max_id FROM sync_changes WHERE entity_type IN ('account','category','tag')"
    ).get() as { max_id: number };
    const txChangeIds = sqlite.prepare(
      "SELECT MIN(change_id) AS min_id FROM sync_changes WHERE entity_type = 'transaction'"
    ).get() as { min_id: number };
    expect(Number(entityChangeIds.max_id)).toBeLessThan(Number(txChangeIds.min_id));

    const stages = events.filter(e => e.event === 'stage').map(e => e.data);
    expect(stages).toContainEqual({ stage: 'accounts', done: 2, total: 2 });
    expect(stages).toContainEqual({ stage: 'categories', done: 3, total: 3 });
    expect(stages).toContainEqual({ stage: 'tags', done: 2, total: 2 });
    expect(stages).toContainEqual({ stage: 'transactions', done: 4, total: 4, skipped: 0 });
  });

  it('缺失分类父子同文件创建：父先于子并带默认图标，交易关联子分类', async () => {
    const csv = '类型,金额,时间,分类,子分类,账户,备注\n'
      + '支出,35.00,2026-05-01 12:30,餐饮,午餐,招行,午饭\n';
    const up = await upload(csv);
    const pv = await preview(up.import_token);
    expect(pv.sample_transactions[0]).toMatchObject({
      category_name: '午餐', parent_category_name: '餐饮',
    });
    const { text, events } = await execute(up.import_token);
    expect(text).not.toContain('event: error');
    expect(events.find(e => e.event === 'complete')?.data.created_tx_count).toBe(1);

    const categories = sqlite.prepare(
      `SELECT sync_id, name, kind, level, icon, parent_name, parent_sync_id, source_change_id
       FROM user_category_projection WHERE user_id = ?`
    ).all(USER) as Array<Record<string, any>>;
    const parent = categories.find(c => c.name === '餐饮');
    const child = categories.find(c => c.name === '午餐');
    expect(categories).toHaveLength(2);
    expect(parent).toMatchObject({
      kind: 'expense', level: 1, icon: 'restaurant', parent_name: null, parent_sync_id: null,
    });
    expect(child).toMatchObject({
      kind: 'expense', level: 2, icon: 'restaurant',
      parent_name: '餐饮', parent_sync_id: parent?.sync_id,
    });
    expect(Number(parent?.source_change_id)).toBeLessThan(Number(child?.source_change_id));

    const tx = sqlite.prepare(
      "SELECT category_sync_id, category_name, account_name FROM read_tx_projection WHERE ledger_id = ?"
    ).get(LEDGER_ID) as Record<string, any>;
    expect(tx).toMatchObject({
      category_sync_id: child?.sync_id, category_name: '午餐', account_name: '招行',
    });
  });

  it('映射不完整或行字段非法：预览返回 parse_errors，execute 返回 SSE error 且不写库', async () => {
    const up = await upload('类型,金额,时间,分类\n支出,abc,2026-05-01,餐饮\n');
    expect(up.stats.parse_errors_total).toBe(1);
    expect(up.stats.parse_errors[0]).toMatchObject({
      code: 'PARSE_INVALID_FIELD', row_number: 2, field_name: 'amount',
    });
    const ex = await execute(up.import_token);
    const err = ex.events.find(e => e.event === 'error');
    expect(err?.data).toMatchObject({
      code: 'PARSE_INVALID_FIELD', row_number: 2, field_name: 'amount', total_errors: 1,
    });
    const row = sqlite.prepare('SELECT COUNT(*) AS c FROM read_tx_projection').get() as { c: number };
    expect(row.c).toBe(0);

    // 必填映射缺失 → PARSE_MAPPING_INCOMPLETE，execute 同样返回 SSE error
    const up2 = await upload('类型,金额,时间,分类\n支出,10,2026-05-01,餐饮\n');
    const pv2 = await preview(up2.import_token, {
      mapping: { amount: '金额', happened_at: '时间', category_name: '分类' },
    });
    expect(pv2.stats.parse_errors_total).toBe(1);
    expect(pv2.stats.parse_errors[0]).toMatchObject({
      code: 'PARSE_MAPPING_INCOMPLETE', row_number: 0, field_name: null,
    });
    const ex2 = await execute(up2.import_token);
    expect(ex2.events.find(e => e.event === 'error')?.data).toMatchObject({
      code: 'PARSE_MAPPING_INCOMPLETE', row_number: 0, total_errors: 1,
    });
  });

  it('skip_duplicates 跳过文件内重复行；execute 成功后 token 被消费（再 preview 返回 410）', async () => {
    const csv = '类型,金额,时间,分类,账户,备注\n'
      + '支出,10.00,2026-05-01 12:30,餐饮,招行,第一笔\n'
      + '支出,10.00,2026-05-01 12:30,餐饮,招行,重复行\n';
    const up = await upload(csv);
    const pv = await preview(up.import_token);
    // 上游 preview 的 skipped_dedup 只对照已有账本交易，不预扣文件内重复
    expect(pv.stats.skipped_dedup).toBe(0);
    const { text, events } = await execute(up.import_token);
    expect(text).not.toContain('event: error');
    expect(events.find(e => e.event === 'complete')?.data).toMatchObject({
      created_tx_count: 1, skipped_count: 1,
    });
    const rows = sqlite.prepare('SELECT note FROM read_tx_projection WHERE ledger_id = ?').all(LEDGER_ID) as Array<{ note: string }>;
    expect(rows.map(r => r.note)).toEqual(['第一笔']);

    // 同金额同日但时间不同不算重复（dedup_key 包含完整时间）
    const upSameDay = await upload('类型,金额,时间,分类,账户,备注\n支出,10.00,2026-05-01 18:00,餐饮,招行,晚一点\n');
    const pvSameDay = await preview(upSameDay.import_token);
    expect(pvSameDay.stats.skipped_dedup).toBe(0);
    const exSameDay = await execute(upSameDay.import_token);
    expect(exSameDay.events.find(e => e.event === 'complete')?.data.created_tx_count).toBe(1);

    const expired = await app.request(`/api/v1/import/${up.import_token}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }, env());
    expect(expired.status).toBe(410);
  });

  it('交易写入失败时整体回滚已创建的账户/分类/标签/交易与 SyncChange', async () => {
    sqlite.exec(`
      CREATE TRIGGER fail_boom BEFORE INSERT ON read_tx_projection
      WHEN NEW.note = 'boom'
      BEGIN
        SELECT RAISE(ABORT, 'boom row');
      END;
    `);
    const csv = '类型,金额,时间,分类,账户,备注\n'
      + '支出,10,2026-05-01,新分类,新账户,ok\n'
      + '支出,20,2026-05-02,新分类,新账户,boom\n';
    const up = await upload(csv);
    const { events } = await execute(up.import_token);
    const error = events.find(e => e.event === 'error');
    expect(error).toBeDefined();
    expect(error?.data.code).toBe('WRITE_TX_FAILED');
    expect(error?.data.row_number).toBe(3);
    expect(error?.data.field_name).toBeNull();
    expect(error?.data.message).toContain('create transaction failed');

    for (const table of [
      'user_account_projection', 'user_category_projection', 'user_tag_projection',
      'read_tx_projection', 'sync_changes',
    ]) {
      const row = sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
      expect(row.c, `${table} should be rolled back`).toBe(0);
    }
    const audit = sqlite.prepare(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'web_import_csv'"
    ).get() as { c: number };
    expect(audit.c).toBe(0);
    const saved = sessions.get(up.import_token);
    expect(saved.status).toBe('pending');
  });
});
