import { describe, it } from 'vitest';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { executeDueRules } from '../src/mcp/rule-tools';
import { createTransactions } from '../src/mcp/tools/write-tools';

import type { McpContext } from '../src/mcp/types';
import * as fs from 'fs';

const USER = 'e276418d-fb72-45bc-8b7a-d44bb7befea6';
const LEDGER = 'test-ledger-1795880847';

describe('debug: recurring execution exception', () => {
  it('reveal swallowed error', async () => {
    const real = createRealDb();
    const sqlite = real.sqlite;
    await initializeDatabase(real.db);
    sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin, is_enabled) VALUES (?,?,?,1,1)").run(USER, 'u@x.com', 'x');
    sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES (?,?,?,?,?,1,datetime('now'))").run(LEDGER, USER, 'zz-test-recurring', '【测试】周期入账验证', 'CNY');
    sqlite.prepare("INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?,?,?,datetime('now'))").run(LEDGER, USER, 'owner');
    const dataJson = fs.readFileSync('tmp-rule-data.json', 'utf8');
    sqlite.prepare("INSERT INTO mcp_state_records (id, user_id, ledger_id, kind, revision, status, data_json, next_due_at, created_at, updated_at) VALUES (?,?,?,?,1,'active',?,?,datetime('now'),datetime('now'))")
      .run('test-rule-1795880847', USER, LEDGER, 'recurring_rule', dataJson, '2026-11-27T16:00:00.000Z');

    const ctx = { db: real.db, userId: '', jwtSecret: 'x', baseUrl: 'https://internal', scopes: ['mcp:write'] } as unknown as McpContext;
    const results = await executeDueRules(ctx, { now: '2026-12-02T01:36:00Z', limit: 20 });
    console.log('EXEC-RESULTS', JSON.stringify(results));

    // 手动复现内层调用，拿到完整异常
    const data = JSON.parse(dataJson);
    const txRaw = data.rule.transaction as Record<string, unknown>;
    const due = '2026-11-27T16:00:00.000Z';
    const key = 'debug-key-1';
    const rowCtx = { ...ctx, userId: USER } as McpContext;
    try {
      const outcome = await createTransactions(rowCtx, {
        ledger_id: 'zz-test-recurring',
        transactions: [{ ...txRaw, happened_at: due } as never],
        idempotency_key: key,
        add_mcp_tag: true,
      } as never);
      console.log('MANUAL-OK', JSON.stringify(outcome));
    } catch (e) {
      console.log('MANUAL-ERR', (e as Error)?.name, (e as Error)?.message);
      console.log('MANUAL-STACK', (e as Error)?.stack?.split('\n').slice(0, 8).join('\n'));
    }
  });
});
