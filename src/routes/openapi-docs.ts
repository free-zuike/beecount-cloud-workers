/**
 * FastAPI 自带的文档端点：/openapi.json、/docs（Swagger UI）、/redoc、/docs/oauth2-redirect。
 *
 * 上游由 FastAPI 在运行时生成；Workers 没有等价的 Schema 生成器，这里原样返回从上游导出
 * 的快照（scripts/parity/gen_docs_snapshot.py → src/openapi/upstream-docs-snapshot.json，
 * check.mjs 每次同步都会重新生成比对）。只有两处按部署在运行时替换：
 *  - info.version：上游取构建期版本文件，这里取 APP_VERSION（与 /api/v1/version 同源）；
 *  - 自定义 API_PREFIX 时把路径 / operationId / 自动标题里的 api/v1 换成配置前缀。
 */
import { Hono } from 'hono';
import snapshot from '../openapi/upstream-docs-snapshot.json';
import { DEFAULT_API_PREFIX, resolveApiPrefix } from '../lib/api-prefix';
import { APP_VERSION } from '../version';

type Bindings = { API_PREFIX?: string };

function titleCase(segment: string): string {
  return segment
    .split(/[-_]/)
    .filter(Boolean)
    .map((s) => s[0].toUpperCase() + s.slice(1))
    .join(' ');
}

let cachedText: string | null = null;
let cachedKey = '';

export function openapiText(env?: Bindings): string {
  const prefix = resolveApiPrefix(env?.API_PREFIX);
  const key = `${APP_VERSION}\n${prefix}`;
  if (cachedText !== null && cachedKey === key) return cachedText;
  let text: string = (snapshot as { openapi: string }).openapi;
  const infoIndex = text.indexOf('"info": {');
  if (infoIndex >= 0) {
    const versionIndex = text.indexOf('"version": "', infoIndex);
    if (versionIndex >= 0) {
      const valueStart = versionIndex + '"version": "'.length;
      const valueEnd = text.indexOf('"', valueStart);
      text = `${text.slice(0, valueStart)}${APP_VERSION}${text.slice(valueEnd)}`;
    }
  }
  if (prefix !== DEFAULT_API_PREFIX) {
    const underscored = prefix.replace(/^\//, '').replace(/\//g, '_');
    const titled = titleCase(underscored);
    text = text
      .replace(/"\/api\/v1(?=["/])/g, `"${prefix}`)
      .replace(/_api_v1(?=[_"])/g, `_${underscored}`)
      .replace(/ Api V1(?=[ "])/g, ` ${titled}`);
  }
  cachedText = text;
  cachedKey = key;
  return text;
}

const docsRouter = new Hono<{ Bindings: Bindings }>();

docsRouter.on(['GET', 'HEAD'], '/openapi.json', (c) => {
  const body = openapiText(c.env);
  return c.body(body, 200, { 'Content-Type': 'application/json' });
});
docsRouter.on(['GET', 'HEAD'], '/docs', (c) =>
  c.body((snapshot as { docs: string }).docs, 200, { 'Content-Type': 'text/html; charset=utf-8' }));
docsRouter.on(['GET', 'HEAD'], '/redoc', (c) =>
  c.body((snapshot as { redoc: string }).redoc, 200, { 'Content-Type': 'text/html; charset=utf-8' }));
docsRouter.on(['GET', 'HEAD'], '/docs/oauth2-redirect', (c) =>
  c.body((snapshot as { oauth2Redirect: string }).oauth2Redirect, 200, { 'Content-Type': 'text/html; charset=utf-8' }));

export default docsRouter;
