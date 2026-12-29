import type { InputModality } from '../types';

export interface FetchedModelCandidate {
  id: string;
  name: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsVideo?: boolean;
}

export interface EditableModelRowLike {
  uid: string;
  id: string;
  name: string;
  contextWindowInput: string;
  isContextManuallyEdited?: boolean;
  maxOutputInput: string;
  inputModalities: InputModality[];
}

const STALE_LEGACY_CONTEXT_WINDOWS = new Set<number>([
  128_000,
  131_072,
  200_000,
  256_000,
  262_144,
]);

function parseContextWindowInput(raw: string): number {
  const clean = String(raw ?? '').trim().replace(/,/g, '').toUpperCase();
  if (!clean) return 0;
  const m = clean.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!m) {
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  const num = Number(m[1]);
  if (m[2] === 'M') return Math.round(num * 1_048_576);
  if (m[2] === 'K') return Math.round(num * 1024);
  return Math.round(num);
}

export interface SelectAllState {
  checked: boolean;
  indeterminate: boolean;
  visibleSelectedCount: number;
}

export function formatTokenCountCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '128000';
  if (n >= 1024 && n % 1024 === 0 && n <= 524_288) {
    return `${n / 1024}K`;
  }
  return String(n);
}

/**
 * Case-insensitive multi-keyword substring filter across model ID & display name.
 */
export function filterModelCandidates(
  models: readonly FetchedModelCandidate[],
  rawQuery: string
): FetchedModelCandidate[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return models as FetchedModelCandidate[];
  return models.filter((m) => {
    const hay = `${m.id} ${m.name ?? ''}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

/**
 * Computes checked / indeterminate state for the Select-All checkbox scoped strictly to `visibleIds`.
 */
export function computeSelectAllState(
  visibleIds: readonly string[],
  selectedIds: ReadonlySet<string>
): SelectAllState {
  if (visibleIds.length === 0) {
    return { checked: false, indeterminate: false, visibleSelectedCount: 0 };
  }
  let count = 0;
  for (const id of visibleIds) {
    if (selectedIds.has(id)) count += 1;
  }
  return {
    checked: count === visibleIds.length,
    indeterminate: count > 0 && count < visibleIds.length,
    visibleSelectedCount: count,
  };
}

/**
 * Toggles all currently visible models without discarding selections hidden by an active search filter.
 */
export function toggleSelectAllVisible(
  visibleIds: readonly string[],
  selectedIds: ReadonlySet<string>
): Set<string> {
  const next = new Set(selectedIds);
  const { checked } = computeSelectAllState(visibleIds, selectedIds);
  if (checked) {
    for (const id of visibleIds) {
      next.delete(id);
    }
  } else {
    for (const id of visibleIds) {
      next.add(id);
    }
  }
  return next;
}

/**
 * Round-29 + Round-36 Lossless Model Merge:
 * - Preserves existing custom display name, maxOutputTokens, modalities, and manually edited context windows.
 * - Auto-refreshes contextWindow for non-manually-edited existing models (`isContextManuallyEdited !== true`)
 *   when fresh upstream metadata or updated 1M fallback maps arrive on re-fetch.
 * - Removes existing models that appeared in the fetched list and were explicitly unchecked.
 * - Appends newly checked models with inferred default capabilities.
 * - Leaves offline/manually-added models not returned by the endpoint untouched.
 */
export function mergePickedModelRows<T extends EditableModelRowLike>(
  existingRows: readonly T[],
  fetchedModels: readonly FetchedModelCandidate[],
  selectedIds: ReadonlySet<string>
): EditableModelRowLike[] {
  const fetchedById = new Map<string, FetchedModelCandidate>();
  for (const m of fetchedModels) {
    fetchedById.set(m.id, m);
  }
  const kept: EditableModelRowLike[] = [];
  const keptIds = new Set<string>();

  for (const row of existingRows) {
    const cleanId = row.id.trim();
    if (!cleanId) continue;
    const fetched = fetchedById.get(cleanId);
    if (fetched && !selectedIds.has(cleanId)) {
      // Explicitly unchecked inside the picker -> remove
      continue;
    }
    if (
      fetched &&
      typeof fetched.contextWindow === 'number' &&
      Number.isFinite(fetched.contextWindow) &&
      fetched.contextWindow > 0 &&
      row.isContextManuallyEdited !== true
    ) {
      const existingVal = parseContextWindowInput(row.contextWindowInput);
      const shouldRefresh =
        row.isContextManuallyEdited === false ||
        existingVal <= 0 ||
        STALE_LEGACY_CONTEXT_WINDOWS.has(existingVal) ||
        fetched.contextWindow > existingVal;
      if (shouldRefresh) {
        kept.push({
          ...row,
          contextWindowInput: String(Math.round(fetched.contextWindow)),
          isContextManuallyEdited: false,
        });
        keptIds.add(cleanId);
        continue;
      }
    }
    kept.push(row);
    keptIds.add(cleanId);
  }

  let idx = 0;
  for (const m of fetchedModels) {
    if (!selectedIds.has(m.id) || keptIds.has(m.id)) continue;
    const modalities: InputModality[] = [
      'text',
      ...(m.supportsVision ? (['image'] as InputModality[]) : []),
      ...(m.supportsVideo ? (['video'] as InputModality[]) : []),
    ];
    kept.push({
      uid: `picked_${m.id}_${idx++}`,
      id: m.id,
      name: m.name || m.id,
      contextWindowInput: String(m.contextWindow ?? 262_144),
      isContextManuallyEdited: false,
      maxOutputInput: formatTokenCountCompact(m.maxOutputTokens ?? 65_536),
      inputModalities: modalities,
    });
    keptIds.add(m.id);
  }

  return kept;
}

/**
 * Lossless merge for comma-separated model IDs (used in the "Add Provider" panel).
 */
export function mergePickedModelIdList(
  existingIds: readonly string[],
  fetchedModels: readonly FetchedModelCandidate[],
  selectedIds: ReadonlySet<string>
): string[] {
  const fetchedIdSet = new Set(fetchedModels.map((m) => m.id));
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of existingIds) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    if (fetchedIdSet.has(clean) && !selectedIds.has(clean)) continue;
    out.push(clean);
    seen.add(clean);
  }

  for (const m of fetchedModels) {
    if (!selectedIds.has(m.id) || seen.has(m.id)) continue;
    out.push(m.id);
    seen.add(m.id);
  }

  return out;
}
