import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type {
  ContentBlock,
  LlmMessage,
  LlmRequest,
  LlmStopReason,
  LlmStreamChunk,
  LlmUsage,
  ModelCatalogEntry,
  ProviderRouteConfig,
} from './types.js';
import { ContextOverflowError, isTransientLlmError, TransientNetworkError } from './types.js';
import { ProviderCatalog, resolveCompat } from './catalog.js';
import { CredentialsVault } from './credentials.js';
import { ImageHighWaterManager } from './image-budget.js';

const PROMPT_DYNAMIC_BOUNDARY = '__LITE_AGENT_DYNAMIC_BOUNDARY__';

/**
 * Round-16 Item 1 (P0): Dedicated long-running HTTP/HTTPS Keep-Alive agents with ZERO hard
 * 300s undici headersTimeout/bodyTimeout ceiling + OS TCP keep-alive probes every 15s.
 */
const LONG_RUN_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
  timeout: 0,
});
const LONG_RUN_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
  timeout: 0,
});

export const LLM_SSE_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes idle ceiling (reset on every byte/keep-alive comment)

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((r) => setTimeout(r, ms));
  }
  if (signal.aborted) {
    const e = new Error('Aborted');
    e.name = 'AbortError';
    return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function openKeepAliveStreamPost(
  rawUrl: string,
  options: {
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
    redirectsLeft?: number;
  }
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
      return;
    }

    const parsed = new URL(rawUrl);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const bodyBuf = Buffer.from(options.body, 'utf8');
    let settled = false;

    const req = transport.request(
      parsed,
      {
        method: 'POST',
        agent: isHttps ? LONG_RUN_HTTPS_AGENT : LONG_RUN_HTTP_AGENT,
        headers: {
          ...options.headers,
          Connection: 'keep-alive',
          'Content-Length': String(bodyBuf.byteLength),
        },
        timeout: 0,
      },
      (res) => {
        res.setTimeout(0);
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        const redirectsLeft = options.redirectsLeft ?? 3;
        if (
          (status === 301 || status === 302 || status === 307 || status === 308) &&
          location &&
          redirectsLeft > 0
        ) {
          res.resume();
          if (settled) return;
          settled = true;
          options.signal?.removeEventListener('abort', onAbort);
          const nextUrl = new URL(location, parsed).toString();
          openKeepAliveStreamPost(nextUrl, {
            ...options,
            redirectsLeft: redirectsLeft - 1,
          }).then(resolve, reject);
          return;
        }
        if (settled) return;
        settled = true;
        resolve(res);
      }
    );

    req.setTimeout(0);
    req.on('socket', (socket) => {
      socket.setTimeout(0);
      socket.setKeepAlive(true, 15_000);
    });

    const onAbort = () => {
      req.destroy();
      if (!settled) {
        settled = true;
        const e = new Error('Aborted');
        e.name = 'AbortError';
        reject(e);
      }
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err: NodeJS.ErrnoException) => {
      options.signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (options.signal?.aborted) {
        const e = new Error('Aborted');
        e.name = 'AbortError';
        reject(e);
        return;
      }
      const code = String(err.code || 'NETWORK_DISCONNECT').toUpperCase();
      reject(new TransientNetworkError(err.message || `HTTP stream connection failed (${code})`, code));
    });

    req.write(bodyBuf);
    req.end();
  });
}

async function readIncomingMessageText(res: http.IncomingMessage, maxBytes = 64_000): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total < maxBytes) {
      chunks.push(buf.subarray(0, Math.max(0, maxBytes - total)));
    }
    total += buf.byteLength;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function splitSystemPromptSegments(raw: string): string[] {
  return raw
    .split(PROMPT_DYNAMIC_BOUNDARY)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export interface LlmGatewayOptions {
  catalog: ProviderCatalog;
  credentials: CredentialsVault;
  imageManager?: ImageHighWaterManager;
  maxRetries?: number;
}

export class LlmGateway {
  readonly catalog: ProviderCatalog;
  readonly credentials: CredentialsVault;
  readonly imageManager: ImageHighWaterManager;
  private readonly maxRetries: number;

  constructor(options: LlmGatewayOptions) {
    this.catalog = options.catalog;
    this.credentials = options.credentials;
    this.imageManager = options.imageManager ?? new ImageHighWaterManager();
    this.maxRetries = options.maxRetries ?? 5;
  }

  getContextWindow(providerId: LlmRequest['providerId'], modelId: string): number {
    return this.catalog.getModel(providerId, modelId)?.contextWindow ?? 262_144;
  }

  /**
   * Lightweight non-streaming short completion helper used for background tasks
   * like async 6-12 char session title summarization. Returns null when offline or on error.
   */
  async completeShortText(params: {
    providerId: LlmRequest['providerId'];
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
    maxTokens?: number;
    timeoutMs?: number;
  }): Promise<string | null> {
    const provider = this.catalog.getProvider(params.providerId);
    const model = this.catalog.getModel(params.providerId, params.modelId) ?? provider?.models[0];
    if (!provider || !model) return null;
    const apiKey = this.credentials.resolve(provider.apiKeyEnv);
    if (!apiKey) return null;

    const timeoutMs = params.timeoutMs ?? 8000;
    const maxTokens = params.maxTokens ?? 48;

    try {
      if (provider.protocol === 'anthropic') {
        const url = `${provider.baseUrl.replace(/\/+$/, '')}/messages`;
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: model.id,
            max_tokens: maxTokens,
            system: params.systemPrompt,
            messages: [{ role: 'user', content: params.userPrompt }],
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
        const txt = (json.content ?? [])
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('')
          .trim();
        return txt || null;
      }

      const compat = resolveCompat(model, provider);
      const url = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
      const body: Record<string, unknown> = {
        model: model.id,
        stream: false,
        [compat.maxTokensField]: maxTokens,
        messages: [
          { role: compat.supportsDeveloperRole ? 'developer' : 'system', content: params.systemPrompt },
          { role: 'user', content: params.userPrompt },
        ],
      };
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const txt = json.choices?.[0]?.message?.content?.trim();
      return txt || null;
    } catch {
      return null;
    }
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmStreamChunk> {
    const provider = this.catalog.getProvider(request.providerId);
    const model = this.catalog.getModel(request.providerId, request.modelId) ?? provider?.models[0];
    if (!provider || !model) {
      throw new Error(`Model "${request.providerId}/${request.modelId}" not found in catalog`);
    }

    const evicted = this.imageManager.applyHighWaterEviction(request.messages);
    const preparedRequest: LlmRequest = {
      ...request,
      messages: evicted.messages,
    };

    const apiKey = this.credentials.resolve(provider.apiKeyEnv);
    if (!apiKey) {
      // Built-in local offline simulation runtime when no API key is configured yet
      yield* this.streamOfflineDemo(preparedRequest, provider, model);
      return;
    }

    if (provider.protocol === 'anthropic') {
      yield* this.streamWithRetry(
        () => this.streamAnthropic(preparedRequest, provider, model, apiKey),
        preparedRequest.signal
      );
    } else {
      yield* this.streamWithRetry(
        () => this.streamOpenAICompat(preparedRequest, provider, model, apiKey),
        preparedRequest.signal
      );
    }
  }

  private async *streamWithRetry(
    factory: () => AsyncGenerator<LlmStreamChunk>,
    signal?: AbortSignal
  ): AsyncGenerator<LlmStreamChunk> {
    let attempt = 0;
    while (true) {
      let yieldedAny = false;
      try {
        for await (const chunk of factory()) {
          yieldedAny = true;
          yield chunk;
        }
        return;
      } catch (err) {
        if (err instanceof ContextOverflowError) {
          throw err;
        }
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        attempt += 1;
        if (yieldedAny || attempt > this.maxRetries || !isTransientLlmError(err)) {
          throw err;
        }
        const delayMs =
          Math.min(16_000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 350);
        await sleepAbortable(delayMs, signal);
      }
    }
  }

  private async *streamOpenAICompat(
    request: LlmRequest,
    provider: ProviderRouteConfig,
    model: ModelCatalogEntry,
    apiKey: string
  ): AsyncGenerator<LlmStreamChunk> {
    const compat = resolveCompat(model, provider);
    const wireMessages = buildOpenAICompatWireMessages(request, {
      ...compat,
      supportsVision: model.supportsVision,
      supportsVideo: Boolean(model.supportsVideo || model.inputModalities?.includes('video')),
    });
    const body = buildOpenAICompatRequestBody({
      request,
      provider,
      model,
      compat,
      wireMessages,
    });

    const url = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const response = await openKeepAliveStreamPost(url, {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });

    const status = response.statusCode ?? 0;
    if (status === 413) {
      const txt = await readIncomingMessageText(response);
      throw new ContextOverflowError(txt || 'Context length exceeded (HTTP 413)', 413);
    }
    if (status < 200 || status >= 300) {
      const txt = await readIncomingMessageText(response);
      if (/context_length_exceeded|maximum context length|too many tokens/i.test(txt)) {
        throw new ContextOverflowError(txt, status);
      }
      if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
        const code = status === 429 ? 'RATE_LIMIT_429' : `UPSTREAM_${status}`;
        throw new TransientNetworkError(
          `LLM request failed (${status}): ${txt.slice(0, 400)}`,
          code,
          status
        );
      }
      throw new Error(`LLM request failed (${status}): ${txt.slice(0, 400)}`);
    }

    const usage: LlmUsage = {
      inputTokens: estimateTokens(request.systemPrompt) + estimateMessagesTokens(request.messages),
      outputTokens: 0,
      cachedTokens: 0,
      contextWindow: model.contextWindow,
    };

    const activeTools = new Map<number, { id: string; name: string; args: string }>();
    let stopReason: LlmStopReason = 'end_turn';

    for await (const dataLine of iterateSseData(response, LLM_SSE_IDLE_TIMEOUT_MS, request.signal)) {
      if (dataLine === '[DONE]') break;
      let parsed: any;
      try {
        parsed = JSON.parse(dataLine);
      } catch {
        continue;
      }

      if (parsed.usage) {
        usage.inputTokens = parsed.usage.prompt_tokens ?? usage.inputTokens;
        usage.outputTokens = parsed.usage.completion_tokens ?? usage.outputTokens;
        usage.cachedTokens =
          parsed.usage.prompt_tokens_details?.cached_tokens ??
          parsed.usage.prompt_cache_hit_tokens ??
          usage.cachedTokens;
        yield { type: 'usage', usage: { ...usage } };
      }

      const choice = parsed.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};

      const reasoningChunk = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoningChunk === 'string' && reasoningChunk.length > 0) {
        usage.outputTokens += Math.max(1, Math.ceil(reasoningChunk.length / 4));
        yield { type: 'thinking_delta', text: reasoningChunk };
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        usage.outputTokens += Math.max(1, Math.ceil(delta.content.length / 4));
        yield { type: 'text_delta', text: delta.content };
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          let slot = activeTools.get(idx);
          if (!slot) {
            slot = {
              id: tc.id || `call_${crypto.randomBytes(6).toString('hex')}`,
              name: tc.function?.name || '',
              args: '',
            };
            activeTools.set(idx, slot);
            if (slot.name) {
              yield { type: 'tool_call_start', id: slot.id, name: slot.name };
            }
          } else {
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name && !slot.name) {
              slot.name = tc.function.name;
              yield { type: 'tool_call_start', id: slot.id, name: slot.name };
            }
          }
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0) {
            slot.args += tc.function.arguments;
            yield { type: 'tool_call_delta', id: slot.id, argumentsDelta: tc.function.arguments };
          }
        }
      }

      if (choice.finish_reason) {
        if (choice.finish_reason === 'tool_calls') stopReason = 'tool_use';
        else if (choice.finish_reason === 'length') stopReason = 'max_output_tokens';
        else if (choice.finish_reason === 'content_filter') stopReason = 'refusal';
        else stopReason = 'end_turn';
      }
    }

    for (const slot of activeTools.values()) {
      const parsedArgs = safeParseToolJson(slot.args);
      yield {
        type: 'tool_call_complete',
        id: slot.id,
        name: slot.name,
        input: parsedArgs.input,
        rawArguments: slot.args,
        malformedError: parsedArgs.error,
      };
    }

    if (activeTools.size > 0 && stopReason === 'end_turn') {
      stopReason = 'tool_use';
    }

    yield { type: 'done', stopReason, usage };
  }

  private async *streamAnthropic(
    request: LlmRequest,
    provider: ProviderRouteConfig,
    model: ModelCatalogEntry,
    apiKey: string
  ): AsyncGenerator<LlmStreamChunk> {
    const wireMessages: Array<Record<string, unknown>> = [];
    for (const msg of request.messages) {
      if (msg.role === 'tool') {
        if (!msg.toolCallId) continue;
        let toolResultContent: string | Array<Record<string, unknown>>;
        if (Array.isArray(msg.content)) {
          const blocks: Array<Record<string, unknown>> = [];
          for (const b of msg.content) {
            if (b.type === 'image' && b.base64 && model.supportsVision) {
              blocks.push({
                type: 'image',
                source: { type: 'base64', media_type: b.mimeType, data: b.base64 },
              });
            } else if (b.type === 'text') {
              blocks.push({ type: 'text', text: b.text });
            } else {
              blocks.push({ type: 'text', text: flattenBlocksToText([b]) });
            }
          }
          toolResultContent = blocks.length > 0 ? blocks : '(empty output)';
        } else {
          toolResultContent = msg.content || '(empty output)';
        }
        wireMessages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.toolCallId,
              content: toolResultContent,
            },
          ],
        });
      } else if (msg.role === 'assistant') {
        if (typeof msg.content === 'string' && !msg.content.trim()) continue;
        if (Array.isArray(msg.content) && msg.content.length === 0) continue;
        wireMessages.push({
          role: 'assistant',
          content: msg.content,
        });
      } else {
        if (typeof msg.content === 'string') {
          if (!msg.content.trim()) continue;
          wireMessages.push({
            role: 'user',
            content: msg.content,
          });
        } else if (Array.isArray(msg.content)) {
          const blocks: Array<Record<string, unknown>> = [];
          for (const b of msg.content) {
            if (b.type === 'image' && b.base64) {
              if (model.supportsVision) {
                blocks.push({
                  type: 'image',
                  source: { type: 'base64', media_type: b.mimeType, data: b.base64 },
                });
              } else {
                blocks.push({
                  type: 'text',
                  text: `[Attached image (${b.mimeType}) omitted because current model does not support vision input]`,
                });
              }
            } else if (b.type === 'video') {
              // Anthropic Messages API does not accept raw video blobs directly; Track 2 frames handle visual perception
              blocks.push({
                type: 'text',
                text: `[Video stream metadata: ${b.mimeType}${b.durationSec ? `, ${b.durationSec}s` : ''}]`,
              });
            } else if (b.type === 'text') {
              if (b.text.trim()) blocks.push({ type: 'text', text: b.text });
            } else {
              const flat = flattenBlocksToText([b]);
              if (flat.trim()) blocks.push({ type: 'text', text: flat });
            }
          }
          if (blocks.length === 0) continue;
          wireMessages.push({
            role: 'user',
            content: blocks,
          });
        }
      }
    }

    const effortMap = model.effortWireMap[request.reasoningEffort];
    const resolvedBudget =
      effortMap?.budgetTokens ??
      (request.reasoningEffort === 'off'
        ? undefined
        : request.reasoningEffort === 'minimal'
          ? 2048
          : request.reasoningEffort === 'low'
            ? 6_144
            : request.reasoningEffort === 'medium'
              ? 16_384
              : request.reasoningEffort === 'high'
                ? 32_768
                : 65_536);
    const configuredMax = request.maxOutputTokens ?? model.maxOutputTokens;
    const effectiveMaxTokens = resolvedBudget
      ? Math.max(configuredMax, resolvedBudget + 16_384)
      : configuredMax;

    const systemSegments = splitSystemPromptSegments(request.systemPrompt);
    const body: Record<string, unknown> = {
      model: model.id,
      max_tokens: effectiveMaxTokens,
      stream: true,
      system:
        systemSegments.length > 0
          ? systemSegments.map((seg) => ({
              type: 'text',
              text: seg,
              cache_control: { type: 'ephemeral' },
            }))
          : [
              {
                type: 'text',
                text: request.systemPrompt,
                cache_control: { type: 'ephemeral' },
              },
            ],
      messages: wireMessages,
    };

    if (request.tools.length > 0) {
      body.tools = request.tools.map((t, idx) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
        ...(idx === request.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
    }

    if (resolvedBudget) {
      body.thinking = { type: 'enabled', budget_tokens: resolvedBudget };
    }

    const url = `${provider.baseUrl.replace(/\/+$/, '')}/messages`;
    const response = await openKeepAliveStreamPost(url, {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });

    const status = response.statusCode ?? 0;
    if (status === 413) {
      throw new ContextOverflowError(await readIncomingMessageText(response), 413);
    }
    if (status < 200 || status >= 300) {
      const txt = await readIncomingMessageText(response);
      if (/prompt is too long|context window/i.test(txt)) {
        throw new ContextOverflowError(txt, status);
      }
      if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
        const code = status === 429 ? 'RATE_LIMIT_429' : `UPSTREAM_${status}`;
        throw new TransientNetworkError(
          `Anthropic request failed (${status}): ${txt.slice(0, 400)}`,
          code,
          status
        );
      }
      throw new Error(`Anthropic request failed (${status}): ${txt.slice(0, 400)}`);
    }

    const usage: LlmUsage = {
      inputTokens: estimateTokens(request.systemPrompt) + estimateMessagesTokens(request.messages),
      outputTokens: 0,
      cachedTokens: 0,
      contextWindow: model.contextWindow,
    };

    const blocks = new Map<number, { type: string; id?: string; name?: string; args: string }>();
    let stopReason: LlmStopReason = 'end_turn';

    for await (const dataLine of iterateSseData(response, LLM_SSE_IDLE_TIMEOUT_MS, request.signal)) {
      let parsed: any;
      try {
        parsed = JSON.parse(dataLine);
      } catch {
        continue;
      }

      if (parsed.type === 'message_start' && parsed.message?.usage) {
        const u = parsed.message.usage;
        usage.inputTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        usage.cachedTokens = u.cache_read_input_tokens ?? 0;
        yield { type: 'usage', usage: { ...usage } };
      } else if (parsed.type === 'content_block_start') {
        const cb = parsed.content_block;
        blocks.set(parsed.index, { type: cb.type, id: cb.id, name: cb.name, args: '' });
        if (cb.type === 'tool_use') {
          yield { type: 'tool_call_start', id: cb.id, name: cb.name };
        }
      } else if (parsed.type === 'content_block_delta') {
        const d = parsed.delta;
        if (d.type === 'thinking_delta' && d.thinking) {
          yield { type: 'thinking_delta', text: d.thinking };
        } else if (d.type === 'text_delta' && d.text) {
          yield { type: 'text_delta', text: d.text };
        } else if (d.type === 'input_json_delta' && d.partial_json) {
          const slot = blocks.get(parsed.index);
          if (slot && slot.id) {
            slot.args += d.partial_json;
            yield { type: 'tool_call_delta', id: slot.id, argumentsDelta: d.partial_json };
          }
        }
      } else if (parsed.type === 'content_block_stop') {
        const slot = blocks.get(parsed.index);
        if (slot && slot.type === 'tool_use' && slot.id && slot.name) {
          const parsedArgs = safeParseToolJson(slot.args || '{}');
          yield {
            type: 'tool_call_complete',
            id: slot.id,
            name: slot.name,
            input: parsedArgs.input,
            rawArguments: slot.args || '{}',
            malformedError: parsedArgs.error,
          };
        }
      } else if (parsed.type === 'message_delta') {
        if (parsed.usage?.output_tokens) usage.outputTokens = parsed.usage.output_tokens;
        const sr = parsed.delta?.stop_reason;
        if (sr === 'tool_use') stopReason = 'tool_use';
        else if (sr === 'max_tokens') stopReason = 'max_output_tokens';
        else stopReason = 'end_turn';
      }
    }

    yield { type: 'done', stopReason, usage };
  }

  /**
   * Local zero-key interactive runtime: exercises the REAL Lite Agent loop,
   * StreamingToolExecutor, permissions, approval cards, and tool cards even before
   * the user saves a remote API key in Settings.
   */
  private async *streamOfflineDemo(
    request: LlmRequest,
    provider: ProviderRouteConfig,
    model: ModelCatalogEntry
  ): AsyncGenerator<LlmStreamChunk> {
    const inputTokens = estimateTokens(request.systemPrompt) + estimateMessagesTokens(request.messages);
    const cachedTokens = Math.floor(estimateTokens(request.systemPrompt) * 0.92);
    const usage: LlmUsage = {
      inputTokens,
      outputTokens: 0,
      cachedTokens,
      contextWindow: model.contextWindow,
    };

    const lastMsg = request.messages[request.messages.length - 1];
    const lastUserMsg = [...request.messages].reverse().find((m) => {
      if (m.role !== 'user') return false;
      const txt = typeof m.content === 'string' ? m.content : flattenBlocksToText(m.content);
      return (
        !txt.startsWith('<runtime-context-snapshot>') &&
        !txt.startsWith('<recalled-memories>') &&
        !txt.startsWith('<active-skills>')
      );
    });
    const userText = lastUserMsg
      ? typeof lastUserMsg.content === 'string'
        ? lastUserMsg.content
        : flattenBlocksToText(lastUserMsg.content)
      : '';

    const hasTool = (name: string) => request.tools.some((t) => t.name === name);
    const delay = async (ms: number) => {
      if (request.signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      await new Promise((r) => setTimeout(r, ms));
    };

    // If previous message is already a tool result, synthesize the final answer from real tool output
    if (lastMsg?.role === 'tool') {
      const toolOutput =
        typeof lastMsg.content === 'string' ? lastMsg.content : flattenBlocksToText(lastMsg.content);
      const think = `已获取工具 \`${lastMsg.toolName ?? 'tool'}\` 的真实执行结果，整理为简洁结论。`;
      if (request.reasoningEffort !== 'off') {
        for (const piece of chunkString(think, 16)) {
          await delay(14);
          usage.outputTokens += 4;
          yield { type: 'thinking_delta', text: piece };
        }
      }

      const reply = [
        `已完成本地工具执行（**${provider.label} / ${model.name}** · 离线演练模式，推理档位 \`${request.reasoningEffort}\`）：`,
        '',
        '```text',
        toolOutput.slice(0, 1400),
        '```',
        '',
        `在右上角或 \`Ctrl+,\` 设置页的「模型与渠道」中填入 \`${provider.apiKeyEnv}\` 后，将自动切换至真实云端流式接口。`,
      ].join('\n');

      for (const piece of chunkString(reply, 24)) {
        await delay(12);
        usage.outputTokens += 6;
        yield { type: 'text_delta', text: piece };
      }
      yield { type: 'usage', usage };
      yield { type: 'done', stopReason: 'end_turn', usage, offlineSimulated: true };
      return;
    }

    // Decide whether to invoke real built-in tools based on user intent
    if (request.reasoningEffort !== 'off') {
      const thought = `正在以 ${model.name} (${request.reasoningEffort}) 规划任务：检查可用工具与当前工作区权限策略...`;
      for (const piece of chunkString(thought, 18)) {
        await delay(15);
        usage.outputTokens += 4;
        yield { type: 'thinking_delta', text: piece };
      }
    }

    const wantsList = /列出|目录|文件列表|ls|dir|结构|查看工作区/i.test(userText);
    const wantsShell = /命令|终端|shell|运行|执行|pwd|echo|node -v|git status/i.test(userText);
    const wantsSearch = /搜索|查找|grep|search/i.test(userText);
    const wantsTodo = /计划|todo|待办|清单/i.test(userText);

    if (wantsShell && hasTool('run_shell')) {
      const callId = `call_${crypto.randomBytes(4).toString('hex')}`;
      const cmdMatch = userText.match(/`([^`]+)`/);
      const command = cmdMatch ? cmdMatch[1]! : process.platform === 'win32' ? 'Get-Location; node -v' : 'pwd && node -v';
      const input = { command, justification: 'Inspect local environment per user prompt' };
      yield { type: 'tool_call_start', id: callId, name: 'run_shell' };
      yield { type: 'tool_call_complete', id: callId, name: 'run_shell', input, rawArguments: JSON.stringify(input) };
      yield { type: 'usage', usage };
      yield { type: 'done', stopReason: 'tool_use', usage, offlineSimulated: true };
      return;
    }

    if (wantsList && hasTool('list_dir')) {
      const callId = `call_${crypto.randomBytes(4).toString('hex')}`;
      const input = { path: '.' };
      yield { type: 'tool_call_start', id: callId, name: 'list_dir' };
      yield { type: 'tool_call_complete', id: callId, name: 'list_dir', input, rawArguments: JSON.stringify(input) };
      yield { type: 'usage', usage };
      yield { type: 'done', stopReason: 'tool_use', usage, offlineSimulated: true };
      return;
    }

    if (wantsSearch && hasTool('search_files')) {
      const callId = `call_${crypto.randomBytes(4).toString('hex')}`;
      const q = userText.replace(/搜索|查找|grep|search/gi, '').trim() || 'Lite';
      const input = { query: q.slice(0, 40), path: '.' };
      yield { type: 'tool_call_start', id: callId, name: 'search_files' };
      yield { type: 'tool_call_complete', id: callId, name: 'search_files', input, rawArguments: JSON.stringify(input) };
      yield { type: 'usage', usage };
      yield { type: 'done', stopReason: 'tool_use', usage, offlineSimulated: true };
      return;
    }

    if (wantsTodo && hasTool('todo_write')) {
      const callId = `call_${crypto.randomBytes(4).toString('hex')}`;
      const input = {
        todos: [
          { id: 't1', text: '梳理目标与依赖边界', status: 'done' },
          { id: 't2', text: '执行核心变更与沙箱校验', status: 'in_progress' },
          { id: 't3', text: '完成验证并归档记忆', status: 'pending' },
        ],
      };
      yield { type: 'tool_call_start', id: callId, name: 'todo_write' };
      yield { type: 'tool_call_complete', id: callId, name: 'todo_write', input, rawArguments: JSON.stringify(input) };
      yield { type: 'usage', usage };
      yield { type: 'done', stopReason: 'tool_use', usage, offlineSimulated: true };
      return;
    }

    const answer = [
      `收到你的指令：**「${userText.slice(0, 80)}」**`,
      '',
      `当前运行在 **Lite Agent** 微内核本地演练通道（选中模型：\`${provider.label} / ${model.name}\`，推理档位：\`${request.reasoningEffort}\`，KV Cache 静态前缀已锁定）。`,
      '',
      '你可以立即体验以下真实内核闭环：',
      '- 输入「**列出当前目录文件**」触发 `list_dir` 并发只读工具卡片',
      '- 输入「**运行命令 `node -v`**」触发三轴权限评估、审批卡片与真 OS 沙箱执行',
      '- 输入「**创建待办计划**」触发 `todo_write` 并实时刷新右侧 Inspector 投影',
      `- 按 \`Ctrl+,\` 打开设置页，在「模型与渠道」中配置 \`${provider.apiKeyEnv}\` 即可直连真实云端模型 API。`,
    ].join('\n');

    for (const piece of chunkString(answer, 22)) {
      await delay(12);
      usage.outputTokens += 6;
      yield { type: 'text_delta', text: piece };
    }
    yield { type: 'usage', usage };
    yield { type: 'done', stopReason: 'end_turn', usage, offlineSimulated: true };
  }
}

async function* iterateSseData(
  res: http.IncomingMessage,
  idleTimeoutMs = LLM_SSE_IDLE_TIMEOUT_MS,
  signal?: AbortSignal
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  const iterator = res[Symbol.asyncIterator]();

  const onAbort = () => {
    res.destroy();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        const e = new Error('Aborted');
        e.name = 'AbortError';
        throw e;
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      let nextChunk: IteratorResult<Buffer | string>;
      try {
        nextChunk = await Promise.race([
          iterator.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              res.destroy();
              reject(
                new TransientNetworkError(
                  `LLM SSE stream stalled for ${Math.round(idleTimeoutMs / 1000)}s with no incoming chunks`,
                  'SSE_IDLE_TIMEOUT'
                )
              );
            }, idleTimeoutMs);
          }),
        ]);
      } catch (err: any) {
        if (signal?.aborted) {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          throw e;
        }
        if (err instanceof TransientNetworkError) throw err;
        const code = String(err?.code || 'NETWORK_DISCONNECT').toUpperCase();
        throw new TransientNetworkError(
          err instanceof Error ? err.message : String(err),
          code
        );
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (nextChunk.done) break;
      const raw = nextChunk.value;
      const decoded =
        typeof raw === 'string' ? raw : decoder.decode(raw, { stream: true });
      buffer += decoded;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data) yield data;
        }
      }
    }
    const tail = decoder.decode();
    if (tail) buffer += tail;
    if (buffer.startsWith('data:')) {
      const data = buffer.slice(5).trim();
      if (data) yield data;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      await iterator.return?.();
    } catch {
      // ignore
    }
  }
}

/**
 * Builds the exact OpenAI-compatible wire request body with accurate provider-aware
 * reasoning effort mapping (DeepSeek, Qwen/DashScope, GLM/Zhipu, OpenAI, OpenRouter, Custom)
 * so High / Extra High / Max tiers are never silently dropped or downgraded to Low.
 */
export function buildOpenAICompatRequestBody(params: {
  request: Pick<LlmRequest, 'reasoningEffort' | 'tools' | 'maxOutputTokens'>;
  provider: Pick<ProviderRouteConfig, 'id' | 'baseUrl' | 'label'>;
  model: ModelCatalogEntry;
  compat: ReturnType<typeof resolveCompat>;
  wireMessages: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  const { request, provider, model, compat, wireMessages } = params;
  const effort = request.reasoningEffort;
  const baseLower = `${provider.id} ${provider.label} ${provider.baseUrl} ${model.id}`.toLowerCase();

  const isDeepSeek = /deepseek/.test(baseLower);
  const isQwen = /dashscope|qwen|qwq/.test(baseLower);
  const isGlm = /bigmodel|zhipu|glm/.test(baseLower);
  const isOpenRouter = /openrouter/.test(baseLower);
  const isOfficialOpenAI = /api\.openai\.com/.test(provider.baseUrl.toLowerCase());

  // Round-5 Max-Out Policy: always pass the model's full maxOutputTokens ceiling without artificial throttling
  const tierMaxFloor =
    effort === 'max' || effort === 'xhigh'
      ? 65_536
      : effort === 'high'
        ? 49_152
        : effort === 'medium'
          ? 32_768
          : 16_384;
  const configuredMax = request.maxOutputTokens ?? model.maxOutputTokens;
  const resolvedMaxTokens =
    effort === 'off'
      ? configuredMax
      : Math.max(configuredMax, tierMaxFloor);

  const body: Record<string, unknown> = {
    model: model.id,
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true },
    [compat.maxTokensField]: resolvedMaxTokens,
  };

  if (request.tools.length > 0 && model.supportsTools) {
    body.tools = request.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        ...(compat.supportsStrictMode ? { strict: false } : {}),
      },
    }));
  }

  // Apply provider-specific thinking & reasoning effort wire fields reliably
  if (isDeepSeek) {
    if (effort === 'off') {
      if (!/reasoner|r1/.test(model.id.toLowerCase())) {
        body.thinking = { type: 'disabled' };
      }
    } else {
      body.thinking = { type: 'enabled' };
      body.reasoning_effort = effort === 'xhigh' || effort === 'max' ? 'high' : effort;
    }
  } else if (isQwen) {
    if (effort === 'off') {
      body.enable_thinking = false;
    } else {
      const budgetMap: Record<string, number> = {
        minimal: 2048,
        low: 4096,
        medium: 12_288,
        high: 24_576,
        xhigh: 32_768,
        max: 38_912,
      };
      body.enable_thinking = true;
      body.thinking_budget = budgetMap[effort] ?? 24_576;
    }
  } else if (isGlm) {
    body.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
  } else if (isOpenRouter) {
    if (effort === 'off') {
      body.reasoning = { enabled: false };
    } else {
      body.reasoning = {
        enabled: true,
        effort: effort === 'xhigh' || effort === 'max' ? 'high' : effort,
      };
    }
  } else if (isOfficialOpenAI) {
    if (effort !== 'off') {
      body.reasoning_effort = effort === 'max' ? 'high' : effort;
    }
  } else {
    // Custom OpenAI-compatible gateway: honor model's effortWireMap or pass clean reasoning_effort + thinking
    const effortMap = model.effortWireMap?.[effort];
    if (effortMap) {
      if (effortMap.field && effortMap.value !== undefined) {
        body[effortMap.field] = effortMap.value;
      }
      if (effortMap.extraBody) {
        Object.assign(body, effortMap.extraBody);
      }
    } else if (effort !== 'off') {
      body.reasoning_effort = effort === 'max' ? 'high' : effort;
    }
  }

  return body;
}

export function buildOpenAICompatWireMessages(
  request: Pick<LlmRequest, 'systemPrompt' | 'messages'>,
  compat: Pick<ReturnType<typeof resolveCompat>, 'supportsDeveloperRole' | 'thinkingFormat'> & {
    supportsVision?: boolean;
    supportsVideo?: boolean;
  }
): Array<Record<string, unknown>> {
  const systemRole = compat.supportsDeveloperRole ? 'developer' : 'system';
  const cleanSystemPrompt = splitSystemPromptSegments(request.systemPrompt).join('\n\n') || request.systemPrompt;
  const wireMessages: Array<Record<string, unknown>> = [
    { role: systemRole, content: cleanSystemPrompt },
  ];

  // Track active tool_call_ids from the immediately preceding assistant message so orphan tool rows are never emitted
  let pendingToolCallIds = new Set<string>();
  let pendingToolImages: Array<{ mimeType: string; base64: string }> = [];
  const allowVision = compat.supportsVision !== false;
  const allowVideo = Boolean(compat.supportsVideo);

  const flushPendingToolImages = () => {
    if (pendingToolImages.length === 0) return;
    if (allowVision) {
      wireMessages.push({
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[Headless visual capture attached from preview_page_capture for visual inspection]',
          },
          ...pendingToolImages.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          })),
        ],
      });
    }
    pendingToolImages = [];
  };

  for (const msg of request.messages) {
    if (msg.role === 'tool') {
      const id = msg.toolCallId?.trim();
      if (!id || !pendingToolCallIds.has(id)) {
        continue;
      }
      pendingToolCallIds.delete(id);
      let rawContent = '';
      if (Array.isArray(msg.content)) {
        const textSegments: string[] = [];
        for (const b of msg.content) {
          if (b.type === 'image' && b.base64) {
            pendingToolImages.push({ mimeType: b.mimeType || 'image/jpeg', base64: b.base64 });
          } else if (b.type === 'text') {
            textSegments.push(b.text);
          } else {
            textSegments.push(flattenBlocksToText([b]));
          }
        }
        rawContent = textSegments.join('\n');
      } else {
        rawContent = typeof msg.content === 'string' ? msg.content : '';
      }
      wireMessages.push({
        role: 'tool',
        tool_call_id: id,
        content: rawContent || '(empty output)',
      });
      if (pendingToolCallIds.size === 0) {
        flushPendingToolImages();
      }
      continue;
    }

    // Non-tool message closes any pending tool call block
    flushPendingToolImages();
    pendingToolCallIds = new Set<string>();

    if (msg.role === 'assistant') {
      if (Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text)
          .join('');
        const reasoningParts = msg.content
          .filter((b): b is Extract<ContentBlock, { type: 'thinking' }> => b.type === 'thinking')
          .map((b) => b.thinking)
          .join('');
        const toolCalls = msg.content
          .filter(
            (b): b is Extract<ContentBlock, { type: 'tool_use' }> =>
              b.type === 'tool_use' && Boolean(b.id) && Boolean(b.name)
          )
          .map((b) => ({
            id: b.id,
            type: 'function',
            function: {
              name: b.name,
              arguments:
                typeof b.rawArguments === 'string' && b.rawArguments.trim()
                  ? b.rawArguments
                  : JSON.stringify(b.input ?? {}),
            },
          }));

        const hasText = textParts.length > 0;
        const hasReasoning = reasoningParts.length > 0;
        const hasToolCalls = toolCalls.length > 0;

        // P0 Guard: NEVER emit an assistant message with none of content, tool_calls, or reasoning_content
        if (!hasText && !hasToolCalls && !hasReasoning) {
          continue;
        }

        const entry: Record<string, unknown> = {
          role: 'assistant',
          content: hasText ? textParts : hasToolCalls ? null : '',
        };
        if (hasReasoning) {
          entry.reasoning_content = reasoningParts;
        }
        if (hasToolCalls) {
          entry.tool_calls = toolCalls;
          for (const tc of toolCalls) {
            pendingToolCallIds.add(tc.id);
          }
        }
        wireMessages.push(entry);
      } else {
        const text = typeof msg.content === 'string' ? msg.content : '';
        if (!text.trim()) {
          continue;
        }
        wireMessages.push({ role: 'assistant', content: text });
      }
      continue;
    }

    if (Array.isArray(msg.content)) {
      const parts: Array<Record<string, unknown>> = [];
      for (const b of msg.content) {
        if (b.type === 'image' && b.base64) {
          if (allowVision) {
            parts.push({ type: 'image_url', image_url: { url: `data:${b.mimeType};base64,${b.base64}` } });
          } else {
            parts.push({ type: 'text', text: `[Attached image (${b.mimeType})]` });
          }
        } else if (b.type === 'video' && b.base64) {
          if (allowVideo) {
            parts.push({ type: 'video_url', video_url: { url: `data:${b.mimeType};base64,${b.base64}` } });
          } else {
            parts.push({ type: 'text', text: `[Attached video (${b.mimeType})]` });
          }
        } else if (b.type === 'text') {
          parts.push({ type: 'text', text: b.text });
        } else {
          parts.push({ type: 'text', text: JSON.stringify(b) });
        }
      }
      if (parts.length === 0) continue;
      wireMessages.push({ role: msg.role, content: parts });
    } else {
      const text = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
      if (!text.trim()) continue;
      wireMessages.push({ role: msg.role, content: text });
    }
  }

  flushPendingToolImages();
  return wireMessages;
}

export function safeParseToolJson(raw: string): { input: Record<string, unknown>; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { input: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { input: parsed as Record<string, unknown> };
    }
    return { input: {}, error: 'Tool arguments JSON must be an object' };
  } catch (err) {
    return {
      input: {},
      error: err instanceof Error ? err.message : 'Invalid JSON arguments',
    };
  }
}

export function flattenBlocksToText(blocks: ContentBlock[]): string {
  return blocks
    .map((b) => {
      if (b.type === 'text') return b.text;
      if (b.type === 'thinking') return `<thinking>${b.thinking}</thinking>`;
      if (b.type === 'tool_use') return `[tool_use:${b.name}(${JSON.stringify(b.input)})]`;
      if (b.type === 'tool_result') {
        return typeof b.content === 'string' ? b.content : flattenBlocksToText(b.content);
      }
      if (b.type === 'video') return `[video:${b.mimeType}]`;
      return `[image:${b.mimeType}]`;
    })
    .join('\n');
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Balanced CJK + ASCII heuristic (~3 chars/token average)
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const ascii = text.length - cjk;
  return Math.ceil(cjk * 1.1 + ascii / 3.8);
}

export function estimateMessagesTokens(messages: readonly LlmMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += 6;
    if (typeof m.content === 'string') {
      total += estimateTokens(m.content);
    } else {
      for (const b of m.content) {
        if (b.type === 'text') total += estimateTokens(b.text);
        else if (b.type === 'thinking') total += estimateTokens(b.thinking);
        else if (b.type === 'image') total += 1024;
        else if (b.type === 'video') total += 4096;
        else total += estimateTokens(JSON.stringify(b));
      }
    }
  }
  return total;
}

function chunkString(str: string, size: number): string[] {
  const chunks: string[] = [];
  const chars = Array.from(str);
  for (let i = 0; i < chars.length; i += size) {
    chunks.push(chars.slice(i, i + size).join(''));
  }
  return chunks;
}
