// 移植上游 tests/test_ai_provider_client_adaptive.py（issue #312）：
// 推理模型锁 temperature → 400 → 摘掉重发，无需真实 key。
// 本地对应实现：src/routes/ai.ts 的 _rejectedParam + callAiChatJson(_postChatAdaptive)。
import { afterEach, describe, expect, it } from 'vitest';
import { _rejectedParam, callAiChatJson, JsonParseFailedError } from '../src/routes/ai';

const MOONSHOT_TEMP_ERR =
  '{"error":{"message":"invalid temperature: only 1 is allowed for this model","type":"invalid_request_error"}}';

describe('_rejectedParam 分类（移植上游 test_ai_provider_client_adaptive.py）', () => {
  it('结构化 error.param（OpenAI/o1/o3）', () => {
    const body = '{"error":{"param":"temperature","message":"unsupported value","code":"unsupported_value"}}';
    expect(_rejectedParam({ temperature: 0.2, model: 'o1' }, 400, body)).toBe('temperature');
  });

  it('文案兜底 Moonshot（不给 param，点名了键名）', () => {
    expect(_rejectedParam({ temperature: 0.2, model: 'kimi-k2.5' }, 400, MOONSHOT_TEMP_ERR)).toBe('temperature');
  });

  it('绝不剥离必填键（model not found 含 model，但 model 是必填）', () => {
    expect(_rejectedParam({ model: 'missing', messages: [] }, 404, '{"error":"model not found"}')).toBeNull();
  });

  it('错误没点名可丢键 → null', () => {
    expect(_rejectedParam({ temperature: 0.2, model: 'x' }, 429, '{"error":"rate limited"}')).toBeNull();
  });

  it('成功状态码 → null', () => {
    expect(_rejectedParam({ temperature: 0.2 }, 200, '')).toBeNull();
  });

  it('同一机制覆盖 response_format', () => {
    const body = '{"error":{"message":"response_format is not supported by this model"}}';
    const payload = { model: 'x', messages: [], response_format: { type: 'json_object' } };
    expect(_rejectedParam(payload, 400, body)).toBe('response_format');
  });
});

describe('callAiChatJson 自适应重发（移植上游 call_chat_json）', () => {
  afterEach(() => {
    // @ts-expect-error 恢复全局 fetch（vitest 环境无默认 fetch 时也无妨）
    delete globalThis.fetch;
  });

  it('带温度 → 400 → 摘温度重发 → 返回解析内容', async () => {
    const calls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if ('temperature' in body) {
        return new Response(MOONSHOT_TEMP_ERR, { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok": true}' } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const content = await callAiChatJson(
      'https://api.moonshot.cn/v1',
      'sk-x',
      'kimi-k2.5',
      [{ role: 'user', content: 'hi' }],
    );

    expect(content).toBe('{"ok": true}');
    expect(calls).toHaveLength(2);
    expect('temperature' in calls[0]).toBe(true);
    expect('temperature' in calls[1]).toBe(false);
  });

  // 对齐原版 call_chat_json 的 JSON 解析重试：attempt 0 带 response_format/temp 0.2，
  // 解析失败 → attempt 1 降 temp 0.05 且去掉 response_format。
  it('JSON 解析失败 → 重试（降温度、去 response_format）→ 成功', async () => {
    const calls: Array<Record<string, unknown>> = [];
    let n = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      n++;
      const content = n === 1 ? 'not json at all' : '{"ok": true}';
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const content = await callAiChatJson(
      'https://api.example.com/v1',
      'sk-x',
      'm',
      [{ role: 'user', content: 'hi' }],
    );

    expect(content).toBe('{"ok": true}');
    expect(calls).toHaveLength(2);
    expect(calls[0].temperature).toBe(0.2);
    expect(calls[0].response_format).toEqual({ type: 'json_object' });
    expect(calls[1].temperature).toBe(0.05);
    expect('response_format' in calls[1]).toBe(false);
  });

  it('两轮都解析失败 → 抛 JsonParseFailedError（message 带 attempt 与 raw 预览）', async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ choices: [{ message: { content: 'still not json' } }] }),
      { status: 200 },
    )) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await callAiChatJson(
        'https://api.example.com/v1',
        'sk-x',
        'm',
        [{ role: 'user', content: 'hi' }],
        30000,
        true,
        undefined,
        'mock-provider',
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JsonParseFailedError);
    const jerr = caught as JsonParseFailedError;
    expect(jerr.message).toBe("LLM did not return parseable JSON (attempt 2); raw[:120]='still not json'");
    expect(jerr.rawContent).toBe('still not json');
  });
});

// #191 新增：最长键优先匹配、自然语言思考参数报错、thinking 参数自适应剥离
import { callChatJson } from '../src/services/ai/provider-client';

describe('callChatJson 自适应剥离思考参数（#191）', () => {
  it('最长键匹配：enable_thinking 与 thinking 同时存在时精确命中更长键', () => {
    const payload = {
      model: 'qwen-plus',
      messages: [],
      thinking: { type: 'disabled' },
      enable_thinking: false,
      reasoning_effort: 'low',
    };
    expect(_rejectedParam(payload, 400, '{"error":{"message":"unknown field enable_thinking"}}')).toBe('enable_thinking');
    expect(_rejectedParam(payload, 400, '{"error":{"message":"invalid reasoning_effort value"}}')).toBe('reasoning_effort');
  });

  it('自然语言 reasoning effort / enable thinking / thinking 拒收', () => {
    expect(_rejectedParam(
      { model: 'm', messages: [], reasoning_effort: 'low' },
      400,
      '{"error":{"message":"Reasoning effort is not supported for this model"}}',
    )).toBe('reasoning_effort');
    expect(_rejectedParam(
      { model: 'm', messages: [], enable_thinking: false },
      422,
      '{"error":{"message":"Enable thinking toggle is unsupported"}}',
    )).toBe('enable_thinking');
    expect(_rejectedParam(
      { model: 'm', messages: [], thinking: { type: 'disabled' } },
      400,
      '{"error":{"message":"This model does not support reasoning mode"}}',
    )).toBe('thinking');
  });

  it('callChatJson 遇到 reasoning_effort / enable_thinking 拒收时逐个剥离后成功', async () => {
    const calls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if ('reasoning_effort' in body) {
        return new Response('{"error":{"message":"reasoning_effort unsupported"}}', { status: 400 });
      }
      if ('enable_thinking' in body) {
        return new Response('{"error":{"message":"enable_thinking unsupported"}}', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"tx_drafts":[]}' } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await callChatJson({
      config: {
        provider_id: 'custom_1',
        base_url: 'https://custom.example.cn/v1',
        api_key: 'sk-x',
        model: 'custom-model',
        thinking_wire_style: 'enableThinkingBool',
        thinking_control: 'effortLevels',
        supported_efforts: ['low', 'high'],
        thinking_mode: 'on',
        thinking_effort: 'low',
      },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result).toEqual({ tx_drafts: [] });
    expect(calls).toHaveLength(3);
    expect(calls[0].enable_thinking).toBe(true);
    expect(calls[0].reasoning_effort).toBe('low');
    expect('reasoning_effort' in calls[1]).toBe(false);
    expect('enable_thinking' in calls[1]).toBe(true);
    expect('enable_thinking' in calls[2]).toBe(false);
    // @ts-expect-error 清理全局 fetch
    delete globalThis.fetch;
  });
});

describe('streamChatCompletion 自适应剥离 + 错误脱敏（上游 #191）', () => {
  it('thinking 参数被拒时摘掉重开流，成功返回内容', async () => {
    const calls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if ('thinking' in body) {
        return new Response('{"error":{"message":"thinking parameter unsupported"}}', { status: 400 });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const { streamChatCompletion } = await import('../src/services/ai/provider-client');
    let out = '';
    for await (const chunk of streamChatCompletion({
      config: {
        provider_id: 'ds',
        base_url: 'https://api.deepseek.com',
        api_key: 'sk-x',
        model: 'deepseek-chat',
        thinking_wire_style: 'thinkingObject',
        thinking_control: 'toggle',
        thinking_mode: 'on',
        is_known_preset: true,
      },
      messages: [{ role: 'user', content: 'hi' }],
    })) out += chunk;
    expect(out).toBe('OK');
    expect(calls).toHaveLength(2);
    expect('thinking' in calls[0]).toBe(true);
    expect('thinking' in calls[1]).toBe(false);
    // @ts-expect-error 清理全局 fetch
    delete globalThis.fetch;
  });

  it('callChatJson 上游错误文案支持国内合规脱敏', async () => {
    const { setAiDomesticOnly } = await import('../src/services/ai/presets');
    setAiDomesticOnly(true);
    globalThis.fetch = (async () => new Response(
      'OpenRouter failed forwarding gpt-4o to api.openai.com',
      { status: 500 },
    )) as unknown as typeof fetch;
    const { callChatJson, ChatProviderError } = await import('../src/services/ai/provider-client');
    let err: unknown;
    try {
      await callChatJson({
        config: {
          provider_id: 'p1', base_url: 'https://example.cn/v1', api_key: 'sk-x', model: 'qwen-plus',
        },
        messages: [{ role: 'user', content: 'hi' }],
        domesticOnly: true,
      });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ChatProviderError);
    expect(String((err as Error).message)).not.toMatch(/openai|gpt-4o|openrouter/i);
    setAiDomesticOnly(false);
    // @ts-expect-error 清理全局 fetch
    delete globalThis.fetch;
  });
});
