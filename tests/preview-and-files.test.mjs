import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createKernel } from '../packages/kernel/dist/index.js';
import { PermissionEngine } from '../packages/permissions/dist/index.js';
import {
  ContentAddressedAttachmentStore,
  detectAttachmentExtension,
  ensureFileWithExtension,
} from '../packages/session/dist/index.js';
import {
  createBuiltinTools,
  FsObservationGuard,
  fsObservationPolicyPlugin,
  ToolPipeline,
  ToolRegistry,
} from '../packages/tools/dist/index.js';
import { LiteAgentRuntime } from '../packages/host-rpc/dist/index.js';
import { cleanupTmpDir, loadTsModule, makeTmpDir } from './_helpers.mjs';

test('Myers unified diff: CRLF normalization, >120KB large file exact +2 -3 (no +1437 explosion) & backend/frontend parity', async () => {
  const { computeUnifiedDiff, countUnifiedDiffLines } = await loadTsModule(
    'apps/desktop/src/utils/unifiedDiff.ts'
  );

  // 1) Mixed CRLF vs LF identical content -> 0 added, 0 removed
  const lf = 'line1\nline2\nline3\n';
  const crlf = 'line1\r\nline2\r\nline3\r\n';
  assert.deepEqual(countUnifiedDiffLines(crlf, lf), { added: 0, removed: 0 });

  // 2) >140KB 2,316-line HTML file with Windows CRLF and a small +2 -3 edit at line 879
  const lines = [];
  for (let i = 1; i <= 2316; i++) {
    lines.push(`  <div class="node-${i}">shader_uniform_buffer_padding_entry_value_${i}</div>`);
  }
  const beforeLarge = lines.join('\r\n');
  assert.ok(beforeLarge.length > 140_000, 'Fixture must exceed legacy 120KB slice limit');

  const editedLines = lines.slice();
  editedLines.splice(
    878,
    3,
    '  <div class="node-879-updated">patched_alpha</div>',
    '  <div class="node-880-updated">patched_beta</div>'
  );
  const afterLarge = editedLines.join('\n');

  const counts = countUnifiedDiffLines(beforeLarge, afterLarge);
  assert.deepEqual(counts, { added: 2, removed: 3 }, 'Must report exact +2 -3 without +1437 -1437 explosion');

  // 3) Distant multi-hunk edits in a 2,500-line file (edit at line 100 AND line 2400 -> m*n > 5M)
  const big2 = Array.from({ length: 2500 }, (_, i) => `const row_${i} = ${i};`);
  const big2After = big2.slice();
  big2After[100] = 'const row_100 = 9999;';
  big2After[2400] = 'const row_2400 = 8888;';
  assert.deepEqual(countUnifiedDiffLines(big2.join('\n'), big2After.join('\n')), {
    added: 2,
    removed: 2,
  });

  // 4) Single Source of Truth parity between backend `edit_file` resultCard and frontend `computeUnifiedDiff`
  const ws = makeTmpDir('diff-sot');
  try {
    const htmlPath = path.join(ws, 'index.html');
    fs.writeFileSync(htmlPath, beforeLarge, 'utf8');

    const kernel = createKernel({ scopeId: 'diff-sot' });
    const guard = new FsObservationGuard();
    await kernel.use(fsObservationPolicyPlugin, { guard });
    const registry = new ToolRegistry();
    for (const tool of createBuiltinTools()) registry.register(tool);
    const permissions = new PermissionEngine();
    permissions.applyPreset('s1', 'full');
    const pipeline = new ToolPipeline({ kernel, registry, permissions });

    const ctx = {
      sessionId: 's1',
      workspacePath: ws,
      sessionTempDir: ws,
      sandboxMode: 'danger-full-access',
      signal: new AbortController().signal,
      env: {},
      kernel,
      toolCallId: 'c_read',
    };
    await pipeline.execute({ toolName: 'read_file', rawArgs: { path: 'index.html' }, ctx });

    const targetBlock = [lines[878], lines[879], lines[880]].join('\r\n');
    const replacementBlock = [
      '  <div class="node-879-updated">patched_alpha</div>',
      '  <div class="node-880-updated">patched_beta</div>',
    ].join('\r\n');

    const editRes = await pipeline.execute({
      toolName: 'edit_file',
      rawArgs: { path: 'index.html', target: targetBlock, replacement: replacementBlock },
      ctx: { ...ctx, toolCallId: 'c_edit' },
    });
    assert.equal(editRes.ok, true, editRes.error ?? 'edit_file should succeed');
    assert.equal(editRes.resultCard.addedLines, 2);
    assert.equal(editRes.resultCard.removedLines, 3);

    const uiLines = computeUnifiedDiff(editRes.resultCard.before, editRes.resultCard.after);
    const uiAdded = uiLines.filter((l) => l.kind === 'add').length;
    const uiRemoved = uiLines.filter((l) => l.kind === 'del').length;
    assert.equal(uiAdded, 2, 'DiffInspectorDrawer must render exact 2 added lines on >140KB file');
    assert.equal(uiRemoved, 3, 'DiffInspectorDrawer must render exact 3 removed lines on >140KB file');
  } finally {
    cleanupTmpDir(ws);
  }
});

test('Pointer-centered image wheel zoom/pan & attachment magic-byte extension persistence', async () => {
  const {
    stepZoomScale,
    computePointerCenteredZoom,
    clampContextMenuPosition,
    MIN_IMAGE_SCALE,
    MAX_IMAGE_SCALE,
  } = await loadTsModule('apps/desktop/src/utils/imageTransform.ts');

  assert.equal(MIN_IMAGE_SCALE, 0.25);
  assert.equal(MAX_IMAGE_SCALE, 5.0);
  assert.ok(stepZoomScale(1, -120) > 1.1 && stepZoomScale(1, -120) < 1.2);
  assert.equal(stepZoomScale(5, -120), 5);
  assert.equal(stepZoomScale(0.25, 120), 0.25);

  const zoomed = computePointerCenteredZoom({
    scale: 1,
    tx: 0,
    ty: 0,
    nextScale: 2,
    pointerOffsetX: 100,
    pointerOffsetY: -50,
  });
  assert.equal(zoomed.scale, 2);
  assert.equal(zoomed.tx, -100);
  assert.equal(zoomed.ty, 50);

  const clamped = clampContextMenuPosition({
    x: 1180,
    y: 780,
    menuWidth: 196,
    menuHeight: 256,
    viewportWidth: 1200,
    viewportHeight: 800,
    padding: 12,
  });
  assert.equal(clamped.left, 992);
  assert.equal(clamped.top, 532);

  // Attachment store magic-byte extensions + legacy extensionless repair + file.stat/preview
  const tmp = makeTmpDir('att-ext');
  const rt = new LiteAgentRuntime({ homeDir: tmp });
  try {
    const store = new ContentAddressedAttachmentStore(tmp);
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const webpBuf = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');

    assert.equal(detectAttachmentExtension(pngBuf, '', 'blob'), '.png');
    assert.equal(detectAttachmentExtension(jpgBuf, '', 'blob'), '.jpg');
    assert.equal(detectAttachmentExtension(webpBuf, '', 'blob'), '.webp');

    const storedPng = store.put(pngBuf, { name: 'shot', mimeType: 'image/png', kind: 'image' });
    assert.ok(storedPng.relativePath.endsWith('.png'));
    assert.ok(store.getFullPath(storedPng.id)?.endsWith('.png'));

    const legacyDir = path.join(tmp, 'attachments', 'ab');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyPath = path.join(legacyDir, 'deadbeef00112233');
    fs.writeFileSync(legacyPath, pngBuf);
    const fixed = ensureFileWithExtension(legacyPath);
    assert.equal(fixed, `${legacyPath}.png`);
    assert.equal(fs.existsSync(fixed), true);
    assert.equal(fs.existsSync(legacyPath), true);

    const stat = rt.statFile({ filePath: legacyPath });
    assert.equal(stat.exists, true);
    assert.equal(stat.resolvedPath, `${legacyPath}.png`);
    assert.equal(stat.isImage, true);
  } finally {
    await rt.dispose();
    cleanupTmpDir(tmp);
  }
});

test('UI contracts: single-column Diff gutter, relative Markdown file capsules, tech-blue draggable chips & workspace inheritance', async () => {
  const { tokenizeInlineMarkdown } = await loadTsModule(
    'apps/desktop/src/components/markdownParser.ts'
  );
  // Relative Markdown links must tokenize as links (never bare `[index.html](index.html)` text)
  const relTokens = tokenizeInlineMarkdown(
    '核心入口 [index.html](index.html) 与样式 [`assets/base.css`](./assets/base.css) 及外链 [docs](https://example.com)'
  );
  const linkTokens = relTokens.filter((t) => t.type === 'link');
  assert.equal(linkTokens.length, 3);
  assert.deepEqual(
    linkTokens.map((t) => ({ label: t.label, href: t.href })),
    [
      { label: 'index.html', href: 'index.html' },
      { label: 'assets/base.css', href: './assets/base.css' },
      { label: 'docs', href: 'https://example.com' },
    ]
  );

  const diffSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/DiffInspectorDrawer.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/App.tsx'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/Sidebar.tsx'), 'utf8');
  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/PromptComposer.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/styles.css'), 'utf8');
  const ctxMenuSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/FileContextMenu.tsx'), 'utf8');
  const timelineSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/ExecutionTimeline.tsx'), 'utf8');
  const markdownSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/MarkdownRenderer.tsx'), 'utf8');
  const changedSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/desktop/src/components/ChangedFilesSummaryCard.tsx'), 'utf8');

  // Single-column gutter (zero duplicate old+new gutter columns)
  assert.match(diffSrc, /className="diff-ln single"/);
  assert.equal(/className="diff-ln old"/.test(diffSrc), false);
  assert.equal(/className="diff-ln new"/.test(diffSrc), false);

  // P0 Diff white-screen guards
  assert.match(appSrc, /diffRequestSeqRef/);
  assert.match(appSrc, /fallbackToFullSource/);
  assert.match(diffSrc, /diff-skeleton-wrap/);
  assert.match(diffSrc, /diffFallbackFullSource/);

  // Relative Markdown file links render via resolveLocalMarkdownLinkPath into inline-file-link capsules
  assert.match(markdownSrc, /resolveLocalMarkdownLinkPath/);

  // Unified tech-blue inline file chips (#2563eb / #60a5fa) & drag-and-drop reorder
  assert.match(cssSrc, /\.inline-doc-token\s*\{[\s\S]*?color:\s*#2563eb/i);
  assert.match(cssSrc, /\[data-theme="dark"\]\s*\.inline-doc-token\s*\{[\s\S]*?color:\s*#60a5fa/i);
  assert.match(composerSrc, /span\.draggable\s*=\s*true/);
  assert.match(composerSrc, /editor-drop-caret/);
  assert.match(composerSrc, /handleEditorDrop/);

  // Sidebar "+ 新建任务" inherits selected workspace folder (never hardcoded onNewTask(null))
  assert.equal(/onNewTask\(null\)/.test(sidebarSrc), false);
  assert.match(sidebarSrc, /selectedWorkspacePath/);
  assert.match(appSrc, /selectedWorkspacePath/);

  // 7-item context menu & zero native title= hover tooltips on file/timeline links
  for (const key of [
    'ctxOpenInSidebar',
    'ctxOpenInModal',
    'ctxShowInFolder',
    'ctxOpenWithDefaultApp',
    'ctxCopyFilePath',
    'ctxSaveAs',
    'ctxAddToChat',
  ]) {
    assert.ok(ctxMenuSrc.includes(key));
  }
  assert.equal(/\btitle=/.test(timelineSrc), false);
  assert.equal(/\btitle=/.test(markdownSrc), false);
  assert.equal(/\btitle=/.test(changedSrc), false);

  // Round-43 contracts: simplified delete confirmation modal (no internal file list),
  // pure code preview single-column line numbers + shared syntax highlighting + #L range parsing
  assert.equal(/affected-files-box/.test(appSrc), false, 'Delete confirmation modal must not expose internal file list');
  assert.equal(/session\.deleteImpact/.test(appSrc), false, 'Delete dialog must open cleanly without file impact list');

  const inspectorSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/desktop/src/components/InspectorPane.tsx'),
    'utf8'
  );
  assert.match(inspectorSrc, /tokenizeCodeLine/);
  assert.match(inspectorSrc, /className="diff-ln single"/);
  assert.match(inspectorSrc, /line-range-focus/);

  const { tokenizeCodeLine, parseFilePathLineRange, detectCodeLanguage } = await loadTsModule(
    'apps/desktop/src/utils/syntaxHighlight.ts'
  );
  assert.equal(detectCodeLanguage('app.mjs'), 'js');
  assert.equal(detectCodeLanguage('styles.css'), 'css');
  assert.equal(detectCodeLanguage('index.html'), 'html');
  assert.equal(detectCodeLanguage('package.json'), 'json');
  assert.equal(detectCodeLanguage('main.py'), 'python');

  const jsTokens = tokenizeCodeLine('const count = 42; // total', 'app.js');
  assert.equal(jsTokens.some((t) => t.kind === 'kw' && t.text === 'const'), true);
  assert.equal(jsTokens.some((t) => t.kind === 'num' && t.text === '42'), true);
  assert.equal(jsTokens.some((t) => t.kind === 'comment'), true);

  const jsonTokens = tokenizeCodeLine('  "version": "0.5.3",', 'package.json');
  assert.equal(jsonTokens.some((t) => t.kind === 'prop' && t.text === '"version"'), true);
  assert.equal(jsonTokens.some((t) => t.kind === 'str' && t.text === '"0.5.3"'), true);

  assert.deepEqual(parseFilePathLineRange('src/app.js#L18-34'), {
    filePath: 'src/app.js',
    lineRange: { startLine: 18, endLine: 34 },
  });
  assert.deepEqual(parseFilePathLineRange('C:\\proj\\index.html#L10-L22'), {
    filePath: 'C:\\proj\\index.html',
    lineRange: { startLine: 10, endLine: 22 },
  });
  assert.deepEqual(parseFilePathLineRange('C:\\proj\\index.html'), {
    filePath: 'C:\\proj\\index.html',
  });
});
