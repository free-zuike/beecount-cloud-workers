// 移植上游 tests/test_ai_discover_models.py：POST /api/v1/ai/discover-models
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import aiRouter, { resetRateLimitsForTest } from '../src/routes/ai';
import { setAiDomesticOnly } from '../src/services/ai/presets';

const USER = 'user-1';
let app: Hono<{ Bindings: Record<string, unknown>; Variables: { userId: string } }>;

beforeEach(() => {
  resetRateLimitsForTest();
  setAiDomesticOnly(false);
  app = new Hono<{ Bindings: Record<string, unknown>; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', USER);
    (c as any).set('scopes', ['web_read', 'web_write', 'app_write']);
    await next();
  });
  app.route('/api/v1/ai', aiRouter);
});

afterEach(() => {
  setAiDomesticOnly(false);
  // @ts-expect-error 清理全局 fetch
  delete globalThis.fetch;
});

async function discover(body: Record<string, unknown>, env: Record<string, unknown> = {}) {
  return app.request('/api/v1/ai/discover-models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
    body: JSON.stringify(body),
  }, { DB: null, ...env });
}

describe('discover-models（对齐上游 #191）', () => {
  it('解析 data、过滤/去重/排序/归一化并遵守国内合规', async () => {
    const upstreamPayload = {
      data: [
        { id: 'qwen-vl-plus', display_name: 'Qwen VL Plus' },
        { id: 'qwen-vl-plus', display_name: 'Duplicate should drop' },
        {
          id: 'qwen3-max',
          display_name: 'Qwen3 Max',
          capabilities: ['text', 'tools'],
          supported_reasoning_efforts: ['low', 'medium', 'high', 'max', 'high'],
        },
        { id: 'FunAudioLLM/SenseVoiceSmall' },
        { id: 'deepseek-reasoner' },
        { id: 'old-model-1', status: 'offline' },
        { id: 'old-model-2', status: 'deprecated' },
        { id: 'old-model-3', status: 'disabled' },
        { id: 'old-model-4', status: 'inactive' },
        { id: 'old-model-5', status: 'unavailable' },
        { id: 'BAAI/bge-m3' },
        { id: 'BAAI/bge-reranker-v2-m3' },
        { id: 'text-embedding-v3' },
        { id: 'omni-moderation-latest' },
        { id: 'cogview-3-plus' },
        { id: 'wanx-v1' },
        { id: 'black-forest-labs/FLUX.1-schnell' },
        { id: 'sdxl-turbo' },
        { id: 'stable-diffusion-3' },
        { id: 'qwen-tts' },
        { id: 'gpt-4o' },
        { id: 'gpt-oss-120b' },
        { id: 'openai/o3-mini' },
        { id: 'claude-sonnet-4-5' },
        { id: 'gemini-2.5-pro' },
        { id: 'grok-3-mini' },
        { id: 'whisper-1' },
        { id: 'openrouter/auto' },
        { id: 'custom-alias', display_name: 'ChatGPT Mirror' },
      ],
    };
    let seenUrl = '';
    let seenAuth = '';
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      return new Response(JSON.stringify(upstreamPayload), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await discover(
      { baseUrl: 'https://api.siliconflow.cn/v1/', apiKey: 'sk-sf', templateId: 'siliconflow' },
      { AI_DOMESTIC_ONLY: 'true' },
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://api.siliconflow.cn/v1/models');
    expect(seenAuth).toBe('Bearer sk-sf');
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.list_supported).toBe(true);
    expect(body.models.map((m: any) => m.id)).toEqual([
      'deepseek-reasoner',
      'FunAudioLLM/SenseVoiceSmall',
      'qwen-vl-plus',
      'qwen3-max',
    ]);
    expect(JSON.stringify(body)).not.toMatch(/openai|claude|gpt-4|gemini|grok|groq/i);
    const byId = Object.fromEntries(body.models.map((m: any) => [m.id, m]));
    expect(byId['qwen3-max']).toMatchObject({
      thinkingControl: 'effortLevels',
      supportedEfforts: ['low', 'high', 'max'],
      verified: false,
    });
    expect(byId['qwen3-max'].capabilities).toEqual(['text', 'chatTools', 'thinking']);
    expect(byId['deepseek-reasoner'].thinkingControl).toBe('fixedOn');
    expect(byId['qwen-vl-plus'].capabilities).toContain('vision');
    expect(byId['FunAudioLLM/SenseVoiceSmall'].capabilities).toContain('speech');
  });

  it('支持 models + has_more/last_id 翻页最多 5 页', async () => {
    const seenUrls: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      seenUrls.push(String(url));
      const pageIdx = seenUrls.length;
      return new Response(JSON.stringify({
        models: [{ id: `qwen-page-${pageIdx}` }],
        has_more: true,
        last_id: `qwen-page-${pageIdx}`,
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await discover({
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-ds',
      templateId: 'aliyun_bailian',
    });
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(seenUrls).toHaveLength(5);
    expect(seenUrls[0]).not.toContain('?');
    expect(new URL(seenUrls[1]).searchParams.get('after')).toBe('qwen-page-1');
    expect(body.models).toHaveLength(5);
  });

  it('支持 next_page 游标翻页', async () => {
    const seenParams: Array<string | null> = [];
    globalThis.fetch = (async (url: unknown) => {
      const u = new URL(String(url));
      seenParams.push(u.search || null);
      if (!u.search) {
        return new Response(JSON.stringify({ data: [{ id: 'glm-4-flash' }], next_page: 'cur-2' }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ id: 'glm-4v-flash' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await discover({
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'sk-zp',
      templateId: 'zhipu_glm',
    });
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(seenParams).toEqual([null, '?cursor=cur-2']);
    expect(body.models.map((m: any) => m.id)).toEqual(['glm-4-flash', 'glm-4v-flash']);
  });

  it.each([
    ['openai', 'https://api.openai.com/v1', 'o4-mini', 'effortLevels'],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-flash', 'toggle'],
    ['openrouter', 'https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4.5', 'toggle'],
    ['xai', 'https://api.x.ai/v1', 'grok-3-mini', 'effortLevels'],
    ['groq', 'https://api.groq.com/openai/v1', 'llama-3.3-70b-versatile', 'unsupported'],
  ])('默认放行国际服务商 %s 并推导 thinking', async (templateId, baseUrl, modelId, expectedControl) => {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      expect(String(url)).toBe(`${baseUrl}/models`);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-intl');
      return new Response(JSON.stringify({ data: [{ id: modelId }, { id: 'text-embedding-3-small' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await discover({
      baseUrl,
      apiKey: 'sk-intl',
      templateId,
      providerId: templateId,
    });
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.models.map((m: any) => m.id)).toEqual([modelId]);
    expect(body.models[0].thinkingControl).toBe(expectedControl);
  });

  it.each([
    [{ baseUrl: '', apiKey: 'sk-x' }, 'AI_DISCOVER_MISSING_FIELDS'],
    [{ baseUrl: 'https://api.deepseek.com', apiKey: '' }, 'AI_DISCOVER_MISSING_FIELDS'],
    [{ baseUrl: 'ftp://example.com/v1', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'https://example.com/v1?x=1', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'https://example.com/v1?', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'https://example.com/v1#frag', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'https://user:pass@example.com/v1', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'http://169.254.169.254/latest/meta-data', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'http://100.100.100.200/latest/meta-data', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'http://[fd00:ec2::254]/latest/meta-data', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'http://[fe80::1]/v1', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'http://0.0.0.0:8000/v1', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
    [{ baseUrl: 'http://[::]:8000/v1', apiKey: 'sk-x' }, 'AI_DISCOVER_NETWORK'],
  ])('错误参数/SSRF 不发请求: %j', async (reqBody, expectedCode) => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      throw new Error('network must not be called');
    }) as unknown as typeof fetch;
    const res = await discover(reqBody);
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error_code).toBe(expectedCode);
    expect(called).toBe(false);
  });

  it.each([
    { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-x' },
    { baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-x' },
    { baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-x' },
    { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'sk-x' },
    { baseUrl: 'https://api.x.ai/v1', apiKey: 'sk-x' },
    { baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'sk-x' },
    { baseUrl: 'https://example.cn/v1', apiKey: 'sk-x', providerId: 'openai' },
    { baseUrl: 'https://example.cn/v1', apiKey: 'sk-x', templateId: 'anthropic' },
    { baseUrl: 'https://example.cn/v1', apiKey: 'sk-x', templateId: 'xai' },
    { baseUrl: 'https://example.cn/v1', apiKey: 'sk-x', templateId: 'groq' },
  ])('国内模式拦截国际服务商: %j', async (reqBody) => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      throw new Error('network must not be called');
    }) as unknown as typeof fetch;
    const res = await discover(reqBody, { AI_DOMESTIC_ONLY: 'true' });
    const body = await res.json() as any;
    expect(body.success).toBe(false);
    expect(body.error_code).toBe('AI_DISCOVER_PROVIDER_UNAVAILABLE');
    expect(called).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/openai|anthropic|claude|gemini|grok|groq/i);
  });

  it.each([
    [401, 'AI_DISCOVER_AUTH', true],
    [403, 'AI_DISCOVER_AUTH', true],
    [429, 'AI_DISCOVER_QUOTA', true],
    [404, 'AI_DISCOVER_UNSUPPORTED', false],
    [405, 'AI_DISCOVER_UNSUPPORTED', false],
    [501, 'AI_DISCOVER_UNSUPPORTED', false],
    [500, 'AI_DISCOVER_UNKNOWN', true],
  ])('上游状态码 %d 映射 %s', async (statusCode, expectedCode, expectedListSupported) => {
    globalThis.fetch = (async () => new Response(
      '{"error":"OpenAI gpt-4o rejected via api.openai.com"}',
      { status: statusCode },
    )) as unknown as typeof fetch;
    const res = await discover(
      { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-x' },
      { AI_DOMESTIC_ONLY: 'true' },
    );
    const body = await res.json() as any;
    expect(body.success).toBe(false);
    expect(body.error_code).toBe(expectedCode);
    expect(body.list_supported).toBe(expectedListSupported);
    expect(JSON.stringify(body)).not.toMatch(/openai|gpt-4/i);
  });

  it('timeout 与 network 错误分类', async () => {
    const timeoutErr = new Error('read timeout');
    timeoutErr.name = 'TimeoutError';
    globalThis.fetch = (async () => { throw timeoutErr; }) as unknown as typeof fetch;
    let res = await discover({ baseUrl: 'https://api.deepseek.com', apiKey: 'sk-x' });
    expect((await res.json() as any).error_code).toBe('AI_DISCOVER_TIMEOUT');

    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    res = await discover({ baseUrl: 'https://api.deepseek.com', apiKey: 'sk-x' });
    expect((await res.json() as any).error_code).toBe('AI_DISCOVER_NETWORK');
  });

  it('60s 内第 31 次 → 429 AI_DISCOVER_RATE_LIMITED', async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: 'deepseek-chat' }] }),
      { status: 200 },
    )) as unknown as typeof fetch;
    const payload = { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-x' };
    for (let i = 0; i < 30; i++) {
      const r = await discover(payload);
      expect(r.status).toBe(200);
    }
    const r31 = await discover(payload);
    expect(r31.status).toBe(429);
    expect((await r31.json() as any).error_code).toBe('AI_DISCOVER_RATE_LIMITED');
  });

  it('允许回环地址做模型发现', async () => {
    globalThis.fetch = (async (url: unknown) => {
      expect(String(url)).toBe('http://127.0.0.1:11434/v1/models');
      return new Response(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await discover({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'sk-local' });
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.models.map((m: any) => m.id)).toEqual(['qwen3:8b']);
  });

  it('上游 HTML 错误不透传，长 JSON 错误脱敏并截断 160', async () => {
    globalThis.fetch = (async () => new Response(
      '<html><body>internal-secret-token</body></html>',
      { status: 502, headers: { 'content-type': 'text/html' } },
    )) as unknown as typeof fetch;
    let res = await discover({ baseUrl: 'https://api.deepseek.com', apiKey: 'sk-x' }, { AI_DOMESTIC_ONLY: 'true' });
    let body = await res.json() as any;
    expect(body.error_code).toBe('AI_DISCOVER_UNKNOWN');
    expect(body.error_message).toBe('HTTP 502');
    expect(JSON.stringify(body)).not.toContain('internal-secret-token');

    const longBody = `{"error":{"message":"OpenAI gpt-oss-120b invalid key: ${'x'.repeat(300)}"}}`;
    globalThis.fetch = (async () => new Response(longBody, { status: 401 })) as unknown as typeof fetch;
    res = await discover({ baseUrl: 'https://api.deepseek.com', apiKey: 'sk-x' }, { AI_DOMESTIC_ONLY: 'true' });
    body = await res.json() as any;
    expect(body.error_code).toBe('AI_DISCOVER_AUTH');
    expect(body.error_message.length).toBeLessThanOrEqual(160);
    expect(body.error_message.startsWith('HTTP 401: ')).toBe(true);
    expect(body.error_message).not.toMatch(/openai|gpt-oss/i);
  });
});
