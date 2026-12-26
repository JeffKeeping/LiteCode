#!/usr/bin/env node
import { HostRpcServer } from './server.js';

const port = Number(process.env.LITE_AGENT_PORT ?? 17321);
const server = new HostRpcServer({ port });

server
  .start()
  .then((info) => {
    console.log(`[Lite Agent Host RPC] listening on ${info.wsUrl}`);
  })
  .catch((err) => {
    console.error('[Lite Agent Host RPC] failed to start:', err);
    process.exit(1);
  });

const shutdown = () => {
  void server.stop().then(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
