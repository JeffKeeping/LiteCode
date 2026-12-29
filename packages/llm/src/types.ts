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
  maxContextWindow?: number;
  isContextManuallyEdited?: boolean;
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
  sourceProviderId?: string;
  sourceModelId?: string;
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
  | 'max_steps'
  | 'refusal'
  | 'aborted'
  | 'error';

export type LlmStreamChunk =
  | { type: 'timing'; phase: 'request_sent' | 'connected'; atMs: number }
  | { type: 'retry_wait'; attempt: number; maxAttempts: number; delayMs: number; reason: string; statusCode?: number }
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

export class LlmHttpError extends Error {
  readonly statusCode: number;
  readonly rawDetail?: string;
  readonly errorType?: string;
  readonly code?: string;

  constructor(
    message: string,
    statusCode: number,
    options?: { rawDetail?: string; errorType?: string; code?: string }
  ) {
    super(message);
    this.name = 'LlmHttpError';
    this.statusCode = statusCode;
    this.rawDetail = options?.rawDetail;
    this.errorType = options?.errorType;
    this.code = options?.code;
  }
}

export class TransientNetworkError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly rawDetail?: string;
  readonly retryAfterMs?: number;
  readonly retryable = true;

  constructor(
    message: string,
    code = 'NETWORK_DISCONNECT',
    statusCode?: number,
    rawDetail?: string,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'TransientNetworkError';
    this.code = code;
    this.statusCode = statusCode;
    this.rawDetail = rawDetail;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isTransientLlmError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof LlmHttpError) return false;
  if (err instanceof TransientNetworkError) {
    // Round-31 P0: Never silently loop-retry long TTFT/header/SSE timeouts — fail fast with clear UI guidance
    if (
      err.code === 'TTFT_TIMEOUT' ||
      err.code === 'HEADERS_TIMEOUT' ||
      err.code === 'SSE_IDLE_TIMEOUT'
    ) {
      return false;
    }
    return true;
  }
  if (err instanceof ContextOverflowError) return false;
  if (err instanceof Error && err.name === 'AbortError') return false;
  const anyErr = err as { code?: string; statusCode?: number; cause?: { code?: string }; message?: string };
  const code = String(anyErr.code ?? anyErr.cause?.code ?? '').toUpperCase();
  if (
    code === 'TTFT_TIMEOUT' ||
    code === 'HEADERS_TIMEOUT' ||
    code === 'SSE_IDLE_TIMEOUT'
  ) {
    return false;
  }
  if (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'ECONNREFUSED' ||
    code === 'EAI_AGAIN' ||
    code === 'ENOTFOUND' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_SOCKET' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE'
  ) {
    return true;
  }
  const status = anyErr.statusCode;
  if (status === 408 || status === 429 || (typeof status === 'number' && status >= 500 && status <= 599)) {
    return true;
  }
  const msg = String(anyErr.message ?? err).toLowerCase();
  return (
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up') ||
    msg.includes('premature close') ||
    msg.includes('fetch failed') ||
    msg.includes('terminated') ||
    /\b(?:429|500|502|503|504)\b/.test(msg)
  );
}

export function classifyLlmErrorCode(err: unknown): string {
  if (err instanceof ContextOverflowError) return 'CONTEXT_OVERFLOW_413';
  if (err instanceof TransientNetworkError) return err.code;
  if (err instanceof LlmHttpError) {
    if (err.statusCode === 400) return err.code ? `HTTP_400_${err.code.toUpperCase()}` : 'BAD_REQUEST_400';
    if (err.statusCode === 401) return 'AUTH_ERROR_401';
    if (err.statusCode === 402) return 'PAYMENT_REQUIRED_402';
    if (err.statusCode === 403) return 'AUTH_FORBIDDEN_403';
    if (err.statusCode === 404) return 'NOT_FOUND_404';
    if (err.statusCode === 429) return 'RATE_LIMIT_429';
    if (err.statusCode >= 500) return `UPSTREAM_${err.statusCode}`;
    return `HTTP_${err.statusCode}`;
  }
  if (err instanceof Error && err.name === 'AbortError') return 'ABORTED';
  const anyErr = err as { code?: string; statusCode?: number; cause?: { code?: string }; message?: string };
  const rawCode = String(anyErr?.code ?? anyErr?.cause?.code ?? '').toUpperCase();
  if (rawCode) return rawCode;
  const msg = String(anyErr?.message ?? err ?? '');
  if (/\b402\b|payment required|insufficient.?balance/i.test(msg)) return 'PAYMENT_REQUIRED_402';
  if (/\b401\b|invalid api key|unauthorized/i.test(msg)) return 'AUTH_ERROR_401';
  if (/\b403\b|forbidden/i.test(msg)) return 'AUTH_FORBIDDEN_403';
  if (/\b429\b|rate.?limit/i.test(msg)) return 'RATE_LIMIT_429';
  if (/\b50[0234]\b/.test(msg)) return 'UPSTREAM_5XX';
  if (/econnreset|socket hang up|terminated|fetch failed|premature close/i.test(msg)) {
    return 'NETWORK_DISCONNECT';
  }
  if (/timeout|stalled|etimedout/i.test(msg)) return 'STREAM_TIMEOUT';
  return 'RUNTIME_ERROR';
}
