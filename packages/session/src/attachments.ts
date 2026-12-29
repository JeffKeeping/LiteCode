import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AttachmentMeta } from './types.js';

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/html': '.html',
  'application/json': '.json',
};

/**
 * Inspects leading file magic bytes to accurately identify image formats even when MIME/name is missing.
 */
export function detectExtensionFromMagicBytes(buf: Buffer): string {
  if (!buf || buf.length < 4) return '';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return '.webp';
  }
  // GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return '.gif';
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return '.bmp';
  }
  // SVG text signature
  const headText = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8').trimStart().toLowerCase();
  if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) {
    return '.svg';
  }
  return '';
}

/**
 * Resolves a safe canonical lowercase file extension from magic bytes, MIME type, or filename.
 */
export function detectAttachmentExtension(
  data: Buffer,
  mimeType?: string,
  fileName?: string,
  kind?: 'image' | 'video' | 'document'
): string {
  const fromMagic = detectExtensionFromMagicBytes(data);
  if (fromMagic) return fromMagic;

  const cleanMime = String(mimeType ?? '').split(';')[0]!.trim().toLowerCase();
  if (cleanMime && MIME_TO_EXT[cleanMime]) {
    return MIME_TO_EXT[cleanMime]!;
  }

  const rawExt = path.extname(String(fileName ?? '').trim()).toLowerCase();
  if (/^\.[a-z0-9]{1,10}$/.test(rawExt)) {
    return rawExt === '.jpeg' ? '.jpg' : rawExt;
  }

  if (kind === 'image') return '.png';
  return '';
}

/**
 * Round-38 Item 2: Backward-compatibility guard for historical extensionless attachments
 * stored under `.lite-agent/attachments/<shard>/<sha256>`.
 * Detects true image extension via Magic Bytes (default `.png`), creates/reuses a sibling
 * `<path><ext>` copy without breaking legacy JSONL references, and returns the OS-recognizable path.
 */
export function ensureFileWithExtension(targetPath: string, mimeHint?: string): string {
  const clean = String(targetPath ?? '').trim();
  if (!clean || !fs.existsSync(clean)) return clean;
  try {
    const stat = fs.statSync(clean);
    if (!stat.isFile()) return clean;
    if (path.extname(clean)) return clean;

    const fd = fs.openSync(clean, 'r');
    const head = Buffer.alloc(Math.min(stat.size, 256));
    try {
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }

    const fromMagic = detectExtensionFromMagicBytes(head);
    const cleanMime = String(mimeHint ?? '').split(';')[0]!.trim().toLowerCase();
    const fromMime = cleanMime ? (MIME_TO_EXT[cleanMime] ?? '') : '';
    const isUnderAttachments = /[\\/]attachments[\\/]/i.test(clean);
    const ext = fromMagic || fromMime || (isUnderAttachments ? '.png' : '');
    if (!ext) return clean;

    const withExt = `${clean}${ext}`;
    if (!fs.existsSync(withExt)) {
      fs.copyFileSync(clean, withExt);
    }
    return withExt;
  } catch {
    return clean;
  }
}

/**
 * Content-addressed attachment store: large multimodal attachments (images/binaries)
 * are stored once by SHA-256 hash WITH canonical file extension so OS Explorer/Photos
 * recognizes them natively, while keeping full backward compatibility with legacy hashes.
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
    const ext = detectAttachmentExtension(data, info.mimeType, info.name, info.kind);
    const subDir = path.join(this.rootDir, sha256.slice(0, 2));
    fs.mkdirSync(subDir, { recursive: true });
    const storedFileName = `${sha256}${ext}`;
    const filePath = path.join(subDir, storedFileName);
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
      relativePath: path.join(sha256.slice(0, 2), storedFileName),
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
    if (fs.existsSync(fullPath)) return fullPath;
    // Fallback check for legacy extensionless file if index was migrated
    const withoutExt = fullPath.replace(/\.[a-z0-9]{1,10}$/i, '');
    if (withoutExt !== fullPath && fs.existsSync(withoutExt)) return withoutExt;
    return undefined;
  }

  getMeta(id: string): AttachmentMeta | undefined {
    return this.metaMap.get(id);
  }

  readBytes(id: string): Buffer | undefined {
    const resolved = this.getFullPath(id);
    if (!resolved || !fs.existsSync(resolved)) return undefined;
    return fs.readFileSync(resolved);
  }

  readBase64(id: string): string | undefined {
    const buf = this.readBytes(id);
    return buf ? buf.toString('base64') : undefined;
  }
}
