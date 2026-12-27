/**
 * MCP 工具结果里的 Python int/float 文本契约回归：
 * 上游 FastMCP 用 pydantic_core 序列化工具结果，整数值 float 输出 `100.0`；
 * 本地 handler 结果经 pyFloat() 标记后由 pydanticToJson 还原同样文本。
 * transport 矩阵已逐字节覆盖 get_account_balances / analyze filters / reconcile /
 * workflow records / gallery；这里补未走 transport 的分支。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bindSelfCall, insertRow, makeHarness, mcpCtx, seed, type Harness } from './mcp-harness';
import { pydanticToJson } from '../src/lib/python-json';
import { setSelfCall, createTransaction, updateBudget } from '../src/mcp/tools/write-tools';
import { getBookkeepingContext, listChanges } from '../src/mcp/capability-tools';
import { saveClassificationRule } from '../src/mcp/rule-tools';

let h: Harness;

beforeEach(() => {
  h = makeHarness();
  seed(h);
});

afterEach(() => {
  setSelfCall(null);
  h?.sqlite.close();
});

describe('MCP 结果浮点文本（整数值 float 保留 .0）', () => {
  it('get_bookkeeping_context：账户 initial_balance / credit_limit 浮点字段', async () => {
    h.sqlite.prepare("UPDATE user_account_projection SET initial_balance = 100, credit_limit = 500 WHERE sync_id = 'a1'").run();
    const c = mcpCtx(h, 'u1');
    const out = await getBookkeepingContext(c, { ledger_id: 'L1' });
    const rendered = pydanticToJson(out);
    expect(rendered).toContain('"initial_balance": 100.0');
    expect(rendered).toContain('"credit_limit": 500.0');
  });

  it('create_transaction：整数金额回显为 float（100.0）', async () => {
    bindSelfCall(h, setSelfCall);
    const c = mcpCtx(h, 'u1');
    const out = await createTransaction(c, {
      amount: 100, ledger_id: 'L1', category: '餐饮', account: '现金',
      happened_at: '2026-05-15T10:00:00+08:00',
    }) as Record<string, unknown>;
    expect((out as { status?: string }).status).toBe('created');
    expect(pydanticToJson(out)).toContain('"amount": 100.0');
  });

  it('update_budget：amount 参数回显为 float', async () => {
    insertRow(h.sqlite, 'read_budget_projection', {
      sync_id: 'b1', user_id: 'u1', ledger_id: 'L1-i', budget_type: 'total',
      amount: 50, period: 'monthly', enabled: 1,
    });
    setSelfCall(async () => ({}));
    const c = mcpCtx(h, 'u1');
    const out = await updateBudget(c, { budget_id: 'b1', amount: 100 });
    expect(pydanticToJson(out)).toContain('"amount": 100.0');
  });

  it('save_classification_rule：min_amount / max_amount 整数边界保留 .0', async () => {
    const c = mcpCtx(h, 'u1');
    const out = await saveClassificationRule(c, {
      ledger_id: 'L1',
      data: { name: '金额区间', category_id: 'c1', note_contains: 'x', min_amount: 10, max_amount: 100 },
    });
    const rendered = pydanticToJson(out);
    expect(rendered).toContain('"min_amount": 10.0');
    expect(rendered).toContain('"max_amount": 100.0');
  });

  it('list_changes：transaction payload 的 amount / nativeAmount 浮点文本', async () => {
    insertRow(h.sqlite, 'sync_changes', {
      change_id: 1, user_id: 'u1', ledger_id: 'L1-i', entity_type: 'transaction',
      entity_sync_id: 't-int', action: 'upsert',
      payload_json: JSON.stringify({ syncId: 't-int', type: 'expense', amount: 38, nativeAmount: 38, happenedAt: '2026-05-02T03:30:00Z' }),
      updated_at: '2026-05-02T03:30:00Z', scope: 'ledger',
    });
    const c = mcpCtx(h, 'u1');
    const out = await listChanges(c, { ledger_id: 'L1' });
    const rendered = pydanticToJson(out);
    expect(rendered).toContain('"amount": 38.0');
    expect(rendered).toContain('"nativeAmount": 38.0');
  });
});
