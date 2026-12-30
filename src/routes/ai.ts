/**
 * AI 路由模块 - 实现 BeeCount Cloud AI 记账和文档问答接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /ai 端点：
 * - POST /ai/ask                        - 文档 Q&A（SSE 流式返回）
 * - POST /ai/parse-tx-image            - 上传截图 → AI 解析交易草稿
 * - POST /ai/parse-tx-text             - 文字描述 → AI 解析交易草稿
 * - POST /ai/test-provider             - 测试 AI provider 连通性
 *
 * 功能说明：
 * - 支持 OpenAI-compatible API（OpenAI、Zhipu、DeepSeek、SiliconFlow 等）
 * - 用户在个人资料中配置 AI providers
 * - SSE 流式返回在 Cloudflare Workers 中通过 ReadableStream 实现
 *
 * AI 配置格式（存储在 user_profiles.ai_config_json）：
 * {
 *   "providers": [
 *     {
 *       "id": "zhipu_glm",
 *       "apiKey": "sk-xxx",
 *       "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
 *       "textModel": "glm-4-flash",
 *       "visionModel": "glm-4v-flash"
 *     }
 *   ],
 *   "binding": {
 *     "textProviderId": "zhipu_glm",
 *     "visionProviderId": "zhipu_glm"
 *   }
 * }
 *
 * @module routes/ai
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { createHmac, randomUUID } from 'crypto';
import { EmbeddingNotConfiguredError, embedQuery, getRagService } from '../services/rag-refresh';
import type { RetrievedChunk } from '../services/rag-index';
import { serverLogger } from '../lib/logger';
import { httpErrorPayload, validationError } from '../lib/http-error';
import { queryBool } from '../lib/pydantic-query';
import { formFileValue, formStringValue, readFormDataSafe } from '../lib/pydantic-form';
import { apiValidator } from '../lib/api-validator';
import { parseSafeExternalHttpsUrl, readResponseBodyLimited } from '../lib/external-url';
import { bytesToBase64 } from '../lib/base64';
import { buildAskMessages, buildParseTxImageMessages, buildParseTxTextMessages, type CategoryHierarchyHint } from '../services/ai/prompts';
import { buildOwnerHierarchy, type CategoryRow } from '../lib/category-hierarchy';
import { requireAnyScopes } from '../middleware/scope';
import { getRequestId } from '../lib/request-id';
import { pythonJsonDumps } from '../lib/python-json';
import { envBool } from '../lib/env';
import {
  ON_DEVICE_PROVIDER_ID,
  UNAVAILABLE_PROVIDER_MESSAGE,
  buildThinkingParams,
  containsDisallowedBrand,
  firstSavedModelForKind,
  getAiDomesticOnly,
  inferThinkingControl,
  isDisallowedEndpoint,
  isModelAllowed,
  isProviderUnavailable,
  normalizeDiscoveredModel,
  sanitizeErrorMessage,
  setAiDomesticOnly,
  validateProviderBaseUrl,
  type DiscoveredModel,
} from '../services/ai/presets';
import {
  ChatProviderError,
  JsonParseFailedError,
  NoChatProviderError,
  NoVisionProviderError,
  callChatJson,
  getUserCustomPrompt,
  postChatAdaptive,
  rejectedParam,
  resolveChatProvider,
  resolveProviderByKind,
  resolveTextProvider,
  resolveVisionProvider,
  streamChatCompletion,
  tryParseJson,
  type ChatProviderConfig,
} from '../services/ai/provider-client';

function nowUtc(): string {
  return new Date().toISOString();
}

// ===========================
// AI 配置类型
// ===========================

interface AiProvider {
  id: string;
  apiKey: string;
  baseUrl: string;
  textModel?: string;
  visionModel?: string;
  audioModel?: string;
  name?: string;
}

interface AiConfig {
  providers?: AiProvider[];
  binding?: {
    textProviderId?: string;
    visionProviderId?: string;
  };
  [key: string]: unknown;
}

export interface AiProviderPublic extends AiProvider {}
export type AiConfigPublic = AiConfig;

/**
 * 解析用户 AI 配置
 */
export function parseAiConfig(jsonStr: string | null): AiConfig {
  if (!jsonStr) return {};
  try {
    return JSON.parse(jsonStr) as AiConfig;
  } catch {
    return {};
  }
}

/** 对齐原版 provider_client._resolve_provider_by_kind 的 NotConfigured 异常 */
export class ProviderNotConfiguredError extends Error {}

/**
 * 解析指定类型的 provider —— 对齐原版 _resolve_provider_by_kind：
 * 没配 / 不完整时按具体原因抛错（消息与原版一致）。
 */
export function resolveProvider(aiConfigJson: string | null | undefined, kind: 'text' | 'vision'): AiProvider {
  const bindingKey = kind === 'text' ? 'textProviderId' : 'visionProviderId';
  const modelKey = kind === 'text' ? 'textModel' : 'visionModel';

  if (!aiConfigJson) throw new ProviderNotConfiguredError(`user has no ai_config (kind=${kind})`);

  let cfg: unknown;
  try {
    cfg = JSON.parse(aiConfigJson);
  } catch (exc) {
    throw new ProviderNotConfiguredError(`ai_config_json invalid JSON: ${(exc as Error).message}`);
  }
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
    throw new ProviderNotConfiguredError('ai_config not a dict');
  }
  const config = cfg as AiConfig;

  const providerId = config.binding?.[bindingKey];
  if (!providerId) throw new ProviderNotConfiguredError(`${bindingKey} not bound`);

  const providers = Array.isArray(config.providers) ? config.providers : [];
  const provider = providers.find(p => p.id === providerId);
  if (!provider) throw new ProviderNotConfiguredError(`provider '${providerId}' not found`);
  if (!provider.apiKey) throw new ProviderNotConfiguredError(`provider '${providerId}' apiKey empty`);
  if (!provider.baseUrl) throw new ProviderNotConfiguredError(`provider '${providerId}' baseUrl empty`);
  if (!provider[modelKey]) throw new ProviderNotConfiguredError(`provider '${providerId}' ${modelKey} empty`);

  return provider;
}

// 自适应参数剥离（对齐原版 Python _post_chat_adaptive + _rejected_param）
export function _rejectedParam(payload: Record<string, unknown>, statusCode: number, body: string): string | null {
  return rejectedParam(payload, statusCode, body);
}

async function _postChatAdaptive(
  url: string, headers: Record<string, string>, payload: Record<string, unknown>, timeout: number
): Promise<Response> {
  return postChatAdaptive(url, headers, payload, timeout);
}

export { JsonParseFailedError };

/** 对齐原版 ChatProviderError 文案：timeout / network error（provider_client.py） */
function _providerCallError(
  exc: unknown, providerId: string, startedAt: number,
): { error: Error; isTimeout: boolean } {
  if (exc instanceof Error && (exc.name === 'TimeoutError' || exc.name === 'AbortError')) {
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    return { error: new Error(`provider ${providerId} timed out after ${elapsed}s`), isTimeout: true };
  }
  const detail = exc instanceof Error ? exc.message : String(exc);
  return { error: new Error(`network error: ${detail}`), isTimeout: false };
}

/**
 * 通用 AI API 调用（JSON 模式）—— 对齐原版 call_chat_json：
 * - attempt 0：temperature=0.2 且带 response_format={"type":"json_object"}
 * - 解析失败 / 超时重试 1 次：temperature=0.05 且去掉 response_format
 * - 4xx / 网络错误不重试
 * 返回原始 content（调用方自行 extractJson；JSON 模式已内部校验可解析）。
 */
export async function callAiChatJson(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: string; content: string | Array<unknown> }>,
  timeout: number = 30000,
  useJsonFormat: boolean = true,
  maxTokens?: number,
  providerId?: string
): Promise<string> {
  const pid = providerId ?? 'unknown';
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
  };

  // JSON 模式：解析失败 / 超时允许重试（原版 max_retries=1）；纯文本单次
  const maxRetries = useJsonFormat ? 1 : 0;
  let lastExc: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const body: Record<string, unknown> = {
      model,
      messages,
      // 对齐原版：重试轮降 temperature 抑制发散
      temperature: attempt === 0 ? 0.2 : 0.05,
    };
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    // attempt 0 带 response_format；重试轮去掉（兼容不支持的 provider / 网关）
    if (useJsonFormat && attempt === 0) {
      body.response_format = { type: 'json_object' };
    }

    const startedAt = Date.now();
    let response: Response;
    try {
      response = await _postChatAdaptive(url, headers, body, timeout);
    } catch (exc) {
      const { error, isTimeout } = _providerCallError(exc, pid, startedAt);
      if (!isTimeout) throw error; // network error：立即抛（不重试）
      lastExc = error;
      if (attempt < maxRetries) continue;
      throw error;
    }

    if (!response.ok) {
      const errorText = await response.text();
      // 对齐原版 call_chat_json：provider {id} returned {status}: {body[:200]}（不重试）
      throw new Error(`provider ${pid} returned ${response.status}: ${errorText.slice(0, 200)}`);
    }

    const data = await response.json() as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: { message?: string; code?: string | number; type?: string };
    };

    if (data.error) {
      // 上游无独立 data.error 分支；沿用 provider 返回文案格式（限长 200）
      const detail = String(data.error.message || JSON.stringify(data.error)).slice(0, 200);
      throw new Error(`provider ${pid} returned ${response.status}: ${detail}`);
    }

    // 对齐原版: data.get("choices", [{}])[0].get("message", {}).get("content", "")
    const content = data.choices?.[0]?.message?.content ?? '';
    if (!useJsonFormat) return content;

    // 对齐原版 _try_parse_json：可解析即成功，否则记 last_exc 进下一轮
    if (extractJson(content) !== null) return content;
    lastExc = new JsonParseFailedError(
      `LLM did not return parseable JSON (attempt ${attempt + 1}); raw[:120]='${content.slice(0, 120)}'`,
      content,
    );
    serverLogger.warn('src.routers.ai', `[AI] call_chat_json json parse failed attempt=${attempt + 1} raw=${content.slice(0, 300)}`);
  }
  // 所有重试都解析失败
  throw lastExc ?? new Error('unknown JSON parse failure');
}

/**
 * 流式 AI API 调用（SSE 模式）
 */
async function* streamAiChat(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: string; content: string | Array<unknown> }>,
  timeout: number = 30000,
  providerId?: string
): AsyncGenerator<string> {
  const pid = providerId ?? 'unknown';
  const url = parseSafeExternalHttpsUrl(`${baseUrl.replace(/\/$/, '')}/chat/completions`).toString();
  
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'text/event-stream',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.3,
        stream: true,
      }),
      signal: AbortSignal.timeout(timeout),
      redirect: 'manual',
    });
  } catch (exc) {
    throw _providerCallError(exc, pid, startedAt).error;
  }
  
  if (!response.ok) {
    const errorText = await response.text();
    // 对齐原版 stream_chat_completion：provider {id} returned {status}: {body[:200]}
    throw new Error(`provider ${pid} returned ${response.status}: ${errorText.slice(0, 200)}`);
  }
  
  if (!response.body) {
    throw new Error('No response body');
  }
  
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') return;
        
        try {
          const data = JSON.parse(dataStr);
          const content = data.choices?.[0]?.delta?.content;
          if (content) {
            yield content;
          }
        } catch {
          // 忽略解析错误
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * 从 LLM 输出中提取 JSON
 */
export function extractJson(text: string): unknown {
  const blockMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (blockMatch) {
    try {
      return JSON.parse(blockMatch[1].trim());
    } catch {
      // 继续尝试其他方法
    }
  }
  
  const objectMatch = text.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    try {
      return JSON.parse(objectMatch[0]);
    } catch {
      // 继续
    }
  }
  
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ===========================
// B2/B3 共享工具（对齐原版 parse_tx_image.py / parse_tx_text.py）
// ===========================

const _ISO_CURRENCY_RE = /^[A-Z]{3}$/;

/** LLM 给的币种 → ISO 4217 大写码；不合法返 ""（= 跟账本主币种）。
 * 唯一例外是裸 `$` → USD（实测 LLM 常把「45 美元」识别成 "$"；A$/C$/S$/HK$
 * 这些歧义写法提示本身就会带前缀）。`¥` 不映射 —— CNY 与 JPY 都写裸 ¥，
 * 猜错是 ~20 倍金额差，宁可退回账本主币种。 */
export function normalizeCurrency(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const code = raw.trim().toUpperCase();
  if (code === '$') return 'USD';
  return _ISO_CURRENCY_RE.test(code) ? code : '';
}

export class SchemaInvalidError extends Error {}

/** 严格校验 LLM 输出：必须是 `{"tx_drafts": [...]}`。对齐原版 —— 不静默
 * 兼容其它结构（顶层 array / items key 等），兼容会让 prompt 漂移。 */
export function normalizeDrafts(result: unknown): Array<Record<string, unknown>> {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new SchemaInvalidError(
      `expected JSON object with \`tx_drafts\` key, got ${result === null ? 'null' : Array.isArray(result) ? 'array' : typeof result}`
    );
  }
  const drafts = (result as Record<string, unknown>).tx_drafts;
  if (!Array.isArray(drafts)) {
    const keys = Object.keys(result as Record<string, unknown>).slice(0, 5);
    throw new SchemaInvalidError(
      `\`tx_drafts\` missing or not array; top-level keys present: ${JSON.stringify(keys)}`
    );
  }
  const out: Array<Record<string, unknown>> = [];
  for (const d of drafts) {
    if (typeof d !== 'object' || d === null) continue;
    const rec = d as Record<string, unknown>;
    const amt = rec.amount;
    if (typeof amt !== 'number' || !Number.isFinite(amt)) continue;
    const txType = (rec.type as string) || 'expense';
    out.push({
      type: ['expense', 'income', 'transfer'].includes(txType) ? txType : 'expense',
      amount: Math.abs(amt), // 强制正数
      // 多币种："" = 跟账本主币种。非法值降级成 "" 而不是丢弃整笔。
      currency: normalizeCurrency(rec.currency),
      happened_at: (rec.happened_at as string) || '',
      category_name: ((rec.category_name as string) || '').trim(),
      account_name: ((rec.account_name as string) || '').trim(),
      from_account_name: ((rec.from_account_name as string) || '').trim() || null,
      to_account_name: ((rec.to_account_name as string) || '').trim() || null,
      note: ((rec.note as string) || '').trim(),
      tags: Array.isArray(rec.tags)
        ? rec.tags.filter((t) => typeof t === 'string' && t.trim())
        : [],
      confidence: ['high', 'medium', 'low'].includes(rec.confidence as string)
        ? rec.confidence
        : 'medium',
    });
  }
  return out;
}

/** 取当前账本的 category / 层级 / account / 本位币（给 LLM hint）。对齐原版（#157）：
 * - 开放「有子分类的一级父分类」直接记账：所有一级分类和二级子分类都是候选
 * - categoryHierarchy 按类型分组为 [(一级分类, [二级子分类...])]，让 LLM 优先选子分类
 * - account 返回 (名称, 币种)，排除隐藏账户（#240）
 * - 没传 ledger_id → 跨账本聚合；本位币取「唯一账本的币种，否则 CNY」 */
export async function loadLedgerContext(
  db: D1Database,
  userId: string,
  ledgerId?: string | null,
): Promise<{
  categories: string[];
  categoryHierarchy: CategoryHierarchyHint;
  accounts: Array<[string, string | null]>;
  ledgerCurrency: string;
}> {
  const fallback = 'CNY';
  let ledgerIntIds: string[] = [];
  let ledgerCurrency = fallback;
  // 字典归属：单账本共享时用 owner（对齐原版 get_accessible_ledger_by_external_id 覆写）
  let dictionaryOwner = userId;
  let ledgerRole = 'owner';

  if (ledgerId) {
    const ledger = await db
      .prepare(
        `SELECT l.id, l.user_id, l.currency FROM ledgers l
         LEFT JOIN ledger_members lm ON l.id = lm.ledger_id
         WHERE l.external_id = ? AND (l.user_id = ? OR lm.user_id = ?)
           AND NOT EXISTS (
             SELECT 1 FROM sync_changes sc
             WHERE sc.ledger_id = l.id AND sc.entity_type = 'ledger_snapshot' AND sc.action = 'delete')
         LIMIT 1`
      )
      .bind(ledgerId, userId, userId)
      .first<{ id: string; user_id: string; currency: string | null }>();
    if (!ledger) return { categories: [], categoryHierarchy: {}, accounts: [], ledgerCurrency: fallback };
    ledgerIntIds = [ledger.id];
    dictionaryOwner = ledger.user_id;
    if (ledger.user_id !== userId) {
      const member = await db
        .prepare('SELECT role FROM ledger_members WHERE ledger_id = ? AND user_id = ?')
        .bind(ledger.id, userId)
        .first<{ role: string | null }>();
      ledgerRole = member?.role ?? 'viewer';
    }
    ledgerCurrency = (ledger.currency || fallback).trim().toUpperCase();
  } else {
    const all = await db
      .prepare('SELECT id, currency FROM ledgers WHERE user_id = ?')
      .bind(userId)
      .all<{ id: string; currency: string | null }>();
    ledgerIntIds = all.results.map((l) => l.id);
    ledgerCurrency = all.results.length === 1
      ? (all.results[0].currency || fallback).trim().toUpperCase()
      : fallback;
  }

  if (ledgerIntIds.length === 0) return { categories: [], categoryHierarchy: {}, accounts: [], ledgerCurrency };

  // category 是 user-global，按 owner 拉（共享账本用 owner 字典；跨 ledger 统一）。
  // SELECT * 不依赖列清单：缺 parent_* 列的历史库/测试夹具按无层级处理
  const categoryRows = (await db
    .prepare('SELECT * FROM user_category_projection WHERE user_id = ?')
    .bind(dictionaryOwner)
    .all<CategoryRow>()).results;
  const selectableCats = new Set<string>();
  for (const c of categoryRows) {
    const name = (c.name ?? '').trim();
    if (name) selectableCats.add(name);
  }

  // 层级提示（对齐原版 _build_category_hierarchy_hint）：一级分类按 (sort_order, name) 排序，
  // 子分类挂在所属一级下；未挂到已知根上的历史孤立行单独兜底
  const hierarchy = buildOwnerHierarchy(categoryRows);
  const categoryHierarchy: CategoryHierarchyHint = {};
  const sortKey = (row: CategoryRow): [number, string] => [row.sort_order ?? 0, (row.name ?? '').toLowerCase()];
  const bySort = (a: CategoryRow, b: CategoryRow): number => {
    const [sa, na] = sortKey(a);
    const [sb, nb] = sortKey(b);
    return sa - sb || (na < nb ? -1 : na > nb ? 1 : 0);
  };
  const attachedChildSyncIds = new Set<string>();
  const roots = categoryRows
    .filter((r) => (r.name ?? '').trim() && !(r.sync_id && hierarchy.parentBySyncId.has(r.sync_id)))
    .sort(bySort);
  for (const root of roots) {
    const kind = (root.kind || 'expense').trim() || 'expense';
    const children = (hierarchy.childrenByParentSyncId.get(root.sync_id ?? '') ?? [])
      .filter((ch) => (ch.name ?? '').trim())
      .sort(bySort);
    for (const child of children) if (child.sync_id) attachedChildSyncIds.add(child.sync_id);
    const list = categoryHierarchy[kind] ?? [];
    list.push([(root.name ?? '').trim(), children.map((ch) => (ch.name ?? '').trim())]);
    categoryHierarchy[kind] = list;
  }
  for (const row of [...categoryRows].sort(bySort)) {
    if (!(row.name ?? '').trim()) continue;
    if (row.sync_id && attachedChildSyncIds.has(row.sync_id)) continue;
    if (roots.includes(row)) continue;
    const kind = (row.kind || 'expense').trim() || 'expense';
    const list = categoryHierarchy[kind] ?? [];
    list.push([(row.name ?? '').trim(), []]);
    categoryHierarchy[kind] = list;
  }

  // account 排除隐藏（#240）；共享账本非 Owner 还排除不计入总资产的私人账户
  let acctRows: { results: Array<{ name: string | null; currency: string | null; hidden: number | null; exclude_from_total: number | null }> };
  try {
    acctRows = await db
      .prepare('SELECT name, currency, hidden, exclude_from_total FROM user_account_projection WHERE user_id = ?')
      .bind(dictionaryOwner)
      .all<{ name: string | null; currency: string | null; hidden: number | null; exclude_from_total: number | null }>();
  } catch {
    acctRows = await db
      .prepare('SELECT name, currency, hidden FROM user_account_projection WHERE user_id = ?')
      .bind(dictionaryOwner)
      .all<{ name: string | null; currency: string | null; hidden: number | null; exclude_from_total: number | null }>();
  }
  const acctSet = new Map<string, string | null>();
  for (const a of acctRows.results) {
    if (a.name && !a.hidden && (ledgerRole === 'owner' || !a.exclude_from_total)) {
      acctSet.set(a.name, (a.currency || '').trim().toUpperCase() || null);
    }
  }
  const accounts = [...acctSet.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  return { categories: [...selectableCats].sort(), categoryHierarchy, accounts, ledgerCurrency };
}

// ===========================
// Schema 定义
// ===========================

export const AiAskSchema = z.object({
  query: z.string().min(1).max(1000),
  locale: z.string().regex(/^(zh|zh-CN|zh-TW|en)$/).default('zh'),
  thinking_mode: z.enum(['off', 'followModel', 'on']).nullable().optional(),
  thinking_effort: z.enum(['low', 'high', 'max']).nullable().optional(),
});

// 对齐原版：parse-tx-image 收 multipart FormData，parse-tx-text 收 JSON
export const AiParseTxTextSchema = z.object({
  text: z.string().min(1).max(5000),
  ledger_id: z.string().optional(),
  locale: z.string().regex(/^(zh|zh-CN|zh-TW|en)$/).default('zh'),
});

export const AiTestProviderSchema = z.object({
  provider: z.object({
    id: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    isBuiltIn: z.boolean().default(false),
    apiKey: z.string().default(''),
    baseUrl: z.string().default(''),
    textModel: z.string().default(''),
    visionModel: z.string().default(''),
    audioModel: z.string().default(''),
    templateId: z.string().nullable().optional(),
    protocol: z.string().nullable().optional(),
    savedModels: z.array(z.record(z.unknown())).nullable().optional(),
  }),
  capability: z.enum(['chat', 'text', 'vision', 'speech']),
  model: z.string().nullable().optional(),
});

export const AiDiscoverModelsSchema = z.object({
  baseUrl: z.string().default(''),
  apiKey: z.string().default(''),
  templateId: z.string().nullable().optional(),
  protocol: z.string().nullable().optional(),
  providerId: z.string().nullable().optional(),
});

export const AiSpeechToTextSchema = z.object({
  audio_data: z.string().optional(),
  audio_url: z.string().optional(),
  language: z.string().optional(),
  model: z.string().optional(),
});

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  AI_DOMESTIC_ONLY?: string;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_BUCKET_NAME?: string;
  R2?: R2Bucket;
  RAG_INDEX_SOURCE_URL?: string;
  EMBEDDING_MODEL?: string;
  EMBEDDING_BASE_URL?: string;
  EMBEDDING_API_KEY?: string;
};

type Variables = {
  userId: string;
};

const aiRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

/** 从 Worker env 同步国内合规开关（测试可通过 setAiDomesticOnly 直接控制）。 */
function syncDomesticOnly(c: any): boolean {
  const value = envBool(c.env?.AI_DOMESTIC_ONLY, getAiDomesticOnly());
  setAiDomesticOnly(value);
  return value;
}

function aiExceptionDictResponse(c: any, statusCode: number, errorCode: string) {
  return c.json({
    error: {
      code: statusCode === 429 ? 'RATE_LIMITED' : 'BAD_REQUEST',
      message: 'Request failed',
      request_id: getRequestId(c),
    },
    detail: 'Request failed',
    error_code: errorCode,
  }, statusCode);
}

// ---------------------------------------------------------------------------
// GET /ai/docs-index/status - 文档索引状态（用户可读，对齐原版 ask.py）
// ---------------------------------------------------------------------------

aiRouter.get('/docs-index/status', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const checkLatestParsed = queryBool(c, 'check_latest', false);
  if (checkLatestParsed instanceof Response) return checkLatestParsed;
  const checkLatest = checkLatestParsed;
  const service = getRagService(c.env);
  await service.init();
  const status = checkLatest ? await service.checkLatest() : service.statusValue();
  return c.json(status);
});

// ---------------------------------------------------------------------------
// POST /ai/ask - 文档 Q&A（SSE 流式返回，对齐原版 ask.py）
// 流程：解析 chat provider → 索引可用性 → embed 用户问题 → top-K 检索 →
//       拼 prompt → 流式 chat → SSE chunk/sources/done
// ---------------------------------------------------------------------------

function sseEvent(eventType: string, data: unknown): string {
  return `data: ${pythonJsonDumps({ type: eventType, ...(typeof data === 'object' && data !== null ? data : { value: data }) })}\n\n`;
}

aiRouter.post('/ask', apiValidator('json', AiAskSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const domesticOnly = syncDomesticOnly(c);
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');

  // 1. 解析 chat provider — 没配直接返 400（前端显 fallback），不进 stream
  const profile = await db
    .prepare('SELECT ai_config_json FROM user_profiles WHERE user_id = ?')
    .bind(userId)
    .first<{ ai_config_json: string | null }>();

  let provider: ChatProviderConfig;
  try {
    provider = resolveChatProvider(profile?.ai_config_json, domesticOnly);
  } catch (exc) {
    // 对齐原版：NoChatProviderError → 400 + dict detail（message=str(exc)）
    return c.json({
      ...httpErrorPayload(400, (exc as Error).message, getRequestId(c)),
      error_code: 'AI_NO_CHAT_PROVIDER',
    }, 400);
  }
  // 2. 索引可用性检查 — 不可用直接 503，不进 stream
  const service = getRagService(c.env);
  await service.init();
  const docsIdx = service.getIndex(req.locale);
  if (!docsIdx || docsIdx.is_empty) {
    // 对齐原版：503 + dict detail（message 带 !r 引号）
    return c.json({
      ...httpErrorPayload(503, `docs index for lang='${req.locale}' not loaded; check server data dir`, getRequestId(c)),
      error_code: 'AI_DOCS_INDEX_EMPTY',
    }, 503);
  }

  // 3. embed 用户问题（server-side key）
  let qvec: number[];
  try {
    qvec = await embedQuery(c.env, req.query);
  } catch (err) {
    if (err instanceof EmbeddingNotConfiguredError) {
      // 对齐原版：503 + dict detail message=str(exc)
      return c.json({
        ...httpErrorPayload(503, err.message, getRequestId(c)),
        error_code: 'AI_EMBEDDING_UNAVAILABLE',
      }, 503);
    }
    throw err;
  }

  // 4. 混合检索 top-K（对齐原版 hybrid_search：向量 + FTS5 关键词 RRF 融合）
  const retrieved = service.retrieve(req.locale, req.query, qvec, 4);

  // 5. 拼 prompt + stream chat
  const messages = buildAskMessages(req.query, retrieved, req.locale);
  const sources = retrieved.map((r) => ({
    doc_path: r.chunk.doc_path,
    doc_title: r.chunk.doc_title,
    section: r.chunk.section,
    url: r.chunk.url,
  }));

  serverLogger.info('src.routers.ai', '[AI] /ai/ask user:', userId, 'lang:', req.locale, 'query:', req.query.slice(0, 50), 'top_k:', retrieved.length, 'provider:', provider.provider_id);

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of streamChatCompletion({
          config: provider,
          messages,
          timeout: 30,
          thinkingMode: req.thinking_mode ?? null,
          thinkingEffort: req.thinking_effort ?? null,
          domesticOnly,
        })) {
          controller.enqueue(encoder.encode(sseEvent('chunk', { text: chunk })));
        }
        controller.enqueue(encoder.encode(sseEvent('sources', { items: sources })));
        controller.enqueue(encoder.encode(sseEvent('done', {})));
        controller.close();
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : 'Unknown error';
        controller.enqueue(encoder.encode(sseEvent('error', {
          error_code: 'AI_PROVIDER_ERROR',
          message: sanitizeErrorMessage(errorMsg, domesticOnly).slice(0, 200),
        })));
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
});

// ---------------------------------------------------------------------------
// POST /ai/parse-tx-image - 上传截图 → AI 解析交易（multipart FormData）
// ---------------------------------------------------------------------------

/**
 * 上传截图，AI 解析出交易信息。对齐原版 FastAPI 协议：
 * - 请求：multipart FormData（image 文件 + ledger_id + locale）
 * - 返回：{ tx_drafts: [...], image_id }，image_id 用于 batch 保存时转附件
 * 错误码（前端按 error_code 显示对应 fallback）：
 * - AI_NO_VISION_PROVIDER (400) / AI_IMAGE_TOO_LARGE (413) /
 *   AI_IMAGE_TYPE_INVALID (400) / AI_PROVIDER_ERROR (502) /
 *   AI_PARSE_FAILED (422) / AI_SCHEMA_INVALID (422)
 */
aiRouter.post('/parse-tx-image', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const domesticOnly = syncDomesticOnly(c);
  const userId = c.get('userId');
  const db = c.env.DB;

  // 1. multipart FormData 解析
  const { formData, error: formError } = await readFormDataSafe(c);
  if (formError) {
    return c.json({ detail: formError }, 400);
  }
  const imageResult = formFileValue(formData.get('image'), 'image');
  const ledgerResult = formStringValue(formData.get('ledger_id'), 'ledger_id', false);
  const localeResult = formStringValue(formData.get('locale'), 'locale', false);
  const formIssues = [...imageResult.issues, ...ledgerResult.issues, ...localeResult.issues];
  if (formIssues.length) return validationError(c, formIssues);
  const imageFile = imageResult.value!;
  const ledgerId = ledgerResult.value || undefined;
  const locale = localeResult.value ?? 'zh';

  // 2. 校验 mime + size（对齐原版 5MB / jpg-png-webp-gif）
  const mime = (imageFile.type || '').toLowerCase();
  const _ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
  if (!_ALLOWED_MIMES.has(mime)) {
    // 对齐原版：message 带 {mime!r} 引号 + sorted(_ALLOWED_MIMES) 列表
    return c.json({
      ...httpErrorPayload(400, `unsupported image type: '${mime}'; allowed: ['image/gif', 'image/jpeg', 'image/png', 'image/webp']`, getRequestId(c)),
      error_code: 'AI_IMAGE_TYPE_INVALID',
    }, 400);
  }
  const _MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  if (imageFile.size > _MAX_IMAGE_BYTES) {
    // 对齐原版：413 + dict detail message
    return c.json({
      ...httpErrorPayload(413, `image size ${imageFile.size} exceeds 5MB`, getRequestId(c)),
      error_code: 'AI_IMAGE_TOO_LARGE',
    }, 413);
  }
  const imageBytes = new Uint8Array(await imageFile.arrayBuffer());

  // 3. 解析 vision provider
  const profile = await db
    .prepare('SELECT ai_config_json FROM user_profiles WHERE user_id = ?')
    .bind(userId)
    .first<{ ai_config_json: string | null }>();
  let provider: ChatProviderConfig;
  try {
    provider = resolveVisionProvider(profile?.ai_config_json, domesticOnly);
  } catch (exc) {
    // 对齐原版：NoVisionProviderError → 400 + dict detail（message=str(exc)）
    return c.json({
      ...httpErrorPayload(400, (exc as Error).message, getRequestId(c)),
      error_code: 'AI_NO_VISION_PROVIDER',
    }, 400);
  }

  // 4. 取 ledger 上下文（categories + accounts 带币种 + 本位币）
  const { categories, categoryHierarchy: imageHierarchy, accounts, ledgerCurrency } = await loadLedgerContext(db, userId, ledgerId);

  // 5. 拼 prompt（多币种：schema 含 currency + CURRENCY_HINT 上下文；支持用户
  //    自定义模板 ai_config_json.parseTxImagePrompt，对齐原版 get_user_custom_prompt）
  const imageDataUrl = `data:${mime};base64,${bytesToBase64(imageBytes)}`;
  const messages = buildParseTxImageMessages({
    categories,
    categoryHierarchy: imageHierarchy,
    accounts,
    ledgerCurrency,
    now: new Date(),
    locale,
    imageDataUrl,
    customPromptTemplate: getUserCustomPrompt(profile?.ai_config_json, 'parseTxImagePrompt'),
  });

  // 6. 调 vision LLM（对齐原版三分支：provider 错误 / JSON 解析失败 / schema 不对）
  let parsed: unknown;
  try {
    parsed = await callChatJson({ config: provider, messages, domesticOnly });
  } catch (err) {
    if (err instanceof JsonParseFailedError) {
      // 对齐原版 JsonParseFailedError → 422 AI_PARSE_FAILED（message 截 200，raw 回传 1000）
      return c.json({
        ...httpErrorPayload(422, err.message.slice(0, 200), getRequestId(c)),
        error_code: 'AI_PARSE_FAILED',
        raw: err.rawContent.slice(0, 1000),
      }, 422);
    }
    // 对齐原版 ChatProviderError → 502 AI_PROVIDER_ERROR
    const errorMsg = err instanceof Error ? err.message : 'AI parsing failed';
    return c.json({
      ...httpErrorPayload(502, sanitizeErrorMessage(errorMsg, domesticOnly).slice(0, 200), getRequestId(c)),
      error_code: 'AI_PROVIDER_ERROR',
    }, 502);
  }

  let drafts: Array<Record<string, unknown>>;
  try {
    drafts = normalizeDrafts(parsed);
  } catch (err) {
    if (!(err instanceof SchemaInvalidError)) throw err;
    // 对齐原版：raw = 解析成功但 schema 不对的 JSON dump（限长 1000）
    return c.json({
      ...httpErrorPayload(422, (err as Error).message, getRequestId(c)),
      error_code: 'AI_SCHEMA_INVALID',
      raw: JSON.stringify(parsed).slice(0, 1000),
    }, 422);
  }

  // 7. 缓存 image bytes（R2 优先，无 R2 则用 S3）
  const imageId = randomUUID().replace(/-/g, '');
  const r2Key = `ai-tmp/${userId}/${imageId}`;
  if (c.env.R2) {
    try {
      await c.env.R2.put(r2Key, imageBytes, { httpMetadata: { contentType: mime } });
    } catch { /* 缓存失败不阻断解析 */ }
  } else {
    try {
      const { getFirstEnabledS3Config } = await import('./sys_config');
      const { signRequest } = await import('../lib/s3');
      const s3Config = await getFirstEnabledS3Config(db, c.env);
      if (s3Config) {
        const { url, headers } = await signRequest(s3Config.accessKeyId, s3Config.secretAccessKey, s3Config.region, s3Config.endpoint, s3Config.bucketName, r2Key, 'PUT', mime, imageBytes.byteLength);
        await fetch(url, { method: 'PUT', headers: { ...headers, 'Content-Type': mime }, body: imageBytes });
      }
    } catch { /* 缓存失败不阻断解析 */ }
  }
  await db.prepare(
    `INSERT INTO ai_image_cache (image_id, user_id, mime_type, size_bytes, r2_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(imageId, userId, mime, imageBytes.length, r2Key, nowUtc()).run().catch(() => {});

  return c.json({ tx_drafts: drafts, image_id: imageId });
});

// ---------------------------------------------------------------------------
// POST /ai/parse-tx-text - 文字描述 → AI 解析交易
// ---------------------------------------------------------------------------

/**
 * 文字描述记账，AI 解析出交易信息。对齐原版：
 * - 请求：JSON { text, ledger_id?, locale? }
 * - 返回：{ tx_drafts: [...] }
 * 错误码：AI_NO_CHAT_PROVIDER (400) / AI_PROVIDER_ERROR (502) /
 * AI_PARSE_FAILED (422) / AI_SCHEMA_INVALID (422)
 */
aiRouter.post('/parse-tx-text', apiValidator('json', AiParseTxTextSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
  if (denied) return denied;
  const domesticOnly = syncDomesticOnly(c);
  const userId = c.get('userId');
  const db = c.env.DB;
  const req = c.req.valid('json');
  const locale = req.locale || 'zh';

  const profile = await db
    .prepare('SELECT ai_config_json FROM user_profiles WHERE user_id = ?')
    .bind(userId)
    .first<{ ai_config_json: string | null }>();
  let provider: ChatProviderConfig;
  try {
    provider = resolveTextProvider(profile?.ai_config_json, domesticOnly);
  } catch (exc) {
    // 对齐原版：NoChatProviderError → 400 + dict detail（message=str(exc)）
    return c.json({
      ...httpErrorPayload(400, sanitizeErrorMessage((exc as Error).message, domesticOnly), getRequestId(c)),
      error_code: 'AI_NO_CHAT_PROVIDER',
    }, 400);
  }

  // 取 ledger 上下文（categories + accounts 带币种 + 本位币）
  const { categories, categoryHierarchy: textHierarchy, accounts, ledgerCurrency } = await loadLedgerContext(db, userId, req.ledger_id);

  // 拼 prompt（对齐原版 build_parse_tx_text_messages；支持 ai_config_json.parseTxTextPrompt）
  const messages = buildParseTxTextMessages({
    text: req.text,
    categories,
    categoryHierarchy: textHierarchy,
    accounts,
    ledgerCurrency,
    now: new Date(),
    locale,
    customPromptTemplate: getUserCustomPrompt(profile?.ai_config_json, 'parseTxTextPrompt'),
  });

  // 对齐原版三分支：provider 错误 / JSON 解析失败 / schema 不对
  let parsed: unknown;
  try {
    parsed = await callChatJson({ config: provider, messages, domesticOnly });
  } catch (err) {
    if (err instanceof JsonParseFailedError) {
      // 对齐原版 JsonParseFailedError → 422 AI_PARSE_FAILED（message 截 200，raw 回传 1000）
      return c.json({
        ...httpErrorPayload(422, err.message.slice(0, 200), getRequestId(c)),
        error_code: 'AI_PARSE_FAILED',
        raw: err.rawContent.slice(0, 1000),
      }, 422);
    }
    // 对齐原版 ChatProviderError → 502 AI_PROVIDER_ERROR
    const errorMsg = err instanceof Error ? err.message : 'AI parsing failed';
    return c.json({
      ...httpErrorPayload(502, sanitizeErrorMessage(errorMsg, domesticOnly).slice(0, 200), getRequestId(c)),
      error_code: 'AI_PROVIDER_ERROR',
    }, 502);
  }

  let drafts: Array<Record<string, unknown>>;
  try {
    drafts = normalizeDrafts(parsed);
  } catch (err) {
    if (!(err instanceof SchemaInvalidError)) throw err;
    // 对齐原版：raw = 解析成功但 schema 不对的 JSON dump（限长 1000）
    return c.json({
      ...httpErrorPayload(422, (err as Error).message, getRequestId(c)),
      error_code: 'AI_SCHEMA_INVALID',
      raw: JSON.stringify(parsed).slice(0, 1000),
    }, 422);
  }
  return c.json({ tx_drafts: drafts });
});

// ---------------------------------------------------------------------------
// 测试样本（对齐原版 Python test_samples.py）
// ---------------------------------------------------------------------------

/** 1 秒 8kHz 16-bit PCM 静音 WAV 的 base64 */
function _buildTestWavBase64(): string {
  const sampleRate = 8000;
  const numSamples = sampleRate; // 1 秒
  const dataSize = numSamples * 2; // 16-bit
  const fileSize = 36 + dataSize;

  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  let off = 0;
  const w = (s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(off++, s.charCodeAt(i)); };
  w('RIFF');
  dv.setUint32(off, fileSize, true); off += 4;
  w('WAVE');
  w('fmt ');
  dv.setUint32(off, 16, true); off += 4; // chunk size
  dv.setUint16(off, 1, true); off += 2; // PCM
  dv.setUint16(off, 1, true); off += 2; // mono
  dv.setUint32(off, sampleRate, true); off += 4;
  dv.setUint32(off, sampleRate * 2, true); off += 4; // byte rate
  dv.setUint16(off, 2, true); off += 2; // block align
  dv.setUint16(off, 16, true); off += 2; // bits per sample
  w('data');
  dv.setUint32(off, dataSize, true); off += 4;
  // 剩余字节默认 0（静音 PCM）
  const wavBytes = new Uint8Array(buf.byteLength);
  wavBytes.set(new Uint8Array(buf));
  const binary = Array.from(wavBytes, b => String.fromCharCode(b)).join('');
  return btoa(binary);
}

const _TEST_WAV_BASE64 = _buildTestWavBase64();

/**
 * 语音测试：发 1 秒静音 WAV 到 /audio/transcriptions（对齐原版 _test_speech）
 */
async function _testSpeech(baseUrl: string, apiKey: string, model: string, timeout = 20000): Promise<string> {
  const whisperUrl = `${baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
  const [urlOk, urlErr] = validateProviderBaseUrl(whisperUrl);
  if (!urlOk) throw new Error(urlErr);
  const wavBytes = Uint8Array.from(atob(_TEST_WAV_BASE64), c => c.charCodeAt(0));

  // 手动构造 multipart body（Workers 的 FormData 在某些 provider 上兼容性有问题）
  const boundary = '----WebKitFormBoundary' + Math.random().toString(36).slice(2);
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];

  const w = (s: string) => parts.push(encoder.encode(s));
  const wb = (b: Uint8Array) => parts.push(b);

  w('--' + boundary + '\r\n');
  w('Content-Disposition: form-data; name="file"; filename="silence.wav"\r\n');
  w('Content-Type: audio/wav\r\n\r\n');
  wb(wavBytes);
  w('\r\n');
  w('--' + boundary + '\r\n');
  w('Content-Disposition: form-data; name="model"\r\n\r\n');
  w(model);
  w('\r\n--' + boundary + '--\r\n');

  // 合并所有 Uint8Array
  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) {
    merged.set(p, offset);
    offset += p.length;
  }

  const response = await fetch(whisperUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body: merged,
    signal: AbortSignal.timeout(timeout),
    redirect: 'manual',
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new UpstreamHttpError(response.status, errText);
  }

  const data = await response.json() as { text?: string };
  // 静音 WAV 转录返回空 text 是正常的（没有语音内容），不代表 API 有问题。
  // 对齐原版：返回 (text or "").strip()，空也算成功。
  return (data.text || '').trim();
}

// 64×64 红色 JPEG 测试图（对齐原版 test_samples.py）
const _TEST_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCABAAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyyiiivzo/ssKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//2Q==';

/**
 * 视觉测试：发 64×64 红色 JPEG + "describe" prompt（对齐原版 _test_vision）
 */
async function _testVision(baseUrl: string, apiKey: string, model: string): Promise<string> {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const payload: Record<string, unknown> = {
    model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image_url', image_url: { url: _TEST_JPEG_DATA_URL } },
        ],
      },
    ],
    max_tokens: 16,
    temperature: 0.2,
  };

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
  };

  const response = await _postChatAdaptive(url, headers, payload, 20000);

  if (response.status >= 400) {
    const errorText = await response.text();
    throw new UpstreamHttpError(response.status, errorText);
  }

  const data = await response.json();
  return extractChatPreview(data);
}

// ---------------------------------------------------------------------------
// 速率限制（内存，对齐原版 Python _check_rate_limit）
// ---------------------------------------------------------------------------

const _rateWindows = new Map<string, number[]>();
const _discoverWindows = new Map<string, number[]>();
const _RATE_LIMIT_WINDOW_MS = 60_000;
const _RATE_LIMIT_MAX = 30;

function checkRateLimit(userId: string, windows: Map<string, number[]> = _rateWindows): boolean {
  const now = Date.now();
  let window = windows.get(userId);
  if (!window) {
    window = [];
    windows.set(userId, window);
  }
  while (window.length > 0 && now - window[0] > _RATE_LIMIT_WINDOW_MS) {
    window.shift();
  }
  if (window.length >= _RATE_LIMIT_MAX) return false;
  window.push(now);
  return true;
}

/** 测试用：清空速率限制窗口（对齐上游 fixture _RATE_WINDOWS.clear()） */
export function resetRateLimitsForTest(): void {
  _rateWindows.clear();
  _discoverWindows.clear();
}

export function resetDiscoveryRateLimitsForTest(): void {
  _discoverWindows.clear();
}

// ---------------------------------------------------------------------------
// AI provider 测试辅助
// ---------------------------------------------------------------------------

class UpstreamHttpError extends Error {
  statusCode: number;
  body: string;
  constructor(statusCode: number, body: string) {
    super(`upstream ${statusCode}: ${body.slice(0, 120)}`);
    this.name = 'UpstreamHttpError';
    this.statusCode = statusCode;
    this.body = body;
  }
}

function extractChatPreview(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const choices = (data as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0];
  const msg = first && typeof first === 'object' ? (first as Record<string, unknown>).message : null;
  if (!msg || typeof msg !== 'object') return '';
  const rec = msg as Record<string, unknown>;
  const content = rec.content || rec.reasoning_content || '';
  return String(content).trim();
}

async function _testText(
  baseUrl: string,
  apiKey: string,
  model: string,
  providerDict?: Record<string, unknown> | null,
): Promise<string> {
  const url = `${baseUrl}/chat/completions`;
  const payload: Record<string, unknown> = {
    model,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 16,
    temperature: 0.2,
  };
  if (providerDict) {
    const [control] = inferThinkingControl(providerDict, model);
    if (control === 'toggle' || control === 'effortLevels') {
      const thinkingParams = buildThinkingParams({
        providerDict,
        modelId: model,
        mode: 'off',
      });
      if (Object.keys(thinkingParams).length > 0) Object.assign(payload, thinkingParams);
    }
  }
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  const response = await postChatAdaptive(url, headers, payload, 15000);
  if (response.status >= 400) {
    throw new UpstreamHttpError(response.status, await response.text());
  }
  return extractChatPreview(await response.json());
}

function _classifyError(statusCode: number, body: string): string {
  if (statusCode === 401 || statusCode === 403) return 'AI_TEST_AUTH';
  if (statusCode === 429) return 'AI_TEST_RATE_LIMITED';
  const bodyLower = typeof body === 'string' ? body.toLowerCase() : '';
  if (statusCode === 404) return 'AI_TEST_MODEL_NOT_FOUND';
  if (statusCode === 400 || statusCode === 422) {
    if (bodyLower.includes('temperature')) return 'AI_TEST_UNKNOWN';
    if (bodyLower.includes('model')
      && (bodyLower.includes('not') || bodyLower.includes('invalid') || bodyLower.includes('support'))) {
      return 'AI_TEST_MODEL_NOT_FOUND';
    }
    return 'AI_TEST_UNKNOWN';
  }
  return 'AI_TEST_UNKNOWN';
}

function isTimeoutLike(exc: unknown): boolean {
  if (exc instanceof Error) {
    if (exc.name === 'TimeoutError' || exc.name === 'AbortError') return true;
    if (/timed? ?out|timeout/i.test(exc.message)) return true;
  }
  return false;
}

function isNetworkLike(exc: unknown): boolean {
  if (exc instanceof TypeError) return true;
  const msg = exc instanceof Error ? exc.message : String(exc);
  return /fetch failed|network|connect|econn|socket|failed to fetch/i.test(msg);
}

function testProviderResponse(fields: {
  success: boolean;
  error_code?: string | null;
  error_message?: string | null;
  latency_ms?: number;
  preview?: string;
}) {
  return {
    success: fields.success,
    error_code: fields.error_code ?? null,
    error_message: fields.error_message ?? null,
    latency_ms: fields.latency_ms ?? 0,
    preview: fields.preview ?? '',
  };
}

// ---------------------------------------------------------------------------
// POST /ai/test-provider - 测试 AI provider 连通性
// ---------------------------------------------------------------------------

aiRouter.post('/test-provider', apiValidator('json', AiTestProviderSchema), async (c) => {
  const domesticOnly = syncDomesticOnly(c);
  const userId = c.get('userId');
  const req = c.req.valid('json');

  // 速率限制：单用户 60s 内最多 30 次（对齐原版 Python _check_rate_limit，429）
  if (!checkRateLimit(userId, _rateWindows)) {
    return aiExceptionDictResponse(c, 429, 'AI_TEST_RATE_LIMITED');
  }

  const p = req.provider;
  const cap = req.capability;
  const providerDict: Record<string, unknown> = {
    id: p.id ?? null,
    name: p.name ?? null,
    isBuiltIn: p.isBuiltIn,
    apiKey: p.apiKey,
    baseUrl: p.baseUrl,
    textModel: p.textModel,
    visionModel: p.visionModel,
    audioModel: p.audioModel,
    templateId: p.templateId ?? null,
    protocol: p.protocol ?? null,
    savedModels: p.savedModels ?? null,
  };
  const explicitModel = (req.model || '').trim();

  if (isProviderUnavailable(providerDict, domesticOnly)
    || (explicitModel && !isModelAllowed(explicitModel, '', domesticOnly))) {
    return c.json(testProviderResponse({
      success: false,
      error_code: 'AI_TEST_PROVIDER_UNAVAILABLE',
      error_message: UNAVAILABLE_PROVIDER_MESSAGE,
    }));
  }

  if (!p.apiKey || !p.baseUrl) {
    return c.json(testProviderResponse({
      success: false,
      error_code: 'AI_TEST_MISSING_FIELDS',
      error_message: 'apiKey or baseUrl empty',
    }));
  }

  let model: string;
  if (explicitModel) {
    model = explicitModel;
  } else if (cap === 'chat' || cap === 'text') {
    model = (p.textModel || '').trim() || firstSavedModelForKind(providerDict, cap, domesticOnly);
  } else if (cap === 'vision') {
    model = (p.visionModel || '').trim() || firstSavedModelForKind(providerDict, 'vision', domesticOnly);
  } else {
    model = (p.audioModel || '').trim() || firstSavedModelForKind(providerDict, 'speech', domesticOnly);
  }

  if (!model) {
    return c.json(testProviderResponse({
      success: false,
      error_code: 'AI_TEST_MISSING_FIELDS',
      error_message: `${cap} model not configured`,
    }));
  }

  if (!isModelAllowed(model, '', domesticOnly)) {
    return c.json(testProviderResponse({
      success: false,
      error_code: 'AI_TEST_PROVIDER_UNAVAILABLE',
      error_message: UNAVAILABLE_PROVIDER_MESSAGE,
    }));
  }

  const [urlOk, urlErr] = validateProviderBaseUrl(p.baseUrl);
  if (!urlOk) {
    return c.json(testProviderResponse({
      success: false,
      error_code: 'AI_TEST_NETWORK',
      error_message: urlErr,
    }));
  }

  const baseUrl = p.baseUrl.trim().replace(/\/+$/, '');
  const started = Date.now();
  try {
    let preview: string;
    if (cap === 'chat' || cap === 'text') {
      preview = await _testText(baseUrl, p.apiKey, model, providerDict);
    } else if (cap === 'vision') {
      preview = await _testVision(baseUrl, p.apiKey, model);
    } else {
      preview = await _testSpeech(baseUrl, p.apiKey, model);
    }
    const latency = Date.now() - started;
    serverLogger.info(
      'src.services.ai',
      `ai.test_provider success user=${userId} capability=${cap} model=${model} latency=${latency}ms`,
    );
    return c.json(testProviderResponse({
      success: true,
      latency_ms: latency,
      preview: preview ? preview.slice(0, 200) : '',
    }));
  } catch (exc) {
    const latency = Date.now() - started;
    if (exc instanceof UpstreamHttpError) {
      const code = _classifyError(exc.statusCode, exc.body);
      serverLogger.warn(
        'src.services.ai',
        `ai.test_provider upstream error user=${userId} capability=${cap} status=${exc.statusCode} code=${code} body=${exc.body.slice(0, 200)}`,
      );
      return c.json(testProviderResponse({
        success: false,
        error_code: code,
        error_message: sanitizeErrorMessage(`${exc.statusCode}: ${exc.body.slice(0, 200)}`, domesticOnly),
        latency_ms: latency,
      }));
    }
    if (isTimeoutLike(exc)) {
      const msg = exc instanceof Error ? exc.message : String(exc);
      serverLogger.warn(
        'src.services.ai',
        `ai.test_provider timeout user=${userId} elapsed=${latency}ms err=${msg}`,
      );
      return c.json(testProviderResponse({
        success: false,
        error_code: 'AI_TEST_TIMEOUT',
        error_message: sanitizeErrorMessage(msg, domesticOnly),
        latency_ms: latency,
      }));
    }
    if (isNetworkLike(exc)) {
      const msg = exc instanceof Error ? exc.message : String(exc);
      serverLogger.warn(
        'src.services.ai',
        `ai.test_provider network user=${userId} elapsed=${latency}ms err=${msg}`,
      );
      return c.json(testProviderResponse({
        success: false,
        error_code: 'AI_TEST_NETWORK',
        error_message: sanitizeErrorMessage(msg, domesticOnly),
        latency_ms: latency,
      }));
    }
    const msg = exc instanceof Error ? exc.message : String(exc);
    serverLogger.error('src.services.ai', `ai.test_provider unknown user=${userId} err=${msg}`);
    return c.json(testProviderResponse({
      success: false,
      error_code: 'AI_TEST_UNKNOWN',
      error_message: sanitizeErrorMessage(msg, domesticOnly),
      latency_ms: latency,
    }));
  }
});

// ---------------------------------------------------------------------------
// POST /ai/discover-models - 代理拉取上游 `/models` 并标准化
// ---------------------------------------------------------------------------

const MAX_DISCOVERY_PAGES = 5;
const DISCOVERY_TIMEOUT_MS = 15000;
const MAX_UPSTREAM_ERROR_LEN = 160;

function firstNonEmptyAny(values: unknown[]): string | number | null {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    } else if (typeof val === 'number' && Number.isInteger(val)) {
      return val;
    }
  }
  return null;
}

function mapDiscoverStatusError(statusCode: number): [string, boolean] {
  if (statusCode === 401 || statusCode === 403) return ['AI_DISCOVER_AUTH', true];
  if (statusCode === 402 || statusCode === 429) return ['AI_DISCOVER_QUOTA', true];
  if (statusCode === 404 || statusCode === 405 || statusCode === 501) return ['AI_DISCOVER_UNSUPPORTED', false];
  return ['AI_DISCOVER_UNKNOWN', true];
}

function formatUpstreamError(statusCode: number, body: string, domesticOnly: boolean): string {
  let detail = '';
  if (body) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const err = obj.error;
      let rawDetail: unknown = null;
      if (err && typeof err === 'object' && !Array.isArray(err)) {
        const errObj = err as Record<string, unknown>;
        rawDetail = firstNonEmptyAny([errObj.message, errObj.msg, errObj.detail]);
      } else if (typeof err === 'string' && err.trim()) {
        rawDetail = err.trim();
      } else {
        rawDetail = firstNonEmptyAny([obj.message, obj.msg, obj.detail]);
      }
      if (typeof rawDetail === 'string') {
        detail = rawDetail.trim().split(/\s+/).join(' ');
      }
    }
  }
  let summary = `HTTP ${statusCode}`;
  if (detail) {
    const sanitized = sanitizeErrorMessage(detail, domesticOnly);
    summary = sanitized ? `HTTP ${statusCode}: ${sanitized}` : `HTTP ${statusCode}`;
  }
  return summary.slice(0, MAX_UPSTREAM_ERROR_LEN);
}

function extractRawListAndRoot(payload: unknown): [unknown[] | null, Record<string, unknown> | null] {
  if (Array.isArray(payload)) return [payload, null];
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) return [obj.data, obj];
    if (Array.isArray(obj.models)) return [obj.models, obj];
    const output = obj.output;
    if (output && typeof output === 'object' && !Array.isArray(output)
      && Array.isArray((output as Record<string, unknown>).models)) {
      return [(output as Record<string, unknown>).models as unknown[], obj];
    }
    if (Array.isArray(obj.result)) return [obj.result, obj];
  }
  return [null, null];
}

function extractNextPageQuery(
  root: Record<string, unknown> | null,
  lastRawId: string | null,
): Record<string, string> | null {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  const rawOutput = root.output;
  const output: Record<string, unknown> = rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
    ? rawOutput as Record<string, unknown>
    : {};

  const nextPageToken = firstNonEmptyAny([
    root.next_page_token,
    root.nextPageToken,
    output.next_page_token,
    output.nextPageToken,
  ]);
  if (nextPageToken !== null) return { page_token: String(nextPageToken) };

  const nextPage = firstNonEmptyAny([
    root.next_page,
    root.nextPage,
    output.next_page,
    output.nextPage,
  ]);
  if (nextPage !== null) {
    const token = String(nextPage);
    if (/^\d+$/.test(token)) return { page: token };
    return { cursor: token };
  }

  const nextCursor = firstNonEmptyAny([
    root.next_cursor,
    root.nextCursor,
    output.next_cursor,
    output.nextCursor,
  ]);
  if (nextCursor !== null) return { cursor: String(nextCursor) };

  const hasMore = root.has_more === true
    || root.hasMore === true
    || output.has_more === true
    || output.hasMore === true;
  if (!hasMore) return null;

  const cursor = firstNonEmptyAny([root.cursor, output.cursor]);
  if (cursor !== null) return { cursor: String(cursor) };

  const lastId = firstNonEmptyAny([root.last_id, root.lastId, lastRawId]);
  if (lastId !== null) return { after: String(lastId) };
  return null;
}

function discoverResponse(fields: {
  success: boolean;
  models?: DiscoveredModel[];
  error_code?: string | null;
  error_message?: string | null;
  latency_ms?: number;
  list_supported?: boolean;
}) {
  return {
    success: fields.success,
    models: fields.models ?? [],
    error_code: fields.error_code ?? null,
    error_message: fields.error_message ?? null,
    latency_ms: fields.latency_ms ?? 0,
    list_supported: fields.list_supported ?? true,
  };
}

aiRouter.post('/discover-models', apiValidator('json', AiDiscoverModelsSchema), async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
  if (denied) return denied;
  const domesticOnly = syncDomesticOnly(c);
  const userId = c.get('userId');
  const req = c.req.valid('json');

  if (!checkRateLimit(userId, _discoverWindows)) {
    return aiExceptionDictResponse(c, 429, 'AI_DISCOVER_RATE_LIMITED');
  }

  const baseUrl = (req.baseUrl || '').trim();
  const apiKey = (req.apiKey || '').trim();
  const providerId = (req.providerId || '').trim();
  const templateId = (req.templateId || '').trim() || null;
  const protocol = (req.protocol || '').trim() || null;

  if (providerId === ON_DEVICE_PROVIDER_ID || protocol === 'onDevice') {
    return c.json(discoverResponse({
      success: false,
      error_code: 'AI_DISCOVER_UNSUPPORTED',
      error_message: 'on-device provider does not support remote model discovery',
      list_supported: false,
    }));
  }

  if (!baseUrl || !apiKey) {
    return c.json(discoverResponse({
      success: false,
      error_code: 'AI_DISCOVER_MISSING_FIELDS',
      error_message: 'baseUrl or apiKey empty',
    }));
  }

  if (
    isDisallowedEndpoint(baseUrl, domesticOnly)
    || containsDisallowedBrand(providerId, domesticOnly)
    || containsDisallowedBrand(templateId, domesticOnly)
  ) {
    return c.json(discoverResponse({
      success: false,
      error_code: 'AI_DISCOVER_PROVIDER_UNAVAILABLE',
      error_message: UNAVAILABLE_PROVIDER_MESSAGE,
    }));
  }

  const [urlOk, urlErr] = validateProviderBaseUrl(baseUrl);
  if (!urlOk) {
    return c.json(discoverResponse({
      success: false,
      error_code: 'AI_DISCOVER_NETWORK',
      error_message: urlErr,
    }));
  }

  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const endpoint = `${normalizedBase}/models`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };

  const started = Date.now();
  const discoveredById = new Map<string, DiscoveredModel>();
  const seenCursors = new Set<string>();
  let queryParams: Record<string, string> | null = null;

  try {
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
      let requestUrl = endpoint;
      if (queryParams) {
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries(queryParams)) sp.append(k, v);
        requestUrl = `${endpoint}?${sp.toString()}`;
      }
      const resp = await fetch(requestUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });

      if (resp.status >= 400) {
        const body = await resp.text();
        const latency = Date.now() - started;
        const [errCode, listSupported] = mapDiscoverStatusError(resp.status);
        serverLogger.warn(
          'src.services.ai',
          `ai.discover_models upstream error user=${userId} status=${resp.status} code=${errCode}`,
        );
        return c.json(discoverResponse({
          success: false,
          error_code: errCode,
          error_message: formatUpstreamError(resp.status, body, domesticOnly),
          latency_ms: latency,
          list_supported: listSupported,
        }));
      }

      let payload: unknown;
      try {
        payload = await resp.json();
      } catch {
        const latency = Date.now() - started;
        return c.json(discoverResponse({
          success: false,
          error_code: 'AI_DISCOVER_UNSUPPORTED',
          error_message: 'invalid JSON response from /models',
          latency_ms: latency,
          list_supported: false,
        }));
      }

      const [rawList, rootMap] = extractRawListAndRoot(payload);
      if (rawList === null) {
        const latency = Date.now() - started;
        return c.json(discoverResponse({
          success: false,
          error_code: 'AI_DISCOVER_UNSUPPORTED',
          error_message: 'unsupported /models response shape',
          latency_ms: latency,
          list_supported: false,
        }));
      }

      let lastRawId: string | null = null;
      for (const item of rawList) {
        if (typeof item === 'string' && item.trim()) {
          lastRawId = item.trim();
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          const rawId = firstNonEmptyAny([rec.id, rec.model, rec.model_id, rec.name]);
          if (rawId !== null) lastRawId = String(rawId);
        }
        const normalized = normalizeDiscoveredModel(item, templateId, normalizedBase, domesticOnly);
        if (normalized !== null && !discoveredById.has(normalized.id)) {
          discoveredById.set(normalized.id, normalized);
        }
      }

      const nextQuery = extractNextPageQuery(rootMap, lastRawId);
      if (!nextQuery) break;
      const cursorSig = JSON.stringify(
        Object.keys(nextQuery).sort().map((k) => [k, nextQuery[k]]),
      );
      if (seenCursors.has(cursorSig)) break;
      seenCursors.add(cursorSig);
      queryParams = nextQuery;
    }

    const latency = Date.now() - started;
    const models = [...discoveredById.values()].sort((a, b) => {
      const la = a.id.toLowerCase();
      const lb = b.id.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });
    serverLogger.info(
      'src.services.ai',
      `ai.discover_models success user=${userId} count=${models.length} latency=${latency}ms`,
    );
    return c.json(discoverResponse({
      success: true,
      models,
      latency_ms: latency,
      list_supported: true,
    }));
  } catch (exc) {
    const latency = Date.now() - started;
    const msg = exc instanceof Error ? exc.message : String(exc);
    if (isTimeoutLike(exc)) {
      serverLogger.warn(
        'src.services.ai',
        `ai.discover_models timeout user=${userId} elapsed=${latency}ms err=${msg}`,
      );
      return c.json(discoverResponse({
        success: false,
        error_code: 'AI_DISCOVER_TIMEOUT',
        error_message: sanitizeErrorMessage(msg, domesticOnly),
        latency_ms: latency,
      }));
    }
    if (isNetworkLike(exc)) {
      serverLogger.warn(
        'src.services.ai',
        `ai.discover_models network user=${userId} elapsed=${latency}ms err=${msg}`,
      );
      return c.json(discoverResponse({
        success: false,
        error_code: 'AI_DISCOVER_NETWORK',
        error_message: sanitizeErrorMessage(msg, domesticOnly),
        latency_ms: latency,
      }));
    }
    serverLogger.error('src.services.ai', `ai.discover_models unknown user=${userId} err=${msg}`);
    return c.json(discoverResponse({
      success: false,
      error_code: 'AI_DISCOVER_UNKNOWN',
      error_message: sanitizeErrorMessage(msg, domesticOnly),
      latency_ms: latency,
    }));
  }
});

export default aiRouter;
