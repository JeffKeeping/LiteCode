import type {
  CompatMatrix,
  ModelCatalogEntry,
  ProviderId,
  ProviderRouteConfig,
  ReasoningEffort,
} from './types.js';
import { buildProtocolRequestHeaders, formatLlmError } from './protocol.js';

export const DEFAULT_COMPAT: CompatMatrix = {
  supportsDeveloperRole: false,
  thinkingFormat: 'reasoning_content',
  maxTokensField: 'max_tokens',
  supportsStrictMode: false,
  supportsPromptCache: true,
};

export interface RemoteModelLimitMetadata {
  limit?: {
    context?: number | string;
    input?: number | string;
    output?: number | string;
  };
  limits?: {
    context?: number | string;
    input?: number | string;
    output?: number | string;
  };
  top_provider?: {
    context_length?: number | string;
    max_completion_tokens?: number | string;
  };
  context_window?: number | string;
  context_length?: number | string;
  max_context_length?: number | string;
  max_context_tokens?: number | string;
  max_model_len?: number | string;
  input_token_limit?: number | string;
  max_input_tokens?: number | string;
  output_token_limit?: number | string;
  max_output_tokens?: number | string;
  max_completion_tokens?: number | string;
  max_tokens?: number | string;
}

/**
 * Legacy fallback context windows previously written to persisted settings before Round-36
 * 1M context alignment. Used on startup to auto-refresh non-manually-edited cached models.
 */
export const STALE_LEGACY_CONTEXT_WINDOWS = new Set<number>([
  128_000,
  131_072,
  200_000,
  256_000,
  262_144,
]);

export function parsePositiveTokenLimit(val: unknown): number | undefined {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? Math.round(val) : undefined;
  }
  if (typeof val === 'string') {
    const clean = val.trim().replace(/,/g, '').toUpperCase();
    if (!clean) return undefined;
    const match = clean.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
    if (!match) return undefined;
    const num = Number(match[1]);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    if (match[2] === 'M') return Math.round(num * 1_000_000);
    if (match[2] === 'K') return Math.round(num * 1_000);
    return Math.round(num);
  }
  return undefined;
}

function firstPositiveTokenLimit(candidates: readonly unknown[]): number | undefined {
  for (const val of candidates) {
    const parsed = parsePositiveTokenLimit(val);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

/**
 * Round-5 + Round-30 + Round-36 Auto Max Context Window Policy (3-Tier Priority):
 * 1) Explicit upstream `/v1/models` limit metadata (`limit.context`, `limits.context`,
 *    `top_provider.context_length`, `context_length`, `context_window`, `max_context_length`,
 *    `max_context_tokens`, `max_model_len`, `input_token_limit`, `max_input_tokens`, etc.)
 * 2) Comprehensive 1M-aligned model-family true official maximum context window fallback map
 * 3) Preserves manual user overrides (`isContextManuallyEdited: true`) while auto-refreshing
 *    non-manually-edited stale cached models on startup & model re-fetch
 */
export function inferMaxModelCapabilities(
  modelId: string,
  remote?: RemoteModelLimitMetadata
): { contextWindow: number; maxOutputTokens: number; supportsVision: boolean; supportsVideo: boolean } {
  const lower = (modelId || '').toLowerCase();
  const remoteCtx = firstPositiveTokenLimit([
    remote?.limit?.context,
    remote?.limits?.context,
    remote?.top_provider?.context_length,
    remote?.context_length,
    remote?.context_window,
    remote?.max_context_length,
    remote?.max_context_tokens,
    remote?.max_model_len,
    remote?.input_token_limit,
    remote?.max_input_tokens,
    remote?.limit?.input,
    remote?.limits?.input,
  ]);
  const remoteOut = firstPositiveTokenLimit([
    remote?.limit?.output,
    remote?.limits?.output,
    remote?.top_provider?.max_completion_tokens,
    remote?.max_output_tokens,
    remote?.max_completion_tokens,
    remote?.output_token_limit,
    remote?.max_tokens,
  ]);

  let contextWindow = 262_144;
  let maxOutputTokens = 65_536;

  if (/gemini[-_\s]?1\.5[-_\s]?pro/.test(lower)) {
    contextWindow = 2_097_152;
    maxOutputTokens = 8_192;
  } else if (/gemini[-_\s]?(1\.5|2\.0|2\.5|3(?:\.\d+)?|flash|pro|ultra)/.test(lower)) {
    contextWindow = 1_048_576;
    maxOutputTokens = 65_536;
  } else if (/gpt-5(?:\.\d+)?/.test(lower)) {
    contextWindow = 1_048_576;
    maxOutputTokens = 128_000;
  } else if (/gpt-4\.1/.test(lower)) {
    contextWindow = 1_047_576;
    maxOutputTokens = 32_768;
  } else if (/gpt-4o/.test(lower)) {
    contextWindow = 128_000;
    maxOutputTokens = 16_384;
  } else if (/(^|\/)(o1|o3|o4)([-._]|$)/.test(lower)) {
    contextWindow = 200_000;
    maxOutputTokens = 100_000;
  } else if (/claude/.test(lower)) {
    const isClaude1M =
      /(?:^|[-_.\s/])1m(?:$|[-_.\s/])/.test(lower) ||
      /claude[-_\s.]?(?:opus|sonnet|haiku)?[-_\s.]?4[.-]6/.test(lower) ||
      /claude[-_\s.]?4[.-]6|claude[-_\s.]?5/.test(lower);
    contextWindow = isClaude1M ? 1_000_000 : 200_000;
    maxOutputTokens = 64_000;
  } else if (
    /qwen3[-_.]?coder|qwen[-_.]?coder|qwen[-_.]?long|qwen3\.5|qwen3[-_.]?next|qwen3[-_.]?max|qwen3[-_.]?plus|qwen[-_.]?turbo|qwen[-_.]?plus[-_.]?latest/.test(
      lower
    )
  ) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/qwen3|qwq|qwen-max|qwen-plus/.test(lower)) {
    contextWindow = 262_144;
    maxOutputTokens = 65_536;
  } else if (/deepseek[-_\s.]?(v4(?:\.\d+)?|r2|pro|4(?:\.\d+)?(?:$|[-_.\s/]))|deepseek.*(?:1m|long)/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/deepseek/.test(lower)) {
    contextWindow = 131_072;
    maxOutputTokens = 65_536;
  } else if (/glm[-_\s.]?(4[-_\s.]?long|5[-_\s.]?long)|glm.*(?:1m|long)/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 98_304;
  } else if (/glm[-_\s]?(4\.5|4\.6|4\.7|5|z1)|glm/.test(lower)) {
    contextWindow = 200_000;
    maxOutputTokens = 98_304;
  } else if (/kimi[-_\s.]?(k3|3(?:\.\d+)?(?:$|[-_.\s/]))|moonshot[-_\s.]?v1[-_\s.]?1m|(?:kimi|moonshot).*1m/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/kimi|moonshot/.test(lower)) {
    contextWindow = 262_144;
    maxOutputTokens = 65_536;
  } else if (/minimax|(?:^|\/|[-_])m2\.[57]|(?:^|\/)m[34](?:[-._]|$)/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/grok[-_\s.]?4[-_\s.]?(fast|\.\d+|1|2)/.test(lower)) {
    contextWindow = 2_000_000;
    maxOutputTokens = 65_536;
  } else if (/grok[-_\s.]?4/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/grok[-_\s.]?3/.test(lower)) {
    contextWindow = 256_000;
    maxOutputTokens = 65_536;
  } else if (/mimo[-_\s.]?v2/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/(?:doubao|seed).*(?:1m|long)/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/doubao|seed/.test(lower)) {
    contextWindow = 256_000;
    maxOutputTokens = 65_536;
  } else if (/llama[-_\s.]?4/.test(lower)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 65_536;
  } else if (/llama[-_\s.]?3/.test(lower)) {
    contextWindow = 131_072;
    maxOutputTokens = 32_768;
  }

  // Generic explicit window token suffix (e.g. `custom-model-1m`, `foo-2m`)
  if (contextWindow < 2_000_000 && /(?:^|[-_.\s/])(?:2m|2000k|2048k)(?:$|[-_.\s/])/.test(lower)) {
    contextWindow = 2_097_152;
  } else if (
    contextWindow < 1_000_000 &&
    /(?:^|[-_.\s/])(?:1m|1000k|1024k|1048k)(?:$|[-_.\s/])/.test(lower)
  ) {
    contextWindow = 1_000_000;
  }

  // Tier 1: Explicit upstream metadata ALWAYS takes direct priority over fallback estimates
  if (remoteCtx !== undefined) {
    contextWindow = remoteCtx;
  }
  if (remoteOut !== undefined) {
    maxOutputTokens = remoteOut;
  }

  const supportsVision = /vision|vl|4o|4\.1|4\.5|gpt-5|claude|gemini|o3|o4|glm-4\.5|glm-4\.6|glm-4\.7|glm-5|grok|kimi-k2\.5|qwen3\.5/.test(lower);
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
      const headers = buildProtocolRequestHeaders({
        url,
        baseHeaders: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        fallbackScope: `scan:${providerId}`,
      });
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        return {
          scannedCount: provider.models.length,
          models: structuredClone(provider.models),
          error: formatLlmError(res.status, errBody).summary,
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
      for (const item of remoteList) {
        if (!item?.id) continue;
        const caps = inferMaxModelCapabilities(item.id, item);
        const existing = merged.get(item.id);
        if (existing) {
          const remoteCtx = firstPositiveTokenLimit([
            item?.limit?.context,
            item?.limits?.context,
            item?.top_provider?.context_length,
            item?.context_length,
            item?.context_window,
            item?.max_context_length,
            item?.max_context_tokens,
            item?.max_model_len,
            item?.input_token_limit,
            item?.max_input_tokens,
            item?.limit?.input,
            item?.limits?.input,
          ]);
          const nextMaxCtx =
            remoteCtx ?? Math.max(existing.maxContextWindow ?? 0, existing.contextWindow ?? 0, caps.contextWindow);
          // Round-36/37: Always maintain true maxContextWindow ceiling; refresh active contextWindow unless manually edited
          if (!existing.isContextManuallyEdited) {
            merged.set(item.id, {
              ...existing,
              contextWindow: caps.contextWindow,
              maxContextWindow: nextMaxCtx,
              maxOutputTokens: Math.max(existing.maxOutputTokens ?? 0, caps.maxOutputTokens),
              supportsVision: existing.supportsVision || caps.supportsVision,
              supportsVideo: existing.supportsVideo || caps.supportsVideo,
            });
          } else {
            merged.set(item.id, {
              ...existing,
              maxContextWindow: nextMaxCtx,
            });
          }
          continue;
        }
        const lower = item.id.toLowerCase();
        const isReasoner = /r1|reasoner|o1|o3|o4|z1|qwq|thinking/.test(lower);
        const efforts: ReasoningEffort[] = Array.isArray(item.reasoning_efforts) && item.reasoning_efforts.length > 0
          ? item.reasoning_efforts
          : isReasoner
            ? ['low', 'medium', 'high', 'xhigh', 'max']
            : ['off', 'low', 'high', 'max'];
        merged.set(item.id, {
          id: item.id,
          name: item.id,
          providerId,
          badge: isReasoner ? 'R' : 'API',
          contextWindow: caps.contextWindow,
          maxContextWindow: caps.contextWindow,
          isContextManuallyEdited: false,
          maxOutputTokens: caps.maxOutputTokens,
          supportsVision: caps.supportsVision,
          supportsVideo: caps.supportsVideo,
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
      const baseHeaders: Record<string, string> = { Accept: 'application/json' };
      if (params.apiKey?.trim()) baseHeaders.Authorization = `Bearer ${params.apiKey.trim()}`;
      const headers = buildProtocolRequestHeaders({
        url,
        baseHeaders,
        fallbackScope: `probe:${pid}`,
      });
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        return { models: [], error: formatLlmError(res.status, errBody).summary };
      }
      const json = (await res.json()) as
        | {
            data?: Array<
              RemoteModelLimitMetadata & {
                id: string;
                reasoning_efforts?: ReasoningEffort[];
              }
            >;
            models?: Array<
              RemoteModelLimitMetadata & {
                id: string;
                reasoning_efforts?: ReasoningEffort[];
              }
            >;
          }
        | Array<
            RemoteModelLimitMetadata & {
              id: string;
              reasoning_efforts?: ReasoningEffort[];
            }
          >;
      const remoteList = Array.isArray(json)
        ? json
        : Array.isArray(json?.data)
          ? json.data
          : Array.isArray(json?.models)
            ? json.models
            : [];
      const seenIds = new Set<string>();
      const out: ModelCatalogEntry[] = [];
      for (const item of remoteList) {
        const cleanId = typeof item?.id === 'string' ? item.id.trim() : '';
        if (!cleanId || seenIds.has(cleanId)) continue;
        seenIds.add(cleanId);
        const lower = cleanId.toLowerCase();
        const isReasoner = /r1|reasoner|o1|o3|o4|z1|qwq|thinking|coder/.test(lower);
        const efforts: ReasoningEffort[] =
          Array.isArray(item.reasoning_efforts) && item.reasoning_efforts.length > 0
            ? item.reasoning_efforts
            : isReasoner
              ? ['low', 'medium', 'high', 'xhigh', 'max']
              : ['off', 'low', 'high', 'max'];
        const caps = inferMaxModelCapabilities(cleanId, item);
        out.push({
          id: cleanId,
          name: cleanId,
          providerId: pid,
          badge: '',
          contextWindow: caps.contextWindow,
          maxContextWindow: caps.contextWindow,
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
      return { models: out };
    } catch (err) {
      return { models: [], error: err instanceof Error ? err.message : String(err) };
    }
  }
}
