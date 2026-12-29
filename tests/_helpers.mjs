import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTmpDir(prefix = 'lite-code-test') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

export function cleanupTmpDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 });
  } catch {
    // Windows background handles may release asynchronously
  }
}

let cachedEsbuild = null;

/**
 * Bundles a pure frontend TypeScript module in-memory via esbuild so core UI algorithms
 * can be unit-tested directly under Node without spinning up a browser.
 */
export async function loadTsModule(relPath) {
  if (!cachedEsbuild) {
    cachedEsbuild = await import('../apps/desktop/node_modules/esbuild/lib/main.js');
  }
  const absPath = path.resolve(process.cwd(), relPath);
  const bundled = cachedEsbuild.buildSync({
    entryPoints: [absPath],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
  });
  const mod = { exports: {} };
  new Function('module', 'exports', bundled.outputFiles[0].text)(mod, mod.exports);
  return mod.exports;
}
