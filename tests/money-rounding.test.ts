import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Hono } from 'hono';
import readRouter from '../src/routes/read';
import summaryRouter from '../src/routes/summary';
import workspaceRouter from '../src/routes/workspace';
import { currencyDecimals, roundCurrencyAmount } from '../src/lib/money';

// issue #165 —— 读端点金额浮点尾差统一按两位小数修整（对齐上游 src/money.py +
// tests/test_workspace_accounts_balance_rounding.py）：
// - Decimal 最短十进制表示 + ROUND_HALF_UP，舍入为零归一为 +0；
// - 所有币种统一两位小数（JPY / KRW 等零小数位币种不做 0 位映射）；
// - 账户余额/收支小计、账本卡片 totals、summary 同口径修整。

describe('roundCurrencyAmount（对齐上游 src/money.py，issue #165）', () => {
  it('负尾差 / 正尾差舍入为零，并归一为 +0', () => {
    for (const v of [-7.275957614183426e-12, -4.547473508864641e-12, 1.0913936421275139e-11]) {
      const r = roundCurrencyAmount(v, 'CNY');
      expect(r).toBe(0);
      expect(Object.is(r, 0)).toBe(true); // 不得是 -0
    }
    expect(Object.is(roundCurrencyAmount(-0, 'CNY'), 0)).toBe(true);
    expect(Object.is(roundCurrencyAmount(-0.001, 'CNY'), 0)).toBe(true);
  });

  it('聚合尾差按最短十进制表示落回两位小数', () => {
    expect(roundCurrencyAmount(368.03000000000003, 'CNY')).toBe(368.03);
    expect(roundCurrencyAmount(0.1 + 0.7, 'CNY')).toBe(0.8); // 0.7999999999999999
    expect(roundCurrencyAmount(1000.4 + 0.1 + 0.2, 'KRW')).toBe(1000.7);
  });

  it('.xx5 边界十进制半进位（tie 远离零；内置 round/toFixed 会给 0.61）', () => {
    expect(roundCurrencyAmount(0.615, 'CNY')).toBe(0.62);
    expect(roundCurrencyAmount(1.005, 'CNY')).toBe(1.01);
    expect(roundCurrencyAmount(-1.005, 'CNY')).toBe(-1.01);
  });

  it('所有币种统一两位小数：JPY/KRW 小数金额原值保留', () => {
    expect(currencyDecimals('JPY')).toBe(2);
    expect(currencyDecimals('KRW')).toBe(2);
    expect(currencyDecimals('CNY')).toBe(2);
    expect(currencyDecimals(undefined)).toBe(2);
    expect(roundCurrencyAmount(100.5, 'JPY')).toBe(100.5);
    expect(roundCurrencyAmount(1000.4, 'KRW')).toBe(1000.4);
  });

  it('非有限值原样返回', () => {
    expect(Number.isNaN(roundCurrencyAmount(Number.NaN, 'CNY'))).toBe(true);
    expect(roundCurrencyAmount(Number.POSITIVE_INFINITY, 'CNY')).toBe(Number.POSITIVE_INFINITY);
  });
});

let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE ledgers (id TEXT PRIMARY KEY, user_id TEXT, external_id TEXT, name TEXT, currency TEXT, month_start_day INTEGER DEFAULT 1, created_at TEXT DEFAULT '2025-01-01T00:00:00Z');
    CREATE TABLE ledger_members (ledger_id TEXT, user_id TEXT, role TEXT);
    CREATE TABLE sync_changes (change_id INTEGER PRIMARY KEY, user_id TEXT, ledger_id TEXT, entity_type TEXT, action TEXT, scope TEXT);
    CREATE TABLE user_account_projection (
      exclude_from_total INTEGER DEFAULT 0,
      billing_day_rule TEXT,
      sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, account_type TEXT, currency TEXT, initial_balance REAL,
      note TEXT, credit_limit REAL, billing_day INTEGER, payment_due_day INTEGER, bank_name TEXT, card_last_four TEXT,
      hidden INTEGER DEFAULT 0, source_change_id INTEGER DEFAULT 0
    );
    CREATE TABLE read_tx_projection (
      pending_attachment_gc_json TEXT, attachment_gc_after TEXT,
      sync_id TEXT PRIMARY KEY, ledger_id TEXT, tx_type TEXT, amount REAL, currency_code TEXT, native_amount REAL,
      happened_at TEXT, account_sync_id TEXT, from_account_sync_id TEXT, to_account_sync_id TEXT, exclude_from_stats INTEGER DEFAULT 0
    );
    CREATE TABLE user_profiles (user_id TEXT PRIMARY KEY, primary_currency TEXT);
    CREATE TABLE exchange_rate_cache (base_currency TEXT PRIMARY KEY, payload_json TEXT);
    CREATE TABLE user_exchange_rate_projection (user_id TEXT, base_currency TEXT, quote_currency TEXT, rate TEXT);
    INSERT INTO users VALUES ('user-1', 'rounding@example.com');
    INSERT INTO ledgers (id, user_id, external_id, name, currency) VALUES ('ledger-1', 'user-1', 'lg1', '尾差复现', 'CNY');
    INSERT INTO ledger_members (ledger_id, user_id, role) VALUES ('ledger-1', 'user-1', 'owner');
  `);

  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let params: SQLInputValue[] = [];
      return {
        bind(...values: SQLInputValue[]) { params = values; return this; },
        async first() { return statement.get(...params) ?? null; },
        async all() { return { results: statement.all(...params) }; },
        async run() { return { success: true, results: [], meta: {} }; },
      };
    },
  } as unknown as D1Database;

  app = new Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => { c.set('userId', 'user-1'); await next(); });
  app.route('/api/v1/read', readRouter);
  app.route('/api/v1/read/summary', summaryRouter);
  app.route('/api/v1/read/workspace', workspaceRouter);
});

afterEach(() => sqlite.close());

function addAccount(id: string, currency = 'CNY', initial = 0) {
  sqlite.prepare(`INSERT INTO user_account_projection
    (sync_id, user_id, name, account_type, currency, initial_balance) VALUES (?, 'user-1', ?, 'debit', ?, ?)`)
    .run(id, id, currency, initial);
}

let txSeq = 0;
function addTx(overrides: Record<string, SQLInputValue> = {}) {
  txSeq += 1;
  const row: Record<string, SQLInputValue> = {
    sync_id: `tx-${txSeq}`, ledger_id: 'ledger-1', tx_type: 'expense', amount: 1, currency_code: 'CNY', native_amount: null,
    happened_at: '2026-01-15T12:00:00.000Z', account_sync_id: null,
    from_account_sync_id: null, to_account_sync_id: null, exclude_from_stats: 0,
    ...overrides,
  };
  const columns = Object.keys(row);
  sqlite.prepare(`INSERT INTO read_tx_projection (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
}

async function getJson<T>(path: string): Promise<T> {
  const response = await app.request(path, undefined, { DB: db });
  expect(response.status).toBe(200);
  return response.json() as Promise<T>;
}

type AccountRow = { id?: string; name?: string; balance: number; income_total: number; expense_total: number; tx_count?: number };

describe('读端点金额尾差修整（对齐上游 test_workspace_accounts_balance_rounding.py）', () => {
  it('账户余额负尾差归零为 +0（income - expense - 转出 + 转入 按分精确为 0）', async () => {
    addAccount('acc-neg');
    addAccount('acc-dst');
    addTx({ tx_type: 'income', amount: 39509.28, account_sync_id: 'acc-neg' });
    addTx({ tx_type: 'expense', amount: 35862.91, account_sync_id: 'acc-neg' });
    addTx({ tx_type: 'transfer', amount: 7640.78, from_account_sync_id: 'acc-neg', to_account_sync_id: 'acc-dst' });
    addTx({ tx_type: 'transfer', amount: 3994.41, from_account_sync_id: 'acc-dst', to_account_sync_id: 'acc-neg' });

    const rows = await getJson<AccountRow[]>('/api/v1/read/workspace/accounts');
    const neg = rows.find(r => (r.id ?? r.name) === 'acc-neg')!;
    expect(neg.balance).toBe(0);
    expect(Object.is(neg.balance, 0)).toBe(true); // 不得是 -0
    expect(neg.income_total).toBe(39509.28);
    expect(neg.expense_total).toBe(35862.91);
    expect(neg.tx_count).toBe(4);
  });

  it('账户正尾差归零为 0', async () => {
    addAccount('acc-pos');
    addAccount('acc-dst');
    addTx({ tx_type: 'income', amount: 70945.10, account_sync_id: 'acc-pos' });
    addTx({ tx_type: 'expense', amount: 64654.77, account_sync_id: 'acc-pos' });
    addTx({ tx_type: 'transfer', amount: 22764.05, from_account_sync_id: 'acc-pos', to_account_sync_id: 'acc-dst' });
    addTx({ tx_type: 'transfer', amount: 16473.72, from_account_sync_id: 'acc-dst', to_account_sync_id: 'acc-pos' });

    const rows = await getJson<AccountRow[]>('/api/v1/read/workspace/accounts');
    const pos = rows.find(r => (r.id ?? r.name) === 'acc-pos')!;
    expect(pos.balance).toBe(0);
    expect(Object.is(pos.balance, 0)).toBe(true);
    expect(pos.income_total).toBe(70945.10);
    expect(pos.expense_total).toBe(64654.77);
  });

  it('分组小计 SUM 尾差：0.1 + 0.7 → 0.8，balance 99.2', async () => {
    addAccount('acc-sum');
    addTx({ tx_type: 'income', amount: 100, account_sync_id: 'acc-sum' });
    addTx({ tx_type: 'expense', amount: 0.1, account_sync_id: 'acc-sum' });
    addTx({ tx_type: 'expense', amount: 0.7, account_sync_id: 'acc-sum' });

    const rows = await getJson<AccountRow[]>('/api/v1/read/workspace/accounts');
    const sum = rows.find(r => (r.id ?? r.name) === 'acc-sum')!;
    expect(sum.expense_total).toBe(0.8);
    expect(sum.balance).toBe(99.2);
    expect(sum.income_total).toBe(100);
  });

  it('.xx5 边界半进位：0.615 → 0.62', async () => {
    addAccount('acc-half');
    addTx({ tx_type: 'income', amount: 0.615, account_sync_id: 'acc-half' });

    const rows = await getJson<AccountRow[]>('/api/v1/read/workspace/accounts');
    const half = rows.find(r => (r.id ?? r.name) === 'acc-half')!;
    expect(half.balance).toBe(0.62);
    expect(half.income_total).toBe(0.62);
  });

  it('JPY / KRW 零小数位币种：小数金额保留两位，不改成整数', async () => {
    addAccount('acc-jpy', 'JPY');
    addAccount('acc-krw', 'KRW');
    addTx({ tx_type: 'income', amount: 100.5, account_sync_id: 'acc-jpy', currency_code: 'JPY' });
    addTx({ tx_type: 'income', amount: 1000.4, account_sync_id: 'acc-krw', currency_code: 'KRW' });
    addTx({ tx_type: 'income', amount: 0.1, account_sync_id: 'acc-krw', currency_code: 'KRW' });
    addTx({ tx_type: 'income', amount: 0.2, account_sync_id: 'acc-krw', currency_code: 'KRW' });

    const rows = await getJson<AccountRow[]>('/api/v1/read/workspace/accounts');
    const jpy = rows.find(r => (r.id ?? r.name) === 'acc-jpy')!;
    const krw = rows.find(r => (r.id ?? r.name) === 'acc-krw')!;
    expect(jpy.income_total).toBe(100.5);
    expect(jpy.balance).toBe(100.5);
    expect(krw.income_total).toBe(1000.7);
    expect(krw.balance).toBe(1000.7);
  });

  it('/read/ledgers 账本卡片 totals 同样修整', async () => {
    addAccount('acc-card');
    addTx({ tx_type: 'income', amount: 100, account_sync_id: 'acc-card' });
    addTx({ tx_type: 'expense', amount: 0.1, account_sync_id: 'acc-card' });
    addTx({ tx_type: 'expense', amount: 0.7, account_sync_id: 'acc-card' });

    const ledgers = await getJson<Array<{ ledger_id: string; income_total: number; expense_total: number; balance: number }>>('/api/v1/read/ledgers');
    const led = ledgers.find(l => l.ledger_id === 'lg1')!;
    expect(led.expense_total).toBe(0.8);
    expect(led.income_total).toBe(100);
    expect(led.balance).toBe(99.2);
  });

  it('/read/ledgers/:id 详情与 /read/summary 同口径修整', async () => {
    addAccount('acc-detail');
    addTx({ tx_type: 'income', amount: 100, account_sync_id: 'acc-detail' });
    addTx({ tx_type: 'expense', amount: 0.1, account_sync_id: 'acc-detail' });
    addTx({ tx_type: 'expense', amount: 0.7, account_sync_id: 'acc-detail' });

    const detail = await getJson<{ income_total: number; expense_total: number; balance: number }>('/api/v1/read/ledgers/lg1');
    expect(detail.expense_total).toBe(0.8);
    expect(detail.income_total).toBe(100);
    expect(detail.balance).toBe(99.2);

    const summary = await getJson<{ income_total: number; expense_total: number; balance: number }>('/api/v1/read/summary?ledger_id=lg1');
    expect(summary.expense_total).toBe(0.8);
    expect(summary.income_total).toBe(100);
    expect(summary.balance).toBe(99.2);
  });
});
