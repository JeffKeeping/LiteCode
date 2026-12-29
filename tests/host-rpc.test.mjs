import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { validateWebhookUrlSsrf } from '../packages/hooks/dist/index.js';
import { HostRpcServer, LiteAgentRuntime } from '../packages/host-rpc/dist/index.js';
import { cleanupTmpDir, makeTmpDir } from './_helpers.mjs';

test('Host WebSocket RPC server: cold boot <150ms, optimistic settings lock, 75-model probe, workspace mount & SSRF guard', async () => {
  const home = makeTmpDir('rpc-home');
  const wsDir = makeTmpDir('rpc-ws');
  let mockModelSrv = null;
  let rpcSrv = null;
  let client = null;
  try {
    let lastAuth = '';
    const seventyFive = Array.from({ length: 75 }, (_, i) => ({
      id: i === 0 ? 'deepseek-v4.1-flash-fast' : `model-entry-${i}`,
      context_length: i === 0 ? 1_000_000 : 128_000,
    }));
    mockModelSrv = http.createServer((req, res) => {
      lastAuth = String(req.headers.authorization ?? '');
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: seventyFive }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockModelSrv.listen(0, '127.0.0.1', r));
    const modelPort = mockModelSrv.address().port;

    const rt = new LiteAgentRuntime({ homeDir: home });
    rpcSrv = new HostRpcServer({ runtime: rt, port: 0 });
    const { port } = await rpcSrv.start();

    client = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((res, rej) => {
      client.addEventListener('open', res, { once: true });
      client.addEventListener('error', rej, { once: true });
    });
    const call = (method, params = {}) =>
      new Promise((res, rej) => {
        const id = `r_${Math.random().toString(36).slice(2)}`;
        const onMsg = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === id) {
            client.removeEventListener('message', onMsg);
            msg.ok ? res(msg.result) : rej(new Error(msg.error));
          }
        };
        client.addEventListener('message', onMsg);
        client.send(JSON.stringify({ id, method, params }));
      });

    // 1) Cold bootstrap latency & version format
    const t0 = performance.now();
    const boot = await call('app.bootstrap');
    const bootMs = performance.now() - t0;
    assert.ok(bootMs < 150, `Cold bootstrap must be fast, got ${bootMs.toFixed(1)}ms`);
    assert.match(boot.version, /^\d+\.\d+\.\d+$/);

    // 2) Optimistic revision locking on settings.patch
    const patched = await call('settings.patch', {
      expectedRevision: boot.settingsRevision,
      patch: { appearance: { ...boot.settings.appearance, theme: 'dark' } },
    });
    assert.equal(patched.settings.appearance.theme, 'dark');
    await assert.rejects(() =>
      call('settings.patch', {
        expectedRevision: boot.settingsRevision,
        patch: { appearance: { ...boot.settings.appearance, theme: 'light' } },
      })
    );

    // 3) Untruncated 75-model probe with stored API key resolution + setModelContextWindow RPC
    const added = await call('providers.add', {
      mode: 'custom',
      label: '75-Model Mock',
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      protocol: 'openai',
      apiKey: 'sk-rpc-secret',
      models: [{ id: 'deepseek-v4.1-flash-fast' }],
    });
    const probed = await call('providers.probe', {
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      protocol: 'openai',
      providerId: added.provider.id,
    });
    assert.equal(lastAuth, 'Bearer sk-rpc-secret');
    assert.equal(probed.models.length, 75, 'Must never truncate fetched models');

    const ctxRes = await call('providers.setModelContextWindow', {
      providerId: added.provider.id,
      modelId: 'deepseek-v4.1-flash-fast',
      contextWindow: 600_000,
    });
    assert.equal(ctxRes.contextWindow, 600_000);
    assert.equal(ctxRes.maxContextWindow, 1_000_000);

    // 4) Workspace mount & usage analytics RPC
    const mounted = await call('workspace.mount', { workspacePath: wsDir });
    assert.equal(mounted.workspacePath, wsDir);
    const analytics = await call('analytics.getSummary');
    assert.ok(Array.isArray(analytics.dailySeries) && analytics.dailySeries.length === 180);

    // 5) Webhook SSRF guard rejects loopback / private ranges
    assert.equal((await validateWebhookUrlSsrf('http://127.0.0.1:8080/hook')).ok, false);
    assert.equal((await validateWebhookUrlSsrf('http://169.254.169.254/latest/meta-data')).ok, false);
  } finally {
    if (client && client.readyState === WebSocket.OPEN) client.close();
    if (rpcSrv) await rpcSrv.stop();
    if (mockModelSrv) {
      mockModelSrv.closeAllConnections?.();
      await new Promise((r) => mockModelSrv.close(r));
    }
    cleanupTmpDir(home);
    cleanupTmpDir(wsDir);
  }
});
