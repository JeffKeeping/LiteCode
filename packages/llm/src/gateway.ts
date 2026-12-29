import crypto from 'node:crypto';
import dns from 'node:dns';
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
import { ContextOverflowError, isTransientLlmError, LlmHttpError, TransientNetworkError } from './types.js';
import { buildProtocolRequestHeaders, formatLlmError, LITE_CODE_APP_VERSION } from './protocol.js';
import { sanitizeMessagesForProvider } from './sanitizer.js';
import { ProviderCatalog, resolveCompat } from './catalog.js';
import { CredentialsVault } from './credentials.js';
import { ImageHighWaterManager } from './image-budget.js';

const PROMPT_DYNAMIC_BOUNDARY_RE =
  /(?:<!--\s*)?(?:__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__|__LITE_AGENT_DYNAMIC_BOUNDARY__)(?:\s*-->)?/g;

/**
 * Round-25 P0: IPv4-first DNS lookup ordering to eliminate 21s-30s Windows IPv6 blackhole
 * stalls on dual-stack ISP/VPN networks while retaining IPv6 fallback when no A record exists.
 */
export function ipv4FirstLookup(
  hostname: string,
  options: dns.LookupOptions | ((err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void),
  callback?: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
): void {
  const cb = typeof options === 'function' ? options : callback;
  const opts: dns.LookupOptions = typeof options === 'function' ? {} : { ...(options ?? {}) };
  if (!cb) return;

  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err || !Array.isArray(addresses) || addresses.length === 0) {
      if (opts.all) {
        cb(err, []);
      } else {
        cb(err, '', 0);
      }
      return;
    }
    const sorted = [...addresses].sort((a, b) => {
      const aScore = a.family === 4 ? 0 : 1;
      const bScore = b.family === 4 ? 0 : 1;
      return aScore - bScore;
    });
    if (opts.all) {
      cb(null, sorted);
    } else {
      const first = sorted[0]!;
      cb(null, first.address, first.family);
    }
  });
}

export const LLM_CONNECT_TIMEOUT_MS = 15_000;
/** Round-31 P1: 85s HTTP headers / first-token timeout — fires strictly before 120s upstream gateway kills */
export const LLM_HEADERS_TIMEOUT_MS = 85_000;
export const TTFT_TIMEOUT_MESSAGE = '等待模型首包响应超时（建议降低思考深度或新建会话后重试）';

/**
 * Round-16 + Round-25 P0: Dedicated long-running HTTP/HTTPS Keep-Alive agents with:
 * - ZERO hard 300s undici headersTimeout/bodyTimeout ceiling
 * - IPv4-first DNS + fast 250ms Happy Eyeballs autoSelectFamilyAttemptTimeout (eliminates 30s IPv6 stalls)
 * - Bounded free socket reuse (lifo) to avoid stale NAT/CDN half-closed sockets
 */
export const LONG_RUN_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
  maxFreeSockets: 4,
  scheduling: 'lifo',
  timeout: 0,
  lookup: ipv4FirstLookup as any,
});
export const LONG_RUN_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
  maxFreeSockets: 4,
  scheduling: 'lifo',
  timeout: 0,
  lookup: ipv4FirstLookup as any,
});

export const LLM_SSE_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes initial TTFB idle ceiling (before first SSE chunk)
export const LLM_SSE_ACTIVE_IDLE_TIMEOUT_MS = 45_000; // 45s active-stream stall watchdog after chunks begin flowing
export const RATE_LIMIT_MAX_BACKOFF_MS = 30_000;

const RATE_LIMIT_PATTERN =
  /rate_limit_exceeded|rate[-_\s]?limit|too_many_requests|too many requests|requests per min|tokens per min|throttl/i;

/**
 * Parses standard HTTP `Retry-After` header (integer/float seconds or RFC 7231 HTTP-date)
 * into a safe millisecond delay bounded by `[0, maxMs]`.
 */
export function parseRetryAfterMs(
  headerVal: string | string[] | null | undefined,
  nowMs = Date.now(),
  maxMs = RATE_LIMIT_MAX_BACKOFF_MS
): number | null {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number.parseFloat(trimmed);
    if (Number.isFinite(sec) && sec >= 0) {
      return Math.min(maxMs, Math.round(sec * 1000));
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.min(maxMs, Math.max(0, parsedDate - nowMs));
  }
  return null;
}

/**
 * Computes wait duration before retry attempt `attempt` (1-indexed):
 * 1) Strictly honors server `Retry-After` header when provided (capped at `maxDelayMs`);
 * 2) Otherwise uses exponential backoff (`2s -> 4s -> 8s -> 16s`) + random jitter, capped at 30s.
 */
export function computeRateLimitRetryDelayMs(
  attempt: number,
  retryAfterMs?: number | null,
  maxDelayMs = RATE_LIMIT_MAX_BACKOFF_MS,
  rand: () => number = Math.random
): number {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(maxDelayMs, Math.max(250, Math.round(retryAfterMs)));
  }
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = Math.min(maxDelayMs, 2000 * Math.pow(2, safeAttempt - 1));
  const jitter = Math.floor(Math.max(0, Math.min(1, rand())) * 600);
  return Math.min(maxDelayMs, base + jitter);
}

export function isRateLimitError(status: number, bodyText: string, errorCode?: string): boolean {
  if (status === 429) return true;
  if (errorCode && RATE_LIMIT_PATTERN.test(errorCode)) return true;
  if (status === 400 || status === 403 || status === 503) {
    return RATE_LIMIT_PATTERN.test(bodyText);
  }
  return false;
}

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
    bodyBuf: Buffer;
    signal?: AbortSignal;
    headersTimeoutMs?: number;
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
    const bodyBuf = options.bodyBuf;
    const headersTimeoutMs = Math.max(500, options.headersTimeoutMs ?? LLM_HEADERS_TIMEOUT_MS);
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;

    const clearTimers = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (headersTimer) {
        clearTimeout(headersTimer);
        headersTimer = null;
      }
    };

    const req = transport.request(
      parsed,
      {
        method: 'POST',
        agent: isHttps ? LONG_RUN_HTTPS_AGENT : LONG_RUN_HTTP_AGENT,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 250,
        lookup: ipv4FirstLookup as any,
        headers: {
          ...options.headers,
          Connection: 'keep-alive',
          'Content-Length': String(bodyBuf.byteLength),
        },
        timeout: 0,
      } as https.RequestOptions,
      (res) => {
        clearTimers();
        activeRes = res;
        res.setTimeout(0);
        // Round-31 P0: Always attach a passive error guard on `res` so async socket resets
        // before/during consumption NEVER throw an uncaught EventEmitter 'error' crash!
        res.on('error', () => {
          // handled by consumer or safely suppressed after settlement
        });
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
        options.signal?.removeEventListener('abort', onAbort);
        resolve(res);
      }
    );

    // Round-25 P0: Separate TCP connect watchdog (15s)
    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!settled) {
        req.destroy(new TransientNetworkError(`TCP connect timed out after ${LLM_CONNECT_TIMEOUT_MS}ms`, 'CONNECT_TIMEOUT'));
      }
    }, LLM_CONNECT_TIMEOUT_MS);

    // Round-31 P1: Dedicated HTTP Headers / First-Response watchdog (default 85s < 120s gateway hard drop)
    let headersTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!settled) {
        req.destroy(
          new LlmHttpError(TTFT_TIMEOUT_MESSAGE, 504, {
            code: 'TTFT_TIMEOUT',
            errorType: 'headers_timeout',
          })
        );
      }
    }, headersTimeoutMs);

    req.setTimeout(0);
    req.on('socket', (socket) => {
      socket.setTimeout(0);
      socket.setKeepAlive(true, 15_000);
      const clearConnectWatchdog = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      if (!socket.connecting) {
        clearConnectWatchdog();
      } else {
        socket.once('connect', clearConnectWatchdog);
        socket.once('secureConnect', clearConnectWatchdog);
      }
    });

    const onAbort = () => {
      clearTimers();
      try {
        req.destroy();
      } catch {
        // ignore
      }
      try {
        activeRes?.destroy();
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        const e = new Error('Aborted');
        e.name = 'AbortError';
        reject(e);
      }
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err: NodeJS.ErrnoException) => {
      clearTimers();
      options.signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (options.signal?.aborted) {
        const e = new Error('Aborted');
        e.name = 'AbortError';
        reject(e);
        return;
      }
      if (err instanceof LlmHttpError || err instanceof TransientNetworkError) {
        reject(err);
        return;
      }
      const code = String(err.code || 'NETWORK_DISCONNECT').toUpperCase();
      reject(new TransientNetworkError(err.message || `HTTP stream connection failed (${code})`, code));
    });

    try {
      req.write(bodyBuf);
      req.end();
    } catch (writeErr) {
      clearTimers();
      options.signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(
          new TransientNetworkError(
            writeErr instanceof Error ? writeErr.message : String(writeErr),
            'NETWORK_DISCONNECT'
          )
        );
      }
    }
  });
}

async function readIncomingMessageText(res: http.IncomingMessage, maxBytes = 64_000): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of res) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total < maxBytes) {
        chunks.push(buf.subarray(0, Math.max(0, maxBytes - total)));
      }
      total += buf.byteLength;
    }
  } catch {
    // Gracefully return whatever partial error text arrived before upstream reset the socket
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function splitSystemPromptSegments(raw: string): string[] {
  return raw
    .split(PROMPT_DYNAMIC_BOUNDARY_RE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export interface LlmGatewayOptions {
  catalog: ProviderCatalog;
  credentials: CredentialsVault;
  imageManager?: ImageHighWaterManager;
  maxRetries?: number;
  headersTimeoutMs?: number;
  sseInitialIdleTimeoutMs?: number;
  sseActiveIdleTimeoutMs?: number;
  appVersion?: string;
}

export class LlmGateway {
  readonly catalog: ProviderCatalog;
  readonly credentials: CredentialsVault;
  readonly imageManager: ImageHighWaterManager;
  private readonly maxRetries: number;
  private readonly headersTimeoutMs: number;
  private readonly sseInitialIdleTimeoutMs: number;
  private readonly sseActiveIdleTimeoutMs: number;
  private readonly appVersion: string;
  private readonly anthropicCacheControlUnsupported = new Set<string>();

  constructor(options: LlmGatewayOptions) {
    this.catalog = options.catalog;
    this.credentials = options.credentials;
    this.imageManager = options.imageManager ?? new ImageHighWaterManager();
    this.maxRetries = options.maxRetries ?? 4;
    this.headersTimeoutMs = options.headersTimeoutMs ?? LLM_HEADERS_TIMEOUT_MS;
    this.sseInitialIdleTimeoutMs = options.sseInitialIdleTimeoutMs ?? LLM_HEADERS_TIMEOUT_MS;
    this.sseActiveIdleTimeoutMs = options.sseActiveIdleTimeoutMs ?? LLM_SSE_ACTIVE_IDLE_TIMEOUT_MS;
    this.appVersion = options.appVersion ?? LITE_CODE_APP_VERSION;
  }

  getContextWindow(providerId: LlmRequest['providerId'], modelId: string): number {
    return this.catalog.getModel(providerId, modelId)?.contextWindow ?? 262_144;
  }

  /**
   * Lightweight non-streaming short completion helper used for background tasks
   * like async 4-12 char session title summarization. Returns null when offline or on error.
   * Automatically injects `x-opencode-session` & custom `User-Agent` via `buildProtocolRequestHeaders`.
   */
  async completeShortText(params: {
    sessionId?: string;
    providerId: LlmRequest['providerId'];
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
  }): Promise<string | null> {
    const provider = this.catalog.getProvider(params.providerId);
    const model = this.catalog.getModel(params.providerId, params.modelId) ?? provider?.models[0];
    if (!provider || !model) return null;
    const apiKey = this.credentials.resolve(provider.apiKeyEnv);
    if (!apiKey) return null;

    const timeoutMs = params.timeoutMs ?? 8000;
    const maxTokens = params.maxTokens ?? 30;
    const temperature =
      typeof params.temperature === 'number' && Number.isFinite(params.temperature)
        ? Math.max(0, Math.min(2, params.temperature))
        : 0.2;
    const supportsTemperature = !/(?:^|\/)(?:o1|o3|o4)(?:[-._]|$)/i.test(model.id);

    const fetchWith429Retry = async (
      url: string,
      init: RequestInit,
      maxAttempts = 3
    ): Promise<Response | null> => {
      const deadline = Date.now() + timeoutMs;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const remaining = deadline - Date.now();
        if (remaining <= 200) return null;
        const res = await fetch(url, {
          ...init,
          signal: AbortSignal.timeout(remaining),
        });
        if (res.status !== 429 || attempt >= maxAttempts) {
          return res;
        }
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'));
        const waitMs = Math.min(
          Math.max(200, deadline - Date.now() - 300),
          computeRateLimitRetryDelayMs(attempt, retryAfter, 8_000)
        );
        if (waitMs <= 0) return res;
        await sleepAbortable(waitMs);
      }
      return null;
    };

    try {
      const normalizedBase = provider.baseUrl.replace(/\/+$/, '');
      if (provider.protocol === 'anthropic') {
        const url = normalizedBase.endsWith('/messages')
          ? normalizedBase
          : `${normalizedBase}/messages`;
        const headers = buildProtocolRequestHeaders({
          url,
          baseHeaders: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          sessionId: params.sessionId,
          fallbackScope: `aux:${params.providerId}:${model.id}`,
          appVersion: this.appVersion,
        });
        const res = await fetchWith429Retry(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: model.id,
            max_tokens: maxTokens,
            temperature,
            system: params.systemPrompt,
            messages: [{ role: 'user', content: params.userPrompt }],
          }),
        });
        if (!res || !res.ok) return null;
        const json = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
        const txt = (json.content ?? [])
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('')
          .trim();
        return txt || null;
      }

      const compat = resolveCompat(model, provider);
      const isResponsesEndpoint = normalizedBase.endsWith('/responses');
      const url =
        isResponsesEndpoint || normalizedBase.endsWith('/chat/completions')
          ? normalizedBase
          : `${normalizedBase}/chat/completions`;
      const headers = buildProtocolRequestHeaders({
        url,
        baseHeaders: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        sessionId: params.sessionId,
        fallbackScope: `aux:${params.providerId}:${model.id}`,
        appVersion: this.appVersion,
      });
      const body: Record<string, unknown> = isResponsesEndpoint
        ? {
            model: model.id,
            instructions: params.systemPrompt,
            input: params.userPrompt,
            max_output_tokens: maxTokens,
            ...(supportsTemperature ? { temperature } : {}),
          }
        : {
            model: model.id,
            stream: false,
            [compat.maxTokensField]: maxTokens,
            ...(supportsTemperature ? { temperature } : {}),
            messages: [
              { role: compat.supportsDeveloperRole ? 'developer' : 'system', content: params.systemPrompt },
              { role: 'user', content: params.userPrompt },
            ],
          };
      const res = await fetchWith429Retry(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      if (!res || !res.ok) return null;
      const json = (await res.json()) as {
        output_text?: string;
        output?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const nestedOutputText = Array.isArray(json.output)
        ? json.output
            .flatMap((o) => (Array.isArray(o?.content) ? o.content : []))
            .filter((c) => typeof c?.text === 'string')
            .map((c) => c.text!)
            .join('')
        : '';
      const txt = (json.output_text ?? (nestedOutputText || json.choices?.[0]?.message?.content))?.trim();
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
    // Round-31 P0: Sanitize cross-provider / historical dirty fields, tool-call pairing & bulky media
    const sanitized = sanitizeMessagesForProvider(evicted.messages, {
      targetProviderId: provider.id,
      targetModelId: model.id,
      targetProtocol: provider.protocol,
    });
    const preparedRequest: LlmRequest = {
      ...request,
      messages: sanitized.messages,
    };

    const apiKey = this.credentials.resolve(provider.apiKeyEnv);
    if (!apiKey) {
      // Built-in local offline simulation runtime when no API key is configured yet
      yield* this.streamOfflineDemo(preparedRequest, provider, model);
      return;
    }

    if (provider.protocol === 'anthropic') {
      const cacheKey = `${provider.id}:${provider.baseUrl}`;
      const allowCacheControl = !this.anthropicCacheControlUnsupported.has(cacheKey);
      const preparedBody = this.buildAnthropicBodyBuf(preparedRequest, model, allowCacheControl);
      try {
        yield* this.streamWithRetry(
          () => this.streamAnthropic(preparedRequest, provider, model, apiKey, preparedBody),
          preparedRequest.signal
        );
      } catch (err) {
        if (
          allowCacheControl &&
          err instanceof LlmHttpError &&
          err.statusCode === 400 &&
          /cache_control/i.test(`${err.message} ${err.rawDetail ?? ''}`)
        ) {
          // Relay endpoint does not accept cache_control fields -> strip cleanly and retry
          this.anthropicCacheControlUnsupported.add(cacheKey);
          const plainBody = this.buildAnthropicBodyBuf(preparedRequest, model, false);
          yield* this.streamWithRetry(
            () => this.streamAnthropic(preparedRequest, provider, model, apiKey, plainBody),
            preparedRequest.signal
          );
          return;
        }
        throw err;
      }
    } else {
      const compat = resolveCompat(model, provider);
      const wireMessages = buildOpenAICompatWireMessages(preparedRequest, {
        ...compat,
        supportsVision: model.supportsVision,
        supportsVideo: Boolean(model.supportsVideo || model.inputModalities?.includes('video')),
      });
      const body = buildOpenAICompatRequestBody({
        request: preparedRequest,
        provider,
        model,
        compat,
        wireMessages,
      });
      // Round-31 P0 Zero-OOM: Serialize request body ONCE and reuse the same Buffer across retries
      const bodyBuf = Buffer.from(JSON.stringify(body), 'utf8');
      yield* this.streamWithRetry(
        () => this.streamOpenAICompat(preparedRequest, provider, model, apiKey, bodyBuf),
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
      let yieldedContent = false;
      try {
        for await (const chunk of factory()) {
          // Timing telemetry precedes HTTP status inspection and must NOT block 429/5xx retries
          if (chunk.type !== 'timing' && chunk.type !== 'retry_wait') {
            yieldedContent = true;
          }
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
        const isRateLimited =
          err instanceof TransientNetworkError &&
          (err.code === 'RATE_LIMIT_429' || err.statusCode === 429);
        attempt += 1;
        if (yieldedContent || attempt > this.maxRetries || !isTransientLlmError(err)) {
          if (isRateLimited && attempt > this.maxRetries) {
            throw new LlmHttpError(
              `请求触发频率限制（429），已自动重试 ${this.maxRetries} 次仍受限，请稍后再试。(${err.message})`,
              429,
              { code: 'RATE_LIMIT_429', rawDetail: err.rawDetail }
            );
          }
          throw err;
        }
        const retryAfterMs = err instanceof TransientNetworkError ? err.retryAfterMs : undefined;
        const delayMs = isRateLimited
          ? computeRateLimitRetryDelayMs(attempt, retryAfterMs)
          : Math.min(16_000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 350);
        yield {
          type: 'retry_wait',
          attempt,
          maxAttempts: this.maxRetries,
          delayMs,
          reason: isRateLimited ? 'rate_limit' : err instanceof TransientNetworkError ? err.code : 'transient',
          statusCode: err instanceof TransientNetworkError ? err.statusCode : undefined,
        };
        await sleepAbortable(delayMs, signal);
      }
    }
  }

  private async *streamOpenAICompat(
    request: LlmRequest,
    provider: ProviderRouteConfig,
    model: ModelCatalogEntry,
    apiKey: string,
    bodyBuf: Buffer
  ): AsyncGenerator<LlmStreamChunk> {
    const normalizedBase = provider.baseUrl.replace(/\/+$/, '');
    const url =
      normalizedBase.endsWith('/chat/completions') || normalizedBase.endsWith('/responses')
        ? normalizedBase
        : `${normalizedBase}/chat/completions`;
    const headers = buildProtocolRequestHeaders({
      url,
      baseHeaders: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      sessionId: request.sessionId,
      appVersion: this.appVersion,
    });
    yield { type: 'timing', phase: 'request_sent', atMs: Date.now() };
    const response = await openKeepAliveStreamPost(url, {
      headers,
      bodyBuf,
      headersTimeoutMs: this.headersTimeoutMs,
      signal: request.signal,
    });
    yield { type: 'timing', phase: 'connected', atMs: Date.now() };

    const status = response.statusCode ?? 0;
    if (status === 413) {
      const txt = await readIncomingMessageText(response);
      throw new ContextOverflowError(formatLlmError(413, txt).summary, 413);
    }
    if (status < 200 || status >= 300) {
      const txt = await readIncomingMessageText(response);
      if (/context_length_exceeded|maximum context length|too many tokens/i.test(txt)) {
        throw new ContextOverflowError(formatLlmError(status, txt).summary, status);
      }
      const formatted = formatLlmError(status, txt);
      const retryAfterMs = parseRetryAfterMs(response.headers['retry-after']);
      const rateLimited = isRateLimitError(status, txt, formatted.errorCode);
      if (rateLimited || status === 408 || (status >= 500 && status <= 599)) {
        const code = rateLimited ? 'RATE_LIMIT_429' : `UPSTREAM_${status}`;
        throw new TransientNetworkError(
          formatted.summary,
          code,
          rateLimited ? 429 : status,
          formatted.rawDetail,
          retryAfterMs ?? undefined
        );
      }
      throw new LlmHttpError(formatted.summary, status, {
        rawDetail: formatted.rawDetail,
        errorType: formatted.errorType,
        code: formatted.errorCode,
      });
    }

    const usage: LlmUsage = {
      inputTokens: estimateTokens(request.systemPrompt) + estimateMessagesTokens(request.messages),
      outputTokens: 0,
      cachedTokens: 0,
      contextWindow: model.contextWindow,
    };

    const activeTools = new Map<number, { id: string; name: string; args: string }>();
    let stopReason: LlmStopReason = 'end_turn';

    for await (const dataLine of iterateSseData(
      response,
      {
        initialIdleTimeoutMs: this.sseInitialIdleTimeoutMs,
        activeIdleTimeoutMs: this.sseActiveIdleTimeoutMs,
      },
      request.signal
    )) {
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

  private buildAnthropicBodyBuf(
    request: LlmRequest,
    model: ModelCatalogEntry,
    includeCacheControl = true
  ): Buffer {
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
    const cacheTag = includeCacheControl ? { cache_control: { type: 'ephemeral' } } : {};
    const body: Record<string, unknown> = {
      model: model.id,
      max_tokens: effectiveMaxTokens,
      stream: true,
      system:
        systemSegments.length > 0
          ? systemSegments.map((seg) => ({
              type: 'text',
              text: seg,
              ...cacheTag,
            }))
          : [
              {
                type: 'text',
                text: request.systemPrompt,
                ...cacheTag,
              },
            ],
      messages: wireMessages,
    };

    if (request.tools.length > 0) {
      body.tools = request.tools.map((t, idx) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
        ...(includeCacheControl && idx === request.tools.length - 1
          ? { cache_control: { type: 'ephemeral' } }
          : {}),
      }));
    }

    if (resolvedBudget) {
      body.thinking = { type: 'enabled', budget_tokens: resolvedBudget };
    }
    return Buffer.from(JSON.stringify(body), 'utf8');
  }

  private async *streamAnthropic(
    request: LlmRequest,
    provider: ProviderRouteConfig,
    model: ModelCatalogEntry,
    apiKey: string,
    bodyBuf: Buffer
  ): AsyncGenerator<LlmStreamChunk> {
    const normalizedBase = provider.baseUrl.replace(/\/+$/, '');
    const url = normalizedBase.endsWith('/messages')
      ? normalizedBase
      : `${normalizedBase}/messages`;
    const headers = buildProtocolRequestHeaders({
      url,
      baseHeaders: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      sessionId: request.sessionId,
      appVersion: this.appVersion,
    });
    yield { type: 'timing', phase: 'request_sent', atMs: Date.now() };
    const response = await openKeepAliveStreamPost(url, {
      headers,
      bodyBuf,
      headersTimeoutMs: this.headersTimeoutMs,
      signal: request.signal,
    });
    yield { type: 'timing', phase: 'connected', atMs: Date.now() };

    const status = response.statusCode ?? 0;
    if (status === 413) {
      const txt = await readIncomingMessageText(response);
      throw new ContextOverflowError(formatLlmError(413, txt).summary, 413);
    }
    if (status < 200 || status >= 300) {
      const txt = await readIncomingMessageText(response);
      if (/prompt is too long|context window/i.test(txt)) {
        throw new ContextOverflowError(formatLlmError(status, txt).summary, status);
      }
      const formatted = formatLlmError(status, txt);
      const retryAfterMs = parseRetryAfterMs(response.headers['retry-after']);
      const rateLimited = isRateLimitError(status, txt, formatted.errorCode);
      if (rateLimited || status === 408 || (status >= 500 && status <= 599)) {
        const code = rateLimited ? 'RATE_LIMIT_429' : `UPSTREAM_${status}`;
        throw new TransientNetworkError(
          formatted.summary,
          code,
          rateLimited ? 429 : status,
          formatted.rawDetail,
          retryAfterMs ?? undefined
        );
      }
      throw new LlmHttpError(formatted.summary, status, {
        rawDetail: formatted.rawDetail,
        errorType: formatted.errorType,
        code: formatted.errorCode,
      });
    }

    const usage: LlmUsage = {
      inputTokens: estimateTokens(request.systemPrompt) + estimateMessagesTokens(request.messages),
      outputTokens: 0,
      cachedTokens: 0,
      contextWindow: model.contextWindow,
    };

    const blocks = new Map<number, { type: string; id?: string; name?: string; args: string }>();
    let stopReason: LlmStopReason = 'end_turn';

    for await (const dataLine of iterateSseData(
      response,
      {
        initialIdleTimeoutMs: this.sseInitialIdleTimeoutMs,
        activeIdleTimeoutMs: this.sseActiveIdleTimeoutMs,
      },
      request.signal
    )) {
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
   * Local zero-key interactive runtime: exercises the REAL Lite Code loop,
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
      `当前运行在 **Lite Code** 微内核本地演练通道（选中模型：\`${provider.label} / ${model.name}\`，推理档位：\`${request.reasoningEffort}\`，KV Cache 静态前缀已锁定）。`,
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
  timeouts: number | { initialIdleTimeoutMs: number; activeIdleTimeoutMs: number } = {
    initialIdleTimeoutMs: LLM_SSE_IDLE_TIMEOUT_MS,
    activeIdleTimeoutMs: LLM_SSE_ACTIVE_IDLE_TIMEOUT_MS,
  },
  signal?: AbortSignal
): AsyncGenerator<string> {
  const initialIdleMs =
    typeof timeouts === 'number' ? timeouts : timeouts.initialIdleTimeoutMs;
  const activeIdleMs =
    typeof timeouts === 'number' ? Math.min(timeouts, LLM_SSE_ACTIVE_IDLE_TIMEOUT_MS) : timeouts.activeIdleTimeoutMs;
  const decoder = new TextDecoder();
  let buffer = '';
  let receivedAnyData = false;
  const iterator = res[Symbol.asyncIterator]();

  const onAbort = () => {
    try {
      res.destroy();
    } catch {
      // ignore
    }
  };
  let streamErr: Error | null = null;
  const onResError = (err: Error) => {
    streamErr = err;
  };
  res.on('error', onResError);
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        const e = new Error('Aborted');
        e.name = 'AbortError';
        throw e;
      }
      if (streamErr) {
        throw streamErr;
      }
      const currentIdleMs = receivedAnyData ? activeIdleMs : initialIdleMs;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let nextChunk: IteratorResult<Buffer | string>;
      try {
        nextChunk = await Promise.race([
          iterator.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              try {
                res.destroy();
              } catch {
                // ignore
              }
              if (!receivedAnyData) {
                reject(
                  new LlmHttpError(TTFT_TIMEOUT_MESSAGE, 504, {
                    code: 'TTFT_TIMEOUT',
                    errorType: 'ttft_timeout',
                  })
                );
              } else {
                reject(
                  new TransientNetworkError(
                    `LLM SSE stream stalled for ${Math.max(1, Math.round(currentIdleMs / 1000))}s with no incoming chunks`,
                    'SSE_IDLE_TIMEOUT'
                  )
                );
              }
            }, currentIdleMs);
          }),
        ]);
      } catch (err: any) {
        if (signal?.aborted) {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          throw e;
        }
        if (err instanceof LlmHttpError || err instanceof TransientNetworkError) throw err;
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
          if (data) {
            receivedAnyData = true;
            yield data;
          }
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
    res.off('error', onResError);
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
