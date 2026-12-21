/**
 * 移植上游 tests/test_category_icon_write_defaults.py（#175）。
 * Material 分类写入全路径补齐默认图标；显式图标/局部更新既有图标/custom/community 保持原样。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import syncRouter from '../src/routes/sync';
import writeRouter from '../src/routes/write';
import { applyUserChangeToProjection } from '../src/routes/sync/apply';
import { ensureMaterialCategoryIcon, isMaterialIconType } from '../src/services/category_icon';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>;

const USER = 'u1';
const DEVICE = 'd-app';
const LEDGER_EXT = 'lg1';

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, ?, 'x', 0)").run(USER, 'u1@example.com');
  sqlite.prepare(
    "INSERT INTO devices (id, user_id, name, platform, app_version, created_at) VALUES (?, ?, 'web', 'web', '4.2.0', '2026-01-01T00:00:00Z')"
  ).run(DEVICE, USER);
  sqlite.prepare(
    "INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('ledger-1', ?, ?, 'Main', 'CNY', 1, '2026-01-01T00:00:00Z')"
  ).run(USER, LEDGER_EXT);
  sqlite.prepare(
    "INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES ('ledger-1', ?, 'owner', '2026-01-01T00:00:00Z')"
  ).run(USER);
  app = new Hono<{ Bindings: { DB: D1Database; JWT_SECRET: string }; Variables: { userId: string; scopes?: string[] } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    c.set('scopes', ['app_write', 'web_write', 'web_read']);
    await next();
  });
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/write', writeRouter);
});

afterEach(() => sqlite.close());

async function web(method: string, path: string, body?: Record<string, unknown>) {
  const res = await app.request(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  }, { DB: db, JWT_SECRET: 'x' });
  return res;
}

async function pushCategory(syncId: string, payload: Record<string, unknown>) {
  const res = await app.request('/api/v1/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: DEVICE,
      return_results: true,
      changes: [{
        ledger_id: '__user_global__', scope: 'user', entity_type: 'category',
        entity_sync_id: syncId, action: 'upsert', updated_at: new Date().toISOString(),
        payload: { syncId, ...payload },
      }],
    }),
  }, { DB: db, JWT_SECRET: 'x' });
  expect(res.status, await res.clone().text()).toBe(200);
  const body = await res.json() as { accepted: number; rejected: number; results: any[] };
  expect(body.accepted, JSON.stringify(body)).toBe(1);
  return body;
}

function categoryRow(syncId: string): Record<string, unknown> {
  return sqlite.prepare(
    'SELECT icon, icon_type FROM user_category_projection WHERE user_id = ? AND sync_id = ?'
  ).get(USER, syncId) as Record<string, unknown>;
}

function latestCategoryPayload(syncId: string): Record<string, unknown> {
  const row = sqlite.prepare(
    "SELECT payload_json FROM sync_changes WHERE entity_type = 'category' AND entity_sync_id = ? ORDER BY change_id DESC LIMIT 1"
  ).get(syncId) as { payload_json: string } | undefined;
  return JSON.parse(row?.payload_json ?? '{}');
}

describe('ensureMaterialCategoryIcon 规则', () => {
  it('material 模式补默认图标，显式图标/ custom / community 保持原样', () => {
    expect(isMaterialIconType(null)).toBe(true);
    expect(isMaterialIconType('')).toBe(true);
    expect(isMaterialIconType('material')).toBe(true);
    expect(isMaterialIconType(' MATERIAL ')).toBe(true);
    expect(isMaterialIconType('custom')).toBe(false);
    expect(isMaterialIconType('community')).toBe(false);

    expect(ensureMaterialCategoryIcon({ name: '医疗', icon: null }).icon).toBe('medical_services');
    expect(ensureMaterialCategoryIcon({ name: '未知分类', icon: '   ', iconType: 'material' }).icon).toBe('circle');
    const explicit = { name: '医疗', icon: 'local_hospital', iconType: 'material' };
    expect(ensureMaterialCategoryIcon(explicit)).toBe(explicit);
    const defaultCat = { name: '医疗', icon: 'category', iconType: 'material' };
    expect(ensureMaterialCategoryIcon(defaultCat)).toBe(defaultCat);
    const custom = { name: '医疗', icon: null, iconType: 'custom', iconCloudFileId: 'f1' };
    expect(ensureMaterialCategoryIcon(custom)).toBe(custom);
    const community = { name: '医疗', icon: null, iconType: 'community' };
    expect(ensureMaterialCategoryIcon(community)).toBe(community);
  });
});

describe('Web 写接口分类默认 Material 图标', () => {
  it('create/update 补默认图标，显式/局部更新/custom 转 material 行为正确', async () => {
    const r1 = await web('POST', `/api/v1/write/ledgers/${LEDGER_EXT}/categories`, {
      base_change_id: 0, name: '医疗', kind: 'expense', level: 1,
    });
    expect(r1.status).toBe(200);
    const medId = (await r1.json() as { entity_id: string }).entity_id;
    expect(categoryRow(medId)).toMatchObject({ icon: 'medical_services' });
    expect(latestCategoryPayload(medId).icon).toBe('medical_services');

    const r2 = await web('POST', `/api/v1/write/ledgers/${LEDGER_EXT}/categories`, {
      base_change_id: 0, name: '自定义', kind: 'expense', level: 1,
      icon: null, icon_type: 'custom', icon_cloud_file_id: 'file-1',
    });
    expect(r2.status).toBe(200);
    const customId = (await r2.json() as { entity_id: string }).entity_id;
    expect(categoryRow(customId)).toMatchObject({ icon: null });
    expect(latestCategoryPayload(customId).icon).toBeNull();

    // 显式图标后仅改名：不得被覆盖/清空
    expect((await web('PATCH', `/api/v1/write/ledgers/${LEDGER_EXT}/categories/${medId}`, {
      base_change_id: 0, icon: 'local_hospital',
    })).status).toBe(200);
    expect((await web('PATCH', `/api/v1/write/ledgers/${LEDGER_EXT}/categories/${medId}`, {
      base_change_id: 0, name: '体检',
    })).status).toBe(200);
    expect(categoryRow(medId)).toMatchObject({ icon: 'local_hospital' });

    // custom 切回 material 且不带 icon → 自动补齐默认图标
    expect((await web('PATCH', `/api/v1/write/ledgers/${LEDGER_EXT}/categories/${customId}`, {
      base_change_id: 0, icon_type: 'material', icon: null,
    })).status).toBe(200);
    expect(categoryRow(customId)).toMatchObject({ icon: 'circle' });
    expect(latestCategoryPayload(customId).icon).toBe('circle');
  });
});

describe('sync push/apply 分类默认 Material 图标', () => {
  it('push 空 icon Material 分类事件/投影补默认图标；局部更新保留既有图标；custom/community 不动', async () => {
    await pushCategory('cat-med', {
      name: '医疗', kind: 'expense', level: 1, iconType: 'material', icon: null,
    });
    expect(categoryRow('cat-med')).toMatchObject({ icon: 'medical_services' });
    expect(latestCategoryPayload('cat-med').icon).toBe('medical_services');

    await pushCategory('cat-med', {
      name: '医疗', kind: 'expense', level: 1, icon: 'local_hospital',
    });
    await pushCategory('cat-med', { name: '医疗健康' });
    expect(categoryRow('cat-med')).toMatchObject({ icon: 'local_hospital' });
    expect('icon' in latestCategoryPayload('cat-med')).toBe(false);

    await pushCategory('cat-custom', {
      name: '医疗自定义', kind: 'expense', level: 1,
      iconType: 'custom', icon: null, iconCloudFileId: 'cf-1',
    });
    await pushCategory('cat-community', {
      name: '医院社区', kind: 'expense', level: 1,
      iconType: 'community', icon: null,
    });
    for (const sid of ['cat-custom', 'cat-community']) {
      expect(categoryRow(sid)).toMatchObject({ icon: null });
      expect(latestCategoryPayload(sid).icon).toBeNull();
    }
  });

  it('apply 兜底保留 custom 空 icon，Material 空 icon 补默认图标', async () => {
    await applyUserChangeToProjection(db, USER, {
      change_id: 8001,
      entity_type: 'category',
      entity_sync_id: 'apply-custom',
      action: 'upsert',
      payload: { syncId: 'apply-custom', name: '医院', kind: 'expense', level: 1, iconType: 'custom', icon: null },
    });
    expect(categoryRow('apply-custom')).toMatchObject({ icon: null });

    await applyUserChangeToProjection(db, USER, {
      change_id: 8002,
      entity_type: 'category',
      entity_sync_id: 'apply-material',
      action: 'upsert',
      payload: { syncId: 'apply-material', name: '医院', kind: 'expense', level: 1, icon: null },
    });
    expect(categoryRow('apply-material')).toMatchObject({ icon: 'medical_services' });
  });
});
