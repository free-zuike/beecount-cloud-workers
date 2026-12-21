/**
 * 共享账本邀请码 preview / accept 限流与失败锁定服务（对齐上游 #176 / #153）。
 *
 * 按 user_id + client_ip 双维度滑动窗口请求限流与无效码失败锁定：
 * - preview 与 accept 共享同一配额和失败计数；
 * - 成功接受不会清零失败计数，防止「双账号自建邀请码清零」绕过；
 * - 生产环境通过单个 Durable Object 串行化全局状态（跨 isolate 原子），
 *   无 DO 绑定/测试环境退化为进程内单例。
 */

export type InviteRateLimitReason = 'rate_limit' | 'lockout';
export type InviteRateLimitScope = 'user' | 'ip';

export type InviteRateLimitDecision = {
  allowed: boolean;
  reason?: InviteRateLimitReason | null;
  scope?: InviteRateLimitScope | null;
  retry_after_seconds: number;
};

export type InviteRateLimiterState = {
  user_requests: Array<[string, number[]]>;
  ip_requests: Array<[string, number[]]>;
  user_failures: Array<[string, number[]]>;
  ip_failures: Array<[string, number[]]>;
  user_lockouts: Array<[string, number]>;
  ip_lockouts: Array<[string, number]>;
  last_request_prune_at: number | null;
  last_failure_prune_at: number | null;
  next_request_prune_keys: number;
  next_failure_prune_keys: number;
};

const DEFAULT_PRUNE_KEY_THRESHOLD = 4096;

export class InviteRedeemRateLimiter {
  private clock: () => number;
  private readonly pruneKeyThreshold: number;
  private userRequests = new Map<string, number[]>();
  private ipRequests = new Map<string, number[]>();
  private userFailures = new Map<string, number[]>();
  private ipFailures = new Map<string, number[]>();
  private userLockouts = new Map<string, number>();
  private ipLockouts = new Map<string, number>();
  private lastRequestPruneAt: number | null = null;
  private lastFailurePruneAt: number | null = null;
  private nextRequestPruneKeys: number;
  private nextFailurePruneKeys: number;

  constructor(
    clock: () => number = () => Date.now() / 1000,
    options: { pruneKeyThreshold?: number } = {},
  ) {
    this.clock = clock;
    this.pruneKeyThreshold = Math.max(1, options.pruneKeyThreshold ?? DEFAULT_PRUNE_KEY_THRESHOLD);
    this.nextRequestPruneKeys = this.pruneKeyThreshold;
    this.nextFailurePruneKeys = this.pruneKeyThreshold;
  }

  setClock(clock: () => number): void {
    this.clock = clock;
  }

  checkAndRecordRequest(
    userId: string,
    clientIp: string,
    opts: {
      windowSeconds: number;
      userMaxRequests: number;
      ipMaxRequests: number;
    },
  ): InviteRateLimitDecision {
    const now = this.clock();
    const userLockoutUntil = this.userLockouts.get(userId);
    if (userLockoutUntil !== undefined) {
      if (now < userLockoutUntil) {
        return {
          allowed: false,
          reason: 'lockout',
          scope: 'user',
          retry_after_seconds: Math.max(1, Math.ceil(userLockoutUntil - now)),
        };
      }
      this.userLockouts.delete(userId);
    }

    const ipLockoutUntil = this.ipLockouts.get(clientIp);
    if (ipLockoutUntil !== undefined) {
      if (now < ipLockoutUntil) {
        return {
          allowed: false,
          reason: 'lockout',
          scope: 'ip',
          retry_after_seconds: Math.max(1, Math.ceil(ipLockoutUntil - now)),
        };
      }
      this.ipLockouts.delete(clientIp);
    }

    let userReqs = this.pruneBucket(this.userRequests, userId, now, opts.windowSeconds);
    let ipReqs = this.pruneBucket(this.ipRequests, clientIp, now, opts.windowSeconds);

    if (opts.userMaxRequests <= 0) {
      return {
        allowed: false,
        reason: 'rate_limit',
        scope: 'user',
        retry_after_seconds: Math.max(1, opts.windowSeconds),
      };
    }
    if (userReqs && userReqs.length >= opts.userMaxRequests) {
      return {
        allowed: false,
        reason: 'rate_limit',
        scope: 'user',
        retry_after_seconds: Math.max(1, Math.ceil(opts.windowSeconds - (now - userReqs[0]))),
      };
    }
    if (opts.ipMaxRequests <= 0) {
      return {
        allowed: false,
        reason: 'rate_limit',
        scope: 'ip',
        retry_after_seconds: Math.max(1, opts.windowSeconds),
      };
    }
    if (ipReqs && ipReqs.length >= opts.ipMaxRequests) {
      return {
        allowed: false,
        reason: 'rate_limit',
        scope: 'ip',
        retry_after_seconds: Math.max(1, Math.ceil(opts.windowSeconds - (now - ipReqs[0]))),
      };
    }

    if (!userReqs) {
      userReqs = [];
      this.userRequests.set(userId, userReqs);
    }
    userReqs.push(now);
    if (!ipReqs) {
      ipReqs = [];
      this.ipRequests.set(clientIp, ipReqs);
    }
    ipReqs.push(now);

    this.maybePruneRequests(now, opts.windowSeconds);
    return { allowed: true, retry_after_seconds: 0 };
  }

  recordFailure(
    userId: string,
    clientIp: string,
    opts: {
      lockoutWindowSeconds: number;
      userMaxFailures: number;
      ipMaxFailures: number;
      lockoutDurationSeconds: number;
    },
  ): InviteRateLimitScope[] {
    const now = this.clock();
    const triggered: InviteRateLimitScope[] = [];

    let userFailures = this.pruneBucket(this.userFailures, userId, now, opts.lockoutWindowSeconds);
    if (!userFailures) {
      userFailures = [];
      this.userFailures.set(userId, userFailures);
    }
    userFailures.push(now);
    if (userFailures.length >= opts.userMaxFailures) {
      const until = now + opts.lockoutDurationSeconds;
      const existing = this.userLockouts.get(userId);
      this.userLockouts.set(userId, existing !== undefined ? Math.max(existing, until) : until);
      this.userFailures.delete(userId);
      triggered.push('user');
    }

    let ipFailures = this.pruneBucket(this.ipFailures, clientIp, now, opts.lockoutWindowSeconds);
    if (!ipFailures) {
      ipFailures = [];
      this.ipFailures.set(clientIp, ipFailures);
    }
    ipFailures.push(now);
    if (ipFailures.length >= opts.ipMaxFailures) {
      const until = now + opts.lockoutDurationSeconds;
      const existing = this.ipLockouts.get(clientIp);
      this.ipLockouts.set(clientIp, existing !== undefined ? Math.max(existing, until) : until);
      this.ipFailures.delete(clientIp);
      triggered.push('ip');
    }

    this.maybePruneFailures(now, opts.lockoutWindowSeconds);
    return triggered;
  }

  reset(): void {
    this.userRequests.clear();
    this.ipRequests.clear();
    this.userFailures.clear();
    this.ipFailures.clear();
    this.userLockouts.clear();
    this.ipLockouts.clear();
    this.lastRequestPruneAt = null;
    this.lastFailurePruneAt = null;
    this.nextRequestPruneKeys = this.pruneKeyThreshold;
    this.nextFailurePruneKeys = this.pruneKeyThreshold;
  }

  exportState(): InviteRateLimiterState {
    return {
      user_requests: [...this.userRequests.entries()],
      ip_requests: [...this.ipRequests.entries()],
      user_failures: [...this.userFailures.entries()],
      ip_failures: [...this.ipFailures.entries()],
      user_lockouts: [...this.userLockouts.entries()],
      ip_lockouts: [...this.ipLockouts.entries()],
      last_request_prune_at: this.lastRequestPruneAt,
      last_failure_prune_at: this.lastFailurePruneAt,
      next_request_prune_keys: this.nextRequestPruneKeys,
      next_failure_prune_keys: this.nextFailurePruneKeys,
    };
  }

  importState(state: Partial<InviteRateLimiterState> | null | undefined): void {
    this.reset();
    if (!state) return;
    this.userRequests = new Map(state.user_requests ?? []);
    this.ipRequests = new Map(state.ip_requests ?? []);
    this.userFailures = new Map(state.user_failures ?? []);
    this.ipFailures = new Map(state.ip_failures ?? []);
    this.userLockouts = new Map(state.user_lockouts ?? []);
    this.ipLockouts = new Map(state.ip_lockouts ?? []);
    this.lastRequestPruneAt = state.last_request_prune_at ?? null;
    this.lastFailurePruneAt = state.last_failure_prune_at ?? null;
    this.nextRequestPruneKeys = state.next_request_prune_keys ?? this.pruneKeyThreshold;
    this.nextFailurePruneKeys = state.next_failure_prune_keys ?? this.pruneKeyThreshold;
  }

  private trackedKeyCount(): number {
    return (
      this.userRequests.size + this.ipRequests.size
      + this.userFailures.size + this.ipFailures.size
      + this.userLockouts.size + this.ipLockouts.size
    );
  }

  private maybePruneRequests(now: number, windowSeconds: number): void {
    const tracked = this.trackedKeyCount();
    if (tracked <= this.pruneKeyThreshold) return;
    const minInterval = Math.min(windowSeconds, 10);
    if (
      this.lastRequestPruneAt !== null
      && (now - this.lastRequestPruneAt) < minInterval
      && tracked < this.nextRequestPruneKeys
    ) return;
    this.pruneAllBuckets(this.userRequests, now, windowSeconds);
    this.pruneAllBuckets(this.ipRequests, now, windowSeconds);
    this.pruneExpiredLockouts(this.userLockouts, now);
    this.pruneExpiredLockouts(this.ipLockouts, now);
    this.lastRequestPruneAt = now;
    const remaining = this.trackedKeyCount();
    this.nextRequestPruneKeys = Math.max(
      this.pruneKeyThreshold,
      remaining + Math.max(1, Math.floor(this.pruneKeyThreshold / 4)),
    );
  }

  private maybePruneFailures(now: number, windowSeconds: number): void {
    const tracked = this.trackedKeyCount();
    if (tracked <= this.pruneKeyThreshold) return;
    const minInterval = Math.min(windowSeconds, 10);
    if (
      this.lastFailurePruneAt !== null
      && (now - this.lastFailurePruneAt) < minInterval
      && tracked < this.nextFailurePruneKeys
    ) return;
    this.pruneAllBuckets(this.userFailures, now, windowSeconds);
    this.pruneAllBuckets(this.ipFailures, now, windowSeconds);
    this.pruneExpiredLockouts(this.userLockouts, now);
    this.pruneExpiredLockouts(this.ipLockouts, now);
    this.lastFailurePruneAt = now;
    const remaining = this.trackedKeyCount();
    this.nextFailurePruneKeys = Math.max(
      this.pruneKeyThreshold,
      remaining + Math.max(1, Math.floor(this.pruneKeyThreshold / 4)),
    );
  }

  private pruneBucket(
    buckets: Map<string, number[]>,
    key: string,
    now: number,
    windowSeconds: number,
  ): number[] | null {
    const bucket = buckets.get(key);
    if (!bucket) return null;
    const kept = bucket.filter((ts) => (now - ts) < windowSeconds);
    if (kept.length === 0) {
      buckets.delete(key);
      return null;
    }
    if (kept.length !== bucket.length) buckets.set(key, kept);
    return buckets.get(key) ?? kept;
  }

  private pruneAllBuckets(
    buckets: Map<string, number[]>,
    now: number,
    windowSeconds: number,
  ): void {
    for (const [key, bucket] of [...buckets.entries()]) {
      const kept = bucket.filter((ts) => (now - ts) < windowSeconds);
      if (kept.length === 0) buckets.delete(key);
      else buckets.set(key, kept);
    }
  }

  private pruneExpiredLockouts(lockouts: Map<string, number>, now: number): void {
    for (const [key, until] of [...lockouts.entries()]) {
      if (now >= until) lockouts.delete(key);
    }
  }
}

export const inviteRateLimiter = new InviteRedeemRateLimiter();

export function resetInviteRateLimiter(): void {
  inviteRateLimiter.reset();
}
