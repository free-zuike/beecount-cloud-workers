/**
 * 移植上游 tests/test_category_sync_integrity.py（issue #126 / merged #171）。
 * 分类 upsert 完整性校验：空名/非法 kind/level/父级、自引用、有子分类保护、
 * 校验时机（幂等回放/删除冲突/LWW 之后）以及 apply 侧兜底。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';
import { applyUserChangeToProjection } from '../src/routes/sync/apply';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;

const USER = 'u1';
const DEVICE = 'd-app';

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, ?, 'x', 0)").run(USER, 'u1@example.com');
  sqlite.prepare(
    "INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES (?, ?, 'phone', 'ios', '4.2.0', '2026-01-01T00:00:00Z')"
  ).run(DEVICE, USER);
  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    c.set('scopes', ['app_write', 'web_write', 'web_read']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
});

afterEach(() => sqlite.close());

type PushChange = {
  sync_id: string;
  payload: Record<string, unknown>;
  action?: 'upsert' | 'delete';
  operation_id?: string;
  restore_after_change_id?: number;
  updated_at?: string;
};

async function pushChanges(changes: PushChange[]) {
  const now = Date.now();
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: DEVICE,
      return_results: true,
      changes: changes.map((ch, idx) => ({
        ledger_id: '__user_global__',
        scope: 'user',
        entity_type: 'category',
        entity_sync_id: ch.sync_id,
        action: ch.action ?? 'upsert',
        payload: { syncId: ch.sync_id, ...ch.payload },
        updated_at: ch.updated_at ?? new Date(now + idx * 1000).toISOString(),
        ...(ch.operation_id ? { operation_id: ch.operation_id } : {}),
        ...(ch.restore_after_change_id != null ? { restore_after_change_id: ch.restore_after_change_id } : {}),
      })),
    }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as {
    accepted: number; rejected: number; conflict_count: number;
    results: Array<{ status: string; reason: string | null; change_id: number | null; winner: any }>;
  };
}

async function pushOne(syncId: string, payload: Record<string, unknown>, extra: Partial<PushChange> = {}) {
  return pushChanges([{ sync_id: syncId, payload, ...extra }]);
}

function categoryRow(syncId: string): Record<string, unknown> | undefined {
  return sqlite.prepare(
    'SELECT name, kind, level, icon, icon_type, parent_name, parent_sync_id FROM user_category_projection WHERE user_id = ? AND sync_id = ?'
  ).get(USER, syncId) as Record<string, unknown> | undefined;
}

describe('分类同步完整性（移植上游 test_category_sync_integrity.py）', () => {
  it('拒绝空名称分类（空串/空白/缺失）', async () => {
    for (const [sid, payload] of [
      ['cat_empty', { name: '', kind: 'expense', level: 1 }],
      ['cat_blank', { name: '   ', kind: 'expense', level: 1 }],
      ['cat_no_name', { kind: 'expense', level: 1 }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await pushOne(sid, payload);
      expect(res.accepted).toBe(0);
      expect(res.rejected).toBe(1);
      expect(res.results[0].reason).toBe('invalid_category_name');
      expect(categoryRow(sid)).toBeUndefined();
    }
  });

  it('拒绝无父级/未知父级/kind 不符/父级为二级的二级分类', async () => {
    for (const [sid, payload] of [
      ['cat_orphan', { name: '外卖', kind: 'expense', level: 2 }],
      ['cat_bad', { name: '外卖', kind: 'expense', level: 2, parentSyncId: 'cat_missing', parentName: '不存在' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await pushOne(sid, payload);
      expect(res.accepted).toBe(0);
      expect(res.results[0].reason).toBe('invalid_category_parent');
      expect(categoryRow(sid)).toBeUndefined();
    }
    await pushOne('cat_income_parent', { name: '收入父级', kind: 'income', level: 1 });
    const wrongKind = await pushOne('cat_wrong_kind', {
      name: '外卖', kind: 'expense', level: 2,
      parentSyncId: 'cat_income_parent', parentName: '收入父级',
    });
    expect(wrongKind.results[0].reason).toBe('invalid_category_parent');

    await pushOne('cat_food', { name: '餐饮', kind: 'expense', level: 1 });
    await pushOne('cat_delivery', {
      name: '外卖', kind: 'expense', level: 2,
      parentSyncId: 'cat_food', parentName: '餐饮',
    });
    const nested = await pushOne('cat_nested', {
      name: '夜宵', kind: 'expense', level: 2,
      parentSyncId: 'cat_delivery', parentName: '外卖',
    });
    expect(nested.results[0].reason).toBe('invalid_category_parent');
    expect(categoryRow('cat_nested')).toBeUndefined();
  });

  it('合法二级分类规范化 parentName；仅 parentName 也可解析', async () => {
    await pushOne('cat_food', { name: '餐饮', kind: 'expense', level: 1 });
    const res = await pushOne('cat_delivery', {
      name: '外卖', kind: 'expense', level: 2,
      parentSyncId: 'cat_food', parentName: '写错的父级名',
    });
    expect(res.accepted).toBe(1);
    expect(categoryRow('cat_delivery')).toMatchObject({
      parent_sync_id: 'cat_food', parent_name: '餐饮',
    });
    const byName = await pushOne('cat_coffee', {
      name: '咖啡', kind: 'expense', level: 2, parentName: '餐饮',
    });
    expect(byName.accepted).toBe(1);
    expect(categoryRow('cat_coffee')).toMatchObject({
      parent_sync_id: 'cat_food', parent_name: '餐饮',
    });
  });

  it('局部更新保留现有父级；apply 侧兜底跳过非法分类', async () => {
    await pushOne('cat_food', { name: '餐饮', kind: 'expense', level: 1 });
    await pushOne('cat_delivery', {
      name: '外卖', kind: 'expense', level: 2,
      parentSyncId: 'cat_food', parentName: '餐饮',
    });
    const res = await pushOne('cat_delivery', { name: '外卖2' });
    expect(res.accepted).toBe(1);
    expect(categoryRow('cat_delivery')).toMatchObject({
      name: '外卖2', level: 2, parent_sync_id: 'cat_food', parent_name: '餐饮',
    });

    await applyUserChangeToProjection(db, USER, {
      change_id: 9999,
      entity_type: 'category',
      entity_sync_id: 'bad_cat',
      action: 'upsert',
      payload: { syncId: 'bad_cat', name: '', kind: 'expense', level: 1 },
    });
    expect(categoryRow('bad_cat')).toBeUndefined();
  });

  it('拒绝自引用父级', async () => {
    await pushOne('cat_food', { name: '餐饮', kind: 'expense', level: 1 });
    const res = await pushOne('cat_food', {
      name: '餐饮', kind: 'expense', level: 2, parentSyncId: 'cat_food',
    });
    expect(res.accepted).toBe(0);
    expect(res.results[0].reason).toBe('invalid_category_parent');
    expect(categoryRow('cat_food')).toMatchObject({ level: 1, parent_sync_id: null });
  });

  it('拒绝有子分类的分类降级或改 kind', async () => {
    await pushOne('cat_food', { name: '餐饮', kind: 'expense', level: 1 });
    await pushOne('cat_other', { name: '生活', kind: 'expense', level: 1 });
    await pushOne('cat_delivery', {
      name: '外卖', kind: 'expense', level: 2, parentSyncId: 'cat_food',
    });
    const demote = await pushOne('cat_food', {
      name: '餐饮', kind: 'expense', level: 2, parentSyncId: 'cat_other',
    });
    expect(demote.accepted).toBe(0);
    expect(demote.results[0].reason).toBe('invalid_category_parent');
    const retype = await pushOne('cat_food', { name: '餐饮', kind: 'income', level: 1 });
    expect(retype.accepted).toBe(0);
    expect(retype.results[0].reason).toBe('invalid_category_parent');
    expect(categoryRow('cat_food')).toMatchObject({ level: 1, kind: 'expense' });
  });

  it('拒绝非法 level/kind 与一级分类携带父级', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['cat_lvl3', { name: '三级', kind: 'expense', level: 3 }, 'invalid_category_level'],
      ['cat_lvl_bool', { name: '布尔', kind: 'expense', level: true }, 'invalid_category_level'],
      ['cat_bad_kind', { name: '坏类型', kind: 'bogus', level: 1 }, 'invalid_category_kind'],
      ['cat_lvl1_parent', { name: '一级带父', kind: 'expense', level: 1, parentSyncId: 'missing' }, 'invalid_category_parent'],
    ];
    for (const [sid, payload, reason] of cases) {
      const res = await pushOne(sid, payload);
      expect(res.accepted).toBe(0);
      expect(res.results[0].reason).toBe(reason);
      expect(categoryRow(sid)).toBeUndefined();
    }
  });

  it('已删分类局部更新走 entity_deleted 冲突 + winner', async () => {
    await pushOne('cat_del', { name: '餐饮', kind: 'expense', level: 1 });
    await pushOne('cat_del', {}, { action: 'delete' });
    const res = await pushOne('cat_del', { syncId: 'cat_del', icon: 'restaurant' });
    expect(res.accepted).toBe(0);
    expect(res.conflict_count).toBe(1);
    expect(res.results[0].status).toBe('conflict');
    expect(res.results[0].reason).toBe('entity_deleted');
    expect(res.results[0].winner).not.toBeNull();
  });

  it('operation_id 幂等重放在父分类删除后仍返回原回执', async () => {
    await pushOne('cat_food', { name: '餐饮', kind: 'expense', level: 1 });
    const first = await pushOne('cat_delivery', {
      name: '外卖', kind: 'expense', level: 2, parentSyncId: 'cat_food',
    }, { operation_id: 'op-create-child-1' });
    expect(first.accepted).toBe(1);
    const firstChangeId = first.results[0].change_id;
    await pushOne('cat_food', {}, { action: 'delete' });
    const replay = await pushOne('cat_delivery', {
      name: '外卖', kind: 'expense', level: 2, parentSyncId: 'cat_food',
    }, { operation_id: 'op-create-child-1' });
    expect(replay.accepted).toBe(1);
    expect(replay.rejected).toBe(0);
    expect(replay.results[0].status).toBe('accepted');
    expect(replay.results[0].change_id).toBe(firstChangeId);
  });
});
