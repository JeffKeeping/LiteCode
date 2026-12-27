import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { createKernel, InvariantViolationError } from '../packages/kernel/dist/index.js';
import {
  ContentAddressedAttachmentStore,
  JsonlSessionStore,
  ProjectionRegistry,
  registerDefaultProjections,
  checkEventPairingBalance,
} from '../packages/session/dist/index.js';
import {
  buildOpenAICompatRequestBody,
  buildOpenAICompatWireMessages,
  CredentialsVault,
  ImageHighWaterManager,
  inferMaxModelCapabilities,
  ProviderCatalog,
  resolveCompat,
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
  createInitialLoopGuards,
  DualQueueInbox,
  runAgentLoop,
  RuntimeContextProjection,
  StreamingToolExecutor,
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
  createDefaultSettings,
  HostRpcServer,
  LITE_AGENT_PROMPT_DYNAMIC_BOUNDARY,
  LiteAgentRuntime,
  sanitizeEventForClient,
  STATIC_CORE_SYSTEM_PROMPT,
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
  assert.equal(boot.appName, 'Lite Agent');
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
    assert.equal(boot.version, '0.2.8');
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
