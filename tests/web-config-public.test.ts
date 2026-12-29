import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFullAppHarness, initFullApp, fetchApp, type FullAppHarness } from './helpers/full-app';

let h: FullAppHarness;

beforeAll(async () => {
  h = createFullAppHarness();
  await initFullApp(h);
});

afterAll(() => h?.sqlite.close());

describe('web-config 公共开关（对齐上游 #191）', () => {
  it('返回 project_partnerships_enabled 与 ai_domestic_only', async () => {
    for (const partnershipsEnabled of [false, true]) {
      for (const domesticOnly of [false, true]) {
        h.env.PROJECT_PARTNERSHIPS_ENABLED = String(partnershipsEnabled);
        h.env.AI_DOMESTIC_ONLY = String(domesticOnly);
        const res = await fetchApp(h.env, 'GET', '/api/v1/web-config', { 'CF-Connecting-IP': '127.0.0.1' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          project_partnerships_enabled: partnershipsEnabled,
          ai_domestic_only: domesticOnly,
        });
      }
    }
  });
});
