import { createHash, createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFullAppHarness, initFullApp, fetchApp, type FullAppHarness } from './helpers/full-app';
import { insertRow } from './mcp-harness';

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function legacyJwt(secret: string, payload: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

let h: FullAppHarness;

beforeAll(async () => {
  h = createFullAppHarness();
  await initFullApp(h);
});

afterAll(() => h?.sqlite.close());

describe('legacy Web refresh token scope migration', () => {
  it('old app_write/no client_type refresh token upgrades to web scopes on refresh', async () => {
    const email = 'legacy-scope@example.com';
    const reg = await fetchApp(h.env, 'POST', '/api/v1/auth/register',
      { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      JSON.stringify({
        email, password: 'password123', client_type: 'web', device_name: 'BeeCount Web', platform: 'web',
      }));
    expect(reg.status).toBe(200);
    const user = h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string };
    const device = h.sqlite.prepare('SELECT id FROM devices WHERE user_id = ? LIMIT 1').get(user.id) as { id: string };

    const now = Math.floor(Date.now() / 1000);
    const token = legacyJwt(h.env.JWT_SECRET, {
      sub: user.id, type: 'refresh', scopes: ['app_write'],
      jti: 'legacy-jti', iat: now, exp: now + 3600,
    });
    const tokenHash = createHash('sha256').update(token).digest('hex');
    insertRow(h.sqlite, 'refresh_tokens', {
      id: 'legacy-refresh-row', user_id: user.id, device_id: device.id,
      token_hash: tokenHash, expires_at: new Date(Date.now() + 86400_000).toISOString(),
      revoked_at: null, created_at: new Date().toISOString(),
    });

    // 旧 access token 直接带 X-Device-ID 访问 admin health 也应被识别为历史 Web 会话
    const legacyAccess = legacyJwt(h.env.JWT_SECRET, {
      sub: user.id, type: 'access', scopes: ['app_write'],
      jti: 'legacy-access-jti', iat: now, exp: now + 3600,
    });
    const oldHealth = await fetchApp(h.env, 'GET', '/api/v1/admin/health', {
      Authorization: `Bearer ${legacyAccess}`, 'X-Device-ID': device.id, 'CF-Connecting-IP': '127.0.0.1',
    });
    expect(oldHealth.status).toBe(200);

    const refreshed = await fetchApp(h.env, 'POST', '/api/v1/auth/refresh',
      { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      JSON.stringify({ refresh_token: token }));
    expect(refreshed.status).toBe(200);
    const body = await refreshed.json() as { access_token: string; scopes: string[] };
    expect(body.scopes).toEqual(['web_read', 'web_write', 'ops_write']);

    const health = await fetchApp(h.env, 'GET', '/api/v1/admin/health', {
      Authorization: `Bearer ${body.access_token}`, 'CF-Connecting-IP': '127.0.0.1',
    });
    expect(health.status).toBe(200);
    const devices = await fetchApp(h.env, 'GET', '/api/v1/admin/devices', {
      Authorization: `Bearer ${body.access_token}`, 'CF-Connecting-IP': '127.0.0.1',
    });
    expect(devices.status).toBe(200);
  });
});
