import type {
  CompatMatrix,
  ModelCatalogEntry,
  ProviderId,
  ProviderRouteConfig,
  ReasoningEffort,
} from './types.js';

export const DEFAULT_COMPAT: CompatMatrix = {
  supportsDeveloperRole: false,
  thinkingFormat: 'reasoning_content',
  maxTokensField: 'max_tokens',
  supportsStrictMode: false,
  supportsPromptCache: true,
};

export interface RemoteModelLimitMetadata {
  context_window?: number;
  context_length?: number;
  max_context_length?: number;
  max_model_len?: number;
  max_output_tokens?: number;
  max_completion_tokens?: number;
  max_tokens?: number;
}

/**
 * Round-5 Max-Out Capability Policy:
 * Infers the maximum supported Context Window & Max Output Tokens for any known third-party
 * or custom model so users get uncapped engineering throughput out of the box.
 */
export function inferMaxModelCapabilities(
  modelId: string,
  remote?: RemoteModelLimitMetadata
): { contextWindow: number; maxOutputTokens: number; supportsVision: boolean; supportsVideo: boolean } {
  const lower = (modelId || '').toLowerCase();
  const remoteCtx =
    remote?.context_window ??
    remote?.context_length ??
    remote?.max_context_length ??
    remote?.max_model_len;
  const remoteOut =
    remote?.max_output_tokens ??
    remote?.max_completion_tokens ??
    remote?.max_tokens;

  let contextWindow = 262_144;
  let maxOutputTokens = 65_536;

  if (/gemini[-_\s]?(2\.5|3|2\.0)/.test(lower)) {
    contextWindow = 1_048_576;
    maxOutputTokens = 65_536;
  } else if (/gpt-5/.test(lower)) {
    contextWindow = 1_048_576;
    maxOutputTokens = 128_000;
  } else if (/gpt-4\.1/.test(lower)) {
    contextWindow = 1_047_576;
    maxOutputTokens = 32_768;
  } else if (/(^|\/)(o1|o3|o4)([-._]|$)/.test(lower)) {
    contextWindow = 200_000;
    maxOutputTokens = 100_000;
  } else if (/claude[-_\s]?(opus|sonnet|haiku)?[-_\s]?(4|3[.-]7)/.test(lower) || /claude-4/.test(lower)) {
    contextWindow = 200_000;
    maxOutputTokens = 64_000;
  } else if (/qwen3[-_]?coder|qwen[-_]?coder/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/qwen3|qwq|qwen-max|qwen-plus/.test(lower)) {
    contextWindow = 262_144;
    maxOutputTokens = 65_536;
  } else if (/deepseek/.test(lower)) {
    contextWindow = 131_072;
    maxOutputTokens = 65_536;
  } else if (/glm[-_\s]?(4\.5|4\.6|5|z1)|glm/.test(lower)) {
    contextWindow = 200_000;
    maxOutputTokens = 98_304;
  } else if (/kimi|moonshot/.test(lower)) {
    contextWindow = 262_144;
    maxOutputTokens = 65_536;
  } else if (/minimax/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/grok[-_\s]?(3|4)/.test(lower)) {
    contextWindow = 256_000;
    maxOutputTokens = 65_536;
  } else if (/doubao|seed/.test(lower)) {
    contextWindow = 256_000;
    maxOutputTokens = 65_536;
  }

  if (typeof remoteCtx === 'number' && Number.isFinite(remoteCtx) && remoteCtx > 0) {
    contextWindow = Math.max(contextWindow, Math.round(remoteCtx));
  }
  if (typeof remoteOut === 'number' && Number.isFinite(remoteOut) && remoteOut > 0) {
    maxOutputTokens = Math.max(maxOutputTokens, Math.round(remoteOut));
  }

  const supportsVision = /vision|vl|4o|4\.1|4\.5|gpt-5|claude|gemini|o3|o4|glm-4\.5|glm-4\.6|glm-5|grok/.test(lower);
  const supportsVideo = /gemini[-_\s]?(2|3|1\.5)|qwen[23]?\.?5?[-_]?vl|qwen[-_]?omni|glm[-_]?4\.?[56]?v|doubao[-_]?.*vision/.test(lower);
  return { contextWindow, maxOutputTokens, supportsVision, supportsVideo };
}

export const BUILTIN_PROVIDERS: ProviderRouteConfig[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    enabled: true,
    compat: {
      supportsDeveloperRole: false,
      thinkingFormat: 'reasoning_content',
      maxTokensField: 'max_tokens',
      supportsStrictMode: false,
      supportsPromptCache: true,
    },
    models: [
      {
        id: 'deepseek-reasoner',
        name: 'DeepSeek-R1',
        providerId: 'deepseek',
        badge: '128K',
        contextWindow: 131_072,
        maxOutputTokens: 65_536,
        supportsVision: false,
        supportsTools: true,
        reasoningEfforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        effortWireMap: {
          low: { field: 'reasoning_effort', value: 'low' },
          high: { field: 'reasoning_effort', value: 'high' },
          max: { field: 'reasoning_effort', value: 'max' },
        },
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek-V3.2',
        providerId: 'deepseek',
        badge: 'V3.2',
        contextWindow: 131_072,
        maxOutputTokens: 65_536,
        supportsVision: false,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high'],
        defaultEffort: 'low',
        effortWireMap: {
          off: { enabled: false },
          low: { extraBody: { thinking: { type: 'enabled' } } },
          high: { extraBody: { thinking: { type: 'enabled', budget_tokens: 32_768 } } },
        },
      },
    ],
  },
  {
    id: 'qwen',
    label: 'Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    protocol: 'openai',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    enabled: true,
    compat: {
      supportsDeveloperRole: false,
      thinkingFormat: 'reasoning_content',
      maxTokensField: 'max_tokens',
      supportsStrictMode: false,
      supportsPromptCache: true,
    },
    models: [
      {
        id: 'qwen3-coder-plus',
        name: 'Qwen3-Coder-Plus',
        providerId: 'qwen',
        badge: '1M',
        contextWindow: 1_000_000,
        maxOutputTokens: 65_536,
        supportsVision: false,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        effortWireMap: {
          off: { extraBody: { enable_thinking: false } },
          low: { extraBody: { enable_thinking: true, thinking_budget: 4096 } },
          medium: { extraBody: { enable_thinking: true, thinking_budget: 12288 } },
          high: { extraBody: { enable_thinking: true, thinking_budget: 24576 } },
          xhigh: { extraBody: { enable_thinking: true, thinking_budget: 38912 } },
        },
      },
      {
        id: 'qwen3-235b-a22b',
        name: 'Qwen3-235B',
        providerId: 'qwen',
        badge: 'MoE',
        contextWindow: 262_144,
        maxOutputTokens: 65_536,
        supportsVision: true,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'high',
        effortWireMap: {
          off: { extraBody: { enable_thinking: false } },
          low: { extraBody: { enable_thinking: true, thinking_budget: 4096 } },
          high: { extraBody: { enable_thinking: true, thinking_budget: 24576 } },
          max: { extraBody: { enable_thinking: true, thinking_budget: 38912 } },
        },
      },
    ],
  },
  {
    id: 'glm',
    label: 'GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    protocol: 'openai',
    apiKeyEnv: 'ZHIPU_API_KEY',
    enabled: true,
    compat: {
      supportsDeveloperRole: false,
      thinkingFormat: 'reasoning_content',
      maxTokensField: 'max_tokens',
      supportsStrictMode: false,
      supportsPromptCache: true,
    },
    models: [
      {
        id: 'glm-4.5',
        name: 'GLM-4.5',
        providerId: 'glm',
        badge: '200K',
        contextWindow: 200_000,
        maxOutputTokens: 98_304,
        supportsVision: true,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'high',
        effortWireMap: {
          off: { extraBody: { thinking: { type: 'disabled' } } },
          low: { extraBody: { thinking: { type: 'enabled' } } },
          high: { extraBody: { thinking: { type: 'enabled' } } },
          max: { extraBody: { thinking: { type: 'enabled' } } },
        },
      },
      {
        id: 'glm-z1-air',
        name: 'GLM-Z1-Air',
        providerId: 'glm',
        badge: 'Z1',
        contextWindow: 200_000,
        maxOutputTokens: 98_304,
        supportsVision: false,
        supportsTools: true,
        reasoningEfforts: ['low', 'high'],
        defaultEffort: 'high',
        effortWireMap: {
          low: { field: 'reasoning_effort', value: 'low' },
          high: { field: 'reasoning_effort', value: 'high' },
        },
      },
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    protocol: 'openai',
    apiKeyEnv: 'OPENAI_API_KEY',
    enabled: true,
    compat: {
      supportsDeveloperRole: true,
      thinkingFormat: 'openai_reasoning',
      maxTokensField: 'max_completion_tokens',
      supportsStrictMode: true,
      supportsPromptCache: true,
    },
    models: [
      {
        id: 'o3',
        name: 'o3',
        providerId: 'openai',
        badge: '200K',
        contextWindow: 200_000,
        maxOutputTokens: 100_000,
        supportsVision: true,
        supportsTools: true,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        effortWireMap: {
          low: { field: 'reasoning_effort', value: 'low' },
          medium: { field: 'reasoning_effort', value: 'medium' },
          high: { field: 'reasoning_effort', value: 'high' },
          xhigh: { field: 'reasoning_effort', value: 'xhigh' },
        },
      },
      {
        id: 'gpt-4.1',
        name: 'GPT-4.1',
        providerId: 'openai',
        badge: '1M',
        contextWindow: 1_047_576,
        maxOutputTokens: 32_768,
        supportsVision: true,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high'],
        defaultEffort: 'low',
        effortWireMap: {
          off: { enabled: false },
          low: { field: 'reasoning_effort', value: 'low' },
          high: { field: 'reasoning_effort', value: 'high' },
        },
      },
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    protocol: 'anthropic',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    enabled: true,
    compat: {
      supportsDeveloperRole: false,
      thinkingFormat: 'anthropic_thinking',
      maxTokensField: 'max_tokens',
      supportsStrictMode: true,
      supportsPromptCache: true,
    },
    models: [
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        providerId: 'anthropic',
        badge: '200K',
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
        supportsVision: true,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'high',
        effortWireMap: {
          off: { enabled: false },
          low: { budgetTokens: 6144 },
          high: { budgetTokens: 32768 },
          max: { budgetTokens: 65536 },
        },
      },
    ],
  },
  {
    id: 'custom',
    label: 'Custom Gateway',
    baseUrl: 'http://127.0.0.1:11434/v1',
    protocol: 'openai',
    apiKeyEnv: 'CUSTOM_GATEWAY_API_KEY',
    enabled: true,
    compat: {
      supportsDeveloperRole: false,
      thinkingFormat: 'reasoning_content',
      maxTokensField: 'max_tokens',
      supportsStrictMode: false,
      supportsPromptCache: false,
    },
    models: [
      {
        id: 'custom-model',
        name: 'Custom OpenAI-Compatible',
        providerId: 'custom',
        badge: 'API',
        contextWindow: 262_144,
        maxOutputTokens: 65_536,
        supportsVision: true,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'high',
        effortWireMap: {
          off: { enabled: false },
          low: { field: 'reasoning_effort', value: 'low' },
          high: { field: 'reasoning_effort', value: 'high' },
          max: { field: 'reasoning_effort', value: 'max' },
        },
      },
    ],
  },
];

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};

/**
 * Resolves compat flags using strict cascade: model -> route -> catalog default.
 */
export function resolveCompat(
  model: ModelCatalogEntry | undefined,
  route: ProviderRouteConfig | undefined
): CompatMatrix {
  return {
    ...DEFAULT_COMPAT,
    ...(route?.compat ?? {}),
    ...(model?.compat ?? {}),
  };
}

export class ProviderCatalog {
  private readonly providers = new Map<ProviderId, ProviderRouteConfig>();

  constructor(initial?: ProviderRouteConfig[]) {
    for (const p of initial ?? BUILTIN_PROVIDERS) {
      this.providers.set(p.id, structuredClone(p));
    }
  }

  listConfigurableProviders(): ProviderRouteConfig[] {
    return Array.from(this.providers.values()).map((p) => structuredClone(p));
  }

  getProvider(id: ProviderId): ProviderRouteConfig | undefined {
    const p = this.providers.get(id);
    return p ? structuredClone(p) : undefined;
  }

  getModel(providerId: ProviderId, modelId: string): ModelCatalogEntry | undefined {
    const p = this.providers.get(providerId);
    if (!p) return undefined;
    const m = p.models.find((item) => item.id === modelId);
    return m ? structuredClone(m) : undefined;
  }

  upsertProviderOverride(
    id: ProviderId,
    patch: Partial<Pick<ProviderRouteConfig, 'baseUrl' | 'apiKeyEnv' | 'enabled' | 'compat' | 'models' | 'label' | 'protocol'>>
  ): ProviderRouteConfig {
    const existing = this.providers.get(id);
    if (!existing) {
      const created: ProviderRouteConfig = {
        id,
        label: patch.label ?? id,
        baseUrl: patch.baseUrl ?? 'https://api.openai.com/v1',
        protocol: patch.protocol ?? 'openai',
        apiKeyEnv: patch.apiKeyEnv ?? `LITE_AGENT_KEY_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`,
        enabled: patch.enabled ?? true,
        compat: patch.compat ?? { ...DEFAULT_COMPAT },
        models: patch.models ?? [],
      };
      this.providers.set(id, created);
      return structuredClone(created);
    }
    const merged: ProviderRouteConfig = {
      ...existing,
      ...patch,
      compat: { ...(existing.compat ?? {}), ...(patch.compat ?? {}) },
      models: patch.models ?? existing.models,
    };
    this.providers.set(id, merged);
    return structuredClone(merged);
  }

  replaceAllProviders(list: ProviderRouteConfig[]): void {
    this.providers.clear();
    for (const p of list) {
      this.providers.set(p.id, structuredClone(p));
    }
  }

  removeProvider(id: ProviderId): boolean {
    return this.providers.delete(id);
  }

  /**
   * Probes an OpenAI-compatible /models endpoint to discover available models and infer reasoningEfforts.
   */
  async scanProviderCapabilities(
    providerId: ProviderId,
    apiKey: string | undefined
  ): Promise<{ scannedCount: number; models: ModelCatalogEntry[]; error?: string }> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      return { scannedCount: 0, models: [], error: `Provider ${providerId} not found` };
    }
    if (!apiKey || provider.protocol === 'anthropic') {
      return { scannedCount: provider.models.length, models: structuredClone(provider.models) };
    }
    try {
      const url = `${provider.baseUrl.replace(/\/+$/, '')}/models`;
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        return {
          scannedCount: provider.models.length,
          models: structuredClone(provider.models),
          error: `HTTP ${res.status}`,
        };
      }
      const json = (await res.json()) as {
        data?: Array<
          RemoteModelLimitMetadata & {
            id: string;
            reasoning_efforts?: ReasoningEffort[];
          }
        >;
      };
      const remoteList = Array.isArray(json.data) ? json.data : [];
      const merged = new Map<string, ModelCatalogEntry>();
      for (const existing of provider.models) {
        merged.set(existing.id, existing);
      }
      for (const item of remoteList.slice(0, 40)) {
        if (!item?.id || merged.has(item.id)) continue;
        const lower = item.id.toLowerCase();
        const isReasoner = /r1|reasoner|o1|o3|o4|z1|qwq|thinking/.test(lower);
        const efforts: ReasoningEffort[] = Array.isArray(item.reasoning_efforts) && item.reasoning_efforts.length > 0
          ? item.reasoning_efforts
          : isReasoner
            ? ['low', 'medium', 'high', 'xhigh', 'max']
            : ['off', 'low', 'high', 'max'];
        const caps = inferMaxModelCapabilities(item.id, item);
        merged.set(item.id, {
          id: item.id,
          name: item.id,
          providerId,
          badge: isReasoner ? 'R' : 'API',
          contextWindow: caps.contextWindow,
          maxOutputTokens: caps.maxOutputTokens,
          supportsVision: caps.supportsVision,
          supportsTools: true,
          reasoningEfforts: efforts,
          defaultEffort: efforts.includes('high') ? 'high' : efforts[0] ?? 'low',
          effortWireMap: Object.fromEntries(
            efforts.map((e) => [e, e === 'off' ? { enabled: false } : { field: 'reasoning_effort', value: e }])
          ),
        });
      }
      provider.models = Array.from(merged.values());
      return { scannedCount: remoteList.length, models: structuredClone(provider.models) };
    } catch (err) {
      return {
        scannedCount: provider.models.length,
        models: structuredClone(provider.models),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Probes an arbitrary OpenAI-compatible /models endpoint given baseUrl + apiKey.
   */
  async probeEndpointModels(params: {
    baseUrl: string;
    protocol: 'openai' | 'anthropic';
    apiKey?: string;
    providerId?: string;
  }): Promise<{ models: ModelCatalogEntry[]; error?: string }> {
    const pid = params.providerId ?? 'custom';
    if (params.protocol === 'anthropic') {
      return {
        models: [
          {
            id: 'claude-sonnet-4-5',
            name: 'Claude Sonnet 4.5',
            providerId: pid,
            badge: '',
            contextWindow: 200_000,
            maxOutputTokens: 64_000,
            supportsVision: true,
            supportsTools: true,
            reasoningEfforts: ['off', 'low', 'high', 'max'],
            defaultEffort: 'high',
            effortWireMap: {
              off: { enabled: false },
              low: { budgetTokens: 6144 },
              high: { budgetTokens: 32768 },
              max: { budgetTokens: 65536 },
            },
          },
        ],
      };
    }
    try {
      const url = `${params.baseUrl.replace(/\/+$/, '')}/models`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (params.apiKey?.trim()) headers.Authorization = `Bearer ${params.apiKey.trim()}`;
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        return { models: [], error: `HTTP ${res.status}` };
      }
      const json = (await res.json()) as {
        data?: Array<
          RemoteModelLimitMetadata & {
            id: string;
            reasoning_efforts?: ReasoningEffort[];
          }
        >;
      };
      const remoteList = Array.isArray(json.data) ? json.data : [];
      const out: ModelCatalogEntry[] = remoteList.slice(0, 60).map((item) => {
        const lower = item.id.toLowerCase();
        const isReasoner = /r1|reasoner|o1|o3|o4|z1|qwq|thinking|coder/.test(lower);
        const efforts: ReasoningEffort[] =
          Array.isArray(item.reasoning_efforts) && item.reasoning_efforts.length > 0
            ? item.reasoning_efforts
            : isReasoner
              ? ['low', 'medium', 'high', 'xhigh', 'max']
              : ['off', 'low', 'high', 'max'];
        const caps = inferMaxModelCapabilities(item.id, item);
        return {
          id: item.id,
          name: item.id,
          providerId: pid,
          badge: '',
          contextWindow: caps.contextWindow,
          maxOutputTokens: caps.maxOutputTokens,
          supportsVision: caps.supportsVision,
          supportsTools: true,
          reasoningEfforts: efforts,
          defaultEffort: efforts.includes('high') ? 'high' : efforts[0] ?? 'low',
          effortWireMap: Object.fromEntries(
            efforts.map((e) => [e, e === 'off' ? { enabled: false } : { field: 'reasoning_effort', value: e }])
          ),
        };
      });
      return { models: out };
    } catch (err) {
      return { models: [], error: err instanceof Error ? err.message : String(err) };
    }
  }
}
