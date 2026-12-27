export type ProviderId = string;

export type ReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface EffortWireMapping {
  enabled?: boolean;
  field?: string;
  value?: unknown;
  budgetTokens?: number;
  extraBody?: Record<string, unknown>;
}

export interface CompatMatrix {
  supportsDeveloperRole: boolean;
  thinkingFormat: 'none' | 'reasoning_content' | 'anthropic_thinking' | 'openai_reasoning';
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  supportsStrictMode: boolean;
  supportsPromptCache: boolean;
}

export type InputModality = 'text' | 'image' | 'video';

export interface ModelCatalogEntry {
  id: string;
  name: string;
  providerId: ProviderId;
  badge: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsVideo?: boolean;
  supportsTools: boolean;
  inputModalities?: InputModality[];
  reasoningEfforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
  effortWireMap: Partial<Record<ReasoningEffort, EffortWireMapping>>;
  compat?: Partial<CompatMatrix>;
}

export interface ProviderRouteConfig {
  id: ProviderId;
  label: string;
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  apiKeyEnv: string;
  enabled: boolean;
  compat?: Partial<CompatMatrix>;
  models: ModelCatalogEntry[];
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | {
      type: 'image';
      attachmentId?: string;
      mimeType: string;
      base64?: string;
      fileId?: string;
      sizeBytes?: number;
      width?: number;
      height?: number;
    }
  | {
      type: 'video';
      attachmentId?: string;
      mimeType: string;
      base64?: string;
      sizeBytes?: number;
      durationSec?: number;
    }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; rawArguments?: string }
  | { type: 'tool_result'; tool_use_id: string; name?: string; content: string | ContentBlock[]; is_error?: boolean };

export interface LlmMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content: string | ContentBlock[];
  toolCallId?: string;
  toolName?: string;
}

export interface LlmToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmContextBreakdown {
  systemPromptTokens: number;
  toolDefinitionTokens: number;
  messageTokens: number;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  contextWindow: number;
  breakdown?: LlmContextBreakdown;
}

export type LlmStopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_output_tokens'
  | 'refusal'
  | 'aborted'
  | 'error';

export type LlmStreamChunk =
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_delta'; id: string; argumentsDelta: string }
  | { type: 'tool_call_complete'; id: string; name: string; input: Record<string, unknown>; rawArguments: string; malformedError?: string }
  | { type: 'usage'; usage: LlmUsage }
  | { type: 'done'; stopReason: LlmStopReason; usage: LlmUsage; offlineSimulated?: boolean };

export interface LlmRequest {
  sessionId: string;
  providerId: ProviderId;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  systemPrompt: string;
  messages: LlmMessage[];
  tools: LlmToolSchema[];
  maxOutputTokens?: number;
  temperature?: number;
  workspacePath?: string | null;
  signal?: AbortSignal;
}

export class ContextOverflowError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 413) {
    super(message);
    this.name = 'ContextOverflowError';
    this.statusCode = statusCode;
  }
}
