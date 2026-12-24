/**
 * 移植上游 tests/test_invite_rate_limit.py（#176 / #153）核心场景：
 * 双维度滑动窗口限流、preview/accept 共享配额与失败锁定、成功不清零失败窗口、
 * 双账号防清零绕过、锁定期满恢复、Retry-After 与 429 信封、环境变量配置。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { workspaceLedgerRouter } from '../src/routes/workspace';
import { renderPrometheusMetrics } from '../src/lib/metrics';
import {
  InviteRedeemRateLimiter,
  inviteRateLimiter,
  resetInviteRateLimiter,
} from '../src/services/invite-rate-limit';

const OWNER = 'owner-1';
const ATTACKER = 'attacker-1';
const LEGIT = 'legit-1';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let app: Hono<{ Bindings: Record<string, any>; Variables: { userId: string } }>;

async function setupApp(extraEnv: Record<string, unknown> = {}) {
  app = new Hono<{ Bindings: Record<string, any>; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', c.req.header('X-Test-User') ?? OWNER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1', workspaceLedgerRouter as never);
  return extraEnv;
}

function req(userId: string, path: string, opts: { ip?: string; env?: Record<string, unknown> } = {}) {
  return app.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Test-User': userId,
      'CF-Connecting-IP': opts.ip ?? '198.51.100.1',
    },
  }, { DB: db, JWT_SECRET: 'x', ...(opts.env ?? {}) } as never);
}

async function seedInvite(ownerId: string, ledgerExt: string, code: string) {
  sqlite.prepare(
    "INSERT OR IGNORE INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES (?, ?, ?, ?, 'CNY', 1, '2026-01-01T00:00:00Z')"
  ).run(`ledger-${ledgerExt}`, ownerId, ledgerExt, `Ledger ${ledgerExt}`);
  sqlite.prepare(
    "INSERT OR IGNORE INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?, ?, 'owner', '2026-01-01T00:00:00Z')"
  ).run(`ledger-${ledgerExt}`, ownerId);
  sqlite.prepare(
    `INSERT INTO ledger_invites (code, ledger_id, invited_by, target_role, expires_at, used_at, created_at)
     VALUES (?, ?, ?, 'editor', '2099-01-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z')`
  ).run(code, `ledger-${ledgerExt}`, ownerId);
}

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
  for (const [id, email] of [
    [OWNER, 'owner@test.local'],
    [ATTACKER, 'attacker@test.local'],
    [LEGIT, 'legit@test.local'],
  ]) {
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES (?, ?, 'x', 0)").run(id, email);
    sqlite.prepare(
      'INSERT INTO user_profiles (user_id, primary_currency, display_name) VALUES (?, ?, ?)'
    ).run(id, 'CNY', id);
  }
  resetInviteRateLimiter();
  inviteRateLimiter.setClock(() => Date.now() / 1000);
  await setupApp();
});

afterEach(() => {
  resetInviteRateLimiter();
  inviteRateLimiter.setClock(() => Date.now() / 1000);
  sqlite.close();
});

const badCode = (i: number) => `ZZZ${String(i).padStart(3, '0')}`;

describe('InviteRedeemRateLimiter 单元语义', () => {
  it('滑动窗口按 user/ip 生效并恢复；失败锁定按 user/ip 触发且历史清零', () => {
    let now = 1000;
    const limiter = new InviteRedeemRateLimiter(() => now);
    for (let i = 0; i < 3; i++) {
      expect(limiter.checkAndRecordRequest('u', 'ip', {
        windowSeconds: 60, userMaxRequests: 3, ipMaxRequests: 10,
      }).allowed).toBe(true);
    }
    const limited = limiter.checkAndRecordRequest('u', 'ip', {
      windowSeconds: 60, userMaxRequests: 3, ipMaxRequests: 10,
    });
    expect(limited).toMatchObject({ allowed: false, reason: 'rate_limit', scope: 'user' });
    expect(limited.retry_after_seconds).toBe(60);
    now += 60;
    expect(limiter.checkAndRecordRequest('u', 'ip', {
      windowSeconds: 60, userMaxRequests: 3, ipMaxRequests: 10,
    }).allowed).toBe(true);

    // 失败锁定：3 次失败达到阈值，随后即使有效请求也锁 900s；推进后清零
    for (let i = 0; i < 3; i++) {
      expect(limiter.recordFailure('u', 'ip', {
        lockoutWindowSeconds: 900, userMaxFailures: 3, ipMaxFailures: 10, lockoutDurationSeconds: 900,
      })).toEqual(i === 2 ? ['user'] : []);
    }
    const locked = limiter.checkAndRecordRequest('u', 'ip', {
      windowSeconds: 60, userMaxRequests: 10, ipMaxRequests: 10,
    });
    expect(locked).toMatchObject({ allowed: false, reason: 'lockout', scope: 'user' });
    expect(locked.retry_after_seconds).toBe(900);
    now += 900;
    expect(limiter.checkAndRecordRequest('u', 'ip', {
      windowSeconds: 60, userMaxRequests: 10, ipMaxRequests: 10,
    }).allowed).toBe(true);
  });

  it('IP 维度跨账号生效；慢速失败在窗口内累计，过期失败不触发锁定', () => {
    let now = 2000;
    const limiter = new InviteRedeemRateLimiter(() => now);
    for (let i = 0; i < 2; i++) {
      expect(limiter.recordFailure(`u${i}`, 'same-ip', {
        lockoutWindowSeconds: 900, userMaxFailures: 10, ipMaxFailures: 2, lockoutDurationSeconds: 900,
      })).toEqual(i === 1 ? ['ip'] : []);
    }
    const blocked = limiter.checkAndRecordRequest('new-user', 'same-ip', {
      windowSeconds: 60, userMaxRequests: 10, ipMaxRequests: 10,
    });
    expect(blocked).toMatchObject({ allowed: false, reason: 'lockout', scope: 'ip' });

    // 慢速失败（每次间隔 500s < 900s）累计触发锁定
    now = 5000;
    const slow = new InviteRedeemRateLimiter(() => now);
    slow.recordFailure('slow', 'ip2', {
      lockoutWindowSeconds: 900, userMaxFailures: 2, ipMaxFailures: 10, lockoutDurationSeconds: 900,
    });
    now += 500;
    expect(slow.recordFailure('slow', 'ip2', {
      lockoutWindowSeconds: 900, userMaxFailures: 2, ipMaxFailures: 10, lockoutDurationSeconds: 900,
    })).toEqual(['user']);

    // 间隔超过窗口的失败不累计
    let t = 10000;
    const expired = new InviteRedeemRateLimiter(() => t);
    expired.recordFailure('e', 'ip3', {
      lockoutWindowSeconds: 100, userMaxFailures: 2, ipMaxFailures: 10, lockoutDurationSeconds: 900,
    });
    t += 101;
    expect(expired.recordFailure('e', 'ip3', {
      lockoutWindowSeconds: 100, userMaxFailures: 2, ipMaxFailures: 10, lockoutDurationSeconds: 900,
    })).toEqual([]);
  });
});

describe('邀请码 preview/accept 端点限流与锁定（移植上游）', () => {
  it('连续 10 次无效 accept 触发 900s 锁定：有效码也 429、Retry-After、码未消耗', async () => {
    await seedInvite(OWNER, 'secret-family-1', 'ABC234');
    for (let i = 0; i < 10; i++) {
      const r = await req(ATTACKER, `/api/v1/invites/${badCode(i)}/accept`);
      expect(r.status).toBe(404);
    }
    const blocked = await req(ATTACKER, '/api/v1/invites/ABC234/accept');
    expect(blocked.status).toBe(429);
    const body = await blocked.json() as any;
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.detail).toContain('Too many failed invite attempts');
    const retryAfter = Number(blocked.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThanOrEqual(850);
    expect(retryAfter).toBeLessThanOrEqual(900);

    const previewBlocked = await req(ATTACKER, '/api/v1/invites/ABC234/preview');
    expect(previewBlocked.status).toBe(429);

    const legitPreview = await req(LEGIT, '/api/v1/invites/ABC234/preview');
    expect(legitPreview.status).toBe(200);
    const legitAccept = await req(LEGIT, '/api/v1/invites/ABC234/accept');
    expect(legitAccept.status).toBe(200);
    expect((await legitAccept.json() as any).role).toBe('editor');
  });

  it('preview 与 accept 共享请求配额与失败计数；畸形码按 404 计数且不查库泄漏', async () => {
    await seedInvite(OWNER, 'oracle-ledger', 'ABC234');
    for (let i = 0; i < 5; i++) {
      expect((await req(ATTACKER, `/api/v1/invites/${badCode(i)}/preview`)).status).toBe(404);
    }
    for (let i = 5; i < 10; i++) {
      expect((await req(ATTACKER, `/api/v1/invites/${badCode(i)}/accept`)).status).toBe(404);
    }
    const blocked = await req(ATTACKER, '/api/v1/invites/ABC234/preview');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThanOrEqual(850);

    // 新用户：10 次畸形/超长码（大小写/空格不作为有效码）同样计数
    for (let i = 0; i < 9; i++) {
      expect((await req(LEGIT, '/api/v1/invites/TOOLONG123/accept', { ip: '198.51.100.9' })).status).toBe(404);
    }
    const tenth = await req(LEGIT, '/api/v1/invites/zzz/accept', { ip: '198.51.100.9' });
    expect(tenth.status).toBe(404);
    const lockedTenth = await req(LEGIT, '/api/v1/invites/ABC234/accept', { ip: '198.51.100.10' });
    expect(lockedTenth.status).toBe(429);
  });

  it('无失败时 10 次/60s 滑动窗口限流：第 11 次 429；60s 后恢复且可接受 invite', async () => {
    let now = 40000;
    inviteRateLimiter.setClock(() => now);
    await seedInvite(OWNER, 'window-ledger', 'ABC234');
    for (let i = 0; i < 10; i++) {
      const r = await req(LEGIT, '/api/v1/invites/ABC234/preview');
      expect(r.status).toBe(200);
    }
    const limited = await req(LEGIT, '/api/v1/invites/ABC234/preview');
    expect(limited.status).toBe(429);
    expect((await limited.json() as any).detail).toContain('Too many invite requests');
    expect(Number(limited.headers.get('Retry-After'))).toBeLessThanOrEqual(60);

    const acceptLimited = await req(LEGIT, '/api/v1/invites/ABC234/accept');
    expect(acceptLimited.status).toBe(429);
    now += 60;
    const acceptOk = await req(LEGIT, '/api/v1/invites/ABC234/accept');
    expect(acceptOk.status).toBe(200);
  });

  it('成功接受不会清零失败计数（防双账号清零绕过）', async () => {
    let now = 50000;
    inviteRateLimiter.setClock(() => now);
    await seedInvite(OWNER, 'victim-ledger', 'ABC234');
    await seedInvite(OWNER, 'dummy-ledger', 'DEF234');
    for (let i = 0; i < 9; i++) {
      expect((await req(ATTACKER, `/api/v1/invites/${badCode(i)}/accept`)).status).toBe(404);
    }
    // 同伙创建的合法邀请码成功接受，不得清空失败计数
    const dummy = await req(ATTACKER, '/api/v1/invites/DEF234/accept');
    expect(dummy.status).toBe(200);
    now += 61;
    expect((await req(ATTACKER, `/api/v1/invites/${badCode(99)}/accept`)).status).toBe(404);
    const locked = await req(ATTACKER, '/api/v1/invites/ABC234/accept');
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('Retry-After'))).toBe(900);
  });

  it('preview 自己邀请不再 409；已是成员接受活跃邀请返回 409 且不消耗该邀请', async () => {
    await seedInvite(OWNER, 'own-ledger', 'ABC234');
    await seedInvite(OWNER, 'own-ledger', 'DEF234');
    // 对齐上游 preview：不做 invited_by == current_user 拦截
    expect((await req(OWNER, '/api/v1/invites/ABC234/preview')).status).toBe(200);

    expect((await req(LEGIT, '/api/v1/invites/ABC234/accept')).status).toBe(200);
    const again = await req(LEGIT, '/api/v1/invites/DEF234/accept');
    expect(again.status).toBe(409);
    expect((await again.json() as any).detail).toContain('Already a member');
    const row = sqlite.prepare('SELECT used_at FROM ledger_invites WHERE code = ?').get('DEF234') as { used_at: string | null };
    expect(row.used_at).toBeNull();
  });

  it('支持格式化/小写邀请码归一化；环境变量可覆盖阈值', async () => {
    await seedInvite(OWNER, 'cfg-ledger', 'ABC234');
    const env = { INVITE_LOCKOUT_MAX_FAILURES: '2', INVITE_RATE_LIMIT_MAX_REQUESTS: '100' };
    const r1 = await req(ATTACKER, '/api/v1/invites/zzz999/accept', { env });
    expect(r1.status).toBe(404);
    const r2 = await req(ATTACKER, '/api/v1/invites/ZZZ998/accept', { env });
    expect(r2.status).toBe(404);
    const locked = await req(ATTACKER, '/api/v1/invites/ABC234/accept', { env });
    expect(locked.status).toBe(429);
    // 新用户用格式化邀请码仍可预览成功
    const preview = await req(LEGIT, '/api/v1/invites/abc-234/preview', { env });
    expect(preview.status).toBe(200);
  });

  it('限流/锁定事件写入 Prometheus 指标（对齐上游 /metrics 契约）', async () => {
    await seedInvite(OWNER, 'metrics-ledger', 'ABC234');
    const env = {
      INVITE_RATE_LIMIT_MAX_REQUESTS: '2',
      INVITE_IP_RATE_LIMIT_MAX_REQUESTS: '50',
      INVITE_LOCKOUT_MAX_FAILURES: '2',
      INVITE_IP_LOCKOUT_MAX_FAILURES: '4',
      INVITE_LOCKOUT_DURATION_SECONDS: '300',
    };
    // preview 触发 user 滑动窗口限流
    expect((await req(LEGIT, '/api/v1/invites/ABC234/preview', { env, ip: '198.51.100.88' })).status).toBe(200);
    expect((await req(LEGIT, '/api/v1/invites/ABC234/preview', { env, ip: '198.51.100.88' })).status).toBe(200);
    expect((await req(LEGIT, '/api/v1/invites/ABC234/preview', { env, ip: '198.51.100.88' })).status).toBe(429);

    // accept 失败触发 user 锁定
    expect((await req(ATTACKER, '/api/v1/invites/ZZZ991/accept', { env, ip: '198.51.100.89' })).status).toBe(404);
    expect((await req(ATTACKER, '/api/v1/invites/ZZZ992/accept', { env, ip: '198.51.100.89' })).status).toBe(404);
    expect((await req(ATTACKER, '/api/v1/invites/ABC234/accept', { env, ip: '198.51.100.89' })).status).toBe(429);

    const text = renderPrometheusMetrics();
    expect(text).toContain('# TYPE beecount_shared_ledger_invites_rate_limited_total counter');
    expect(text).toContain('# TYPE beecount_shared_ledger_invites_lockouts_total counter');
    expect(text).toMatch(/beecount_shared_ledger_invites_rate_limited_total\{action="preview",reason="rate_limit",scope="user"\} \d+/);
    expect(text).toMatch(/beecount_shared_ledger_invites_rate_limited_total\{action="accept",reason="lockout",scope="user"\} \d+/);
    expect(text).toMatch(/beecount_shared_ledger_invites_lockouts_total\{scope="user"\} \d+/);
  });
});
