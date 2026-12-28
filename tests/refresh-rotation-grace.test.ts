import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFullAppHarness, initFullApp, fetchApp, type FullAppHarness } from './helpers/full-app';

let h: FullAppHarness;
let seq = 0;

beforeAll(async () => {
  h = createFullAppHarness();
  await initFullApp(h);
});

afterAll(() => h?.sqlite.close());

async function registerWeb(): Promise<{
  email: string;
  accessToken: string;
  refreshToken: string;
  deviceId: string;
}> {
  seq += 1;
  const email = `refresh-grace-${seq}@example.com`;
  const res = await fetchApp(h.env, 'POST', '/api/v1/auth/register',
    { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
    JSON.stringify({
      email, password: 'password123', client_type: 'web', device_name: 'BeeCount Web', platform: 'web',
    }));
  expect(res.status).toBe(200);
  const body = await res.json() as {
    access_token: string; refresh_token: string; device_id: string;
  };
  return {
    email,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    deviceId: body.device_id,
  };
}

async function refresh(refreshToken: string): Promise<Response> {
  return fetchApp(h.env, 'POST', '/api/v1/auth/refresh',
    { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
    JSON.stringify({ refresh_token: refreshToken }));
}

describe('refresh token rotation grace for multi-tab / lost-response retries', () => {
  it('recently rotated token can be retried within 60s grace and new token chain keeps working', async () => {
    const user = await registerWeb();
    const first = await refresh(user.refreshToken);
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { refresh_token: string; access_token: string };
    expect(firstBody.refresh_token).not.toBe(user.refreshToken);

    // 模拟多标签页/响应丢失：旧 token 刚被旋转吊销又到达，宽限期内仍应换发新 token
    const replay = await refresh(user.refreshToken);
    expect(replay.status).toBe(200);
    const replayBody = await replay.json() as { access_token: string; refresh_token: string };

    const next = await refresh(firstBody.refresh_token);
    expect(next.status).toBe(200);

    const profile = await fetchApp(h.env, 'GET', '/api/v1/profile/me', {
      Authorization: `Bearer ${replayBody.access_token}`,
      'CF-Connecting-IP': '127.0.0.1',
    });
    expect(profile.status).toBe(200);
  });

  it('concurrent refreshes with the same token all succeed', async () => {
    const user = await registerWeb();
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => refresh(user.refreshToken)),
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<{ refresh_token: string }>));
    expect(new Set(bodies.map((b) => b.refresh_token)).size).toBe(4);

    const followed = await refresh(bodies[bodies.length - 1].refresh_token);
    expect(followed.status).toBe(200);
  });

  it('revoked token older than the 60s grace window is rejected', async () => {
    const user = await registerWeb();
    const rotated = await refresh(user.refreshToken);
    expect(rotated.status).toBe(200);

    const oldHash = createHash('sha256').update(user.refreshToken).digest('hex');
    h.sqlite.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ?')
      .run(new Date(Date.now() - 2 * 60 * 1000).toISOString(), oldHash);

    const replay = await refresh(user.refreshToken);
    expect(replay.status).toBe(401);
  });

  it('logout revocation is immediate and does not get rotation grace', async () => {
    const user = await registerWeb();
    const logout = await fetchApp(h.env, 'POST', '/api/v1/auth/logout', {
      Authorization: `Bearer ${user.accessToken}`,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '127.0.0.1',
    }, JSON.stringify({ refresh_token: user.refreshToken }));
    expect(logout.status).toBe(200);

    const afterLogout = await refresh(user.refreshToken);
    expect(afterLogout.status).toBe(401);
  });
});
