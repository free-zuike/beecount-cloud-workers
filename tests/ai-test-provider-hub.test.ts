import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import aiRouter, { resetRateLimitsForTest } from '../src/routes/ai';
import { setAiDomesticOnly } from '../src/services/ai/presets';

const USER = 'user-1';
let sqlite: DatabaseSync;
let app: Hono<{ Bindings: Record<string, unknown>; Variables: { userId: string } }>;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL);');
  sqlite.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, 'tp@x.com', 'x')").run(USER);
  resetRateLimitsForTest();
  setAiDomesticOnly(false);
  app = new Hono<{ Bindings: Record<string, unknown>; Variables: { userId: string } }>();
  app.use('*', async (c, next) => { c.set('userId', USER); await next(); });
  app.route('/api/v1/ai', aiRouter);
});

afterEach(() => {
  sqlite.close();
  resetRateLimitsForTest();
  setAiDomesticOnly(false);
  // @ts-expect-error 清理全局 fetch
  delete globalThis.fetch;
});

async function post(payload: Record<string, unknown>, env: Record<string, unknown> = {}) {
  return app.request('/api/v1/ai/test-provider', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
    body: JSON.stringify(payload),
  }, { DB: null, ...env });
}

describe('test-provider 统一 AI Hub 扩展（上游 #191）', () => {
  it('显式 model + capability=chat 精确测试该模型并关闭思考参数', async () => {
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await post({
      provider: {
        id: 'aliyun_bailian', templateId: 'aliyun_bailian', apiKey: 'sk-x',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', textModel: 'qwen-turbo',
      },
      capability: 'chat',
      model: 'qwen-plus',
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.preview).toBe('pong');
    expect(sent).toHaveLength(1);
    expect(sent[0].model).toBe('qwen-plus');
    expect(sent[0].enable_thinking).toBe(false);
  });

  it('content 为空时 preview 使用 reasoning_content', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: '', reasoning_content: '先思考一下用户打招呼的意图' } }],
    }), { status: 200 })) as unknown as typeof fetch;
    const res = await post({
      provider: {
        id: 'deepseek', templateId: 'deepseek', apiKey: 'sk-x',
        baseUrl: 'https://api.deepseek.com', textModel: 'deepseek-reasoner',
      },
      capability: 'chat',
    });
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.preview).toContain('思考');
  });

  it('默认允许国际服务商；reasoning_effort=none 被拒时自适应剥离重试', async () => {
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if (body.reasoning_effort === 'none') {
        return new Response('{"error":{"message":"Invalid value: none","param":"reasoning_effort"}}', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'hello from openai' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await post({
      provider: {
        id: 'openai', templateId: 'openai', apiKey: 'sk-openai',
        baseUrl: 'https://api.openai.com/v1', textModel: 'o4-mini',
      },
      capability: 'chat',
    });
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.preview).toBe('hello from openai');
    expect(sent).toHaveLength(2);
    expect(sent[0].reasoning_effort).toBe('none');
    expect('reasoning_effort' in sent[1]).toBe(false);
  });

  it.each([
    { provider: { apiKey: 'sk-x', baseUrl: 'https://api.openai.com/v1', textModel: 'deepseek-chat' }, capability: 'text' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://api.anthropic.com/v1', textModel: 'claude-sonnet-4-5' }, capability: 'text' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://openrouter.ai/api/v1', textModel: 'qwen-plus' }, capability: 'chat' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', textModel: 'gemini-2.5-flash' }, capability: 'text' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://api.x.ai/v1', textModel: 'grok-3-mini' }, capability: 'chat' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://api.groq.com/openai/v1', textModel: 'llama-3.3-70b-versatile' }, capability: 'chat' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://example.com/v1', audioModel: 'whisper-1' }, capability: 'speech' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://example.com/v1', textModel: 'qwen-plus' }, capability: 'chat', model: 'gpt-4o' },
    { provider: { apiKey: 'sk-x', baseUrl: 'https://example.com/v1', textModel: 'qwen-plus' }, capability: 'chat', model: 'claude-sonnet-4-5' },
  ])('国内模式前置拦截、零网络请求: %j', async (payload) => {
    setAiDomesticOnly(true);
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      throw new Error('network must not be called');
    }) as unknown as typeof fetch;
    const res = await post(payload);
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error_code).toBe('AI_TEST_PROVIDER_UNAVAILABLE');
    expect(body.error_message).toBe('当前版本暂不支持该服务或模型');
    expect(called).toBe(false);
  });

  it('国内模式脱敏上游错误文案', async () => {
    setAiDomesticOnly(true);
    globalThis.fetch = (async () => new Response(
      '{"error":"Invalid OpenAI/Claude/Grok key for gpt-4o via openrouter and api.openai.com"}',
      { status: 401 },
    )) as unknown as typeof fetch;
    const res = await post({
      provider: { apiKey: 'sk-bad', baseUrl: 'https://example.com/v1', textModel: 'qwen-plus' },
      capability: 'text',
    });
    const body = await res.json() as any;
    expect(body.success).toBe(false);
    expect(body.error_code).toBe('AI_TEST_AUTH');
    expect(body.error_message).not.toMatch(/openai|claude|grok|openrouter/i);
  });

  it.each([
    'ftp://example.com/v1',
    'https://example.com/v1?x=1',
    'https://example.com/v1#frag',
    'https://user:pass@example.com/v1',
    'http://169.254.169.254/latest/meta-data',
    'http://100.100.100.200/latest/meta-data',
    'http://[fd00:ec2::254]/latest/meta-data',
    'http://[fe80::1]/v1',
    'http://0.0.0.0:8000/v1',
    'http://[::]:8000/v1',
  ])('拦截 baseUrl 注入与元数据 SSRF 且不发请求: %s', async (badUrl) => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      throw new Error('network must not be called');
    }) as unknown as typeof fetch;
    const res = await post({
      provider: { apiKey: 'sk-x', baseUrl: badUrl, textModel: 'qwen-plus' },
      capability: 'text',
    });
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error_code).toBe('AI_TEST_NETWORK');
    expect(called).toBe(false);
  });

  it('允许本地回环 provider 测试', async () => {
    globalThis.fetch = (async (url: unknown) => {
      expect(String(url)).toBe('http://127.0.0.1:11434/v1/chat/completions');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'hello local' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await post({
      provider: { apiKey: 'sk-x', baseUrl: 'http://127.0.0.1:11434/v1', textModel: 'qwen-plus' },
      capability: 'text',
    });
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.preview).toBe('hello local');
  });
});
