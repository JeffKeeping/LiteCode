import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
  executeInOsSandbox,
  generateBwrapArgs,
  generateSeatbeltProfile,
  resolveTerminalSelection,
  validateEscalation,
} from '../packages/sandbox/dist/index.js';
import {
  PermissionEngine,
  tightenDecision,
} from '../packages/permissions/dist/index.js';
import {
  buildTool,
  createBuiltinTools,
  FsObservationGuard,
  fsObservationPolicyPlugin,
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
  DualQueueInbox,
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
  STATIC_CORE_SYSTEM_PROMPT,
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
    assert.equal(boot.version, '0.2.2');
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
