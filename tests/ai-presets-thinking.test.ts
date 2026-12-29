import { afterEach, describe, expect, it } from 'vitest';
import {
  ALL_PRESET_TEMPLATES,
  ALL_PROVIDER_TEMPLATES,
  CUSTOM_TEMPLATE,
  DOMESTIC_PRESET_TEMPLATES,
  INTERNATIONAL_PRESET_TEMPLATES,
  buildThinkingParams,
  containsDisallowedBrand,
  firstSavedModelForKind,
  getVisiblePresetTemplates,
  inferThinkingControl,
  isDisallowedEndpoint,
  isModelAllowed,
  isProviderUnavailable,
  normalizeDiscoveredModel,
  providerHasModelForKind,
  resolveModelForKind,
  resolveProtocol,
  resolveTemplate,
  sanitizeErrorMessage,
  setAiDomesticOnly,
  thinkingWireStyleFor,
  validateProviderBaseUrl,
} from '../src/services/ai/presets';
import {
  NoChatProviderError,
  NoVisionProviderError,
  resolveChatProvider,
  resolveProviderByKind,
  resolveTextProvider,
  resolveVisionProvider,
} from '../src/services/ai/provider-client';

afterEach(() => setAiDomesticOnly(false));

describe('AI 预设目录与合规/思考辅助（对齐上游 #191）', () => {
  it('目录为 6 国内 + 5 国际 + custom，区域开关可过滤', () => {
    expect(DOMESTIC_PRESET_TEMPLATES.map((t) => t.id)).toEqual([
      'deepseek', 'aliyun_bailian', 'siliconflow', 'zhipu_glm', 'kimi', 'volcengine_ark',
    ]);
    expect(INTERNATIONAL_PRESET_TEMPLATES.map((t) => t.id)).toEqual([
      'openai', 'gemini', 'openrouter', 'xai', 'groq',
    ]);
    expect(ALL_PRESET_TEMPLATES).toHaveLength(11);
    expect(CUSTOM_TEMPLATE.is_custom).toBe(true);
    expect(Object.keys(ALL_PROVIDER_TEMPLATES).sort()).toEqual(
      [...ALL_PRESET_TEMPLATES.map((t) => t.id), 'custom'].sort(),
    );
    for (const removed of ['anthropic', 'baidu_qianfan', 'tencent_hunyuan', 'xfyun_spark']) {
      expect(ALL_PROVIDER_TEMPLATES[removed]).toBeUndefined();
    }
    expect(getVisiblePresetTemplates().map((t) => t.id)).toEqual(ALL_PRESET_TEMPLATES.map((t) => t.id));
    expect(getVisiblePresetTemplates(true).map((t) => t.id)).toEqual(
      DOMESTIC_PRESET_TEMPLATES.map((t) => t.id),
    );
    expect(ALL_PROVIDER_TEMPLATES.deepseek.base_url).toBe('https://api.deepseek.com');
    expect(ALL_PROVIDER_TEMPLATES.zhipu_glm.protocol).toBe('zhipu');
    expect(ALL_PROVIDER_TEMPLATES.volcengine_ark.discovery_style).toBe('endpointIdOrModels');
    expect(ALL_PROVIDER_TEMPLATES.openai.thinking_wire_style).toBe('reasoningEffort');
  });

  it('resolveTemplate / wire style 按域名推导且不误判 x.ai 后缀', () => {
    const cases: Array<[string, string, string]> = [
      ['https://api.deepseek.com', 'deepseek', 'thinkingObject'],
      ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'aliyun_bailian', 'enableThinkingBool'],
      ['https://api.siliconflow.cn/v1', 'siliconflow', 'enableThinkingBool'],
      ['https://open.bigmodel.cn/api/paas/v4', 'zhipu_glm', 'thinkingObject'],
      ['https://api.moonshot.cn/v1', 'kimi', 'thinkingObject'],
      ['https://ark.cn-beijing.volces.com/api/v3', 'volcengine_ark', 'thinkingObject'],
      ['https://api.openai.com/v1', 'openai', 'reasoningEffort'],
      ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini', 'reasoningEffort'],
      ['https://openrouter.ai/api/v1', 'openrouter', 'reasoningEffort'],
      ['https://api.x.ai/v1', 'xai', 'reasoningEffort'],
      ['https://api.groq.com/openai/v1', 'groq', 'reasoningEffort'],
    ];
    for (const [url, id, wire] of cases) {
      expect(resolveTemplate(undefined, undefined, url)?.id).toBe(id);
      expect(thinkingWireStyleFor({ baseUrl: url })).toBe(wire);
    }
    expect(resolveTemplate(undefined, undefined, 'https://api.max.ai/v1')).toBeNull();
    expect(resolveProtocol({ id: 'legacy', baseUrl: 'https://qianfan.baidubce.com/v2' })).toBe('standardChat');
    expect(thinkingWireStyleFor({ id: 'legacy', baseUrl: 'https://qianfan.baidubce.com/v2' })).toBe('enableThinkingBool');
  });

  it('国内合规默认放行国际品牌，开启后过滤模型/端点/错误文案', () => {
    for (const model of ['deepseek-chat', 'qwen-plus', 'gpt-4o-mini', 'claude-sonnet-4-5', 'gemini-2.5-flash', 'grok-3-mini']) {
      expect(isModelAllowed(model)).toBe(true);
    }
    expect(isDisallowedEndpoint('https://api.openai.com/v1')).toBe(false);
    expect(isProviderUnavailable({ id: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBe(false);
    expect(containsDisallowedBrand('OpenAI')).toBe(false);

    setAiDomesticOnly(true);
    expect(isModelAllowed('deepseek-chat')).toBe(true);
    for (const blocked of ['gpt-4o', 'gpt-oss-120b', 'whisper-1', 'claude-sonnet-4-5', 'gemini-2.5-flash', 'grok-3-mini', 'xai/model-1', 'groq/llama3']) {
      expect(isModelAllowed(blocked)).toBe(false);
    }
    expect(isModelAllowed('safe', 'OpenAI Mirror')).toBe(false);
    for (const url of [
      'https://api.openai.com/v1',
      'https://sub.openai.com/v1',
      'https://api.anthropic.com/v1',
      'https://openrouter.ai/api/v1',
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'https://api.x.ai/v1',
      'https://api.groq.com/openai/v1',
    ]) {
      expect(isDisallowedEndpoint(url)).toBe(true);
    }
    expect(isDisallowedEndpoint('https://api.deepseek.com')).toBe(false);
    expect(isDisallowedEndpoint('https://api.max.ai/v1')).toBe(false);
    expect(isProviderUnavailable({ id: 'openai', baseUrl: 'https://proxy.example.cn/v1' })).toBe(true);
    expect(isProviderUnavailable({ id: 'p1', baseUrl: 'https://x.cn/v1', savedModels: [{ id: 'gpt-4.1-mini' }] })).toBe(true);
    expect(isProviderUnavailable({ id: 'beecount_on_device', baseUrl: '' })).toBe(false);
    const sanitized = sanitizeErrorMessage(
      'Failed calling https://generativelanguage.googleapis.com api.openai.com api.x.ai api.groq.com for gpt-4o / Claude / Gemini / Grok',
    );
    expect(sanitized).not.toMatch(/openai|anthropic|claude|gemini|grok|groq/i);
    expect(isModelAllowed('gpt-4o', '', false)).toBe(true);
    expect(isDisallowedEndpoint('https://api.openai.com/v1', false)).toBe(false);
  });

  it('思考控制推导与 buildThinkingParams 矩阵', () => {
    expect(inferThinkingControl(null, 'deepseek-reasoner')).toEqual(['fixedOn', []]);
    expect(inferThinkingControl(null, 'o4-mini')).toEqual(['effortLevels', ['low', 'high']]);
    expect(inferThinkingControl(null, 'o4-mini')).toEqual(['effortLevels', ['low', 'high']]);
    for (const m of ['Qwen/Qwen3-8B', 'qwen-plus', 'deepseek-chat', 'glm-4.6', 'kimi-k2.5', 'gemini-2.5-flash']) {
      expect(inferThinkingControl(null, m)).toEqual(['toggle', []]);
    }
    for (const m of ['glm-4-flash', 'gpt-4o-mini', 'llama-3.3-70b-versatile']) {
      expect(inferThinkingControl(null, m)).toEqual(['unsupported', []]);
    }
    const provider = {
      id: 'custom_p',
      savedModels: [
        { id: 'my-effort', thinkingControl: 'effortLevels', supportedEfforts: ['low', 'high', 'max'] },
        { id: 'qwen-plus', thinkingControl: 'unsupported' },
      ],
    };
    expect(inferThinkingControl(provider, 'my-effort')).toEqual(['effortLevels', ['low', 'high', 'max']]);
    expect(inferThinkingControl(provider, 'qwen-plus')).toEqual(['unsupported', []]);
    expect(inferThinkingControl({ id: 'beecount_on_device' }, 'deepseek-chat')).toEqual(['unsupported', []]);

    const ds = { id: 'deepseek', templateId: 'deepseek', baseUrl: 'https://api.deepseek.com' };
    const qwen = { id: 'aliyun_bailian', templateId: 'aliyun_bailian', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
    const openai = { id: 'openai', templateId: 'openai', baseUrl: 'https://api.openai.com/v1' };
    const custom = { id: 'custom_1', templateId: 'custom', baseUrl: 'https://selfhosted.example.cn/v1' };

    expect(buildThinkingParams({ providerDict: ds, modelId: 'deepseek-chat', mode: 'followModel' })).toEqual({});
    expect(buildThinkingParams({ providerDict: ds, modelId: 'deepseek-reasoner', mode: 'off' })).toEqual({});
    expect(buildThinkingParams({ providerDict: qwen, modelId: 'qwen-turbo', mode: 'off' })).toEqual({});
    expect(buildThinkingParams({ providerDict: custom, modelId: 'my-llm', mode: 'off' })).toEqual({ enable_thinking: false });
    expect(buildThinkingParams({
      providerDict: { ...custom, savedModels: [{ id: 'my-llm', thinkingControl: 'unsupported' }] },
      modelId: 'my-llm', mode: 'off',
    })).toEqual({});
    expect(buildThinkingParams({ providerDict: ds, modelId: 'deepseek-chat', mode: 'off' })).toEqual({ thinking: { type: 'disabled' } });
    expect(buildThinkingParams({ providerDict: ds, modelId: 'deepseek-chat', mode: 'on' })).toEqual({ thinking: { type: 'enabled' } });
    expect(buildThinkingParams({
      providerDict: ds, modelId: 'deepseek-chat', mode: 'on', effort: 'low',
      thinkingControl: 'effortLevels', supportedEfforts: ['low', 'high', 'max'],
    })).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'low' });
    expect(buildThinkingParams({
      providerDict: ds, modelId: 'deepseek-chat', mode: 'on', effort: 'max',
      thinkingControl: 'effortLevels',
    })).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
    expect(buildThinkingParams({ providerDict: qwen, modelId: 'qwen-plus', mode: 'on' })).toEqual({ enable_thinking: true });
    expect(buildThinkingParams({
      providerDict: openai, modelId: 'o4-mini', mode: 'on', effort: 'low',
    })).toEqual({ reasoning_effort: 'low' });
    expect(buildThinkingParams({ providerDict: openai, modelId: 'o4-mini', mode: 'off' })).toEqual({ reasoning_effort: 'none' });
    expect(buildThinkingParams({ providerDict: openai, modelId: 'gpt-4o-mini', mode: 'on' })).toEqual({});
    expect(buildThinkingParams({ providerDict: openai, modelId: 'deepseek-reasoner', mode: 'off' })).toEqual({});
    expect(buildThinkingParams({
      providerDict: custom, modelId: 'my-model', mode: 'on', thinkingControl: 'toggle', thinkingWireStyle: 'none',
    })).toEqual({});
  });

  it('normalizeDiscoveredModel 过滤非聊天并解析 effort/capabilities', () => {
    const item = normalizeDiscoveredModel(
      {
        id: 'qwen3-32b',
        display_name: 'Qwen3 32B',
        capabilities: { tools: true },
        thinking_efforts: ['low', 'high'],
      },
      'aliyun_bailian',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    expect(item).toEqual({
      id: 'qwen3-32b',
      displayName: 'Qwen3 32B',
      capabilities: ['text', 'chatTools', 'thinking'],
      thinkingControl: 'effortLevels',
      supportedEfforts: ['low', 'high'],
      verified: false,
    });
    expect(normalizeDiscoveredModel({ id: 'text-embedding-v3' })).toBeNull();
    expect(normalizeDiscoveredModel({ id: 'old-model', status: 'deprecated' })).toBeNull();
    expect(normalizeDiscoveredModel({ id: 'qwen-vl-plus' })?.capabilities).toContain('vision');
    expect(normalizeDiscoveredModel({ id: 'FunAudioLLM/SenseVoiceSmall' })?.capabilities).toContain('speech');
  });

  it('四场景 provider 解析、回退与国内合规拒绝', () => {
    const cfg = {
      providers: [
        {
          id: 'ds',
          name: 'DeepSeek',
          templateId: 'deepseek',
          apiKey: 'sk-ds',
          baseUrl: 'https://api.deepseek.com',
          textModel: 'deepseek-chat',
          savedModels: [
            { id: 'deepseek-chat', displayName: 'DeepSeek Chat', capabilities: ['text', 'chatTools', 'thinking'], thinkingControl: 'effortLevels', supportedEfforts: ['low', 'high'] },
          ],
        },
        {
          id: 'sf',
          name: '硅基流动',
          templateId: 'siliconflow',
          apiKey: 'sk-sf',
          baseUrl: 'https://api.siliconflow.cn/v1',
          savedModels: [
            { id: 'Qwen/Qwen3-8B', capabilities: ['text', 'chatTools', 'thinking'] },
            { id: 'Qwen/Qwen2.5-VL-7B-Instruct', capabilities: ['vision'] },
            { id: 'FunAudioLLM/SenseVoiceSmall', capabilities: ['speech'] },
          ],
        },
      ],
      binding: {
        chatProviderId: 'ds', chatModelId: 'deepseek-chat',
        textProviderId: 'sf', textModelId: 'Qwen/Qwen3-8B',
        visionProviderId: 'sf', visionModelId: 'Qwen/Qwen2.5-VL-7B-Instruct',
        speechProviderId: 'sf',
      },
      thinking: { thinkingMode: 'on', thinkingEffort: 'low', bookkeepingThinkingMode: 'off' },
    };
    const json = JSON.stringify(cfg);
    const chat = resolveChatProvider(json);
    expect(chat.provider_id).toBe('ds');
    expect(chat.model).toBe('deepseek-chat');
    expect(chat.thinking_wire_style).toBe('thinkingObject');
    expect(chat.thinking_control).toBe('effortLevels');
    expect(chat.thinking_mode).toBe('on');
    expect(chat.thinking_effort).toBe('low');
    const text = resolveTextProvider(json);
    expect(text.provider_id).toBe('sf');
    expect(text.model).toBe('Qwen/Qwen3-8B');
    expect(text.thinking_mode).toBe('off');
    const vision = resolveVisionProvider(json);
    expect(vision.model).toBe('Qwen/Qwen2.5-VL-7B-Instruct');
    expect(vision.thinking_mode).toBe('off');
    expect(resolveProviderByKind(json, 'speech').model).toBe('FunAudioLLM/SenseVoiceSmall');

    const fallbackJson = JSON.stringify({
      providers: [{ id: 'sf', apiKey: 'sk', baseUrl: 'https://api.siliconflow.cn/v1', savedModels: [{ id: 'Qwen/Qwen3-8B', capabilities: ['text'] }] }],
      binding: { textProviderId: 'sf', textModelId: 'Qwen/Qwen3-8B' },
    });
    expect(resolveChatProvider(fallbackJson).model).toBe('Qwen/Qwen3-8B');
    expect(resolveChatProvider(fallbackJson).thinking_mode).toBe('followModel');
    expect(resolveTextProvider(fallbackJson).thinking_mode).toBe('off');

    const onDevice = JSON.stringify({
      providers: [{ id: 'beecount_on_device', protocol: 'onDevice', textModel: 'local' }],
      binding: { chatProviderId: 'beecount_on_device', visionProviderId: 'beecount_on_device' },
    });
    expect(() => resolveChatProvider(onDevice)).toThrow(NoChatProviderError);
    expect(() => resolveVisionProvider(onDevice)).toThrow(NoVisionProviderError);

    const intl = JSON.stringify({
      providers: [{ id: 'openai', templateId: 'openai', apiKey: 'sk', baseUrl: 'https://api.openai.com/v1', textModel: 'gpt-4o-mini', visionModel: 'gpt-4o-mini' }],
      binding: { textProviderId: 'openai', visionProviderId: 'openai' },
    });
    expect(resolveTextProvider(intl).thinking_wire_style).toBe('reasoningEffort');
    setAiDomesticOnly(true);
    expect(() => resolveTextProvider(intl)).toThrow(NoChatProviderError);
    expect(() => resolveVisionProvider(intl)).toThrow(NoVisionProviderError);
  });

  it('失效绑定模型回退与 legacy 兼容', () => {
    const provider = {
      id: 'ds', apiKey: 'sk', baseUrl: 'https://api.deepseek.com', textModel: 'deepseek-chat',
      savedModels: [
        { id: 'deepseek-chat', capabilities: ['text', 'chatTools', 'thinking'] },
        { id: 'qwen-vl-plus', capabilities: ['vision'] },
      ],
    };
    expect(providerHasModelForKind(provider, 'deepseek-chat', 'chat')).toBe(true);
    expect(providerHasModelForKind(provider, 'deepseek-reasoner', 'chat')).toBe(false);
    expect(providerHasModelForKind(provider, 'qwen-vl-plus', 'text')).toBe(false);
    expect(providerHasModelForKind(provider, 'qwen-vl-plus', 'vision')).toBe(true);
    expect(resolveModelForKind(provider, 'chat', 'deepseek-reasoner')).toBe('deepseek-chat');
    expect(resolveModelForKind(provider, 'text', 'qwen-vl-plus')).toBe('deepseek-chat');
    expect(resolveModelForKind(provider, 'vision', 'deleted-vl')).toBe('qwen-vl-plus');
    expect(resolveModelForKind(provider, 'speech', 'deleted-asr')).toBe('');
    expect(firstSavedModelForKind(provider, 'vision')).toBe('qwen-vl-plus');

    const legacy = JSON.stringify({
      providers: [{ id: 'zhipu_glm', apiKey: 'sk', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', textModel: 'glm-4-flash' }],
      binding: { chatProviderId: 'zhipu_glm', chatModelId: 'deleted-glm' },
    });
    expect(resolveChatProvider(legacy).model).toBe('glm-4-flash');
    const bindingOnly = JSON.stringify({
      providers: [{ id: 'custom_p', apiKey: 'sk', baseUrl: 'https://selfhosted.example.cn/v1' }],
      binding: { chatProviderId: 'custom_p', chatModelId: 'custom-model-v1' },
    });
    expect(resolveChatProvider(bindingOnly).model).toBe('custom-model-v1');
  });

  it('validateProviderBaseUrl 允许本地/LAN，拦截注入与元数据 SSRF', () => {
    for (const good of [
      'https://api.deepseek.com',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'http://127.0.0.1:11434/v1',
      'http://localhost:8080/v1',
      'http://[::1]:11434/v1',
      'http://192.168.1.50:8000/v1',
      'http://10.0.0.8:8000/v1',
      'http://172.16.0.9:8000/v1',
    ]) {
      expect(validateProviderBaseUrl(good)[0], good).toBe(true);
    }
    for (const bad of [
      '',
      'ftp://example.com/v1',
      'https://example.com/v1?x=1',
      'https://example.com/v1?',
      'https://example.com/v1#frag',
      'https://example.com/v1;param=1',
      'https://user:pass@example.com/v1',
      'https://@example.com/v1',
      'http://169.254.169.254/latest/meta-data',
      'http://169.254.0.1/v1',
      'http://100.100.100.200/latest/meta-data',
      'http://[fd00:ec2::254]/latest/meta-data',
      'http://[fe80::1]/v1',
      'http://0.0.0.0:8000/v1',
      'http://[::]:8000/v1',
      'http://[::ffff:169.254.169.254]/v1',
      'http://metadata.google.internal/computeMetadata/v1',
    ]) {
      expect(validateProviderBaseUrl(bad)[0], bad).toBe(false);
    }
  });
});
