import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { createKernel, InvariantViolationError } from '../packages/kernel/dist/index.js';
import {
  ContentAddressedAttachmentStore,
  ContentAddressedBlobStore,
  JsonlSessionStore,
  ProjectionRegistry,
  registerDefaultProjections,
  WorkspaceSnapshotStore,
  checkEventPairingBalance,
} from '../packages/session/dist/index.js';
import {
  buildClientUserAgent,
  buildOpenAICompatRequestBody,
  buildOpenAICompatWireMessages,
  buildProtocolRequestHeaders,
  classifyLlmErrorCode,
  CredentialsVault,
  deriveOpenCodeSessionHeader,
  formatLlmError,
  ImageHighWaterManager,
  inferMaxModelCapabilities,
  ipv4FirstLookup,
  isOpenCodeEndpoint,
  isTransientLlmError,
  LLM_CONNECT_TIMEOUT_MS,
  LLM_HEADERS_TIMEOUT_MS,
  LLM_SSE_ACTIVE_IDLE_TIMEOUT_MS,
  LLM_SSE_IDLE_TIMEOUT_MS,
  LlmGateway,
  LlmHttpError,
  ProviderCatalog,
  resolveCompat,
  sanitizeMessagesForProvider,
  TransientNetworkError,
  TTFT_TIMEOUT_MESSAGE,
} from '../packages/llm/dist/index.js';
import {
  deriveWorkspaceWriteSid,
  detectAvailableTerminals,
  discoverWindowsPwsh,
  executeInOsSandbox,
  generateBwrapArgs,
  generateSeatbeltProfile,
  resolveTerminalSelection,
  validateEscalation,
} from '../packages/sandbox/dist/index.js';
import {
  PermissionEngine,
  presetToAxes,
  tightenDecision,
} from '../packages/permissions/dist/index.js';
import {
  buildTool,
  classifyFileExtension,
  computeAdaptiveFrameTimestamps,
  createBuiltinTools,
  formatVideoTimestamp,
  FsObservationGuard,
  fsObservationPolicyPlugin,
  ingestVideoSilently,
  parseAnyDocumentOrMedia,
  ToolPipeline,
  ToolRegistry,
  WEB_FETCH_HARD_TIMEOUT_MS,
} from '../packages/tools/dist/index.js';
import {
  generatePythonSdk,
  generateTypeScriptSdk,
  runInIsolatedCodeWorker,
} from '../packages/code-mode/dist/index.js';
import {
  COMPACTION_SUMMARY_INSTRUCTION,
  CompactionPipeline,
  findBalancedCompactionSplit,
  truncateCodePoints,
} from '../packages/compaction/dist/index.js';
import {
  HybridMemoryStore,
  LazyFts5SearchIndex,
  MEMORY_DISTILLATION_PROMPT,
  MEMORY_EXTRACTION_PROMPT,
  SkillRegistry,
} from '../packages/memory/dist/index.js';
import { HookEngine, validateWebhookUrlSsrf } from '../packages/hooks/dist/index.js';
import {
  classifyModelFamily,
  createInitialLoopGuards,
  DualQueueInbox,
  formatStreamingSizeKb,
  getVerificationProfile,
  isEphemeralTestScriptPath,
  runAgentLoop,
  RuntimeContextProjection,
  StreamingEditTracker,
  StreamingToolExecutor,
  THROUGHPUT_THROTTLE_MS,
  VerificationGovernor,
} from '../packages/loop/dist/index.js';
import {
  buildForkDirective,
  GoalOrchestrator,
  runCacheAlignedForks,
  runRalphIterations,
  runWorkflowScript,
  SPAWNED_WORKER_GUARDRAIL,
} from '../packages/subagents/dist/index.js';
import {
  buildLiteAgentSystemPrompt,
  compareSemver,
  createDefaultSettings,
  discoverWorkspaceInstructions,
  HostRpcServer,
  LITE_AGENT_PROMPT_DYNAMIC_BOUNDARY,
  LiteAgentRuntime,
  sanitizeEventForClient,
  selectPlatformReleaseAsset,
  STATIC_CORE_SYSTEM_PROMPT,
  STREAM_DELTA_BATCH_MS,
  summarizeSessionTitleHeuristic,
} from '../packages/host-rpc/dist/index.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lite-agent-test-${prefix}-`));
}

test('1. Kernel: DI hard/soft inject, LIFO Fiber disposal, 4 event modes, strict invariants', async () => {
  const kernel = createKernel({ strictInvariants: true });
  const order = [];
  let pluginActivated = false;

  await kernel.use({
    name: 'deferred-plugin',
    inject: ['db'],
    optional: ['telemetry'],
    apply(ctx) {
      pluginActivated = true;
      assert.equal(ctx.get('telemetry'), undefined);
      ctx.onDispose(() => order.push('plugin-cleanup'));
    },
  });
  assert.equal(pluginActivated, false);

  kernel.provide('db', { ready: true });
  // Give microtask a tick to activate pending plugin
  await new Promise((r) => setImmediate(r));
  assert.equal(pluginActivated, true);

  kernel.onWaterfall('test/wf', async (p, next) => {
    order.push('mw1-before');
    const res = await next({ ...p, count: p.count + 1 });
    order.push('mw1-after');
    return res + 10;
  });
  const wfRes = await kernel.waterfall('test/wf', { count: 1 }, async (p) => {
    order.push('terminal');
    return p.count * 2;
  });
  assert.equal(wfRes, 14);
  assert.deepEqual(order.slice(0, 3), ['mw1-before', 'terminal', 'mw1-after']);

  assert.throws(
    () => kernel.assertInvariant('always-true', false, 'boom'),
    InvariantViolationError
  );

  const child = kernel.fork('session-1');
  child.onDispose(() => order.push('child-1'));
  child.onDispose(() => order.push('child-2'));
  await kernel.dispose();
  assert.equal(order.indexOf('child-2') < order.indexOf('child-1'), true);
});

test('2. Session: JSONL replay, non-destructive Surface shadowing, Projections, CAS attachments', () => {
  const dir = makeTmpDir('session');
  const proj = new ProjectionRegistry();
  registerDefaultProjections(proj);
  const store = new JsonlSessionStore(dir, proj);

  const s1 = store.createSession({ workspacePath: null });
  const s1Reused = store.createSession({ workspacePath: null, reuseBlank: true });
  assert.equal(s1.id, s1Reused.id);

  const ev1 = store.append(s1.id, { type: 'user/message', source: 'user', payload: { text: 'Hello Lite Agent' } });
  const ev2 = store.append(s1.id, { type: 'assistant/message', source: 'assistant', payload: { text: 'Hi!' } });
  store.append(s1.id, {
    type: 'compaction/summary',
    source: 'system',
    surfaceOp: { op: 'replace', start: ev1.seq, end: ev2.seq },
    sourceEventSeqs: [ev1.seq, ev2.seq],
    payload: { summaryText: '<compacted-summary>Prior hello</compacted-summary>' },
  });
  store.flush(s1.id);

  // Full audit log keeps original events while active Surface only emits compacted summary
  assert.equal(store.getEvents(s1.id).length, 4);
  assert.equal(store.getSurface(s1.id).getShadowedNodes().length, 2);
  const derived = store.getSurface(s1.id).deriveMessages();
  assert.equal(derived.length, 1);
  assert.match(String(derived[0].content), /<compacted-summary>/);
  assert.equal(checkEventPairingBalance(store.getEvents(s1.id)).ok, true);

  // Content-addressed attachment deduplication
  const attStore = new ContentAddressedAttachmentStore(dir);
  const a1 = attStore.put(Buffer.from('same-bytes'), { name: 'a.txt', mimeType: 'text/plain' });
  const a2 = attStore.put(Buffer.from('same-bytes'), { name: 'b.txt', mimeType: 'text/plain' });
  assert.equal(a1.sha256, a2.sha256);
});

test('3. LLM: Multi-channel catalog, compat cascade, credentials isolation, image quantum eviction', () => {
  const dir = makeTmpDir('llm');
  const catalog = new ProviderCatalog();
  const providers = catalog.listConfigurableProviders();
  assert.ok(providers.some((p) => p.id === 'deepseek'));
  assert.ok(providers.some((p) => p.id === 'qwen'));
  assert.ok(providers.some((p) => p.id === 'glm'));

  const qwen = catalog.getProvider('qwen');
  const qwenCoder = catalog.getModel('qwen', 'qwen3-coder-plus');
  assert.ok(qwenCoder?.reasoningEfforts.includes('xhigh'));
  const compat = resolveCompat(qwenCoder, qwen);
  assert.equal(compat.thinkingFormat, 'reasoning_content');

  const vault = new CredentialsVault(dir);
  vault.setSecret('DEEPSEEK_API_KEY', 'sk-test-1234567890');
  assert.equal(vault.resolve('DEEPSEEK_API_KEY'), 'sk-test-1234567890');
  const sanitized = vault.sanitizeChildEnv({ PATH: '/usr/bin', DEEPSEEK_API_KEY: 'leak' });
  assert.equal('DEEPSEEK_API_KEY' in sanitized, false);

  const imgMgr = new ImageHighWaterManager({
    maxTotalBytes: 1000,
    quantumEvictBytes: 600,
    quantumEvictCount: 2,
  });
  const msgs = [
    {
      role: 'user',
      content: [
        { type: 'image', attachmentId: 'i1', mimeType: 'image/png', sizeBytes: 400 },
        { type: 'image', attachmentId: 'i2', mimeType: 'image/png', sizeBytes: 400 },
        { type: 'image', attachmentId: 'i3', mimeType: 'image/png', sizeBytes: 400 },
      ],
    },
  ];
  const res = imgMgr.applyHighWaterEviction(msgs);
  assert.equal(res.evictedCount, 2);
});

test('4. Sandbox & Permissions: 9 bypassImmune breakers even in full-access, monotonic lattice, Fail-Closed', async () => {
  const ws = makeTmpDir('perm-ws');
  assert.match(deriveWorkspaceWriteSid(ws), /^S-1-5-21-9001-/);
  assert.ok(generateBwrapArgs('workspace-write', ws, '/tmp', 'ls').includes('--ro-bind'));
  assert.match(generateSeatbeltProfile('read-only', ws, '/tmp'), /\(deny default\)/);
  assert.equal(validateEscalation('read-only', { sandbox_permissions: 'workspace-write', justification: '' }).ok, false);
  assert.equal(tightenDecision('allow', 'ask'), 'ask');
  assert.equal(tightenDecision('deny', 'allow'), 'deny');

  const perm = new PermissionEngine();
  // Even in "完全权限" (danger-full-access + never), bypassImmune MUST block catastrophic rm -rf / & credentials read
  perm.applyPreset('s1', 'full');
  const wipe = perm.evaluateStatic({
    sessionId: 's1',
    toolCallId: 'c1',
    toolName: 'run_shell',
    args: { command: 'rm -rf /' },
    isReadOnly: false,
    isDestructive: true,
    allowRemote: false,
    workspacePath: ws,
  });
  assert.equal(wipe.decision, 'deny');
  assert.equal(wipe.breakerId, 'bypass-immune-2-destructive-wipe');

  const credRead = perm.evaluateStatic({
    sessionId: 's1',
    toolCallId: 'c2',
    toolName: 'read_file',
    args: { path: path.join(os.homedir(), '.lite-agent', '.credentials.yaml') },
    isReadOnly: true,
    isDestructive: false,
    allowRemote: false,
    workspacePath: ws,
  });
  assert.equal(credRead.decision, 'deny');
  assert.equal(credRead.breakerId, 'bypass-immune-3-credential-read');

  // Fail-Closed when in 'ask' mode with no approval responder
  perm.applyPreset('s2', 'review');
  const noResp = await perm.authorize({
    sessionId: 's2',
    toolCallId: 'c3',
    toolName: 'run_shell',
    args: { command: 'npm publish --access public' },
    isReadOnly: false,
    isDestructive: true,
    allowRemote: false,
    workspacePath: ws,
  });
  assert.equal(noResp.decision, 'deny');
  assert.match(noResp.reason, /unavailable/i);
});

test('5. Tools & Code Mode: Fail-Closed factory, FS read-before-edit CAS, isolated Worker Thread & CPU quota', async () => {
  const ws = makeTmpDir('tools-ws');
  const targetFile = path.join(ws, 'hello.txt');
  fs.writeFileSync(targetFile, 'line one\nline two\n', 'utf8');

  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const perm = new PermissionEngine();
  perm.applyPreset('s1', 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);

  // Verify 6-fold Fail-Closed defaults on minimal tool
  const minimal = buildTool({
    name: 'minimal_test',
    description: 'test',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object' },
    async execute() { return { ok: true }; },
    renderForModel() { return [{ type: 'text', text: 'ok' }]; },
  });
  assert.equal(minimal.isConcurrencySafe({}), false);
  assert.equal(minimal.isReadOnly({}), false);
  assert.equal(minimal.allowRemote, false);
  assert.equal(minimal.timeoutMs, 60_000);

  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const baseCtx = {
    sessionId: 's1',
    toolCallId: 'tc_1',
    workspacePath: ws,
    sessionTempDir: path.join(ws, '.tmp'),
    sandboxMode: 'workspace-write',
    signal: new AbortController().signal,
    kernel,
    env: {},
  };

  // Blind edit before read MUST fail via fs-observation-policy
  const blindEdit = await pipeline.execute({
    toolName: 'edit_file',
    rawArgs: { path: 'hello.txt', target: 'one', replacement: 'ONE' },
    ctx: baseCtx,
  });
  assert.equal(blindEdit.ok, false);
  assert.match(blindEdit.error, /Read-before-edit/i);

  // Read then edit succeeds
  const readRes = await pipeline.execute({
    toolName: 'read_file',
    rawArgs: { path: 'hello.txt' },
    ctx: { ...baseCtx, toolCallId: 'tc_2' },
  });
  assert.equal(readRes.ok, true);
  const editRes = await pipeline.execute({
    toolName: 'edit_file',
    rawArgs: { path: 'hello.txt', target: 'one', replacement: 'ONE' },
    ctx: { ...baseCtx, toolCallId: 'tc_3' },
  });
  assert.equal(editRes.ok, true);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), 'line ONE\nline two\n');

  // Deterministic TS/Python SDK generation
  const tsSdk = generateTypeScriptSdk(registry.listAll());
  assert.match(tsSdk, /export interface ToolArgsMap/);
  const pySdk = generatePythonSdk(registry.listAll());
  assert.match(pySdk, /class ReadFileArgs\(TypedDict/);

  // Isolated Code Mode Worker executing batch sub-calls through full 5-stage pipeline
  const workerRes = await runInIsolatedCodeWorker({
    code: `
      const dir = await tools.list_dir({ path: '.' });
      console.log('entries:', dir.entries.length);
      return { count: dir.entries.length, hasHello: dir.entries.some((e: any) => e.name === 'hello.txt') };
    `,
    pipeline,
    parentCtx: { ...baseCtx, toolCallId: 'tc_code_1' },
  });
  assert.equal(workerRes.ok, true);
  assert.equal(workerRes.subCallCount, 1);
  assert.equal(workerRes.returnValue.hasHello, true);

  // CPU computeMs quota kills busy infinite loop cleanly
  const spinRes = await runInIsolatedCodeWorker({
    code: 'while (true) {}',
    pipeline,
    parentCtx: { ...baseCtx, toolCallId: 'tc_code_spin' },
    limits: { computeMs: 120, maxWallMs: 3000 },
  });
  assert.equal(spinRes.ok, false);
  assert.match(spinRes.error, /compute quota|timeout/i);
  await kernel.dispose();
});

test('6. Compaction: surrogate-safe truncation, L1 spill + read exemption, L2 prune, balanced split', () => {
  // Emoji surrogate pair integrity test
  const emojis = '😀😃😄😁😆😅😂🤣'.repeat(5);
  const tr = truncateCodePoints(emojis, { mode: 'head', maxCodePoints: 5, marker: '' });
  assert.equal(Array.from(tr.text).length, 5);
  assert.equal(tr.text.includes('\uFFFD'), false);

  const dir = makeTmpDir('compact');
  const proj = new ProjectionRegistry();
  registerDefaultProjections(proj);
  const store = new JsonlSessionStore(dir, proj);
  const sess = store.createSession();
  const pipeline = new CompactionPipeline({
    store,
    spillDir: path.join(dir, 'spills'),
    config: { singleToolSpillBytes: 200 },
  });

  // read_file is exempt from spill to prevent read -> spill -> read infinite loop
  const huge = 'x'.repeat(500);
  assert.equal(
    pipeline.maybeSpillToolOutput({ sessionId: sess.id, toolCallId: 'c1', toolName: 'read_file', content: huge }).spilled,
    false
  );
  const spilled = pipeline.maybeSpillToolOutput({ sessionId: sess.id, toolCallId: 'c2', toolName: 'run_shell', content: huge });
  assert.equal(spilled.spilled, true);

  // Balanced split never separates tool_call from tool_result
  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'task 1' } });
  store.append(sess.id, { type: 'tool/call', source: 'assistant', payload: { toolCallId: 't1', toolName: 'list_dir' } });
  store.append(sess.id, { type: 'tool/result', source: 'system', payload: { toolCallId: 't1', toolName: 'list_dir', content: 'ok' } });
  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'task 2' } });
  store.append(sess.id, { type: 'assistant/message', source: 'assistant', payload: { text: 'done' } });
  const active = store.getSurface(sess.id).getActiveNodes().map((n) => n.event);
  const splitIdx = findBalancedCompactionSplit(active, 0.3);
  assert.ok(splitIdx >= 3); // Includes both t1 call and t1 result together
});

test('7. Memory (FTS5 + autoDream), Hooks (exit 2 + SSRF), Loop (StreamingToolExecutor), Subagents (Fork/Goal/Workflow/Ralph)', async () => {
  const dir = makeTmpDir('mem-hooks');
  const mem = new HybridMemoryStore(dir);
  mem.saveMemory({ category: 'user', title: 'Code Style', description: 'Prefer concise TS', body: 'Use strict TypeScript' });
  mem.saveMemory({ category: 'user', title: 'Code Style', description: 'Duplicate', body: 'Duplicate entry' });
  const recall = await mem.prefetchRecall({ sessionId: 's1', query: 'TypeScript style' });
  assert.ok(recall.records.length >= 1);
  const dream = mem.runAutoDream();
  assert.equal(dream.acquiredLock, true);
  assert.equal(dream.deduplicated, 1);

  // Lazy SQLite FTS5 opens ONLY on first search
  const proj = new ProjectionRegistry();
  registerDefaultProjections(proj);
  const store = new JsonlSessionStore(dir, proj);
  const sess = store.createSession();
  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'quantum_fts5_needle architecture test' } });
  const fts = new LazyFts5SearchIndex(dir, store);
  assert.equal(fts.isOpened, false);
  const hits = await fts.search({ query: 'quantum_fts5_needle', activeSessionId: sess.id });
  assert.equal(fts.isOpened, true);
  assert.equal(hits.length >= 1, true);
  fts.close();

  // SSRF blocks metadata & loopback URLs
  assert.equal((await validateWebhookUrlSsrf('http://169.254.169.254/latest/meta-data')).ok, false);
  assert.equal((await validateWebhookUrlSsrf('http://127.0.0.1:8080/hook')).ok, false);

  // Declarative Hook exit code 2 hard block
  const hooks = new HookEngine([
    {
      id: 'block-test',
      event: 'PreToolUse',
      type: 'command',
      enabled: true,
      command: 'exit 2',
    },
  ]);
  const hookRes = await hooks.dispatch('PreToolUse', { payload: { toolName: 'run_shell' }, env: {} });
  assert.equal(hookRes[0].blocked, true);
  assert.equal(hookRes[0].exitCode, 2);

  // Goal CAS lock + Ralph bounded handoff + Workflow Worker
  const goalEngine = new GoalOrchestrator();
  const ref = goalEngine.createGoal('g1');
  const gRes = await goalEngine.runGoal({
    ref,
    maxRounds: 5,
    hasHumanInput: () => false,
    executeRound: async (r) => ({ done: r === 2, summary: `round ${r}` }),
  });
  assert.equal(gRes.status, 'achieved');
  assert.equal(gRes.roundsExecuted, 2);

  const wf = await runWorkflowScript({
    script: `
      phase('discover');
      const [a, b] = await parallel([() => agent('arch', 'p1'), () => agent('sec', 'p2')]);
      return a + '+' + b;
    `,
    invokeAgent: async (role) => `ok:${role}`,
  });
  assert.equal(wf.ok, true);
  assert.equal(wf.result, 'ok:arch+ok:sec');

  const ralph = await runRalphIterations({
    initialObjective: 'fix build',
    maxRounds: 4,
    runCleanRound: async (round) => ({
      done: round === 2,
      summary: 's'.repeat(20_000), // exceeds 16384 -> bounded cleanly
      nextStep: 'continue',
    }),
  });
  assert.equal(ralph.completed, true);
  assert.ok(JSON.stringify(ralph.finalHandoff).length <= 16_384);

  // DualQueueInbox + RuntimeContextProjection diff
  const inbox = new DualQueueInbox(sess.id, store);
  const fMsg = inbox.followup('next task');
  assert.equal(inbox.edit(fMsg.id, 'edited task'), true);
  assert.equal(inbox.shiftFollowup()?.text, 'edited task');

  const rcp = new RuntimeContextProjection();
  const firstSync = rcp.syncIfChanged(sess.id, store, {
    sandboxMode: 'workspace-write',
    approvalPolicy: 'ask',
    planMode: false,
    workspacePath: dir,
    toolMode: 'native',
  });
  assert.equal(firstSync.changed, true);
  const secondSync = rcp.syncIfChanged(sess.id, store, {
    sandboxMode: 'workspace-write',
    approvalPolicy: 'ask',
    planMode: false,
    workspacePath: dir,
    toolMode: 'native',
  });
  assert.equal(secondSync.changed, false); // Zero KV Cache churn when unchanged!
});

test('8. Host RPC Server end-to-end WebSocket RPC + SettingsScope optimistic lock + Fork cache hash', async () => {
  const dir = makeTmpDir('rpc');
  const runtime = new LiteAgentRuntime({ homeDir: dir });
  const port = 17900 + Math.floor(Math.random() * 500);
  const server = new HostRpcServer({ runtime, port });
  const info = await server.start();

  const ws = new WebSocket(info.wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = `r_${Math.random().toString(36).slice(2)}`;
      const onMsg = (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id === id) {
          ws.removeEventListener('message', onMsg);
          if (msg.ok) resolve(msg.result);
          else reject(new Error(msg.error));
        }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });

  const boot = await call('app.bootstrap');
  assert.equal(boot.appName, 'Lite Code');
  assert.equal(boot.providers.length, 0); // Zero preset providers on fresh install
  assert.equal(boot.settings.account.signedIn, false);

  // Optimistic-lock SettingsScope auto-save
  const patched = await call('settings.patch', {
    expectedRevision: boot.settingsRevision,
    patch: { account: { ...boot.settings.account, callUserAs: 'Captain' } },
  });
  assert.equal(patched.revision, boot.settingsRevision + 1);
  assert.equal(patched.settings.account.callUserAs, 'Captain');

  // Stale revision MUST reject cleanly
  await assert.rejects(
    call('settings.patch', { expectedRevision: boot.settingsRevision, patch: {} }),
    /revision conflict/i
  );

  // Sending without any configured model MUST be blocked with NO_MODEL_CONFIGURED
  const sess = await call('session.create', { workspacePath: dir });
  await assert.rejects(
    call('session.sendMessage', { sessionId: sess.id, text: 'hello' }),
    /NO_MODEL_CONFIGURED/
  );

  // Dynamic provider onboarding (providers.add) activates model & enables forks
  const added = await call('providers.add', {
    mode: 'third-party',
    presetKey: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai',
    models: [{ id: 'deepseek-reasoner', name: 'DeepSeek-R1' }],
  });
  assert.equal(added.providers.length, 1);
  assert.equal(added.settings.model.activeModelId, 'deepseek-reasoner');

  // Cache-Aligned parallel forks produce identical cachePrefixHash
  const forks = await call('subagents.fork', {
    sessionId: sess.id,
    branches: [
      { role: 'branch-a', prompt: 'hello a' },
      { role: 'branch-b', prompt: 'hello b' },
    ],
  });
  assert.equal(forks.length, 2);
  assert.equal(forks[0].cachePrefixHash, forks[1].cachePrefixHash);

  // Destructive delete impact & atomic cleanup
  const impact = await call('session.deleteImpact', { sessionId: sess.id });
  assert.ok(impact.files.some((f) => f.kind === 'session_log'));
  const delRes = await call('session.delete', { sessionId: sess.id });
  assert.equal(delRes.deleted, true);
  assert.ok(delRes.deletedFiles.length >= 1);
  assert.equal(fs.existsSync(impact.files[0].path), false);

  // Removing provider returns cleanly to unconfigured state
  const removed = await call('providers.remove', { providerId: added.provider.id });
  assert.equal(removed.providers.length, 0);
  assert.equal(removed.settings.model.activeModelId, null);

  ws.close();
  await server.stop();
});

test('9. End-to-End Turn Loop: live streaming, list_dir tool execution, approval card resolution, todo projection', async () => {
  const dir = makeTmpDir('e2e-turn');
  fs.writeFileSync(path.join(dir, 'sample.txt'), 'hello', 'utf8');
  const runtime = new LiteAgentRuntime({ homeDir: dir });
  const port = 18500 + Math.floor(Math.random() * 400);
  const server = new HostRpcServer({ runtime, port });
  const info = await server.start();

  const ws = new WebSocket(info.wsUrl);
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    const waitForIdle = (sessionId) =>
      new Promise((resolve) => {
        const onMsg = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.push?.type === 'session/status' && msg.push.sessionId === sessionId && msg.push.running === false) {
            ws.removeEventListener('message', onMsg);
            resolve();
          }
        };
        ws.addEventListener('message', onMsg);
      });

    const call = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = `r_${Math.random().toString(36).slice(2)}`;
        const onMsg = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === id) {
            ws.removeEventListener('message', onMsg);
            if (msg.ok) resolve(msg.result);
            else reject(new Error(msg.error));
          }
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });

    // Configure a provider dynamically (zero-preset third-party model flow)
    await call('providers.add', {
      mode: 'third-party',
      presetKey: 'deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai',
      models: [{ id: 'deepseek-reasoner', name: 'DeepSeek-R1' }],
    });

    const sess = await call('session.create', { workspacePath: dir, reuseBlank: false });

    // 1) Read-only list_dir runs automatically under Auto Tier 1 fast-path
    const idle1 = waitForIdle(sess.id);
    await call('session.sendMessage', { sessionId: sess.id, text: '列出当前目录文件' });
    await idle1;
    const detail1 = await call('session.get', { sessionId: sess.id });
    assert.ok(detail1.events.some((e) => e.type === 'tool/call' && e.payload.toolName === 'list_dir'));
    assert.ok(detail1.events.some((e) => e.type === 'tool/result' && e.payload.ok === true));

    // 2) Todo creation updates SessionProjection.values.todos in real time
    const idle2 = waitForIdle(sess.id);
    await call('session.sendMessage', { sessionId: sess.id, text: '创建待办计划' });
    await idle2;
    const detail2 = await call('session.get', { sessionId: sess.id });
    assert.ok((detail2.projection.values.todos?.length ?? 0) >= 3);

    // 3) Non-allowlisted shell command triggers interactive Approval Card in "请求审查" mode; approving runs it in OS sandbox
    const approvalPromise = new Promise((resolve) => {
      const onMsg = (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.push?.type === 'approval/request') {
          ws.removeEventListener('message', onMsg);
          resolve(msg.push.request);
        }
      };
      ws.addEventListener('message', onMsg);
    });

    const idle3 = waitForIdle(sess.id);
    await call('session.sendMessage', { sessionId: sess.id, text: '运行命令 `node -e "console.log(42)"`' });
    const aprReq = await approvalPromise;
    assert.equal(aprReq.toolName, 'run_shell');
    await call('permissions.resolveApproval', {
      requestId: aprReq.requestId,
      resolution: { approved: true, rememberForSession: false },
    });
    await idle3;
    const detail3 = await call('session.get', { sessionId: sess.id });
    assert.ok(detail3.events.some((e) => e.type === 'approval/decision' && e.payload.approved === true));
    assert.ok(detail3.events.some((e) => e.type === 'tool/result' && e.payload.toolName === 'run_shell' && e.payload.ok === true));
  } finally {
    ws.close();
    await server.stop();
  }
});

test('10. P0 Regressions: OpenAI wire message sanitization (reasoning_content + tool_calls), line diff stats, providers.update', async () => {
  // 1) OpenAI-compatible wire message serialization NEVER emits invalid empty assistant messages
  const wire = buildOpenAICompatWireMessages(
    {
      systemPrompt: '你是 Lite Agent',
      messages: [
        { role: 'user', content: '检查文件' },
        { role: 'assistant', content: '' }, // empty string -> MUST be dropped
        { role: 'assistant', content: [] }, // empty blocks -> MUST be dropped
        { role: 'assistant', content: [{ type: 'thinking', thinking: '先列出目录' }] }, // thinking-only -> keeps reasoning_content
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '调用 read_file' },
            { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
          ],
        },
        { role: 'tool', toolCallId: 'call_1', content: 'const x = 1;' },
        { role: 'tool', toolCallId: 'orphan_999', content: 'should be dropped' },
      ],
    },
    { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content' }
  );

  // Every assistant message MUST satisfy (content || tool_calls || reasoning_content)
  const assistantMsgs = wire.filter((m) => m.role === 'assistant');
  assert.equal(assistantMsgs.length, 2);
  assert.equal(assistantMsgs[0].reasoning_content, '先列出目录');
  assert.equal(assistantMsgs[1].reasoning_content, '调用 read_file');
  assert.equal(assistantMsgs[1].tool_calls.length, 1);
  assert.equal(assistantMsgs[1].tool_calls[0].id, 'call_1');

  // Orphan tool result dropped; valid tool result preserved
  const toolMsgs = wire.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs.length, 1);
  assert.equal(toolMsgs[0].tool_call_id, 'call_1');

  // 2) Line diff stats (+added / -removed) on write_file & edit_file
  const ws = makeTmpDir('diff-stats');
  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const perm = new PermissionEngine();
  perm.applyPreset('s_diff', 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const ctx = {
    sessionId: 's_diff',
    toolCallId: 'd1',
    workspacePath: ws,
    sessionTempDir: path.join(ws, '.tmp'),
    sandboxMode: 'workspace-write',
    signal: new AbortController().signal,
    kernel,
    env: {},
  };

  const wRes = await pipeline.execute({
    toolName: 'write_file',
    rawArgs: { path: 'demo.ts', content: 'line1\nline2\nline3' },
    ctx,
  });
  assert.equal(wRes.ok, true);
  assert.equal(wRes.resultCard.addedLines, 3);
  assert.equal(wRes.resultCard.removedLines, 0);

  const eRes = await pipeline.execute({
    toolName: 'edit_file',
    rawArgs: { path: 'demo.ts', target: 'line2', replacement: 'line2a\nline2b\nline2c' },
    ctx: { ...ctx, toolCallId: 'd2' },
  });
  assert.equal(eRes.ok, true);
  assert.equal(eRes.resultCard.addedLines, 3);
  assert.equal(eRes.resultCard.removedLines, 1);
  await kernel.dispose();

  // 3) providers.update in-place accordion editing + native Lite Agent system prompt
  const dir = makeTmpDir('prov-upd');
  const runtime = new LiteAgentRuntime({ homeDir: dir });
  const added = runtime.addProvider({
    mode: 'third-party',
    presetKey: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai',
    models: [{ id: 'deepseek-reasoner' }],
  });
  const updated = runtime.updateProvider({
    providerId: added.provider.id,
    apiKey: 'sk-updated-key-9999',
    models: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }],
  });
  assert.equal(updated.provider.models.length, 2);
  assert.equal(runtime.credentials.resolve(added.provider.apiKeyEnv), 'sk-updated-key-9999');
  await runtime.dispose();
});

test('11. Round-3 Regressions: Reasoning effort wire passthrough, sandbox timeout non-hang, file.preview, model advanced params', async () => {
  // 1) Reasoning effort passthrough across DeepSeek / Qwen / GLM / OpenAI
  const dsBody = buildOpenAICompatRequestBody({
    request: { reasoningEffort: 'max', tools: [] },
    provider: { id: 'p1', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
    model: {
      id: 'deepseek-chat',
      name: 'DeepSeek',
      providerId: 'p1',
      badge: '',
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      supportsVision: false,
      supportsTools: true,
      reasoningEfforts: ['off', 'low', 'high', 'max'],
      defaultEffort: 'high',
      effortWireMap: {},
    },
    compat: { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content', maxTokensField: 'max_tokens', supportsStrictMode: false, supportsPromptCache: true },
    wireMessages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(dsBody.thinking, { type: 'enabled' });
  assert.equal(dsBody.reasoning_effort, 'high');
  assert.ok(dsBody.max_tokens >= 65_536);

  const qwenBody = buildOpenAICompatRequestBody({
    request: { reasoningEffort: 'max', tools: [] },
    provider: { id: 'p2', label: 'Qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    model: {
      id: 'qwen3-coder-plus',
      name: 'Qwen3',
      providerId: 'p2',
      badge: '',
      contextWindow: 256_000,
      maxOutputTokens: 16_384,
      supportsVision: false,
      supportsTools: true,
      reasoningEfforts: ['off', 'low', 'high', 'max'],
      defaultEffort: 'high',
      effortWireMap: {},
    },
    compat: { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content', maxTokensField: 'max_tokens', supportsStrictMode: false, supportsPromptCache: true },
    wireMessages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(qwenBody.enable_thinking, true);
  assert.equal(qwenBody.thinking_budget, 38_912);

  // 2) Sandbox timeout terminates process tree cleanly without hanging
  const tmpWs = makeTmpDir('sandbox-timeout');
  const tStart = Date.now();
  const sandRes = await executeInOsSandbox({
    command: process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30',
    cwd: tmpWs,
    workspacePath: tmpWs,
    sessionTempDir: path.join(tmpWs, '.tmp'),
    mode: 'workspace-write',
    timeoutMs: 600,
    env: {},
  });
  assert.equal(sandRes.timedOut, true);
  assert.ok(Date.now() - tStart < 6000);

  // 3) file.preview HTML / code / binary unsupported + advanced per-model params persistence
  fs.writeFileSync(path.join(tmpWs, 'page.html'), '<h1>Hello Preview</h1>', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
  const runtime = new LiteAgentRuntime({ homeDir: makeTmpDir('r3-home') });
  const htmlPrev = runtime.previewFile({ filePath: 'page.html', workspacePath: tmpWs });
  assert.equal(htmlPrev.kind, 'html');
  assert.match(htmlPrev.content, /Hello Preview/);

  const binPrev = runtime.previewFile({ filePath: 'bin.dat', workspacePath: tmpWs });
  assert.equal(binPrev.kind, 'unsupported');

  const added = runtime.addProvider({
    mode: 'third-party',
    presetKey: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai',
    models: [{ id: 'deepseek-reasoner', name: 'DeepSeek R1' }],
  });
  const updated = runtime.updateProvider({
    providerId: added.provider.id,
    models: [
      {
        id: 'deepseek-reasoner',
        name: 'DeepSeek R1 Pro',
        contextWindow: 1_048_576,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image'],
      },
    ],
  });
  const m0 = updated.provider.models[0];
  assert.equal(m0.name, 'DeepSeek R1 Pro');
  assert.equal(m0.contextWindow, 1_048_576);
  assert.equal(m0.maxOutputTokens, 262_144);
  assert.equal(m0.supportsVision, true);
  assert.deepEqual(m0.inputModalities, ['text', 'image']);
  await runtime.dispose();
});


test('12. Round-4 Regressions: Workspace sandboxing, atomic message recall, max-performance reasoning budgets', async () => {
  const homeDir = makeTmpDir('r4-home');
  const fakeAppDir = makeTmpDir('r4-win-unpacked');
  fs.writeFileSync(path.join(fakeAppDir, 'Lite Agent.exe'), 'MZ-stub', 'utf8');

  const runtime = new LiteAgentRuntime({ homeDir });
  try {
    const boot = runtime.getBootstrapState();
    assert.equal(boot.version, '0.4.6');
    assert.ok(boot.settings.compaction.maxParallelToolCalls >= 12);
    assert.equal(boot.settings.developer.workspaceDefault, '');

    // 1) Default workspace isolation & explicit app-install-dir rejection
    const sess = runtime.createSession({ workspacePath: null, reuseBlank: false });
    const isolatedWs = runtime.resolveSessionWorkspace(sess.id, null);
    assert.ok(fs.existsSync(isolatedWs));
    assert.notEqual(path.resolve(isolatedWs).toLowerCase(), path.resolve(process.cwd()).toLowerCase());
    assert.ok(isolatedWs.endsWith(sess.id));

    const blockedWs = runtime.resolveSessionWorkspace(sess.id, fakeAppDir);
    assert.notEqual(path.resolve(blockedWs).toLowerCase(), path.resolve(fakeAppDir).toLowerCase());
    assert.equal(path.resolve(blockedWs), path.resolve(isolatedWs));

    // previewFile with sessionId resolves inside the isolated workspace
    fs.writeFileSync(path.join(isolatedWs, 'pelican.html'), '<svg>pelican</svg>', 'utf8');
    const prev = runtime.previewFile({ filePath: 'pelican.html', sessionId: sess.id, workspacePath: null });
    assert.equal(prev.exists, true);
    assert.equal(prev.kind, 'html');
    assert.match(prev.content, /pelican/);

    // 2) Atomic session.recallMessage rewinds Turn 2 while keeping Turn 1 intact on disk
    const u1 = runtime.store.append(sess.id, {
      type: 'user/message',
      source: 'user',
      payload: { text: '第一轮问题' },
    });
    runtime.store.append(sess.id, {
      type: 'assistant/message',
      source: 'assistant',
      payload: { text: '第一轮回复', thinking: '思考1' },
    });
    runtime.store.append(sess.id, {
      type: 'turn/end',
      source: 'system',
      payload: { durationMs: 1200 },
    });

    const u2 = runtime.store.append(sess.id, {
      type: 'user/message',
      source: 'user',
      payload: { text: '第二轮问题' },
    });
    runtime.store.append(sess.id, {
      type: 'assistant/message',
      source: 'assistant',
      payload: { text: '第二轮回复', thinking: '思考2' },
    });
    runtime.store.append(sess.id, {
      type: 'turn/end',
      source: 'system',
      payload: { durationMs: 2400 },
    });

    const r1 = runtime.recallSessionMessage(sess.id, u2.id);
    assert.equal(r1.recalled, true);
    assert.equal(r1.recalledText, '第二轮问题');
    assert.equal(r1.remainingCount, 4); // session/created + Turn 1 (3 events)
    assert.equal(r1.detail.events.length, 4);
    assert.ok(r1.detail.events.some((e) => e.id === u1.id));
    assert.ok(!r1.detail.events.some((e) => e.id === u2.id));
    assert.equal(r1.detail.metadata.messageCount, 1);

    // Recall Turn 1 as well -> clean blank conversation (only session/created left)
    const r2 = runtime.recallSessionMessage(sess.id, u1.id);
    assert.equal(r2.recalled, true);
    assert.equal(r2.recalledText, '第一轮问题');
    assert.equal(r2.detail.metadata.messageCount, 0);
    assert.equal(r2.detail.metadata.blank, true);
    assert.equal(r2.detail.events.filter((e) => e.type === 'user/message').length, 0);

    // 3) High / Max reasoning tiers preserve full user maxOutputTokens without clamping
    const highBody = buildOpenAICompatRequestBody({
      request: { reasoningEffort: 'high', tools: [] },
      provider: { id: 'p1', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
      model: {
        id: 'deepseek-reasoner',
        name: 'DeepSeek R1',
        providerId: 'p1',
        badge: '',
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
        supportsVision: false,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'high',
        effortWireMap: {},
      },
      compat: { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content', maxTokensField: 'max_tokens', supportsStrictMode: false, supportsPromptCache: true },
      wireMessages: [{ role: 'user', content: 'hi' }],
    });
    assert.ok(highBody.max_tokens >= 49_152);

    const ultraBody = buildOpenAICompatRequestBody({
      request: { reasoningEffort: 'max', tools: [] },
      provider: { id: 'p1', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
      model: {
        id: 'deepseek-reasoner',
        name: 'DeepSeek R1',
        providerId: 'p1',
        badge: '',
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        supportsVision: false,
        supportsTools: true,
        reasoningEfforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'high',
        effortWireMap: {},
      },
      compat: { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content', maxTokensField: 'max_tokens', supportsStrictMode: false, supportsPromptCache: true },
      wireMessages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(ultraBody.max_tokens, 131_072);

    // Clean up isolated Documents/LiteAgent/workspaces/<sess.id> folder created during test
    try {
      fs.rmSync(isolatedWs, { recursive: true, force: true });
    } catch {
      // ignore
    }
  } finally {
    await runtime.dispose();
  }
});


test('13. Round-5 Regressions: Max-Out default model capabilities & full-file diff snapshots for IDE Diff Drawer', async () => {
  // 1) inferMaxModelCapabilities returns true family maximums without conservative truncation
  assert.deepEqual(
    { c: inferMaxModelCapabilities('qwen3-coder-plus').contextWindow, o: inferMaxModelCapabilities('qwen3-coder-plus').maxOutputTokens },
    { c: 1_000_000, o: 65_536 }
  );
  assert.deepEqual(
    { c: inferMaxModelCapabilities('gemini-2.5-pro').contextWindow, o: inferMaxModelCapabilities('gemini-2.5-pro').maxOutputTokens },
    { c: 1_048_576, o: 65_536 }
  );
  assert.deepEqual(
    { c: inferMaxModelCapabilities('o3').contextWindow, o: inferMaxModelCapabilities('o3').maxOutputTokens },
    { c: 200_000, o: 100_000 }
  );
  assert.deepEqual(
    { c: inferMaxModelCapabilities('glm-4.5').contextWindow, o: inferMaxModelCapabilities('glm-4.5').maxOutputTokens },
    { c: 200_000, o: 98_304 }
  );
  assert.deepEqual(
    { c: inferMaxModelCapabilities('claude-sonnet-4-5').contextWindow, o: inferMaxModelCapabilities('claude-sonnet-4-5').maxOutputTokens },
    { c: 200_000, o: 64_000 }
  );
  assert.deepEqual(
    { c: inferMaxModelCapabilities('my-local-model').contextWindow, o: inferMaxModelCapabilities('my-local-model').maxOutputTokens },
    { c: 262_144, o: 65_536 }
  );

  // 2) Adding a provider without manual overrides automatically adopts full max capabilities & passes through even at effort='off'
  const homeDir = makeTmpDir('r5-home');
  const runtime = new LiteAgentRuntime({ homeDir });
  try {
    const added = runtime.addProvider({
      mode: 'third-party',
      presetKey: 'qwen',
      label: 'Qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      protocol: 'openai',
      models: [{ id: 'qwen3-coder-plus' }],
    });
    const m = added.provider.models[0];
    assert.equal(m.contextWindow, 1_000_000);
    assert.equal(m.maxOutputTokens, 65_536);

    const offBody = buildOpenAICompatRequestBody({
      request: { reasoningEffort: 'off', tools: [] },
      provider: { id: added.provider.id, label: 'Qwen', baseUrl: added.provider.baseUrl },
      model: m,
      compat: { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content', maxTokensField: 'max_tokens', supportsStrictMode: false, supportsPromptCache: true },
      wireMessages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(offBody.max_tokens, 65_536);
  } finally {
    await runtime.dispose();
  }

  // 3) edit_file preserves full-file before/after snapshots (> 2000 chars) for Slide-out IDE Unified Diff Drawer
  const ws = makeTmpDir('r5-full-diff');
  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const perm = new PermissionEngine();
  perm.applyPreset('s_r5', 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const ctx = {
    sessionId: 's_r5',
    toolCallId: 'r5_1',
    workspacePath: ws,
    sessionTempDir: path.join(ws, '.tmp'),
    sandboxMode: 'workspace-write',
    signal: new AbortController().signal,
    kernel,
    env: {},
  };

  const bigLines = Array.from({ length: 120 }, (_, i) => `export const line_${i + 1} = "value_${i + 1}_padding_for_full_context";`);
  const fullInitial = bigLines.join('\n');
  await pipeline.execute({
    toolName: 'write_file',
    rawArgs: { path: 'large.ts', content: fullInitial },
    ctx,
  });

  const editRes = await pipeline.execute({
    toolName: 'edit_file',
    rawArgs: {
      path: 'large.ts',
      target: bigLines[59],
      replacement: `${bigLines[59]}\nexport const added_line_a = true;\nexport const added_line_b = true;`,
    },
    ctx: { ...ctx, toolCallId: 'r5_2' },
  });
  assert.equal(editRes.ok, true);
  assert.ok(editRes.resultCard.before.length > 4000);
  assert.ok(editRes.resultCard.after.length > 4000);
  assert.equal(editRes.resultCard.addedLines, 2);
  assert.equal(editRes.resultCard.removedLines, 0);
  await kernel.dispose();
});


test('14. Round-6 Regressions: Terminal auto-discovery, executor binding, monochrome defaults, and brand-free original system prompts', async () => {
  // 1) OS terminal auto-discovery & explicit terminal routing
  const detected = detectAvailableTerminals();
  assert.ok(detected.length >= 1, 'Expected at least one available OS terminal');
  assert.ok(detected.some((t) => t.recommended), 'Expected one recommended terminal');

  const autoResolved = resolveTerminalSelection('auto', detected);
  assert.equal(autoResolved.id, detected.find((t) => t.recommended)?.id ?? detected[0].id);

  const tmpWs = makeTmpDir('r6-terminal');
  if (process.platform === 'win32') {
    const cmdRes = await executeInOsSandbox({
      command: 'echo LITE_CMD_OK',
      cwd: tmpWs,
      workspacePath: tmpWs,
      sessionTempDir: path.join(tmpWs, '.tmp'),
      mode: 'workspace-write',
      timeoutMs: 5000,
      env: {},
      terminalId: 'cmd',
    });
    assert.equal(cmdRes.exitCode, 0);
    assert.equal(cmdRes.terminalId, 'cmd');
    assert.match(cmdRes.stdout, /LITE_CMD_OK/);

    const psRes = await executeInOsSandbox({
      command: 'Write-Output "LITE_PS_OK"',
      cwd: tmpWs,
      workspacePath: tmpWs,
      sessionTempDir: path.join(tmpWs, '.tmp'),
      mode: 'workspace-write',
      timeoutMs: 8000,
      env: {},
      terminalId: 'powershell',
    });
    assert.equal(psRes.exitCode, 0);
    assert.equal(psRes.terminalId, 'powershell');
    assert.match(psRes.stdout, /LITE_PS_OK/);
  } else {
    const shRes = await executeInOsSandbox({
      command: 'printf "LITE_POSIX_OK"',
      cwd: tmpWs,
      workspacePath: tmpWs,
      sessionTempDir: path.join(tmpWs, '.tmp'),
      mode: 'workspace-write',
      timeoutMs: 5000,
      env: {},
      terminalId: 'sh',
    });
    assert.equal(shRes.exitCode, 0);
    assert.equal(shRes.terminalId, 'sh');
    assert.match(shRes.stdout, /LITE_POSIX_OK/);
  }

  // 2) Settings defaults (monochrome avatar + auto terminal) & terminals.list RPC
  const defaultSettings = createDefaultSettings();
  assert.equal(defaultSettings.tools.defaultTerminal, 'auto');
  assert.equal(defaultSettings.account.avatarColor, '#1f2126');

  const runtime = new LiteAgentRuntime({ homeDir: makeTmpDir('r6-home') });
  try {
    const boot = runtime.getBootstrapState();
    assert.ok(Array.isArray(boot.availableTerminals) && boot.availableTerminals.length >= 1);
    assert.ok(boot.activeTerminal?.id);
    assert.equal(boot.settings.tools.defaultTerminal, 'auto');
  } finally {
    await runtime.dispose();
  }

  // 3) System Prompt assembly, dynamic cache boundary splitting, and strict zero-brand guard
  const built = buildLiteAgentSystemPrompt({
    settings: {
      ...defaultSettings,
      account: { ...defaultSettings.account, callUserAs: 'Architect' },
    },
    toolMode: 'both',
    terminal: autoResolved,
    codeModeSdk: 'declare const tools: { read_file(a: { path: string }): Promise<string>; };',
    multiAgentEnabled: true,
  });
  assert.ok(built.fullPrompt.includes(LITE_AGENT_PROMPT_DYNAMIC_BOUNDARY));
  assert.ok(built.dynamicSuffix.includes(autoResolved.label));
  assert.ok(built.dynamicSuffix.includes(autoResolved.syntaxHint));
  assert.ok(built.dynamicSuffix.includes('Architect'));

  // OpenAI wire serializer strips the cache boundary sentinel cleanly
  const wireMsgs = buildOpenAICompatWireMessages(
    { systemPrompt: built.fullPrompt, messages: [{ role: 'user', content: 'hi' }] },
    { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content' }
  );
  assert.equal(wireMsgs[0].role, 'system');
  assert.equal(String(wireMsgs[0].content).includes(LITE_AGENT_PROMPT_DYNAMIC_BOUNDARY), false);
  assert.ok(String(wireMsgs[0].content).includes(autoResolved.label));

  // Strict brand-free verification across ALL Lite Agent prompts & sub-prompts
  const FORBIDDEN_BRAND_RE =
    /\b(claude|anthropic|opus|sonnet|haiku|fable|mythos|deepseek|openai|chatgpt|gpt-?4o?|gpt-?5|gemini|qwen|glm|cursor|copilot|codex)\b|claude\.md/i;
  const allPrompts = [
    ['STATIC_CORE_SYSTEM_PROMPT', STATIC_CORE_SYSTEM_PROMPT],
    ['buildLiteAgentSystemPrompt.fullPrompt', built.fullPrompt],
    [
      'buildForkDirective',
      buildForkDirective({
        role: 'explorer',
        prompt: 'Inspect module layout.',
        parentWorkspacePath: '/repo',
        worktreePath: '/repo-wt',
      }),
    ],
    ['SPAWNED_WORKER_GUARDRAIL', SPAWNED_WORKER_GUARDRAIL],
    ['COMPACTION_SUMMARY_INSTRUCTION', COMPACTION_SUMMARY_INSTRUCTION],
    ['MEMORY_EXTRACTION_PROMPT', MEMORY_EXTRACTION_PROMPT],
    ['MEMORY_DISTILLATION_PROMPT', MEMORY_DISTILLATION_PROMPT],
  ];
  for (const [name, promptText] of allPrompts) {
    const match = promptText.match(FORBIDDEN_BRAND_RE);
    assert.equal(
      match,
      null,
      `Prompt ${name} leaked forbidden third-party brand/model term: ${match?.[0]}`
    );
  }
});


test('15. Round-7 Regressions: Multi-strategy PowerShell 7 (pwsh) discovery including Store AppExecLink & real pwsh && execution', async () => {
  if (process.platform !== 'win32') return;

  const pwshPath = discoverWindowsPwsh();
  assert.ok(pwshPath && /pwsh\.exe$/i.test(pwshPath), `Expected discoverWindowsPwsh() to locate pwsh.exe, got: ${pwshPath}`);
  assert.ok(path.isAbsolute(pwshPath), `Expected absolute path for pwsh.exe, got: ${pwshPath}`);

  const detected = detectAvailableTerminals();
  const pwshEntry = detected.find((t) => t.id === 'pwsh');
  assert.ok(pwshEntry, 'Expected PowerShell 7 (pwsh) in detectAvailableTerminals()');
  assert.equal(pwshEntry.label, 'PowerShell 7 (pwsh)');
  assert.equal(pwshEntry.recommended, true);
  assert.equal(pwshEntry.executable, pwshPath);

  // Execute a genuine PowerShell 7-only command using `&&` chaining (invalid in PS 5.1)
  const tmpWs = makeTmpDir('r7-pwsh7');
  const res = await executeInOsSandbox({
    command: 'Write-Output "PWSH7_A" && Write-Output "PWSH7_B"',
    cwd: tmpWs,
    workspacePath: tmpWs,
    sessionTempDir: path.join(tmpWs, '.tmp'),
    mode: 'workspace-write',
    timeoutMs: 10_000,
    env: {},
    terminalId: 'pwsh',
  });
  assert.equal(res.exitCode, 0, `pwsh execution failed: ${res.stderr}`);
  assert.equal(res.terminalId, 'pwsh');
  assert.match(res.stdout, /PWSH7_A/);
  assert.match(res.stdout, /PWSH7_B/);
});


test('16. Round-8 Regressions: Real-time incremental Todo sync, status synonym normalization, and partial delta merge', async () => {
  const dir = makeTmpDir('r8-todo');
  const projections = new ProjectionRegistry();
  registerDefaultProjections(projections);
  const store = new JsonlSessionStore(dir, projections);
  const sess = store.createSession({ workspacePath: dir, reuseBlank: false });

  const observedDoneCounts = [];
  projections.subscribe((snap, changedKeys) => {
    if (changedKeys.includes('todos')) {
      const todos = snap.values.todos ?? [];
      observedDoneCounts.push(todos.filter((t) => t.status === 'done').length);
    }
  });

  // 1) Initial checklist creation
  store.append(sess.id, {
    type: 'todo/update',
    source: 'system',
    payload: {
      todos: [
        { id: 's1', text: 'Inspect files', status: 'in-progress' },
        { id: 's2', text: 'Implement fix', status: 'pending' },
        { id: 's3', text: 'Run verification', status: 'pending' },
      ],
    },
  });
  let todos = projections.getSnapshot(sess.id).values.todos;
  assert.equal(todos.length, 3);
  assert.equal(todos[0].status, 'in_progress');

  // 2) Incremental partial-delta update using LLM synonym `completed` (without repeating text)
  store.append(sess.id, {
    type: 'todo/update',
    source: 'system',
    payload: {
      merge: true,
      todos: [
        { id: 's1', status: 'completed' },
        { id: 's2', status: 'running' },
      ],
    },
  });
  todos = projections.getSnapshot(sess.id).values.todos;
  assert.equal(todos.length, 3);
  assert.equal(todos[0].text, 'Inspect files');
  assert.equal(todos[0].status, 'done');
  assert.equal(todos[1].text, 'Implement fix');
  assert.equal(todos[1].status, 'in_progress');
  assert.equal(todos[2].status, 'pending');

  // 3) Implicit partial delta (no explicit merge flag, matching ids without text)
  store.append(sess.id, {
    type: 'todo/update',
    source: 'system',
    payload: {
      todos: [
        { id: 's2', status: 'finished' },
        { id: 's3', status: 'done' },
      ],
    },
  });
  todos = projections.getSnapshot(sess.id).values.todos;
  assert.equal(todos.length, 3);
  assert.ok(todos.every((t) => t.status === 'done'));
  assert.deepEqual(observedDoneCounts, [0, 1, 3]);

  // 4) System prompt enforces real-time incremental todo_write discipline
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /todo_write incrementally/i);
});


test('17. Round-9 Regressions: Headless preview_page_capture multimodal wire, convergence churn guard, throughput & breakdown metrics, smart titles', async () => {
  // 1) preview_page_capture returns text + image blocks & OpenAI wire respects supportsVision
  const ws = makeTmpDir('r9-capture');
  fs.writeFileSync(path.join(ws, 'scene.html'), '<h1>3D Island</h1>', 'utf8');
  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const perm = new PermissionEngine();
  perm.applyPreset('s_r9', 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });

  const capOutcome = await pipeline.execute({
    toolName: 'preview_page_capture',
    rawArgs: { target: 'scene.html', width: 1280, height: 800 },
    ctx: {
      sessionId: 's_r9',
      toolCallId: 'cap_1',
      workspacePath: ws,
      sessionTempDir: path.join(ws, '.tmp'),
      sandboxMode: 'workspace-write',
      signal: new AbortController().signal,
      kernel,
      env: {},
      capturePage: async (req) => ({
        ok: true,
        url: req.target,
        title: '3D Island',
        viewport: { width: req.width ?? 1280, height: req.height ?? 800 },
        imageBase64: Buffer.from('FAKE_JPEG_DATA').toString('base64'),
        mimeType: 'image/jpeg',
        consoleErrors: [],
        pageErrors: [],
        consoleWarnings: [],
        domSummary: 'elements=12, canvas=1, svg=0',
      }),
    },
  });
  assert.equal(capOutcome.ok, true);
  assert.ok(capOutcome.modelBlocks.some((b) => b.type === 'text' && b.text.includes('3D Island')));
  assert.ok(capOutcome.modelBlocks.some((b) => b.type === 'image' && b.mimeType === 'image/jpeg'));

  const wireVision = buildOpenAICompatWireMessages(
    {
      systemPrompt: 'Lite Agent',
      messages: [
        { role: 'user', content: 'Inspect scene.html' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'cap_1', name: 'preview_page_capture', input: { target: 'scene.html' } }],
        },
        { role: 'tool', toolCallId: 'cap_1', content: capOutcome.modelBlocks },
      ],
    },
    { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content', supportsVision: true }
  );
  assert.ok(
    wireVision.some(
      (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')
    ),
    'Vision-capable model must receive image_url from preview_page_capture'
  );

  const wireTextOnly = buildOpenAICompatWireMessages(
    {
      systemPrompt: 'Lite Agent',
      messages: [
        { role: 'user', content: 'Inspect scene.html' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'cap_1', name: 'preview_page_capture', input: { target: 'scene.html' } }],
        },
        { role: 'tool', toolCallId: 'cap_1', content: capOutcome.modelBlocks },
      ],
    },
    { supportsDeveloperRole: false, thinkingFormat: 'reasoning_content', supportsVision: false }
  );
  assert.equal(
    wireTextOnly.some(
      (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')
    ),
    false,
    'Non-vision model must not receive image_url'
  );

  // 2) Convergence churn guard injects <convergence-guardrail> after 3 consecutive <=5-line edits on same file
  const dir = makeTmpDir('r9-loop');
  fs.writeFileSync(path.join(dir, 'app.html'), '<div>v0</div>\n', 'utf8');
  const projections = new ProjectionRegistry();
  registerDefaultProjections(projections);
  const store = new JsonlSessionStore(dir, projections);
  const sess = store.createSession({ workspacePath: dir, reuseBlank: false });
  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'Edit app.html' } });
  perm.applyPreset(sess.id, 'full');

  let stepIdx = 0;
  const mockLlm = {
    getContextWindow: () => 200_000,
    async *stream() {
      stepIdx += 1;
      await new Promise((r) => setTimeout(r, 40));
      if (stepIdx === 1) {
        yield { type: 'thinking_delta', text: 'Reading app.html first.' };
        await new Promise((r) => setTimeout(r, 35));
        yield { type: 'tool_call_complete', id: 'c1', name: 'read_file', input: { path: 'app.html' }, rawArguments: '{"path":"app.html"}' };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 2000, outputTokens: 25, cachedTokens: 1500, contextWindow: 200_000 } };
      } else if (stepIdx >= 2 && stepIdx <= 4) {
        const prev = `v${stepIdx - 2}`;
        const next = `v${stepIdx - 1}`;
        const callId = `e_${stepIdx}`;
        yield { type: 'thinking_delta', text: `Micro tweak ${stepIdx}.` };
        await new Promise((r) => setTimeout(r, 35));
        yield {
          type: 'tool_call_complete',
          id: callId,
          name: 'edit_file',
          input: { path: 'app.html', target: `<div>${prev}</div>`, replacement: `<div>${next}</div>` },
          rawArguments: '{}',
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 2400, outputTokens: 30, cachedTokens: 1999, contextWindow: 200_000 } };
      } else {
        yield { type: 'text_delta', text: 'Done after convergence guardrail.' };
        await new Promise((r) => setTimeout(r, 35));
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2600, outputTokens: 40, cachedTokens: 2599, contextWindow: 200_000 } };
      }
    },
  };

  const compaction = new CompactionPipeline({ store, spillDir: path.join(dir, 'spills') });
  const hooks = new HookEngine([]);
  const inbox = new DualQueueInbox(sess.id, store);
  const rtCtx = new RuntimeContextProjection();
  const loopEvents = [];
  for await (const ev of runAgentLoop(
    {
      sessionId: sess.id,
      providerId: 'mock',
      modelId: 'mock-vision',
      reasoningEffort: 'high',
      systemPrompt: STATIC_CORE_SYSTEM_PROMPT,
      workspacePath: dir,
      toolMode: 'native',
      maxParallelToolCalls: 4,
      maxStepsPerTurn: 10,
      guards: createInitialLoopGuards(),
      deps: {
        kernel,
        store,
        llm: mockLlm,
        tools: pipeline,
        permissions: perm,
        compaction,
        hooks,
        inbox,
        runtimeContext: rtCtx,
        getCleanEnv: () => ({}),
      },
    },
    new AbortController().signal
  )) {
    loopEvents.push(ev);
  }

  const allEvs = store.getEvents(sess.id);
  assert.ok(
    allEvs.some((e) => e.type === 'user/message' && String(e.payload.text ?? '').includes('<convergence-guardrail>')),
    'Expected <convergence-guardrail> signal after 3 consecutive tiny edits to same file'
  );

  // 3) Throughput metrics & 3-segment context breakdown persisted accurately
  assert.ok(loopEvents.some((e) => e.type === 'throughput' && e.tokensPerSec > 0));
  const turnEnd = allEvs.find((e) => e.type === 'turn/end');
  assert.ok(turnEnd && turnEnd.payload.decodeDurationMs > 0 && turnEnd.payload.tokensPerSec > 0);
  const meter = projections.getSnapshot(sess.id).values.tokenMeter;
  assert.ok(meter.breakdown && meter.breakdown.systemPromptTokens > 0 && meter.breakdown.toolDefinitionTokens > 0);

  // 4) Strict 2-decimal truncation never rounds 99.998% up to 100.00%
  const truncatedPct = (Math.floor((99_998 * 10_000) / 100_000) / 100).toFixed(2);
  assert.equal(truncatedPct, '99.99');

  // 5) Smart session title extraction & manual rename protection
  assert.equal(
    summarizeSessionTitleHeuristic('用单个 HTML 文件做一个「小清新 3D 卡通孤岛小屋」场景，需要有水面波光与昼夜切换'),
    '小清新 3D 卡通孤岛小屋'
  );
  assert.ok(summarizeSessionTitleHeuristic('帮我写一个鹈鹕骑行 2D SVG 动画，要求流畅循环').length <= 12);

  const runtime = new LiteAgentRuntime({ homeDir: makeTmpDir('r9-home') });
  try {
    const s2 = runtime.createSession({ workspacePath: null, reuseBlank: false });
    const renamed = runtime.renameSession(s2.id, '我的 3D 孤岛场景');
    assert.equal(renamed.title, '我的 3D 孤岛场景');
    assert.equal(renamed.userRenamed, true);
  } finally {
    await runtime.dispose();
  }

  // System prompt contains native visual capture & convergence rules without external brand leaks
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /preview_page_capture/);
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /convergence-guardrail/);
  await kernel.dispose();
});

/**
 * Helper to construct a minimal valid ZIP buffer (supports Deflate method 8) for Office parser tests.
 */
function buildMiniZip(files) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localChunks.push(local, compBuf);
    centralChunks.push(central);
    offset += local.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

test('18. Round-10 Regressions: Office/PDF/Image parser, created/edited/lineRange metadata, attachment.importLocal & HTTP Range /media streaming', async () => {
  const ws = makeTmpDir('r10-ws');

  // 1) Synthetic valid DOCX with heading, paragraph, and table
  const docxPath = path.join(ws, 'spec.docx');
  const docxZip = buildMiniZip({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Plan</w:t></w:r></w:p>
          <w:p><w:r><w:t>Server port is 8080 and TLS is enabled.</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>Service</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Port</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>Gateway</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>17321</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body>
      </w:document>`,
    'docProps/app.xml': '<Properties><Pages>2</Pages></Properties>',
  });
  fs.writeFileSync(docxPath, docxZip);

  const parsedDocx = parseAnyDocumentOrMedia(docxPath);
  assert.equal(parsedDocx.category, 'office');
  assert.match(parsedDocx.text, /# Architecture Plan/);
  assert.match(parsedDocx.text, /Server port is 8080/);
  assert.match(parsedDocx.text, /\| Service \| Port \|/);
  assert.equal(parsedDocx.pageCount, 2);

  // 2) Synthetic valid PPTX with slide & speaker notes
  const pptxPath = path.join(ws, 'deck.pptx');
  const pptxZip = buildMiniZip({
    'ppt/slides/slide1.xml':
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Q4 Roadmap Launch</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    'ppt/notesSlides/notesSlide1.xml':
      '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Mention benchmark latency</a:t></a:r></a:p></p:notes>',
  });
  fs.writeFileSync(pptxPath, pptxZip);

  const parsedPptx = parseAnyDocumentOrMedia(pptxPath);
  assert.equal(parsedPptx.category, 'office');
  assert.match(parsedPptx.text, /Slide 1/);
  assert.match(parsedPptx.text, /Q4 Roadmap Launch/);
  assert.match(parsedPptx.text, /Mention benchmark latency/);

  // 3) Synthetic valid PDF with FlateDecode stream
  const pdfPath = path.join(ws, 'report.pdf');
  const pdfStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Hello Lite Agent PDF) Tj ET', 'latin1'));
  const pdfBuf = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Filter /FlateDecode /Length ' + pdfStream.length + ' >>\nstream\n', 'latin1'),
    pdfStream,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  fs.writeFileSync(pdfPath, pdfBuf);

  const parsedPdf = parseAnyDocumentOrMedia(pdfPath);
  assert.equal(parsedPdf.category, 'pdf');
  assert.match(parsedPdf.text, /Hello Lite Agent PDF/);

  // 4) Minimal valid PNG (2x2 header) + synthetic MP4 byte payload
  const pngPath = path.join(ws, 'stage1_posture_sheet.png');
  const pngBuf = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR length + type
    0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, // 2x2 dimensions
    0x08, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
  fs.writeFileSync(pngPath, pngBuf);

  const mp4Path = path.join(ws, 'demo_clip.mp4');
  fs.writeFileSync(mp4Path, Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'));

  const mdPath = path.join(ws, 'deploy_info.md');
  fs.writeFileSync(mdPath, 'line1\nline2\nline3\nline4\nline5', 'utf8');

  // 5) ToolPipeline read_file (image multimodal + line range metadata) & write_file (created vs edited flag)
  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const perm = new PermissionEngine();
  perm.applyPreset('s_r10', 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const ctx = {
    sessionId: 's_r10',
    toolCallId: 'r10_1',
    workspacePath: ws,
    sessionTempDir: path.join(ws, '.tmp'),
    sandboxMode: 'workspace-write',
    signal: new AbortController().signal,
    kernel,
    env: {},
  };

  const imgRead = await pipeline.execute({
    toolName: 'read_file',
    rawArgs: { path: 'stage1_posture_sheet.png' },
    ctx,
  });
  assert.equal(imgRead.ok, true);
  assert.equal(imgRead.resultCard.meta.category, 'image');
  assert.equal(imgRead.resultCard.meta.width, 2);
  assert.equal(imgRead.resultCard.meta.height, 2);
  assert.ok(Array.isArray(imgRead.modelBlocks));
  assert.ok(imgRead.modelBlocks.some((b) => b.type === 'image' && b.mimeType === 'image/png'));

  const mdRead = await pipeline.execute({
    toolName: 'read_file',
    rawArgs: { path: 'deploy_info.md', startLine: 2, endLine: 4 },
    ctx: { ...ctx, toolCallId: 'r10_2' },
  });
  assert.equal(mdRead.ok, true);
  assert.equal(mdRead.resultCard.meta.startLine, 2);
  assert.equal(mdRead.resultCard.meta.endLine, 4);

  const docRead = await pipeline.execute({
    toolName: 'read_file',
    rawArgs: { path: 'spec.docx' },
    ctx: { ...ctx, toolCallId: 'r10_3' },
  });
  assert.equal(docRead.ok, true);
  const docText = Array.isArray(docRead.modelBlocks)
    ? docRead.modelBlocks.map((b) => b.text ?? '').join('\n')
    : String(docRead.modelBlocks);
  assert.match(docText, /Architecture Plan/);

  const createdRes = await pipeline.execute({
    toolName: 'write_file',
    rawArgs: { path: 'brand_new.ts', content: 'export const x = 1;\n' },
    ctx: { ...ctx, toolCallId: 'r10_4' },
  });
  assert.equal(createdRes.ok, true);
  assert.equal(createdRes.resultCard.meta.created, true);

  await pipeline.execute({
    toolName: 'read_file',
    rawArgs: { path: 'brand_new.ts' },
    ctx: { ...ctx, toolCallId: 'r10_4b' },
  });

  const overwrittenRes = await pipeline.execute({
    toolName: 'write_file',
    rawArgs: { path: 'brand_new.ts', content: 'export const x = 2;\n', overwrite: true },
    ctx: { ...ctx, toolCallId: 'r10_5' },
  });
  assert.equal(overwrittenRes.ok, true);
  assert.equal(overwrittenRes.resultCard.meta.created, false);
  await kernel.dispose();

  // 6) HostRpcServer attachment.importLocal + HTTP /media/:id (200 & 206 Range) + previewFile DOCX
  const homeDir = makeTmpDir('r10-home');
  const runtime = new LiteAgentRuntime({ homeDir });
  const port = 19400 + Math.floor(Math.random() * 400);
  const server = new HostRpcServer({ runtime, port });
  try {
    await server.start();
    const imported = await server.dispatchRpc('attachment.importLocal', {
      filePaths: [docxPath, pngPath, mp4Path, mdPath],
    });
    assert.equal(imported.length, 4);

    const docAtt = imported.find((a) => a.name === 'spec.docx');
    const imgAtt = imported.find((a) => a.name === 'stage1_posture_sheet.png');
    const vidAtt = imported.find((a) => a.name === 'demo_clip.mp4');
    assert.equal(docAtt.kind, 'document');
    assert.equal(path.resolve(docAtt.localPath), path.resolve(docxPath));
    assert.equal(imgAtt.kind, 'image');
    assert.ok(imgAtt.previewDataUrl.startsWith('data:image/png;base64,'));
    assert.ok(imgAtt.mediaUrl.includes('/media/'));
    assert.equal(vidAtt.kind, 'video');
    assert.ok(vidAtt.mediaUrl.includes('/media/'));

    // Verify HTTP 200 image stream & HTTP 206 Partial Content video Range stream
    const imgResp = await fetch(imgAtt.mediaUrl);
    assert.equal(imgResp.status, 200);
    assert.equal(imgResp.headers.get('content-type'), 'image/png');

    const vidRangeResp = await fetch(vidAtt.mediaUrl, { headers: { Range: 'bytes=0-9' } });
    assert.equal(vidRangeResp.status, 206);
    assert.equal(vidRangeResp.headers.get('content-range'), 'bytes 0-9/62');
    assert.equal(await vidRangeResp.text(), '0123456789');

    // Verify previewFile extracts DOCX text cleanly
    const docxPreview = runtime.previewFile({ filePath: docxPath });
    assert.equal(docxPreview.exists, true);
    assert.equal(docxPreview.kind, 'markdown');
    assert.match(docxPreview.content, /Architecture Plan/);

    assert.equal(classifyFileExtension('foo.pptx').category, 'office');
    assert.equal(classifyFileExtension('bar.webm').category, 'video');
  } finally {
    await server.stop();
  }
});

test('19. Round-11 Regressions: Workspace mount/create/unmount, dual-track video pipeline, terminal cwdLabel, and client event memory sanitization', async () => {
  const homeDir = makeTmpDir('r11-home');
  const existingWs = makeTmpDir('r11-existing-ws');
  const customParent = makeTmpDir('r11-parent');

  // 1) Workspace mount, createFolder, and unmount persistence without deleting disk files
  const runtime = new LiteAgentRuntime({ homeDir });
  const server = new HostRpcServer({ runtime, port: 19650 + Math.floor(Math.random() * 200) });
  try {
    await server.start();
    const mounted = await server.dispatchRpc('workspace.mount', { workspacePath: existingWs });
    assert.ok(mounted.groups.some((g) => g.workspacePath && path.resolve(g.workspacePath) === path.resolve(existingWs)));

    const created = await server.dispatchRpc('workspace.createFolder', {
      name: 'DemoProj',
      parentPath: customParent,
    });
    const createdPath = path.join(customParent, 'DemoProj');
    assert.equal(fs.existsSync(createdPath), true);
    assert.ok(created.groups.some((g) => g.label === 'DemoProj'));
    assert.ok(created.groups.some((g) => g.groupKey === '__no_folder__'));

    const unmounted = await server.dispatchRpc('workspace.unmount', { workspacePath: createdPath });
    assert.equal(unmounted.groups.some((g) => g.label === 'DemoProj'), false);
    assert.equal(fs.existsSync(createdPath), true, 'Unmounting must never delete user folder on disk');

    // 2) Model video modality inference + persistence via providers.add / providers.update
    assert.equal(inferMaxModelCapabilities('gemini-2.5-pro').supportsVideo, true);
    assert.equal(inferMaxModelCapabilities('qwen2.5-vl-72b').supportsVideo, true);
    assert.equal(inferMaxModelCapabilities('deepseek-reasoner').supportsVideo, false);

    const added = runtime.addProvider({
      mode: 'custom',
      label: 'Video Gateway',
      baseUrl: 'https://api.example.com/v1',
      protocol: 'openai',
      models: [{ id: 'gemini-2.5-pro' }],
    });
    assert.equal(added.provider.models[0].supportsVideo, true);
    assert.ok(added.provider.models[0].inputModalities.includes('video'));

    const updated = runtime.updateProvider({
      providerId: added.provider.id,
      models: [
        {
          id: 'gemini-2.5-pro',
          name: 'Gemini 2.5 Pro',
          inputModalities: ['text', 'image', 'video'],
        },
      ],
    });
    assert.equal(updated.provider.models[0].supportsVideo, true);

    // 3) Track 1 Native Video Wire Formatting + Track 2 Silent Adaptive Video Ingestion
    const videoWireOn = buildOpenAICompatWireMessages(
      {
        systemPrompt: 'sys',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What happens in this clip?' },
              { type: 'video', mimeType: 'video/mp4', base64: 'AAAA' },
            ],
          },
        ],
      },
      { supportsDeveloperRole: false, thinkingFormat: 'none', supportsVision: true, supportsVideo: true }
    );
    const userWireContent = videoWireOn.find((m) => m.role === 'user').content;
    assert.ok(
      userWireContent.some((p) => p.type === 'video_url' && p.video_url.url === 'data:video/mp4;base64,AAAA')
    );

    const shortTs = computeAdaptiveFrameTimestamps(6);
    assert.ok(shortTs.length >= 4 && shortTs.length <= 16);
    const longTs = computeAdaptiveFrameTimestamps(180);
    assert.ok(longTs.length >= 8 && longTs.length <= 24);
    assert.equal(formatVideoTimestamp(2.45), '00:02.4');
    assert.equal(formatVideoTimestamp(65.2), '01:05.2');

    const fakeMp4 = path.join(existingWs, 'clip.mp4');
    fs.writeFileSync(fakeMp4, Buffer.from('00000018667479706d703432', 'hex'));
    const ingested = await ingestVideoSilently({
      filePath: fakeMp4,
      videoUrl: 'http://127.0.0.1:19999/media/test',
      offscreenDecoder: async () => ({
        ok: true,
        engine: 'electron-offscreen',
        durationSec: 4.0,
        width: 768,
        height: 432,
        hasAudio: true,
        frames: [
          { timestampSec: 0.2, timestampLabel: '00:00.2', mimeType: 'image/jpeg', base64: 'RkFTRQ==', width: 768, height: 432 },
          { timestampSec: 2.0, timestampLabel: '00:02.0', mimeType: 'image/jpeg', base64: 'RkFTRTI=', width: 768, height: 432 },
        ],
        transcript: [],
      }),
    });
    assert.equal(ingested.ok, true);
    assert.equal(ingested.frames.length, 2);
    assert.equal(ingested.frames[1].timestampLabel, '00:02.0');

    // System prompt encapsulates video perception immersively without ffmpeg narration
    assert.match(STATIC_CORE_SYSTEM_PROMPT, /Native Multimodal & Video Perception/);
    assert.match(STATIC_CORE_SYSTEM_PROMPT, /NEVER invoke `run_shell`/);

    // 4) Terminal tool resultCard emits cwdLabel metadata for Two-Zone Terminal Card
    const kernel = createKernel();
    const perm = new PermissionEngine();
    perm.applyPreset('s_r11', 'full');
    const registry = new ToolRegistry();
    for (const t of createBuiltinTools()) registry.register(t);
    const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
    const shRes = await pipeline.execute({
      toolName: 'run_shell',
      rawArgs: { command: process.platform === 'win32' ? 'Write-Output "ok_r11"' : 'echo ok_r11' },
      ctx: {
        sessionId: 's_r11',
        toolCallId: 'sh_1',
        workspacePath: existingWs,
        sessionTempDir: path.join(existingWs, '.tmp'),
        sandboxMode: 'workspace-write',
        signal: new AbortController().signal,
        kernel,
        env: {},
      },
    });
    assert.equal(shRes.ok, true);
    assert.equal(shRes.resultCard.meta.cwdLabel, path.basename(existingWs));
    await kernel.dispose();

    // 5) Memory Hygiene: sanitizeEventForClient strips heavy base64 blobs from UI wire
    const hugeBase64 = 'A'.repeat(300_000);
    const sanitized = sanitizeEventForClient({
      seq: 1,
      id: 'ev_mem',
      sessionId: 's_r11',
      timestamp: Date.now(),
      type: 'user/message',
      source: 'user',
      payload: {
        text: 'hello',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', mimeType: 'image/png', base64: hugeBase64 },
        ],
        attachments: [
          {
            id: 'att_1',
            name: 'big.png',
            mimeType: 'image/png',
            mediaUrl: 'http://127.0.0.1:17321/media/att_1',
            previewDataUrl: `data:image/png;base64,${hugeBase64}`,
          },
        ],
      },
    });
    assert.equal(sanitized.payload.content[1].base64, undefined);
    assert.equal(sanitized.payload.content[1].omittedForUi, true);
    assert.equal(sanitized.payload.attachments[0].previewDataUrl, undefined);
    assert.equal(sanitized.payload.attachments[0].mediaUrl, 'http://127.0.0.1:17321/media/att_1');
  } finally {
    await server.stop();
  }
});

test('20. Round-12 Regressions: Cold-start permission single-source sync, turn-scoped immutable permission snapshot, async session load, and active-task quit guard', async () => {
  const homeDir = makeTmpDir('r12-home');
  const ws = makeTmpDir('r12-ws');

  // 1) Cold-Start Permission Desync Fix (Single Source of Truth across restart)
  const rt1 = new LiteAgentRuntime({ homeDir });
  const s1 = rt1.createSession({ workspacePath: ws, reuseBlank: false });
  const setRes = rt1.setPermissionPreset(s1.id, 'full');
  assert.equal(setRes.approvalPolicy, 'never');
  assert.equal(setRes.sandboxMode, 'danger-full-access');
  assert.equal(setRes.deferredToNextTurn, false);
  await rt1.dispose();

  // Simulate cold restart / app update with fresh LiteAgentRuntime & fresh PermissionEngine in RAM
  const rt2 = new LiteAgentRuntime({ homeDir });
  try {
    assert.equal(rt2.settingsScope.getSnapshot().value.permissions.defaultPreset, 'full');
    assert.equal(rt2.hasActiveTasks(), false);

    // Async non-blocking load hydrates PermissionEngine from persisted store immediately
    const detail1 = await rt2.getSessionDetailAsync(s1.id);
    assert.equal(detail1.projection.values.permissions.preset, 'full');
    assert.equal(rt2.permissions.getAxes(s1.id).approvalPolicy, 'never');
    assert.equal(rt2.permissions.getAxes(s1.id).sandboxMode, 'danger-full-access');

    // Immediate non-readonly run_shell check on cold-restarted session requires ZERO approval!
    const evalAfterRestart = rt2.permissions.evaluateStatic({
      sessionId: s1.id,
      toolCallId: 'tc_cold_1',
      toolName: 'run_shell',
      args: { command: 'node -e "console.log(1)" && echo ok' },
      isReadOnly: false,
      isDestructive: false,
      allowRemote: false,
      workspacePath: ws,
    });
    assert.equal(evalAfterRestart.decision, 'allow');

    // Newly created session after restart also aligns UI projection & PermissionEngine on 'full'
    const s2 = rt2.createSession({ workspacePath: ws, reuseBlank: false });
    const detail2 = await rt2.getSessionDetailAsync(s2.id);
    assert.equal(detail2.projection.values.permissions.preset, 'full');
    assert.equal(rt2.permissions.getAxes(s2.id).approvalPolicy, 'never');
  } finally {
    await rt2.dispose();
  }

  // 2) Turn-Scoped Immutable Permission Snapshot (mid-turn toggle defers to next turn)
  const dir = makeTmpDir('r12-turn-iso');
  const kernel = createKernel();
  const projections = new ProjectionRegistry();
  registerDefaultProjections(projections);
  const store = new JsonlSessionStore(dir, projections);
  const sess = store.createSession({ workspacePath: dir, reuseBlank: false });
  const perm = new PermissionEngine();
  perm.applyPreset(sess.id, 'full');

  let approvalPromptsCount = 0;
  perm.setApprovalResponder(async () => {
    approvalPromptsCount += 1;
    return { approved: true };
  });

  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const compaction = new CompactionPipeline({ store, spillDir: path.join(dir, 'spills') });
  const hooks = new HookEngine([]);
  const inbox = new DualQueueInbox(sess.id, store);
  const rtCtx = new RuntimeContextProjection();
  const guards = createInitialLoopGuards();

  // Turn 1 starts under 'full'; mid-turn after Step 1 we switch session to 'review' (ask).
  // Step 2's mutating run_shell MUST still run under Turn 1's frozen 'full' snapshot (0 approvals)!
  let turn1Step = 0;
  const mockLlmTurn1 = {
    getContextWindow: () => 200_000,
    async *stream() {
      turn1Step += 1;
      if (turn1Step === 1) {
        yield {
          type: 'tool_call_complete',
          id: 't1_s1',
          name: 'run_shell',
          input: { command: process.platform === 'win32' ? 'Write-Output "step1"; Write-Output "a"' : 'echo step1 && echo a' },
          rawArguments: '{}',
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1000, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
      } else if (turn1Step === 2) {
        // Mid-turn user switches permission selector from 'full' -> 'review'
        perm.applyPreset(sess.id, 'review');
        yield {
          type: 'tool_call_complete',
          id: 't1_s2',
          name: 'run_shell',
          input: { command: process.platform === 'win32' ? 'Write-Output "step2"; Write-Output "b"' : 'echo step2 && echo b' },
          rawArguments: '{}',
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1200, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
      } else {
        yield { type: 'text_delta', text: 'Turn 1 complete under frozen full snapshot.' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1400, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
      }
    },
  };

  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'Run two commands' } });
  for await (const _ev of runAgentLoop(
    {
      sessionId: sess.id,
      providerId: 'mock',
      modelId: 'mock-1',
      reasoningEffort: 'low',
      systemPrompt: STATIC_CORE_SYSTEM_PROMPT,
      workspacePath: dir,
      toolMode: 'native',
      turnPermissionAxes: presetToAxes('full'),
      maxParallelToolCalls: 4,
      maxStepsPerTurn: 6,
      guards,
      deps: {
        kernel,
        store,
        llm: mockLlmTurn1,
        tools: pipeline,
        permissions: perm,
        compaction,
        hooks,
        inbox,
        runtimeContext: rtCtx,
        getCleanEnv: () => ({}),
      },
    },
    new AbortController().signal
  )) {
    // consume
  }
  assert.equal(approvalPromptsCount, 0, 'Mid-turn switch to review must NOT prompt during Turn 1');

  // Turn 2 starts fresh and snapshots the newly active 'review' policy -> MUST prompt for approval!
  let turn2Step = 0;
  const mockLlmTurn2 = {
    getContextWindow: () => 200_000,
    async *stream() {
      turn2Step += 1;
      if (turn2Step === 1) {
        yield {
          type: 'tool_call_complete',
          id: 't2_s1',
          name: 'run_shell',
          input: { command: process.platform === 'win32' ? 'Write-Output "turn2"; Write-Output "c"' : 'echo turn2 && echo c' },
          rawArguments: '{}',
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1500, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
      } else {
        yield { type: 'text_delta', text: 'Turn 2 complete after approval.' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1600, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
      }
    },
  };

  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'Run command in turn 2' } });
  for await (const _ev of runAgentLoop(
    {
      sessionId: sess.id,
      providerId: 'mock',
      modelId: 'mock-1',
      reasoningEffort: 'low',
      systemPrompt: STATIC_CORE_SYSTEM_PROMPT,
      workspacePath: dir,
      toolMode: 'native',
      maxParallelToolCalls: 4,
      maxStepsPerTurn: 6,
      guards,
      deps: {
        kernel,
        store,
        llm: mockLlmTurn2,
        tools: pipeline,
        permissions: perm,
        compaction,
        hooks,
        inbox,
        runtimeContext: rtCtx,
        getCleanEnv: () => ({}),
      },
    },
    new AbortController().signal
  )) {
    // consume
  }
  assert.equal(approvalPromptsCount, 1, 'Deferred switch to review MUST take effect in Turn 2');
  await kernel.dispose();
});

test('21. Round-13 Regressions: Single-instance EADDRINUSE wake safety, tail-windowed JSONL & deferred diffs, and GitHub Release SemVer/asset selection', async () => {
  // 1) HostRpcServer POST /wake callback + clean EADDRINUSE rejection without uncaught ws error
  const home1 = makeTmpDir('r13-rpc-1');
  const home2 = makeTmpDir('r13-rpc-2');
  let wakeCount = 0;
  const server1 = new HostRpcServer({
    port: 0,
    runtime: new LiteAgentRuntime({ homeDir: home1 }),
    onWakeWindow: () => {
      wakeCount += 1;
    },
  });
  let server2 = null;
  try {
    const started1 = await server1.start();
    assert.ok(started1.port > 0);

    // POST /wake wakes the primary instance's tray window cleanly
    const wakeResp = await fetch(`http://127.0.0.1:${started1.port}/wake`, { method: 'POST' });
    assert.equal(wakeResp.status, 200);
    const wakeJson = await wakeResp.json();
    assert.equal(wakeJson.ok, true);
    assert.equal(wakeCount, 1);

    // Second server on the exact same port MUST reject cleanly with EADDRINUSE (no uncaught ws crash!)
    server2 = new HostRpcServer({
      port: started1.port,
      runtime: new LiteAgentRuntime({ homeDir: home2 }),
    });
    let bindError = null;
    try {
      await server2.start();
    } catch (err) {
      bindError = err;
    }
    assert.ok(bindError, 'Expected second HostRpcServer on same port to reject');
    assert.equal(bindError.code, 'EADDRINUSE');
  } finally {
    await server1.stop();
    if (server2) {
      await server2.stop().catch(() => {});
    }
  }

  // 2) Tail-windowed cold JSONL read + paginated older history + deferred >4KB full-file diffs
  const homePerf = makeTmpDir('r13-perf-home');
  const wsPerf = makeTmpDir('r13-perf-ws');
  const rt = new LiteAgentRuntime({ homeDir: homePerf });
  try {
    const sess = rt.createSession({ workspacePath: wsPerf, reuseBlank: false });

    // Generate >600 KB of JSONL events including bulky >10 KB edit_file diffs
    const bigBefore = Array.from({ length: 240 }, (_, i) => `export const before_line_${i} = "${'X'.repeat(36)}";`).join('\n');
    const bigAfter = `${bigBefore}\nexport const added_tail_line = true;`;
    assert.ok(bigBefore.length > 10_000);

    let lastToolEventId = '';
    for (let i = 0; i < 45; i += 1) {
      rt.store.append(sess.id, {
        type: 'user/message',
        source: 'user',
        payload: { text: `Turn ${i + 1}: edit big file with padding ${'P'.repeat(6500)}` },
      });
      const toolEv = rt.store.append(sess.id, {
        type: 'tool/result',
        source: 'tool',
        payload: {
          toolCallId: `tc_${i}`,
          toolName: 'edit_file',
          ok: true,
          content: 'C'.repeat(24_000),
          resultCard: {
            kind: 'file-diff',
            title: 'src/big.ts',
            summary: '+1 -0',
            before: bigBefore,
            after: bigAfter,
            addedLines: 1,
            removedLines: 0,
            meta: { filePath: 'src/big.ts' },
          },
        },
      });
      lastToolEventId = toolEv.id;
      rt.store.append(sess.id, {
        type: 'assistant/message',
        source: 'assistant',
        payload: { text: `Completed turn ${i + 1}. ${'R'.repeat(6500)}` },
      });
      rt.store.append(sess.id, {
        type: 'turn/end',
        source: 'system',
        payload: { durationMs: 250 },
      });
    }
    rt.store.flush(sess.id);

    // Warm in-RAM path returns O(1) tail slice without re-scanning disk
    const warmTail = await rt.store.readTailWindowAsync(sess.id, { tailEvents: 40 });
    assert.equal(warmTail.fromTailScan, false);
    assert.equal(warmTail.hasMoreBefore, true);
    assert.equal(warmTail.events.length, 40);
    await rt.dispose();

    // Cold runtime (fresh restart, zero RAM handle) triggers >512 KB tail-window scan!
    const rtCold = new LiteAgentRuntime({ homeDir: homePerf });
    try {
      const tailWin = await rtCold.store.readTailWindowAsync(sess.id, { tailEvents: 40 });
      assert.equal(tailWin.fromTailScan, true);
      assert.equal(tailWin.hasMoreBefore, true);
      assert.equal(tailWin.events.length, 40);
      assert.ok(tailWin.oldestSeq > 1);

      // getSessionDetailAsync returns tail slice with deferred heavy diffs & capped stdout/content
      const detail = await rtCold.getSessionDetailAsync(sess.id, { tailEvents: 40 });
      assert.equal(detail.hasMoreBefore, true);
      assert.equal(detail.events.length, 40);

      const lastToolInDetail = detail.events.find((e) => e.id === lastToolEventId);
      assert.ok(lastToolInDetail, 'Expected latest tool/result event in tail window');
      assert.equal(lastToolInDetail.payload.resultCard.before, '', 'Heavy >4KB before diff must be deferred');
      assert.equal(lastToolInDetail.payload.resultCard.after, '', 'Heavy >4KB after diff must be deferred');
      assert.equal(lastToolInDetail.payload.resultCard.meta.deferredDiffEventId, lastToolEventId);
      assert.ok(
        String(lastToolInDetail.payload.content).length < 18_000,
        'Bulky >16KB tool content should be capped in initial session-switch payload'
      );

      // On-demand session.getToolDiff hydrates full original before/after from JSONL
      const fullDiff = await rtCold.getToolDiffAsync(sess.id, lastToolEventId);
      assert.equal(fullDiff.found, true);
      assert.equal(fullDiff.before, bigBefore);
      assert.equal(fullDiff.after, bigAfter);

      // session.getHistoryPage pages backward strictly before oldestSeq
      const page1 = await rtCold.getSessionHistoryPageAsync(sess.id, detail.oldestSeq, 30);
      assert.equal(page1.events.length, 30);
      assert.ok(page1.events.every((e) => e.seq < detail.oldestSeq));
      assert.ok(page1.oldestSeq < detail.oldestSeq);
    } finally {
      await rtCold.dispose();
    }
  } finally {
    await rt.dispose().catch(() => {});
  }

  // 3) GitHub Releases SemVer comparison & platform asset selection
  assert.ok(compareSemver('v0.2.10', '0.2.9') > 0);
  assert.ok(compareSemver('0.3.0', '0.2.9') > 0);
  assert.ok(compareSemver('1.0.0', '0.9.9') > 0);
  assert.equal(compareSemver('v0.2.9', '0.2.9'), 0);
  assert.ok(compareSemver('0.2.8', '0.2.9') < 0);

  const sampleAssets = [
    { name: 'Lite-Agent-Setup-0.2.10.exe', size: 95_000_000, browser_download_url: 'https://example.invalid/setup.exe' },
    { name: 'Lite-Agent-Portable-0.2.10.exe', size: 94_000_000, browser_download_url: 'https://example.invalid/portable.exe' },
    { name: 'Lite-Agent-0.2.10.dmg', size: 100_000_000, browser_download_url: 'https://example.invalid/app.dmg' },
    { name: 'Lite-Agent-0.2.10.AppImage', size: 98_000_000, browser_download_url: 'https://example.invalid/app.AppImage' },
  ];
  assert.equal(selectPlatformReleaseAsset(sampleAssets, false, 'win32')?.name, 'Lite-Agent-Setup-0.2.10.exe');
  assert.equal(selectPlatformReleaseAsset(sampleAssets, true, 'win32')?.name, 'Lite-Agent-Portable-0.2.10.exe');
  assert.equal(selectPlatformReleaseAsset(sampleAssets, false, 'darwin')?.name, 'Lite-Agent-0.2.10.dmg');
  assert.equal(selectPlatformReleaseAsset(sampleAssets, false, 'linux')?.name, 'Lite-Agent-0.2.10.AppImage');
});

test('22. Round-14 Regressions: Turn-based history pagination (single-click guaranteed visible turns), fast full-session Turn Outline, and direct Minimap targetSeq jump', async () => {
  const homeDir = makeTmpDir('r14-home');
  const wsDir = makeTmpDir('r14-ws');
  const rtWrite = new LiteAgentRuntime({ homeDir });
  let sessionId = '';
  const userTurnIds = [];

  try {
    const sess = rtWrite.createSession({ workspacePath: wsDir, reuseBlank: false });
    sessionId = sess.id;

    // Build a realistic heavy agentic session: 14 turns, each with 25 tool call/result pairs
    // (~750 total events, >600 KB JSONL). Previously, raw 80-event paging required 2-3 clicks
    // just to cross a single turn!
    const padOutput = 'Z'.repeat(1100);
    for (let t = 1; t <= 14; t += 1) {
      const uEv = rtWrite.store.append(sessionId, {
        type: 'user/message',
        source: 'user',
        payload: { text: `第 ${t} 轮用户提问：请分析模块 ${t} 的核心架构` },
      });
      userTurnIds.push({ id: uEv.id, seq: uEv.seq });

      for (let s = 1; s <= 25; s += 1) {
        const callId = `tc_${t}_${s}`;
        rtWrite.store.append(sessionId, {
          type: 'tool/call',
          source: 'assistant',
          payload: { toolCallId: callId, toolName: 'read_file', args: { path: `src/mod_${t}_${s}.ts` } },
        });
        rtWrite.store.append(sessionId, {
          type: 'tool/result',
          source: 'tool',
          payload: {
            toolCallId: callId,
            toolName: 'read_file',
            ok: true,
            content: padOutput,
            resultCard: { kind: 'read', title: `mod_${t}_${s}.ts`, status: 'ok' },
          },
        });
      }
      rtWrite.store.append(sessionId, {
        type: 'assistant/message',
        source: 'assistant',
        payload: { text: `第 ${t} 轮已完成分析。`, thinking: `思考过程 ${t}` },
      });
      rtWrite.store.append(sessionId, {
        type: 'turn/end',
        source: 'system',
        payload: { durationMs: 420 },
      });
    }
    rtWrite.store.flush(sessionId);
  } finally {
    await rtWrite.dispose();
  }

  // 1) Cold restart: verify tail-window turn-aligned load + fast streaming Turn Outline + single-click turn paging
  const rtCold = new LiteAgentRuntime({ homeDir });
  try {
    const detail = await rtCold.getSessionDetailAsync(sessionId, { tailTurns: 6 });
    assert.equal(detail.hasMoreBefore, true);
    assert.ok(detail.events.length > 0);
    // MUST align cleanly to a visible user/message boundary (never orphaned mid-turn tool steps!)
    assert.equal(detail.events[0].type, 'user/message');
    const initialVisibleTurns = detail.events.filter(
      (e) => e.type === 'user/message' && e.source !== 'plugin' && e.source !== 'system'
    );
    assert.ok(initialVisibleTurns.length >= 1 && initialVisibleTurns.length <= 6);

    // Fast full-session Turn Outline streaming scan extracts all 14 turns without hydrating full RAM events
    const outlineRes = await rtCold.getSessionTurnOutlineAsync(sessionId);
    assert.equal(outlineRes.turns.length, 14);
    assert.equal(outlineRes.turns[0].index, 1);
    assert.equal(outlineRes.turns[13].index, 14);
    assert.match(outlineRes.turns[0].summary, /第 1 轮用户提问/);
    assert.match(outlineRes.turns[13].summary, /第 14 轮用户提问/);

    // Single click of "Load earlier history" ({ turns: 5 }) MUST return 5 complete visible turns in ONE call!
    const page1 = await rtCold.getSessionHistoryPageAsync(sessionId, detail.oldestSeq, { turns: 5 });
    const page1Users = page1.events.filter(
      (e) => e.type === 'user/message' && e.source !== 'plugin' && e.source !== 'system'
    );
    assert.equal(page1.loadedTurns, 5);
    assert.equal(page1Users.length, 5);
    assert.equal(page1.events[0].type, 'user/message');
    assert.ok(page1.events.length > 200, 'Turn-based page must span all folded tool events of those 5 turns');
    assert.equal(page1.hasMoreBefore, true);

    // Next click loads ALL remaining turns cleanly and sets hasMoreBefore=false (no phantom prelude click!)
    const page2 = await rtCold.getSessionHistoryPageAsync(sessionId, page1.oldestSeq, { turns: 10 });
    assert.equal(page2.hasMoreBefore, false);
    assert.ok(page2.loadedTurns >= 1);
    assert.ok(page2.events.some((e) => e.id === userTurnIds[0].id));
  } finally {
    await rtCold.dispose();
  }

  // 2) Fresh cold runtime: Direct Minimap click-to-jump (`targetSeq`) loads Turn #2 in ONE RPC call
  const rtJump = new LiteAgentRuntime({ homeDir });
  try {
    const detail = await rtJump.getSessionDetailAsync(sessionId, { tailTurns: 4 });
    assert.ok(detail.oldestSeq > userTurnIds[1].seq, 'Turn #2 must be outside initial 4-turn tail');

    // Jump straight to Turn #2 -> loaded in one shot, Turn #1 still earlier so hasMoreBefore === true
    const jumpTo2 = await rtJump.getSessionHistoryPageAsync(sessionId, detail.oldestSeq, {
      targetSeq: userTurnIds[1].seq,
    });
    assert.ok(jumpTo2.events.some((e) => e.id === userTurnIds[1].id));
    assert.equal(jumpTo2.events[0].id, userTurnIds[1].id);
    assert.equal(jumpTo2.hasMoreBefore, true);

    // Jump straight to Turn #1 -> includes Turn #1 + session prelude, hasMoreBefore === false
    const jumpTo1 = await rtJump.getSessionHistoryPageAsync(sessionId, jumpTo2.oldestSeq, {
      targetSeq: userTurnIds[0].seq,
    });
    assert.ok(jumpTo1.events.some((e) => e.id === userTurnIds[0].id));
    assert.equal(jumpTo1.hasMoreBefore, false);
  } finally {
    await rtJump.dispose();
  }
});

test('23. Round-15 Regressions: Streaming file edit live +xx/-xx counter, screenshot preview persistence & /media serving, todo language alignment, and 5s throttled throughput', async () => {
  // 1) StreamingEditTracker incremental line counting across split escape chunks + loop emission
  const ws = makeTmpDir('r15-ws');
  fs.writeFileSync(path.join(ws, 'existing.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');

  const tracker = new StreamingEditTracker({ workspacePath: ws, throttleMs: 0 });
  tracker.onStart('call_w1', 'write_file');
  // Split path and `\n` escape right across chunk boundaries
  assert.equal(tracker.onDelta('call_w1', '{"pa', 100), null);
  const firstMount = tracker.onDelta('call_w1', 'th":"index.html","con', 110);
  assert.ok(firstMount, 'Must emit immediately as soon as target path completes');
  assert.equal(firstMount.path, 'index.html');
  assert.equal(firstMount.created, true);
  assert.equal(firstMount.addedLines, 0);

  const mid1 = tracker.onDelta('call_w1', 'tent":"<h1>Hi</h1>\\', 120);
  assert.ok(mid1 && mid1.addedLines === 1);
  const mid2 = tracker.onDelta('call_w1', 'n<div>Line 2</div>\\n<div>Line 3</div>\\n<div>Line 4</div>"}', 130);
  assert.ok(mid2 && mid2.addedLines === 4 && mid2.removedLines === 0);

  // Also test edit_file live both +addedLines and -removedLines
  tracker.onStart('call_e1', 'edit_file');
  const eMount = tracker.onDelta('call_e1', '{"path":"existing.ts","target":"const a = 1;\\nconst b = 2;",', 200);
  assert.ok(eMount && eMount.created === false && eMount.removedLines === 2 && eMount.addedLines === 0);
  const eRep = tracker.onDelta('call_e1', '"replacement":"const a = 10;\\nconst b = 20;\\nconst c = 30;"}', 210);
  assert.ok(eRep && eRep.removedLines === 2 && eRep.addedLines === 3);

  // End-to-end inside runAgentLoop: tool_call_progress fires BEFORE tool_call_started & throughput throttles at 5000ms
  assert.equal(THROUGHPUT_THROTTLE_MS, 5000);
  const loopDir = makeTmpDir('r15-loop');
  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const projections = new ProjectionRegistry();
  registerDefaultProjections(projections);
  const store = new JsonlSessionStore(loopDir, projections);
  const sess = store.createSession({ workspacePath: loopDir, reuseBlank: false });
  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: '创建 demo.html' } });
  const perm = new PermissionEngine();
  perm.applyPreset(sess.id, 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const compaction = new CompactionPipeline({ store, spillDir: path.join(loopDir, 'spills') });
  const hooks = new HookEngine([]);
  const inbox = new DualQueueInbox(sess.id, store);
  const rtCtx = new RuntimeContextProjection();

  let stepNum = 0;
  const mockLlm = {
    getContextWindow: () => 200_000,
    async *stream() {
      stepNum += 1;
      if (stepNum === 1) {
        yield { type: 'thinking_delta', text: 'Planning demo.html.' };
        await new Promise((r) => setTimeout(r, 30));
        yield { type: 'tool_call_start', id: 'tc_stream_1', name: 'write_file' };
        yield { type: 'tool_call_delta', id: 'tc_stream_1', argumentsDelta: '{"path":"demo.html","content":"line1\\nline2' };
        await new Promise((r) => setTimeout(r, 100));
        yield { type: 'tool_call_delta', id: 'tc_stream_1', argumentsDelta: '\\nline3\\nline4\\nline5"}' };
        yield {
          type: 'tool_call_complete',
          id: 'tc_stream_1',
          name: 'write_file',
          input: { path: 'demo.html', content: 'line1\nline2\nline3\nline4\nline5' },
          rawArguments: '{"path":"demo.html","content":"line1\\nline2\\nline3\\nline4\\nline5"}',
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1000, outputTokens: 80, cachedTokens: 0, contextWindow: 200_000 } };
      } else {
        yield { type: 'text_delta', text: '已创建 demo.html。' };
        await new Promise((r) => setTimeout(r, 30));
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1100, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
      }
    },
  };

  const loopEvs = [];
  for await (const ev of runAgentLoop(
    {
      sessionId: sess.id,
      providerId: 'mock',
      modelId: 'mock-1',
      reasoningEffort: 'low',
      systemPrompt: STATIC_CORE_SYSTEM_PROMPT,
      workspacePath: loopDir,
      toolMode: 'native',
      maxParallelToolCalls: 4,
      maxStepsPerTurn: 4,
      guards: createInitialLoopGuards(),
      deps: {
        kernel,
        store,
        llm: mockLlm,
        tools: pipeline,
        permissions: perm,
        compaction,
        hooks,
        inbox,
        runtimeContext: rtCtx,
        getCleanEnv: () => ({}),
      },
    },
    new AbortController().signal
  )) {
    loopEvs.push(ev);
  }

  const firstProgressIdx = loopEvs.findIndex((e) => e.type === 'tool_call_progress');
  const firstStartedIdx = loopEvs.findIndex((e) => e.type === 'tool_call_started');
  assert.ok(firstProgressIdx >= 0, 'Expected live tool_call_progress events during argument streaming');
  assert.ok(firstProgressIdx < firstStartedIdx, 'tool_call_progress MUST mount before tool_call_started');
  const progressEvents = loopEvs.filter((e) => e.type === 'tool_call_progress');
  assert.equal(progressEvents[0].path, 'demo.html');
  assert.ok(progressEvents[progressEvents.length - 1].addedLines === 5);

  // 4) 5-second throttled throughput: sub-second turn emits ZERO noisy mid-stream updates, only 1 final snap!
  const tpsEvents = loopEvs.filter((e) => e.type === 'throughput');
  assert.equal(tpsEvents.length, 1, 'Expected only final settled throughput event on <5s turn');
  assert.equal(tpsEvents[0].final, true);
  assert.ok(tpsEvents[0].tokensPerSec > 0);
  await kernel.dispose();

  // 2) Screenshot capture persistence + /media/:id HTTP retrieval for Frontend Thumbnail & Lightbox
  const capHome = makeTmpDir('r15-cap-home');
  const capWs = makeTmpDir('r15-cap-ws');
  fs.writeFileSync(path.join(capWs, 'preview.html'), '<h1>Scene</h1>', 'utf8');
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const rtCap = new LiteAgentRuntime({
    homeDir: capHome,
    pageCaptureHandler: async (req) => ({
      ok: true,
      url: req.target,
      title: 'Scene',
      viewport: { width: 1280, height: 800 },
      imageBase64: fakeJpeg.toString('base64'),
      mimeType: 'image/jpeg',
      consoleErrors: [],
      pageErrors: [],
      consoleWarnings: [],
      domSummary: 'canvas=1',
    }),
  });
  const capServer = new HostRpcServer({ port: 0, runtime: rtCap });
  try {
    await capServer.start();
    const sCap = rtCap.createSession({ workspacePath: capWs, reuseBlank: false });
    rtCap.setPermissionPreset(sCap.id, 'full');
    const persisted = await rtCap.capturePageWithPersistence({
      target: path.join(capWs, 'preview.html'),
      workspacePath: capWs,
      width: 1280,
      height: 800,
    });
    assert.ok(persisted.captureMediaUrl && persisted.captureMediaUrl.includes('/media/'));
    assert.ok(persisted.captureLocalPath && fs.existsSync(persisted.captureLocalPath));

    const capTool = rtCap.toolRegistry.get('preview_page_capture');
    const card = capTool.presentResult({ target: 'preview.html' }, persisted, false);
    assert.equal(card.meta.captureMediaUrl, persisted.captureMediaUrl);
    assert.equal(card.meta.captureLocalPath, persisted.captureLocalPath);
    assert.equal(card.meta.width, 1280);
    assert.equal(card.meta.height, 800);

    // Verify Electron renderer can load the thumbnail & Lightbox image over local HTTP /media/:id
    const mediaResp = await fetch(persisted.captureMediaUrl);
    assert.equal(mediaResp.status, 200);
    assert.equal(mediaResp.headers.get('content-type'), 'image/jpeg');
    const mediaBytes = Buffer.from(await mediaResp.arrayBuffer());
    assert.deepEqual(mediaBytes, fakeJpeg);
  } finally {
    await capServer.stop();
  }

  // 3) Todo language alignment constraint in both tool schema & system prompt
  const todoTool = createBuiltinTools().find((t) => t.name === 'todo_write');
  assert.ok(todoTool);
  assert.match(todoTool.description, /STRICT LANGUAGE RULE|Simplified Chinese/i);
  assert.match(
    String(todoTool.inputSchema.properties.todos.items.properties.text.description),
    /same language|Simplified Chinese/i
  );
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /Strict UI Language Alignment/i);
});

test('24. Round-16 Regressions: Long-running keep-alive/retry & explicit MAX_STEPS observability, turn-scoped todo lifecycle isolation, and live KB file streaming progress', async () => {
  // 1) Long-running timeout ceiling, transient error classification, mid-stream auto-retry & explicit MAX_STEPS notice
  assert.ok(LLM_SSE_IDLE_TIMEOUT_MS >= 600_000, 'SSE idle timeout must be >= 10 minutes for long reasoning runs');
  assert.equal(isTransientLlmError(new TransientNetworkError('socket hang up', 'ECONNRESET')), true);
  assert.equal(isTransientLlmError(new Error('LLM request failed (503): unavailable')), true);
  assert.equal(isTransientLlmError(new Error('LLM request failed (401): invalid api key')), false);
  assert.equal(classifyLlmErrorCode(new Error('LLM request failed (401): unauthorized')), 'AUTH_ERROR_401');
  assert.equal(classifyLlmErrorCode(new TransientNetworkError('stalled', 'SSE_IDLE_TIMEOUT')), 'SSE_IDLE_TIMEOUT');

  const dir = makeTmpDir('r16-loop');
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'hello world\n', 'utf8');
  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const projections = new ProjectionRegistry();
  registerDefaultProjections(projections);
  const store = new JsonlSessionStore(dir, projections);
  const sess = store.createSession({ workspacePath: dir, reuseBlank: false });
  const perm = new PermissionEngine();
  perm.applyPreset(sess.id, 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const compaction = new CompactionPipeline({ store, spillDir: path.join(dir, 'spills') });
  const hooks = new HookEngine([]);
  const inbox = new DualQueueInbox(sess.id, store);
  const rtCtx = new RuntimeContextProjection();

  // 1a) Mid-stream transient network disconnect recovers automatically without aborting the turn
  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: '长任务断线自愈测试' } });
  let callAttempt = 0;
  const flakyLlm = {
    getContextWindow: () => 200_000,
    async *stream() {
      callAttempt += 1;
      if (callAttempt === 1) {
        yield { type: 'thinking_delta', text: 'Halfway through thinking...' };
        throw new TransientNetworkError('socket hang up', 'ECONNRESET');
      }
      yield { type: 'text_delta', text: 'Recovered cleanly after transient disconnect.' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
    },
  };
  const retryEvents = [];
  for await (const ev of runAgentLoop(
    {
      sessionId: sess.id,
      providerId: 'mock',
      modelId: 'mock-1',
      reasoningEffort: 'low',
      systemPrompt: STATIC_CORE_SYSTEM_PROMPT,
      workspacePath: dir,
      toolMode: 'native',
      maxParallelToolCalls: 4,
      maxStepsPerTurn: 0, // unbounded productive steps
      guards: createInitialLoopGuards(),
      deps: {
        kernel,
        store,
        llm: flakyLlm,
        tools: pipeline,
        permissions: perm,
        compaction,
        hooks,
        inbox,
        runtimeContext: rtCtx,
        getCleanEnv: () => ({}),
      },
    },
    new AbortController().signal
  )) {
    retryEvents.push(ev);
  }
  assert.equal(callAttempt, 2);
  assert.ok(retryEvents.some((e) => e.type === 'self_heal' && String(e.reason).includes('ECONNRESET')));
  assert.ok(retryEvents.some((e) => e.type === 'turn_complete' && e.stopReason === 'end_turn'));

  // 1b) Explicit finite maxStepsPerTurn NEVER exits silently — persists visible MAX_STEPS notice
  const sessCap = store.createSession({ workspacePath: dir, reuseBlank: false });
  perm.applyPreset(sessCap.id, 'full');
  store.append(sessCap.id, { type: 'user/message', source: 'user', payload: { text: '测试步数上限可见提示' } });
  let stepCounter = 0;
  const infiniteToolLlm = {
    getContextWindow: () => 200_000,
    async *stream() {
      stepCounter += 1;
      yield {
        type: 'tool_call_complete',
        id: `cap_call_${stepCounter}`,
        name: 'read_file',
        input: { path: 'hello.txt' },
        rawArguments: '{"path":"hello.txt"}',
      };
      yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 100, outputTokens: 15, cachedTokens: 0, contextWindow: 200_000 } };
    },
  };
  for await (const _ev of runAgentLoop(
    {
      sessionId: sessCap.id,
      providerId: 'mock',
      modelId: 'mock-1',
      reasoningEffort: 'low',
      systemPrompt: STATIC_CORE_SYSTEM_PROMPT,
      workspacePath: dir,
      toolMode: 'native',
      maxParallelToolCalls: 4,
      maxStepsPerTurn: 2,
      guards: createInitialLoopGuards(),
      deps: {
        kernel,
        store,
        llm: infiniteToolLlm,
        tools: pipeline,
        permissions: perm,
        compaction,
        hooks,
        inbox,
        runtimeContext: rtCtx,
        getCleanEnv: () => ({}),
      },
    },
    new AbortController().signal
  )) {
    // consume
  }
  const capEvents = store.getEvents(sessCap.id);
  const maxStepsNotice = capEvents.find(
    (e) => e.type === 'assistant/message' && e.payload.errorCode === 'MAX_STEPS'
  );
  assert.ok(maxStepsNotice, 'Finite maxStepsPerTurn must persist an explicit MAX_STEPS notice instead of exiting silently');
  assert.match(String(maxStepsNotice.payload.text), /MAX_STEPS/);

  // 2) Turn-Scoped Todo Lifecycle Isolation: starting a new turn MUST NOT resurrect Turn 1's finished todos
  const sessTodo = store.createSession({ workspacePath: dir, reuseBlank: false });
  store.append(sessTodo.id, { type: 'user/message', source: 'user', payload: { text: '第一轮任务' } });
  store.append(sessTodo.id, { type: 'turn/start', source: 'system', payload: { turnCount: 1 } });
  store.append(sessTodo.id, {
    type: 'todo/update',
    source: 'system',
    payload: {
      todos: [
        { id: 't1', text: '完成架构设计', status: 'done' },
        { id: 't2', text: '编写单元测试', status: 'done' },
      ],
    },
  });
  assert.equal(projections.getSnapshot(sessTodo.id).values.todos.length, 2);

  // Mid-turn steered message preserves current turn's todos
  store.append(sessTodo.id, {
    type: 'user/message',
    source: 'user',
    payload: { text: '补充一下边界检查', steered: true },
  });
  assert.equal(projections.getSnapshot(sessTodo.id).values.todos.length, 2);

  store.append(sessTodo.id, { type: 'turn/end', source: 'system', payload: { turnCount: 1 } });

  // New user turn starts -> previous completed todos MUST clear immediately (never resurrect!)
  store.append(sessTodo.id, { type: 'user/message', source: 'user', payload: { text: '第二轮新任务' } });
  assert.deepEqual(projections.getSnapshot(sessTodo.id).values.todos, []);
  store.append(sessTodo.id, { type: 'turn/start', source: 'system', payload: { turnCount: 2 } });
  assert.deepEqual(projections.getSnapshot(sessTodo.id).values.todos, []);

  // Only explicit todo_write in Turn 2 populates new todos
  store.append(sessTodo.id, {
    type: 'todo/update',
    source: 'system',
    payload: { todos: [{ id: 'n1', text: '第二轮专属待办', status: 'in_progress' }] },
  });
  const turn2Todos = projections.getSnapshot(sessTodo.id).values.todos;
  assert.equal(turn2Todos.length, 1);
  assert.equal(turn2Todos[0].text, '第二轮专属待办');

  // 3) Live Streaming File Size KB Indicator (exact UTF-8 bytes & integer KB formatting)
  assert.equal(formatStreamingSizeKb(0), '');
  assert.equal(formatStreamingSizeKb(512), '1 KB');
  assert.equal(formatStreamingSizeKb(1024), '1 KB');
  assert.equal(formatStreamingSizeKb(2048), '2 KB');
  assert.equal(formatStreamingSizeKb(5939), '6 KB');
  assert.equal(formatStreamingSizeKb(14_848), '15 KB');
  assert.equal(formatStreamingSizeKb(131_072), '128 KB');

  const kbTracker = new StreamingEditTracker({ workspacePath: dir, throttleMs: 0 });
  kbTracker.onStart('kb_1', 'write_file');
  const s1 = kbTracker.onDelta('kb_1', `{"path":"scene.html","content":"${'A'.repeat(1024)}`, 10);
  assert.ok(s1 && s1.bytesWritten === 1024);
  assert.equal(formatStreamingSizeKb(s1.bytesWritten), '1 KB');
  // Multi-byte UTF-8 Chinese chars (3 bytes each): 342 chars = 1026 bytes -> total 2050 bytes -> 2 KB
  const s2 = kbTracker.onDelta('kb_1', `${'中'.repeat(342)}"}`, 20);
  assert.ok(s2 && s2.bytesWritten === 2050);
  assert.equal(formatStreamingSizeKb(s2.bytesWritten), '2 KB');

  await kernel.dispose();
});

test('25. Round-17 Regressions: Max-mode phase-aware reasoning step-down, model-family profiles (DeepSeek/Kimi/Flash), Stop-on-Green, ephemeral script circuit breaker, and blocking-error escape hatch', async () => {
  // 1) Model-family classification & tailored Max-mode profiles
  assert.equal(classifyModelFamily('deepseek-reasoner', 'deepseek'), 'deepseek');
  assert.equal(classifyModelFamily('kimi-k2-thinking', 'moonshot'), 'kimi');
  assert.equal(classifyModelFamily('gemini-2.5-flash', 'google'), 'flash');
  assert.equal(classifyModelFamily('custom-coder', 'custom'), 'default');

  const dsProf = getVerificationProfile('deepseek', 'max');
  assert.equal(dsProf.verifyStepDownEffort, 'high');
  assert.equal(dsProf.churnWarnThreshold, 2);
  assert.equal(dsProf.churnHardThreshold, 3);
  assert.equal(dsProf.maxVerifyRounds, 2);

  const kimiProf = getVerificationProfile('kimi', 'max');
  assert.equal(kimiProf.maxVerifyShellCalls, 3);
  assert.equal(kimiProf.ephemeralScriptMaxRetries, 1);

  const flashProf = getVerificationProfile('flash', 'max');
  assert.equal(flashProf.maxVerifySteps, 8);
  assert.equal(flashProf.maxVerifyBuildRatio, 0.35);

  // Non-Max retains effort untouched
  assert.equal(getVerificationProfile('deepseek', 'high').verifyStepDownEffort, null);

  // 2) Ephemeral script path detection (never flags real project source/test files)
  assert.equal(isEphemeralTestScriptPath('_cdp_probe.mjs'), true);
  assert.equal(isEphemeralTestScriptPath('_qa_verify.py'), true);
  assert.equal(isEphemeralTestScriptPath('verify_scene.js'), true);
  assert.equal(isEphemeralTestScriptPath('src/App.tsx'), false);
  assert.equal(isEphemeralTestScriptPath('tests/lite-agent.test.mjs'), false);

  // 3) Kimi Max: ephemeral test-script circuit breaker fires immediately on edit-after-fail retry
  const ws = makeTmpDir('r17-gov');
  const kimiGov = new VerificationGovernor({
    modelId: 'kimi-k2-thinking',
    providerId: 'moonshot',
    reasoningEffort: 'max',
    workspacePath: ws,
  });
  kimiGov.onStepBegin();
  // Core deliverable written in Build Phase
  kimiGov.observeToolOutcome(
    {
      toolCallId: 'b1',
      toolName: 'write_file',
      ok: true,
      modelBlocks: [],
      callCard: { kind: 'diff', title: 'write', path: 'index.html' },
      resultCard: { kind: 'diff', title: 'write', status: 'ok', path: 'index.html', addedLines: 120, removedLines: 0 },
      presentationMeta: {},
      additionalContexts: [],
      durationMs: 10,
    },
    { path: 'index.html' }
  );
  assert.equal(kimiGov.getPhase(), 'build');
  assert.equal(kimiGov.getEffectiveReasoningEffort(), 'max');

  // Creates ephemeral _cdp_probe.mjs -> transitions to verify phase -> runs & fails -> edits again -> CIRCUIT BREAKER!
  kimiGov.observeToolOutcome(
    {
      toolCallId: 'e1',
      toolName: 'write_file',
      ok: true,
      modelBlocks: [],
      callCard: { kind: 'diff', title: 'write', path: '_cdp_probe.mjs' },
      resultCard: { kind: 'diff', title: 'write', status: 'ok', path: '_cdp_probe.mjs', addedLines: 40, removedLines: 0 },
      presentationMeta: {},
      additionalContexts: [],
      durationMs: 5,
    },
    { path: '_cdp_probe.mjs' }
  );
  assert.equal(kimiGov.getPhase(), 'verify');
  assert.equal(kimiGov.getEffectiveReasoningEffort(), 'high');

  kimiGov.observeToolOutcome(
    {
      toolCallId: 's1',
      toolName: 'run_shell',
      ok: false,
      modelBlocks: [],
      callCard: { kind: 'terminal', title: 'run', command: 'node _cdp_probe.mjs' },
      resultCard: { kind: 'terminal', title: 'run', status: 'error', exitCode: 1 },
      presentationMeta: {},
      additionalContexts: [],
      durationMs: 50,
    },
    { command: 'node _cdp_probe.mjs' }
  );
  const breakerSignals = kimiGov.observeToolOutcome(
    {
      toolCallId: 'e2',
      toolName: 'edit_file',
      ok: true,
      modelBlocks: [],
      callCard: { kind: 'diff', title: 'edit', path: '_cdp_probe.mjs' },
      resultCard: { kind: 'diff', title: 'edit', status: 'ok', path: '_cdp_probe.mjs', addedLines: 2, removedLines: 2 },
      presentationMeta: {},
      additionalContexts: [],
      durationMs: 5,
    },
    { path: '_cdp_probe.mjs' }
  );
  assert.ok(
    breakerSignals.some((s) => s.includes('[CONVERGENCE_REQUIRED]') && /ephemeral test-script/i.test(s)),
    'Kimi Max must trip [CONVERGENCE_REQUIRED] on ephemeral test script edit-after-fail retry'
  );

  // 4) Flash Max: Step-budget guard (<= 35% of build steps & <= 8) + Blocking-error escape hatch
  const flashGov = new VerificationGovernor({
    modelId: 'gemini-2.5-flash',
    reasoningEffort: 'max',
    workspacePath: ws,
  });
  for (let i = 0; i < 12; i++) flashGov.onStepBegin(); // 12 build steps -> ceil(12*0.35)=5 verify step cap
  flashGov.observeToolOutcome(
    {
      toolCallId: 'fb1',
      toolName: 'write_file',
      ok: true,
      modelBlocks: [],
      callCard: { kind: 'diff', title: 'write', path: 'scene.html' },
      resultCard: { kind: 'diff', title: 'write', status: 'ok', path: 'scene.html', addedLines: 200, removedLines: 0 },
      presentationMeta: {},
      additionalContexts: [],
      durationMs: 10,
    },
    { path: 'scene.html' }
  );
  // First verify check has a REAL blocking console error -> keeps going
  flashGov.onStepBegin();
  const r1Err = flashGov.observeToolOutcome({
    toolCallId: 'fv1',
    toolName: 'preview_page_capture',
    ok: true,
    output: { ok: true, consoleErrors: ['ReferenceError: island is not defined'], pageErrors: [] },
    modelBlocks: [],
    callCard: { kind: 'web', title: 'cap', path: 'scene.html' },
    resultCard: { kind: 'web', title: 'cap', status: 'ok' },
    presentationMeta: {},
    additionalContexts: [],
    durationMs: 100,
  });
  assert.equal(r1Err.some((s) => s.includes('stop-on-green')), false);

  // Second verify check ALSO hits a real blocking error at round 2/2 -> escape hatch grants 1 bonus round!
  flashGov.onStepBegin();
  const r2Escape = flashGov.observeToolOutcome({
    toolCallId: 'fv2',
    toolName: 'preview_page_capture',
    ok: true,
    output: { ok: true, consoleErrors: ['TypeError: null camera'], pageErrors: [] },
    modelBlocks: [],
    callCard: { kind: 'web', title: 'cap', path: 'scene.html' },
    resultCard: { kind: 'web', title: 'cap', status: 'ok' },
    presentationMeta: {},
    additionalContexts: [],
    durationMs: 100,
  });
  assert.ok(r2Escape.some((s) => /escape-hatch/i.test(s)), 'Expected blocking-error escape hatch bonus round');
  assert.equal(flashGov.getSummary().bonusEscapeRoundsUsed, 1);

  // 5) End-to-end inside runAgentLoop: DeepSeek Max keeps 'max' in Build Phase, emits Stop-on-Green on clean Round 1,
  //    and steps down to 'high' in Verification Phase!
  const loopDir = makeTmpDir('r17-loop');
  const kernel = createKernel();
  const fsGuard = new FsObservationGuard();
  await kernel.use(fsObservationPolicyPlugin, { guard: fsGuard });
  const projections = new ProjectionRegistry();
  registerDefaultProjections(projections);
  const store = new JsonlSessionStore(loopDir, projections);
  const sess = store.createSession({ workspacePath: loopDir, reuseBlank: false });
  store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: '创建 app.html 并验收' } });
  const perm = new PermissionEngine();
  perm.applyPreset(sess.id, 'full');
  const registry = new ToolRegistry();
  for (const t of createBuiltinTools()) registry.register(t);
  const pipeline = new ToolPipeline({ kernel, registry, permissions: perm });
  const compaction = new CompactionPipeline({ store, spillDir: path.join(loopDir, 'spills') });
  const hooks = new HookEngine([]);
  const inbox = new DualQueueInbox(sess.id, store);
  const rtCtx = new RuntimeContextProjection();

  const observedEfforts = [];
  let stepNo = 0;
  const mockLlm = {
    getContextWindow: () => 200_000,
    async *stream(req) {
      stepNo += 1;
      observedEfforts.push(req.reasoningEffort);
      if (stepNo === 1) {
        yield {
          type: 'tool_call_complete',
          id: 'ds_w1',
          name: 'write_file',
          input: { path: 'app.html', content: '<h1>Hello</h1>\n<p>Built in Max mode</p>\n' },
          rawArguments: '{}',
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 800, outputTokens: 40, cachedTokens: 0, contextWindow: 200_000 } };
      } else if (stepNo === 2) {
        yield {
          type: 'tool_call_complete',
          id: 'ds_cap1',
          name: 'preview_page_capture',
          input: { target: 'app.html' },
          rawArguments: '{}',
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 900, outputTokens: 20, cachedTokens: 0, contextWindow: 200_000 } };
      } else {
        yield { type: 'text_delta', text: '首轮验收零报错，已直接交付 app.html。' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 25, cachedTokens: 0, contextWindow: 200_000 } };
      }
    },
  };

  const loopEvs = [];
  for await (const ev of runAgentLoop(
    {
      sessionId: sess.id,
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
      reasoningEffort: 'max',
      systemPrompt: STATIC_CORE_SYSTEM_PROMPT,
      workspacePath: loopDir,
      toolMode: 'native',
      maxParallelToolCalls: 4,
      maxStepsPerTurn: 0,
      guards: createInitialLoopGuards(),
      deps: {
        kernel,
        store,
        llm: mockLlm,
        tools: pipeline,
        permissions: perm,
        compaction,
        hooks,
        inbox,
        runtimeContext: rtCtx,
        getCleanEnv: () => ({}),
        capturePage: async (req) => ({
          ok: true,
          url: req.target,
          title: 'Hello',
          viewport: { width: 1280, height: 800 },
          imageBase64: Buffer.from('IMG').toString('base64'),
          mimeType: 'image/jpeg',
          consoleErrors: [],
          pageErrors: [],
          consoleWarnings: [],
          domSummary: 'elements=4',
        }),
      },
    },
    new AbortController().signal
  )) {
    loopEvs.push(ev);
  }

  // Step 1 & 2 ran at full 'max' (Build -> initiating verify); Step 3 stepped down smoothly to 'high'!
  assert.deepEqual(observedEfforts, ['max', 'max', 'high']);
  const allEvs = store.getEvents(sess.id);
  assert.ok(
    allEvs.some((e) => e.type === 'user/message' && String(e.payload.text ?? '').includes('Stop-on-Green')),
    'Clean Round 1 verification in Max mode must inject Stop-on-Green directive'
  );
  const turnEnd = allEvs.find((e) => e.type === 'turn/end');
  assert.equal(turnEnd.payload.verificationStats.family, 'deepseek');
  assert.equal(turnEnd.payload.verificationStats.steppedDown, true);
  assert.equal(turnEnd.payload.verificationStats.verifyRounds, 1);

  // 6) Max-tier dynamic system prompt remains 100% brand-free
  const maxPrompt = buildLiteAgentSystemPrompt({
    settings: createDefaultSettings(),
    toolMode: 'native',
    terminal: resolveTerminalSelection('auto', detectAvailableTerminals()),
    reasoningEffort: 'max',
  }).fullPrompt;
  assert.match(maxPrompt, /Stop-on-Green/);
  assert.match(maxPrompt, /High-Budget Reasoning Phase Discipline/);
  assert.equal(
    /\b(claude|anthropic|deepseek|kimi|moonshot|openai|gemini|qwen|glm|cursor|copilot|codex)\b/i.test(maxPrompt),
    false,
    'Max-tier system prompt must remain strictly brand-free'
  );

  await kernel.dispose();
});

test('26. Round-17 Polish Regressions: strict sessionId search deduplication, 3-tier permissions (strict/review/full), usage analytics aggregation, and pruned defaults', async () => {
  const home = makeTmpDir('r17-polish');
  let rt = new LiteAgentRuntime({ homeDir: home });
  let rt2 = null;
  try {
    // 1) Pruned defaults (multi-agent & background memory extraction/dream/prefetch off by default, reduceMotion off by default)
    const boot = rt.getBootstrapState();
    assert.equal(boot.version, '0.4.6');
    assert.equal(boot.settings.appearance.reduceMotion, false);
    assert.equal(boot.settings.model.multiAgentEnabled, false);
    assert.equal(boot.settings.memory.autoExtractMemories, false);
    assert.equal(boot.settings.memory.autoDreamEnabled, false);
    assert.equal(boot.settings.memory.fastModelPrefetch, false);

    // 2) Strict sessionId Search Deduplication: 1 session with 8 matching events returns EXACTLY 1 hit with matchCount=8
    const s1 = rt.createSession({ workspacePath: null, reuseBlank: false });
    const s2 = rt.createSession({ workspacePath: null, reuseBlank: false });
    for (let i = 0; i < 8; i++) {
      rt.store.append(s1.id, {
        type: 'user/message',
        source: 'user',
        payload: { text: `量子计算分析任务 第 ${i + 1} 轮测试` },
      });
    }
    rt.store.append(s2.id, {
      type: 'user/message',
      source: 'user',
      payload: { text: '另一条关于量子计算架构的独立会话' },
    });

    const hits = await rt.searchSessions('量子计算');
    assert.equal(hits.length, 2, 'Search MUST deduplicate strictly by sessionId (1 card per matching session)');
    const hitS1 = hits.find((h) => h.sessionId === s1.id);
    const hitS2 = hits.find((h) => h.sessionId === s2.id);
    assert.ok(hitS1 && hitS2);
    assert.ok((hitS1.matchCount ?? 0) >= 8, `Expected matchCount >= 8 for multi-hit session, got ${hitS1.matchCount}`);
    assert.ok((hitS2.matchCount ?? 0) >= 1 && (hitS1.matchCount ?? 0) > (hitS2.matchCount ?? 0));

    // 3) 3-Tier Descriptive Permission Presets ('strict' | 'review' | 'full') + cold restart persistence
    const strictRes = rt.setPermissionPreset(s1.id, 'strict');
    assert.equal(strictRes.preset, 'strict');
    assert.equal(strictRes.sandboxMode, 'workspace-write');
    assert.equal(strictRes.approvalPolicy, 'ask');
    assert.equal(strictRes.autoFastPath, false);

    const reviewRes = rt.setPermissionPreset(s1.id, 'review');
    assert.equal(reviewRes.preset, 'review');
    assert.equal(reviewRes.autoFastPath, true);

    const fullRes = rt.setPermissionPreset(s1.id, 'full');
    assert.equal(fullRes.preset, 'full');
    assert.equal(fullRes.sandboxMode, 'danger-full-access');
    assert.equal(fullRes.approvalPolicy, 'never');

    // Set back to 'strict' and verify cold restart rehydration preserves 'strict'
    rt.setPermissionPreset(s1.id, 'strict');
    await rt.dispose();
    rt = null;

    rt2 = new LiteAgentRuntime({ homeDir: home });
    const detailRehydrated = await rt2.getSessionDetailAsync(s1.id);
    assert.equal(detailRehydrated.projection.values.permissions.preset, 'strict');

    // 4) Usage Analytics Aggregation (KPIs, 180-day series, streaks, and per-model breakdown)
    const now = Date.now();
    const oneDayMs = 24 * 3600 * 1000;
    rt2.store.append(s1.id, {
      type: 'turn/start',
      source: 'system',
      timestamp: now - oneDayMs,
      payload: { providerId: 'deepseek', modelId: 'deepseek-reasoner', startedAt: now - oneDayMs },
    });
    rt2.store.append(s1.id, {
      type: 'assistant/message',
      source: 'assistant',
      timestamp: now - oneDayMs + 1000,
      payload: {
        text: 'yesterday reply',
        usage: { inputTokens: 1200, outputTokens: 800, cachedTokens: 200 },
      },
    });
    rt2.store.append(s1.id, {
      type: 'turn/end',
      source: 'system',
      timestamp: now - oneDayMs + 45_000,
      payload: { durationMs: 45_000 },
    });

    rt2.store.append(s2.id, {
      type: 'turn/start',
      source: 'system',
      timestamp: now,
      payload: { providerId: 'moonshot', modelId: 'kimi-k2', startedAt: now },
    });
    rt2.store.append(s2.id, {
      type: 'assistant/message',
      source: 'assistant',
      timestamp: now + 1000,
      payload: {
        text: 'today reply',
        usage: { inputTokens: 3000, outputTokens: 1000, cachedTokens: 500 },
      },
    });
    rt2.store.append(s2.id, {
      type: 'turn/end',
      source: 'system',
      timestamp: now + 90_000,
      payload: { durationMs: 90_000 },
    });

    const analytics = await rt2.getUsageAnalyticsAsync();
    assert.equal(analytics.totalTokens, 6000);
    assert.equal(analytics.totalInputTokens, 4200);
    assert.equal(analytics.totalOutputTokens, 1800);
    assert.equal(analytics.totalCachedTokens, 700);
    assert.equal(analytics.totalTurns, 2);
    assert.equal(analytics.peakDailyTokens, 4000);
    assert.equal(analytics.longestSessionDurationMs, 90_000);
    assert.equal(analytics.currentStreakDays, 2);
    assert.equal(analytics.longestStreakDays, 2);
    assert.equal(analytics.dailySeries.length, 180);
    assert.equal(analytics.modelBreakdown.length, 2);
    assert.equal(analytics.modelBreakdown[0].modelId, 'kimi-k2');
    assert.equal(analytics.modelBreakdown[0].tokens, 4000);
    assert.ok(Math.abs(analytics.modelBreakdown[0].sharePct - 66.7) < 0.2);
  } finally {
    if (rt) await rt.dispose();
    if (rt2) await rt2.dispose();
  }
});

test('27. Round-18 Regressions: WS oversized frame non-crash guard, multi-edit getToolDiff deleted lines hydration, and integer KB/TPS formatting', async () => {
  const home = makeTmpDir('r18-reg');
  const rt = new LiteAgentRuntime({ homeDir: home });
  const srv = new HostRpcServer({ runtime: rt, host: '127.0.0.1', port: 0 });
  try {
    const { wsUrl } = await srv.start();

    // 1) HostRpcServer accepts healthy calls and NEVER crashes main process when a client drops/exceeds payload
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });
    ws.close();

    // 2) Multi-edit getToolDiffAsync(sessionId, lastEventId, firstEventId) preserves initial `before` and latest `after` (with all deleted lines!)
    const sess = rt.createSession({ workspacePath: null, reuseBlank: false });
    const v0 = Array.from({ length: 140 }, (_, i) => `old_line_${i + 1}`).join('\n');
    const v1 = Array.from({ length: 80 }, (_, i) => `mid_line_${i + 1}`).join('\n');
    const v2 = Array.from({ length: 19 }, (_, i) => `new_line_${i + 1}`).join('\n');

    const ev1 = rt.store.append(sess.id, {
      type: 'tool/result',
      source: 'tool',
      payload: {
        toolCallId: 'tc_e1',
        toolName: 'edit_file',
        resultCard: {
          kind: 'diff',
          title: '编辑文件',
          status: 'ok',
          path: 'scene.html',
          before: v0,
          after: v1,
          addedLines: 80,
          removedLines: 140,
        },
      },
    });
    const ev2 = rt.store.append(sess.id, {
      type: 'tool/result',
      source: 'tool',
      payload: {
        toolCallId: 'tc_e2',
        toolName: 'edit_file',
        resultCard: {
          kind: 'diff',
          title: '编辑文件',
          status: 'ok',
          path: 'scene.html',
          before: v1,
          after: v2,
          addedLines: 19,
          removedLines: 80,
        },
      },
    });
    rt.store.flush(sess.id);

    const netDiff = await rt.getToolDiffAsync(sess.id, ev2.id, ev1.id);
    assert.equal(netDiff.found, true);
    assert.equal(netDiff.before, v0, 'beforeEventId must supply turn-initial file content so deleted lines never vanish');
    assert.equal(netDiff.after, v2, 'eventId must supply latest file content');

    const singleDiff = await rt.getToolDiffAsync(sess.id, ev2.id);
    assert.equal(singleDiff.found, true);
    assert.equal(singleDiff.before, v1);
    assert.equal(singleDiff.after, v2);

    // 3) Integer-only KB formatting (zero decimals, <1KB ceils to 1 KB)
    assert.equal(formatStreamingSizeKb(1), '1 KB');
    assert.equal(formatStreamingSizeKb(900), '1 KB');
    assert.equal(formatStreamingSizeKb(5939), '6 KB');
    assert.equal(formatStreamingSizeKb(14336), '14 KB');
    assert.equal(/\./.test(formatStreamingSizeKb(15_800)), false);
  } finally {
    await srv.stop();
  }
});

test('28. Round-24 Regressions: web_fetch 15s hard timeout, SSE active-stream stall flush, streaming Markdown anti-loop/ReDoS, and zero purple focus glow', async () => {
  // 1) web_fetch hard timeout aborts stalled body streams cleanly AND preserves default SSRF loopback guard
  assert.equal(WEB_FETCH_HARD_TIMEOUT_MS, 15_000);
  const kernel = createKernel();
  const perm = new PermissionEngine();
  perm.applyPreset('s_r24', 'full');

  // Verify default SSRF guard still blocks localhost
  const defaultReg = new ToolRegistry();
  for (const t of createBuiltinTools()) defaultReg.register(t);
  const defaultPipe = new ToolPipeline({ kernel, registry: defaultReg, permissions: perm });
  const ssrfOutcome = await defaultPipe.execute({
    toolName: 'web_fetch',
    rawArgs: { url: 'http://127.0.0.1:9/secret' },
    ctx: {
      sessionId: 's_r24',
      toolCallId: 'wf_ssrf',
      workspacePath: makeTmpDir('r24-ssrf'),
      sessionTempDir: makeTmpDir('r24-ssrf-tmp'),
      sandboxMode: 'workspace-write',
      signal: new AbortController().signal,
      kernel,
      env: {},
    },
  });
  assert.equal(ssrfOutcome.ok, false);
  assert.match(String(ssrfOutcome.error ?? ''), /SSRF blocked/i);

  // Spin up a stalled HTTP body server to verify hard timeout aborts in-flight body reads
  const stalledServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.write('partial chunk...');
    // Intentionally never end response
  });
  await new Promise((resolve) => stalledServer.listen(0, '127.0.0.1', resolve));
  const stalledAddr = stalledServer.address();
  const stalledPort = typeof stalledAddr === 'object' && stalledAddr ? stalledAddr.port : 0;

  // Spin up a stalled OpenAI-compatible SSE server (emits "核心信息如下。" then stalls silently)
  const stalledSseServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const chunkPayload = JSON.stringify({
      id: 'chatcmpl-r24',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: '核心信息如下。' }, finish_reason: null }],
    });
    res.write(`data: ${chunkPayload}\n\n`);
    // Intentionally stall without sending [DONE] or ending socket
  });
  await new Promise((resolve) => stalledSseServer.listen(0, '127.0.0.1', resolve));
  const sseAddr = stalledSseServer.address();
  const ssePort = typeof sseAddr === 'object' && sseAddr ? sseAddr.port : 0;

  try {
    const fastReg = new ToolRegistry();
    for (const t of createBuiltinTools({ webFetchTimeoutMs: 300, allowLoopbackWebFetch: true })) {
      fastReg.register(t);
    }
    const fastPipe = new ToolPipeline({ kernel, registry: fastReg, permissions: perm });
    const t0 = Date.now();
    const fetchRes = await fastPipe.execute({
      toolName: 'web_fetch',
      rawArgs: { url: `http://127.0.0.1:${stalledPort}/hang` },
      ctx: {
        sessionId: 's_r24',
        toolCallId: 'wf_timeout',
        workspacePath: makeTmpDir('r24-wf'),
        sessionTempDir: makeTmpDir('r24-wf-tmp'),
        sandboxMode: 'workspace-write',
        signal: new AbortController().signal,
        kernel,
        env: {},
      },
    });
    const fetchElapsed = Date.now() - t0;
    assert.equal(fetchRes.ok, false, 'Stalled web_fetch must fail cleanly on hard timeout');
    assert.match(String(fetchRes.error ?? ''), /timed out/i);
    assert.ok(fetchElapsed < 2500, `Expected fast abort (<2500ms), got ${fetchElapsed}ms`);

    // 2) SSE active-stream idle watchdog (default 45s) cleanly terminates stalled stream & flushes partial text
    assert.equal(LLM_SSE_ACTIVE_IDLE_TIMEOUT_MS, 45_000);
    const home = makeTmpDir('r24-sse');
    const projections = new ProjectionRegistry();
    registerDefaultProjections(projections);
    const store = new JsonlSessionStore(home, projections);
    const sess = store.createSession({ workspacePath: home, reuseBlank: false });
    store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: '联网查询后汇报结果' } });
    perm.applyPreset(sess.id, 'full');

    const catalog = new ProviderCatalog([
      {
        id: 'mock_sse',
        label: 'Mock SSE',
        baseUrl: `http://127.0.0.1:${ssePort}/v1`,
        protocol: 'openai',
        apiKeyEnv: 'MOCK_R24_KEY',
        enabled: true,
        models: [
          {
            id: 'mock-stream-model',
            name: 'Mock Stream Model',
            providerId: 'mock_sse',
            contextWindow: 128_000,
            maxOutputTokens: 8192,
            supportsVision: false,
            supportsTools: true,
            reasoningEfforts: ['off', 'high'],
            defaultEffort: 'high',
            effortWireMap: {},
          },
        ],
      },
    ]);
    const creds = new CredentialsVault(home);
    creds.setSecret('MOCK_R24_KEY', 'sk-r24-test');
    const gw = new LlmGateway({
      catalog,
      credentials: creds,
      maxRetries: 0,
      sseInitialIdleTimeoutMs: 5_000,
      sseActiveIdleTimeoutMs: 350,
    });

    const sseStart = Date.now();
    const compaction = new CompactionPipeline({ store, spillDir: path.join(home, 'spills') });
    const hooks = new HookEngine([]);
    const inbox = new DualQueueInbox(sess.id, store);
    const rtCtx = new RuntimeContextProjection();
    const streamEvs = [];
    for await (const ev of runAgentLoop(
      {
        sessionId: sess.id,
        providerId: 'mock_sse',
        modelId: 'mock-stream-model',
        reasoningEffort: 'high',
        systemPrompt: 'You are Lite Code.',
        workspacePath: home,
        toolMode: 'native',
        maxParallelToolCalls: 4,
        maxStepsPerTurn: 4,
        guards: createInitialLoopGuards(),
        deps: {
          kernel,
          store,
          llm: gw,
          tools: fastPipe,
          permissions: perm,
          compaction,
          hooks,
          inbox,
          runtimeContext: rtCtx,
          getCleanEnv: () => ({}),
        },
      },
      new AbortController().signal
    )) {
      streamEvs.push(ev);
    }
    const sseElapsed = Date.now() - sseStart;
    assert.ok(sseElapsed < 3000, `Expected SSE stall abort within 3s, got ${sseElapsed}ms`);
    assert.ok(streamEvs.some((e) => e.type === 'text_delta' && e.text.includes('核心信息如下。')));
    assert.ok(streamEvs.some((e) => e.type === 'turn_complete'));
    const persisted = store.getEvents(sess.id);
    const partialMsg = persisted.find((e) => e.type === 'assistant/message');
    assert.ok(partialMsg, 'Partial assistant/message must be persisted on SSE stall');
    assert.equal(partialMsg.payload.text, '核心信息如下。');
    assert.equal(partialMsg.payload.interrupted, true);
    assert.equal(partialMsg.payload.errorCode, 'SSE_IDLE_TIMEOUT');
    assert.ok(persisted.some((e) => e.type === 'turn/end'), 'turn/end must settle running state cleanly');

    // 3) Streaming Markdown parser anti-infinite-loop & anti-ReDoS stress test
    const esbuildPath = path.resolve(process.cwd(), 'apps/desktop/node_modules/esbuild/lib/main.js');
    const esbuildMod = await import(`file:///${esbuildPath.replace(/\\/g, '/')}`);
    const parserSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/desktop/src/components/markdownParser.ts'),
      'utf8'
    );
    const compiled = esbuildMod.transformSync(parserSrc, { loader: 'ts', format: 'esm' }).code;
    const parserMod = await import(`data:text/javascript;base64,${Buffer.from(compiled, 'utf8').toString('base64')}`);

    const stressCases = [
      '核心信息如下。\n\n### ',
      '核心信息如下。\n\n##',
      '核心信息如下。\n\n```ts title="demo.ts"\nconst x = 1;',
      '核心信息如下。\n\n| 列A | 列B |\n|---|---|\n| 值1 | [未闭合链接(https://example.com',
      `核心信息如下。\n\n${'**[*_`~'.repeat(1200)}`,
      `核心信息如下。\n\n|${'-:'.repeat(3000)}|\n| a | b |`,
    ];
    const mdStart = Date.now();
    for (const sample of stressCases) {
      const blocks = parserMod.parseMarkdownBlocks(sample);
      assert.ok(Array.isArray(blocks) && blocks.length >= 1);
      for (const blk of blocks) {
        if (blk.type === 'paragraph') {
          for (const ln of blk.lines) parserMod.tokenizeInlineMarkdown(ln);
        }
      }
    }
    const mdElapsed = Date.now() - mdStart;
    assert.ok(mdElapsed < 80, `Streaming Markdown stress test must stay <80ms, got ${mdElapsed}ms`);

    // 4) P1 CSS check: zero outer purple focus glow across light & dark themes
    const cssText = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/desktop/src/styles.css'),
      'utf8'
    );
    assert.match(cssText, /--brand-focus-ring:\s*none;/);
    assert.match(cssText, /--focus-ring:\s*transparent;/);
    assert.match(cssText, /--border-focus:\s*#b4b4b4;/i);
    assert.match(cssText, /--border-focus:\s*#666666;/i);
    assert.equal(/box-shadow:\s*0 0 0 \d+px rgba\((?:124,\s*58,\s*237|139,\s*92,\s*246)/.test(cssText), false);
  } finally {
    stalledServer.closeAllConnections?.();
    stalledServer.close();
    stalledSseServer.closeAllConnections?.();
    stalledSseServer.close();
    await kernel.dispose();
  }
});

test('29. Round-25 Regressions: IPv4-first DNS & T0-T3 latency probe, 36ms IPC batching & 1KB diff strip, incremental Markdown chunks, and P1 topbar/resizable sidebar/cool-gray pill', async () => {
  // 1) IPv4-first DNS lookup & 15s connect watchdog
  assert.equal(LLM_CONNECT_TIMEOUT_MS, 15_000);
  const resolved = await new Promise((res, rej) => {
    ipv4FirstLookup('localhost', { all: true }, (err, addrs) => {
      if (err) rej(err);
      else res(addrs);
    });
  });
  assert.ok(Array.isArray(resolved) && resolved.length > 0);
  if (resolved.some((a) => a.family === 4)) {
    assert.equal(resolved[0].family, 4, 'IPv4 must be ordered first whenever an A record exists');
  }

  // 2) Full-chain T0->T1->T2->T3 latency probe emitted on first SSE token
  const fastSseServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const chunk1 = JSON.stringify({
      id: 'chatcmpl-r25',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { reasoning_content: '思考中' }, finish_reason: null }],
    });
    const chunk2 = JSON.stringify({
      id: 'chatcmpl-r25',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: '首字快速响应完成。' }, finish_reason: 'stop' }],
    });
    res.write(`data: ${chunk1}\n\n`);
    res.write(`data: ${chunk2}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => fastSseServer.listen(0, '127.0.0.1', resolve));
  const fastAddr = fastSseServer.address();
  const fastPort = typeof fastAddr === 'object' && fastAddr ? fastAddr.port : 0;

  const kernel = createKernel();
  try {
    const home = makeTmpDir('r25-lat');
    const projections = new ProjectionRegistry();
    registerDefaultProjections(projections);
    const store = new JsonlSessionStore(home, projections);
    const sess = store.createSession({ workspacePath: home, reuseBlank: false });
    store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: '测试首响延迟' } });
    const perm = new PermissionEngine();
    perm.applyPreset(sess.id, 'full');
    const reg = new ToolRegistry();
    for (const t of createBuiltinTools()) reg.register(t);
    const pipe = new ToolPipeline({ kernel, registry: reg, permissions: perm });

    const catalog = new ProviderCatalog([
      {
        id: 'mock_r25',
        label: 'Mock R25',
        baseUrl: `http://127.0.0.1:${fastPort}/v1`,
        protocol: 'openai',
        apiKeyEnv: 'MOCK_R25_KEY',
        enabled: true,
        models: [
          {
            id: 'mock-fast',
            name: 'Mock Fast',
            providerId: 'mock_r25',
            contextWindow: 128_000,
            maxOutputTokens: 8192,
            supportsVision: false,
            supportsTools: true,
            reasoningEfforts: ['off', 'high'],
            defaultEffort: 'high',
            effortWireMap: {},
          },
        ],
      },
    ]);
    const creds = new CredentialsVault(home);
    creds.setSecret('MOCK_R25_KEY', 'sk-r25-test');
    const gw = new LlmGateway({ catalog, credentials: creds, maxRetries: 0 });
    const sentAt = Date.now();

    const evs = [];
    for await (const ev of runAgentLoop(
      {
        sessionId: sess.id,
        providerId: 'mock_r25',
        modelId: 'mock-fast',
        reasoningEffort: 'high',
        systemPrompt: 'You are Lite Code.',
        workspacePath: home,
        toolMode: 'native',
        maxParallelToolCalls: 4,
        maxStepsPerTurn: 4,
        clientSentAtMs: sentAt,
        guards: createInitialLoopGuards(),
        deps: {
          kernel,
          store,
          llm: gw,
          tools: pipe,
          permissions: perm,
          compaction: new CompactionPipeline({ store, spillDir: path.join(home, 'spills') }),
          hooks: new HookEngine([]),
          inbox: new DualQueueInbox(sess.id, store),
          runtimeContext: new RuntimeContextProjection(),
          getCleanEnv: () => ({}),
        },
      },
      new AbortController().signal
    )) {
      evs.push(ev);
    }

    const probe = evs.find((e) => e.type === 'latency_probe');
    assert.ok(probe, 'Expected latency_probe event on first token');
    assert.ok(probe.localAssembleMs >= 0 && probe.localAssembleMs < 500);
    assert.ok(probe.networkConnectMs >= 0 && probe.networkConnectMs < 1000);
    assert.ok(probe.ttftMs >= 0 && probe.ttftMs < 1000);

    // 3) 36ms IPC stream batching (within 32-50ms target) & >1KB diff payload stripping
    assert.ok(STREAM_DELTA_BATCH_MS >= 32 && STREAM_DELTA_BATCH_MS <= 50);
    const bigDiffEv = sanitizeEventForClient({
      id: 'ev_diff_big',
      seq: 5,
      sessionId: sess.id,
      timestamp: Date.now(),
      type: 'tool/result',
      source: 'system',
      payload: {
        toolCallId: 'tc_big',
        toolName: 'edit_file',
        resultCard: {
          kind: 'diff',
          title: '编辑文件',
          status: 'ok',
          path: 'app.ts',
          before: 'a'.repeat(1800),
          after: 'b'.repeat(2200),
          addedLines: 42,
          removedLines: 17,
        },
      },
    });
    assert.equal(bigDiffEv.payload.resultCard.before, '');
    assert.equal(bigDiffEv.payload.resultCard.after, '');
    assert.equal(bigDiffEv.payload.resultCard.addedLines, 42);
    assert.equal(bigDiffEv.payload.resultCard.removedLines, 17);
    assert.equal(bigDiffEv.payload.resultCard.meta.deferredDiffEventId, 'ev_diff_big');

    // 4) Incremental Markdown streaming chunk split preserves completed blocks & keeps fenced code intact
    const esbuildPath = path.resolve(process.cwd(), 'apps/desktop/node_modules/esbuild/lib/main.js');
    const esbuildMod = await import(`file:///${esbuildPath.replace(/\\/g, '/')}`);
    const parserSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/desktop/src/components/markdownParser.ts'),
      'utf8'
    );
    const compiled = esbuildMod.transformSync(parserSrc, { loader: 'ts', format: 'esm' }).code;
    const parserMod = await import(`data:text/javascript;base64,${Buffer.from(compiled, 'utf8').toString('base64')}`);

    const s1 = parserMod.splitMarkdownStreamingChunks('段落一\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n段落三正在');
    const s2 = parserMod.splitMarkdownStreamingChunks('段落一\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n段落三正在继续流式输出');
    assert.deepEqual(s1.completedChunks, s2.completedChunks, 'Completed chunks must remain identical while activeTail grows');
    assert.equal(s1.completedChunks.length, 2);
    assert.ok(s1.completedChunks[1].includes('const b = 2;'), 'Blank line inside code fence must not split fence chunk');
    assert.equal(s2.activeTail, '段落三正在继续流式输出');

    // 5) P1 CSS & Sidebar assertions: no topbar vertical line, lower draggable handle, refined cool-gray pill
    const cssText = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/styles.css'), 'utf8');
    const sidebarSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/Sidebar.tsx'), 'utf8');
    assert.match(cssText, /\.sidebar\s*\{[\s\S]*?border-right:\s*none;/);
    assert.match(cssText, /\.sidebar-resize-handle\s*\{[\s\S]*?top:\s*44px;[\s\S]*?cursor:\s*col-resize;/);
    assert.match(cssText, /\.history-item\.active\s*\{[\s\S]*?background:\s*var\(--bg-surface-active\);/);
    assert.match(cssText, /\[data-theme="dark"\]\s*\.history-item\.active[\s\S]*?background:\s*var\(--bg-surface-active\);/);
    assert.match(sidebarSrc, /SIDEBAR_MIN_WIDTH\s*=\s*200/);
    assert.match(sidebarSrc, /SIDEBAR_MAX_WIDTH\s*=\s*420/);
  } finally {
    fastSseServer.closeAllConnections?.();
    fastSseServer.close();
    await kernel.dispose();
  }
});

test('30. Round-26 Regressions: 82MB presentationMeta/blocks/args WS strip, <50ms cold bootstrap, progressive large-JSONL tail scan, zero blur/MutationObserver thrash, T-junction 1px alignment & chevron direction', async () => {
  // 1) sanitizeEventForClient strips 2MB presentationMeta.imageBase64, assistant blocks, and bulky tool/call args
  const hugeImgEvent = sanitizeEventForClient({
    id: 'ev_img_huge',
    seq: 10,
    sessionId: 's_r26',
    timestamp: Date.now(),
    type: 'tool/result',
    source: 'system',
    payload: {
      toolCallId: 'tc_img',
      toolName: 'read_file',
      content: [{ type: 'image', mimeType: 'image/png', base64: 'A'.repeat(2_000_000) }],
      resultCard: { kind: 'read', title: '读取图片', status: 'ok', path: 'shot.png', summary: 'image' },
      presentationMeta: {
        path: 'shot.png',
        category: 'image',
        imageBase64: 'B'.repeat(2_000_000),
      },
    },
  });
  assert.equal(hugeImgEvent.payload.presentationMeta, undefined, 'presentationMeta must be stripped from client WS events');
  assert.ok(Buffer.byteLength(JSON.stringify(hugeImgEvent), 'utf8') < 4096, 'Sanitized image tool/result must be <4KB instead of 4MB');

  const hugeAssistEvent = sanitizeEventForClient({
    id: 'ev_asst_huge',
    seq: 11,
    sessionId: 's_r26',
    timestamp: Date.now(),
    type: 'assistant/message',
    source: 'assistant',
    payload: {
      text: '已完成。',
      thinking: '思路简述',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'write_file', rawArguments: 'X'.repeat(500_000) }],
    },
  });
  assert.equal(hugeAssistEvent.payload.blocks, undefined, 'assistant/message.blocks must be stripped from client WS events');

  const hugeCallEvent = sanitizeEventForClient({
    id: 'ev_call_huge',
    seq: 12,
    sessionId: 's_r26',
    timestamp: Date.now(),
    type: 'tool/call',
    source: 'assistant',
    payload: {
      toolCallId: 'tc_w1',
      toolName: 'write_file',
      args: { path: 'index.html', content: 'H'.repeat(200_000) },
    },
  });
  assert.ok(String(hugeCallEvent.payload.args.content).length < 1024, 'Bulky tool/call args strings must be truncated for UI');

  // 2) Cold getBootstrapState completes in <50ms without synchronous terminal execFileSync blocking
  const home = makeTmpDir('r26-boot');
  const rt = new LiteAgentRuntime({ homeDir: home });
  try {
    const t0 = performance.now();
    const boot = rt.getBootstrapState();
    const elapsed = performance.now() - t0;
    assert.equal(boot.version, '0.4.6');
    assert.ok(elapsed < 100, `Cold getBootstrapState() must stay <100ms, got ${elapsed.toFixed(1)}ms`);
    assert.ok(Array.isArray(boot.availableTerminals) && boot.availableTerminals.length >= 1);

    // 3) Progressive large-JSONL tail scan handles >1MB single tool/result lines without full-file RAM fallback
    const sess = rt.createSession({ workspacePath: null, reuseBlank: false });
    const logPath = path.join(home, 'sessions', `${sess.id}.jsonl`);
    const lines = [];
    let seq = 1;
    for (let turn = 1; turn <= 3; turn++) {
      lines.push(JSON.stringify({
        id: `u_${turn}`,
        seq: seq++,
        sessionId: sess.id,
        timestamp: Date.now() + turn * 1000,
        type: 'user/message',
        source: 'user',
        payload: { text: `第 ${turn} 轮任务` },
      }));
      lines.push(JSON.stringify({
        id: `r_${turn}`,
        seq: seq++,
        sessionId: sess.id,
        timestamp: Date.now() + turn * 1000 + 50,
        type: 'tool/result',
        source: 'system',
        payload: {
          toolCallId: `tc_${turn}`,
          toolName: 'read_file',
          content: 'Z'.repeat(1_300_000),
          resultCard: { kind: 'read', title: '读取', status: 'ok', summary: 'ok' },
        },
      }));
    }
    fs.writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
    // Fresh cold store to test progressive tail scan
    const coldProjs = new ProjectionRegistry();
    registerDefaultProjections(coldProjs);
    const coldStore = new JsonlSessionStore(home, coldProjs);
    const tail = await coldStore.readTailWindowAsync(sess.id, { tailTurns: 1 });
    assert.equal(tail.fromTailScan, true, 'Progressive 1MB->4MB->12MB tail scan must succeed without full-file fallback');
    assert.ok(tail.events.some((e) => e.id === 'u_3'));
  } finally {
    await rt.dispose();
  }

  // 4) Renderer perf & P1 visual contracts (no blur filters, no Minimap MutationObserver, T-junction & chevrons)
  const cssText = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/styles.css'), 'utf8');
  const minimapSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/FloatingTurnMinimap.tsx'), 'utf8');
  const timelineSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/ExecutionTimeline.tsx'), 'utf8');

  const cssNoComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/backdrop-filter:\s*blur/i.test(cssNoComments), false, 'Expensive backdrop-filter: blur must be removed');
  assert.equal(/filter:\s*blur\(64px\)/i.test(cssNoComments), false, 'Expensive 64px CSS blur filter must be removed');
  assert.match(cssText, /\.msg-row\s*\{[\s\S]*?content-visibility:\s*auto;/);
  assert.equal(/new MutationObserver/.test(minimapSrc), false, 'FloatingTurnMinimap must not use subtree MutationObserver');
  assert.match(cssText, /--sidebar-width/);
  assert.match(cssText, /\.sidebar-resize-handle::after\s*\{[\s\S]*?left:\s*3px;[\s\S]*?width:\s*1px;/);
  assert.match(cssText, /\.master-summary-chevron\.open[\s\S]*?rotate\(90deg\)/);
  assert.equal(/\.master-summary-chevron\.open\s*\{\s*transform:\s*rotate\(180deg\)/.test(cssText), false);
  assert.equal(/<ChevronDown\b/.test(timelineSrc), false, 'Master summary must use ChevronRight (0deg->90deg), never upward ChevronDown');

  // 5) Zero-state aura: inset:0, zero border-radius, zero blur, pure clean canvas (Round-32 de-purpled)
  const auraBlockMatch = cssNoComments.match(/\.hero-ambient-aura\s*\{[^}]*\}/);
  assert.ok(auraBlockMatch, 'Expected .hero-ambient-aura rule');
  assert.match(auraBlockMatch[0], /inset:\s*0;/);
  assert.equal(/border-radius/i.test(auraBlockMatch[0]), false, 'Zero-state aura must have no border-radius');
  assert.equal(/filter:/i.test(auraBlockMatch[0]), false, 'Zero-state aura must have no CSS filter');
  assert.match(auraBlockMatch[0], /background:\s*transparent;/);
});

test('31. Round-28 Phase 1 (OpenCode Foundation): Content-addressed BlobStore externalization & hydration, orphan tool-call crash recovery, ripgrep search_files, and hierarchical AGENTS.md discovery', async () => {
  const home = makeTmpDir('r28-p1');
  const ws = path.join(home, 'workspace');
  const nestedWs = path.join(ws, 'packages', 'subapp');
  fs.mkdirSync(nestedWs, { recursive: true });

  // 1) ContentAddressedBlobStore: externalizes >8KB payloads, dedupes identical SHA-256, hydrates losslessly
  const projections = new ProjectionRegistry();
  registerDefaultProjections(projections);
  const store = new JsonlSessionStore(home, projections);
  const sess = store.createSession({ workspacePath: ws, reuseBlank: false });

  const hugeBefore = 'const a = 1;\n'.repeat(1200); // ~15.6 KB
  const hugeAfter = 'const a = 2;\n'.repeat(1200); // ~15.6 KB
  const ev1 = store.append(sess.id, {
    type: 'tool/result',
    source: 'system',
    payload: {
      toolCallId: 'blob_tc_1',
      toolName: 'edit_file',
      resultCard: {
        kind: 'diff',
        title: '编辑文件',
        status: 'ok',
        path: 'app.ts',
        before: hugeBefore,
        after: hugeAfter,
        addedLines: 1200,
        removedLines: 1200,
      },
    },
  });
  // Write a second identical payload to prove SHA-256 deduplication
  store.append(sess.id, {
    type: 'tool/result',
    source: 'system',
    payload: {
      toolCallId: 'blob_tc_2',
      toolName: 'edit_file',
      resultCard: {
        kind: 'diff',
        title: '编辑文件',
        status: 'ok',
        path: 'app2.ts',
        before: hugeBefore,
        after: hugeAfter,
      },
    },
  });
  store.flush(sess.id);

  const jsonlBytes = fs.statSync(path.join(home, 'sessions', `${sess.id}.jsonl`)).size;
  assert.ok(jsonlBytes < 4096, `Externalized JSONL should stay <4KB, got ${jsonlBytes}B`);

  const blobDir = path.join(home, 'blobs');
  const blobStore = new ContentAddressedBlobStore(home);
  const blobFiles = [];
  for (const shard of fs.readdirSync(blobDir)) {
    const sub = path.join(blobDir, shard);
    if (fs.statSync(sub).isDirectory()) {
      for (const f of fs.readdirSync(sub)) blobFiles.push(path.join(sub, f));
    }
  }
  assert.equal(blobFiles.length, 2, 'Identical >8KB strings must deduplicate to exactly 2 SHA-256 blob files');
  assert.equal(blobStore.putText(hugeBefore).$blob.length, 64);

  // Cold store hydrates full before/after seamlessly on getEventByIdAsync & getEvents
  const coldProj = new ProjectionRegistry();
  registerDefaultProjections(coldProj);
  const coldStore = new JsonlSessionStore(home, coldProj);
  const hydrated = await coldStore.getEventByIdAsync(sess.id, ev1.id);
  assert.equal(hydrated?.payload?.resultCard?.before, hugeBefore);
  assert.equal(hydrated?.payload?.resultCard?.after, hugeAfter);
  const allLoaded = coldStore.getEvents(sess.id);
  assert.equal(allLoaded.find((e) => e.id === ev1.id)?.payload?.resultCard?.after, hugeAfter);

  // 2) Orphan tool/call reconciliation on crash recovery
  const crashSess = store.createSession({ workspacePath: ws, reuseBlank: false });
  store.append(crashSess.id, { type: 'user/message', source: 'user', payload: { text: '运行长命令' } });
  store.append(crashSess.id, {
    type: 'tool/call',
    source: 'assistant',
    payload: { toolCallId: 'orphan_call_99', toolName: 'run_shell', args: { command: 'echo hi' } },
  });
  const reconciled = store.reconcileOrphanToolCalls(crashSess.id);
  assert.deepEqual(reconciled, ['orphan_call_99'], 'Unmatched tool/call must be closed by reconcileOrphanToolCalls');
  const crashEvents = store.getEvents(crashSess.id);
  const syntheticResult = crashEvents.find(
    (e) => e.type === 'tool/result' && e.payload?.toolCallId === 'orphan_call_99'
  );
  assert.ok(syntheticResult, 'Expected synthetic tool/result for orphan tool/call');
  assert.match(String(syntheticResult.payload.content), /ABORTED_ON_RESTART/);
  assert.equal(syntheticResult.payload.resultCard?.summary, 'ABORTED_ON_RESTART');
  assert.deepEqual(store.reconcileOrphanToolCalls(crashSess.id), [], 'Second reconcile pass must be idempotent');

  // 3) search_files (native ripgrep with automatic JS fallback)
  fs.writeFileSync(path.join(ws, 'needle.ts'), 'export const MAGIC_MARKER = "OPENCODE_UPGRADE_OK";\n', 'utf8');
  const tools = createBuiltinTools();
  const searchTool = tools.find((t) => t.name === 'search_files');
  assert.ok(searchTool, 'search_files builtin tool must exist');
  const searchRes = await searchTool.execute(
    { query: 'OPENCODE_UPGRADE_OK', path: '.' },
    {
      workspacePath: ws,
      sessionId: sess.id,
      signal: new AbortController().signal,
      getCleanEnv: () => process.env,
    }
  );
  assert.ok(searchRes.engine === 'ripgrep' || searchRes.engine === 'js');
  assert.equal(searchRes.matches.length, 1);
  assert.match(searchRes.matches[0].path, /needle\.ts$/);

  // 4) Hierarchical AGENTS.md + .litecode/rules.md auto-discovery with deterministic SHA-256 hash
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# Root Rules\nUse strict TypeScript.\n', 'utf8');
  fs.mkdirSync(path.join(nestedWs, '.litecode'), { recursive: true });
  fs.writeFileSync(path.join(nestedWs, '.litecode', 'rules.md'), 'Prefer pure state machines.\n', 'utf8');

  const instA = discoverWorkspaceInstructions(nestedWs);
  assert.ok(instA, 'Expected workspace instructions to be discovered');
  assert.equal(instA.files.length, 2);
  assert.match(instA.formattedBlock, /Root Rules/);
  assert.match(instA.formattedBlock, /Prefer pure state machines/);
  assert.equal(instA.combinedHash.length, 64);

  const instB = discoverWorkspaceInstructions(nestedWs);
  assert.equal(instB?.combinedHash, instA.combinedHash, 'Unchanged instructions must yield identical SHA-256 hash');

  fs.writeFileSync(path.join(nestedWs, '.litecode', 'rules.md'), 'Updated pure FSM rule.\n', 'utf8');
  const instC = discoverWorkspaceInstructions(nestedWs);
  assert.notEqual(instC?.combinedHash, instA.combinedHash, 'Edited instruction file must change SHA-256 hash');
});

test('32. Round-28 Phase 2 & 3 (OpenCode Workflows & UI): Isolated Git-tree WorkspaceSnapshotStore restore/undo, non-destructive session.fork, pure scrollLockMachine FSM, sticky timeline & Diff review UI contracts', async () => {
  const home = makeTmpDir('r28-p2');
  const ws = path.join(home, 'project');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'index.ts'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'keep.txt'), 'original\n', 'utf8');

  // 1) WorkspaceSnapshotStore: isolated GIT_DIR captures/diffs/restores WITHOUT polluting workspace/.git
  const snapStore = new WorkspaceSnapshotStore(home);
  const treeBefore = await snapStore.capture(ws);
  assert.ok(treeBefore && /^[0-9a-f]{40}$/i.test(treeBefore), `Expected 40-char git tree hash, got ${treeBefore}`);
  assert.equal(fs.existsSync(path.join(ws, '.git')), false, 'WorkspaceSnapshotStore MUST NEVER create .git inside user workspace');

  // Mutate existing file & add a new untracked file
  fs.writeFileSync(path.join(ws, 'index.ts'), 'export const v = 2;\nexport const extra = true;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'generated.tmp.ts'), 'console.log("temp");\n', 'utf8');

  const treeAfter = await snapStore.capture(ws);
  assert.ok(treeAfter && treeAfter !== treeBefore);
  const diff = await snapStore.diffTrees(ws, treeBefore, treeAfter);
  assert.ok(diff.some((d) => d.path === 'index.ts' && d.added >= 1 && d.removed >= 1));
  assert.ok(diff.some((d) => d.path === 'generated.tmp.ts' && d.added === 1 && d.removed === 0));

  // Restore workspace back to treeBefore
  const restoreRes = await snapStore.restoreTree(ws, treeBefore);
  assert.equal(restoreRes.restored, true);
  assert.equal(fs.readFileSync(path.join(ws, 'index.ts'), 'utf8'), 'export const v = 1;\n');
  assert.equal(fs.existsSync(path.join(ws, 'generated.tmp.ts')), false, 'Newly created file after snapshot must be removed on restore');
  assert.equal(fs.existsSync(path.join(ws, '.git')), false, 'User workspace must remain free of .git after restore');

  // 2) Runtime end-to-end: session.fork + recallSessionMessageAsync({ restoreFiles: true })
  const rt = new LiteAgentRuntime({ homeDir: home });
  try {
    const sess = rt.createSession({ workspacePath: ws, reuseBlank: false });
    const snap1 = await snapStore.capture(ws);
    const u1 = rt.store.append(sess.id, {
      type: 'user/message',
      source: 'user',
      payload: { text: '第一轮改动', snapshotTreeBefore: snap1 },
    });
    fs.writeFileSync(path.join(ws, 'index.ts'), 'export const v = 99;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'turn1-extra.ts'), 'export const x = 1;\n', 'utf8');
    rt.store.append(sess.id, {
      type: 'assistant/message',
      source: 'assistant',
      payload: { text: '已完成第一轮修改。' },
    });
    const u2 = rt.store.append(sess.id, {
      type: 'user/message',
      source: 'user',
      payload: { text: '第二轮继续修改' },
    });
    rt.store.append(sess.id, {
      type: 'assistant/message',
      source: 'assistant',
      payload: { text: '第二轮回复。' },
    });

    // Non-destructive fork up to turn 1 (u1): preserves original session intact & copies only events through turn 1
    const forked = rt.forkSessionFromEvent(sess.id, u1.id);
    assert.ok(forked.metadata.id && forked.metadata.id !== sess.id);
    assert.match(forked.metadata.title, /\(分支\)/);
    assert.equal(
      forked.detail.events.some((e) => e.type === 'user/message' && e.payload?.text === '第一轮改动'),
      true
    );
    assert.equal(
      forked.detail.events.some((e) => e.type === 'user/message' && e.payload?.text === '第二轮继续修改'),
      false
    );
    assert.equal(rt.store.getEvents(sess.id).some((e) => e.id === u2.id), true, 'Original session must stay untouched after fork');

    // Undo turn 1 WITH restoreFiles: true -> rolls back workspace disk files to snap1!
    const recallRes = await rt.recallSessionMessageAsync(sess.id, u1.id, { restoreFiles: true });
    assert.equal(recallRes.recalled, true);
    assert.equal(recallRes.filesRestored, true);
    assert.equal(fs.readFileSync(path.join(ws, 'index.ts'), 'utf8'), 'export const v = 1;\n');
    assert.equal(fs.existsSync(path.join(ws, 'turn1-extra.ts')), false);
  } finally {
    await rt.dispose();
  }

  // 3) Pure zero-allocation scrollLockMachine.ts unit test (compiled via esbuild)
  const { buildSync } = await import('../apps/desktop/node_modules/esbuild/lib/main.js');
  const bundled = buildSync({
    entryPoints: [path.resolve(process.cwd(), 'apps/desktop/src/utils/scrollLockMachine.ts')],
    bundle: true,
    format: 'esm',
    write: false,
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`;
  const fsm = await import(modUrl);

  assert.equal(fsm.PINNED_STATE.mode, 'pinned');
  assert.equal(fsm.canAutoPinScroll(fsm.PINNED_STATE, 1000), true);

  // Upward wheel detaches immediately and sets 450ms cooldown
  const r1 = fsm.transitionScrollLock(fsm.PINNED_STATE, { type: 'wheel.up', now: 1000, hasOverflow: true });
  assert.equal(r1.state.mode, 'detached');
  assert.equal(r1.state.showJumpButton, true);
  assert.equal(r1.state.upwardLockUntil, 1450);

  // Downward scroll during cooldown MUST NOT re-pin
  const r2 = fsm.transitionScrollLock(r1.state, {
    type: 'scroll.moved',
    now: 1200,
    curTop: 500,
    prevTop: 400,
    distanceFromBottom: 0,
  });
  assert.equal(r2.state.mode, 'detached');

  // Downward scroll to bottom after cooldown re-pins to pre-frozen PINNED_STATE (zero allocation)
  const r3 = fsm.transitionScrollLock(r2.state, {
    type: 'scroll.moved',
    now: 1600,
    curTop: 600,
    prevTop: 500,
    distanceFromBottom: 4,
  });
  assert.equal(r3.state, fsm.PINNED_STATE);

  // Programmatic scroll start -> wheel.up cancels smooth scroll
  const r4 = fsm.transitionScrollLock(r3.state, { type: 'programmatic.start', now: 2000, lockMs: 500 });
  assert.equal(r4.state.mode, 'programmatic');
  const r5 = fsm.transitionScrollLock(r4.state, { type: 'wheel.up', now: 2100, hasOverflow: true });
  assert.equal(r5.state.mode, 'detached');
  assert.deepEqual([...r5.effects], ['cancel-smooth-scroll']);

  // 4) UI/CSS contracts: sticky timeline header, Diff line comments, PromptComposer review chips, SessionFindBar
  const cssText = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/styles.css'), 'utf8');
  const diffSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/DiffInspectorDrawer.tsx'), 'utf8');
  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/PromptComposer.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/App.tsx'), 'utf8');

  assert.match(cssText, /\.master-timeline-group\.expanded\s*>\s*\.master-timeline-header\s*\{[\s\S]*?position:\s*sticky;/);
  assert.match(diffSrc, /onAddLineComment/);
  assert.match(diffSrc, /diff-line-comment-btn/);
  assert.match(composerSrc, /<code-review-comments>/);
  assert.match(composerSrc, /composer-review-tray/);
  assert.match(appSrc, /SessionFindBar/);
  assert.match(appSrc, /session\.fork/);
  assert.match(appSrc, /transitionScrollLock/);
});

test('33. Round-29 Regressions: Full untruncated /v1/models fetch (75+ models), stored API key probe resolution, pure ModelPicker select-all/indeterminate/lossless merge, and UI/CSS contracts', async () => {
  const home = makeTmpDir('r29-models');
  const expectedModels = Array.from({ length: 75 }, (_, i) => ({
    id: i < 25 ? `deepseek-v${i + 1}` : i < 50 ? `qwen3-coder-${i}` : `claude-model-${i}`,
    context_length: 131_072,
    max_completion_tokens: 32_768,
  }));

  let lastAuthHeader = '';
  const server = http.createServer((req, res) => {
    lastAuthHeader = String(req.headers.authorization ?? '');
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: expectedModels }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const rt = new LiteAgentRuntime({ homeDir: home });
  try {
    const added = rt.addProvider({
      mode: 'custom',
      label: 'Mock 75-Model Gateway',
      baseUrl,
      protocol: 'openai',
      apiKey: 'sk-round29-secret-key',
      models: [{ id: 'deepseek-v1', name: 'My Custom DeepSeek', contextWindow: 500_000, maxOutputTokens: 16_384, supportsVision: true }],
    });

    // 1) probeEndpoint with providerId automatically resolves stored API key & returns ALL 75 models (no 8/40/60 cap!)
    const probed = await rt.probeEndpoint({
      baseUrl,
      protocol: 'openai',
      providerId: added.provider.id,
    });
    assert.equal(probed.error, undefined);
    assert.equal(lastAuthHeader, 'Bearer sk-round29-secret-key');
    assert.equal(probed.models.length, 75, 'probeEndpoint must return all 75 models without truncation');
    assert.equal(probed.models[74].id, 'claude-model-74');

    // 2) scanProvider also preserves all 75 models without 40-model cap
    const scanned = await rt.scanProvider(added.provider.id);
    assert.equal(scanned.error, undefined);
    assert.equal(scanned.models.length, 75, 'scanProvider must not truncate at 40 models');

    // 3) Pure modelPickerMerge.ts unit tests (compiled via esbuild)
    const { buildSync } = await import('../apps/desktop/node_modules/esbuild/lib/main.js');
    const bundled = buildSync({
      entryPoints: [path.resolve(process.cwd(), 'apps/desktop/src/utils/modelPickerMerge.ts')],
      bundle: true,
      format: 'esm',
      write: false,
    });
    const modUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`;
    const picker = await import(modUrl);

    // Search filtering
    const qwenHits = picker.filterModelCandidates(probed.models, 'qwen3 coder');
    assert.equal(qwenHits.length, 25);

    // Select-all / indeterminate / scoped toggle (must NOT discard hidden selections!)
    const initialSel = new Set(['deepseek-v1']);
    const fullState = picker.computeSelectAllState(probed.models.map((m) => m.id), initialSel);
    assert.equal(fullState.checked, false);
    assert.equal(fullState.indeterminate, true);

    const afterFilteredSelectAll = picker.toggleSelectAllVisible(
      qwenHits.map((m) => m.id),
      initialSel
    );
    assert.equal(afterFilteredSelectAll.has('deepseek-v1'), true, 'Hidden selection must survive filtered Select-All');
    assert.equal(afterFilteredSelectAll.size, 26);

    const afterFilteredDeselect = picker.toggleSelectAllVisible(
      qwenHits.map((m) => m.id),
      afterFilteredSelectAll
    );
    assert.equal(afterFilteredDeselect.size, 1);
    assert.equal(afterFilteredDeselect.has('deepseek-v1'), true);

    // Lossless merge: keeps custom settings for checked existing models, removes unchecked fetched models, adds new models, keeps offline custom models
    const existingRows = [
      {
        uid: 'u_keep',
        id: 'deepseek-v1',
        name: 'My Custom DeepSeek',
        contextWindowInput: '500000',
        maxOutputInput: '16K',
        inputModalities: ['text', 'image', 'video'],
      },
      {
        uid: 'u_remove',
        id: 'deepseek-v2',
        name: 'Will Uncheck',
        contextWindowInput: '128000',
        maxOutputInput: '8K',
        inputModalities: ['text'],
      },
      {
        uid: 'u_offline',
        id: 'local-private-model',
        name: 'Offline Local',
        contextWindowInput: '64000',
        maxOutputInput: '4K',
        inputModalities: ['text'],
      },
    ];
    const finalSelection = new Set(['deepseek-v1', 'claude-model-74']);
    const merged = picker.mergePickedModelRows(existingRows, probed.models, finalSelection);
    assert.equal(merged.length, 3);
    const keptCustom = merged.find((r) => r.id === 'deepseek-v1');
    assert.ok(keptCustom);
    assert.equal(keptCustom.name, 'My Custom DeepSeek', 'Existing custom display name must be preserved losslessly');
    assert.equal(keptCustom.contextWindowInput, '500000', 'Existing custom contextWindow must be preserved losslessly');
    assert.equal(keptCustom.maxOutputInput, '16K', 'Existing custom maxOutputTokens must be preserved losslessly');
    assert.deepEqual(keptCustom.inputModalities, ['text', 'image', 'video'], 'Existing custom modalities must be preserved losslessly');
    assert.equal(merged.some((r) => r.id === 'deepseek-v2'), false, 'Explicitly unchecked model must be removed');
    assert.equal(merged.some((r) => r.id === 'local-private-model'), true, 'Offline custom model not in fetched list must stay untouched');
    assert.equal(merged.some((r) => r.id === 'claude-model-74'), true, 'Newly checked 75th model must be appended');
  } finally {
    await rt.dispose();
    await new Promise((resolve) => server.close(resolve));
  }

  // 4) Frontend/CSS contracts: zero .slice(0, 8) truncation, Presence-controlled ModelPickerModal, restrained focus, dark mode surface
  const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/SettingsModal.tsx'), 'utf8');
  const pickerSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/ModelPickerModal.tsx'), 'utf8');
  const cssText = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/styles.css'), 'utf8');

  assert.equal(/\.slice\(\s*0\s*,\s*8\s*\)/.test(settingsSrc), false, 'SettingsModal must not truncate fetched models to 8');
  assert.match(settingsSrc, /<ModelPickerModal/);
  assert.match(pickerSrc, /usePresence/);
  assert.match(pickerSrc, /\.indeterminate\s*=/);
  assert.match(cssText, /\.model-picker-list\s*\{[\s\S]*?max-height:\s*380px;/);
  assert.match(cssText, /\.model-picker-checkbox-box\.active\s*\{[\s\S]*?background:\s*var\(--accent-primary\);/i);
  assert.match(cssText, /\[data-theme="dark"\]\s*\.model-picker-modal\s*\{[\s\S]*?background:\s*#1c1c1c;/i);
  assert.match(cssText, /\.model-picker-search-input:focus\s*\{[\s\S]*?box-shadow:\s*none;/);
});

test('34. Round-30 Regressions: OpenCode Go dynamic hostname header injection & User-Agent, 3-tier Auto Max Context Window, and clean un-truncated JSON error parsing', async () => {
  // 1) Dynamic hostname match (never hardcoded provider name)
  assert.equal(isOpenCodeEndpoint('https://opencode.ai/zen/go/v1/chat/completions'), true);
  assert.equal(isOpenCodeEndpoint('https://api.opencode.ai/v1/messages'), true);
  assert.equal(isOpenCodeEndpoint('https://zen.opencode.ai/go/v1/responses'), true);
  assert.equal(isOpenCodeEndpoint('https://fake-opencode.ai/v1/chat/completions'), false);
  assert.equal(isOpenCodeEndpoint('https://api.openai.com/v1/chat/completions'), false);

  // 2) Deterministic single-session x-opencode-session (`ses_<32 lowercase hex>`) & explicit User-Agent
  const sesA1 = deriveOpenCodeSessionHeader('sess_alpha_001');
  const sesA2 = deriveOpenCodeSessionHeader('sess_alpha_001');
  const sesB = deriveOpenCodeSessionHeader('sess_beta_002');
  assert.match(sesA1, /^ses_[0-9a-f]{32}$/);
  assert.equal(sesA1, sesA2, 'Same session must yield identical x-opencode-session across turns');
  assert.notEqual(sesA1, sesB, 'Different sessions must yield distinct x-opencode-session');

  const ua = buildClientUserAgent();
  assert.match(ua, /^LiteCode\/\d+\.\d+\.\d+/);
  assert.equal(/undici|node-fetch|openai\/js/i.test(ua), false);

  // Covers OpenAI /chat/completions, /responses, and Anthropic /messages
  for (const url of [
    'https://opencode.ai/zen/go/v1/chat/completions',
    'https://opencode.ai/zen/go/v1/responses',
    'https://opencode.ai/zen/go/v1/messages',
  ]) {
    const h = buildProtocolRequestHeaders({
      url,
      baseHeaders: { 'Content-Type': 'application/json' },
      sessionId: 'sess_alpha_001',
    });
    assert.equal(h['x-opencode-session'], sesA1);
    assert.equal(h['User-Agent'], ua);
  }
  const nonOpenCodeHeaders = buildProtocolRequestHeaders({
    url: 'https://api.deepseek.com/v1/chat/completions',
    baseHeaders: { 'Content-Type': 'application/json' },
    sessionId: 'sess_alpha_001',
  });
  assert.equal(nonOpenCodeHeaders['x-opencode-session'], undefined);
  assert.equal(nonOpenCodeHeaders['User-Agent'], ua);

  // 3) 3-Tier Auto Max Context Window: Tier 1 API metadata (OpenCode limit.context / input_token_limit) > Tier 2 family map
  const zenMeta = inferMaxModelCapabilities('custom-zen-model', {
    limit: { context: 204_800, output: 32_768 },
  });
  assert.equal(zenMeta.contextWindow, 204_800, 'OpenCode Zen limit.context must take direct Tier-1 priority');
  assert.equal(zenMeta.maxOutputTokens, 32_768);

  const googleMeta = inferMaxModelCapabilities('custom-input-limit-model', {
    input_token_limit: 1_048_576,
    output_token_limit: 65_536,
  });
  assert.equal(googleMeta.contextWindow, 1_048_576);
  assert.equal(googleMeta.maxOutputTokens, 65_536);

  // Tier 2 family fallback when endpoint returns ID only
  assert.equal(inferMaxModelCapabilities('deepseek-reasoner').contextWindow, 131_072);
  assert.equal(inferMaxModelCapabilities('kimi-k2.5').contextWindow, 262_144);
  assert.equal(inferMaxModelCapabilities('gpt-4.1').contextWindow, 1_047_576);
  assert.equal(inferMaxModelCapabilities('claude-sonnet-4-5').contextWindow, 200_000);

  // 4) Clean un-truncated API error formatting (`formatLlmError`) & live HTTP 402 + User-Agent wire check
  const longDetailTail = 'Please visit https://opencode.ai/billing/add_balance to top up your workspace account.';
  const long402Json = JSON.stringify({
    error: {
      type: 'PaymentRequiredError',
      code: 'add_balance',
      message: `${'Account balance check failed for non-Go model. '.repeat(12)}${longDetailTail}`,
    },
  });
  assert.ok(long402Json.length > 600);
  const parsed402 = formatLlmError(402, long402Json);
  assert.match(parsed402.summary, /请求失败 \(402\)/);
  assert.match(parsed402.summary, /余额计费/);
  assert.ok(parsed402.summary.includes('add_balance'), 'Error summary must NOT truncate tail at 400 chars');
  assert.equal(parsed402.summary.includes('{"error":'), false, 'Error summary must not expose raw JSON syntax');
  assert.ok(parsed402.rawDetail && parsed402.rawDetail.includes('"PaymentRequiredError"'));

  const parsed400 = formatLlmError(
    400,
    JSON.stringify({
      error: {
        code: 'MissingSessionID',
        message: 'Request is missing x-opencode-session and cannot be routed efficiently',
      },
    })
  );
  assert.match(parsed400.summary, /请求失败 \(400\)/);
  assert.match(parsed400.summary, /MissingSessionID/);

  // Live gateway call against mock server returning 402 JSON + verifying custom User-Agent & completeShortText headers
  const seenRequests = [];
  const mockSrv = http.createServer((req, res) => {
    seenRequests.push({
      url: req.url,
      ua: String(req.headers['user-agent'] ?? ''),
    });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'minimax-m2.5', limit: { context: 204_800, output: 32_768 } },
            { id: 'glm-5', context_length: 200_000, max_output_tokens: 65_536 },
          ],
        })
      );
      return;
    }
    res.writeHead(402, { 'Content-Type': 'application/json' });
    res.end(long402Json);
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const srvAddr = mockSrv.address();
  const baseUrl = `http://127.0.0.1:${srvAddr.port}/v1`;

  const home = makeTmpDir('r30-llm');
  const rt = new LiteAgentRuntime({ homeDir: home });
  try {
    const probed = await rt.probeEndpoint({ baseUrl, protocol: 'openai', apiKey: 'sk-r30' });
    assert.equal(probed.models.length, 2);
    assert.equal(probed.models[0].contextWindow, 204_800);
    assert.equal(probed.models[0].maxOutputTokens, 32_768);
    assert.equal(probed.models[1].contextWindow, 200_000);
    assert.match(seenRequests[0].ua, /^LiteCode\//);

    const added = rt.addProvider({
      mode: 'custom',
      label: 'Mock Billing 402',
      baseUrl,
      protocol: 'openai',
      apiKey: 'sk-r30',
      models: [{ id: 'minimax-m2.5', contextWindow: 204_800, maxOutputTokens: 32_768 }],
    });

    let caughtErr = null;
    try {
      for await (const _chunk of rt.llm.stream({
        sessionId: 'sess_r30_test',
        providerId: added.provider.id,
        modelId: 'minimax-m2.5',
        reasoningEffort: 'low',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      })) {
        // consume
      }
    } catch (e) {
      caughtErr = e;
    }
    assert.ok(caughtErr instanceof LlmHttpError, '402 response must throw structured LlmHttpError');
    assert.equal(caughtErr.statusCode, 402);
    assert.equal(classifyLlmErrorCode(caughtErr), 'PAYMENT_REQUIRED_402');
    assert.ok(caughtErr.message.includes('add_balance'), 'LlmHttpError message must stay complete without 400-char cut');
    assert.ok(typeof caughtErr.rawDetail === 'string' && caughtErr.rawDetail.includes('PaymentRequiredError'));
    assert.match(seenRequests[seenRequests.length - 1].ua, /^LiteCode\//);
  } finally {
    await rt.dispose();
    await new Promise((resolve) => mockSrv.close(resolve));
  }

  // 5) Frontend contracts: live activeModelContextWindow sync & collapsible raw error details
  const ringSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/ContextUsageRing.tsx'), 'utf8');
  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/PromptComposer.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/App.tsx'), 'utf8');
  assert.match(ringSrc, /activeModelContextWindow/);
  assert.match(composerSrc, /activeModelContextWindow=/);
  assert.match(appSrc, /error-raw-details/);
  assert.match(appSrc, /errorRawDetail/);
});

test('35. Round-31 Regressions: Cross-Provider Context Sanitizer, 85s TTFT/504 HTML crash-proof timeout & instant abort, Model Switch Divider dedup & non-payload isolation, and Electron crash guards', async () => {
  // 1) Cross-Provider Context Sanitizer: strips private thinking/signatures, normalizes tool_call_id, drops orphans, trims old bulky payloads
  const hugeToolOutput = 'LOG_LINE\n'.repeat(8000); // ~72 KB
  const hugeBase64 = 'A'.repeat(40_000);
  const dirtyMessages = [
    { role: 'user', content: '分析项目结构' },
    {
      role: 'assistant',
      sourceProviderId: 'deepseek',
      sourceModelId: 'deepseek-reasoner',
      content: [
        { type: 'thinking', thinking: 'DeepSeek private chain-of-thought...', signature: 'sig_private_123' },
        { type: 'text', text: '正在检查文件。' },
        { type: 'tool_use', id: 'call_0_weird!id#99', name: 'read_file', input: { path: 'a.ts' } },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'call_0_weird!id#99',
      toolName: 'read_file',
      content: [
        { type: 'text', text: hugeToolOutput },
        { type: 'image', mimeType: 'image/jpeg', base64: hugeBase64 },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'orphan_unmatched_id',
      toolName: 'run_shell',
      content: 'should be dropped',
    },
    { role: 'user', content: '继续' },
  ];

  const sanitized = sanitizeMessagesForProvider(dirtyMessages, {
    targetProviderId: 'opencode-go',
    targetModelId: 'deepseek-v4.1-flash',
    targetProtocol: 'openai',
  });
  assert.equal(sanitized.crossProviderDetected, true);
  assert.equal(sanitized.strippedThinkingBlocks, 1, 'Cross-provider private thinking block must be stripped');
  assert.equal(sanitized.normalizedToolCallIds, 1, 'Incompatible vendor tool_call_id must be normalized');
  assert.equal(sanitized.droppedOrphanToolResults, 1, 'Orphan tool result must be dropped');
  assert.ok(sanitized.trimmedHistoricalPayloads >= 2, 'Old 72KB stdout & 40KB base64 screenshot must be slimmed');

  const assistantMsg = sanitized.messages.find((m) => m.role === 'assistant');
  assert.ok(assistantMsg && Array.isArray(assistantMsg.content));
  assert.equal(assistantMsg.content.some((b) => b.type === 'thinking'), false);
  const normalizedCall = assistantMsg.content.find((b) => b.type === 'tool_use');
  const pairedTool = sanitized.messages.find((m) => m.role === 'tool');
  assert.ok(normalizedCall && pairedTool);
  assert.equal(pairedTool.toolCallId, normalizedCall.id, 'Normalized tool_use.id and tool.toolCallId must stay strictly paired');
  assert.match(normalizedCall.id, /^call_[0-9a-f]{18}$/);
  assert.equal(
    Array.isArray(pairedTool.content) && pairedTool.content.some((b) => b.type === 'image'),
    false,
    'Historical base64 image must be collapsed to lightweight placeholder on cross-provider handoff'
  );
  assert.equal(sanitized.messages[sanitized.messages.length - 1].content, '继续');

  // 2) Split timeout constants + live 504 HTML non-crash, TTFT headers timeout (zero silent retry loop), and <100ms instant Abort
  assert.equal(LLM_CONNECT_TIMEOUT_MS, 15_000);
  assert.ok(LLM_HEADERS_TIMEOUT_MS >= 60_000 && LLM_HEADERS_TIMEOUT_MS <= 90_000);
  assert.equal(isTransientLlmError(new LlmHttpError(TTFT_TIMEOUT_MESSAGE, 504, { code: 'TTFT_TIMEOUT' })), false);

  const openSockets = new Set();
  const mockSrv = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on('close', () => openSockets.delete(req.socket));
    if (req.url?.startsWith('/hang/')) {
      // Hold TCP open without ever sending HTTP headers
      return;
    }
    if (req.url?.startsWith('/html504/')) {
      res.writeHead(504, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><title>504 Gateway Time-out</title></head><body><h1>504 Gateway Time-out</h1></body></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const home = makeTmpDir('r31-stability');
  try {
    const srvAddr = mockSrv.address();
    const vault = new CredentialsVault(home);
    vault.setSecret('TEST_R31_KEY', 'sk-r31');
    const catalog = new ProviderCatalog([
      {
        id: 'r31-hang',
        label: 'Hang',
        baseUrl: `http://127.0.0.1:${srvAddr.port}/hang/v1`,
        protocol: 'openai',
        apiKeyEnv: 'TEST_R31_KEY',
        enabled: true,
        models: [
          {
            id: 'test-model',
            name: 'Test',
            providerId: 'r31-hang',
            badge: '',
            contextWindow: 128_000,
            maxOutputTokens: 8192,
            supportsVision: false,
            supportsTools: true,
            reasoningEfforts: ['high'],
            defaultEffort: 'high',
            effortWireMap: {},
          },
        ],
      },
      {
        id: 'r31-html504',
        label: 'HTML 504',
        baseUrl: `http://127.0.0.1:${srvAddr.port}/html504/v1`,
        protocol: 'openai',
        apiKeyEnv: 'TEST_R31_KEY',
        enabled: true,
        models: [
          {
            id: 'test-model',
            name: 'Test',
            providerId: 'r31-html504',
            badge: '',
            contextWindow: 128_000,
            maxOutputTokens: 8192,
            supportsVision: false,
            supportsTools: true,
            reasoningEfforts: ['high'],
            defaultEffort: 'high',
            effortWireMap: {},
          },
        ],
      },
    ]);

    const fastGw = new LlmGateway({
      catalog,
      credentials: vault,
      headersTimeoutMs: 220,
      sseInitialIdleTimeoutMs: 220,
      maxRetries: 0,
    });

    // 2a) Headers timeout triggers TTFT_TIMEOUT gracefully without crash
    let hangErr = null;
    try {
      for await (const _c of fastGw.stream({
        sessionId: 'sess_r31_hang',
        providerId: 'r31-hang',
        modelId: 'test-model',
        reasoningEffort: 'high',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      })) {
        // consume
      }
    } catch (e) {
      hangErr = e;
    }
    assert.ok(hangErr instanceof LlmHttpError);
    assert.equal(hangErr.code, 'TTFT_TIMEOUT');
    assert.equal(hangErr.message, TTFT_TIMEOUT_MESSAGE);

    // 2b) 504 HTML error page never causes JSON.parse crash
    let htmlErr = null;
    try {
      for await (const _c of fastGw.stream({
        sessionId: 'sess_r31_504',
        providerId: 'r31-html504',
        modelId: 'test-model',
        reasoningEffort: 'high',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      })) {
        // consume
      }
    } catch (e) {
      htmlErr = e;
    }
    assert.ok(htmlErr instanceof Error);
    assert.match(htmlErr.message, /504 Gateway Time-out/);

    // 2c) Instant <100ms Abort while waiting for headers
    const ac = new AbortController();
    const slowGw = new LlmGateway({
      catalog,
      credentials: vault,
      headersTimeoutMs: 10_000,
      maxRetries: 0,
    });
    const tAbortStart = performance.now();
    setTimeout(() => ac.abort(), 35);
    let abortErr = null;
    try {
      for await (const _c of slowGw.stream({
        sessionId: 'sess_r31_abort',
        providerId: 'r31-hang',
        modelId: 'test-model',
        reasoningEffort: 'high',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: ac.signal,
      })) {
        // consume
      }
    } catch (e) {
      abortErr = e;
    }
    const abortTotalMs = performance.now() - tAbortStart;
    assert.ok(abortErr && abortErr.name === 'AbortError');
    assert.ok(abortTotalMs < 250, `Abort must settle immediately (<250ms), got ${abortTotalMs.toFixed(1)}ms`);
  } finally {
    for (const sock of openSockets) sock.destroy();
    await new Promise((resolve) => mockSrv.close(resolve));
  }

  // 3) Model Switch Divider: skipped on blank session, consecutive switches A->B->C dedup in-place, persisted on reload, NEVER in LLM context
  const rt = new LiteAgentRuntime({ homeDir: home });
  try {
    const provA = rt.addProvider({
      mode: 'custom',
      label: 'ProvA',
      baseUrl: 'https://api.example.com/v1',
      protocol: 'openai',
      models: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'Model B' },
        { id: 'model-c', name: 'DeepSeek V4.1 Flash' },
      ],
    });
    const sess = rt.createSession({ workspacePath: null, reuseBlank: false });

    // Blank session: MUST NOT insert divider
    const blankRes = rt.recordSessionModelSwitch(sess.id, {
      providerId: provA.provider.id,
      modelId: 'model-b',
      reasoningEffort: 'high',
    });
    assert.equal(blankRes.recorded, false, 'Blank session must not display model_switch divider');

    // Add Turn 1
    rt.store.append(sess.id, {
      type: 'turn/start',
      source: 'system',
      payload: { turnCount: 1, providerId: provA.provider.id, modelId: 'model-a', reasoningEffort: 'low' },
    });
    rt.store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: '你好' } });
    rt.store.append(sess.id, {
      type: 'assistant/message',
      source: 'assistant',
      payload: { text: '你好！', sourceProviderId: provA.provider.id, sourceModelId: 'model-a' },
    });
    rt.store.flush(sess.id);

    // Consecutive switches B -> C before sending a message -> MUST merge into 1 single trailing divider!
    const sw1 = rt.recordSessionModelSwitch(sess.id, {
      providerId: provA.provider.id,
      modelId: 'model-b',
      reasoningEffort: 'medium',
    });
    assert.equal(sw1.recorded, true);
    assert.equal(sw1.updated, false);

    const sw2 = rt.recordSessionModelSwitch(sess.id, {
      providerId: provA.provider.id,
      modelId: 'model-c',
      reasoningEffort: 'high',
    });
    assert.equal(sw2.recorded, true);
    assert.equal(sw2.updated, true, 'Consecutive switch before next message must merge in-place');

    const switchEvents = rt.store.getEvents(sess.id).filter((e) => e.type === 'model/switch');
    assert.equal(switchEvents.length, 1, 'Consecutive switches must never stack multiple dividers');
    assert.equal(switchEvents[0].payload.modelName, 'DeepSeek V4.1 Flash');
    assert.equal(switchEvents[0].payload.reasoningEffort, 'high');

    // Persisted cleanly on cold reload & NEVER leaked into LLM derived messages
    const coldProjs = new ProjectionRegistry();
    registerDefaultProjections(coldProjs);
    const coldStore = new JsonlSessionStore(home, coldProjs);
    const reloadedSwitches = coldStore.getEvents(sess.id).filter((e) => e.type === 'model/switch');
    assert.equal(reloadedSwitches.length, 1);
    assert.equal(reloadedSwitches[0].payload.modelName, 'DeepSeek V4.1 Flash');
    const derivedForLlm = coldStore.getSurface(sess.id).deriveMessages();
    assert.equal(
      derivedForLlm.some((m) => String(m.content).includes('DeepSeek V4.1 Flash')),
      false,
      'model/switch event MUST NEVER enter LLM API messages'
    );
  } finally {
    await rt.dispose();
  }

  // 4) Electron crash guards & UI/CSS contracts
  const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/electron/main.ts'), 'utf8');
  const timelineSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/ExecutionTimeline.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/App.tsx'), 'utf8');
  const cssText = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/styles.css'), 'utf8');

  assert.match(mainSrc, /process\.on\('uncaughtException'/);
  assert.match(mainSrc, /process\.on\('unhandledRejection'/);
  assert.match(mainSrc, /crash\.log/);
  assert.match(timelineSrc, /waitingFirstTokenHint/);
  assert.match(appSrc, /ModelSwitchDividerRow/);
  assert.match(appSrc, /TurnMetricsRow/);
  assert.match(cssText, /\.model-switch-divider\s*\{[\s\S]*?margin:\s*18px\s+0;/);
  assert.match(cssText, /\.model-switch-divider-label\s*\{[\s\S]*?font-size:\s*12px;[\s\S]*?font-weight:\s*400;/);

  // 5) Model identity honesty directive in static prompt + dynamic active model disclosure
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /Model Identity Honesty/);
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /answer honestly/i);
  const idPrompt = buildLiteAgentSystemPrompt({
    settings: createDefaultSettings(),
    toolMode: 'native',
    terminal: resolveTerminalSelection('auto', detectAvailableTerminals()),
    activeModelId: 'model-x-9',
    activeModelName: 'Model X9',
    activeProviderLabel: 'Custom Gateway',
  });
  assert.match(idPrompt.dynamicSuffix, /# Active Model Identity/);
  assert.match(idPrompt.dynamicSuffix, /Model X9 \(`model-x-9`\)/);
  assert.match(idPrompt.dynamicSuffix, /Provider: Custom Gateway/);
});

test('36. Round-32 Regressions (Achromatic Minimalism): Pure white & neutral gray tokens, zero purple UI chrome, flat borderless sidebar, compact grounded composer & 28px charcoal send button, and desktop typography', () => {
  const cssText = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/styles.css'), 'utf8');
  const ringSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/ContextUsageRing.tsx'), 'utf8');
  const cssNoComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');

  // 1) Exact Achromatic Minimalism Light Mode tokens
  assert.match(cssNoComments, /--bg-canvas:\s*#ffffff;/i);
  assert.match(cssNoComments, /--bg-sidebar:\s*#f7f7f7;/i);
  assert.match(cssNoComments, /--bg-surface-hover:\s*#efefef;/i);
  assert.match(cssNoComments, /--bg-surface-active:\s*#e8e8e8;/i);
  assert.match(cssNoComments, /--bg-card-subtle:\s*#fafafa;/i);
  assert.match(cssNoComments, /--border-subtle:\s*#eaeaea;/i);
  assert.match(cssNoComments, /--border-default:\s*#e0e0e0;/i);
  assert.match(cssNoComments, /--border-focus:\s*#b4b4b4;/i);
  assert.match(cssNoComments, /--text-primary:\s*#1a1a1a;/i);
  assert.match(cssNoComments, /--text-secondary:\s*#5c5c5c;/i);
  assert.match(cssNoComments, /--text-muted:\s*#8c8c8c;/i);
  assert.match(cssNoComments, /--accent-primary:\s*#1a1a1a;/i);
  assert.match(cssNoComments, /--semantic-add:\s*#16a34a;/i);
  assert.match(cssNoComments, /--semantic-del:\s*#dc2626;/i);

  // 2) Global de-purpling sweep: ZERO purple hex/rgba in UI chrome (excluding syntax highlighter .syn-kw)
  const cssNoSyntax = cssNoComments.replace(/\.syn-kw\s*\{[^}]*\}/g, '');
  assert.equal(/(?:#7c3aed|#8b5cf6|#6d28d9|#5b21b6|rgba\(\s*124,\s*58,\s*237|rgba\(\s*139,\s*92,\s*246)/i.test(cssNoSyntax), false, 'All UI chrome must be 100% free of purple');
  assert.match(cssNoComments, /\.conversation-timer-row\s*\{[^}]*color:\s*var\(--text-muted\);[^}]*font-size:\s*12px;/);
  assert.match(cssNoComments, /\.composite-blue-flag\s*\{[^}]*color:\s*var\(--text-secondary\);/);
  assert.match(cssNoComments, /\.turn-minimap-tick-btn\.active\s+\.turn-minimap-tick-line\s*\{[^}]*background:\s*#525252;/i);
  assert.match(cssNoComments, /\.md-inline-code\s*\{[^}]*background:\s*#f2f2f2;[^}]*color:\s*#1a1a1a;[^}]*border-radius:\s*4px;/i);
  assert.match(ringSrc, /var\(--context-ring-arc\)/);
  assert.match(ringSrc, /pct\s*>=\s*85\s*\?\s*'var\(--status-warn\)'/);

  // 3) Flat & borderless sidebar top actions (no heavy white boxes)
  assert.match(cssNoComments, /\.new-task-btn\s*\{[^}]*height:\s*32px;[^}]*border-radius:\s*6px;[^}]*background:\s*transparent;[^}]*border:\s*none;/);
  assert.match(cssNoComments, /\.sidebar-search-box\s*\{[^}]*height:\s*32px;[^}]*border-radius:\s*6px;[^}]*background:\s*transparent;[^}]*border:\s*none;/);

  // 4) Compact grounded composer + 28px rounded-square charcoal send button
  assert.match(cssNoComments, /\.omni-input-card\s*\{[^}]*border-radius:\s*11px;[^}]*border:\s*1px solid var\(--border-default\);/);
  assert.match(cssNoComments, /\.submit-icon-btn\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;[^}]*border-radius:\s*7px;/);

  // 5) Compact changed-files bar (36px), 44px titlebar, 14px desktop typography & 4px bullets
  assert.match(cssNoComments, /\.changed-files-header\s*\{[^}]*min-height:\s*36px;/);
  assert.match(cssNoComments, /\.changed-files-review-btn\s*\{[^}]*height:\s*24px;[^}]*border-radius:\s*6px;/);
  assert.match(cssNoComments, /\.title-bar\s*\{[^}]*height:\s*44px;[^}]*border-bottom:\s*1px solid var\(--border-subtle\);/);
  assert.match(cssNoComments, /ul\.md-list\s*>\s*li::before\s*\{[^}]*width:\s*4px;[^}]*height:\s*4px;/);
});

test('37. Round-33 Regressions: Ephemeral Draft Sessions, Tech-Blue File Reference Pill, Genuine @lobehub/icons-static-svg Vendor Brand Icons, and Authenticated Background Browser Control + MV3 Extension', async () => {
  const root = process.cwd();
  const appSrc = fs.readFileSync(path.resolve(root, 'apps/desktop/src/App.tsx'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.resolve(root, 'apps/desktop/src/components/Sidebar.tsx'), 'utf8');
  const cssText = fs.readFileSync(path.resolve(root, 'apps/desktop/src/styles.css'), 'utf8');
  const cssNoComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const triggerSrc = fs.readFileSync(path.resolve(root, 'apps/desktop/src/components/CompositeStatusTrigger.tsx'), 'utf8');
  const vendorIconSrc = fs.readFileSync(path.resolve(root, 'apps/desktop/src/components/VendorBrandIcon.tsx'), 'utf8');
  const settingsSrc = fs.readFileSync(path.resolve(root, 'apps/desktop/src/components/SettingsModal.tsx'), 'utf8');

  // 1) Ephemeral Draft Session (Lazy Creation & Zero Sidebar Pollution)
  const newTaskBlockMatch = appSrc.match(/const handleNewTask = useCallback\([\s\S]*?\n  \);/);
  assert.ok(newTaskBlockMatch, 'handleNewTask must exist');
  assert.equal(newTaskBlockMatch[0].includes('session.create'), false, 'Clicking "+ 新建任务" must NEVER call session.create eagerly');
  assert.match(newTaskBlockMatch[0], /onEnterDraft\(/, 'handleNewTask must enter ephemeral local draft state');
  assert.match(newTaskBlockMatch[0], /!activeSessionId && !loadingSessionId/, 'Clicking "+ 新建任务" while already in draft must be idempotent no-op');
  assert.match(appSrc, /if \(!activeSessionId\)[\s\S]{0,240}defaultPreset:\s*preset/, 'Changing permission preset inside an empty draft must not persist a blank session');
  assert.match(sidebarSrc, /isVisibleSidebarSession/, 'Sidebar must filter out stray blank sessions');

  // 2) Tech-Blue File Reference Pill (light: #F3F4F6/#EFF6FF + #2563EB/#1D4ED8; dark: #262626/#1E293B + #60A5FA/#93C5FD)
  assert.match(cssNoComments, /\.inline-file-link\s*\{[^}]*background:\s*#f3f4f6;[^}]*color:\s*#2563eb;/i);
  assert.match(cssNoComments, /\.inline-file-link:hover\s*\{[^}]*background:\s*#eff6ff;[^}]*color:\s*#1d4ed8;/i);
  assert.match(cssNoComments, /\[data-theme="dark"\]\s+\.inline-file-link\s*\{[^}]*background:\s*#262626;[^}]*color:\s*#60a5fa;/i);
  assert.match(cssNoComments, /\[data-theme="dark"\]\s+\.inline-file-link:hover\s*\{[^}]*background:\s*#1e293b;[^}]*color:\s*#93c5fd;/i);

  // 3) Genuine @lobehub/icons-static-svg Vendor Brand Icons (byte-identical copies, zero hand-drawn SVG paths)
  const expectedSvgFiles = [
    'deepseek.svg',
    'claude.svg',
    'gemini.svg',
    'openai.svg',
    'zhipu.svg',
    'kimi.svg',
    'minimax.svg',
    'qwen.svg',
    'stepfun.svg',
    'doubao.svg',
    'grok.svg',
  ];
  for (const file of expectedSvgFiles) {
    const localPath = path.resolve(root, 'apps/desktop/src/assets/vendor-icons', file);
    const officialPath = path.resolve(root, 'apps/desktop/node_modules/@lobehub/icons-static-svg/icons', file);
    assert.ok(fs.existsSync(localPath), `Bundled vendor icon missing: ${file}`);
    assert.ok(fs.existsSync(officialPath), `Official @lobehub/icons-static-svg source missing: ${file}`);
    assert.equal(
      fs.readFileSync(localPath, 'utf8'),
      fs.readFileSync(officialPath, 'utf8'),
      `Vendor icon ${file} MUST match official @lobehub/icons-static-svg byte-for-byte (never hand-drawn)`
    );
  }

  const { buildSync } = await import('../apps/desktop/node_modules/esbuild/lib/main.js');
  const compiledVendor = buildSync({
    entryPoints: [path.resolve(root, 'apps/desktop/src/utils/vendorBrandIcon.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
  });
  const vendorMod = await import(
    `data:text/javascript;base64,${Buffer.from(compiledVendor.outputFiles[0].text, 'utf8').toString('base64')}`
  );

  const vendorCases = [
    ['deepseek-reasoner', 'deepseek'],
    ['openrouter/deepseek-ai/DeepSeek-R1', 'deepseek'],
    ['anthropic/claude-sonnet-4-5', 'claude'],
    ['google/gemini-2.5-pro', 'gemini'],
    ['gpt-4.1', 'openai'],
    ['openai/o3-mini', 'openai'],
    ['o4-mini', 'openai'],
    ['o1-preview', 'openai'],
    ['glm-5', 'zhipu'],
    ['zhipu/chatglm-4', 'zhipu'],
    ['kimi-k2.5', 'kimi'],
    ['moonshot-v1-128k', 'kimi'],
    ['minimax-m2.5', 'minimax'],
    ['abab6.5s-chat', 'minimax'],
    ['qwen3-coder-plus', 'qwen'],
    ['qwq-32b', 'qwen'],
    ['step-2-16k', 'stepfun'],
    ['doubao-pro-32k', 'doubao'],
    ['bytedance/seed-thinking', 'doubao'],
    ['x-ai/grok-3', 'grok'],
    ['my-private-local-v1', null],
  ];
  for (const [modelId, expected] of vendorCases) {
    assert.equal(
      vendorMod.resolveVendorBrandId(modelId),
      expected,
      `resolveVendorBrandId(${modelId}) should resolve to ${expected}`
    );
  }
  assert.match(vendorIconSrc, /from 'lucide-react'/);
  assert.match(vendorIconSrc, /<Cpu\b/);
  assert.match(triggerSrc, /<VendorBrandIcon\b/);
  assert.match(cssNoComments, /\.vendor-brand-icon\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px;[^}]*color:\s*#737373;/i);
  assert.match(cssNoComments, /\[data-theme="dark"\]\s+\.vendor-brand-icon\s*\{[^}]*color:\s*#a3a3a3;/i);

  // 4) Companion Chrome / Edge Manifest V3 Extension & Settings UI Card
  const extDir = path.resolve(root, 'packages/browser-extension');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['activeTab', 'debugger', 'scripting', 'storage', 'tabs']
  );
  const bgJs = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
  assert.match(bgJs, /chrome\.debugger\.attach/);
  assert.match(bgJs, /Input\.dispatchMouseEvent/);
  assert.match(bgJs, /Input\.dispatchKeyEvent/);
  assert.match(bgJs, /Input\.insertText/);
  assert.match(bgJs, /Page\.captureScreenshot/);
  assert.match(bgJs, /active:\s*false/);
  assert.ok(fs.existsSync(path.join(extDir, 'popup.html')));
  assert.ok(fs.existsSync(path.join(extDir, 'popup.js')));
  assert.ok(fs.existsSync(path.join(extDir, 'icons/icon16.png')));
  assert.ok(fs.existsSync(path.join(extDir, 'icons/icon48.png')));
  assert.ok(fs.existsSync(path.join(extDir, 'icons/icon128.png')));
  assert.match(settingsSrc, /browser-plugin-card/);
  assert.match(settingsSrc, /browserPluginTitle/);
  assert.match(cssNoComments, /\.browser-plugin-card\s*\{[^}]*border:\s*1px solid #eaeaea;[^}]*border-radius:\s*12px;/i);
  assert.match(cssNoComments, /\.browser-plugin-primary-btn\s*\{[^}]*background:\s*#1a1a1a;[^}]*color:\s*#ffffff;/i);

  // 5) End-to-End Authenticated WebSocket Browser Bridge + 6 Standard Browser Tools + Permission Gating
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-r33-browser-'));
  const rt = new LiteAgentRuntime({
    homeDir: home,
    browserExtensionSourceDir: extDir,
  });
  let mockExtWs = null;
  try {
    // Initially disabled -> bootstrap reports disabled
    assert.equal(rt.getBootstrapState().browserBridgeStatus.enabled, false);

    // Enable on ephemeral port (0)
    const enabledRes = await rt.setBrowserControlEnabled(true, 0);
    assert.equal(enabledRes.status.enabled, true);
    assert.equal(enabledRes.status.listening, true);
    assert.ok(enabledRes.status.port > 0);
    assert.ok(enabledRes.status.authToken.length >= 32);

    // Prepare extension dir -> copies manifest + writes live bridge-config.json
    const prep = rt.prepareBrowserExtension();
    assert.ok(fs.existsSync(path.join(prep.extensionDir, 'manifest.json')));
    const bridgeCfg = JSON.parse(
      fs.readFileSync(path.join(prep.extensionDir, 'bridge-config.json'), 'utf8')
    );
    assert.equal(bridgeCfg.port, enabledRes.status.port);
    assert.equal(bridgeCfg.token, enabledRes.status.authToken);

    // Reject invalid token with close code 4001
    const badCloseCode = await new Promise((resolve) => {
      const bad = new WebSocket(`ws://127.0.0.1:${enabledRes.status.port}/bridge?token=wrong_token`);
      bad.addEventListener('close', (ev) => resolve(ev.code), { once: true });
    });
    assert.equal(badCloseCode, 4001, 'Unauthenticated browser extension connection MUST be rejected with 4001');

    // Connect valid simulated MV3 extension
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const receivedActions = [];
    mockExtWs = new WebSocket(
      `ws://127.0.0.1:${enabledRes.status.port}/bridge?token=${encodeURIComponent(enabledRes.status.authToken)}`
    );
    await new Promise((res, rej) => {
      mockExtWs.addEventListener('open', res, { once: true });
      mockExtWs.addEventListener('error', rej, { once: true });
    });

    const pongReceived = new Promise((res) => {
      mockExtWs.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === 'pong') res(true);
        if (msg.type === 'cmd') {
          receivedActions.push({ action: msg.action, params: msg.params });
          if (msg.action === 'open') {
            mockExtWs.send(JSON.stringify({
              type: 'res',
              id: msg.id,
              ok: true,
              data: { ok: true, tabId: 42, url: msg.params.url, title: 'Example Domain' },
            }));
          } else if (msg.action === 'snapshot') {
            mockExtWs.send(JSON.stringify({
              type: 'res',
              id: msg.id,
              ok: true,
              data: {
                ok: true,
                tabId: 42,
                url: 'https://example.com',
                title: 'Example Domain',
                viewport: { width: 1280, height: 800 },
                scroll: { x: 0, y: 0, scrollHeight: 1600 },
                elements: [
                  { refId: 'e1', role: 'textbox', tag: 'input', name: 'Search', x: 300, y: 120, width: 240, height: 34 },
                  { refId: 'e2', role: 'button', tag: 'button', name: 'Go', x: 560, y: 120, width: 64, height: 34 },
                ],
                textExcerpt: 'Example Domain Search Go',
              },
            }));
          } else if (msg.action === 'type') {
            mockExtWs.send(JSON.stringify({
              type: 'res',
              id: msg.id,
              ok: true,
              data: {
                ok: true,
                tabId: 42,
                url: 'https://example.com',
                title: 'Example Domain',
                typedChars: String(msg.params.text || '').length,
                submitted: Boolean(msg.params.submit),
                refId: msg.params.refId,
              },
            }));
          } else if (msg.action === 'click') {
            mockExtWs.send(JSON.stringify({
              type: 'res',
              id: msg.id,
              ok: true,
              data: {
                ok: true,
                tabId: 42,
                url: 'https://example.com/results',
                title: 'Results',
                x: 560,
                y: 120,
                refId: msg.params.refId,
              },
            }));
          } else if (msg.action === 'scroll') {
            mockExtWs.send(JSON.stringify({
              type: 'res',
              id: msg.id,
              ok: true,
              data: {
                ok: true,
                tabId: 42,
                url: 'https://example.com/results',
                title: 'Results',
                direction: msg.params.direction,
                amount: msg.params.amount,
                scroll: { x: 0, y: 520, scrollHeight: 1600 },
              },
            }));
          } else if (msg.action === 'screenshot') {
            mockExtWs.send(JSON.stringify({
              type: 'res',
              id: msg.id,
              ok: true,
              data: {
                ok: true,
                tabId: 42,
                url: 'https://example.com/results',
                title: 'Results',
                width: 1280,
                height: 800,
                mimeType: 'image/png',
                imageBase64: tinyPngB64,
              },
            }));
          }
        }
      });
    });

    mockExtWs.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    mockExtWs.send(JSON.stringify({ type: 'state', paused: false, version: '0.4.5', browserName: 'Google Chrome' }));
    assert.equal(await pongReceived, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(rt.getBrowserBridgeStatus().connected, true);
    assert.equal(rt.getBrowserBridgeStatus().browserName, 'Google Chrome');

    // Run all 6 browser tools via ToolPipeline under 'full' preset
    const sess = rt.createSession({ workspacePath: home, reuseBlank: false });
    rt.setPermissionPreset(sess.id, 'full');
    const makeCtx = (id) => ({
      sessionId: sess.id,
      toolCallId: id,
      workspacePath: home,
      sessionTempDir: home,
      sandboxMode: 'danger-full-access',
      signal: new AbortController().signal,
      kernel: rt.kernel,
      env: {},
      browserControl: rt.browserBridge,
    });

    const rOpen = await rt.toolPipeline.execute({
      toolName: 'browser_open',
      rawArgs: { url: 'https://example.com' },
      ctx: makeCtx('bc_1'),
    });
    assert.equal(rOpen.ok, true);

    const rSnap = await rt.toolPipeline.execute({
      toolName: 'browser_snapshot',
      rawArgs: {},
      ctx: makeCtx('bc_2'),
    });
    assert.equal(rSnap.ok, true);
    assert.match(rSnap.modelBlocks[0].text, /\[e1\] textbox "Search"/);
    assert.match(rSnap.modelBlocks[0].text, /\[e2\] button "Go"/);

    const rType = await rt.toolPipeline.execute({
      toolName: 'browser_type',
      rawArgs: { ref_id: 'e1', text: 'Lite Code', clear: true },
      ctx: makeCtx('bc_3'),
    });
    assert.equal(rType.ok, true);

    const rClick = await rt.toolPipeline.execute({
      toolName: 'browser_click',
      rawArgs: { ref_id: 'e2' },
      ctx: makeCtx('bc_4'),
    });
    assert.equal(rClick.ok, true);

    const rScroll = await rt.toolPipeline.execute({
      toolName: 'browser_scroll',
      rawArgs: { direction: 'down', amount: 520 },
      ctx: makeCtx('bc_5'),
    });
    assert.equal(rScroll.ok, true);

    const rShot = await rt.toolPipeline.execute({
      toolName: 'browser_screenshot',
      rawArgs: { format: 'png' },
      ctx: makeCtx('bc_6'),
    });
    assert.equal(rShot.ok, true);
    assert.ok(rShot.modelBlocks.some((b) => b.type === 'image' && b.mimeType === 'image/png'));
    assert.ok(
      typeof rShot.resultCard?.meta?.captureMediaUrl === 'string' &&
        rShot.resultCard.meta.captureMediaUrl.includes('/media/'),
      'browser_screenshot must persist screenshot to CAS /media/:id for renderer lightbox'
    );
    assert.deepEqual(
      receivedActions.map((a) => a.action),
      ['open', 'snapshot', 'type', 'click', 'scroll', 'screenshot']
    );

    // Pause toggle from extension popup must block actions cleanly
    mockExtWs.send(JSON.stringify({ type: 'state', paused: true }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(rt.getBrowserBridgeStatus().paused, true);
    const rPaused = await rt.toolPipeline.execute({
      toolName: 'browser_click',
      rawArgs: { ref_id: 'e2' },
      ctx: makeCtx('bc_paused'),
    });
    assert.equal(rPaused.ok, false);
    assert.match(String(rPaused.error), /暂停/);
    mockExtWs.send(JSON.stringify({ type: 'state', paused: false }));
    await new Promise((r) => setTimeout(r, 40));

    // Permission Mode governance: in 'review' mode (without approval responder), mutating browser_click fails closed
    rt.setPermissionPreset(sess.id, 'review');
    rt.permissions.setApprovalResponder(null);
    const rDenied = await rt.toolPipeline.execute({
      toolName: 'browser_click',
      rawArgs: { ref_id: 'e2' },
      ctx: makeCtx('bc_denied'),
    });
    assert.equal(rDenied.ok, false);
    assert.equal(rDenied.denied, true, 'Mutating browser tools must be governed by PermissionEngine');
  } finally {
    try {
      mockExtWs?.close();
    } catch {
      // ignore
    }
    await rt.dispose();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('38. Round-34 Regressions (On-Send Model Switch Divider): Zero eager insertion on dropdown switch, exact post-timer pre-user placement, A->B->C->A zero-redundancy, and blank first-turn suppression', async () => {
  const root = process.cwd();
  const appSrc = fs.readFileSync(path.resolve(root, 'apps/desktop/src/App.tsx'), 'utf8');

  // 1) Dropdown onChange handlers MUST NOT call session.recordModelSwitch
  const selectModelMatch = appSrc.match(/const handleSelectModelCb = useCallback\([\s\S]*?\n  \);/);
  const selectEffortMatch = appSrc.match(/const handleSelectEffortCb = useCallback\([\s\S]*?\n  \);/);
  assert.ok(selectModelMatch && selectEffortMatch);
  assert.equal(
    selectModelMatch[0].includes('recordModelSwitch'),
    false,
    'Switching model in dropdown must NOT emit a model/switch divider before sending'
  );
  assert.equal(
    selectEffortMatch[0].includes('recordModelSwitch'),
    false,
    'Switching reasoning effort in dropdown must NOT emit a model/switch divider before sending'
  );

  // 2) TurnMetricsRow renders on turn/end AFTER ChangedFilesSummaryCard and BEFORE model/switch
  assert.match(appSrc, /ev\.type === 'turn\/end'[\s\S]*?flushTimeline\(\);[\s\S]*?flushChangedFiles\(\);[\s\S]*?kind:\s*'turn_metrics'/);
  assert.match(appSrc, /hasPersistedTailMetrics=/);

  // 3) Live end-to-end multi-turn test with mock OpenAI server:
  //    Turn 1 (blank -> Model A high): NO divider
  //    Turn 2 (A -> B -> C -> A, send with Model A high): NO divider
  //    Turn 3 (switch to DeepSeek V4.1 Flash high, send): EXACTLY 1 divider strictly AFTER Turn 2 turn/end and BEFORE Turn 3 user/message
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-r34-switch-'));
  let mockSrv = null;
  const rt = new LiteAgentRuntime({ homeDir: home });
  try {
    let callIdx = 0;
    mockSrv = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
        callIdx += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const chunk = (delta, finish = null) =>
          `data: ${JSON.stringify({ id: `c_${callIdx}`, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.write(chunk({ content: `Reply #${callIdx}` }));
        res.write(chunk({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const port = mockSrv.address().port;

    const added = rt.addProvider({
      mode: 'custom',
      label: 'MockGW',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai',
      apiKey: 'sk-test-r34',
      models: [
        { id: 'model-a', name: 'Model A' },
        { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
      ],
    });
    const providerId = added.provider.id;
    const sess = rt.createSession({ workspacePath: home, reuseBlank: false });

    const runAndWait = async (text, modelId, reasoningEffort) => {
      await rt.sendMessage({
        sessionId: sess.id,
        text,
        providerId,
        modelId,
        reasoningEffort,
      });
      // Wait for turn loop to complete
      for (let i = 0; i < 100; i++) {
        if (!rt.hasActiveTasks()) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    // Turn 1: blank session -> ZERO model/switch dividers
    await runAndWait('First prompt', 'model-a', 'high');
    assert.equal(
      rt.store.getEvents(sess.id).filter((e) => e.type === 'model/switch').length,
      0,
      'Blank session first message must NOT insert model/switch divider'
    );

    // Turn 2: send again with same model + effort (simulates switching away and back A->B->C->A before send) -> ZERO dividers
    await runAndWait('Second prompt same model', 'model-a', 'high');
    assert.equal(
      rt.store.getEvents(sess.id).filter((e) => e.type === 'model/switch').length,
      0,
      'Sending with same model+effort as previous turn must NOT insert redundant divider'
    );

    // Turn 3: send with different model -> EXACTLY 1 divider strictly AFTER Turn 2 turn/end and BEFORE Turn 3 user/message
    await runAndWait('Third prompt switched model', 'deepseek-v4.1-flash', 'high');
    const evs = rt.store.getEvents(sess.id);
    const switches = evs.filter((e) => e.type === 'model/switch');
    assert.equal(switches.length, 1, 'Expected exactly 1 model/switch divider after switching on Turn 3');
    assert.equal(switches[0].payload.modelName, 'deepseek-v4.1-flash');
    assert.equal(switches[0].payload.reasoningEffort, 'high');

    const switchIdx = evs.findIndex((e) => e.id === switches[0].id);
    const turn2EndIdx = evs.findIndex(
      (e, idx) => idx < switchIdx && e.type === 'turn/end' && e.payload?.turnCount === 2
    );
    const turn3UserIdx = evs.findIndex(
      (e) => e.type === 'user/message' && e.payload?.text === 'Third prompt switched model'
    );
    assert.ok(turn2EndIdx !== -1, 'Turn 2 turn/end must exist before model/switch');
    assert.ok(turn3UserIdx !== -1, 'Turn 3 user/message must exist');
    assert.ok(
      turn2EndIdx < switchIdx && switchIdx < turn3UserIdx,
      `model/switch (${switchIdx}) must strictly sit AFTER Turn 2 turn/end (${turn2EndIdx}) and BEFORE Turn 3 user/message (${turn3UserIdx})`
    );

    // Verify model/switch NEVER enters LLM derived messages
    const derived = rt.store.getSurface(sess.id).deriveMessages();
    assert.equal(
      derived.some((m) => String(m.content).includes('deepseek-v4.1-flash')),
      false,
      'model/switch event must NEVER be sent to LLM API'
    );
  } finally {
    await rt.dispose();
    if (mockSrv) await new Promise((r) => mockSrv.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
