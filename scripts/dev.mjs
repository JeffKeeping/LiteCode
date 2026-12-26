import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const pnpmCmd = isWin ? 'pnpm.cmd' : 'pnpm';

console.log('[Lite Agent] Starting Host RPC server + Desktop UI...');

const hostProc = spawn(pnpmCmd, ['--filter', '@lite-agent/host-rpc', 'dev'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: isWin,
});

const uiProc = spawn(pnpmCmd, ['--filter', '@lite-agent/desktop', 'dev'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: isWin,
});

const shutdown = () => {
  hostProc.kill('SIGTERM');
  uiProc.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
