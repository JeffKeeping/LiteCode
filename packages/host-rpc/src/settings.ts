import path from 'node:path';
import { DeclarativeConfigWatcher, type ConfigSnapshot } from '@lite-agent/kernel';
import type { ModelCatalogEntry, ProviderId, ReasoningEffort } from '@lite-agent/llm';
import type { ToolsPresentationMode } from '@lite-agent/tools';
import type { DeclarativeHookRule, McpServerConfig } from '@lite-agent/hooks';

export interface ConfiguredProviderEntry {
  id: string;
  mode: 'third-party' | 'custom';
  presetKey?: string;
  label: string;
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  apiKeyEnv: string;
  enabled: boolean;
  models: ModelCatalogEntry[];
}

export interface LiteAgentSettings extends Record<string, unknown> {
  account: {
    signedIn: boolean;
    displayName: string;
    callUserAs: string;
    email: string;
    avatarInitials: string;
    avatarColor: string;
    language: 'zh-CN' | 'en-US';
    desktopNotifications: boolean;
    usageAnalytics: boolean;
  };
  appearance: {
    theme: 'light' | 'dark' | 'system';
    fontSize: 'compact' | 'default' | 'comfortable';
    showThinkingProcess: boolean;
    autoOpenInspector: boolean;
    reduceMotion?: boolean;
  };
  model: {
    activeProviderId: ProviderId | null;
    activeModelId: string | null;
    reasoningEffort: ReasoningEffort;
    multiAgentEnabled: boolean;
    toolMode: ToolsPresentationMode;
    configuredProviders: ConfiguredProviderEntry[];
    providerOverrides: Record<string, { baseUrl?: string; enabled?: boolean }>;
  };
  permissions: {
    defaultPreset: 'strict' | 'review' | 'full';
    autoFastPath: boolean;
    strictInvariants: boolean;
  };
  tools: {
    defaultTerminal: string;
    browserControl?: {
      enabled: boolean;
      port: number;
      authToken: string;
    };
  };
  compaction: {
    pruneThreshold: number;
    precomputeThreshold: number;
    autoCompactThreshold: number;
    maxParallelToolCalls: number;
  };
  memory: {
    autoExtractMemories: boolean;
    autoDreamEnabled: boolean;
    fastModelPrefetch: boolean;
  };
  hooks: {
    rules: DeclarativeHookRule[];
    mcpServers: McpServerConfig[];
  };
  developer: {
    showRawEvents: boolean;
    rpcPort: number;
    workspaceDefault: string;
    mountedWorkspaces?: string[];
  };
}

export function createDefaultSettings(): LiteAgentSettings {
  return {
    account: {
      signedIn: false,
      displayName: '',
      callUserAs: '',
      email: '',
      avatarInitials: '',
      avatarColor: '#1f2126',
      language: 'zh-CN',
      desktopNotifications: true,
      usageAnalytics: false,
    },
    appearance: {
      theme: 'light',
      fontSize: 'default',
      showThinkingProcess: true,
      autoOpenInspector: false,
      reduceMotion: false,
    },
    model: {
      activeProviderId: null,
      activeModelId: null,
      reasoningEffort: 'high',
      multiAgentEnabled: false,
      toolMode: 'native',
      configuredProviders: [],
      providerOverrides: {},
    },
    permissions: {
      defaultPreset: 'review',
      autoFastPath: true,
      strictInvariants: false,
    },
    tools: {
      defaultTerminal: 'auto',
      browserControl: {
        enabled: false,
        port: 17329,
        authToken: '',
      },
    },
    compaction: {
      pruneThreshold: 0.72,
      precomputeThreshold: 0.8,
      autoCompactThreshold: 0.88,
      maxParallelToolCalls: 12,
    },
    memory: {
      autoExtractMemories: false,
      autoDreamEnabled: false,
      fastModelPrefetch: false,
    },
    hooks: {
      rules: [],
      mcpServers: [],
    },
    developer: {
      showRawEvents: false,
      rpcPort: 17321,
      workspaceDefault: '',
      mountedWorkspaces: [],
    },
  };
}

/**
 * Single-mirror SettingsScope backing the Zero-Footer Instant-Apply Settings Modal.
 * Every field change writes immediately to settings.yaml with expectedRevision optimistic locking.
 */
export class SettingsScope {
  private readonly watcher: DeclarativeConfigWatcher<LiteAgentSettings>;

  constructor(homeDir: string) {
    const filePath = path.join(homeDir, 'settings.yaml');
    this.watcher = new DeclarativeConfigWatcher<LiteAgentSettings>(
      filePath,
      createDefaultSettings()
    );
  }

  startWatching(): () => void {
    return this.watcher.startWatching();
  }

  getSnapshot(): ConfigSnapshot<LiteAgentSettings> {
    return this.watcher.getSnapshot();
  }

  patch(expectedRevision: number, patch: Partial<LiteAgentSettings>): ConfigSnapshot<LiteAgentSettings> {
    return this.watcher.update(expectedRevision, patch);
  }

  subscribe(listener: (snap: ConfigSnapshot<LiteAgentSettings>) => void): () => void {
    return this.watcher.subscribe(listener);
  }
}
