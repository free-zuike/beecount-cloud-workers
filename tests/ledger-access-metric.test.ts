/**
 * 对齐上游 ledger_access.require_accessible_ledger_by_external_id 的拒绝计数：
 * 账本存在但当前用户无权访问 → beecount_shared_ledger_access_denied_total{reason}：
 *  - 读路径（roles 未限定，任意成员可读）：非成员 → reason="not_member"；
 *  - owner 限定路径（roles={owner}）：非 owner → reason="role"（含非成员）；
 *  - 账本根本不存在 → 不计（普通 404）；
 *  - 走 get_accessible_ledger_by_external_id 的读写路由（/read、/write）不计。
 * 上游埋点位置：members.py（list/update_role/remove/transfer）、invites.py（create/list/revoke）、
 * recurring.py（list_rules）、shared_resources.py、member_stats.py。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { makeHarness, seed, buildReadApp, buildRouterApp, type Harness } from './mcp-harness';
import { workspaceLedgerRouter } from '../src/routes/workspace';
import recurringRouter from '../src/routes/recurring';
import { renderPrometheusMetrics, resetMetricsForTests } from '../src/lib/metrics';

let h: Harness;
let workspaceApp: ReturnType<typeof buildRouterApp>;
let recurringApp: ReturnType<typeof buildRouterApp>;
const env = () => ({ DB: h.db, JWT_SECRET: 'test-secret' }) as never;

beforeEach(() => {
  resetMetricsForTests();
  h = makeHarness();
  seed(h);
  workspaceApp = buildRouterApp(workspaceLedgerRouter as never, '/api/v1', h.db);
  recurringApp = buildRouterApp(recurringRouter as never, '/api/v1', h.db);
});

afterEach(() => h?.sqlite.close());

const metricLine = (reason: string): string | undefined =>
  renderPrometheusMetrics().split('\n').find((l) => l.startsWith(`beecount_shared_ledger_access_denied_total{reason="${reason}"}`));

describe('shared_ledger_access_denied_total 指标（对齐上游 ledger_access）', () => {
  it('未限定角色路径：非成员访问已存在账本 → not_member；账本不存在不计数', async () => {
    // GET members / member-stats / shared-resources 均对应上游无 roles 过滤的 require 调用
    for (const path of [
      '/api/v1/ledgers/L1/members',
      '/api/v1/ledgers/L1/member-stats',
      '/api/v1/ledgers/L1/shared-resources',
    ]) {
      const res = await workspaceApp.request(path, { headers: { 'X-Test-User': 'u2' } }, env());
      expect(res.status, path).toBe(404);
    }
    const expectedCount = 3;
    expect(metricLine('not_member')).toBe(`beecount_shared_ledger_access_denied_total{reason="not_member"} ${expectedCount}.0`);
    expect(metricLine('role')).toBeUndefined();

    const missing = await workspaceApp.request('/api/v1/ledgers/no-such-ledger/members', { headers: { 'X-Test-User': 'u2' } }, env());
    expect(missing.status).toBe(404);
    expect(metricLine('not_member')).toBe(`beecount_shared_ledger_access_denied_total{reason="not_member"} ${expectedCount}.0`);
  });

  it('DELETE member 非成员 → not_member', async () => {
    const res = await workspaceApp.request('/api/v1/ledgers/L1/members/u1', {
      method: 'DELETE',
      headers: { 'X-Test-User': 'u2' },
    }, env());
    expect(res.status).toBe(404);
    expect(metricLine('not_member')).toBe('beecount_shared_ledger_access_denied_total{reason="not_member"} 1.0');
  });

  it('owner 限定路径：非 owner（含 editor 与非成员）→ role', async () => {
    // u1 是 L2 的 editor（u2 是 owner）→ 不满足 roles={owner}
    const listInvites = await workspaceApp.request('/api/v1/ledgers/L2/invites', {
      headers: { 'X-Test-User': 'u1' },
    }, env());
    expect(listInvites.status).toBe(404);

    // u2 对 L1 既不是成员也不是 owner，但调用方限定 owner → 上游 reason 仍为 role
    const createInvite = await workspaceApp.request('/api/v1/ledgers/L1/invites', {
      method: 'POST',
      headers: { 'X-Test-User': 'u2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ expires_in_hours: 24, role: 'editor' }),
    }, env());
    expect(createInvite.status).toBe(404);

    const revokeInvite = await workspaceApp.request('/api/v1/ledgers/L1/invites/ABC234', {
      method: 'DELETE',
      headers: { 'X-Test-User': 'u2' },
    }, env());
    expect(revokeInvite.status).toBe(404);

    const patchRole = await workspaceApp.request('/api/v1/ledgers/L1/members/u2', {
      method: 'PATCH',
      headers: { 'X-Test-User': 'u2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'editor' }),
    }, env());
    expect(patchRole.status).toBe(404);

    const transfer = await workspaceApp.request('/api/v1/ledgers/L1/transfer', {
      method: 'POST',
      headers: { 'X-Test-User': 'u2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ new_owner_user_id: 'u1' }),
    }, env());
    expect(transfer.status).toBe(404);

    // 不存在的账本不计数
    const missing = await workspaceApp.request('/api/v1/ledgers/no-such-ledger/invites', {
      headers: { 'X-Test-User': 'u2' },
    }, env());
    expect(missing.status).toBe(404);

    expect(metricLine('role')).toBe('beecount_shared_ledger_access_denied_total{reason="role"} 5.0');
    expect(metricLine('not_member')).toBeUndefined();
  });

  it('recurring-rules 列表：非成员 → not_member', async () => {
    const res = await recurringApp.request('/api/v1/ledgers/L1/recurring-rules', {
      headers: { 'X-Test-User': 'u2' },
    }, env());
    expect(res.status).toBe(404);
    expect(metricLine('not_member')).toBe('beecount_shared_ledger_access_denied_total{reason="not_member"} 1.0');
    expect(metricLine('role')).toBeUndefined();
  });

  it('有权访问不计数（owner / editor 正常 200）', async () => {
    const owner = await workspaceApp.request('/api/v1/ledgers/L1/members', { headers: { 'X-Test-User': 'u1' } }, env());
    expect(owner.status).toBe(200);
    const editor = await workspaceApp.request('/api/v1/ledgers/L2/members', { headers: { 'X-Test-User': 'u1' } }, env());
    expect(editor.status).toBe(200);
    expect(metricLine('not_member')).toBeUndefined();
    expect(metricLine('role')).toBeUndefined();
  });

  it('read 路径（get_accessible_ledger_by_external_id）不计数', async () => {
    const readApp = buildReadApp(h.db);
    const res = await readApp.request('/api/v1/read/ledgers/L1/transactions', { headers: { 'X-Test-User': 'u2' } }, env());
    expect(res.status).toBe(404);
    expect(metricLine('not_member')).toBeUndefined();
    expect(metricLine('role')).toBeUndefined();
  });
});
