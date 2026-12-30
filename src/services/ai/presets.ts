/**
 * 主流 AI 服务商预设目录（6 国内 + 5 国际）、可选国内合规过滤与思考参数协议映射。
 *
 * 对齐上游上游 src/services/ai/presets.py（#191），与 BeeCount App
 * (`ai_provider_templates.dart` / `ai_domestic_compliance.dart` /
 * `ai_provider_factory.dart` / `ai_model_discovery_service.dart`) 保持跨端对齐。
 */

export type ProviderProtocol = 'standardChat' | 'zhipu' | 'onDevice';
export type ProviderRegion = 'domestic' | 'international';
export type ThinkingWireStyle = 'thinkingObject' | 'enableThinkingBool' | 'reasoningEffort' | 'none';
export type DiscoveryStyle = 'standardModelsEndpoint' | 'endpointIdOrModels';
export type ThinkingControl = 'unknown' | 'unsupported' | 'toggle' | 'effortLevels' | 'fixedOn';
export type ThinkingEffort = 'low' | 'high' | 'max';
export type ThinkingMode = 'off' | 'followModel' | 'on';

export const ON_DEVICE_PROVIDER_ID = 'beecount_on_device';

export const VALID_PROTOCOLS = new Set<string>(['standardChat', 'zhipu', 'onDevice']);
export const VALID_THINKING_CONTROLS = new Set<string>([
  'unknown', 'unsupported', 'toggle', 'effortLevels', 'fixedOn',
]);
export const VALID_THINKING_MODES = new Set<string>(['off', 'followModel', 'on']);
export const VALID_THINKING_EFFORTS: readonly ThinkingEffort[] = ['low', 'high', 'max'];
const VALID_EFFORT_SET = new Set<string>(VALID_THINKING_EFFORTS);
const CAPABILITY_ORDER = ['text', 'chatTools', 'vision', 'speech', 'thinking'] as const;

export const UNAVAILABLE_PROVIDER_MESSAGE = '当前版本暂不支持该服务或模型';

export interface AIProviderTemplate {
  id: string;
  name: string;
  subtitle: string;
  base_url: string;
  protocol: ProviderProtocol;
  thinking_wire_style: ThinkingWireStyle;
  region: ProviderRegion;
  discovery_style: DiscoveryStyle;
  default_text_model: string;
  default_vision_model: string;
  default_audio_model: string;
  is_custom: boolean;
}

function template(
  partial: Omit<AIProviderTemplate, 'region' | 'discovery_style' | 'default_text_model' | 'default_vision_model' | 'default_audio_model' | 'is_custom'>
    & Partial<Pick<AIProviderTemplate, 'region' | 'discovery_style' | 'default_text_model' | 'default_vision_model' | 'default_audio_model' | 'is_custom'>>,
): AIProviderTemplate {
  return {
    region: 'domestic',
    discovery_style: 'standardModelsEndpoint',
    default_text_model: '',
    default_vision_model: '',
    default_audio_model: '',
    is_custom: false,
    ...partial,
  };
}

const DEEPSEEK_TEMPLATE = template({
  id: 'deepseek',
  name: 'DeepSeek',
  subtitle: '深度求索',
  base_url: 'https://api.deepseek.com',
  protocol: 'standardChat',
  thinking_wire_style: 'thinkingObject',
  default_text_model: 'deepseek-chat',
});

const ALIYUN_BAILIAN_TEMPLATE = template({
  id: 'aliyun_bailian',
  name: '阿里云百炼',
  subtitle: '通义千问 · Qwen',
  base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  protocol: 'standardChat',
  thinking_wire_style: 'enableThinkingBool',
  default_text_model: 'qwen-plus',
  default_vision_model: 'qwen-vl-plus',
});

const SILICONFLOW_TEMPLATE = template({
  id: 'siliconflow',
  name: '硅基流动',
  subtitle: 'SiliconFlow',
  base_url: 'https://api.siliconflow.cn/v1',
  protocol: 'standardChat',
  thinking_wire_style: 'enableThinkingBool',
  default_text_model: 'Qwen/Qwen3-8B',
  default_vision_model: 'Qwen/Qwen2.5-VL-7B-Instruct',
  default_audio_model: 'FunAudioLLM/SenseVoiceSmall',
});

const ZHIPU_GLM_TEMPLATE = template({
  id: 'zhipu_glm',
  name: '智谱GLM',
  subtitle: '智谱开放平台 · Zhipu',
  base_url: 'https://open.bigmodel.cn/api/paas/v4',
  protocol: 'zhipu',
  thinking_wire_style: 'thinkingObject',
  default_text_model: 'glm-4-flash',
  default_vision_model: 'glm-4v-flash',
  default_audio_model: 'glm-4-voice',
});

const KIMI_TEMPLATE = template({
  id: 'kimi',
  name: 'Kimi',
  subtitle: '月之暗面 · Moonshot',
  base_url: 'https://api.moonshot.cn/v1',
  protocol: 'standardChat',
  thinking_wire_style: 'thinkingObject',
  default_text_model: 'kimi-k2.5',
});

const VOLCENGINE_ARK_TEMPLATE = template({
  id: 'volcengine_ark',
  name: '火山方舟',
  subtitle: '豆包 · 支持接入点 ID',
  base_url: 'https://ark.cn-beijing.volces.com/api/v3',
  protocol: 'standardChat',
  thinking_wire_style: 'thinkingObject',
  discovery_style: 'endpointIdOrModels',
});

const OPENAI_TEMPLATE = template({
  id: 'openai',
  name: 'OpenAI',
  subtitle: 'GPT · o3 / o4-mini',
  base_url: 'https://api.openai.com/v1',
  protocol: 'standardChat',
  thinking_wire_style: 'reasoningEffort',
  region: 'international',
  default_text_model: 'gpt-4o-mini',
  default_vision_model: 'gpt-4o-mini',
  default_audio_model: 'whisper-1',
});

const GEMINI_TEMPLATE = template({
  id: 'gemini',
  name: 'Gemini',
  subtitle: 'Google AI',
  base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
  protocol: 'standardChat',
  thinking_wire_style: 'reasoningEffort',
  region: 'international',
  default_text_model: 'gemini-2.5-flash',
  default_vision_model: 'gemini-2.5-flash',
});

const OPENROUTER_TEMPLATE = template({
  id: 'openrouter',
  name: 'OpenRouter',
  subtitle: '聚合路由 · 多模型',
  base_url: 'https://openrouter.ai/api/v1',
  protocol: 'standardChat',
  thinking_wire_style: 'reasoningEffort',
  region: 'international',
  default_text_model: 'openai/gpt-4o-mini',
});

const XAI_TEMPLATE = template({
  id: 'xai',
  name: 'xAI',
  subtitle: 'Grok',
  base_url: 'https://api.x.ai/v1',
  protocol: 'standardChat',
  thinking_wire_style: 'reasoningEffort',
  region: 'international',
  default_text_model: 'grok-3-mini',
  default_vision_model: 'grok-2-vision-1212',
});

const GROQ_TEMPLATE = template({
  id: 'groq',
  name: 'Groq',
  subtitle: '高速推理 · Llama / Whisper',
  base_url: 'https://api.groq.com/openai/v1',
  protocol: 'standardChat',
  thinking_wire_style: 'reasoningEffort',
  region: 'international',
  default_text_model: 'llama-3.3-70b-versatile',
  default_audio_model: 'whisper-large-v3-turbo',
});

export const CUSTOM_TEMPLATE = template({
  id: 'custom',
  name: '自定义服务商',
  subtitle: '标准聊天接口 · 自建服务',
  base_url: '',
  protocol: 'standardChat',
  thinking_wire_style: 'enableThinkingBool',
  is_custom: true,
});

export const DOMESTIC_PRESET_TEMPLATES: readonly AIProviderTemplate[] = [
  DEEPSEEK_TEMPLATE,
  ALIYUN_BAILIAN_TEMPLATE,
  SILICONFLOW_TEMPLATE,
  ZHIPU_GLM_TEMPLATE,
  KIMI_TEMPLATE,
  VOLCENGINE_ARK_TEMPLATE,
];

export const INTERNATIONAL_PRESET_TEMPLATES: readonly AIProviderTemplate[] = [
  OPENAI_TEMPLATE,
  GEMINI_TEMPLATE,
  OPENROUTER_TEMPLATE,
  XAI_TEMPLATE,
  GROQ_TEMPLATE,
];

export const ALL_PRESET_TEMPLATES: readonly AIProviderTemplate[] = [
  ...DOMESTIC_PRESET_TEMPLATES,
  ...INTERNATIONAL_PRESET_TEMPLATES,
];

const PRESETS_BY_ID = new Map<string, AIProviderTemplate>(
  ALL_PRESET_TEMPLATES.map((t) => [t.id, t]),
);
export const ALL_PROVIDER_TEMPLATES: Record<string, AIProviderTemplate> = {
  ...Object.fromEntries(PRESETS_BY_ID),
  [CUSTOM_TEMPLATE.id]: CUSTOM_TEMPLATE,
};

const URL_TEMPLATE_HINTS: ReadonlyArray<readonly [string, AIProviderTemplate]> = [
  ['deepseek.com', DEEPSEEK_TEMPLATE],
  ['dashscope.aliyuncs.com', ALIYUN_BAILIAN_TEMPLATE],
  ['siliconflow.cn', SILICONFLOW_TEMPLATE],
  ['bigmodel.cn', ZHIPU_GLM_TEMPLATE],
  ['moonshot.cn', KIMI_TEMPLATE],
  ['volces.com', VOLCENGINE_ARK_TEMPLATE],
  ['generativelanguage.googleapis.com', GEMINI_TEMPLATE],
  ['openai.com', OPENAI_TEMPLATE],
  ['openrouter.ai', OPENROUTER_TEMPLATE],
  ['api.x.ai', XAI_TEMPLATE],
  ['://x.ai', XAI_TEMPLATE],
  ['.x.ai', XAI_TEMPLATE],
  ['groq.com', GROQ_TEMPLATE],
];

// ── 可选国内合规校验与错误信息脱敏（受 AI_DOMESTIC_ONLY 控制）───────────────

const EXCLUDED_BRAND_RE =
  /open[\s_.\-]*ai|chat[\s_\-]?gpt|\bgpt-(?:\d|oss\b)|whisper-1|anthropic|claude|\bgemini\b|openrouter|\bgrok(?:[-_.\s/\d]|\b)|(?<![a-z0-9])x[\s_.\-]*ai(?![a-z0-9])|groq/i;
const EXCLUDED_BRAND_RE_G =
  /open[\s_.\-]*ai|chat[\s_\-]?gpt|\bgpt-(?:\d|oss\b)|whisper-1|anthropic|claude|\bgemini\b|openrouter|\bgrok(?:[-_.\s/\d]|\b)|(?<![a-z0-9])x[\s_.\-]*ai(?![a-z0-9])|groq/gi;

const EXCLUDED_HOSTS: readonly string[] = [
  'api.openai.com',
  'openai.com',
  'api.anthropic.com',
  'anthropic.com',
  'generativelanguage.googleapis.com',
  'openrouter.ai',
  'api.openrouter.ai',
  'api.x.ai',
  'x.ai',
  'api.groq.com',
  'groq.com',
];

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const EXCLUDED_HOSTS_RE_G = new RegExp(
  [...EXCLUDED_HOSTS].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'),
  'gi',
);

let aiDomesticOnlySetting = false;

/** 测试/请求层设置全局国内合规开关（对齐上游 Settings.ai_domestic_only）。 */
export function setAiDomesticOnly(enabled: boolean): void {
  aiDomesticOnlySetting = Boolean(enabled);
}

export function getAiDomesticOnly(): boolean {
  return aiDomesticOnlySetting;
}

function effectiveDomesticOnly(domesticOnly?: boolean | null): boolean {
  return domesticOnly === undefined || domesticOnly === null
    ? aiDomesticOnlySetting
    : domesticOnly;
}

export function getVisiblePresetTemplates(domesticOnly?: boolean | null): readonly AIProviderTemplate[] {
  return effectiveDomesticOnly(domesticOnly) ? DOMESTIC_PRESET_TEMPLATES : ALL_PRESET_TEMPLATES;
}

export function containsDisallowedBrand(text: string | null | undefined, domesticOnly?: boolean | null): boolean {
  if (!effectiveDomesticOnly(domesticOnly)) return false;
  if (!text || !text.trim()) return false;
  return EXCLUDED_BRAND_RE.test(text);
}

export function isDisallowedEndpoint(baseUrl: string | null | undefined, domesticOnly?: boolean | null): boolean {
  if (!effectiveDomesticOnly(domesticOnly)) return false;
  if (!baseUrl || !baseUrl.trim()) return false;
  const trimmed = baseUrl.trim();
  if (EXCLUDED_BRAND_RE.test(trimmed)) return true;
  let host = '';
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (!host) return false;
  for (const blocked of EXCLUDED_HOSTS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

export function isModelAllowed(
  modelId: string | null | undefined,
  displayName = '',
  domesticOnly?: boolean | null,
): boolean {
  if (!effectiveDomesticOnly(domesticOnly)) return true;
  if (containsDisallowedBrand(modelId, true)) return false;
  if (displayName && containsDisallowedBrand(displayName, true)) return false;
  return true;
}

function strOrEmpty(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

export function isProviderUnavailable(
  providerDict: Record<string, unknown> | null | undefined,
  domesticOnly?: boolean | null,
): boolean {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) return false;
  if (!effectiveDomesticOnly(domesticOnly)) return false;
  const providerId = strOrEmpty(providerDict.id).trim();
  const protocol = strOrEmpty(providerDict.protocol).trim();
  if (providerId === ON_DEVICE_PROVIDER_ID || protocol === 'onDevice') return false;

  if (containsDisallowedBrand(providerId, true)) return true;
  if (containsDisallowedBrand(strOrEmpty(providerDict.name), true)) return true;
  if (containsDisallowedBrand(strOrEmpty(providerDict.templateId), true)) return true;
  if (isDisallowedEndpoint(strOrEmpty(providerDict.baseUrl), true)) return true;

  for (const key of ['textModel', 'visionModel', 'audioModel'] as const) {
    const val = strOrEmpty(providerDict[key]).trim();
    if (val && !isModelAllowed(val, '', true)) return true;
  }

  const saved = providerDict.savedModels;
  if (Array.isArray(saved)) {
    for (const entry of saved) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const mid = strOrEmpty(rec.id).trim();
      const dname = strOrEmpty(rec.displayName).trim();
      if ((mid || dname) && !isModelAllowed(mid, dname, true)) return true;
    }
  }
  return false;
}

export function sanitizeErrorMessage(text: string | null | undefined, domesticOnly?: boolean | null): string {
  if (!text) return '';
  if (!effectiveDomesticOnly(domesticOnly)) return text;
  let cleaned = text.replace(EXCLUDED_HOSTS_RE_G, '[upstream]');
  cleaned = cleaned.replace(EXCLUDED_BRAND_RE_G, '[upstream]');
  return cleaned;
}

// ── baseUrl 注入与云元数据 SSRF 校验 ──────────────────────────────────────

const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog']);

function parseIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function isBlockedIpv4(ip: number[]): boolean {
  const [a, b, c] = ip;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && ip[3] === 200) return true;
  if (a === 0 && b === 0 && c === 0 && ip[3] === 0) return true;
  return false;
}

function expandIpv6(raw: string): number[] | null {
  let text = raw.toLowerCase();
  if (!text.includes(':')) return null;
  // 处理末尾内嵌 IPv4
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const groups: number[] = [];
    for (const part of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    return left;
  }
  if (left.length + right.length >= 8) return null;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

function isBlockedIpv6(raw: string): boolean {
  const groups = expandIpv6(raw);
  if (!groups) return false;
  // ::
  if (groups.every((g) => g === 0)) return true;
  // fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // fd00:ec2::254
  if (groups[0] === 0xfd00 && groups[1] === 0x0ec2 && groups.slice(2, 7).every((g) => g === 0) && groups[7] === 0x0254) {
    return true;
  }
  // IPv4-mapped ::ffff:a.b.c.d
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const v4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
    if (isBlockedIpv4(v4)) return true;
  }
  return false;
}

function isBlockedIpLiteral(host: string): boolean {
  const v4 = parseIpv4(host);
  if (v4) return isBlockedIpv4(v4);
  if (host.includes(':')) return isBlockedIpv6(host);
  return false;
}

/**
 * 严格校验上游服务商 baseUrl，拒绝 query/fragment/凭证注入与云元数据 SSRF。
 *
 * Workers 没有 socket.getaddrinfo，无法在 Worker 内做 DNS 解析后再判定；域名形态与
 * IP 字面量校验与上游保持一致，Cloudflare fetch 自身会阻断内网/元数据目标。
 */
export function validateProviderBaseUrl(baseUrl: string | null | undefined): [boolean, string] {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) return [false, 'baseUrl is empty'];
  if (/[\s]/.test(trimmed) || [...trimmed].some((ch) => ch.charCodeAt(0) < 0x20)) {
    return [false, 'baseUrl contains invalid characters'];
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return [false, 'baseUrl must not include query or fragment'];
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return [false, 'invalid baseUrl'];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return [false, 'invalid baseUrl scheme'];
  }
  // Python urlparse 把 path 最后一段的 ;param 拆到 params；Workers URL 保留在 pathname。
  if (parsed.pathname.includes(';')) {
    return [false, 'baseUrl must not include path parameters'];
  }
  const authority = trimmed.slice(trimmed.indexOf('://') + 3).split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('@') || parsed.username || parsed.password) {
    return [false, 'baseUrl must not include credentials'];
  }
  if (!parsed.hostname) return [false, 'invalid baseUrl host'];

  let hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) return [false, 'invalid baseUrl host'];
  const hostNoZone = hostname.split('%', 1)[0];
  if (isBlockedIpLiteral(hostNoZone)) {
    return [false, 'baseUrl host is not allowed'];
  }
  // 判断是否 IP 字面量（IPv4 或 IPv6），IP 直连不做域名后缀判断
  const isIp = parseIpv4(hostNoZone) !== null || hostNoZone.includes(':');
  if (!isIp) {
    const canonicalHost = hostNoZone.replace(/\.+$/, '');
    if (!canonicalHost) return [false, 'invalid baseUrl host'];
    if (BLOCKED_METADATA_HOSTS.has(canonicalHost)) {
      return [false, 'baseUrl host is not allowed'];
    }
  }
  return [true, ''];
}

// ── 模板 / 协议 / 思考参数辅助 ────────────────────────────────────────────

export function getTemplate(templateId: string | null | undefined): AIProviderTemplate | null {
  if (!templateId) return null;
  return ALL_PROVIDER_TEMPLATES[templateId.trim()] ?? null;
}

export function resolveTemplate(
  templateId?: string | null,
  providerId?: string | null,
  baseUrl?: string | null,
): AIProviderTemplate | null {
  const explicit = getTemplate(templateId);
  if (explicit) return explicit;
  const pid = (providerId ?? '').trim();
  if (PRESETS_BY_ID.has(pid)) return PRESETS_BY_ID.get(pid)!;
  const lowerUrl = (baseUrl ?? '').trim().toLowerCase();
  if (lowerUrl) {
    for (const [fragment, tpl] of URL_TEMPLATE_HINTS) {
      if (lowerUrl.includes(fragment)) return tpl;
    }
  }
  return null;
}

export function resolveProtocol(providerDict: Record<string, unknown> | null | undefined): ProviderProtocol {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) return 'standardChat';
  const raw = strOrEmpty(providerDict.protocol).trim();
  if (raw === 'standardChat' || raw === 'zhipu' || raw === 'onDevice') return raw;
  const pid = strOrEmpty(providerDict.id).trim();
  if (pid === ON_DEVICE_PROVIDER_ID) return 'onDevice';
  const baseUrl = strOrEmpty(providerDict.baseUrl).toLowerCase();
  if (pid === 'zhipu_glm' || (Boolean(providerDict.isBuiltIn) && baseUrl.includes('bigmodel.cn'))) {
    return 'zhipu';
  }
  return 'standardChat';
}

export function thinkingWireStyleFor(providerDict: Record<string, unknown> | null | undefined): ThinkingWireStyle {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) {
    return 'enableThinkingBool';
  }
  const tpl = resolveTemplate(
    providerDict.templateId as string | null | undefined,
    providerDict.id as string | null | undefined,
    providerDict.baseUrl as string | null | undefined,
  );
  if (tpl) return tpl.thinking_wire_style;
  if (resolveProtocol(providerDict) === 'zhipu') return 'thinkingObject';
  return 'enableThinkingBool';
}

export function findSavedModel(
  providerDict: Record<string, unknown> | null | undefined,
  modelId: string,
): Record<string, unknown> | null {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) return null;
  const target = (modelId ?? '').trim();
  if (!target) return null;
  const saved = providerDict.savedModels;
  if (!Array.isArray(saved)) return null;
  for (const entry of saved) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      if (strOrEmpty(rec.id).trim() === target) return rec;
    }
  }
  return null;
}

function legacyModelKeyForKind(kind: string): string {
  if (kind === 'chat' || kind === 'text') return 'textModel';
  if (kind === 'vision') return 'visionModel';
  if (kind === 'speech') return 'audioModel';
  throw new Error(`unsupported provider kind: ${JSON.stringify(kind)}`);
}

function savedModelSupportsKind(entry: Record<string, unknown>, kind: string): boolean {
  const rawCaps = entry.capabilities;
  let caps = new Set<string>();
  if (Array.isArray(rawCaps)) {
    caps = new Set(
      rawCaps.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .map((c) => c.trim()),
    );
  }
  if (caps.size === 0) caps = new Set(['text']);
  if (kind === 'chat' || kind === 'text') return caps.has('text') || caps.has('chatTools');
  if (kind === 'vision') return caps.has('vision');
  if (kind === 'speech') return caps.has('speech');
  return false;
}

function hasSavedModels(providerDict: Record<string, unknown> | null | undefined): boolean {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) return false;
  const saved = providerDict.savedModels;
  if (!Array.isArray(saved)) return false;
  return saved.some((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    && strOrEmpty((entry as Record<string, unknown>).id).trim().length > 0);
}

export function providerHasModelForKind(
  providerDict: Record<string, unknown> | null | undefined,
  modelId: string,
  kind: string,
  domesticOnly?: boolean | null,
): boolean {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) return false;
  const target = (modelId ?? '').trim();
  if (!target) return false;
  const savedEntry = findSavedModel(providerDict, target);
  if (savedEntry) {
    const dname = strOrEmpty(savedEntry.displayName).trim();
    return isModelAllowed(target, dname, domesticOnly) && savedModelSupportsKind(savedEntry, kind);
  }
  const legacyKey = legacyModelKeyForKind(kind);
  const legacyModel = strOrEmpty(providerDict[legacyKey]).trim();
  return legacyModel === target && isModelAllowed(target, '', domesticOnly);
}

export function firstSavedModelForKind(
  providerDict: Record<string, unknown> | null | undefined,
  kind: string,
  domesticOnly?: boolean | null,
): string {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) return '';
  const saved = providerDict.savedModels;
  if (!Array.isArray(saved)) return '';
  for (const entry of saved) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const mid = strOrEmpty(rec.id).trim();
    if (!mid) continue;
    const dname = strOrEmpty(rec.displayName).trim();
    if (!isModelAllowed(mid, dname, domesticOnly)) continue;
    if (savedModelSupportsKind(rec, kind)) return mid;
  }
  return '';
}

export function resolveModelForKind(
  providerDict: Record<string, unknown> | null | undefined,
  kind: string,
  preferredModelId = '',
  domesticOnly?: boolean | null,
): string {
  if (!providerDict || typeof providerDict !== 'object' || Array.isArray(providerDict)) return '';
  const legacyKey = legacyModelKeyForKind(kind);
  const legacyModel = strOrEmpty(providerDict[legacyKey]).trim();
  const preferred = (preferredModelId ?? '').trim();

  if (preferred) {
    if (providerHasModelForKind(providerDict, preferred, kind, domesticOnly)) return preferred;
    if (!hasSavedModels(providerDict) && !legacyModel) return preferred;
  }

  if (legacyModel) {
    const savedLegacy = findSavedModel(providerDict, legacyModel);
    if (!savedLegacy || savedModelSupportsKind(savedLegacy, kind)) return legacyModel;
  }
  return firstSavedModelForKind(providerDict, kind, domesticOnly);
}

function normalizeEfforts(raw: unknown): ThinkingEffort[] {
  if (!Array.isArray(raw) && !(raw instanceof Set)) return [];
  const out: ThinkingEffort[] = [];
  const seen = new Set<string>();
  const iterable = raw instanceof Set ? raw : raw;
  for (const item of iterable as Iterable<unknown>) {
    if (typeof item !== 'string') continue;
    const val = item.trim().toLowerCase();
    if (VALID_EFFORT_SET.has(val) && !seen.has(val)) {
      seen.add(val);
      out.push(val as ThinkingEffort);
    }
  }
  return out;
}

const FIXED_ON_THINKING_KEYWORDS = ['reasoner', 'deepseek-r1', 'qwq', '-thinking'];
const EFFORT_LEVELS_THINKING_RE = /(?:^|[/:\-_])(o1|o3|o4-mini)(?:$|[/:\-_])/i;
const EFFORT_LEVELS_THINKING_KEYWORDS = ['gpt-5', 'grok-3-mini'];
const TOGGLE_THINKING_KEYWORDS = [
  'qwen3', 'qwen-plus', 'qwen-flash', 'qwen-max',
  'deepseek-chat', 'deepseek-v3', 'deepseek-v4',
  'glm-4.5', 'glm-4.6', 'glm-4.7', 'glm-z1',
  'kimi-k2', 'doubao-seed', 'hunyuan-t1', 'ernie-x1',
  'gemini-2.5', 'claude-3-7', 'claude-3.7', 'claude-sonnet-4', 'claude-opus-4',
];

export function inferThinkingControl(
  providerDict: Record<string, unknown> | null | undefined,
  modelId: string,
): [ThinkingControl, ThinkingEffort[]] {
  if (providerDict && typeof providerDict === 'object' && !Array.isArray(providerDict)) {
    const pid = strOrEmpty(providerDict.id).trim();
    if (pid === ON_DEVICE_PROVIDER_ID || resolveProtocol(providerDict) === 'onDevice') {
      return ['unsupported', []];
    }
    const saved = findSavedModel(providerDict, modelId);
    if (saved) {
      const savedCtrl = strOrEmpty(saved.thinkingControl).trim();
      if (VALID_THINKING_CONTROLS.has(savedCtrl) && savedCtrl !== 'unknown') {
        return [savedCtrl as ThinkingControl, normalizeEfforts(saved.supportedEfforts)];
      }
    }
  }
  const lower = (modelId ?? '').trim().toLowerCase();
  if (!lower) return ['unsupported', []];
  if (FIXED_ON_THINKING_KEYWORDS.some((token) => lower.includes(token))) return ['fixedOn', []];
  if (EFFORT_LEVELS_THINKING_RE.test(lower)
    || EFFORT_LEVELS_THINKING_KEYWORDS.some((token) => lower.includes(token))) {
    return ['effortLevels', ['low', 'high']];
  }
  if (TOGGLE_THINKING_KEYWORDS.some((token) => lower.includes(token))) return ['toggle', []];
  return ['unsupported', []];
}

export function buildThinkingParams(opts: {
  providerDict?: Record<string, unknown> | null;
  modelId: string;
  mode: string;
  effort?: string;
  thinkingControl?: string | null;
  supportedEfforts?: Iterable<string>;
  thinkingWireStyle?: string | null;
  isKnownPreset?: boolean | null;
  explicitlyUnsupported?: boolean | null;
  protocol?: string | null;
}): Record<string, unknown> {
  const {
    providerDict = null,
    modelId,
    mode,
    effort = 'high',
    thinkingControl = null,
    supportedEfforts: _ignored,
    thinkingWireStyle = null,
    isKnownPreset = null,
    explicitlyUnsupported = null,
    protocol = null,
  } = opts;

  if (mode !== 'off' && mode !== 'on') return {};
  const effProtocol = protocol || (providerDict ? resolveProtocol(providerDict) : 'standardChat');
  if (effProtocol === 'onDevice'
    || (providerDict && strOrEmpty(providerDict.id).trim() === ON_DEVICE_PROVIDER_ID)) {
    return {};
  }

  let control: ThinkingControl;
  if (thinkingControl !== null && thinkingControl !== undefined && thinkingControl !== 'unknown') {
    control = thinkingControl as ThinkingControl;
  } else {
    [control] = inferThinkingControl(providerDict, modelId);
  }
  if (control === 'fixedOn') return {};

  let knownPreset: boolean;
  if (isKnownPreset !== null && isKnownPreset !== undefined) {
    knownPreset = isKnownPreset;
  } else if (providerDict) {
    const tpl = resolveTemplate(
      providerDict.templateId as string | null | undefined,
      providerDict.id as string | null | undefined,
      providerDict.baseUrl as string | null | undefined,
    );
    knownPreset = tpl !== null && !tpl.is_custom;
  } else {
    knownPreset = false;
  }

  let explicitUnsup: boolean;
  if (explicitlyUnsupported !== null && explicitlyUnsupported !== undefined) {
    explicitUnsup = explicitlyUnsupported;
  } else if (providerDict) {
    const saved = findSavedModel(providerDict, modelId);
    explicitUnsup = Boolean(saved && saved.thinkingControl === 'unsupported');
  } else {
    explicitUnsup = false;
  }

  if (control === 'unsupported' && (knownPreset || explicitUnsup)) return {};

  const wireStyle = thinkingWireStyle !== null && thinkingWireStyle !== undefined
    ? thinkingWireStyle
    : thinkingWireStyleFor(providerDict);
  if (wireStyle === 'none') return {};

  const effortWire = effort === 'low' ? 'low' : 'high';
  if (wireStyle === 'thinkingObject') {
    const params: Record<string, unknown> = {
      thinking: { type: mode === 'on' ? 'enabled' : 'disabled' },
    };
    if (mode === 'on' && control === 'effortLevels') params.reasoning_effort = effortWire;
    return params;
  }
  if (wireStyle === 'enableThinkingBool') {
    const params: Record<string, unknown> = { enable_thinking: mode === 'on' };
    if (mode === 'on' && control === 'effortLevels') params.reasoning_effort = effortWire;
    return params;
  }
  if (wireStyle === 'reasoningEffort') {
    if (mode === 'on') return { reasoning_effort: effortWire };
    return { reasoning_effort: 'none' };
  }
  return {};
}

// ── 模型发现标准化 ────────────────────────────────────────────────────────

const UNAVAILABLE_MODEL_STATUSES = new Set<string>([
  'offline', 'deprecated', 'disabled', 'inactive', 'unavailable', 'deleted', 'retired', 'sunset',
]);

const NON_CHAT_MODEL_TYPES = new Set<string>([
  'embedding', 'embeddings', 'rerank', 'reranker', 'moderation', 'image_generation',
  'text-to-image', 'tts', 'text-to-speech', 'video', 'video_generation',
]);

const NON_CHAT_MODEL_RE =
  /(^|[-_/.:])(embedding|embed|bge|rerank|reranker|moderation|cogview|wanx|flux|sdxl|stable[-_]?diffusion|tts|text-to-speech|kolors|cogvideo|video-gen)([-_/.:]|$)|embedding|bge-|rerank|moderation|cogview|wanx|stable-diffusion/i;
const VISION_MODEL_RE =
  /(^|[-_/.])(vl|vision|4v|4\.5v|4\.6v|ocr|omni)([-_/.]|$)|-vl|vl-|vision/i;
const SPEECH_MODEL_RE =
  /(^|[-_/.])(asr|stt|sensevoice|paraformer|cosyvoice|voice|whisper)([-_/.]|$)|sensevoice|paraformer|whisper/i;

function firstNonEmptyStr(candidates: Iterable<unknown>): string {
  for (const value of candidates) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

function isMarkedUnavailable(meta: Record<string, unknown>): boolean {
  const statusVal = strOrEmpty(meta.status || meta.state).trim().toLowerCase();
  if (statusVal && UNAVAILABLE_MODEL_STATUSES.has(statusVal)) return true;
  if (meta.deprecated === true || meta.is_deprecated === true
    || meta.available === false || meta.enabled === false) return true;
  return false;
}

function parseThinkingControlToken(raw: unknown): ThinkingControl | null {
  if (typeof raw !== 'string') return null;
  const token = raw.trim().toLowerCase();
  if (['fixed', 'always', 'required', 'fixedon', 'fixed_on'].includes(token)) return 'fixedOn';
  if (['effortlevels', 'effort_levels', 'efforts'].includes(token)) return 'effortLevels';
  if (['toggle', 'optional', 'enabled', 'supported', 'true'].includes(token)) return 'toggle';
  if (['unsupported', 'disabled', 'false', 'none'].includes(token)) return 'unsupported';
  if (token === 'unknown') return 'unknown';
  return null;
}

export interface DiscoveredModel {
  id: string;
  displayName: string;
  capabilities: string[];
  thinkingControl: ThinkingControl;
  supportedEfforts: ThinkingEffort[];
  verified: boolean;
}

export function normalizeDiscoveredModel(
  rawItem: unknown,
  templateId?: string | null,
  baseUrl = '',
  domesticOnly?: boolean | null,
): DiscoveredModel | null {
  let modelId: string;
  let displayName: string;
  let meta: Record<string, unknown>;
  if (typeof rawItem === 'string') {
    modelId = rawItem.trim();
    if (!modelId) return null;
    displayName = modelId;
    meta = {};
  } else if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
    meta = rawItem as Record<string, unknown>;
    modelId = firstNonEmptyStr([meta.id, meta.model, meta.model_id, meta.name]);
    if (!modelId) return null;
    if (isMarkedUnavailable(meta)) return null;
    displayName = firstNonEmptyStr([meta.display_name, meta.displayName, meta.name, meta.title]) || modelId;
  } else {
    return null;
  }

  if (!isModelAllowed(modelId, displayName, domesticOnly)) return null;

  const rawType = strOrEmpty(meta.type || meta.sub_type).trim().toLowerCase();
  if (NON_CHAT_MODEL_TYPES.has(rawType)) return null;
  const lowerId = modelId.toLowerCase();
  const lowerName = displayName.toLowerCase();
  if (NON_CHAT_MODEL_RE.test(lowerId) || NON_CHAT_MODEL_RE.test(lowerName)) return null;

  let explicitText = false;
  let explicitVision = false;
  let explicitSpeech = false;
  let explicitTools = false;
  let explicitThinking: boolean | null = null;
  let explicitThinkingControl: ThinkingControl | null = null;

  const inspectToken = (token: unknown): void => {
    const t = strOrEmpty(token).trim().toLowerCase();
    if (!t) return;
    if (['text', 'chat', 'completion'].includes(t)) explicitText = true;
    else if (t.includes('vision') || ['image', 'image_input', 'multimodal'].includes(t)) explicitVision = true;
    else if (t.includes('speech') || t.includes('audio') || ['asr', 'stt', 'transcription'].includes(t)) explicitSpeech = true;
    else if (t.includes('tool') || t.includes('function') || t === 'chattools') explicitTools = true;
    else if (t.includes('think') || t.includes('reason')) explicitThinking = true;
  };

  const rawCaps = meta.capabilities;
  if (Array.isArray(rawCaps)) {
    for (const cap of rawCaps) {
      if (typeof cap === 'string') inspectToken(cap);
    }
  } else if (rawCaps && typeof rawCaps === 'object') {
    for (const [key, val] of Object.entries(rawCaps as Record<string, unknown>)) {
      const k = String(key).toLowerCase();
      if (val === true) inspectToken(k);
      else if (val === false && (k.includes('think') || k.includes('reason'))) explicitThinking = false;
    }
  }

  const rawModalities = meta.modalities || meta.input_modalities;
  if (Array.isArray(rawModalities)) {
    for (const mod of rawModalities) {
      if (typeof mod === 'string') inspectToken(mod);
    }
  }

  if (rawType) inspectToken(rawType);

  if (meta.supports_vision === true) explicitVision = true;
  if (meta.supports_function_calling === true || meta.supports_tools === true) explicitTools = true;
  if (meta.supports_audio === true) explicitSpeech = true;

  let parsedEfforts: ThinkingEffort[] = [];
  for (const effortKey of ['supported_reasoning_efforts', 'reasoning_efforts', 'thinking_efforts', 'supportedEfforts']) {
    const candidateEfforts = normalizeEfforts(meta[effortKey]);
    if (candidateEfforts.length) {
      parsedEfforts = candidateEfforts;
      break;
    }
  }

  const rawCtrlField = meta.thinking_control || meta.thinkingControl;
  const parsedCtrl = parseThinkingControlToken(rawCtrlField);
  if (parsedCtrl !== null && parsedCtrl !== 'unknown') explicitThinkingControl = parsedCtrl;

  for (const rawThinkingKey of ['thinking', 'supports_thinking', 'support_thinking', 'reasoning']) {
    if (!(rawThinkingKey in meta)) continue;
    const rawThinking = meta[rawThinkingKey];
    if (typeof rawThinking === 'boolean') {
      explicitThinking = rawThinking;
    } else if (typeof rawThinking === 'string') {
      const tokenCtrl = parseThinkingControlToken(rawThinking);
      if (tokenCtrl === 'fixedOn') {
        explicitThinking = true;
        explicitThinkingControl = explicitThinkingControl || 'fixedOn';
      } else if (tokenCtrl === 'toggle' || tokenCtrl === 'effortLevels') {
        explicitThinking = true;
        if (tokenCtrl === 'effortLevels') {
          explicitThinkingControl = explicitThinkingControl || 'effortLevels';
        }
      } else if (tokenCtrl === 'unsupported') {
        explicitThinking = false;
      }
    } else if (rawThinking && typeof rawThinking === 'object' && !Array.isArray(rawThinking)) {
      const rt = rawThinking as Record<string, unknown>;
      if (!parsedEfforts.length) {
        for (const nestedKey of ['efforts', 'supported_efforts', 'reasoning_efforts']) {
          const nestedEfforts = normalizeEfforts(rt[nestedKey]);
          if (nestedEfforts.length) {
            parsedEfforts = nestedEfforts;
            break;
          }
        }
      }
      const supportedFlag = rt.supported;
      const modeCtrl = parseThinkingControlToken(rt.mode || rt.type);
      if (modeCtrl === 'fixedOn') {
        explicitThinking = true;
        explicitThinkingControl = explicitThinkingControl || 'fixedOn';
      } else if (supportedFlag === true || modeCtrl === 'toggle' || modeCtrl === 'effortLevels') {
        explicitThinking = true;
        if (modeCtrl === 'effortLevels') {
          explicitThinkingControl = explicitThinkingControl || 'effortLevels';
        }
      } else if (supportedFlag === false || modeCtrl === 'unsupported') {
        explicitThinking = false;
      }
    }
  }

  const isVision = explicitVision
    || VISION_MODEL_RE.test(lowerId)
    || VISION_MODEL_RE.test(lowerName);
  const isSpeech = explicitSpeech
    || SPEECH_MODEL_RE.test(lowerId)
    || SPEECH_MODEL_RE.test(lowerName);

  const caps = new Set<string>();
  if (isVision) caps.add('vision');
  if (isSpeech) caps.add('speech');
  if (explicitTools) {
    caps.add('chatTools');
    caps.add('text');
  }
  if (explicitText || (!isVision && !isSpeech)) caps.add('text');

  const providerStub: Record<string, unknown> = { templateId: templateId ?? null, baseUrl };
  let [thinkingControl, inferredEfforts] = inferThinkingControl(providerStub, modelId);
  let supportedEfforts: ThinkingEffort[] = [...inferredEfforts];

  if (parsedEfforts.length) {
    thinkingControl = 'effortLevels';
    supportedEfforts = parsedEfforts;
  } else if (explicitThinkingControl !== null) {
    thinkingControl = explicitThinkingControl;
  } else if (explicitThinking === true && thinkingControl === 'unsupported') {
    thinkingControl = 'toggle';
  } else if (explicitThinking === false) {
    thinkingControl = 'unsupported';
  }

  if (thinkingControl === 'toggle' || thinkingControl === 'effortLevels' || thinkingControl === 'fixedOn') {
    caps.add('thinking');
  }

  const orderedCaps = CAPABILITY_ORDER.filter((c) => caps.has(c));
  return {
    id: modelId,
    displayName,
    capabilities: [...orderedCaps],
    thinkingControl,
    supportedEfforts: [...supportedEfforts],
    verified: false,
  };
}
