import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BLOB_EXTERNALIZE_THRESHOLD = 8 * 1024; // 8 KB

export interface BlobRef {
  $blob: string;
  bytes: number;
  preview: string;
}

export function isBlobRef(val: unknown): val is BlobRef {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    typeof (val as BlobRef).$blob === 'string' &&
    /^[0-9a-f]{64}$/.test((val as BlobRef).$blob)
  );
}

/**
 * Round-28 (OpenCode-inspired Content-Addressed BlobStore):
 * Externalizes heavy strings (>8KB) and base64 image blobs out of JSONL session logs
 * into content-addressed files under `<dataDir>/blobs/<aa>/<sha256>`.
 * Keeps JSONL logs tiny (<1MB), eliminates duplicate storage, and hydrates transparently on demand.
 */
export class ContentAddressedBlobStore {
  private readonly blobsDir: string;

  constructor(dataDir: string) {
    this.blobsDir = path.join(dataDir, 'blobs');
    fs.mkdirSync(this.blobsDir, { recursive: true });
  }

  private getBlobPath(sha256: string): string {
    return path.join(this.blobsDir, sha256.slice(0, 2), sha256);
  }

  putText(text: string): BlobRef {
    const buf = Buffer.from(text, 'utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const filePath = this.getBlobPath(sha256);
    if (!fs.existsSync(filePath)) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      try {
        fs.renameSync(tmp, filePath);
      } catch {
        // Race with concurrent writer of identical content-addressed hash
        if (fs.existsSync(tmp)) {
          try {
            fs.unlinkSync(tmp);
          } catch {
            // ignore
          }
        }
      }
    }
    return {
      $blob: sha256,
      bytes: buf.byteLength,
      preview: text.slice(0, 240),
    };
  }

  getText(sha256: string): string | null {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const filePath = this.getBlobPath(sha256);
    if (!fs.existsSync(filePath)) return null;
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
  }

  has(sha256: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return false;
    return fs.existsSync(this.getBlobPath(sha256));
  }

  /**
   * Produces a lightweight disk-storable copy of an event payload by externalizing
   * heavyweight fields (>8KB strings & base64 blocks) to content-addressed blob refs.
   */
  externalizeEventPayload(
    eventType: string,
    payload: Record<string, unknown>
  ): Record<string, unknown> {
    if (!payload || typeof payload !== 'object') return payload;
    if (eventType !== 'tool/result' && eventType !== 'tool/call' && eventType !== 'diff/recorded') {
      return payload;
    }

    let changed = false;
    const next: Record<string, unknown> = { ...payload };

    // Externalize heavy string content on tool/result
    if (
      eventType === 'tool/result' &&
      typeof payload.content === 'string' &&
      payload.content.length > BLOB_EXTERNALIZE_THRESHOLD
    ) {
      next.content = this.putText(payload.content);
      changed = true;
    } else if (eventType === 'tool/result' && Array.isArray(payload.content)) {
      let arrChanged = false;
      const mapped = payload.content.map((block: any) => {
        if (!block || typeof block !== 'object') return block;
        if (
          (block.type === 'image' || block.type === 'video') &&
          typeof block.base64 === 'string' &&
          block.base64.length > BLOB_EXTERNALIZE_THRESHOLD
        ) {
          arrChanged = true;
          return { ...block, base64: this.putText(block.base64) };
        }
        if (
          block.type === 'text' &&
          typeof block.text === 'string' &&
          block.text.length > BLOB_EXTERNALIZE_THRESHOLD
        ) {
          arrChanged = true;
          return { ...block, text: this.putText(block.text) };
        }
        return block;
      });
      if (arrChanged) {
        next.content = mapped;
        changed = true;
      }
    }

    // Externalize heavy resultCard diff/stdout/content fields
    if (
      payload.resultCard &&
      typeof payload.resultCard === 'object' &&
      !Array.isArray(payload.resultCard)
    ) {
      const rc = payload.resultCard as Record<string, unknown>;
      let rcChanged = false;
      const nextRc: Record<string, unknown> = { ...rc };
      for (const field of ['before', 'after', 'content', 'stdout', 'stderr'] as const) {
        const val = rc[field];
        if (typeof val === 'string' && val.length > BLOB_EXTERNALIZE_THRESHOLD) {
          nextRc[field] = this.putText(val);
          rcChanged = true;
        }
      }
      if (rcChanged) {
        next.resultCard = nextRc;
        changed = true;
      }
    }

    // Externalize heavy tool/call string args (e.g., write_file content)
    if (
      eventType === 'tool/call' &&
      payload.args &&
      typeof payload.args === 'object' &&
      !Array.isArray(payload.args)
    ) {
      const rawArgs = payload.args as Record<string, unknown>;
      let argsChanged = false;
      const nextArgs: Record<string, unknown> = { ...rawArgs };
      for (const [k, v] of Object.entries(rawArgs)) {
        if (typeof v === 'string' && v.length > BLOB_EXTERNALIZE_THRESHOLD) {
          nextArgs[k] = this.putText(v);
          argsChanged = true;
        }
      }
      if (argsChanged) {
        next.args = nextArgs;
        changed = true;
      }
    }

    return changed ? next : payload;
  }

  /**
   * Transparently resolves any BlobRef back to its full UTF-8 string content.
   */
  resolveString(val: unknown): string {
    if (typeof val === 'string') return val;
    if (isBlobRef(val)) {
      return this.getText(val.$blob) ?? val.preview;
    }
    return '';
  }

  /**
   * Hydrates a persisted event's externalized blobs back into full in-memory strings
   * (used on demand by LLM SessionSurface and DiffInspectorDrawer hydration).
   */
  hydrateEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
    if (!payload || typeof payload !== 'object') return payload;
    let changed = false;
    const next: Record<string, unknown> = { ...payload };

    if (isBlobRef(payload.content)) {
      next.content = this.resolveString(payload.content);
      changed = true;
    } else if (Array.isArray(payload.content)) {
      let arrChanged = false;
      const mapped = payload.content.map((block: any) => {
        if (!block || typeof block !== 'object') return block;
        if (isBlobRef(block.base64)) {
          arrChanged = true;
          return { ...block, base64: this.resolveString(block.base64) };
        }
        if (isBlobRef(block.text)) {
          arrChanged = true;
          return { ...block, text: this.resolveString(block.text) };
        }
        return block;
      });
      if (arrChanged) {
        next.content = mapped;
        changed = true;
      }
    }

    if (
      payload.resultCard &&
      typeof payload.resultCard === 'object' &&
      !Array.isArray(payload.resultCard)
    ) {
      const rc = payload.resultCard as Record<string, unknown>;
      let rcChanged = false;
      const nextRc: Record<string, unknown> = { ...rc };
      for (const field of ['before', 'after', 'content', 'stdout', 'stderr'] as const) {
        if (isBlobRef(rc[field])) {
          nextRc[field] = this.resolveString(rc[field]);
          rcChanged = true;
        }
      }
      if (rcChanged) {
        next.resultCard = nextRc;
        changed = true;
      }
    }

    if (
      payload.args &&
      typeof payload.args === 'object' &&
      !Array.isArray(payload.args)
    ) {
      const rawArgs = payload.args as Record<string, unknown>;
      let argsChanged = false;
      const nextArgs: Record<string, unknown> = { ...rawArgs };
      for (const [k, v] of Object.entries(rawArgs)) {
        if (isBlobRef(v)) {
          nextArgs[k] = this.resolveString(v);
          argsChanged = true;
        }
      }
      if (argsChanged) {
        next.args = nextArgs;
        changed = true;
      }
    }

    return changed ? next : payload;
  }
}
