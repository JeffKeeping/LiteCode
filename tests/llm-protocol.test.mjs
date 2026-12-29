import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  buildClientUserAgent,
  buildProtocolRequestHeaders,
  classifyLlmErrorCode,
  computeRateLimitRetryDelayMs,
  CredentialsVault,
  deriveOpenCodeSessionHeader,
  formatLlmError,
  ImageHighWaterManager,
  inferMaxModelCapabilities,
  isOpenCodeEndpoint,
  isRateLimitError,
  LlmGateway,
  LlmHttpError,
  parseRetryAfterMs,
  ProviderCatalog,
  resolveCompat,
  sanitizeMessagesForProvider,
  splitSystemPromptSegments,
} from '../packages/llm/dist/index.js';
import { LiteAgentRuntime } from '../packages/host-rpc/dist/index.js';
import { cleanupTmpDir, makeTmpDir } from './_helpers.mjs';

test('OpenCode Go dynamic headers, custom User-Agent & untruncated JSON error parsing', () => {
  assert.equal(isOpenCodeEndpoint('https://opencode.ai/zen/go/v1/chat/completions'), true);
  assert.equal(isOpenCodeEndpoint('https://zen.opencode.ai/go/v1/responses'), true);
  assert.equal(isOpenCodeEndpoint('https://fake-opencode.ai/v1/chat/completions'), false);
  assert.equal(isOpenCodeEndpoint('https://api.openai.com/v1/chat/completions'), false);

  const sesA1 = deriveOpenCodeSessionHeader('sess_alpha');
  const sesA2 = deriveOpenCodeSessionHeader('sess_alpha');
  const sesB = deriveOpenCodeSessionHeader('sess_beta');
  assert.match(sesA1, /^ses_[0-9a-f]{32}$/);
  assert.equal(sesA1, sesA2);
  assert.notEqual(sesA1, sesB);

  const ua = buildClientUserAgent();
  assert.match(ua, /^LiteCode\/\d+\.\d+\.\d+/);
  assert.equal(/undici|node-fetch|openai\/js/i.test(ua), false);

  for (const url of [
    'https://opencode.ai/zen/go/v1/chat/completions',
    'https://opencode.ai/zen/go/v1/responses',
    'https://opencode.ai/zen/go/v1/messages',
  ]) {
    const h = buildProtocolRequestHeaders({
      url,
      baseHeaders: { 'Content-Type': 'application/json' },
      sessionId: 'sess_alpha',
    });
    assert.equal(h['x-opencode-session'], sesA1);
    assert.equal(h['User-Agent'], ua);
  }
  const nonOc = buildProtocolRequestHeaders({
    url: 'https://api.deepseek.com/v1/chat/completions',
    baseHeaders: { 'Content-Type': 'application/json' },
    sessionId: 'sess_alpha',
  });
  assert.equal(nonOc['x-opencode-session'], undefined);

  const long402 = JSON.stringify({
    error: {
      type: 'PaymentRequiredError',
      code: 'add_balance',
      message: `${'Account balance check failed. '.repeat(18)}https://opencode.ai/billing`,
    },
  });
  const parsed402 = formatLlmError(402, long402);
  assert.match(parsed402.summary, /402/);
  assert.ok(parsed402.summary.includes('https://opencode.ai/billing'));
  assert.equal(parsed402.errorCode, 'add_balance');
  assert.equal(parsed402.summary.includes('{"error":'), false);
  assert.equal(classifyLlmErrorCode(new LlmHttpError(parsed402.summary, 402)), 'PAYMENT_REQUIRED_402');
});

test('3-tier context window sync, 1M families, startup cache refresh & quick-switch ceiling', async () => {
  // Tier 1: Upstream metadata takes direct priority (numbers, strings, nested keys)
  assert.equal(inferMaxModelCapabilities('m', { limit: { context: 204_800 } }).contextWindow, 204_800);
  assert.equal(inferMaxModelCapabilities('m', { limits: { context: '1M' } }).contextWindow, 1_000_000);
  assert.equal(
    inferMaxModelCapabilities('m', { top_provider: { context_length: '1048576' } }).contextWindow,
    1_048_576
  );
  assert.equal(inferMaxModelCapabilities('m', { max_input_tokens: 1_000_000 }).contextWindow, 1_000_000);

  // Tier 2: Model-family accurate defaults & 1M families
  assert.equal(inferMaxModelCapabilities('deepseek-reasoner').contextWindow, 131_072);
  assert.equal(inferMaxModelCapabilities('kimi-k2.5').contextWindow, 262_144);
  assert.equal(inferMaxModelCapabilities('claude-sonnet-4-5').contextWindow, 200_000);
  for (const id1M of [
    'deepseek-v4.1-flash-fast',
    'minimax-m4',
    'claude-opus-4-6',
    'qwen3.5-plus',
    'glm-4-long',
    'grok-4',
    'gemini-3-flash',
    'gpt-4.1',
  ]) {
    assert.ok(inferMaxModelCapabilities(id1M).contextWindow >= 1_000_000, `${id1M} should infer >= 1M`);
  }

  // Tier 3: Startup stale cache refresh + quick-switch + ceiling clamp + scanProvider manual preservation
  const home = makeTmpDir('llm-ctx');
  let rt = new LiteAgentRuntime({ homeDir: home });
  let rt2 = null;
  let mockSrv = null;
  try {
    mockSrv = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'deepseek-v4.1-flash-fast', limit: { context: 1_000_000, output: 65_536 } },
              { id: 'minimax-m4', context_length: 1_000_000 },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const port = mockSrv.address().port;

    const added = rt.addProvider({
      mode: 'custom',
      label: 'Context Sync Provider',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai',
      apiKey: 'sk-ctx',
      models: [
        { id: 'deepseek-v4.1-flash-fast', contextWindow: 262_144, isContextManuallyEdited: false },
        { id: 'minimax-m4', contextWindow: 200_000, isContextManuallyEdited: true },
      ],
    });
    await rt.dispose();
    rt = null;

    // Cold restart auto-upgrades unedited stale 262K -> 1M, preserves manual 200K
    rt2 = new LiteAgentRuntime({ homeDir: home });
    assert.equal(rt2.catalog.getModel(added.provider.id, 'deepseek-v4.1-flash-fast')?.contextWindow, 1_000_000);
    assert.equal(rt2.catalog.getModel(added.provider.id, 'minimax-m4')?.contextWindow, 200_000);

    // Quick-switch 1M -> 300K syncs live getContextWindow + session tokenMeter utilization
    const sess = rt2.createSession({ workspacePath: home, reuseBlank: false });
    rt2.store.append(sess.id, {
      type: 'assistant/message',
      source: 'assistant',
      payload: {
        text: 'ok',
        usage: { inputTokens: 150_000, outputTokens: 1000, cachedTokens: 0, contextWindow: 1_000_000 },
      },
    });
    const sw = rt2.setModelContextWindow({
      providerId: added.provider.id,
      modelId: 'deepseek-v4.1-flash-fast',
      contextWindow: 300_000,
      sessionId: sess.id,
    });
    assert.equal(sw.contextWindow, 300_000);
    assert.equal(sw.maxContextWindow, 1_000_000);
    assert.equal(sw.isContextManuallyEdited, true);
    assert.equal(rt2.llm.getContextWindow(added.provider.id, 'deepseek-v4.1-flash-fast'), 300_000);
    assert.equal(rt2.projections.getSnapshot(sess.id).values.tokenMeter.utilization, 0.5);

    // Re-fetch preserves manual 300K while keeping 1M ceiling; exceeding ceiling clamps to 1M
    const scanned = await rt2.scanProvider(added.provider.id);
    const ds = scanned.models.find((m) => m.id === 'deepseek-v4.1-flash-fast');
    assert.equal(ds?.contextWindow, 300_000);
    assert.equal(ds?.maxContextWindow, 1_000_000);

    const clamped = rt2.setModelContextWindow({
      providerId: added.provider.id,
      modelId: 'deepseek-v4.1-flash-fast',
      contextWindow: 2_500_000,
      sessionId: sess.id,
    });
    assert.equal(clamped.contextWindow, 1_000_000);
  } finally {
    if (rt) await rt.dispose();
    if (rt2) await rt2.dispose();
    if (mockSrv) {
      mockSrv.closeAllConnections?.();
      await new Promise((r) => mockSrv.close(r));
    }
    cleanupTmpDir(home);
  }
});

test('Cross-provider context sanitizer, compat cascade, credentials isolation & image eviction', () => {
  const dirty = [
    { role: 'user', content: 'analyze repo' },
    {
      role: 'assistant',
      sourceProviderId: 'deepseek',
      sourceModelId: 'deepseek-reasoner',
      content: [
        { type: 'thinking', thinking: 'private chain of thought', signature: 'sig_123' },
        { type: 'text', text: 'checking file' },
        { type: 'tool_use', id: 'call!weird#99', name: 'read_file', input: { path: 'a.ts' } },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'call!weird#99',
      toolName: 'read_file',
      content: 'file contents',
    },
    {
      role: 'tool',
      toolCallId: 'orphan_call_404',
      toolName: 'list_dir',
      content: 'orphan result',
    },
  ];
  const res = sanitizeMessagesForProvider(dirty, {
    targetProviderId: 'anthropic',
    targetModelId: 'claude-sonnet-4-5',
  });
  const asst = res.messages.find((m) => m.role === 'assistant');
  assert.ok(Array.isArray(asst.content));
  assert.equal(asst.content.some((b) => b.type === 'thinking'), false, 'Cross-provider thinking must be stripped');
  const toolUse = asst.content.find((b) => b.type === 'tool_use');
  const toolRes = res.messages.find((m) => m.role === 'tool');
  assert.equal(toolUse.id, toolRes.toolCallId, 'Normalized tool_call_id must match paired tool result');
  assert.equal(res.messages.filter((m) => m.role === 'tool').length, 1, 'Orphan tool result must be dropped');

  // Compat cascade & credentials vault child-env sanitization
  const catalog = new ProviderCatalog();
  const openai = catalog.getProvider('openai');
  const o3 = catalog.getModel('openai', 'o3');
  assert.equal(resolveCompat(o3, openai).maxTokensField, 'max_completion_tokens');

  const home = makeTmpDir('llm-vault');
  try {
    const vault = new CredentialsVault(home);
    vault.setSecret('OPENAI_API_KEY', 'sk-secret-xyz');
    const cleanEnv = vault.sanitizeChildEnv({ PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret-xyz' });
    assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
  } finally {
    cleanupTmpDir(home);
  }

  // Image high-water eviction
  const mgr = new ImageHighWaterManager({ maxImageCount: 2, quantumEvictCount: 1, quantumEvictBytes: 1 });
  const msgs = [1, 2, 3].map((n) => ({
    role: 'user',
    content: [{ type: 'image', mimeType: 'image/png', base64: `img_${n}` }],
  }));
  const evicted = mgr.applyHighWaterEviction(msgs);
  assert.equal(evicted.evictedCount, 1);

  // Prompt Cache static/dynamic boundary splitting
  const segs = splitSystemPromptSegments('STATIC_CORE\n\n<!-- __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ -->\n\nDYNAMIC_SESSION');
  assert.deepEqual(segs, ['STATIC_CORE', 'DYNAMIC_SESSION']);
});

test('HTTP 429 rate-limit auto-retry: Retry-After header, exponential backoff cap, stream recovery & instant AbortController cancel', async () => {
  // 1) Pure Retry-After & exponential backoff helpers
  assert.equal(parseRetryAfterMs('4'), 4000);
  assert.equal(parseRetryAfterMs('99'), 30_000);
  const futureDate = new Date(Date.now() + 5000).toUTCString();
  const dateWait = parseRetryAfterMs(futureDate);
  assert.ok(dateWait !== null && dateWait >= 3000 && dateWait <= 6000);
  assert.equal(computeRateLimitRetryDelayMs(1, 3500), 3500);
  assert.equal(computeRateLimitRetryDelayMs(1, null, 30_000, () => 0), 2000);
  assert.equal(computeRateLimitRetryDelayMs(2, null, 30_000, () => 0), 4000);
  assert.equal(computeRateLimitRetryDelayMs(3, null, 30_000, () => 0), 8000);
  assert.equal(computeRateLimitRetryDelayMs(4, null, 30_000, () => 0), 16_000);
  assert.equal(computeRateLimitRetryDelayMs(6, null, 30_000, () => 0), 30_000);
  assert.equal(isRateLimitError(429, ''), true);
  assert.equal(isRateLimitError(403, '{"error":{"code":"rate_limit_exceeded"}}', 'rate_limit_exceeded'), true);

  // 2) Live streaming recovery across two 429 responses + instant abort during wait
  const home = makeTmpDir('llm-429');
  let reqCount = 0;
  let mockSrv = null;
  try {
    mockSrv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        reqCount += 1;
        if (reqCount <= 2) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.3' });
          res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Too many requests' } }));
          return;
        }
        if (reqCount === 3) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '恢复成功' }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        // 4th request returns long Retry-After so abort test cancels immediately
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '20' });
        res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Long wait' } }));
      });
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const port = mockSrv.address().port;

    const vault = new CredentialsVault(home);
    vault.setSecret('MOCK_429_KEY', 'sk-429-test');
    const catalog = new ProviderCatalog([
      {
        id: 'mock429',
        label: 'Mock 429',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKeyEnv: 'MOCK_429_KEY',
        models: [
          {
            id: 'test-model',
            name: 'Test Model',
            contextWindow: 128_000,
            maxOutputTokens: 4096,
            supportsTools: true,
            supportsVision: false,
            effortWireMap: {},
          },
        ],
      },
    ]);
    const gw = new LlmGateway({ catalog, credentials: vault, maxRetries: 4 });

    const retryEvents = [];
    let finalText = '';
    for await (const chunk of gw.stream({
      sessionId: 's429',
      providerId: 'mock429',
      modelId: 'test-model',
      reasoningEffort: 'off',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })) {
      if (chunk.type === 'retry_wait') retryEvents.push(chunk);
      if (chunk.type === 'text_delta') finalText += chunk.text;
    }
    assert.equal(reqCount, 3, 'Must retry twice on 429 and succeed on 3rd attempt');
    assert.equal(retryEvents.length, 2);
    assert.equal(retryEvents[0].attempt, 1);
    assert.equal(retryEvents[1].attempt, 2);
    assert.equal(finalText, '恢复成功');

    // Abort mid-backoff cancels immediately (<300ms instead of waiting 20s)
    const ac = new AbortController();
    const t0 = Date.now();
    await assert.rejects(async () => {
      for await (const chunk of gw.stream({
        sessionId: 's429_abort',
        providerId: 'mock429',
        modelId: 'test-model',
        reasoningEffort: 'off',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: ac.signal,
      })) {
        if (chunk.type === 'retry_wait') {
          setTimeout(() => ac.abort(), 30);
        }
      }
    }, (err) => err && err.name === 'AbortError');
    assert.ok(Date.now() - t0 < 1500, 'AbortController must immediately interrupt 429 retry wait');
  } finally {
    if (mockSrv) {
      mockSrv.closeAllConnections?.();
      await new Promise((r) => mockSrv.close(r));
    }
    cleanupTmpDir(home);
  }
});
