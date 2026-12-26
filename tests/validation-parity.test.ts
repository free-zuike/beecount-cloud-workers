import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { pydanticUuidSchema } from '../src/lib/pydantic-validation';
import { makeHarness, registerUser, createLedger, type Harness } from './mcp-harness';
import writeRouter from '../src/routes/write';
import authRouter from '../src/routes/auth';
import profileRouter from '../src/routes/profile';
import readRouter from '../src/routes/read';
import workspaceRouter, { workspaceLedgerRouter } from '../src/routes/workspace';
import patsRouter from '../src/routes/pats';
import recurringRouter from '../src/routes/recurring';

// 对齐 FastAPI/Pydantic v2 的 422 校验矩阵回归测试。

let h: Harness;
let app: Hono<{ Bindings: any; Variables: { userId: string } }>;

beforeEach(() => {
  h = makeHarness();
  registerUser(h, 'u1', 'u1@example.com');
  createLedger(h, 'u1', 'led-1', 'L1', '账本');
  app = new Hono<{ Bindings: any; Variables: { userId: string } }>();
  app.use('*', async (c: any, next: any) => {
    c.set('userId', c.req.header('X-Test-User') || 'u1');
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/auth', authRouter as never);
  app.route('/api/v1/profile', profileRouter as never);
  app.route('/api/v1/profile/pats', patsRouter as never);
  app.route('/api/v1/write', writeRouter as never);
  app.route('/api/v1/read', readRouter as never);
  app.route('/api/v1/read/workspace', workspaceRouter as never);
  app.route('/api/v1', workspaceLedgerRouter as never);
  app.route('/api/v1', recurringRouter as never);
});

afterEach(() => h.sqlite.close());

function post(path: string, body: any, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
}

async function validation(res: Response) {
  expect(res.status).toBe(422);
  const body = await res.json() as any;
  expect(body.error.code).toBe('VALIDATION_ERROR');
  expect(body.detail).toBe('Request validation failed');
  return body.validation as Array<Record<string, any>>;
}

const txBase = {
  base_change_id: 0, tx_type: 'expense', amount: 12.5,
  happened_at: '2026-01-01T00:00:00Z', note: 'x',
};

describe('Pydantic 422 validation parity', () => {
  it('body 结构/缺失/JSON 解码错误', async () => {
    expect(await validation(await app.request('/api/v1/write/ledgers/L1/transactions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
    }, { DB: h.db } as any))).toEqual([{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }]);

    expect(await validation(await app.request('/api/v1/write/ledgers/L1/transactions', {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"a":1}',
    }, { DB: h.db } as any))).toEqual([{
      type: 'model_attributes_type', loc: ['body'],
      msg: 'Input should be a valid dictionary or object to extract fields from', input: "b'{\"a\":1}'",
    }]);
    const nonUtf8Text = await app.request('/api/v1/write/ledgers/L1/transactions', {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: new Uint8Array([0xff]),
    }, { DB: h.db } as any);
    expect(await validation(nonUtf8Text)).toEqual([{
      type: 'model_attributes_type', loc: ['body'],
      msg: 'Input should be a valid dictionary or object to extract fields from', input: "b'\\xff'",
    }]);
    const badUtf8Json = await app.request('/api/v1/write/ledgers/L1/transactions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: new Uint8Array([0xff]),
    }, { DB: h.db } as any);
    expect(badUtf8Json.status).toBe(400);
    expect(await badUtf8Json.json()).toEqual({ detail: 'There was an error parsing the body' });

    const plusJson = await validation(await app.request('/api/v1/write/ledgers/L1/transactions', {
      method: 'POST', headers: { 'Content-Type': 'application/foo+bar+json; charset=utf-8' },
      body: JSON.stringify({ ...txBase, amount: 'abc' }),
    }, { DB: h.db } as any));
    expect(plusJson[0].type).toBe('float_parsing');

    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', []))).toEqual([{
      type: 'model_attributes_type', loc: ['body'],
      msg: 'Input should be a valid dictionary or object to extract fields from', input: [],
    }]);
    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', 'null'))).toEqual([{
      type: 'model_attributes_type', loc: ['body'],
      msg: 'Input should be a valid dictionary or object to extract fields from', input: null,
    }]);

    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', '{bad'))).toEqual([{
      type: 'json_invalid', loc: ['body', 1], msg: 'JSON decode error', input: {},
      ctx: { error: 'Expecting property name enclosed in double quotes' },
    }]);
    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', '[1,]'))).toEqual([{
      type: 'json_invalid', loc: ['body', 3], msg: 'JSON decode error', input: {},
      ctx: { error: 'Expecting value' },
    }]);
    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', '   '))).toEqual([{
      type: 'json_invalid', loc: ['body', 3], msg: 'JSON decode error', input: {},
      ctx: { error: 'Expecting value' },
    }]);
  });

  it('缺失字段、类型转换与约束错误', async () => {
    const miss = await validation(await post('/api/v1/write/ledgers/L1/transactions', { base_change_id: 0 }));
    expect(miss).toEqual([
      { type: 'missing', loc: ['body', 'amount'], msg: 'Field required', input: { base_change_id: 0 } },
      { type: 'missing', loc: ['body', 'happened_at'], msg: 'Field required', input: { base_change_id: 0 } },
    ]);

    const badAmt = await validation(await post('/api/v1/write/ledgers/L1/transactions', { ...txBase, amount: 'abc' }));
    expect(badAmt).toEqual([{
      type: 'float_parsing', loc: ['body', 'amount'],
      msg: 'Input should be a valid number, unable to parse string as a number', input: 'abc',
    }]);

    const okay = await post('/api/v1/write/ledgers/L1/transactions', {
      ...txBase, amount: '12.5', exclude_from_stats: 'yes', exclude_from_budget: 0,
    });
    expect(okay.status).toBe(200);

    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', {
      ...txBase, exclude_from_stats: ' true ',
    }))).toEqual([{
      type: 'bool_parsing', loc: ['body', 'exclude_from_stats'],
      msg: 'Input should be a valid boolean, unable to interpret input', input: ' true ',
    }]);
    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', {
      ...txBase, exclude_from_budget: 2,
    }))).toEqual([{
      type: 'bool_parsing', loc: ['body', 'exclude_from_budget'],
      msg: 'Input should be a valid boolean, unable to interpret input', input: 2,
    }]);

    const badBoolType = await validation(await post('/api/v1/write/ledgers/L1/transactions', {
      ...txBase, exclude_from_stats: 1.5,
    }));
    expect(badBoolType[0].type).toBe('bool_type');

    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', {
      ...txBase, tx_type: 'bad',
    }))).toEqual([{
      type: 'literal_error', loc: ['body', 'tx_type'],
      msg: "Input should be 'expense', 'income' or 'transfer'", input: 'bad',
      ctx: { expected: "'expense', 'income' or 'transfer'" },
    }]);

    expect(await validation(await post('/api/v1/write/ledgers/L1/transactions', {
      ...txBase, happened_at: 'abc',
    }))).toEqual([{
      type: 'datetime_from_date_parsing', loc: ['body', 'happened_at'],
      msg: 'Input should be a valid datetime or date, input is too short', input: 'abc',
      ctx: { error: 'input is too short' },
    }]);
  });

  it('union 分支错误、strict extra_forbidden、min/max/pattern ctx', async () => {
    const tagsBad = await validation(await post('/api/v1/write/ledgers/L1/transactions', { ...txBase, tags: 123 }));
    expect(tagsBad).toEqual([
      { type: 'string_type', loc: ['body', 'tags', 'str'], msg: 'Input should be a valid string', input: 123 },
      { type: 'list_type', loc: ['body', 'tags', 'list[str]'], msg: 'Input should be a valid list', input: 123 },
    ]);

    const ruleBody = {
      action: 'create', client_id: '12345678-1234-5678-1234-567812345678',
      data: {
        name: 'x', frequency: 'daily', starts_at: '2026-01-01', time_zone: 'UTC',
        transaction: { amount: 5, extraKey: 1 },
      },
    };
    const extra = await validation(await post('/api/v1/ledgers/L1/recurring-rules', ruleBody));
    expect(extra).toContainEqual({
      type: 'extra_forbidden', loc: ['body', 'data', 'transaction', 'extraKey'],
      msg: 'Extra inputs are not permitted', input: 1,
    });

    const badPat = await validation(await post('/api/v1/profile/pats', { name: '', scopes: ['mcp:read'], expires_in_days: 0 }));
    expect(badPat).toContainEqual({
      type: 'string_too_short', loc: ['body', 'name'],
      msg: 'String should have at least 1 character', input: '', ctx: { min_length: 1 },
    });
    expect(badPat).toContainEqual({
      type: 'greater_than_equal', loc: ['body', 'expires_in_days'],
      msg: 'Input should be greater than or equal to 1', input: 0, ctx: { ge: 1 },
    });
    const badCur = await validation(await app.request('/api/v1/profile/me', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primary_currency: 'US-1' }),
    }, { DB: h.db } as any));
    expect(badCur).toEqual([{
      type: 'string_pattern_mismatch', loc: ['body', 'primary_currency'],
      msg: "String should match pattern '^[A-Za-z]{3,8}$'", input: 'US-1',
      ctx: { pattern: '^[A-Za-z]{3,8}$' },
    }]);
  });

  it('query 参数校验: int/float/bool/literal/datetime 与 ctx', async () => {
    const qloc = await app.request('/api/v1/read/ledgers/L1/transactions?limit=abc', {}, { DB: h.db } as any);
    expect(await validation(qloc)).toEqual([{
      type: 'int_parsing', loc: ['query', 'limit'],
      msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'abc',
    }]);
    const qge = await app.request('/api/v1/read/ledgers/L1/transactions?limit=0', {}, { DB: h.db } as any);
    expect(await validation(qge)).toEqual([{
      type: 'greater_than_equal', loc: ['query', 'limit'],
      msg: 'Input should be greater than or equal to 1', input: '0', ctx: { ge: 1 },
    }]);
    const qdt = await app.request('/api/v1/read/ledgers/L1/transactions?start_at=abc', {}, { DB: h.db } as any);
    expect(await validation(qdt)).toEqual([{
      type: 'datetime_from_date_parsing', loc: ['query', 'start_at'],
      msg: 'Input should be a valid datetime or date, input is too short', input: 'abc',
      ctx: { error: 'input is too short' },
    }]);
  });

  it('Pydantic UUID 支持的合法格式（32 位/花括号/urn）', () => {
    const schema = pydanticUuidSchema();
    const base = '12345678-1234-5678-1234-567812345678';
    for (const ok of [base, base.replace(/-/g, ''), `{${base}}`, `urn:uuid:${base}`, base.toUpperCase()]) {
      expect(schema.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of [`URN:UUID:${base}`, `{${base.replace(/-/g, '')}}`, ` ${base}`]) {
      expect(schema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('认证/PAT/Profile 等自定义 validator 同样走统一预处理', async () => {
    const reg = await app.request('/api/v1/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}',
    }, { DB: h.db, JWT_SECRET: 'test-secret', REGISTRATION_ENABLED: 'true' } as any);
    expect(await validation(reg)).toEqual([{
      type: 'model_attributes_type', loc: ['body'],
      msg: 'Input should be a valid dictionary or object to extract fields from', input: "b'{}'",
    }]);

    const badEmail = await post('/api/v1/auth/register', { email: 'bad', password: '123456' });
    expect(await validation(badEmail)).toEqual([{
      type: 'value_error', loc: ['body', 'email'],
      msg: 'Value error, Invalid email format', input: 'bad',
      ctx: { error: 'Invalid email format' },
    }]);

    const pat = await post('/api/v1/profile/pats', { name: 'x', scopes: ['mcp:read'], expires_in_days: '90' });
    expect(pat.status).toBe(201);
    const badPat = await post('/api/v1/profile/pats', { name: 'x', scopes: ['app_write'] });
    const issues = await validation(badPat);
    expect(issues).toContainEqual({
      type: 'literal_error', loc: ['body', 'scopes', 0],
      msg: "Input should be 'mcp:read' or 'mcp:write'", input: 'app_write',
      ctx: { expected: "'mcp:read' or 'mcp:write'" },
    });
  });
});
