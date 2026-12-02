import { describe, expect, it } from 'vitest';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { app as fullApp } from '../src/index';
import { executeDueRules } from '../src/mcp/rule-tools';
import type { McpContext } from '../src/mcp/types';

const USER = 'e276418d-fb72-45bc-8b7a-d44bb7befea6';
const LEDGER = 'test-ledger-1795880847';
const RULE = 'test-rule-1795880847';
const JWT = 'integration-test-secret';

// 回归：cron 周期入账依赖的 selfCall 默认为进程内 app.fetch 自调用。
// 曾因未实现默认 selfCall（只有测试注入 mock），生产 cron 每次执行都抛
// 'selfCall not configured' 并回滚 —— 规则永远不自动入账。
describe('selfCall 进程内自调用：cron 周期入账全链路', () => {
  it('executeDueRules 通过 app.fetch 自调用 write 路由创建交易', async () => {
    const real = createRealDb();
    const sqlite = real.sqlite;
    await initializeDatabase(real.db);
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin, is_enabled) VALUES (?,?,?,1,1)").run(USER, 'u@x.com', 'x');
    sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES (?,?,?,?,?,1,datetime('now'))").run(LEDGER, USER, 'zz-test-recurring', 'T', 'CNY');
    sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?,?,?,datetime('now'))").run(LEDGER, USER, 'owner');
    const data = {
      rule: { name: 'T', transaction: { tx_type: 'expense', amount: 0.01, note: null, category_id: null, category: null, account_id: null, account: null }, frequency: 'daily', interval: 1, starts_at: '2026-11-28', time_zone: 'Asia/Shanghai', ends_at: null, enabled: true, allow_backfill: false, dst_policy: 'skip' },
      anchor_local: '2026-11-28T00:00:00+08:00', execution_owner: 'cloud', executed_count: 0, next_index: 0,
    };
    sqlite.prepare("INSERT INTO mcp_state_records (id, user_id, ledger_id, kind, revision, status, data_json, next_due_at, created_at, updated_at) VALUES (?,?,?,?,1,'active',?,?,datetime('now'),datetime('now'))")
      .run(RULE, USER, LEDGER, 'recurring_rule', JSON.stringify(data), '2026-11-27T16:00:00.000Z');

    const env = { DB: real.db, JWT_SECRET: JWT, BEECOUNT_DO: { idFromName: () => ({}), get: () => ({ fetch: async () => new Response('ok') }) }, API_PREFIX: '/api/v1' };
    // 触发一次请求 → 中间件安装 selfCall
    await fullApp.request('/healthz', {}, env as never);

    const ctx = { db: real.db, userId: '', jwtSecret: JWT, baseUrl: '', scopes: ['mcp:write'], env: env as never } as unknown as McpContext;
    const results = await executeDueRules(ctx, { now: '2026-12-02T02:00:00Z', limit: 20 });
    const ruleAfter = sqlite.prepare("SELECT status, revision, json_extract(data_json,'$.executed_count') AS ec, next_due_at FROM mcp_state_records WHERE id=?").get(RULE) as Record<string, unknown>;
    const txs = sqlite.prepare("SELECT sync_id, tx_type, amount, happened_at FROM read_tx_projection WHERE ledger_id=?").all(LEDGER);
    expect(results.length).toBe(1);
    expect(ruleAfter.ec).toBe(1);
    expect((txs as unknown[]).length).toBe(1);
  });
});
