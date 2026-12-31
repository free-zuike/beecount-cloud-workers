import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';

// 免费档 D1 单请求 50 次查询的预算回归：
// /sync/push 的查询必须按批收敛（现有行/字典/created_by 预载 + 写入 100 条/批），
// 100 笔交易或 100 个分类的一次推送要稳定在 50 次以内，避免积压离线变更时 500。
const BUDGET = 50;
let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;
const stats = { exec: 0, batch: 0 };
let inBatch = false;

function instrument(target: D1Database): D1Database {
  return new Proxy(target as any, {
    get(t, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const wrap = (s: any): any => new Proxy(s, {
            get(st, p) {
              if (p === 'run' || p === 'first' || p === 'all') {
                return (...args: any[]) => {
                  // db.batch 内部会逐条执行语句，不算额外 D1 API 调用
                  if (!inBatch) stats.exec++;
                  return st[p](...args);
                };
              }
              if (p === 'bind') return (...b: any[]) => wrap(st.bind(...b));
              return st[p];
            },
          });
          return wrap(t.prepare(sql));
        };
      }
      if (prop === 'batch') {
        return async (stmts: any[]) => {
          stats.batch++;
          inBatch = true;
          try { return await t.batch(stmts); } finally { inBatch = false; }
        };
      }
      return (t as any)[prop];
    },
  });
}

async function push(changes: Array<Record<string, unknown>>) {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: 'd1', changes }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return stats.exec + stats.batch;
}

function resetStats() { stats.exec = 0; stats.batch = 0; inBatch = false; }

beforeEach(async () => {
  const real = createRealDb();
  db = instrument(real.db);
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('u1','u@x.com','x',0)").run();
  sqlite.prepare("INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES ('d1','u1','p','ios','4.1.0',datetime('now'))").run();
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg-i','u1','lg1','L','CNY',1,datetime('now'))").run();
  sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('lg-i','u1','owner',datetime('now'))").run();
  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => { c.set('userId', 'u1'); c.set('scopes', ['app_write']); await next(); });
  app.route('/api/v1/sync', syncRouter);
  resetStats();
});

afterEach(() => sqlite.close());

const txChanges = (n: number) => Array.from({ length: n }, (_, i) => ({
  ledger_id: 'lg1', entity_type: 'transaction', entity_sync_id: `tx_${i}`, action: 'upsert',
  updated_at: new Date(Date.UTC(2026, 5, 1) + i * 1000).toISOString(),
  payload: { syncId: `tx_${i}`, type: 'expense', amount: 1, happenedAt: '2026-06-01T00:00:00Z', note: `n${i}` },
}));

const catChanges = (n: number) => Array.from({ length: n }, (_, i) => ({
  ledger_id: 'lg1', entity_type: 'category', entity_sync_id: `cat_${i}`, action: 'upsert',
  updated_at: new Date(Date.UTC(2026, 6, 1) + i * 1000).toISOString(),
  payload: { syncId: `cat_${i}`, name: `C${i}`, kind: 'expense', level: 1, sortOrder: i },
}));

describe('sync push D1 调用预算（免费档 50 次/请求）', () => {
  it('100 笔交易一次推送 ≤ 50 次', async () => {
    const calls = await push(txChanges(100));
    expect(calls, `D1 calls=${calls}`).toBeLessThanOrEqual(BUDGET);
    const cnt = sqlite.prepare('SELECT COUNT(*) AS cnt FROM read_tx_projection WHERE ledger_id = ?').get('lg-i') as { cnt: number };
    expect(cnt.cnt).toBe(100);
  });

  it('100 个分类一次推送 ≤ 50 次，且层级关系落库正确', async () => {
    const changes: Array<Record<string, unknown>> = catChanges(100);
    // 1 个子分类挂在 cat_0 下，验证内存父级解析与 SQL 语义一致
    changes.push({
      ledger_id: 'lg1', entity_type: 'category', entity_sync_id: 'cat_child', action: 'upsert',
      updated_at: new Date(Date.UTC(2026, 6, 2)).toISOString(),
      payload: { syncId: 'cat_child', name: 'Child', kind: 'expense', level: 2, parentName: 'C0', sortOrder: 200 },
    });
    const calls = await push(changes);
    expect(calls, `D1 calls=${calls}`).toBeLessThanOrEqual(BUDGET);
    const child = sqlite.prepare(
      'SELECT parent_sync_id, parent_name FROM user_category_projection WHERE user_id = ? AND sync_id = ?',
    ).get('u1', 'cat_child') as { parent_sync_id: string | null; parent_name: string | null };
    expect(child).toEqual({ parent_sync_id: 'cat_0', parent_name: 'C0' });
  });

  it('同批同实体两次变更按顺序 merge（批内可见性）', async () => {
    const base = Date.UTC(2026, 8, 1);
    await push([
      {
        ledger_id: 'lg1', entity_type: 'transaction', entity_sync_id: 'tx_dup', action: 'upsert',
        updated_at: new Date(base).toISOString(),
        payload: { syncId: 'tx_dup', type: 'expense', amount: 10, happenedAt: '2026-09-01T00:00:00Z', note: 'keep-me' },
      },
      {
        ledger_id: 'lg1', entity_type: 'transaction', entity_sync_id: 'tx_dup', action: 'upsert',
        updated_at: new Date(base + 1000).toISOString(),
        payload: { syncId: 'tx_dup', amount: 20 },
      },
    ] as Array<Record<string, unknown>>);
    const row = sqlite.prepare(
      'SELECT amount, note, happened_at FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?',
    ).get('lg-i', 'tx_dup') as { amount: number; note: string | null; happened_at: string };
    // 第二次是 partial：金额更新，备注/时间沿用第一次的结果
    expect(row).toEqual({ amount: 20, note: 'keep-me', happened_at: '2026-09-01T00:00:00.000Z' });
  });

  it('100 笔仅带账户名/标签 UUID 的交易：批量解析仍 ≤ 50 次且结果正确', async () => {
    sqlite.prepare("INSERT INTO user_account_projection (sync_id, user_id, name, account_type, currency, initial_balance, hidden) VALUES ('acc_1','u1','现金','cash','CNY',0,0)").run();
    const tagId = '11111111-1111-4111-8111-111111111111';
    sqlite.prepare("INSERT INTO user_tag_projection (sync_id, user_id, name, color) VALUES (?, 'u1', '早餐', '#fff')").run(tagId);
    const changes = Array.from({ length: 100 }, (_, i) => ({
      ledger_id: 'lg1', entity_type: 'transaction', entity_sync_id: `tx2_${i}`, action: 'upsert',
      updated_at: new Date(Date.UTC(2026, 7, 1) + i * 1000).toISOString(),
      payload: {
        syncId: `tx2_${i}`, type: 'expense', amount: 1, happenedAt: '2026-07-01T00:00:00Z',
        accountName: '现金', tags: tagId, tagIds: [tagId],
      },
    }));
    const calls = await push(changes);
    expect(calls, `D1 calls=${calls}`).toBeLessThanOrEqual(BUDGET);
    const row = sqlite.prepare(
      'SELECT account_sync_id, tags_csv, tag_sync_ids_json FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?',
    ).get('lg-i', 'tx2_0') as { account_sync_id: string; tags_csv: string; tag_sync_ids_json: string };
    expect(row.account_sync_id).toBe('acc_1');
    expect(row.tags_csv).toBe('早餐');
    expect(JSON.parse(row.tag_sync_ids_json)).toEqual([tagId]);
  });
});
