/**
 * 对齐上游 ledger_access.require_accessible_ledger_by_external_id 的拒绝计数：
 * 账本存在但当前用户无权访问 → beecount_shared_ledger_access_denied_total{reason}：
 *  - 读路径（任意成员可读）：非成员 → reason="not_member"；
 *  - 写路径（要求 owner/editor 角色）：无权 → reason="role"；
 *  - 账本根本不存在 → 不计（普通 404）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { makeHarness, seed, buildReadApp, type Harness } from './mcp-harness';
import { renderPrometheusMetrics, resetMetricsForTests } from '../src/lib/metrics';

let h: Harness;

beforeEach(() => {
  resetMetricsForTests();
  h = makeHarness();
  seed(h);
});

afterEach(() => h?.sqlite.close());

const metricLine = (reason: string): string | undefined =>
  renderPrometheusMetrics().split('\n').find((l) => l.startsWith(`beecount_shared_ledger_access_denied_total{reason="${reason}"}`));

describe('shared_ledger_access_denied_total 指标（对齐上游 ledger_access）', () => {
  it('读路径非成员访问已存在账本 → reason="not_member"；访问不存在账本不计数', async () => {
    const readApp = buildReadApp(h.db);
    const env = { DB: h.db, JWT_SECRET: 'test-secret' } as never;

    // u2 不是 L1 的成员
    const denied = await readApp.request('/api/v1/read/ledgers/L1/transactions', { headers: { 'X-Test-User': 'u2' } }, env);
    expect(denied.status).toBe(404);
    expect(metricLine('not_member')).toBe('beecount_shared_ledger_access_denied_total{reason="not_member"} 1.0');

    const missing = await readApp.request('/api/v1/read/ledgers/no-such-ledger/transactions', { headers: { 'X-Test-User': 'u2' } }, env);
    expect(missing.status).toBe(404);
    expect(metricLine('not_member')).toBe('beecount_shared_ledger_access_denied_total{reason="not_member"} 1.0');
    expect(metricLine('role')).toBeUndefined();
  });

  it('写路径无权访问已存在账本 → reason="role"', async () => {
    const res = await h.app.request('/api/v1/write/ledgers/L1/transactions', {
      method: 'POST',
      headers: { 'X-Test-User': 'u2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_change_id: 0, tx_type: 'expense', amount: 1, happened_at: '2026-05-02T03:30:00Z' }),
    }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(res.status).toBe(404);
    expect(metricLine('role')).toBe('beecount_shared_ledger_access_denied_total{reason="role"} 1.0');
  });

  it('有权访问不计数（owner 正常 200）', async () => {
    const readApp = buildReadApp(h.db);
    const ok = await readApp.request('/api/v1/read/ledgers/L1/transactions', { headers: { 'X-Test-User': 'u1' } }, { DB: h.db, JWT_SECRET: 'test-secret' } as never);
    expect(ok.status).toBe(200);
    expect(metricLine('not_member')).toBeUndefined();
    expect(metricLine('role')).toBeUndefined();
  });
});
