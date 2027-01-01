// 回归：BeeCountDO 的导入会话（/import/save 的 storage.setAlarm）要求 DO 类实现 alarm()。
// Workers 运行时规定：类调过 setAlarm() 却没有 alarm() handler → setAlarm 直接抛
// TypeError("Your Durable Object class must have an alarm() handler in order to call setAlarm()")
// → /import/save 失败 → POST /import/upload 整个 500（预览实测：任何 CSV/XLSX 都导不进来）。
import { describe, expect, it } from 'vitest';
import { BeeCountDO } from '../src/do';

type Stored = { data?: { userId?: string; token?: string }; createdAt?: number; expiresAt?: number };

/** 模拟 DurableObjectState（storage + alarm），并复刻 Workers「无 alarm() 不许 setAlarm」约束 */
function makeDoState(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  let alarmAt: number | null = null;
  let doInstance: BeeCountDO | null = null;
  const storage = {
    async get(key: string) { return store.has(key) ? store.get(key) : undefined; },
    async put(key: string, value: unknown) { store.set(key, value); },
    async delete(key: string) { return store.delete(key); },
    async list(opts: { prefix?: string } = {}) {
      const out = new Map<string, unknown>();
      for (const [k, v] of store) if (!opts.prefix || k.startsWith(opts.prefix)) out.set(k, v);
      return out;
    },
    async setAlarm(t: number) {
      // Workers 运行时行为：类没有 alarm() 方法时 setAlarm 抛 TypeError
      if (!doInstance || typeof (doInstance as unknown as { alarm?: unknown }).alarm !== 'function') {
        throw new TypeError('Your Durable Object class must have an alarm() handler in order to call setAlarm()');
      }
      alarmAt = t;
    },
    async getAlarm() { return alarmAt; },
  };
  const ctx = { storage } as unknown as DurableObjectState;
  doInstance = new BeeCountDO(ctx, {} as never);
  return { instance: doInstance, store, storage, getAlarm: () => alarmAt };
}

async function saveSession(instance: BeeCountDO, token: string, userId: string, expiresAt: number) {
  const res = await instance.fetch(new Request('http://do/import/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, data: { token, userId, expiresAt, status: 'pending' } }),
  }));
  return res;
}

describe('BeeCountDO 导入会话', () => {
  it('/import/save 能保存会话并设置过期闹钟（不再因缺 alarm() 抛 TypeError）', async () => {
    const { instance, store, getAlarm } = makeDoState();
    const before = Date.now();
    const res = await saveSession(instance, 'imp_abc', 'user-1', before + 30 * 60 * 1000);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
    const entry = store.get('import:imp_abc') as Stored;
    expect(entry).toMatchObject({ data: { token: 'imp_abc', userId: 'user-1' } });
    // DO 自己计算 30 分钟过期时间（不信任客户端传入的 expiresAt）
    expect(entry.expiresAt).toBeGreaterThanOrEqual(before + 30 * 60 * 1000);
    expect(entry.expiresAt).toBeLessThanOrEqual(Date.now() + 30 * 60 * 1000);
    expect(store.get('import_active:user-1')).toBe('imp_abc');
    expect(getAlarm()).toBe(entry.expiresAt);
  });

  it('同用户新上传驱逐旧 token', async () => {
    const { instance, store } = makeDoState();
    const future = Date.now() + 60_000;
    await saveSession(instance, 'imp_old', 'user-1', future);
    await saveSession(instance, 'imp_new', 'user-1', future);
    expect(store.has('import:imp_old')).toBe(false);
    expect(store.has('import:imp_new')).toBe(true);
    expect(store.get('import_active:user-1')).toBe('imp_new');
  });

  it('/import/get 返回会话；过期后返回 null 并清理', async () => {
    const now = Date.now();
    const { instance, store } = makeDoState();
    await saveSession(instance, 'imp_live', 'user-2', now + 60_000);
    const live = await (await instance.fetch(new Request('http://do/import/get?token=imp_live'))).json() as { data: Stored | null };
    expect(live.data).toMatchObject({ token: 'imp_live' });

    store.set('import:imp_expired', { data: { token: 'imp_expired', userId: 'user-2' }, createdAt: now - 1000, expiresAt: now - 1 });
    const expired = await (await instance.fetch(new Request('http://do/import/get?token=imp_expired'))).json() as { data: unknown };
    expect(expired.data).toBeNull();
    expect(store.has('import:imp_expired')).toBe(false);
  });

  it('/import/delete 删除会话', async () => {
    const { instance, store } = makeDoState();
    await saveSession(instance, 'imp_del', 'user-3', Date.now() + 60_000);
    const res = await instance.fetch(new Request('http://do/import/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'imp_del' }),
    }));
    expect(res.status).toBe(200);
    expect(store.has('import:imp_del')).toBe(false);
  });

  it('alarm()：删除到期会话并清 active 指针，保留未到期会话并续订下一个闹钟', async () => {
    const now = Date.now();
    const expiredAt = now - 1000;
    const soon = now + 60_000;
    const later = now + 120_000;
    const state = makeDoState({
      'import:imp_expired': { data: { token: 'imp_expired', userId: 'u1' }, createdAt: now - 10000, expiresAt: expiredAt },
      'import_active:u1': 'imp_expired',
      'import:imp_soon': { data: { token: 'imp_soon', userId: 'u2' }, createdAt: now - 100, expiresAt: soon },
      'import:imp_later': { data: { token: 'imp_later', userId: 'u3' }, createdAt: now - 100, expiresAt: later },
    });
    await state.instance.alarm();
    expect(state.store.has('import:imp_expired')).toBe(false);
    expect(state.store.has('import_active:u1')).toBe(false);
    expect(state.store.has('import:imp_soon')).toBe(true);
    expect(state.store.has('import:imp_later')).toBe(true);
    expect(state.getAlarm()).toBe(soon);
  });

  it('alarm()：没有剩余会话时不再设置闹钟', async () => {
    const until = Date.now() - 1;
    const state = makeDoState({
      'import:imp_only': { data: { token: 'imp_only', userId: 'u1' }, createdAt: until - 1000, expiresAt: until },
    });
    await state.instance.alarm();
    expect(state.store.size).toBe(0);
    expect(state.getAlarm()).toBeNull();
  });
});
