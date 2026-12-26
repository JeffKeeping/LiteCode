import fs from 'node:fs';
import path from 'node:path';
import type { EscalationRequest, SandboxMode } from './types.js';
import { WIDER_MODES } from './types.js';

export function sandboxModeRank(mode: SandboxMode): number {
  return WIDER_MODES.indexOf(mode);
}

/**
 * Validates permission escalation strictly along WIDER_MODES:
 * read-only -> workspace-write -> danger-full-access,
 * requiring paired sandbox_permissions and non-empty justification.
 */
export function validateEscalation(
  currentMode: SandboxMode,
  escalation?: Partial<EscalationRequest>
): { ok: boolean; reason?: string; requiresApproval: boolean } {
  if (!escalation || !escalation.sandbox_permissions) {
    return { ok: true, requiresApproval: false };
  }
  const requested = escalation.sandbox_permissions;
  if (!WIDER_MODES.includes(requested)) {
    return { ok: false, reason: `Invalid sandbox_permissions mode: "${String(requested)}"`, requiresApproval: false };
  }
  if (!escalation.justification || escalation.justification.trim().length < 6) {
    return {
      ok: false,
      reason: 'Escalation requires paired sandbox_permissions and a non-empty justification (>= 6 chars)',
      requiresApproval: false,
    };
  }
  const currentRank = sandboxModeRank(currentMode);
  const requestedRank = sandboxModeRank(requested);
  if (requestedRank <= currentRank) {
    return { ok: true, requiresApproval: false };
  }
  return { ok: true, requiresApproval: true };
}

/**
 * Resolves real path (checking parent dir if target does not yet exist) to prevent symlink escapes.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    try {
      return path.join(fs.realpathSync(parent), path.basename(abs));
    } catch {
      return abs;
    }
  }
}

export function isPathWithinRoots(targetPath: string, allowedRoots: string[]): boolean {
  const canonicalTarget = normalizeForCompare(resolveCanonicalPath(targetPath));
  for (const root of allowedRoots) {
    if (!root) continue;
    const canonicalRoot = normalizeForCompare(resolveCanonicalPath(root));
    if (
      canonicalTarget === canonicalRoot ||
      canonicalTarget.startsWith(canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeForCompare(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}
