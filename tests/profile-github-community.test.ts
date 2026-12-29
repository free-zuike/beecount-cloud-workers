import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFullAppHarness, initFullApp, fetchApp, type FullAppHarness } from './helpers/full-app';
import { getWsManager } from '../src/lib/ws-manager';

let h: FullAppHarness;
let seq = 0;

beforeAll(async () => {
  h = createFullAppHarness();
  await initFullApp(h);
});

afterAll(() => h?.sqlite.close());

async function registerLogin(clientType: 'app' | 'web', email: string, deviceId: string) {
  if (clientType === 'app') {
    const res = await fetchApp(h.env, 'POST', '/api/v1/auth/register',
      { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      JSON.stringify({ email, password: 'password123', client_type: 'app', device_id: deviceId, device_name: 'test' }));
    expect(res.status).toBe(200);
  }
  const login = await fetchApp(h.env, 'POST', '/api/v1/auth/login',
    { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
    JSON.stringify({ email, password: 'password123', client_type: clientType, device_id: deviceId, device_name: 'test', platform: clientType }));
  expect(login.status).toBe(200);
  const body = await login.json() as { access_token: string };
  const row = h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string };
  return { token: body.access_token, userId: row.id };
}

async function getMe(token: string) {
  return fetchApp(h.env, 'GET', '/api/v1/profile/me', {
    Authorization: `Bearer ${token}`, 'CF-Connecting-IP': '127.0.0.1',
  });
}

async function patchMe(token: string, body: Record<string, unknown>) {
  return fetchApp(h.env, 'PATCH', '/api/v1/profile/me', {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1',
  }, JSON.stringify(body));
}

function sampleGithubCommunity(token = 'github_pat_secret_test_token_12345') {
  return {
    version: 1,
    token,
    tokenInvalid: false,
    updatedAt: '2026-12-29T12:00:00Z',
    profile: {
      login: 'beecount-fan',
      avatarUrl: 'https://avatars.githubusercontent.com/u/12345?v=4',
      starredRepos: ['TNT-Likely/BeeCount', 'TNT-Likely/BeeCount-Cloud'],
      contributions: { prsMerged: 3, issuesOpened: 5 },
      badges: ['stargazer', 'contributor'],
      tier: 'core_supporter',
    },
    prefs: { showOnProfile: true, showBadgeInHeader: true, highlightStyle: 'gold' },
  };
}

describe('profile.github_community 跨端同步（对齐上游 #193）', () => {
  it('GET /profile/me 初始返回 github_community: null', async () => {
    seq += 1;
    const email = `gh-init-${seq}@example.com`;
    const user = await registerLogin('app', email, `d-init-${seq}`);
    const res = await getMe(user.token);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect('github_community' in body).toBe(true);
    expect(body.github_community).toBeNull();
  });

  it('App/Web 双端 PATCH/GET 往返同步完整结构', async () => {
    seq += 1;
    const email = `gh-rt-${seq}@example.com`;
    const appUser = await registerLogin('app', email, `d-app-${seq}`);
    const webUser = await registerLogin('web', email, `d-web-${seq}`);
    const payload = sampleGithubCommunity();

    const rPatch = await patchMe(appUser.token, { github_community: payload });
    expect(rPatch.status).toBe(200);
    expect((await rPatch.json() as any).github_community).toEqual(payload);

    for (const token of [appUser.token, webUser.token]) {
      const res = await getMe(token);
      expect(res.status).toBe(200);
      expect((await res.json() as any).github_community).toEqual(payload);
    }

    const updated = { ...payload, tokenInvalid: true, updatedAt: '2026-12-29T15:00:00Z' };
    const rWeb = await patchMe(webUser.token, { github_community: updated });
    expect(rWeb.status).toBe(200);
    expect((await rWeb.json() as any).github_community).toEqual(updated);
    expect((await (await getMe(appUser.token)).json() as any).github_community).toEqual(updated);
  });

  it('部分更新 display_name/appearance 不清除 github_community 且 appearance 保留排序字段', async () => {
    seq += 1;
    const email = `gh-keep-${seq}@example.com`;
    const user = await registerLogin('app', email, `d-keep-${seq}`);
    const ghPayload = sampleGithubCommunity();
    const init = await patchMe(user.token, {
      display_name: '小蜜蜂',
      appearance: { header_decoration_style: 'minimal', compact_amount: true },
      recording_category_sort: 'count',
      github_community: ghPayload,
    });
    expect(init.status).toBe(200);

    const name = await patchMe(user.token, { display_name: '蜂蜜达人' });
    let body = await name.json() as any;
    expect(body.display_name).toBe('蜂蜜达人');
    expect(body.github_community).toEqual(ghPayload);
    expect(body.appearance).toEqual({
      header_decoration_style: 'minimal',
      compact_amount: true,
      recording_category_sort: 'count',
    });

    const app = await patchMe(user.token, {
      appearance: { header_decoration_style: 'none', compact_amount: false },
    });
    body = await app.json() as any;
    expect(body.display_name).toBe('蜂蜜达人');
    expect(body.github_community).toEqual(ghPayload);
    expect(body.appearance).toEqual({
      header_decoration_style: 'none',
      compact_amount: false,
      recording_category_sort: 'count',
    });

    const got = await (await getMe(user.token)).json() as any;
    expect(got.github_community).toEqual(ghPayload);
    expect(got.appearance).toEqual({
      header_decoration_style: 'none',
      compact_amount: false,
      recording_category_sort: 'count',
    });
  });

  it('PATCH github_community={} 彻底清空为 null，并保留其它字段', async () => {
    seq += 1;
    const email = `gh-clear-${seq}@example.com`;
    const user = await registerLogin('app', email, `d-clear-${seq}`);
    await patchMe(user.token, { display_name: '保留昵称', github_community: sampleGithubCommunity() });
    const clear = await patchMe(user.token, { github_community: {} });
    expect(clear.status).toBe(200);
    const body = await clear.json() as any;
    expect('github_community' in body).toBe(true);
    expect(body.github_community).toBeNull();
    expect(body.display_name).toBe('保留昵称');
    expect((await (await getMe(user.token)).json() as any).github_community).toBeNull();
    const row = h.sqlite.prepare('SELECT github_community_json FROM user_profiles WHERE user_id = ?')
      .get(user.userId) as { github_community_json: string | null };
    expect(row.github_community_json).toBeNull();
  });

  it('Token 不进 WS 广播/跨用户隔离/损坏 JSON 返回 null', async () => {
    seq += 1;
    const email = `gh-sec-${seq}@example.com`;
    const user = await registerLogin('app', email, `d-sec-${seq}`);
    const otherEmail = `gh-other-${seq}@example.com`;
    const other = await registerLogin('app', otherEmail, `d-other-${seq}`);
    const secret = 'github_pat_secret_test_token_12345';
    const payload = sampleGithubCommunity(secret);

    const captured: Array<[string, Record<string, unknown>]> = [];
    const mgr = getWsManager();
    const spy = vi.spyOn(mgr, 'broadcastToUser').mockImplementation(async (uid: string, msg: Record<string, unknown>) => {
      captured.push([uid, msg]);
    });
    try {
      const res = await patchMe(user.token, { github_community: payload });
      expect(res.status).toBe(200);
      expect((await res.json() as any).github_community.token).toBe(secret);
      expect(captured).toHaveLength(1);
      const [uid, msg] = captured[0];
      expect(uid).toBe(user.userId);
      expect(msg.type).toBe('profile_change');
      expect('github_community' in msg).toBe(false);
      expect(msg.github_community_updated).toBe(true);
      expect(JSON.stringify(msg)).not.toContain(secret);

      const otherMe = await getMe(other.token);
      expect((await otherMe.json() as any).github_community).toBeNull();

      h.sqlite.prepare('UPDATE user_profiles SET github_community_json = ? WHERE user_id = ?')
        .run(`{"token":"${secret}"`, user.userId);
      const broken = await getMe(user.token);
      expect(broken.status).toBe(200);
      expect((await broken.json() as any).github_community).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});
