import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import aiRouter from '../src/routes/ai';

vi.mock('../src/services/rag-refresh', () => {
  class MockEmbeddingNotConfiguredError extends Error {}
  return {
    EmbeddingNotConfiguredError: MockEmbeddingNotConfiguredError,
    embedQuery: vi.fn(),
    getRagService: vi.fn(),
  };
});

import { embedQuery, getRagService } from '../src/services/rag-refresh';

const USER = 'user-1';
let sqlite: DatabaseSync;
let db: D1Database;
let app: Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>;

function makeD1(s: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const statement = s.prepare(sql);
      let params: unknown[] = [];
      return {
        bind(...values: unknown[]) { params = values; return this; },
        async run() {
          const r = statement.run(...(params as never[]));
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
        },
        async first<T = unknown>() {
          const row = statement.get(...(params as never[])) as T | undefined;
          return row ?? null;
        },
        async all<T = unknown>() {
          return { results: statement.all(...(params as never[])) as T[] };
        },
      };
    },
    async batch(stmts: { run(): Promise<unknown> }[]) {
      s.exec('BEGIN');
      try {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        s.exec('COMMIT');
        return out;
      } catch (e) {
        s.exec('ROLLBACK');
        throw e;
      }
    },
  } as unknown as D1Database;
}

const DDL = `
  CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL);
  CREATE TABLE user_profiles (user_id TEXT PRIMARY KEY, ai_config_json TEXT, primary_currency TEXT);
  CREATE TABLE ledgers (id TEXT PRIMARY KEY, user_id TEXT, external_id TEXT, name TEXT, currency TEXT, month_start_day INTEGER DEFAULT 1, created_at TEXT);
  CREATE TABLE ledger_members (ledger_id TEXT, user_id TEXT, role TEXT, joined_at TEXT);
  CREATE TABLE user_category_projection (sync_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, kind TEXT, level INTEGER, sort_order INTEGER, icon TEXT, icon_type TEXT, custom_icon_path TEXT, icon_cloud_file_id TEXT, icon_cloud_sha256 TEXT, parent_name TEXT, parent_sync_id TEXT, source_change_id INTEGER DEFAULT 0);
  CREATE TABLE user_account_projection (
    exclude_from_total INTEGER DEFAULT 0, billing_day_rule TEXT, sync_id TEXT PRIMARY KEY, user_id TEXT,
    name TEXT, account_type TEXT, currency TEXT, initial_balance REAL DEFAULT 0, note TEXT, credit_limit REAL,
    billing_day INTEGER, payment_due_day INTEGER, bank_name TEXT, card_last_four TEXT, hidden INTEGER DEFAULT 0,
    source_change_id INTEGER DEFAULT 0
  );
  CREATE TABLE ai_image_cache (image_id TEXT PRIMARY KEY, user_id TEXT, mime_type TEXT, size_bytes INTEGER, r2_key TEXT, created_at TEXT);
`;

function seedProfile(aiConfig: Record<string, unknown>) {
  sqlite.prepare('INSERT OR REPLACE INTO user_profiles (user_id, ai_config_json) VALUES (?, ?)').run(USER, JSON.stringify(aiConfig));
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(DDL);
  db = makeD1(sqlite);
  sqlite.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, 'a@x.com', 'x')").run(USER);
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, created_at) VALUES ('lg1', ?, 'L1', 'imp', 'CNY', '2025-01-01T00:00:00Z')").run(USER);
  vi.clearAllMocks();
  app = new Hono<{ Bindings: { DB: D1Database }; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['app_write', 'web_read', 'web_write', 'ops_write']);
    await next();
  });
  app.route('/api/v1/ai', aiRouter);
});

afterEach(() => {
  sqlite.close();
  // @ts-expect-error 清理全局 fetch
  delete globalThis.fetch;
});

describe('AI 思考模式与分场景路由（上游 #191 路由端）', () => {
  it('ask 默认透传 profile thinking 配置并支持请求级覆盖', async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    seedProfile({
      providers: [{
        id: 'ds', templateId: 'deepseek', apiKey: 'sk-ds', baseUrl: 'https://api.deepseek.com',
        textModel: 'deepseek-chat',
        savedModels: [{
          id: 'deepseek-chat', capabilities: ['text', 'thinking'],
          thinkingControl: 'effortLevels', supportedEfforts: ['low', 'high'],
        }],
      }],
      binding: { chatProviderId: 'ds', chatModelId: 'deepseek-chat' },
      thinking: { thinkingMode: 'off', thinkingEffort: 'high' },
    });
    vi.mocked(getRagService).mockReturnValue({
      init: vi.fn(async () => {}),
      getIndex: vi.fn(() => ({ is_empty: false })),
      retrieve: vi.fn(() => []),
      statusValue: vi.fn(() => ({})),
      checkLatest: vi.fn(async () => ({})),
    } as any);
    vi.mocked(embedQuery).mockResolvedValue([0.1, 0.1]);
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const sse = 'data: {"choices":[{"delta":{"content":"回答"}}]}\n\ndata: [DONE]\n\n';
      return new Response(sse, { status: 200 });
    }) as unknown as typeof fetch;

    const call = (body: Record<string, unknown>) => app.request('/api/v1/ai/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      body: JSON.stringify(body),
    }, { DB: db });

    const r1 = await call({ query: '什么是多币种', locale: 'zh' });
    expect(r1.status).toBe(200);
    const r2 = await call({
      query: '什么是多币种', locale: 'zh', thinking_mode: 'on', thinking_effort: 'low',
    });
    expect(r2.status).toBe(200);
    expect(sentPayloads[0].thinking).toEqual({ type: 'disabled' });
    expect('reasoning_effort' in sentPayloads[0]).toBe(false);
    expect(sentPayloads[1].thinking).toEqual({ type: 'enabled' });
    expect(sentPayloads[1].reasoning_effort).toBe('low');
  });

  it('parse-tx-text 独立使用 textProvider 且默认关闭思考；parse-tx-image 使用 vision 模型', async () => {
    const sent: Array<[string, Record<string, unknown>]> = [];
    seedProfile({
      providers: [
        {
          id: 'ds', templateId: 'deepseek', apiKey: 'sk-ds', baseUrl: 'https://api.deepseek.com',
          textModel: 'deepseek-chat',
        },
        {
          id: 'bailian', templateId: 'aliyun_bailian', apiKey: 'sk-bl',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          textModel: 'qwen-plus', visionModel: 'qwen-vl-plus',
        },
      ],
      binding: {
        chatProviderId: 'ds', chatModelId: 'deepseek-chat',
        textProviderId: 'bailian', textModelId: 'qwen-plus',
        visionProviderId: 'bailian', visionModelId: 'qwen-vl-plus',
      },
    });
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      sent.push([String(url), JSON.parse(String(init?.body)) as Record<string, unknown>]);
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"tx_drafts":[{"type":"expense","amount":25,"note":"午饭"}]}' } }],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const rText = await app.request('/api/v1/ai/parse-tx-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      body: JSON.stringify({ text: '午饭 25', locale: 'zh' }),
    }, { DB: db });
    expect(rText.status).toBe(200);

    const form = new FormData();
    form.append('image', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }), 'bill.jpg');
    form.append('locale', 'zh');
    const rImg = await app.request('/api/v1/ai/parse-tx-image', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '127.0.0.1' },
      body: form,
    }, { DB: db });
    expect(rImg.status).toBe(200);

    expect(sent[0][0]).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    expect(sent[0][1].model).toBe('qwen-plus');
    expect(sent[0][1].enable_thinking).toBe(false);
    expect(sent[1][1].model).toBe('qwen-vl-plus');
    expect('enable_thinking' in sent[1][1]).toBe(false);
  });
});
