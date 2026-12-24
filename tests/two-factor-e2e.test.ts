import { describe, it, expect } from 'vitest';
import * as OTPAuth from 'otpauth';
import { buildAuthApp, buildTwoFactorApp, routerEnv } from './mcp-harness';

// 移植上游 tests/test_two_factor_auth.py：完整 2FA 端到端流程
// （setup → confirm → login challenge → verify TOTP/recovery code → disable/regenerate）。

function totpCode(secret: string): string {
  const totp = new OTPAuth.TOTP({
    issuer: 'BeeCount',
    secret: OTPAuth.Secret.fromBase32(secret),
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
  });
  return totp.generate();
}

async function setupUser() {
  const env = routerEnv();
  const auth = buildAuthApp(true);
  const twofa = buildTwoFactorApp();
  // 注册 + 登录拿 access token（与 authTokenFor 同一 schema，但需要独立 env DB）
  const reg = await auth.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'twofa-e2e@example.com', password: 'password123', client_type: 'web',
      device_id: 'twofa-dev', device_name: 'CI', platform: 'web',
    }),
  }, env as never);
  expect(reg.status).toBe(200);
  const login = await auth.request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'twofa-e2e@example.com', password: 'password123', client_type: 'web',
      device_id: 'twofa-dev', device_name: 'CI', platform: 'web',
    }),
  }, env as never);
  expect(login.status).toBe(200);
  const token = (await login.json() as any).access_token as string;
  const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const setupRes = await twofa.request('/api/v1/auth/2fa/setup', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  }, env as never);
  expect(setupRes.status).toBe(200);
  const setup = await setupRes.json() as { secret: string; qr_code_uri: string; expires_in: number };
  return { env, auth, twofa, token, headers, setup };
}

async function enable2fa() {
  const ctx = await setupUser();
  const confirm = await ctx.twofa.request('/api/v1/auth/2fa/confirm', {
    method: 'POST', headers: ctx.headers,
    body: JSON.stringify({ code: totpCode(ctx.setup.secret) }),
  }, ctx.env as never);
  expect(confirm.status).toBe(200);
  const confirmBody = await confirm.json() as { enabled: boolean; recovery_codes: string[] };
  return { ...ctx, confirmBody };
}

async function loginChallenge(ctx: Awaited<ReturnType<typeof setupUser>>) {
  const res = await ctx.auth.request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'twofa-e2e@example.com', password: 'password123', client_type: 'web',
      device_id: 'twofa-dev', device_name: 'CI', platform: 'web',
    }),
  }, ctx.env as never);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  return { res, body };
}

describe('2FA 端到端（移植上游 test_two_factor_auth.py）', () => {
  it('setup 返回 secret / qr_code_uri / expires_in=300', async () => {
    const { setup } = await setupUser();
    expect(setup.secret.length).toBeGreaterThanOrEqual(16);
    expect(setup.qr_code_uri.startsWith('otpauth://totp/')).toBe(true);
    expect(setup.qr_code_uri).toContain('BeeCount');
    expect(setup.expires_in).toBe(300);
  });

  it('confirm 无效验证码 400，有效验证码启用并返回 10 个 xxxx-xxxx 恢复码', async () => {
    const { env, twofa, headers, token, setup } = await setupUser();
    const bad = await twofa.request('/api/v1/auth/2fa/confirm', {
      method: 'POST', headers,
      body: JSON.stringify({ code: '000000' }),
    }, env as never);
    expect(bad.status).toBe(400);
    expect((await bad.json() as any).detail).toContain('Invalid TOTP');

    const confirm = await twofa.request('/api/v1/auth/2fa/confirm', {
      method: 'POST', headers,
      body: JSON.stringify({ code: totpCode(setup.secret) }),
    }, env as never);
    expect(confirm.status).toBe(200);
    const confirmBody = await confirm.json() as { enabled: boolean; recovery_codes: string[] };
    expect(confirmBody.enabled).toBe(true);
    expect(confirmBody.recovery_codes).toHaveLength(10);
    for (const code of confirmBody.recovery_codes) {
      expect(code).toMatch(/^[a-z2-7]{4}-[a-z2-7]{4}$/);
    }
    const status = await twofa.request('/api/v1/auth/2fa/status', {
      method: 'GET', headers: { Authorization: `Bearer ${token}` },
    }, env as never);
    expect(status.status).toBe(200);
    const statusBody = await status.json() as any;
    expect(statusBody.enabled).toBe(true);
    expect(statusBody.enabled_at).not.toBeNull();
  });

  it('已启用后 setup 返回 409，login 返回 challenge 且不直接发 token', async () => {
    const ctx = await enable2fa();
    const setupAgain = await ctx.twofa.request('/api/v1/auth/2fa/setup', {
      method: 'POST', headers: { Authorization: `Bearer ${ctx.token}` },
    }, ctx.env as never);
    expect(setupAgain.status).toBe(409);

    const { res, body } = await loginChallenge(ctx);
    expect(res.status).toBe(200);
    expect(body.requires_2fa).toBe(true);
    expect(body.challenge_token).toBeTruthy();
    expect(body.access_token).toBeNull();
    expect(body.available_methods).toEqual(expect.arrayContaining(['totp', 'recovery_code']));
  });

  it('verify 正确 TOTP 返回 token；验证码错误/非法 challenge 401', async () => {
    const ctx = await enable2fa();
    const { body: challenge } = await loginChallenge(ctx);

    const badCode = await ctx.twofa.request('/api/v1/auth/2fa/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_token: challenge.challenge_token, method: 'totp', code: '000000', client_type: 'web',
      }),
    }, ctx.env as never);
    expect(badCode.status).toBe(401);

    const ok = await ctx.twofa.request('/api/v1/auth/2fa/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_token: challenge.challenge_token, method: 'totp',
        code: totpCode(ctx.setup.secret), client_type: 'web', device_name: 'CI', platform: 'web',
      }),
    }, ctx.env as never);
    expect(ok.status).toBe(200);
    const body = await ok.json() as any;
    expect(body.requires_2fa).toBe(false);
    expect(body.access_token).toBeTruthy();
    expect(body.refresh_token).toBeTruthy();

    const invalidChallenge = await ctx.twofa.request('/api/v1/auth/2fa/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_token: 'not.a.valid.jwt', method: 'totp', code: totpCode(ctx.setup.secret), client_type: 'web',
      }),
    }, ctx.env as never);
    expect(invalidChallenge.status).toBe(401);
  });

  it('recovery code 一次性消费：首次成功，重复登录再用 401', async () => {
    const ctx = await enable2fa();
    const recoveryCode = ctx.confirmBody.recovery_codes[0];
    const { body: c1 } = await loginChallenge(ctx);
    const first = await ctx.twofa.request('/api/v1/auth/2fa/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_token: c1.challenge_token, method: 'recovery_code', code: recoveryCode, client_type: 'web',
      }),
    }, ctx.env as never);
    expect(first.status).toBe(200);
    expect((await first.json() as any).access_token).toBeTruthy();

    const { body: c2 } = await loginChallenge(ctx);
    const second = await ctx.twofa.request('/api/v1/auth/2fa/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_token: c2.challenge_token, method: 'recovery_code', code: recoveryCode, client_type: 'web',
      }),
    }, ctx.env as never);
    expect(second.status).toBe(401);
  });

  it('regenerate 旧恢复码失效；disable 错误密码 401，正确后关闭并恢复直接登录', async () => {
    const ctx = await enable2fa();
    const oldCode = ctx.confirmBody.recovery_codes[0];
    const regen = await ctx.twofa.request('/api/v1/auth/2fa/recovery-codes/regenerate', {
      method: 'POST', headers: ctx.headers,
      body: JSON.stringify({ code: totpCode(ctx.setup.secret) }),
    }, ctx.env as never);
    expect(regen.status).toBe(200);
    const newCodes = (await regen.json() as any).recovery_codes as string[];
    expect(newCodes).toHaveLength(10);
    expect(newCodes).not.toContain(oldCode);

    const { body: c1 } = await loginChallenge(ctx);
    const oldRetry = await ctx.twofa.request('/api/v1/auth/2fa/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_token: c1.challenge_token, method: 'recovery_code', code: oldCode, client_type: 'web',
      }),
    }, ctx.env as never);
    expect(oldRetry.status).toBe(401);

    const badPw = await ctx.twofa.request('/api/v1/auth/2fa/disable', {
      method: 'POST', headers: ctx.headers,
      body: JSON.stringify({ password: 'wrongpass', code: totpCode(ctx.setup.secret) }),
    }, ctx.env as never);
    expect(badPw.status).toBe(401);

    const disabled = await ctx.twofa.request('/api/v1/auth/2fa/disable', {
      method: 'POST', headers: ctx.headers,
      body: JSON.stringify({ password: 'password123', code: totpCode(ctx.setup.secret) }),
    }, ctx.env as never);
    expect(disabled.status).toBe(200);
    expect((await disabled.json() as any).disabled).toBe(true);

    const { body: after } = await loginChallenge(ctx);
    expect(after.requires_2fa).toBe(false);
    expect(after.access_token).toBeTruthy();
  });
});
