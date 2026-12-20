import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Workers 运行时约束守卫（handle_cross_request_promise_resolution）：
// 请求内创建的 Promise 若在该请求结束后才 settle 会被丢弃并抛
// "This promise was created by a request that has since ended, so it can never settle"。
// 若把这种 Promise 缓存在模块级跨请求复用，首个请求被取消/中断就会毒化整个 isolate
// （后续所有请求 500，直到 isolate 回收）—— 线上事故回归守卫。

function read(...segments: string[]): string {
  return readFileSync(join(process.cwd(), ...segments), 'utf-8');
}

describe('Workers 运行时守卫：禁止模块级跨请求 Promise 缓存', () => {
  it('src/index.ts：初始化不得缓存 Promise（只用布尔 initialized + 每请求 initializeOnce）', () => {
    const src = read('src', 'index.ts');
    expect(src).not.toMatch(/\binitializationPromise\b/);
    expect(src).toMatch(/async function ensureInitialized/);
    expect(src).toMatch(/await initializeOnce\(db, coordination\)/);
  });

  it('src/mcp/exchange-rate.ts：inflight 去重 Ping 失败时必须自愈（跨请求失效 Promise 回退重取）', () => {
    const src = read('src', 'mcp', 'exchange-rate.ts');
    expect(src).toMatch(/isCrossRequestPromiseError/);
    // await pending 必须在 try 中，捕获跨请求失效错误后删除条目并回退
    expect(src).toMatch(/await pending[\s\S]{0,400}inflight\.delete\(b\)/);
  });
});
