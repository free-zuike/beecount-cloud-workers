import { describe, expect, it } from 'vitest';
import { toStorageUtcIso } from '../src/lib/datetime';

describe('toStorageUtcIso', () => {
  it('统一为固定 3 位毫秒 UTC Z，保证字典序等于时间顺序', () => {
    expect(toStorageUtcIso('2026-09-29T16:00:00.000Z')).toBe('2026-09-29T16:00:00.000Z');
    expect(toStorageUtcIso('2026-09-29T16:00:00+00:00')).toBe('2026-09-29T16:00:00.000Z');
    expect(toStorageUtcIso('2026-09-29 16:00:00')).toBe('2026-09-29T16:00:00.000Z');
    expect(toStorageUtcIso('2026-09-29T16:00:00.123Z')).toBe('2026-09-29T16:00:00.123Z');
    expect(toStorageUtcIso('2026-09-29T16:00:00.123456+00:00')).toBe('2026-09-29T16:00:00.123Z');
    expect(toStorageUtcIso('2026-09-30T00:00:00+08:00')).toBe('2026-09-29T16:00:00.000Z');
    expect(toStorageUtcIso('invalid')).toBeNull();
  });

  it('同一秒内零毫秒与非零毫秒排序正确', () => {
    const zero = toStorageUtcIso('2026-09-29T16:00:00.000Z')!;
    const one = toStorageUtcIso('2026-09-29T16:00:00.001Z')!;
    expect(zero < one).toBe(true);
  });
});
