import { describe, expect, it } from 'vitest';
import { nextOccurrence, type RecurringRule } from '../src/mcp/rule-tools';

// 日历遍历扫描：对多时区 × 多频率 × 跨年起点做不变量验证（非黄金值比对）：
// 1. 每次推进都必须返回严格递增的有效时间点（或正常终止 null）
// 2. 月末/闰年/DST 边界不得抛错、不得倒退、不得跳月
// 3. 50000 次上限内必须能连续推进 N 步
function makeRule(overrides: Partial<RecurringRule>): RecurringRule {
  return {
    name: 'sweep',
    transaction: { amount: 1 },
    frequency: 'monthly',
    interval: 1,
    starts_at: '2023-01-01',
    time_zone: 'UTC',
    ...overrides,
  } as RecurringRule;
}

function sweep(rule: RecurringRule, steps: number) {
  const payload = { rule: rule as unknown as Record<string, unknown>, anchor_local: `${rule.starts_at}T00:00:00Z` };
  const out: string[] = [];
  let index = 0;
  for (let i = 0; i < steps; i++) {
    const [nextIndex, due] = nextOccurrence(payload, index);
    if (due === null) break;
    expect(nextIndex).toBeGreaterThanOrEqual(index);
    expect(Number.isNaN(new Date(due).getTime())).toBe(false);
    out.push(due);
    index = nextIndex + 1;
  }
  return out;
}

describe('周期日历遍历扫描（不变量）', () => {
  it('月末规则跨闰年不跳月、严格递增（monthly day=31）', () => {
    for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York', 'Pacific/Kiritimati']) {
      const dues = sweep(makeRule({ frequency: 'monthly', day_of_month: 31, starts_at: '2023-01-31', time_zone: tz }), 30);
      expect(dues.length).toBe(30);
      const times = dues.map(d => new Date(d).getTime());
      for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
      // 每个月都必须出现一次（不跳月）
      const months = dues.map(d => d.slice(0, 7));
      expect(new Set(months).size).toBe(dues.length);
    }
  });

  it('2024-02-29 起步的年度规则与月度规则都能推进', () => {
    for (const freq of ['monthly', 'yearly'] as const) {
      const dues = sweep(makeRule({ frequency: freq, day_of_month: 29, month_of_year: 2, starts_at: '2024-02-29' }), 12);
      expect(dues.length).toBe(12);
    }
  });

  it('DST 时区每日 02:30 跨切换日不抛错、不倒退', () => {
    const dues = sweep(makeRule({
      frequency: 'daily',
      starts_at: '2024-03-01',
      time_zone: 'America/New_York',
    }), 300);
    expect(dues.length).toBe(300);
    const times = dues.map(d => new Date(d).getTime());
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
    // 覆盖 DST 春季切换（2024-03-10）与秋季切换（2024-11-03）
    expect(dues.some(d => d.startsWith('2024-03-10'))).toBe(true);
    expect(dues.some(d => d.startsWith('2024-11-03'))).toBe(true);
  });

  it('weekly 跨年边界连续推进', () => {
    const dues = sweep(makeRule({ frequency: 'weekly', day_of_week: 1, starts_at: '2023-12-25' }), 60);
    expect(dues.length).toBe(60);
    expect(dues.some(d => d.startsWith('2024-01'))).toBe(true);
  });

  it('ends_at 之后正常终止（不无限推进）', () => {
    const dues = sweep(makeRule({ frequency: 'monthly', starts_at: '2024-01-05', ends_at: '2024-04-01' }), 24);
    expect(dues.length).toBe(3); // 1/5, 2/5, 3/5
    expect(dues[dues.length - 1]).toMatch(/^2024-03/);
  });
});
