/**
 * Provider client — 解析 user.ai_config_json 拿服务商/模型配置 + 调用标准聊天接口 API。
 *
 * 对齐上游 src/services/ai/provider_client.py（#191）。
 */
import { serverLogger } from '../../lib/logger';
import {
  ON_DEVICE_PROVIDER_ID,
  UNAVAILABLE_PROVIDER_MESSAGE,
  VALID_THINKING_EFFORTS,
  VALID_THINKING_MODES,
  buildThinkingParams,
  findSavedModel,
  inferThinkingControl,
  isModelAllowed,
  isProviderUnavailable,
  resolveModelForKind,
  resolveProtocol,
  resolveTemplate,
  sanitizeErrorMessage,
  thinkingWireStyleFor,
  validateProviderBaseUrl,
  type ThinkingControl,
  type ThinkingEffort,
  type ThinkingMode,
  type ThinkingWireStyle,
} from './presets';

export interface ChatProviderConfig {
  provider_id: string;
  base_url: string;
  api_key: string;
  model: string;
  name?: string | null;
  template_id?: string | null;
  protocol?: string;
  thinking_wire_style?: ThinkingWireStyle;
  thinking_control?: ThinkingControl;
  supported_efforts?: ThinkingEffort[];
  thinking_mode?: ThinkingMode | string;
  thinking_effort?: ThinkingEffort | string;
  is_known_preset?: boolean;
  explicitly_unsupported_thinking?: boolean;
}

export class ChatProviderError extends Error {}
export class NoChatProviderError extends ChatProviderError {}
export class NoVisionProviderError extends ChatProviderError {}

export class JsonParseFailedError extends ChatProviderError {
  rawContent: string;
  constructor(message: string, rawContent = '') {
    super(message);
    this.name = 'JsonParseFailedError';
    this.rawContent = rawContent;
  }
}

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export type ProviderKind = 'chat' | 'text' | 'vision' | 'speech';

export interface ResolveProviderOptions {
  notFoundExc?: typeof ChatProviderError;
  domesticOnly?: boolean;
}

export function resolveProviderByKind(
  aiConfigJson: string | null | undefined,
  kind: ProviderKind,
  opts: ResolveProviderOptions = {},
): ChatProviderConfig {
  const NotFoundExc = opts.notFoundExc ?? NoChatProviderError;
  const domesticOnly = opts.domesticOnly;
  if (!['chat', 'text', 'vision', 'speech'].includes(kind)) {
    throw new Error(`unsupported provider kind: ${JSON.stringify(kind)}`);
  }
  if (!aiConfigJson) {
    throw new NotFoundExc(`user has no ai_config (kind=${kind})`);
  }
  let cfg: unknown;
  try {
    cfg = JSON.parse(aiConfigJson);
  } catch (exc) {
    throw new NotFoundExc(`ai_config_json invalid JSON: ${(exc as Error).message}`);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new NotFoundExc('ai_config not a dict');
  }
  const config = cfg as Record<string, unknown>;
  const rawBinding = config.binding;
  const binding: Record<string, unknown> = rawBinding && typeof rawBinding === 'object' && !Array.isArray(rawBinding)
    ? rawBinding as Record<string, unknown>
    : {};
  const rawThinking = config.thinking;
  const thinking: Record<string, unknown> = rawThinking && typeof rawThinking === 'object' && !Array.isArray(rawThinking)
    ? rawThinking as Record<string, unknown>
    : {};

  let providerId: string;
  let boundModelId: string;
  let legacyModelKey: string;
  let bindingDesc: string;
  if (kind === 'chat') {
    const chatPid = cleanStr(binding.chatProviderId);
    if (chatPid) {
      providerId = chatPid;
      boundModelId = cleanStr(binding.chatModelId);
    } else {
      providerId = cleanStr(binding.textProviderId);
      boundModelId = cleanStr(binding.textModelId);
    }
    legacyModelKey = 'textModel';
    bindingDesc = 'chatProviderId/textProviderId';
  } else if (kind === 'text') {
    providerId = cleanStr(binding.textProviderId);
    boundModelId = cleanStr(binding.textModelId);
    legacyModelKey = 'textModel';
    bindingDesc = 'textProviderId';
  } else if (kind === 'vision') {
    providerId = cleanStr(binding.visionProviderId);
    boundModelId = cleanStr(binding.visionModelId);
    legacyModelKey = 'visionModel';
    bindingDesc = 'visionProviderId';
  } else {
    providerId = cleanStr(binding.speechProviderId);
    boundModelId = cleanStr(binding.speechModelId);
    legacyModelKey = 'audioModel';
    bindingDesc = 'speechProviderId';
  }

  if (!providerId) {
    throw new NotFoundExc(`${bindingDesc} not bound`);
  }
  if (providerId === ON_DEVICE_PROVIDER_ID) {
    throw new NotFoundExc('on-device provider is unavailable on cloud');
  }

  const rawProviders = config.providers;
  const providers: unknown[] = Array.isArray(rawProviders) ? rawProviders : [];
  let matched: Record<string, unknown> | null = null;
  for (const p of providers) {
    if (p && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).id === providerId) {
      matched = p as Record<string, unknown>;
      break;
    }
  }
  if (!matched) {
    throw new NotFoundExc(`provider '${sanitizeErrorMessage(providerId, domesticOnly)}' not found`);
  }

  const protocol = resolveProtocol(matched);
  if (protocol === 'onDevice') {
    throw new NotFoundExc('on-device provider is unavailable on cloud');
  }
  if (isProviderUnavailable(matched, domesticOnly)) {
    throw new NotFoundExc(UNAVAILABLE_PROVIDER_MESSAGE);
  }

  const apiKey = cleanStr(matched.apiKey);
  const baseUrl = cleanStr(matched.baseUrl);
  const model = resolveModelForKind(matched, kind, boundModelId, domesticOnly);

  if (!apiKey) throw new NotFoundExc(`provider '${providerId}' apiKey empty`);
  if (!baseUrl) throw new NotFoundExc(`provider '${providerId}' baseUrl empty`);
  if (!model) throw new NotFoundExc(`provider '${providerId}' ${legacyModelKey} empty`);
  if (!isModelAllowed(model, '', domesticOnly)) {
    throw new NotFoundExc(UNAVAILABLE_PROVIDER_MESSAGE);
  }

  const template = resolveTemplate(
    matched.templateId as string | null | undefined,
    providerId,
    baseUrl,
  );
  const isKnownPreset = template !== null && !template.is_custom;
  const wireStyle = thinkingWireStyleFor(matched);
  const [thinkingControl, supportedEfforts] = inferThinkingControl(matched, model);
  const savedEntry = findSavedModel(matched, model);
  const explicitlyUnsupported = Boolean(
    savedEntry && savedEntry.thinkingControl === 'unsupported',
  );

  let thinkingMode: string;
  let thinkingEffort: string;
  if (kind === 'chat') {
    const rawMode = thinking.thinkingMode;
    thinkingMode = typeof rawMode === 'string' && VALID_THINKING_MODES.has(rawMode) ? rawMode : 'followModel';
    const rawEffort = thinking.thinkingEffort;
    thinkingEffort = typeof rawEffort === 'string' && VALID_THINKING_EFFORTS.includes(rawEffort as ThinkingEffort)
      ? rawEffort : 'high';
  } else if (kind === 'text' || kind === 'vision') {
    const rawMode = thinking.bookkeepingThinkingMode;
    thinkingMode = typeof rawMode === 'string' && VALID_THINKING_MODES.has(rawMode) ? rawMode : 'off';
    thinkingEffort = 'high';
  } else {
    thinkingMode = 'followModel';
    thinkingEffort = 'high';
  }

  return {
    provider_id: providerId,
    base_url: baseUrl.replace(/\/+$/, ''),
    api_key: apiKey,
    model,
    name: typeof matched.name === 'string' ? matched.name : null,
    template_id: cleanStr(matched.templateId) || (template ? template.id : null),
    protocol,
    thinking_wire_style: wireStyle,
    thinking_control: thinkingControl,
    supported_efforts: supportedEfforts,
    thinking_mode: thinkingMode,
    thinking_effort: thinkingEffort,
    is_known_preset: isKnownPreset,
    explicitly_unsupported_thinking: explicitlyUnsupported,
  };
}

export function resolveChatProvider(aiConfigJson: string | null | undefined, domesticOnly?: boolean): ChatProviderConfig {
  return resolveProviderByKind(aiConfigJson, 'chat', { domesticOnly });
}

export function resolveTextProvider(aiConfigJson: string | null | undefined, domesticOnly?: boolean): ChatProviderConfig {
  return resolveProviderByKind(aiConfigJson, 'text', { domesticOnly });
}

export function resolveVisionProvider(aiConfigJson: string | null | undefined, domesticOnly?: boolean): ChatProviderConfig {
  return resolveProviderByKind(aiConfigJson, 'vision', { domesticOnly, notFoundExc: NoVisionProviderError });
}

export function getUserCustomPrompt(aiConfigJson: string | null | undefined, key: string): string | null {
  if (!aiConfigJson) return null;
  let cfg: unknown;
  try {
    cfg = JSON.parse(aiConfigJson);
  } catch {
    return null;
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
  const val = (cfg as Record<string, unknown>)[key];
  return typeof val === 'string' && val.trim() ? val : null;
}

export function thinkingParamsForConfig(
  config: ChatProviderConfig,
  thinkingMode?: string | null,
  thinkingEffort?: string | null,
  domesticOnly?: boolean,
): Record<string, unknown> {
  const effectiveMode = thinkingMode !== undefined && thinkingMode !== null
    ? thinkingMode
    : (config.thinking_mode ?? 'followModel');
  const effectiveEffort = thinkingEffort !== undefined && thinkingEffort !== null
    ? thinkingEffort
    : (config.thinking_effort ?? 'high');
  return buildThinkingParams({
    providerDict: null,
    modelId: config.model,
    mode: effectiveMode,
    effort: effectiveEffort,
    thinkingControl: config.thinking_control ?? null,
    supportedEfforts: config.supported_efforts ?? [],
    thinkingWireStyle: config.thinking_wire_style ?? null,
    isKnownPreset: config.is_known_preset ?? false,
    explicitlyUnsupported: config.explicitly_unsupported_thinking ?? false,
    protocol: config.protocol ?? 'standardChat',
  });
}

// ── JSON 解析辅助 ─────────────────────────────────────────────────────────

const JSON_BLOCK_RE = /```(?:json)?\s*([\s\S]*?)```/;
const FIRST_OBJECT_RE = /\{[\s\S]*\}/;

export function tryParseJson(raw: string): unknown | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* ignore */ }
  const m = JSON_BLOCK_RE.exec(raw);
  if (m) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* ignore */ }
  }
  const obj = FIRST_OBJECT_RE.exec(raw);
  if (obj) {
    try {
      return JSON.parse(obj[0]);
    } catch { /* ignore */ }
  }
  return null;
}

// ── 自适应参数剥离 ────────────────────────────────────────────────────────

const REQUIRED_KEYS = new Set(['model', 'messages', 'stream']);
export const MAX_PARAM_STRIPS = 4;

export function rejectedParam(
  payload: Record<string, unknown>,
  statusCode: number,
  body: string,
): string | null {
  if (statusCode < 400) return null;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown> | unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const err = (parsed as Record<string, unknown>).error;
      if (err && typeof err === 'object' && !Array.isArray(err)) {
        const param = (err as Record<string, unknown>).param;
        if (typeof param === 'string' && param in payload && !REQUIRED_KEYS.has(param)) {
          return param;
        }
      }
    }
  } catch { /* ignore */ }
  const low = body.toLowerCase();
  const candidateKeys = Object.keys(payload)
    .filter((key) => !REQUIRED_KEYS.has(key))
    .sort((a, b) => b.length - a.length);
  for (const key of candidateKeys) {
    if (low.includes(key.toLowerCase())) return key;
  }
  if (statusCode === 400 || statusCode === 422) {
    if ('reasoning_effort' in payload
      && (low.includes('reasoning effort') || low.includes('reasoning_effort') || low.includes('reasoning'))) {
      return 'reasoning_effort';
    }
    if ('enable_thinking' in payload
      && (low.includes('enable thinking') || low.includes('thinking'))) {
      return 'enable_thinking';
    }
    if ('thinking' in payload && (low.includes('thinking') || low.includes('reasoning'))) {
      return 'thinking';
    }
  }
  return null;
}

function isTimeoutError(exc: unknown): boolean {
  if (exc instanceof Error) {
    if (exc.name === 'TimeoutError' || exc.name === 'AbortError') return true;
    if (/timed? ?out|timeout/i.test(exc.message)) return true;
  }
  return false;
}

function assertProviderFetchUrl(url: string): string {
  const [ok, err] = validateProviderBaseUrl(url);
  if (!ok) throw new Error(err || 'invalid provider baseUrl');
  return url;
}

export async function postChatAdaptive(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Response> {
  const safeUrl = assertProviderFetchUrl(url);
  let currentPayload = { ...payload };
  const doFetch = () => fetch(safeUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(currentPayload),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });
  let response = await doFetch();
  for (let i = 0; i < MAX_PARAM_STRIPS; i++) {
    if (response.status < 400) return response;
    const errText = await response.clone().text();
    const param = rejectedParam(currentPayload, response.status, errText);
    if (param === null) return response;
    serverLogger.info('src.services.ai', `ai.param_stripped param=${param} model=${String(currentPayload.model)} status=${response.status}`);
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(currentPayload)) {
      if (k !== param) next[k] = v;
    }
    currentPayload = next;
    response = await doFetch();
  }
  return response;
}

export interface ChatMessage {
  role: string;
  content: string | Array<unknown>;
}

export interface CallChatJsonOptions {
  config: ChatProviderConfig;
  messages: ChatMessage[];
  timeout?: number;
  maxRetries?: number;
  thinkingMode?: string | null;
  thinkingEffort?: string | null;
  domesticOnly?: boolean;
}

export async function callChatJson(opts: CallChatJsonOptions): Promise<Record<string, unknown> | unknown[]> {
  const {
    config,
    messages,
    timeout = 30.0,
    maxRetries = 1,
    thinkingMode = null,
    thinkingEffort = null,
    domesticOnly,
  } = opts;
  const url = `${config.base_url.replace(/\/+$/, '')}/chat/completions`;
  const headers = {
    Authorization: `Bearer ${config.api_key}`,
    'Content-Type': 'application/json',
  };
  const thinkingParams = thinkingParamsForConfig(config, thinkingMode, thinkingEffort, domesticOnly);
  let lastExc: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const temperature = attempt === 0 ? 0.2 : 0.05;
    const payload: Record<string, unknown> = {
      model: config.model,
      messages,
      temperature,
    };
    if (attempt === 0) payload.response_format = { type: 'json_object' };
    Object.assign(payload, thinkingParams);

    const t0 = Date.now();
    serverLogger.info(
      'src.services.ai',
      `ai.call_chat_json provider=${config.provider_id} model=${config.model} attempt=${attempt + 1} msgs=${messages.length} response_format=${attempt === 0}`,
    );

    let response: Response;
    try {
      response = await postChatAdaptive(url, headers, payload, timeout * 1000);
    } catch (exc) {
      if (isTimeoutError(exc)) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        lastExc = new ChatProviderError(
          sanitizeErrorMessage(`provider ${config.provider_id} timed out after ${elapsed}s`, domesticOnly),
        );
        if (attempt < maxRetries) continue;
        throw lastExc;
      }
      const detail = exc instanceof Error ? exc.message : String(exc);
      throw new ChatProviderError(sanitizeErrorMessage(`network error: ${detail}`, domesticOnly));
    }

    if (response.status >= 400) {
      const body = await response.text();
      throw new ChatProviderError(
        sanitizeErrorMessage(
          `provider ${config.provider_id} returned ${response.status}: ${body.slice(0, 200)}`,
          domesticOnly,
        ),
      );
    }

    const data = await response.json() as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const content = data.choices?.[0]?.message?.content ?? '';
    const parsed = tryParseJson(content || '');
    if (parsed !== null) return parsed as Record<string, unknown> | unknown[];
    lastExc = new JsonParseFailedError(
      `LLM did not return parseable JSON (attempt ${attempt + 1}); raw[:120]='${(content || '').slice(0, 120)}'`,
      content || '',
    );
    serverLogger.warn(
      'src.services.ai',
      `ai.call_chat_json json parse failed attempt=${attempt + 1} raw=${(content || '').slice(0, 300)}`,
    );
  }
  throw lastExc ?? new JsonParseFailedError('unknown JSON parse failure');
}

export interface StreamChatOptions {
  config: ChatProviderConfig;
  messages: ChatMessage[];
  timeout?: number;
  thinkingMode?: string | null;
  thinkingEffort?: string | null;
  domesticOnly?: boolean;
}

export async function* streamChatCompletion(opts: StreamChatOptions): AsyncGenerator<string> {
  const {
    config,
    messages,
    timeout = 30.0,
    thinkingMode = null,
    thinkingEffort = null,
    domesticOnly,
  } = opts;
  const payload: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: true,
    temperature: 0.3,
  };
  const thinkingParams = thinkingParamsForConfig(config, thinkingMode, thinkingEffort, domesticOnly);
  Object.assign(payload, thinkingParams);

  const headers = {
    Authorization: `Bearer ${config.api_key}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  const url = assertProviderFetchUrl(`${config.base_url.replace(/\/+$/, '')}/chat/completions`);

  let attemptPayload = { ...payload };
  try {
    for (let i = 0; i <= MAX_PARAM_STRIPS; i++) {
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(attemptPayload),
          signal: AbortSignal.timeout(timeout * 1000),
          redirect: 'manual',
        });
      } catch (exc) {
        const detail = exc instanceof Error ? exc.message : String(exc);
        throw new ChatProviderError(sanitizeErrorMessage(`network error: ${detail}`, domesticOnly));
      }
      if (response.status >= 400) {
        const body = await response.text();
        const param = rejectedParam(attemptPayload, response.status, body);
        if (param === null) {
          throw new ChatProviderError(
            sanitizeErrorMessage(
              `provider ${config.provider_id} returned ${response.status}: ${body.slice(0, 200)}`,
              domesticOnly,
            ),
          );
        }
        serverLogger.info(
          'src.services.ai',
          `ai.stream_param_stripped param=${param} model=${String(attemptPayload.model)} status=${response.status}`,
        );
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(attemptPayload)) {
          if (k !== param) next[k] = v;
        }
        attemptPayload = next;
        continue;
      }
      if (!response.body) {
        throw new ChatProviderError('No response body');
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
          for (const rawLine of lines) {
            const trimmed = rawLine.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payloadStr = trimmed.slice(5).trim();
            if (payloadStr === '[DONE]') return;
            try {
              const chunk = JSON.parse(payloadStr) as {
                choices?: Array<{ delta?: { content?: string | null } }>;
              };
              const content = chunk.choices?.[0]?.delta?.content;
              if (content) yield content;
            } catch {
              serverLogger.warn('src.services.ai', `ai.chat malformed SSE chunk: ${payloadStr.slice(0, 80)}`);
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      return;
    }
    throw new ChatProviderError(
      sanitizeErrorMessage(`provider ${config.provider_id} stream failed after stripping params`, domesticOnly),
    );
  } catch (exc) {
    if (exc instanceof ChatProviderError) throw exc;
    const detail = exc instanceof Error ? exc.message : String(exc);
    throw new ChatProviderError(sanitizeErrorMessage(`network error: ${detail}`, domesticOnly));
  }
}

/** 兼容旧调用：返回原始 content 字符串（供 test-provider 文本探测等使用）。 */
export async function callChatText(opts: {
  config: ChatProviderConfig;
  messages: ChatMessage[];
  timeout?: number;
  maxTokens?: number;
  useJsonFormat?: boolean;
  domesticOnly?: boolean;
}): Promise<string> {
  const {
    config, messages, timeout = 30.0, maxTokens, useJsonFormat = false, domesticOnly,
  } = opts;
  const url = `${config.base_url.replace(/\/+$/, '')}/chat/completions`;
  const headers = {
    Authorization: `Bearer ${config.api_key}`,
    'Content-Type': 'application/json',
  };
  const temperature = useJsonFormat ? 0.2 : 0.2;
  const payload: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature,
  };
  if (maxTokens !== undefined) payload.max_tokens = maxTokens;
  if (useJsonFormat) payload.response_format = { type: 'json_object' };
  const t0 = Date.now();
  let response: Response;
  try {
    response = await postChatAdaptive(url, headers, payload, timeout * 1000);
  } catch (exc) {
    if (isTimeoutError(exc)) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      throw new ChatProviderError(
        sanitizeErrorMessage(`provider ${config.provider_id} timed out after ${elapsed}s`, domesticOnly),
      );
    }
    const detail = exc instanceof Error ? exc.message : String(exc);
    throw new ChatProviderError(sanitizeErrorMessage(`network error: ${detail}`, domesticOnly));
  }
  if (response.status >= 400) {
    const body = await response.text();
    throw new ChatProviderError(
      sanitizeErrorMessage(
        `provider ${config.provider_id} returned ${response.status}: ${body.slice(0, 200)}`,
        domesticOnly,
      ),
    );
  }
  const data = await response.json() as { choices?: Array<{ message?: { content?: string | null } }> };
  return data.choices?.[0]?.message?.content ?? '';
}
