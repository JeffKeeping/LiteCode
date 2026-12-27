import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AttachmentMeta } from './types.js';

/**
 * Content-addressed attachment store: large multimodal attachments (images/binaries)
 * are stored once by SHA-256 hash and referenced only by immutable ID + metadata in JSONL.
 */
export class ContentAddressedAttachmentStore {
  private readonly rootDir: string;
  private readonly metaIndexPath: string;
  private readonly metaMap = new Map<string, AttachmentMeta>();

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, 'attachments');
    this.metaIndexPath = path.join(this.rootDir, 'index.json');
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.loadIndex();
  }

  private loadIndex(): void {
    if (!fs.existsSync(this.metaIndexPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.metaIndexPath, 'utf8')) as AttachmentMeta[];
      for (const item of raw) {
        this.metaMap.set(item.id, item);
      }
    } catch {
      // Ignore corrupt index; rebuild on write
    }
  }

  private saveIndex(): void {
    const tmp = `${this.metaIndexPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(this.metaMap.values()), null, 2), 'utf8');
    fs.renameSync(tmp, this.metaIndexPath);
  }

  put(
    data: Buffer,
    info: {
      name: string;
      mimeType: string;
      width?: number;
      height?: number;
      kind?: 'image' | 'video' | 'document';
      localPath?: string;
    }
  ): AttachmentMeta {
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    const id = `att_${sha256.slice(0, 16)}`;
    const subDir = path.join(this.rootDir, sha256.slice(0, 2));
    fs.mkdirSync(subDir, { recursive: true });
    const filePath = path.join(subDir, sha256);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, data);
    }
    const meta: AttachmentMeta = {
      id,
      sha256,
      name: info.name,
      mimeType: info.mimeType,
      sizeBytes: data.byteLength,
      width: info.width,
      height: info.height,
      relativePath: path.join(sha256.slice(0, 2), sha256),
      kind: info.kind,
      localPath: info.localPath,
    };
    this.metaMap.set(id, meta);
    this.saveIndex();
    return meta;
  }

  getFullPath(id: string): string | undefined {
    const meta = this.metaMap.get(id);
    if (!meta) return undefined;
    if (meta.localPath && fs.existsSync(meta.localPath)) return meta.localPath;
    const fullPath = path.join(this.rootDir, meta.relativePath);
    return fs.existsSync(fullPath) ? fullPath : undefined;
  }

  getMeta(id: string): AttachmentMeta | undefined {
    return this.metaMap.get(id);
  }

  readBytes(id: string): Buffer | undefined {
    const meta = this.metaMap.get(id);
    if (!meta) return undefined;
    const fullPath = path.join(this.rootDir, meta.relativePath);
    if (!fs.existsSync(fullPath)) return undefined;
    return fs.readFileSync(fullPath);
  }

  readBase64(id: string): string | undefined {
    const buf = this.readBytes(id);
    return buf ? buf.toString('base64') : undefined;
  }
}
