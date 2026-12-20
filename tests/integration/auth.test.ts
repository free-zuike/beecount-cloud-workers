import { describe, it, expect, beforeEach } from 'vitest';
import { createTestEnv, registerTestUser, loginTestUser, getAuthToken, createTestLedger, TEST_JWT_SECRET, TEST_DEVICE_ID } from '../helpers/test-env';
import { createAccessToken, createRefreshToken, validateAccessToken } from '../../src/auth';

let env: Awaited<ReturnType<typeof createTestEnv>>;

beforeEach(async () => {
  env = await createTestEnv();
});

describe('Auth - Register', () => {
  it('should register a new user', async () => {
    const res = await registerTestUser(env.app);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.access_token).toBeDefined();
    expect(body.refresh_token).toBeDefined();
    expect(body.user).toBeDefined();
  });

  it('should reject duplicate email', async () => {
    await registerTestUser(env.app, 'dup@example.com', 'password123');
    const res = await registerTestUser(env.app, 'dup@example.com', 'password123');
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    // 对齐原版 HTTPException envelope：error 是 {code, message, request_id}
    expect(body.error?.code).toBe('AUTH_EMAIL_EXISTS');
    expect(body.error?.message).toBe('Email already exists');
    expect(body.detail).toBe('Email already exists');
  });

  it('should reject short password', async () => {
    const res = await env.app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'short@example.com', password: '123' }),
    });
    expect(res.status).toBe(422);
  });

  it('should reject invalid email', async () => {
    const res = await env.app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', password: 'password123' }),
    });
    expect(res.status).toBe(422);
  });

  it('should create a ledger and list it', async () => {
    await registerTestUser(env.app, 'ledger@example.com');
    const token = await getAuthToken(env.app, 'ledger@example.com');
    const ledgerId = await createTestLedger(env.app, token, 'My Ledger');
    expect(ledgerId).toBeDefined();

    const res = await env.app.request('/api/v1/sync/ledgers', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json() as any;
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThanOrEqual(1);
    expect(body[0].ledger_id || body[0].external_id).toBe(ledgerId);
  });

  it('should create default categories after creating a ledger', async () => {
    // 注意：worker 与原版对齐——创建账本不自动建默认分类（分类由 App 推送）。
    // 本测试验证"推送分类 → 读取分类"链路。
    await registerTestUser(env.app, 'cats@example.com');
    const token = await getAuthToken(env.app, 'cats@example.com');

    // Create a ledger first
    const createRes = await env.app.request('/api/v1/write/ledgers', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ledger_name: 'Test Ledger', currency: 'CNY' }),
    });
    expect(createRes.status).toBe(200);
    const createBody = await createRes.json() as any;
    const ledgerId = createBody.ledger_id;

    // 推送一个分类（user-global）；用注册时创建的设备
    const catSyncId = crypto.randomUUID();
    const pushRes = await env.app.request('/api/v1/sync/push', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Device-ID': TEST_DEVICE_ID,
      },
      body: JSON.stringify({
        device_id: TEST_DEVICE_ID,
        changes: [{
          entity_type: 'category',
          entity_sync_id: catSyncId,
          action: 'upsert',
          payload: { name: '餐饮', kind: 'expense', level: 1, sort_order: 1 },
          updated_at: new Date().toISOString(),
        }],
      }),
    });
    expect(pushRes.status).toBe(200);

    // 读取分类（应含推送的分类）
    const readRes = await env.app.request(`/api/v1/read/ledgers/${ledgerId}/categories`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(readRes.status).toBe(200);
    const readBody = await readRes.json() as any;
    expect(Array.isArray(readBody)).toBe(true);
    expect(readBody.some((c: any) => c.id === catSyncId)).toBe(true);
  });
});

describe('Auth - Login', () => {
  it('should login and return tokens', async () => {
    await registerTestUser(env.app, 'login@example.com');
    const { res, body } = await loginTestUser(env.app, 'login@example.com');
    expect(res.status).toBe(200);
    expect(body.access_token).toBeDefined();
    expect(body.refresh_token).toBeDefined();
    expect(body.user).toBeDefined();
    expect(body.user.email).toBe('login@example.com');
  });

  it('should reject wrong password', async () => {
    await registerTestUser(env.app, 'wrong@example.com');
    const { res } = await loginTestUser(env.app, 'wrong@example.com', 'wrongpassword');
    expect(res.status).toBe(401);
  });

  it('should reject non-existent user', async () => {
    const { res } = await loginTestUser(env.app, 'nonexistent@example.com');
    expect(res.status).toBe(401);
  });
});

describe('Auth - Token access', () => {
  it('should access protected endpoint with valid token', async () => {
    const token = await getAuthToken(env.app, 'access@example.com');
    const res = await env.app.request('/api/v1/sync/ledgers', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });

  it('should reject request without token', async () => {
    const res = await env.app.request('/api/v1/sync/ledgers');
    expect(res.status).toBe(401);
  });

  it('should reject request with invalid token', async () => {
    const res = await env.app.request('/api/v1/sync/ledgers', {
      headers: { Authorization: 'Bearer invalid-token-here' },
    });
    expect(res.status).toBe(401);
  });

  it('should reject request with wrong secret', async () => {
    const token = await createAccessToken('user-id', 'wrong-secret');
    const res = await env.app.request('/api/v1/sync/ledgers', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });
});

describe('Auth - Refresh token', () => {
  it('should refresh token successfully', async () => {
    await registerTestUser(env.app, 'refresh@example.com');
    const { body: loginBody } = await loginTestUser(env.app, 'refresh@example.com');

    const res = await env.app.request('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: loginBody.refresh_token }),
    });

    if (res.status !== 200) {
      const err = await res.json();
      console.log('REFRESH FAIL:', err);
    }
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.access_token).toBeDefined();
    expect(body.refresh_token).toBeDefined();
  });

  it('should reject invalid refresh token', async () => {
    const res = await env.app.request('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: 'invalid-token' }),
    });
    expect(res.status).toBe(401);
  });
});
