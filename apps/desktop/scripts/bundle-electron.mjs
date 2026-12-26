import esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Bundle Electron main process + all 13 @lite-agent/* packages + ws + yaml into a single CJS file
await esbuild.build({
  entryPoints: [path.join(desktopDir, 'electron', 'main.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: path.join(desktopDir, 'dist-electron', 'main.cjs'),
  external: ['electron', 'node:sqlite', 'bufferutil', 'utf-8-validate'],
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});

// Bundle preload script as self-contained CJS
await esbuild.build({
  entryPoints: [path.join(desktopDir, 'electron', 'preload.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: path.join(desktopDir, 'dist-electron', 'preload.cjs'),
  external: ['electron'],
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});

console.log('[Lite Agent] Bundled dist-electron/main.cjs and dist-electron/preload.cjs');
