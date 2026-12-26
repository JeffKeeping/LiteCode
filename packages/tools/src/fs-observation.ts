import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { LitePlugin } from '@lite-agent/kernel';

export interface FileObservation {
  canonicalPath: string;
  sha256: string;
  mtimeMs: number;
  observedAt: number;
}

export function hashFileContent(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Pure event-layer filesystem protection (fs-observation-policy):
 * Enforces read-before-edit and CAS version atomic writes (createIfAbsent / replaceIfVersion)
 * without polluting low-level fs implementations.
 */
export class FsObservationGuard {
  private readonly observed = new Map<string, Map<string, FileObservation>>();

  private keyForPath(filePath: string): string {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  recordObserved(sessionId: string, filePath: string, content: string, mtimeMs: number): FileObservation {
    let map = this.observed.get(sessionId);
    if (!map) {
      map = new Map();
      this.observed.set(sessionId, map);
    }
    const key = this.keyForPath(filePath);
    const obs: FileObservation = {
      canonicalPath: path.resolve(filePath),
      sha256: hashFileContent(content),
      mtimeMs,
      observedAt: Date.now(),
    };
    map.set(key, obs);
    return obs;
  }

  getObservation(sessionId: string, filePath: string): FileObservation | undefined {
    return this.observed.get(sessionId)?.get(this.keyForPath(filePath));
  }

  /**
   * Enforces read-before-edit and verifies file was not externally modified since observation.
   */
  verifyEditIntent(sessionId: string, filePath: string): { ok: true; obs: FileObservation } | { ok: false; error: string } {
    const obs = this.getObservation(sessionId, filePath);
    if (!obs) {
      return {
        ok: false,
        error: `Read-before-edit violation: "${filePath}" must be read via read_file before editing.`,
      };
    }
    if (!fs.existsSync(obs.canonicalPath)) {
      return { ok: false, error: `CAS conflict: "${filePath}" no longer exists on disk.` };
    }
    const currentContent = fs.readFileSync(obs.canonicalPath, 'utf8');
    const currentHash = hashFileContent(currentContent);
    if (currentHash !== obs.sha256) {
      return {
        ok: false,
        error: `CAS version conflict: "${filePath}" was modified externally after last read. Re-read before editing.`,
      };
    }
    return { ok: true, obs };
  }

  /**
   * Atomic createIfAbsent or replaceIfVersion write with CAS check.
   */
  verifyWriteIntent(
    sessionId: string,
    filePath: string,
    overwrite: boolean
  ): { ok: true } | { ok: false; error: string } {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) {
      return { ok: true }; // createIfAbsent
    }
    if (!overwrite) {
      return { ok: false, error: `File "${filePath}" already exists and overwrite is false.` };
    }
    // Overwriting an existing file requires prior observation + matching version
    const check = this.verifyEditIntent(sessionId, abs);
    if (!check.ok) return check;
    return { ok: true };
  }
}

export const fsObservationPolicyPlugin: LitePlugin<{ guard: FsObservationGuard }> = {
  name: 'fs-observation-policy',
  apply(ctx, config) {
    const { guard } = config;
    ctx.on('fs/observed', (ev: { sessionId: string; path: string; content: string; mtimeMs: number }) => {
      guard.recordObserved(ev.sessionId, ev.path, ev.content, ev.mtimeMs);
    });
    ctx.onBail('fs/edit-intent', (ev: { sessionId: string; path: string }) => {
      const check = guard.verifyEditIntent(ev.sessionId, ev.path);
      return check.ok ? undefined : check;
    });
    ctx.onBail('fs/write-intent', (ev: { sessionId: string; path: string; overwrite: boolean }) => {
      const check = guard.verifyWriteIntent(ev.sessionId, ev.path, ev.overwrite);
      return check.ok ? undefined : check;
    });
  },
};
