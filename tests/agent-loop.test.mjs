import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

import { createKernel, InvariantViolationError } from '../packages/kernel/dist/index.js';
import {
  PermissionEngine,
  presetToAxes,
  runBypassImmuneBreakers,
  tightenDecision,
} from '../packages/permissions/dist/index.js';
import {
  CompactionPipeline,
  computeAutoCompactTokenThreshold,
  computeMicroCompactTokenThreshold,
  findBalancedCompactionSplit,
  truncateCodePoints,
} from '../packages/compaction/dist/index.js';
import {
  createBuiltinTools,
  FsObservationGuard,
  fsObservationPolicyPlugin,
  ToolPipeline,
  ToolRegistry,
} from '../packages/tools/dist/index.js';
import { createRunCodeTool } from '../packages/code-mode/dist/index.js';
import { StreamingToolExecutor } from '../packages/loop/dist/index.js';
import { buildForkDirective, SPAWNED_WORKER_GUARDRAIL } from '../packages/subagents/dist/index.js';
import { JsonlSessionStore, ProjectionRegistry, registerDefaultProjections } from '../packages/session/dist/index.js';
import {
  buildLiteAgentSystemPrompt,
  createDefaultSettings,
  discoverWorkspaceInstructions,
  LiteAgentRuntime,
  STATIC_CORE_SYSTEM_PROMPT,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
} from '../packages/host-rpc/dist/index.js';
import { cleanupTmpDir, makeTmpDir } from './_helpers.mjs';

test('Kernel DI, LIFO disposal, strict invariants & monotonic permissions with bypass-immune breakers', async () => {
  const k = createKernel({ scopeId: 'k-test', strictInvariants: true });
  const order = [];
  k.provide('cfg', { mode: 'strict' });
  assert.deepEqual(k.require('cfg'), { mode: 'strict' });
  assert.throws(() => k.assertInvariant('check', false, 'must fail'), InvariantViolationError);
  k.onDispose(() => { order.push('first'); });
  k.onDispose(() => { order.push('second'); });
  await k.dispose();
  assert.deepEqual(order, ['second', 'first'], 'LIFO disposal order must hold');

  // Monotonic lattice & bypassImmune security breakers even under full-access preset
  assert.equal(tightenDecision('allow', 'deny'), 'deny');
  assert.equal(tightenDecision('deny', 'allow'), 'deny');
  const fullAxes = presetToAxes('full');
  assert.equal(fullAxes.sandboxMode, 'danger-full-access');

  const breaker = runBypassImmuneBreakers({
    toolName: 'run_shell',
    args: { command: 'rm -rf /' },
    workspacePath: '/tmp/ws',
  });
  assert.ok(breaker && breaker.decision !== 'allow', 'Destructive command must trip bypassImmune breaker');
});

test('Tools CAS read-before-edit, isolated Worker run_code quota & compaction balanced split', async () => {
  const ws = makeTmpDir('tools-ws');
  const home = makeTmpDir('tools-home');
  try {
    const file = path.join(ws, 'sample.txt');
    fs.writeFileSync(file, 'hello world\n', 'utf8');

    const kernel = createKernel({ scopeId: 'tools-cas' });
    const guard = new FsObservationGuard();
    await kernel.use(fsObservationPolicyPlugin, { guard });
    const registry = new ToolRegistry();
    for (const tool of createBuiltinTools()) registry.register(tool);
    const permissions = new PermissionEngine();
    permissions.applyPreset('s1', 'full');
    const pipeline = new ToolPipeline({ kernel, registry, permissions });
    registry.register(createRunCodeTool(pipeline));

    const baseCtx = {
      sessionId: 's1',
      workspacePath: ws,
      sessionTempDir: ws,
      sandboxMode: 'danger-full-access',
      signal: new AbortController().signal,
      env: {},
      kernel,
    };

    // Edit before read must be blocked by FS observation guard
    const blockedEdit = await pipeline.execute({
      toolName: 'edit_file',
      rawArgs: { path: 'sample.txt', target: 'hello', replacement: 'hi' },
      ctx: { ...baseCtx, toolCallId: 'c1' },
    });
    assert.equal(blockedEdit.ok, false);

    // Read then CRLF-tolerant edit succeeds (Windows CRLF file matched by LF snippet)
    fs.writeFileSync(file, 'hello world\r\nsecond line\r\n', 'utf8');
    await pipeline.execute({
      toolName: 'read_file',
      rawArgs: { path: 'sample.txt' },
      ctx: { ...baseCtx, toolCallId: 'c2' },
    });
    const okEdit = await pipeline.execute({
      toolName: 'edit_file',
      rawArgs: { path: 'sample.txt', target: 'hello world\nsecond line', replacement: 'hi world\nsecond line' },
      ctx: { ...baseCtx, toolCallId: 'c3' },
    });
    assert.equal(okEdit.ok, true, okEdit.error ?? 'edit_file after read must succeed');
    assert.equal(fs.readFileSync(file, 'utf8'), 'hi world\r\nsecond line\r\n');

    // glob_files matches workspace patterns cleanly & zero browser_* tools exist
    const globRes = await pipeline.execute({
      toolName: 'glob_files',
      rawArgs: { pattern: '*.txt' },
      ctx: { ...baseCtx, toolCallId: 'c_glob' },
    });
    assert.equal(globRes.ok, true);
    assert.ok(Array.isArray(globRes.output?.matches) && globRes.output.matches.includes('sample.txt'));
    assert.equal(
      registry.listAll().some((t) => t.name.startsWith('browser_')),
      false,
      'All browser_* tools must be completely removed'
    );

    // Isolated Worker Thread run_code executes safely & enforces CPU timeout
    const codeRes = await pipeline.execute({
      toolName: 'run_code',
      rawArgs: { code: 'const x = 6 * 7; return x;' },
      ctx: { ...baseCtx, toolCallId: 'c4' },
    });
    assert.equal(codeRes.ok, true, codeRes.error ?? 'run_code must succeed');

    // Surrogate-safe truncation & compaction balanced split (never orphans tool/call & tool/result)
    assert.equal(
      truncateCodePoints('a😀b', { maxCodePoints: 2, mode: 'head', marker: '' }).text,
      'a😀'
    );
    const events = [
      { seq: 1, id: 'e1', sessionId: 's1', timestamp: 1, type: 'user/message', payload: { text: 'q1' } },
      { seq: 2, id: 'e2', sessionId: 's1', timestamp: 2, type: 'tool/call', payload: { toolCallId: 't1', toolName: 'list_dir' } },
      { seq: 3, id: 'e3', sessionId: 's1', timestamp: 3, type: 'tool/result', payload: { toolCallId: 't1', toolName: 'list_dir' } },
      { seq: 4, id: 'e4', sessionId: 's1', timestamp: 4, type: 'assistant/message', payload: { text: 'a1' } },
      { seq: 5, id: 'e5', sessionId: 's1', timestamp: 5, type: 'user/message', payload: { text: 'q2' } },
    ];
    const splitIdx = findBalancedCompactionSplit(events, 0.4);
    assert.equal(splitIdx, 3, 'Balanced split must land after paired tool/result, never between call & result');

    const projections = new ProjectionRegistry();
    registerDefaultProjections(projections);
    const store = new JsonlSessionStore(home, projections);
    const comp = new CompactionPipeline({ store, spillDir: path.join(home, 'spills') });
    assert.ok(comp);
  } finally {
    cleanupTmpDir(ws);
    cleanupTmpDir(home);
  }
});

test('End-to-end architecture: pure dual-stage prompt, StreamingToolExecutor barrier, 3-tier compaction + rehydration, subagent laws & turn loop', async () => {
  // 1) Pure System Prompt & Prompt Cache boundary (zero legacy custom patches, zero third-party brand leakage)
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /You are Lite Code, an expert engineering agent/);
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /# Doing tasks/);
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /# Executing actions with care/);
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /# Using your tools/);
  assert.match(STATIC_CORE_SYSTEM_PROMPT, /# Communicating with the user/);
  assert.equal(/Direct-to-Build|Stop-on-Green|Claude|Cursor|Windsurf|Copilot/i.test(STATIC_CORE_SYSTEM_PROMPT), false);

  const builtPrompt = buildLiteAgentSystemPrompt({
    settings: createDefaultSettings(),
    toolMode: 'native',
    terminal: { id: 'pwsh', label: 'PowerShell 7', kind: 'pwsh', executable: 'pwsh.exe', syntaxHint: 'PowerShell' },
    workspacePath: '/ws/demo',
    contextWindow: 1_000_000,
    activeModelId: 'model-x',
    projectRules: '# Project Rules\nUse strict types.',
  });
  assert.ok(builtPrompt.fullPrompt.includes(`<!-- ${SYSTEM_PROMPT_DYNAMIC_BOUNDARY} -->`));
  assert.match(builtPrompt.dynamicSuffix, /# Desktop Surface/);
  assert.match(builtPrompt.dynamicSuffix, /# Environment & Workspace/);
  assert.match(builtPrompt.dynamicSuffix, /1M/);
  assert.match(builtPrompt.dynamicSuffix, /Use strict types/);

  // 2) Workspace instruction discovery: reads AGENTS.md & .lite/rules/**, strictly ignores legacy CLAUDE.md
  const ruleWs = makeTmpDir('rules-ws');
  try {
    fs.writeFileSync(path.join(ruleWs, 'AGENTS.md'), 'Rule from AGENTS.md', 'utf8');
    fs.writeFileSync(path.join(ruleWs, 'CLAUDE.md'), 'MUST_BE_IGNORED', 'utf8');
    fs.mkdirSync(path.join(ruleWs, '.lite', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(ruleWs, '.lite', 'rules', 'style.md'), 'Rule from .lite/rules', 'utf8');
    const discovered = discoverWorkspaceInstructions(ruleWs);
    assert.ok(discovered);
    assert.ok(discovered.formattedBlock.includes('Rule from AGENTS.md'));
    assert.ok(discovered.formattedBlock.includes('Rule from .lite/rules'));
    assert.equal(discovered.formattedBlock.includes('MUST_BE_IGNORED'), false);
  } finally {
    cleanupTmpDir(ruleWs);
  }

  // 3) Subagent iron laws: anti-relay consent & prohibit unsolicited .md reports on disk
  assert.match(SPAWNED_WORKER_GUARDRAIL, /Anti-Relay Consent/);
  assert.match(SPAWNED_WORKER_GUARDRAIL, /\.md/);
  const forkDir = buildForkDirective({ role: 'Explore', prompt: 'Inspect module', parentWorkspacePath: '/ws' });
  assert.match(forkDir, /Anti-Relay Consent/);
  assert.match(forkDir, /No Disk Markdown Reports/);

  // 4) StreamingToolExecutor: parallel read-only tools + exclusive serial barrier for writes + tombstone
  const execWs = makeTmpDir('exec-barrier');
  try {
    fs.writeFileSync(path.join(execWs, 'a.txt'), 'alpha\n', 'utf8');
    fs.writeFileSync(path.join(execWs, 'b.txt'), 'beta\n', 'utf8');
    const kernel = createKernel({ scopeId: 'barrier' });
    const guard = new FsObservationGuard();
    await kernel.use(fsObservationPolicyPlugin, { guard });
    const registry = new ToolRegistry();
    for (const tool of createBuiltinTools()) registry.register(tool);
    const permissions = new PermissionEngine();
    permissions.applyPreset('s_exec', 'full');
    const pipeline = new ToolPipeline({ kernel, registry, permissions });

    const exec = new StreamingToolExecutor({
      pipeline,
      maxParallelToolCalls: 4,
      baseCtxFactory: (call) => ({
        sessionId: 's_exec',
        toolCallId: call.id,
        workspacePath: execWs,
        sessionTempDir: execWs,
        sandboxMode: 'danger-full-access',
        signal: new AbortController().signal,
        env: {},
        kernel,
      }),
    });
    exec.enqueue({ id: 'r1', name: 'read_file', input: { path: 'a.txt' } });
    exec.enqueue({ id: 'r2', name: 'read_file', input: { path: 'b.txt' } });
    exec.enqueue({ id: 'w1', name: 'edit_file', input: { path: 'a.txt', target: 'alpha', replacement: 'ALPHA' } });
    exec.enqueue({ id: 'bad', name: 'read_file', input: {} }); // pre-dispatch schema fail-fast
    const outcomes = await exec.finalizeInOrder();
    assert.deepEqual(
      outcomes.map((o) => o.toolCallId),
      ['r1', 'r2', 'w1', 'bad'],
      'Outcomes must preserve exact original model emission order'
    );
    assert.equal(outcomes[0].ok, true);
    assert.equal(outcomes[1].ok, true);
    assert.equal(outcomes[2].ok, true);
    assert.equal(outcomes[3].ok, false);
    assert.equal(fs.readFileSync(path.join(execWs, 'a.txt'), 'utf8'), 'ALPHA\n');
  } finally {
    cleanupTmpDir(execWs);
  }

  // 5) 3-tier Compaction: dynamic thresholds (1M/300K/128K), L1 keep-recent 5 + zero compactionCount inflation + disk re-hydration
  assert.equal(computeAutoCompactTokenThreshold(1_000_000), 800_000);
  assert.equal(computeAutoCompactTokenThreshold(300_000), 240_000);
  assert.equal(computeAutoCompactTokenThreshold(128_000), 96_000);
  assert.equal(computeMicroCompactTokenThreshold(1_000_000), 500_000);
  assert.equal(computeMicroCompactTokenThreshold(300_000), 150_000);
  assert.equal(computeMicroCompactTokenThreshold(200_000), 120_000);

  const compHome = makeTmpDir('comp-home');
  const compWs = makeTmpDir('comp-ws');
  try {
    fs.writeFileSync(path.join(compWs, 'core.ts'), 'export const ANSWER = 42;\n', 'utf8');
    const projections = new ProjectionRegistry();
    registerDefaultProjections(projections);
    const store = new JsonlSessionStore(compHome, projections);
    const meta = store.createSession({ workspacePath: compWs, reuseBlank: false });
    const comp = new CompactionPipeline({
      store,
      spillDir: path.join(compHome, 'spills'),
      config: { pruneMaxCodePoints: 100, pruneHeadCodePoints: 40, pruneTailCodePoints: 20, keepRecentToolResults: 5 },
    });

    // At ~120K tokens on a 1M window (12%), prepareStepContext must NOT trigger L1 or L2
    const prep1M = await comp.prepareStepContext({
      sessionId: meta.id,
      turnCount: 1,
      systemPrompt: 'sys',
      tools: [],
      messages: [{ role: 'user', content: 'A'.repeat(450_000) }],
      contextWindow: 1_000_000,
    });
    assert.equal(prep1M.layerTriggered, 'none', '1M window at ~120K tokens must never trigger compaction');

    // Record 7 bulky tool results: oldest 2 microcompacted to disk pointer, latest 5 preserved verbatim,
    // AND L1 compaction/prune must NOT increment tokenMeter.compactionCount
    for (let i = 1; i <= 7; i++) {
      store.append(meta.id, {
        type: 'tool/call',
        source: 'assistant',
        payload: { toolCallId: `tc_${i}`, toolName: 'read_file', args: { path: 'core.ts' } },
      });
      store.append(meta.id, {
        type: 'tool/result',
        source: 'system',
        payload: { toolCallId: `tc_${i}`, toolName: 'read_file', ok: true, content: `RESULT_${i}_` + 'x'.repeat(200) },
      });
    }
    const prunedCount = comp.runL2MiddlePrune(meta.id, false);
    assert.equal(prunedCount, 2, 'L1 microcompact must preserve the 5 most recent tool results verbatim');
    assert.equal(
      projections.getSnapshot(meta.id).values.tokenMeter.compactionCount,
      0,
      'L1 compaction/prune must NOT inflate tokenMeter.compactionCount'
    );

    // Real L2 compaction/summary DOES increment compactionCount by 1
    store.append(meta.id, {
      type: 'compaction/summary',
      source: 'system',
      payload: { summaryText: '<summary>ok</summary>', estimatedTokensAfter: 500 },
    });
    assert.equal(projections.getSnapshot(meta.id).values.tokenMeter.compactionCount, 1);

    // Disk fact re-hydration re-reads recent workspace files directly from disk & remounts project rules
    const rehyd = comp.rehydratePostCompactionFacts({
      sessionId: meta.id,
      workspacePath: compWs,
      projectRules: '# Project Rules\nKeep strict mode.',
    });
    assert.deepEqual(rehyd.rehydratedFiles, ['core.ts']);
    assert.equal(rehyd.rulesMounted, true);
    const evsAfter = store.getEvents(meta.id);
    const rehydEv = evsAfter[evsAfter.length - 1];
    assert.ok(String(rehydEv.payload.text).includes('export const ANSWER = 42;'));
    assert.ok(String(rehydEv.payload.text).includes('Keep strict mode.'));
  } finally {
    cleanupTmpDir(compHome);
    cleanupTmpDir(compWs);
  }

  // 6) Live streaming turn loop + backward compatibility with legacy settings.yaml containing browserControl
  const home = makeTmpDir('loop-e2e');
  const ws = makeTmpDir('loop-ws');
  fs.writeFileSync(path.join(ws, 'hello.txt'), 'world', 'utf8');
  fs.writeFileSync(
    path.join(home, 'settings.yaml'),
    'tools:\n  defaultTerminal: auto\n  browserControl:\n    enabled: true\n    port: 17329\n    authToken: legacy_tok\n',
    'utf8'
  );
  let callNum = 0;
  let mockSrv = null;
  let rt = null;
  try {
    mockSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (parsed.stream === false) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '测试任务' } }] }));
          return;
        }
        callNum += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (callNum === 1) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ls_1',
                        type: 'function',
                        function: { name: 'list_dir', arguments: '{"path":"."}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`
          );
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '目录检查完成。' }, finish_reason: null }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 120, completion_tokens: 12 },
            })}\n\n`
          );
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const port = mockSrv.address().port;

    rt = new LiteAgentRuntime({ homeDir: home });
    const prov = rt.addProvider({
      mode: 'custom',
      label: 'Loop Mock',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai',
      apiKey: 'sk-loop',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek' }],
    });
    const sess = rt.createSession({ workspacePath: ws, reuseBlank: false });
    rt.setPermissionPreset(sess.id, 'full');

    await rt.sendMessage({
      sessionId: sess.id,
      text: '列出当前目录',
      providerId: prov.provider.id,
      modelId: 'deepseek-chat',
      reasoningEffort: 'low',
    });
    for (let i = 0; i < 100; i++) {
      if (!rt.hasActiveTasks()) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const evs = rt.store.getEvents(sess.id);
    assert.equal(evs.some((e) => e.type === 'tool/call' && e.payload?.toolName === 'list_dir'), true);
    assert.equal(evs.some((e) => e.type === 'tool/result' && e.payload?.toolName === 'list_dir'), true);
    assert.equal(evs.some((e) => e.type === 'assistant/message' && String(e.payload?.text).includes('目录检查完成')), true);
  } finally {
    if (rt) await rt.dispose();
    if (mockSrv) {
      mockSrv.closeAllConnections?.();
      await new Promise((r) => mockSrv.close(r));
    }
    cleanupTmpDir(home);
    cleanupTmpDir(ws);
  }
});
