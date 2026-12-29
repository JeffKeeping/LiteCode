import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

import {
  checkEventPairingBalance,
  ContentAddressedBlobStore,
  JsonlSessionStore,
  ProjectionRegistry,
  registerDefaultProjections,
  WorkspaceSnapshotStore,
} from '../packages/session/dist/index.js';
import {
  LiteAgentRuntime,
  summarizeSessionTitleHeuristic,
} from '../packages/host-rpc/dist/index.js';
import { cleanupTmpDir, makeTmpDir } from './_helpers.mjs';

test('JSONL replay, Surface shadowing, BlobStore hydration, orphan repair & Todo turn isolation', () => {
  const home = makeTmpDir('sess-core');
  try {
    const projections = new ProjectionRegistry();
    registerDefaultProjections(projections);
    const store = new JsonlSessionStore(home, projections);
    const meta = store.createSession({ workspacePath: home, reuseBlank: false });

    // Large payload externalized to BlobStore & transparently hydrated back
    const huge = 'LINE_DATA\n'.repeat(3000);
    const blobs = new ContentAddressedBlobStore(home);
    const ref = blobs.putText(huge);
    assert.ok(ref && ref.$blob);
    assert.equal(blobs.getText(ref.$blob), huge);

    // Turn 1 todos populate and merge partially
    store.append(meta.id, { type: 'turn/start', source: 'user', payload: { turnId: 't1' } });
    store.append(meta.id, {
      type: 'todo/update',
      source: 'tool',
      payload: {
        todos: [
          { id: '1', text: 'Inspect', status: 'in_progress' },
          { id: '2', text: 'Fix', status: 'pending' },
        ],
      },
    });
    store.append(meta.id, {
      type: 'todo/update',
      source: 'tool',
      payload: { todos: [{ id: '1', status: 'completed' }] },
    });
    assert.equal(projections.getSnapshot(meta.id).values.todos[0].status, 'done');

    // Starting Turn 2 isolates/clears prior turn todos
    store.append(meta.id, { type: 'turn/start', source: 'user', payload: { turnId: 't2' } });
    assert.equal(projections.getSnapshot(meta.id).values.todos.length, 0);

    // Non-destructive compaction shadow hides old messages from active Surface while keeping JSONL intact
    const u1 = store.append(meta.id, { type: 'user/message', source: 'user', payload: { text: 'old msg' } });
    store.append(meta.id, {
      type: 'compaction/summary',
      source: 'system',
      surfaceOp: { op: 'replace', start: u1.seq, end: u1.seq },
      payload: { summary: 'compressed', estimatedTokensAfter: 50 },
    });
    store.append(meta.id, { type: 'user/message', source: 'user', payload: { text: 'new msg' } });
    const derived = store.getSurface(meta.id).deriveMessages();
    assert.equal(derived.some((m) => String(m.content).includes('old msg')), false);
    assert.equal(derived.some((m) => String(m.content).includes('new msg')), true);

    // Orphan tool-call detection
    const balanced = checkEventPairingBalance([
      { seq: 1, id: 'e1', sessionId: meta.id, timestamp: 1, type: 'tool/call', payload: { toolCallId: 'c1', toolName: 'read_file' } },
    ]);
    assert.equal(balanced.ok, false);
    assert.deepEqual(balanced.unclosedToolCalls, ['c1']);
  } finally {
    cleanupTmpDir(home);
  }
});

test('Ephemeral draft sessions, WorkspaceSnapshotStore restore/undo & non-destructive session.fork', async () => {
  const home = makeTmpDir('sess-draft');
  const ws = makeTmpDir('sess-ws');
  const rt = new LiteAgentRuntime({ homeDir: home });
  try {
    // Cold boot does NOT create blank session files on disk
    const boot = rt.getBootstrapState();
    assert.equal(rt.store.listSessions().length, 0);
    assert.equal(boot.sessionGroups.reduce((n, g) => n + g.sessions.length, 0), 0);

    // WorkspaceSnapshotStore captures and restores real workspace edits cleanly
    const f1 = path.join(ws, 'app.txt');
    fs.writeFileSync(f1, 'v1\n', 'utf8');
    const snapStore = new WorkspaceSnapshotStore(home);
    const tree1 = await snapStore.capture(ws);
    assert.ok(tree1);
    fs.writeFileSync(f1, 'v2-broken\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'extra.txt'), 'temp\n', 'utf8');
    const restored = await snapStore.restoreTree(ws, tree1);
    assert.equal(restored.restored, true);
    assert.equal(fs.readFileSync(f1, 'utf8'), 'v1\n');
    assert.equal(fs.existsSync(path.join(ws, 'extra.txt')), false);

    // Non-destructive session.fork clones prefix up to target event
    const sess = rt.createSession({ workspacePath: ws, reuseBlank: false });
    const e1 = rt.store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'turn 1' } });
    rt.store.append(sess.id, { type: 'assistant/message', source: 'assistant', payload: { text: 'reply 1' } });
    rt.store.append(sess.id, { type: 'user/message', source: 'user', payload: { text: 'turn 2' } });
    const forked = rt.forkSessionFromEvent(sess.id, e1.id);
    assert.notEqual(forked.metadata.id, sess.id);
    assert.equal(forked.detail.events.some((e) => e.payload?.text === 'turn 1'), true);
    assert.equal(forked.detail.events.some((e) => e.payload?.text === 'turn 2'), false);
  } finally {
    await rt.dispose();
    cleanupTmpDir(home);
    cleanupTmpDir(ws);
  }
});

test('Local zero-LLM session titles (first-sentence split + userRenamed) & on-send model/switch divider', async () => {
  // Strips newlines, whitespace, file reference markers, and caps cleanly at <=18 CJK / word-bounded English
  assert.equal(
    summarizeSessionTitleHeuristic('  参考 [design-spec.md](design-spec.md)\n优化水面焦散与高光参数。详细要求如下  '),
    '参考 design-spec.md'
  );
  const cjk = summarizeSessionTitleHeuristic('优化刷题队列排序规则，让选择题与判断题排在最前面显示');
  assert.ok(cjk.length >= 10 && cjk.length <= 18, `Expected concise CJK title, got "${cjk}"`);
  assert.equal(summarizeSessionTitleHeuristic('构建“Atoll Jelly 单个自包含 HTML 文件').includes('“'), false);
  const eng = summarizeSessionTitleHeuristic('Refactor WebGPU caustics renderer pipeline with bloom pass');
  assert.ok(eng.length <= 32 && !eng.endsWith('with'), `Expected natural word boundary English title, got "${eng}"`);

  const home = makeTmpDir('sess-title-sw');
  let backgroundShortReqCount = 0;
  let mockSrv = null;
  let rt = null;
  try {
    mockSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (parsed.stream === false) {
          backgroundShortReqCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'UNEXPECTED_LLM_TITLE' } }] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: null }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 40, completion_tokens: 5 },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const port = mockSrv.address().port;

    rt = new LiteAgentRuntime({ homeDir: home });
    const prov = rt.addProvider({
      mode: 'custom',
      label: 'Mock',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai',
      apiKey: 'sk-mock',
      models: [
        { id: 'model-a', name: 'Model A' },
        { id: 'deepseek-v4', name: 'DeepSeek V4' },
      ],
    });
    const sess = rt.createSession({ workspacePath: home, reuseBlank: false });
    const sendWait = async (text, modelId) => {
      await rt.sendMessage({ sessionId: sess.id, text, providerId: prov.provider.id, modelId, reasoningEffort: 'low' });
      for (let i = 0; i < 80; i++) {
        if (!rt.hasActiveTasks()) break;
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    // Turn 1: blank first message -> immediate local title with ZERO background LLM title calls
    await sendWait('优化 index.html 的水面焦散参数。再检查样式', 'model-a');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(backgroundShortReqCount, 0, 'Must NEVER fire background LLM title summary request');
    assert.equal(rt.store.getMetadata(sess.id)?.title, '优化 index.html 的水面焦散参数'.slice(0, 18));
    assert.equal(rt.store.getEvents(sess.id).filter((e) => e.type === 'model/switch').length, 0);

    // Manual rename sets userRenamed=true and stays protected
    const renamed = rt.renameSession(sess.id, '自定义名称');
    assert.equal(renamed.userRenamed, true);

    // Turn 2 same model -> still 0 dividers; Turn 3 switched model -> exactly 1 divider strictly before user/message
    await sendWait('continue', 'model-a');
    assert.equal(rt.store.getMetadata(sess.id)?.title, '自定义名称');
    assert.equal(rt.store.getEvents(sess.id).filter((e) => e.type === 'model/switch').length, 0);
    await sendWait('switch now', 'deepseek-v4');

    const evs = rt.store.getEvents(sess.id);
    const swEvs = evs.filter((e) => e.type === 'model/switch');
    assert.equal(swEvs.length, 1);
    const swIdx = evs.findIndex((e) => e.id === swEvs[0].id);
    const t3UserIdx = evs.findIndex((e) => e.type === 'user/message' && e.payload?.text === 'switch now');
    assert.ok(swIdx > 0 && swIdx < t3UserIdx);
    assert.equal(
      rt.store.getSurface(sess.id).deriveMessages().some((m) => String(m.content).includes('DeepSeek V4')),
      false
    );
  } finally {
    if (rt) await rt.dispose();
    if (mockSrv) {
      mockSrv.closeAllConnections?.();
      await new Promise((r) => mockSrv.close(r));
    }
    cleanupTmpDir(home);
  }
});
