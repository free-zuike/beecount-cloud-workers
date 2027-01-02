/**
 * AI /ai/ask 的 server-side embedding 自动化回归：
 * 校验 EMBEDDING_BASE_URL / EMBEDDING_API_KEY / EMBEDDING_MODEL 请求格式与错误路径，
 * 配合 tests/ai-ask.test.ts 的 SSE 成功路径覆盖完整问答链路（无需真实 key）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { embedQuery, EmbeddingNotConfiguredError } from '../src/services/rag-refresh';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe('embedQuery（/ai/ask 的 server-side embedding）', () => {
  it('按配置请求 OpenAI 兼容 embeddings 接口并返回向量', async () => {
    const calls: Array<{ url: string; auth: string | null; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        auth: new Headers(init?.headers as HeadersInit | undefined).get('authorization'),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify({ data: [{ embedding: [0.25, 0.5, 0.75] }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const vec = await embedQuery({
      EMBEDDING_API_KEY: 'sk-test-embed',
      EMBEDDING_BASE_URL: 'https://embed.example.test/v1/',
      EMBEDDING_MODEL: 'BAAI/bge-m3',
    }, '怎么导出账单？');
    expect(vec).toEqual([0.25, 0.5, 0.75]);
    expect(calls[0].url).toBe('https://embed.example.test/v1/embeddings');
    expect(calls[0].auth).toBe('Bearer sk-test-embed');
    expect(calls[0].body).toEqual({ model: 'BAAI/bge-m3', input: '怎么导出账单？' });
  });

  it('未配置 key 抛 EmbeddingNotConfiguredError（/ai/ask 映射为 503）', async () => {
    await expect(embedQuery({}, 'hello')).rejects.toBeInstanceOf(EmbeddingNotConfiguredError);
  });

  it('上游 HTTP 错误抛错并带上状态码', async () => {
    globalThis.fetch = (async () => new Response('{"message":"Token is invalid."}', { status: 401 })) as typeof fetch;
    await expect(embedQuery({ EMBEDDING_API_KEY: 'bad-key' }, 'hello')).rejects.toThrow(/HTTP 401/);
  });

  it('返回 shape 异常时抛错', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch;
    await expect(embedQuery({ EMBEDDING_API_KEY: 'k' }, 'hello')).rejects.toThrow(/shape/);
  });
});
