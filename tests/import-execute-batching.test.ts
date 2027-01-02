/**
 * 导入 execute 的 D1 请求预算回归：
 * 预览/生产实测：逐行 db.batch 在 989 行左右撞 Workers 单次调用 D1 查询上限（免费档 1000 次）
 * → "Too many API requests by single Worker invocation"，且回滚也因配额耗尽失败留下半导入数据。
 * 修复后按批写入（IMPORT_BATCH_ROWS 行/批），5 万行上限约 500 次查询；回滚按 sync_id IN 批量删除。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import importRouter from '../src/routes/import_data';

const USER = 'u-import-batch';
const LEDGER_ID = 'ledger-batch-1';
const LEDGER_EXT = 'L-import-batch';
const LIMIT_MSG = 'Too many API requests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let baseDb: D1Database;
let budget: { db: D1Database; used: number; reset(): void };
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

/** 给 D1 包装一个「单次调用查询预算」计数：超出即模拟 Workers/D1 上限错误 */
function makeBudgetedDb(base: D1Database): { db: D1Database; used: number; reset(): void } {
  let count = 0;
  const rawOf = new WeakMap<object, D1PreparedStatement>();
  const tick = () => {
    count++;
    if (count > budgetLimit) throw new Error(LIMIT_MSG);
  };
  let budgetLimit = 1000;
  const wrap = (raw: D1PreparedStatement): D1PreparedStatement => {
    const w = {
      bind(...values: unknown[]) { return wrap(raw.bind(...values)); },
      async run() { tick(); return raw.run(); },
      async first<T = unknown>() { tick(); return raw.first<T>(); },
      async all<T = unknown>() { tick(); return raw.all<T>(); },
    } as unknown as D1PreparedStatement;
    rawOf.set(w as object, raw);
    return w;
  };
  const db = {
    prepare(sql: string) { return wrap(base.prepare(sql)); },
    async batch(stmts: D1PreparedStatement[]) {
      tick();
      const raws = stmts.map((s) => rawOf.get(s as object) ?? s);
      return base.batch(raws as never);
    },
  } as unknown as D1Database;
  const state = {
    db,
    get used() { return count; },
    reset() { count = 0; },
    setLimit(n: number) { budgetLimit = n; },
  };
  return state as unknown as { db: D1Database; used: number; reset(): void; setLimit(n: number): void };
}

beforeEach(async () => {
  const real = createRealDb();
  baseDb = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(baseDb);
  sessions = new Map();
  budget = makeBudgetedDb(baseDb);
  (budget as unknown as { setLimit(n: number): void }).setLimit(1000);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, 'impb@test.local', 'x', 0)").run(USER);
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

const env = () => ({ DB: budget.db, BEECOUNT_DO: makeFakeDo(sessions), JWT_SECRET: 'x' } as never);

interface SseEvent { event: string; data: Record<string, any> }

async function uploadAndExecute(csv: string): Promise<SseEvent[]> {
  const data = new FormData();
  data.append('file', new Blob([csv], { type: 'text/csv' }), 'big.csv');
  data.append('target_ledger_id', LEDGER_EXT);
  const up = await app.request('/api/v1/import/upload', {
    method: 'POST', headers: { 'X-Device-ID': 'd-web', 'CF-Connecting-IP': '127.0.0.1' }, body: data,
  }, env());
  expect(up.status).toBe(200);
  const token = (await up.json() as { import_token: string }).import_token;
  budget.reset();
  const ex = await app.request(`/api/v1/import/${token}/execute`, {
    method: 'POST', headers: { 'X-Device-ID': 'd-web', 'CF-Connecting-IP': '127.0.0.1' },
  }, env());
  expect(ex.status).toBe(200);
  const text = await ex.text();
  return text.split('\n\n').map(b => b.trim()).filter(Boolean).map((block) => {
    let event = ''; let payload = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) payload += line.slice(5).trim();
    }
    return { event, data: JSON.parse(payload || '{}') };
  });
}

describe('导入 execute 批量写入（D1 查询预算）', () => {
  it('1500 行导入在 D1 查询预算 120 内完成（修复前逐行 batch 需要 >1500 次查询）', async () => {
    (budget as unknown as { setLimit(n: number): void }).setLimit(120);
    const lines = ['类型,金额,时间,分类,账户,备注'];
    for (let i = 0; i < 1500; i++) {
      lines.push(`支出,${(i + 1).toFixed(2)},2026-05-01 12:30,餐饮,现金,row-${i}`);
    }
    const events = await uploadAndExecute(lines.join('\n') + '\n');
    const error = events.find(e => e.event === 'error');
    expect(error, JSON.stringify(error?.data)).toBeUndefined();
    const complete = events.find(e => e.event === 'complete');
    expect(complete?.data.created_tx_count).toBe(1500);
    const tx = sqlite.prepare('SELECT COUNT(*) AS c FROM read_tx_projection').get() as { c: number };
    expect(tx.c).toBe(1500);
    const changes = sqlite.prepare("SELECT COUNT(*) AS c FROM sync_changes WHERE entity_type='transaction'").get() as { c: number };
    expect(changes.c).toBe(1500);
    // 每行 source_change_id 仍指向自己那条 sync_changes
    const orphan = sqlite.prepare(
      `SELECT COUNT(*) AS c FROM read_tx_projection p
       LEFT JOIN sync_changes s ON s.change_id = p.source_change_id AND s.entity_sync_id = p.sync_id
       WHERE s.change_id IS NULL`
    ).get() as { c: number };
    expect(orphan.c).toBe(0);
    expect(budget.used).toBeLessThanOrEqual(60);
  });

  it('大量新账户/分类同样分批创建（150 个新分类+账户，查询预算 60 内完成）', async () => {
    (budget as unknown as { setLimit(n: number): void }).setLimit(60);
    const lines = ['类型,金额,时间,分类,账户,备注'];
    for (let i = 0; i < 150; i++) {
      lines.push(`支出,${(i + 1).toFixed(2)},2026-05-01 12:30,分类-${i},账户-${i},row-${i}`);
    }
    const events = await uploadAndExecute(lines.join('\n') + '\n');
    expect(events.find(e => e.event === 'error')?.data).toBeUndefined();
    expect(events.find(e => e.event === 'complete')?.data.created_tx_count).toBe(150);
    const cats = sqlite.prepare('SELECT COUNT(*) AS c FROM user_category_projection').get() as { c: number };
    const accts = sqlite.prepare('SELECT COUNT(*) AS c FROM user_account_projection').get() as { c: number };
    expect(cats.c).toBe(150);
    expect(accts.c).toBe(150);
    expect(budget.used).toBeLessThanOrEqual(30);
  });

  it('导入失败时整批回滚在预算内完成（不留半导入数据）', async () => {
    sqlite.exec(`
      CREATE TRIGGER fail_boom BEFORE INSERT ON read_tx_projection
      WHEN NEW.note = 'boom'
      BEGIN
        SELECT RAISE(ABORT, 'boom row');
      END;
    `);
    (budget as unknown as { setLimit(n: number): void }).setLimit(80);
    const lines = ['类型,金额,时间,分类,账户,备注'];
    for (let i = 0; i < 260; i++) {
      lines.push(`支出,${(i + 1).toFixed(2)},2026-05-01 12:30,新分类,新账户,${i === 200 ? 'boom' : `row-${i}`}`);
    }
    const events = await uploadAndExecute(lines.join('\n') + '\n');
    const error = events.find(e => e.event === 'error');
    expect(error?.data.code).toBe('WRITE_TX_FAILED');
    expect(error?.data.row_number).toBe(202);
    expect(process.env.VITEST && budget.used).toBeLessThanOrEqual(80);
    for (const table of [
      'user_account_projection', 'user_category_projection', 'user_tag_projection',
      'read_tx_projection', 'sync_changes',
    ]) {
      const row = sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
      expect(row.c, `${table} should be rolled back`).toBe(0);
    }
    const audit = sqlite.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'web_import_csv'").get() as { c: number };
    expect(audit.c).toBe(0);
  });
});
