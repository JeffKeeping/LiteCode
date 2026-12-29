import assert from 'node:assert/strict';
import test from 'node:test';

import { compareSemver, selectPlatformReleaseAsset } from '../packages/host-rpc/dist/index.js';
import { loadTsModule } from './_helpers.mjs';

test('Dynamic context window presets, ceiling enforcement & side-card anti-overflow flip', async () => {
  const {
    buildContextWindowPresets,
    formatCompactContextWindow,
    computeCascadingSideCardPosition,
  } = await loadTsModule('apps/desktop/src/utils/contextWindowPresets.ts');

  assert.equal(formatCompactContextWindow(1_048_576), '1M');
  assert.equal(formatCompactContextWindow(131_072), '128K');
  assert.deepEqual(buildContextWindowPresets(1_048_576, 1_048_576).map((p) => p.label), ['300K', '600K', '1M']);
  assert.deepEqual(buildContextWindowPresets(262_144, 262_144).map((p) => p.label), ['128K', '262K']);
  assert.deepEqual(buildContextWindowPresets(200_000, 200_000).map((p) => p.label), ['128K', '200K']);
  assert.deepEqual(buildContextWindowPresets(131_072, 131_072).map((p) => p.label), ['64K', '128K']);

  const flipped = computeCascadingSideCardPosition({
    anchorRect: { left: 820, right: 1080, top: 480, bottom: 740, width: 260, height: 260 },
    preferredTop: 520,
    cardWidth: 244,
    cardHeight: 204,
    viewportWidth: 1120,
    viewportHeight: 800,
    preferredSide: 'right',
    gap: 8,
    padding: 12,
  });
  assert.equal(flipped.side, 'left');
  assert.equal(flipped.left, 568);
});

test('Portaled popover split-pane anti-clipping shift & vertical flip', async () => {
  const { computeClampedPopoverPosition } = await loadTsModule('apps/desktop/src/utils/popoverPosition.ts');

  const shifted = computeClampedPopoverPosition({
    anchorRect: { left: 270, right: 320, top: 720, bottom: 748, width: 50, height: 28 },
    popoverWidth: 264,
    popoverHeight: 228,
    viewportWidth: 1120,
    viewportHeight: 800,
    boundaryLeft: 250,
    align: 'center',
    gap: 10,
    padding: 12,
  });
  assert.equal(shifted.placement, 'top');
  assert.equal(shifted.left, 262);

  const flipped = computeClampedPopoverPosition({
    anchorRect: { left: 400, right: 452, top: 80, bottom: 108, width: 52, height: 28 },
    popoverWidth: 264,
    popoverHeight: 228,
    viewportWidth: 1200,
    viewportHeight: 800,
    boundaryLeft: 250,
    align: 'center',
    gap: 10,
    padding: 12,
  });
  assert.equal(flipped.placement, 'bottom');
  assert.equal(flipped.top, 118);
});

test('Model picker select-all/indeterminate, lossless merge & manual-edit context preservation', async () => {
  const {
    computeSelectAllState,
    toggleSelectAllVisible,
    mergePickedModelRows,
  } = await loadTsModule('apps/desktop/src/utils/modelPickerMerge.ts');

  const st = computeSelectAllState(['a', 'b', 'c'], new Set(['a']));
  assert.equal(st.checked, false);
  assert.equal(st.indeterminate, true);

  const allOn = toggleSelectAllVisible(['a', 'b'], new Set(['z']));
  assert.equal(allOn.has('z'), true);
  assert.equal(allOn.has('a') && allOn.has('b'), true);

  const merged = mergePickedModelRows(
    [
      { uid: '1', id: 'qwen3.5-plus', name: 'Qwen', contextWindowInput: '262144', isContextManuallyEdited: false, maxOutputInput: '64K', inputModalities: ['text'] },
      { uid: '2', id: 'claude-opus-4-6', name: 'Custom Opus', contextWindowInput: '180000', isContextManuallyEdited: true, maxOutputInput: '32K', inputModalities: ['text', 'image'] },
      { uid: '3', id: 'removed-model', name: 'Drop', contextWindowInput: '128000', maxOutputInput: '8K', inputModalities: ['text'] },
    ],
    [
      { id: 'qwen3.5-plus', name: 'qwen3.5-plus', contextWindow: 1_000_000, maxOutputTokens: 65_536 },
      { id: 'claude-opus-4-6', name: 'claude-opus-4-6', contextWindow: 1_000_000, maxOutputTokens: 64_000 },
      { id: 'removed-model', name: 'removed-model', contextWindow: 128_000, maxOutputTokens: 8_192 },
    ],
    new Set(['qwen3.5-plus', 'claude-opus-4-6'])
  );
  assert.equal(merged.find((r) => r.id === 'qwen3.5-plus')?.contextWindowInput, '1000000');
  assert.equal(merged.find((r) => r.id === 'claude-opus-4-6')?.contextWindowInput, '180000');
  assert.equal(merged.some((r) => r.id === 'removed-model'), false);
});

test('Scroll lock FSM & GitHub release SemVer asset selection', async () => {
  const { PINNED_STATE, transitionScrollLock, canAutoPinScroll } = await loadTsModule(
    'apps/desktop/src/utils/scrollLockMachine.ts'
  );
  const up = transitionScrollLock(PINNED_STATE, { type: 'wheel.up', now: 1000, hasOverflow: true });
  assert.equal(up.state.mode, 'detached');
  assert.equal(canAutoPinScroll(up.state, 1100), false);

  assert.equal(compareSemver('0.4.9', '0.4.8') > 0, true);
  const asset = selectPlatformReleaseAsset(
    [
      { name: 'Lite-Code-Portable-0.4.9.exe', browser_download_url: 'https://example.com/portable.exe', size: 100 },
      { name: 'Lite-Code-Setup-0.4.9.exe', browser_download_url: 'https://example.com/setup.exe', size: 100 },
    ],
    false,
    'win32'
  );
  assert.equal(asset?.name, 'Lite-Code-Setup-0.4.9.exe');
});
