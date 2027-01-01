import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFullAppHarness, initFullApp, fetchApp, type FullAppHarness } from './helpers/full-app';
import { insertRow } from './mcp-harness';
import { annualStoryBounds } from '../src/lib/annual-story';

let h: FullAppHarness;
let token = '';
let uid = '';
let otherToken = '';

async function call(method: string, path: string, bearer = token, body?: unknown) {
  return fetchApp(
    h.env,
    method,
    path,
    {
      Authorization: `Bearer ${bearer}`,
      'CF-Connecting-IP': '127.0.0.1',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body !== undefined ? JSON.stringify(body) : null,
  );
}

async function registerAndLogin(email: string): Promise<{ token: string; uid: string }> {
  const reg = await fetchApp(h.env, 'POST', '/api/v1/auth/register',
    { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
    JSON.stringify({ email, password: 'password123', client_type: 'web', device_name: 'CI' }));
  expect(reg.status).toBeLessThan(300);
  const login = await fetchApp(h.env, 'POST', '/api/v1/auth/login',
    { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
    JSON.stringify({ email, password: 'password123', client_type: 'web' }));
  const data = await login.json() as { access_token: string };
  const row = h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string };
  return { token: data.access_token, uid: row.id };
}

function seedAnnual(): void {
  insertRow(h.sqlite, 'ledgers', {
    id: 'L24-i', user_id: uid, external_id: 'L24', name: '年度账本', currency: 'CNY',
    month_start_day: 10, created_at: '2024-01-01T00:00:00Z',
  });
  insertRow(h.sqlite, 'ledger_members', {
    ledger_id: 'L24-i', user_id: uid, role: 'owner', joined_at: '2024-01-01T00:00:00Z',
  });
  const rows: Array<[string, string, number, string, string, string, string, number]> = [
    ['ann1', 'income', 1.05, '2023-01-09T16:00:00Z', 'c2', '工资', 'income', 0],
    ['ann2', 'expense', 1.05, '2024-01-09T16:00:00Z', 'c1', '餐饮', 'expense', 0],
    ['ann3', 'expense', 1.05, '2024-02-29T08:00:00Z', 'c1', '餐饮', 'expense', 1],
    ['ann4', 'transfer', 1.05, '2024-06-10T00:00:00Z', 'c1', '餐饮', 'expense', 0],
    ['ann5', 'income', 1.05, '2025-01-09T15:59:59Z', 'c2', '工资', 'income', 0],
    ['ann6', 'expense', 1.05, '2025-01-09T16:00:00Z', 'c1', '餐饮', 'expense', 0],
  ];
  rows.forEach(([sync, kind, amount, happened, cat, cname, ckind, ex], idx) => {
    insertRow(h.sqlite, 'read_tx_projection', {
      sync_id: sync, user_id: uid, ledger_id: 'L24-i', tx_type: kind, amount,
      happened_at: happened, note: 'PRIVATE_NOTE', category_sync_id: cat,
      category_name: cname, category_kind: ckind, account_sync_id: 'a1',
      account_name: 'PRIVATE_ACCOUNT', currency_code: 'CNY', native_amount: null,
      tx_index: idx, created_by_user_id: uid, source_change_id: 0,
      exclude_from_stats: ex, exclude_from_budget: 0,
    });
  });
}

beforeAll(async () => {
  h = createFullAppHarness();
  await initFullApp(h);
  const owner = await registerAndLogin('annual@example.com');
  token = owner.token;
  uid = owner.uid;
  const other = await registerAndLogin('stranger-annual@example.com');
  otherToken = other.token;
  seedAnnual();
});

afterAll(() => h?.sqlite.close());

describe('年度报告（移植上游 tests/test_annual_story.py）', () => {
  it('范围边界、隐私字段与预览', async () => {
    const params = '/api/v1/read/ledgers/L24/annual-story?year=2024&zone=Asia/Shanghai';
    const res = await call('GET', params);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const text = await res.text();
    expect(text).not.toContain('PRIVATE_');
    const data = JSON.parse(text);
    expect(data.firstDay).toBe(10);
    expect(data.entries).toBe(2);
    expect(data.active).toBe(2);
    expect(data.days).toHaveLength(366);
    expect(data.days[0]).toBe(1);
    expect(data.days[data.days.length - 1]).toBe(1);
    expect(data.totals).toEqual(['105', '105']);
    expect(data.previous).toEqual(['105', '0']);
    expect(data.hours[0]).toBe(1);
    expect(data.categories[0].name).toBe('餐饮');

    const preview = await call('GET', `${params}&preview=true`);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ active: 2, entries: 2 });

    const invalidZone = await call('GET', '/api/v1/read/ledgers/L24/annual-story?year=2024&zone=Invalid/Zone');
    expect(invalidZone.status).toBe(422);
    const missingYear = await call('GET', '/api/v1/read/ledgers/L24/annual-story?zone=Asia/Shanghai');
    expect(missingYear.status).toBe(422);
    const empty = await call('GET', '/api/v1/read/ledgers/L24/annual-story?year=2019&zone=Asia/Shanghai');
    expect(empty.status).toBe(200);
    expect(await empty.json()).toBeNull();
    const stranger = await call('GET', params, otherToken);
    expect(stranger.status).toBe(404);
  });

  it('进行中的年份（cutoff = now，毫秒非零）不 500', async () => {
    // 回归：annualStoryBounds 用 now 构造 prevCutoffParts 时毫秒非零；旧实现
    // wallTimeCandidates 回代丢掉毫秒 → 0 候选 → wallTimeToUtc 抛错 → 500。
    const nowMs = Date.UTC(2026, 5, 1, 0, 0, 0, 123);
    const bounds = annualStoryBounds(2026, 10, 'Asia/Shanghai', nowMs);
    expect(bounds.cutoffMs).toBe(nowMs);
    expect(bounds.prevCutoffMs).toBe(Date.UTC(2025, 5, 1, 0, 0, 0, 123));

    const now = new Date();
    const y = now.getUTCFullYear();
    // month_start_day=10：选一个「起始日 <= now < 结束日」的年份，使 cutoff=now
    const targetYear = now.getTime() >= Date.UTC(y, 0, 10) ? y : y - 1;
    const res = await call('GET', `/api/v1/read/ledgers/L24/annual-story?year=${targetYear}&zone=Asia/Shanghai`);
    expect(res.status).toBe(200);
  });

  it('外币缺少 native_amount 时隐藏所有部分汇总', async () => {
    insertRow(h.sqlite, 'read_tx_projection', {
      sync_id: 'ann-missing', user_id: uid, ledger_id: 'L24-i', tx_type: 'expense', amount: 0.03,
      happened_at: '2024-02-29T08:00:00Z', category_sync_id: 'c1', category_name: '餐饮',
      category_kind: 'expense', account_sync_id: 'a1', account_name: '现金',
      currency_code: 'USD', native_amount: null, tx_index: 99, created_by_user_id: uid,
      source_change_id: 0, exclude_from_stats: 0, exclude_from_budget: 0,
    });
    const res = await call('GET', '/api/v1/read/ledgers/L24/annual-story?year=2024&zone=Asia/Shanghai');
    const data = await res.json() as Record<string, unknown>;
    expect(data.entries).toBe(3);
    expect(data.missing).toBe(1);
    expect(data.months).toBeNull();
    expect(data.totals).toBeNull();
    expect(data.previous).toBeNull();
    expect(data.categories).toEqual([]);
    h.sqlite.prepare("DELETE FROM read_tx_projection WHERE sync_id = 'ann-missing'").run();
  });

  it('年度邀请跨端共享与生命周期', async () => {
    const route = '/api/v1/profile/annual-reminder';
    const send = async (action: string, year = 2024) => {
      const r = await call('POST', route, token, { action, year });
      expect(r.status).toBe(200);
      expect(r.headers.get('cache-control')).toContain('no-store');
      return r.json() as Promise<Record<string, any>>;
    };
    expect(await send('status')).toEqual({
      granted: false, muted: false, shownYear: 0, shownAt: 0, viewedYear: 0, hiddenYear: 0,
    });
    expect((await send('claim')).granted).toBe(true);
    expect((await send('claim')).granted).toBe(false);
    expect((await send('status')).shownAt).toBeGreaterThan(0);
    expect((await send('mute')).muted).toBe(true);
    expect((await send('claim', 2025)).granted).toBe(false);
    const undone = await send('undo');
    expect(undone.muted).toBe(false);
    expect(undone.hiddenYear).toBe(0);
    await send('mute');
    expect((await send('enable')).hiddenYear).toBe(2024);
    await send('view', 2026);
    expect((await send('view', 2024)).viewedYear).toBe(2026);
    expect((await send('hide', 2027)).hiddenYear).toBe(2027);
    expect((await send('claim', 2027)).granted).toBe(false);
    const invalid = await call('POST', route, token, { action: 'claim', year: 1900 });
    expect(invalid.status).toBe(422);
  });

  it('并发 claim 只有一次授权且 shownAt 一致', async () => {
    const other = await registerAndLogin('parallel-annual@example.com');
    const route = '/api/v1/profile/annual-reminder';
    const results = await Promise.all(
      Array.from({ length: 4 }, () => call('POST', route, other.token, { action: 'claim', year: 2025 })
        .then((r) => r.json() as Promise<Record<string, any>>)),
    );
    expect(results.filter((r) => r.granted)).toHaveLength(1);
    expect(new Set(results.map((r) => r.shownAt)).size).toBe(1);
  });
});
