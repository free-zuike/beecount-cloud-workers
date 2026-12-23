import { describe, it, expect, beforeEach } from 'vitest';
import { createTestEnv, registerTestUser, loginTestUser } from './helpers/test-env';

// #158（上游 profile.py `_patched_appearance`）：记账分类排序偏好经
// `appearance.recording_category_sort` 独立同步 ——
// - recording_category_sort 单独更新时不清空其它 appearance 键；
// - 老设备上报不含该键的旧 appearance 快照时，不覆盖服务端已有的排序偏好；
// - appearance 传 {} 视为清空整个 appearance；传 null / 缺省视为不改；
// - 新 profile 首次只带排序字段也能落库；非法枚举 422。
let env: Awaited<ReturnType<typeof createTestEnv>>;
let token: string;

beforeEach(async () => {
  env = await createTestEnv();
  await registerTestUser(env.app, 'sort@example.com');
  token = (await loginTestUser(env.app, 'sort@example.com')).body.access_token;
});

async function patch(body: Record<string, unknown>) {
  return env.app.request('/api/v1/profile/me', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function getAppearance(): Promise<Record<string, unknown> | null> {
  const res = await env.app.request('/api/v1/profile/me', { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return (await res.json() as { appearance: Record<string, unknown> | null }).appearance;
}

describe('profile 记账分类排序偏好同步（#158）', () => {
  it('单独更新 recording_category_sort：新建 profile 也能落库，读取随 appearance 下发', async () => {
    const r = await patch({ recording_category_sort: 'count' });
    expect(r.status).toBe(200);
    expect((await r.json() as { appearance: Record<string, unknown> }).appearance).toEqual({ recording_category_sort: 'count' });
    expect(await getAppearance()).toEqual({ recording_category_sort: 'count' });
  });

  it('合并语义：保留其它 appearance 键；旧快照不覆盖排序；显式排序字段优先', async () => {
    await patch({ appearance: { sidebar_collapsed: true } });
    await patch({ recording_category_sort: 'recent' });
    expect(await getAppearance()).toEqual({ sidebar_collapsed: true, recording_category_sort: 'recent' });

    // 老设备上报不含排序键的旧快照 → 服务端排序偏好保留
    await patch({ appearance: { sidebar_collapsed: false, compact_mode: true } });
    expect(await getAppearance()).toEqual({ sidebar_collapsed: false, compact_mode: true, recording_category_sort: 'recent' });

    // 带了同名字段的 appearance 也不能覆盖；独立字段优先
    await patch({ appearance: { recording_category_sort: 'custom' }, recording_category_sort: 'count' });
    expect(await getAppearance()).toEqual({ recording_category_sort: 'count' });
  });

  it('appearance 传 {} 清空整个 appearance；null / 缺省不改；其它字段部分更新不清空', async () => {
    await patch({ appearance: { sidebar_collapsed: true }, recording_category_sort: 'custom' });
    await patch({ appearance: null, display_name: 'nick' });
    expect(await getAppearance()).toEqual({ sidebar_collapsed: true, recording_category_sort: 'custom' });
    await patch({ theme_primary_color: '#123456' });
    expect(await getAppearance()).toEqual({ sidebar_collapsed: true, recording_category_sort: 'custom' });

    await patch({ appearance: {} });
    expect(await getAppearance()).toBeNull();
  });

  it('非法枚举 → 422', async () => {
    const r = await patch({ recording_category_sort: 'alphabetical' });
    expect(r.status).toBe(422);
    expect(await getAppearance()).toBeNull();
  });

  it('落库字符串按 key 排序（对齐上游 _dump_appearance_json 的 sort_keys=True）', async () => {
    await patch({ appearance: { theme_primary_color: '#111111', sidebar_collapsed: true, compact_mode: false } });
    await patch({ recording_category_sort: 'count' });
    await patch({ ai_config: { provider: 'x', model: 'm', api_key: 'k' } });
    const me = await env.app.request('/api/v1/profile/me', { headers: { Authorization: `Bearer ${token}` } });
    const userId = (await me.json() as { user_id: string }).user_id;
    const row = await env.db.prepare(
      'SELECT appearance_json, ai_config_json FROM user_profiles WHERE user_id = ?',
    ).bind(userId).first<{ appearance_json: string; ai_config_json: string }>();
    expect(row?.appearance_json).toBe(
      '{"compact_mode": false, "recording_category_sort": "count", "sidebar_collapsed": true, "theme_primary_color": "#111111"}',
    );
    expect(row?.ai_config_json).toBe('{"api_key": "k", "model": "m", "provider": "x"}');
  });
});
