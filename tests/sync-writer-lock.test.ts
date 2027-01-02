/**
 * 并发 push 串行化回归（对齐上游 lock_sync_writer）：
 * 预览实测：两设备并发推同一交易（旧/新时间戳）时都读不到对方的变更，双双 accepted，
 * 旧时间戳可能后落库覆盖新值。修复：push 全程持有 BeeCountDO 分布式写者锁。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';

const USER = 'user-lock';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: never; Variables: { userId: string } }>;
let lockStats: { lockCalls: number; unlockCalls: number; acquired: number; concurrent: number; maxConcurrent: number };
let lockNs: DurableObjectNamespace;

function makeLockDo() {
  let lock: { holder: string; at: number; ttl: number } | null = null;
  const stats = { lockCalls: 0, unlockCalls: 0, acquired: 0, concurrent: 0, maxConcurrent: 0 };
  const ns = {
    idFromName: (name: string) => ({ toString: () => name }),
    get: () => ({
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const url = new URL(typeof input === 'string' ? input : String(input));
        if (url.pathname.endsWith('/lock')) {
          stats.lockCalls++;
          const body = JSON.parse(String(init?.body ?? '{}'));
          const now = Date.now();
          if (!lock || now - lock.at >= lock.ttl) {
            lock = { holder: String(body.holder), at: now, ttl: Number(body.ttlMs) || 30000 };
            stats.acquired++;
            stats.concurrent++;
            stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.concurrent);
            return Response.json({ acquired: true });
          }
          return Response.json({ acquired: false });
        }
        if (url.pathname.endsWith('/unlock')) {
          stats.unlockCalls++;
          const body = JSON.parse(String(init?.body ?? '{}'));
          if (lock && lock.holder === body.holder) {
            lock = null;
            stats.concurrent = Math.max(0, stats.concurrent - 1);
            return Response.json({ released: true });
          }
          return Response.json({ released: false }, { status: 409 });
        }
        return new Response('not found', { status: 404 });
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, stats };
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  const fake = makeLockDo();
  lockStats = fake.stats;
  lockNs = fake.ns;
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, 'lock@test.local', 'x', 0)").run(USER);
  sqlite.prepare(
    "INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('ledger-1', ?, 'L1', 'Lock', 'CNY', 1, '2026-01-01T00:00:00Z')"
  ).run(USER);
  sqlite.prepare(
    "INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('ledger-1', ?, 'owner', '2026-01-01T00:00:00Z')"
  ).run(USER);
  for (const dev of ['d1', 'd2']) {
    sqlite.prepare(
      "INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES (?, ?, ?, 'ios', '4.3.0', '2026-01-01T00:00:00Z')"
    ).run(dev, USER, dev);
  }
  app = new Hono<{ Bindings: never; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
});

afterEach(() => sqlite.close());

const env = () => ({ DB: db, BEECOUNT_DO: lockNs, JWT_SECRET: 'x' } as never);

function pushBody(deviceId: string, payload: Record<string, unknown>, updatedAt: string) {
  return JSON.stringify({
    device_id: deviceId,
    return_results: true,
    changes: [{
      ledger_id: 'L1', entity_type: 'transaction', entity_sync_id: 'race-tx',
      action: 'upsert', payload, updated_at: updatedAt,
    }],
  });
}

describe('POST /sync/push 并发写者锁（对齐上游 lock_sync_writer）', () => {
  it('并发推同一交易的旧/新版本：串行化后最终投影保留较新时间戳，且锁互斥', async () => {
    const now = Date.now();
    const reqOld = app.request('/api/v1/sync/push', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'd1' },
      body: pushBody('d1', { syncId: 'race-tx', type: 'expense', amount: 10, happenedAt: '2027-01-01T00:00:00.000Z', note: 'old' }, new Date(now + 1000).toISOString()),
    }, env());
    const reqNew = app.request('/api/v1/sync/push', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-ID': 'd2' },
      body: pushBody('d2', { syncId: 'race-tx', type: 'expense', amount: 20, happenedAt: '2027-01-01T00:00:00.000Z', note: 'new' }, new Date(now + 2000).toISOString()),
    }, env());
    const [r1, r2] = await Promise.all([reqOld, reqNew]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const row = sqlite.prepare("SELECT note, amount, source_change_id FROM read_tx_projection WHERE ledger_id='ledger-1' AND sync_id='race-tx'").get() as
      { note: string; amount: number; source_change_id: number } | undefined;
    expect(row).toBeDefined();
    expect(row!.note).toBe('new');
    expect(row!.amount).toBe(20);

    // 两个 push 都真正获取并释放了互斥锁，且同一时刻只有一个持锁者
    expect(lockStats.acquired).toBeGreaterThanOrEqual(2);
    expect(lockStats.unlockCalls).toBe(lockStats.acquired);
    expect(lockStats.maxConcurrent).toBe(1);
  });
});
