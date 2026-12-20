import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { app as fullApp } from '../src/index';
import syncRouter from '../src/routes/sync';
import recurringRouter from '../src/routes/recurring';
import writeRouter from '../src/routes/write';
import { executeDueRules } from '../src/mcp/rule-tools';
import type { McpContext } from '../src/mcp/types';
import { randomUUID } from 'node:crypto';

// 移植上游 tests/test_recurring_app_cloud.py（#148 App↔Cloud 周期交接）的核心场景：
// 1. App/Web/MCP 共享规则 + revision/幂等/相似规则/删除
// 2. 云端到期执行幂等（重试只产生一笔同步交易）
// 3. 双手机交接同一期间 + 丢失回执后恢复
// 4. 迁移保留本地历史的多笔已入账 + 历史冲突
const USER = 'user-1';
const JWT = 'handoff-test-secret';

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;

function sample(overrides: Record<string, unknown> = {}) {
  return {
    action: 'create',
    client_id: randomUUID(),
    data: {
      name: 'QA rent',
      transaction: { amount: 32, note: 'rent' },
      frequency: 'monthly',
      starts_at: '2030-01-01',
      day_of_month: 5,
      time_zone: 'UTC',
    },
    confirm: true,
    ...overrides,
  };
}

async function submit(payload: Record<string, unknown>, status = 200): Promise<Record<string, any>> {
  const res = await app.request('/api/v1/ledgers/lg1/recurring-rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }, { DB: db, JWT_SECRET: JWT });
  const body = await res.json() as Record<string, any>;
  expect(res.status, `expected ${status} got ${res.status}: ${JSON.stringify(body)}`).toBe(status);
  return body;
}

async function listRules(): Promise<Array<Record<string, any>>> {
  const res = await app.request('/api/v1/ledgers/lg1/recurring-rules', {}, { DB: db, JWT_SECRET: JWT });
  expect(res.status).toBe(200);
  return (await res.json() as { items: Array<Record<string, any>> }).items;
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?,?,?,0)").run(USER, 'r@x.com', 'x');
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('ledger-1', ?, 'lg1', 'L', 'CNY', 1, datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('ledger-1', ?, 'owner', datetime('now'))").run(USER);
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('dev-1', ?, 'p', 'ios', '4.1.0', datetime('now'))").run(USER);

  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    c.set('scopes', ['app_write', 'web_write', 'web_read']);
    await next();
  });
  app.route('/api/v1', recurringRouter);
  app.route('/api/v1/write', writeRouter);
  app.route('/api/v1/sync', syncRouter);

  // 安装 MCP 自调用默认实现（executeDueRules → 写路由）
  await fullApp.request('/healthz', {}, { DB: db, JWT_SECRET: JWT, API_PREFIX: '/api/v1', BEECOUNT_DO: { idFromName: () => ({}), get: () => ({ fetch: async () => new Response('ok') }) } } as never);
});

afterEach(() => sqlite.close());

function dueCtx(): McpContext {
  return { db, userId: '', jwtSecret: JWT, baseUrl: '', scopes: ['mcp:write'] } as unknown as McpContext;
}

describe('周期规则交接（移植上游 test_recurring_app_cloud.py）', () => {
  it('共享规则：幂等创建 / 相似规则冲突 / revision 冲突 / 删除后再建', async () => {
    const draft = sample();
    // preview 不落库
    const preview = await submit({ ...draft, confirm: false });
    expect(preview.next_occurrences[0]).toMatch(/^2030-01-05/);
    expect(await listRules()).toHaveLength(0);
    // 创建 + 同 client_id 幂等
    const first = await submit(draft);
    expect((await submit(draft)).id).toBe(first.id);
    // 同 client_id 复用不同数据 → replay 校验 409（creation key already used）
    await submit({ ...draft, data: { ...(draft.data as Record<string, unknown>), name: 'different' } }, 409);
    // 列表可见
    const [row] = await listRules();
    expect(row.id).toBe(first.id);
    expect(row.can_edit).toBe(true);
    expect(row.revision).toBeGreaterThanOrEqual(1);
    // 更新 + 过期 revision 冲突
    const update = {
      action: 'update', record_id: row.id, expected_revision: row.revision,
      data: { ...(draft.data as Record<string, unknown>), transaction: { amount: 38 } }, confirm: true,
    };
    const edited = await submit(update);
    await submit(update, 409);
    const [after] = await listRules();
    expect(after.data.rule.transaction.amount).toBe(38);
    // 删除 + 再建返回 deleted
    const removed = await submit({ action: 'delete', record_id: row.id, expected_revision: edited.revision, confirm: true });
    expect(removed.status).toBe('deleted');
    expect((await submit({ ...draft, client_id: draft.client_id })).status).toBe('deleted');
    expect(await listRules()).toHaveLength(0);
  });

  it('云端到期执行幂等：重试只产生一笔同步交易', async () => {
    await submit(sample());
    const firstRun = await executeDueRules(dueCtx(), { now: '2030-01-10T00:00:00Z' });
    expect(firstRun).toHaveLength(1);
    expect((firstRun[0] as any).operation?.status).toBe('created');
    // 同一时刻重试 → 无到期项（next_due 已推进）
    expect(await executeDueRules(dueCtx(), { now: '2030-01-10T00:00:00Z' })).toHaveLength(0);
    const txs = sqlite.prepare('SELECT sync_id FROM read_tx_projection WHERE ledger_id = ?').all('ledger-1') as Array<{ sync_id: string }>;
    expect(txs).toHaveLength(1);
  });

  it('双手机交接同一期间 + 丢失回执后恢复', async () => {
    const draft = sample();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const handoff = {
      ...draft,
      migrate: true,
      consumed_through: '2030-01-05',
      local_transactions: [{ date: '2030-01-05', sync_id: firstId }],
    };
    // 第一台手机：预览 → 确认
    const preview = await submit({ ...handoff, confirm: false });
    const first = await submit({ ...handoff, reviewed_mapping: preview.reviewed_mapping });
    expect(first.next_occurrences[0]).toMatch(/^2030-02-05/);
    expect(first.required_uploads).toEqual([firstId]);
    const [listed] = await listRules();
    expect(listed.last_generated_local_date).toBe('2030-01-05');
    // 丢失回执后重试（幂等）→ 已同步映射
    const replay = await submit(handoff);
    expect(replay.local_transactions).toEqual({ [firstId]: firstId });
    // 第二台手机同期间不同 client_id → Already synchronized copies 409
    const other = {
      ...handoff,
      client_id: randomUUID(),
      local_transactions: [{ date: '2030-01-05', sync_id: secondId }],
    };
    const otherPreview = await submit({ ...other, confirm: false });
    await submit({ ...other, reviewed_mapping: otherPreview.reviewed_mapping }, 409);
    // 通过 update 把第二台手机关联到既有规则
    const link = {
      ...other,
      action: 'update',
      record_id: first.id,
      expected_revision: first.revision,
    };
    const linkPreview = await submit({ ...link, confirm: false });
    expect(linkPreview.local_transactions).toEqual({ [secondId]: firstId });
    const linked = await submit({ ...link, reviewed_mapping: linkPreview.reviewed_mapping });
    expect(linked.id).toBe(first.id);
    expect(linked.required_uploads).toEqual([]);
    // 期间已消费 → 1 月 31 日前无到期项；仍只有一条规则
    expect(await executeDueRules(dueCtx(), { now: '2030-01-31T00:00:00Z' })).toHaveLength(0);
    expect(await listRules()).toHaveLength(1);
  });

  it('迁移保留本地历史的多笔已入账 + 历史冲突', async () => {
    const postings = ['2030-01-05', '2030-01-12', '2030-01-12'].map(date => ({ sync_id: randomUUID(), date }));
    const expected = Object.fromEntries(postings.map(p => [p.sync_id, p.sync_id]));
    const change = sample({
      migrate: true,
      automatic: true,
      consumed_through: '2030-01-12',
      local_transactions: postings,
    });
    const preview = await submit({ ...change, confirm: false });
    expect(preview.local_transactions).toEqual(expected);
    const first = await submit({ ...change, reviewed_mapping: preview.reviewed_mapping });
    expect(first.local_transactions).toEqual(expected);
    expect(new Set(first.required_uploads)).toEqual(new Set(Object.keys(expected)));
    expect((await submit(change)).local_transactions).toEqual(expected);
    expect(first.next_occurrences[0]).toMatch(/^2030-02-05/);
    // 歧义历史：新 sync_id 落在已消费期间 → HISTORY_CONFLICT
    const ambiguous = {
      ...change,
      client_id: randomUUID(),
      action: 'update',
      record_id: first.id,
      expected_revision: first.revision,
      local_transactions: [{ sync_id: randomUUID(), date: '2030-01-12' }],
      confirm: false,
    };
    const res = await app.request('/api/v1/ledgers/lg1/recurring-rules', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ambiguous),
    }, { DB: db, JWT_SECRET: JWT });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain('HISTORY_CONFLICT');
  });

  // 上游 tests/test_recurring_app_cloud.py::test_app_recurring_tag_ids_survive_renames_and_allow_clearing（#159）
  it('App 周期规则 tag_ids：字典校验 / 改名后按 ID 保留 / 继承 / 显式清空', async () => {
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const env = { DB: db, JWT_SECRET: JWT };
    const createTag = async (name: string): Promise<string> => {
      const res = await app.request('/api/v1/write/ledgers/lg1/tags', {
        method: 'POST', headers: jsonHeaders, body: JSON.stringify({ base_change_id: 0, name }),
      }, env);
      expect(res.status).toBe(200);
      return (await res.json() as { entity_id: string }).entity_id;
    };
    const family = await createTag('Family');
    const rent = await createTag('Rent');
    const draft = sample();
    const tx = (draft.data as { transaction: Record<string, unknown> }).transaction;
    tx.tag_ids = ['unavailable'];
    await submit(draft, 422);
    tx.tag_ids = [family, rent, rent];
    const row = await submit(draft);
    expect((await submit(draft)).id).toBe(row.id);
    const snapshot = await (await app.request('/api/v1/ledgers/lg1/recurring-rules', {}, env)).json() as {
      tag_ids_supported: boolean;
      items: Array<{ data: { rule: { transaction: { tag_ids?: string[] } } } }>;
    };
    expect(snapshot.tag_ids_supported).toBe(true);
    expect(snapshot.items[0].data.rule.transaction.tag_ids).toEqual([family, rent, rent]);

    // 标签改名后，已入账交易按 ID 关联、名称随之更新
    const renamed = await app.request(`/api/v1/write/ledgers/lg1/tags/${family}`, {
      method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ base_change_id: 0, name: 'Household' }),
    }, env);
    expect(renamed.status).toBe(200);
    const posted = await executeDueRules(dueCtx(), { now: '2030-01-06T00:00:00Z' }) as Array<{ operation: { sync_ids: string[] } }>;
    expect(posted).toHaveLength(1);
    const firstId = posted[0].operation.sync_ids[0];
    const tagState = (syncId: string) => {
      const r = sqlite.prepare('SELECT tags_csv, tag_sync_ids_json FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
        .get('ledger-1', syncId) as { tags_csv: string | null; tag_sync_ids_json: string | null };
      return { tags: r.tags_csv, tag_ids: JSON.parse(r.tag_sync_ids_json ?? '[]') as string[] };
    };
    expect(tagState(firstId)).toEqual({ tags: 'Household,Rent', tag_ids: [family, rent] });

    // 只改金额（不带 tag_ids/tags）→ 继承既有标签
    const [current] = await listRules() as Array<Record<string, any>>;
    const update = {
      ...draft, action: 'update', record_id: row.id, expected_revision: current.revision,
      data: { ...draft.data, transaction: { amount: 38 } },
    };
    const edited = await submit(update);
    expect(edited.data.rule.transaction.tag_ids).toEqual([family, rent, rent]);
    // 显式空数组 → 清空（无标签时投影 tags_csv 落 NULL）；首笔入账不受影响
    await submit({
      ...update, expected_revision: edited.revision,
      data: { ...draft.data, transaction: { amount: 38, tag_ids: [] } },
    });
    const posted2 = await executeDueRules(dueCtx(), { now: '2030-02-06T00:00:00Z' }) as Array<{ operation: { sync_ids: string[] } }>;
    expect(posted2).toHaveLength(1);
    expect(tagState(posted2[0].operation.sync_ids[0])).toEqual({ tags: null, tag_ids: [] });
    expect(tagState(firstId)).toEqual({ tags: 'Household,Rent', tag_ids: [family, rent] });
  });
});
