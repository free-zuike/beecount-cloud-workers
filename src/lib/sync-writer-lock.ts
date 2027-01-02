/**
 * 同步写者互斥锁（对齐上游 src/concurrency.py 的 lock_sync_writer）。
 *
 * 上游 Python 在 push / projection 写入前获取数据库写者锁（SQLite BEGIN IMMEDIATE /
 * Postgres advisory lock），把「读最新版本 → LWW 判定 → 写 sync_changes/投影」串行化。
 * D1 是请求级无状态连接、无法跨语句持事务/锁，并发 push 会各自读到旧的最新版本 →
 * 两个冲突变更都 accepted，且旧时间戳可能后落库覆盖新值（预览实测复现）。
 *
 * 这里用 BeeCountDO 的分布式锁（/lock /unlock，带 TTL 兜底）实现全局写者互斥：
 * 拿不到锁时自旋等待（短退避）直到获得或超时；DO 不可用/超时则降级无锁执行（可用性优先，
 * 保持原有行为而不是让 push 失败）。
 */
const SYNC_WRITER_LOCK_DO_NAME = 'sync-writer-lock';
const LOCK_TTL_MS = 30_000;
const WAIT_TIMEOUT_MS = 8_000;
const RETRY_MIN_MS = 15;
const RETRY_MAX_MS = 80;

export async function acquireSyncWriterLock(
  coordination: DurableObjectNamespace | null | undefined,
  opts: { ttlMs?: number; waitTimeoutMs?: number } = {},
): Promise<() => Promise<void>> {
  if (!coordination) return async () => {};
  const ttlMs = opts.ttlMs ?? LOCK_TTL_MS;
  const waitTimeoutMs = opts.waitTimeoutMs ?? WAIT_TIMEOUT_MS;
  const holder = `sync-push-${crypto.randomUUID()}`;
  let stub: DurableObjectStub;
  try {
    const id = coordination.idFromName(SYNC_WRITER_LOCK_DO_NAME);
    stub = coordination.get(id);
  } catch {
    return async () => {};
  }

  const tryAcquire = async (): Promise<boolean | null> => {
    try {
      const res = await stub.fetch('http://do/lock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ holder, ttlMs }),
      });
      if (!res.ok) return null;
      const body = await res.json<{ acquired?: boolean }>();
      return Boolean(body?.acquired);
    } catch {
      return null; // DO 不可用 → 调用方降级无锁
    }
  };

  const deadline = Date.now() + waitTimeoutMs;
  let delay = RETRY_MIN_MS;
  for (;;) {
    const acquired = await tryAcquire();
    if (acquired === true) {
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          await stub.fetch('http://do/unlock', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ holder }),
          });
        } catch { /* 解锁失败交给 TTL 兜底 */ }
      };
    }
    if (acquired === null) return async () => {};
    if (Date.now() + delay > deadline) return async () => {};
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(RETRY_MAX_MS, Math.round(delay * 1.5));
  }
}
