import type { ContentBlock, LlmMessage } from './types.js';

export interface ImageBudgetConfig {
  maxTotalBytes: number;      // Default 128 MiB
  maxImageCount: number;      // Default 600
  quantumEvictBytes: number;  // Default 64 MiB
  quantumEvictCount: number;  // Default 20
  inlineFallbackBytes: number;// Default 20 MiB
  pixelBudget: number;        // Default 640_000 pixels
  filesApiTtlMs: number;      // Default 7 days
}

export const DEFAULT_IMAGE_BUDGET: ImageBudgetConfig = {
  maxTotalBytes: 128 * 1024 * 1024,
  maxImageCount: 600,
  quantumEvictBytes: 64 * 1024 * 1024,
  quantumEvictCount: 20,
  inlineFallbackBytes: 20 * 1024 * 1024,
  pixelBudget: 640_000,
  filesApiTtlMs: 7 * 24 * 60 * 60 * 1000,
};

interface CachedUpload {
  fileId: string;
  uploadedAt: number;
}

/**
 * High-water quantum image eviction manager.
 * Evicts oldest prefix images in stable batches (quantum step) to avoid invalidating
 * the entire prompt KV Cache whenever a single new image arrives.
 */
export class ImageHighWaterManager {
  private readonly cfg: ImageBudgetConfig;
  private readonly uploadCache = new Map<string, CachedUpload>();

  constructor(config: Partial<ImageBudgetConfig> = {}) {
    this.cfg = { ...DEFAULT_IMAGE_BUDGET, ...config };
  }

  getCachedFileId(attachmentId: string): string | undefined {
    const entry = this.uploadCache.get(attachmentId);
    if (!entry) return undefined;
    if (Date.now() - entry.uploadedAt > this.cfg.filesApiTtlMs) {
      this.uploadCache.delete(attachmentId);
      return undefined;
    }
    return entry.fileId;
  }

  rememberFileUpload(attachmentId: string, fileId: string): void {
    this.uploadCache.set(attachmentId, { fileId, uploadedAt: Date.now() });
  }

  /**
   * Scans messages and performs deterministic quantum eviction of oldest images
   * when either total bytes (>128MiB) or total count (>600) crosses high-water mark,
   * or when forceQuantum=true (e.g. during L5 HTTP 413 rescue).
   */
  applyHighWaterEviction(
    messages: LlmMessage[],
    forceQuantum = false
  ): { messages: LlmMessage[]; evictedCount: number; evictedBytes: number } {
    type ImageRef = { msgIdx: number; blockIdx: number; bytes: number; name: string };
    const refs: ImageRef[] = [];
    let totalBytes = 0;

    for (let m = 0; m < messages.length; m++) {
      const content = messages[m]!.content;
      if (!Array.isArray(content)) continue;
      for (let b = 0; b < content.length; b++) {
        const block = content[b]!;
        if (block.type === 'image') {
          const bytes = block.sizeBytes ?? (block.base64 ? Math.floor((block.base64.length * 3) / 4) : 0);
          totalBytes += bytes;
          refs.push({
            msgIdx: m,
            blockIdx: b,
            bytes,
            name: block.attachmentId ?? `image_${m}_${b}`,
          });
        }
      }
    }

    const overWater =
      forceQuantum ||
      totalBytes > this.cfg.maxTotalBytes ||
      refs.length > this.cfg.maxImageCount;

    if (!overWater || refs.length === 0) {
      return { messages, evictedCount: 0, evictedBytes: 0 };
    }

    const targetEvictBytes = forceQuantum
      ? Math.max(this.cfg.quantumEvictBytes, Math.ceil(totalBytes * 0.5))
      : Math.max(this.cfg.quantumEvictBytes, totalBytes - this.cfg.maxTotalBytes);
    const targetEvictCount = Math.min(refs.length, Math.max(this.cfg.quantumEvictCount, refs.length - this.cfg.maxImageCount));

    const toEvict = new Set<string>();
    let evictedCount = 0;
    let evictedBytes = 0;

    for (const ref of refs) {
      if (evictedBytes >= targetEvictBytes && evictedCount >= targetEvictCount) break;
      toEvict.add(`${ref.msgIdx}:${ref.blockIdx}`);
      evictedCount += 1;
      evictedBytes += ref.bytes;
    }

    const nextMessages: LlmMessage[] = messages.map((msg, mIdx) => {
      if (!Array.isArray(msg.content)) return msg;
      let changed = false;
      const nextBlocks: ContentBlock[] = msg.content.map((blk, bIdx) => {
        if (blk.type === 'image' && toEvict.has(`${mIdx}:${bIdx}`)) {
          changed = true;
          return {
            type: 'text',
            text: `[evicted-image id=${blk.attachmentId ?? 'inline'} mime=${blk.mimeType} bytes=${blk.sizeBytes ?? 0}]`,
          };
        }
        return blk;
      });
      return changed ? { ...msg, content: nextBlocks } : msg;
    });

    return { messages: nextMessages, evictedCount, evictedBytes };
  }
}
