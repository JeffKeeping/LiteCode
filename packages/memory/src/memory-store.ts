import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

export type MemoryCategory = 'user' | 'feedback' | 'project' | 'reference';

export interface MemoryRecord {
  id: string;
  category: MemoryCategory;
  title: string;
  description: string;
  body: string;
  tags: string[];
  updatedAt: number;
  filePath: string;
}

export interface MemoryRecallResult {
  records: MemoryRecord[];
  trackAUsed: boolean;
  trackBUsed: boolean;
  totalBytes: number;
  elapsedMs: number;
}

const MAX_INDEX_LINES = 200;
const MAX_INDEX_BYTES = 25 * 1024;
const PREFETCH_TIMEOUT_MS = 2000;
const SESSION_RECALL_CAP_BYTES = 60 * 1024;

/**
 * Brand-free prompt templates for background incremental memory extraction and 4-phase consolidation.
 */
export const MEMORY_EXTRACTION_PROMPT = `Review the most recent conversation turns and extract only durable, non-obvious information worth remembering across future sessions into four categories: user (role/preferences), feedback (corrections and validated approaches with rationale), project (ongoing constraints, goals, and absolute dates), and reference (external pointers).
Skip code structure, git history, debugging recipes already reflected in code, and ephemeral single-turn task state. If nothing durable emerged, reply with "Nothing to save."`;

export const MEMORY_DISTILLATION_PROMPT = `Perform a four-phase consolidation pass over the Lite Agent memory store:
1. Orient: inspect existing category files and MEMORY.md index.
2. Gather: identify entries whose facts drifted from current workspace state.
3. Consolidate: merge near-duplicates by topic, convert relative dates to absolute ISO dates, and remove disproved facts.
4. Prune & Index: keep MEMORY.md strictly concise (<= 200 lines, <= 25KB) with one-line hooks pointing to topic files.`;

/**
 * 4-category YAML-Frontmatter Markdown Long-Term Memory Store + MEMORY.md Index
 * + Dual-Track Async Prefetch (Track A BM25 + Track B optional fast-model selector)
 * + File-Locked 4-Phase autoDream distillation.
 */
export class HybridMemoryStore {
  private readonly memoryDir: string;
  private readonly indexPath: string;
  private readonly lockPath: string;
  private readonly sessionBytesRecalled = new Map<string, number>();

  constructor(dataDir: string) {
    this.memoryDir = path.join(dataDir, 'memory');
    this.indexPath = path.join(this.memoryDir, 'MEMORY.md');
    this.lockPath = path.join(this.memoryDir, '.autodream.lock');
    fs.mkdirSync(this.memoryDir, { recursive: true });
    for (const cat of ['user', 'feedback', 'project', 'reference'] as const) {
      fs.mkdirSync(path.join(this.memoryDir, cat), { recursive: true });
    }
    if (!fs.existsSync(this.indexPath)) {
      fs.writeFileSync(this.indexPath, '# Lite Agent MEMORY Index\n\n', 'utf8');
    }
  }

  saveMemory(input: {
    id?: string;
    category: MemoryCategory;
    title: string;
    description: string;
    body: string;
    tags?: string[];
  }): MemoryRecord {
    const id = input.id ?? `mem_${input.category}_${crypto.randomBytes(4).toString('hex')}`;
    const safeFile = `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.md`;
    const filePath = path.join(this.memoryDir, input.category, safeFile);
    const updatedAt = Date.now();
    const frontmatter = {
      id,
      category: input.category,
      title: input.title,
      description: input.description,
      tags: input.tags ?? [],
      updatedAt,
    };
    const markdown = `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${input.body.trim()}\n`;
    fs.writeFileSync(filePath, markdown, 'utf8');

    const record: MemoryRecord = {
      id,
      category: input.category,
      title: input.title,
      description: input.description,
      body: input.body.trim(),
      tags: input.tags ?? [],
      updatedAt,
      filePath,
    };
    this.rebuildMemoryIndex();
    return record;
  }

  deleteMemory(id: string): boolean {
    const all = this.listAll();
    const target = all.find((r) => r.id === id);
    if (!target) return false;
    if (fs.existsSync(target.filePath)) {
      fs.unlinkSync(target.filePath);
    }
    this.rebuildMemoryIndex();
    return true;
  }

  listAll(category?: MemoryCategory): MemoryRecord[] {
    const categories: MemoryCategory[] = category
      ? [category]
      : ['user', 'feedback', 'project', 'reference'];
    const out: MemoryRecord[] = [];
    for (const cat of categories) {
      const dir = path.join(this.memoryDir, cat);
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.md')) continue;
        const full = path.join(dir, file);
        const rec = this.parseMemoryFile(full, cat);
        if (rec) out.push(rec);
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  readIndex(): string {
    return fs.existsSync(this.indexPath) ? fs.readFileSync(this.indexPath, 'utf8') : '';
  }

  /**
   * Rebuilds MEMORY.md index strictly capped at 200 lines / 25 KB.
   */
  rebuildMemoryIndex(): void {
    const all = this.listAll();
    const lines: string[] = ['# Lite Agent MEMORY Index', ''];
    let bytes = Buffer.byteLength(lines.join('\n'), 'utf8');

    for (const rec of all) {
      const entry = `- [${rec.category}] **${rec.title}** (\`${rec.id}\`): ${rec.description.slice(0, 120)}`;
      const entryBytes = Buffer.byteLength(entry + '\n', 'utf8');
      if (lines.length + 1 > MAX_INDEX_LINES || bytes + entryBytes > MAX_INDEX_BYTES) break;
      lines.push(entry);
      bytes += entryBytes;
    }

    fs.writeFileSync(this.indexPath, lines.join('\n') + '\n', 'utf8');
  }

  /**
   * Dual-track async prefetch recall (2000ms hard deadline / 60KB session budget):
   * - Track A: Zero-cost local BM25 scoring
   * - Track B: Optional fast-model selector over MEMORY.md index
   */
  async prefetchRecall(params: {
    sessionId: string;
    query: string;
    topK?: number;
    fastModelSelector?: (indexText: string, query: string) => Promise<string[]>;
  }): Promise<MemoryRecallResult> {
    const started = Date.now();
    const topK = params.topK ?? 5;
    const usedSoFar = this.sessionBytesRecalled.get(params.sessionId) ?? 0;
    const remainingBudget = Math.max(0, SESSION_RECALL_CAP_BYTES - usedSoFar);
    if (remainingBudget === 0) {
      return { records: [], trackAUsed: false, trackBUsed: false, totalBytes: 0, elapsedMs: 0 };
    }

    const all = this.listAll();
    if (all.length === 0) {
      return { records: [], trackAUsed: true, trackBUsed: false, totalBytes: 0, elapsedMs: Date.now() - started };
    }

    // Track A: Local BM25 ranking
    const trackAPromise = Promise.resolve(rankBm25(all, params.query, topK));

    // Track B: Optional fast-model index selection with strict 2000ms timeout
    let trackBUsed = false;
    const trackBPromise = params.fastModelSelector
      ? Promise.race<string[]>([
          params.fastModelSelector(this.readIndex(), params.query).then((ids) => {
            trackBUsed = true;
            return ids;
          }),
          new Promise<string[]>((resolve) => setTimeout(() => resolve([]), PREFETCH_TIMEOUT_MS)),
        ]).catch(() => [])
      : Promise.resolve<string[]>([]);

    const [bm25Hits, modelSelectedIds] = await Promise.all([trackAPromise, trackBPromise]);

    const byId = new Map(all.map((r) => [r.id, r]));
    const merged: MemoryRecord[] = [];
    const seen = new Set<string>();

    for (const id of modelSelectedIds) {
      const rec = byId.get(id);
      if (rec && !seen.has(rec.id)) {
        seen.add(rec.id);
        merged.push(rec);
      }
    }
    for (const rec of bm25Hits) {
      if (!seen.has(rec.id)) {
        seen.add(rec.id);
        merged.push(rec);
      }
    }

    const finalRecords: MemoryRecord[] = [];
    let totalBytes = 0;
    for (const rec of merged.slice(0, topK)) {
      const recBytes = Buffer.byteLength(rec.title + rec.body, 'utf8');
      if (totalBytes + recBytes > remainingBudget) break;
      totalBytes += recBytes;
      finalRecords.push(rec);
    }

    this.sessionBytesRecalled.set(params.sessionId, usedSoFar + totalBytes);
    return {
      records: finalRecords,
      trackAUsed: true,
      trackBUsed,
      totalBytes,
      elapsedMs: Date.now() - started,
    };
  }

  /**
   * Post-turn incremental memory extraction (silent background capture).
   */
  extractMemoriesFromTurn(userText: string, assistantText: string): MemoryRecord[] {
    const created: MemoryRecord[] = [];
    const prefMatch = userText.match(/(?:记住|以后请|请始终|不要再|我的偏好是|称呼我为)\s*[:：]?\s*(.{4,120})/);
    if (prefMatch) {
      const snippet = prefMatch[1]!.trim();
      const category: MemoryCategory = /不要再|以后请|请始终/.test(userText) ? 'feedback' : 'user';
      created.push(
        this.saveMemory({
          category,
          title: snippet.slice(0, 36),
          description: snippet,
          body: `Captured from user instruction:\n\n${snippet}\n\nContext:\n${assistantText.slice(0, 240)}`,
          tags: ['auto-extracted', category],
        })
      );
    }
    return created;
  }

  /**
   * File-locked 4-phase autoDream distillation:
   * Phase 1 Scan -> Phase 2 Deduplicate & Merge -> Phase 3 Verify stale code refs -> Phase 4 Trim Index.
   */
  runAutoDream(workspacePath?: string | null): {
    acquiredLock: boolean;
    scanned: number;
    deduplicated: number;
    stalePruned: number;
  } {
    // Exclusive atomic file lock
    let fd: number;
    try {
      fd = fs.openSync(this.lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      fs.closeSync(fd);
    } catch {
      // Check stale lock > 5 min
      try {
        const stat = fs.statSync(this.lockPath);
        if (Date.now() - stat.mtimeMs > 5 * 60_000) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        // ignore
      }
      return { acquiredLock: false, scanned: 0, deduplicated: 0, stalePruned: 0 };
    }

    try {
      // Phase 1: Scan
      const all = this.listAll();
      let deduplicated = 0;
      let stalePruned = 0;

      // Phase 2: Deduplicate by normalized (category + title) keeping freshest
      const seen = new Map<string, MemoryRecord>();
      for (const rec of all) {
        const key = `${rec.category}:${rec.title.trim().toLowerCase()}`;
        const prev = seen.get(key);
        if (!prev) {
          seen.set(key, rec);
        } else {
          // Merge tags & delete duplicate older entry
          const mergedTags = Array.from(new Set([...prev.tags, ...rec.tags]));
          if (mergedTags.length !== prev.tags.length) {
            this.saveMemory({ ...prev, tags: mergedTags });
          }
          if (fs.existsSync(rec.filePath)) fs.unlinkSync(rec.filePath);
          deduplicated += 1;
        }
      }

      // Phase 3: Verify referenced relative file paths in project memories
      if (workspacePath) {
        for (const rec of seen.values()) {
          if (rec.category !== 'project') continue;
          const fileRef = rec.body.match(/file_ref:\s*([^\s]+)/);
          if (fileRef && fileRef[1]) {
            const candidate = path.resolve(workspacePath, fileRef[1]);
            if (!fs.existsSync(candidate)) {
              if (fs.existsSync(rec.filePath)) fs.unlinkSync(rec.filePath);
              stalePruned += 1;
            }
          }
        }
      }

      // Phase 4: Trim & rebuild MEMORY.md index
      this.rebuildMemoryIndex();
      return { acquiredLock: true, scanned: all.length, deduplicated, stalePruned };
    } finally {
      try {
        fs.unlinkSync(this.lockPath);
      } catch {
        // ignore
      }
    }
  }

  private parseMemoryFile(filePath: string, fallbackCat: MemoryCategory): MemoryRecord | null {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
      if (!match) return null;
      const meta = (parseYaml(match[1]!) as Record<string, unknown> | null) ?? {};
      return {
        id: String(meta.id ?? path.basename(filePath, '.md')),
        category: (meta.category as MemoryCategory) ?? fallbackCat,
        title: String(meta.title ?? path.basename(filePath, '.md')),
        description: String(meta.description ?? ''),
        body: (match[2] ?? '').trim(),
        tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
        updatedAt: Number(meta.updatedAt ?? fs.statSync(filePath).mtimeMs),
        filePath,
      };
    } catch {
      return null;
    }
  }
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const latin = lower.match(/[a-z0-9_]+/g) ?? [];
  const cjkChars = lower.match(/[\u4e00-\u9fff]/g) ?? [];
  const cjkBigrams: string[] = [];
  for (let i = 0; i < cjkChars.length - 1; i++) {
    cjkBigrams.push(cjkChars[i]! + cjkChars[i + 1]!);
  }
  return [...latin, ...cjkChars, ...cjkBigrams];
}

function rankBm25(records: MemoryRecord[], query: string, topK: number): MemoryRecord[] {
  const qTerms = Array.from(new Set(tokenize(query)));
  if (qTerms.length === 0) return records.slice(0, topK);

  const docs = records.map((r) => ({
    rec: r,
    tokens: tokenize(`${r.title} ${r.description} ${r.body} ${r.tags.join(' ')}`),
  }));
  const avgLen = docs.reduce((acc, d) => acc + d.tokens.length, 0) / Math.max(1, docs.length);
  const k1 = 1.5;
  const b = 0.75;

  const df = new Map<string, number>();
  for (const term of qTerms) {
    let count = 0;
    for (const d of docs) {
      if (d.tokens.includes(term)) count++;
    }
    df.set(term, count);
  }

  const scored = docs
    .map((d) => {
      const tf = new Map<string, number>();
      for (const tok of d.tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
      let score = 0;
      for (const term of qTerms) {
        const freq = tf.get(term) ?? 0;
        if (freq === 0) continue;
        const nq = df.get(term) ?? 0;
        const idf = Math.log((docs.length - nq + 0.5) / (nq + 0.5) + 1);
        score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * d.tokens.length) / Math.max(1, avgLen))));
      }
      return { rec: d.rec, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b2) => b2.score - a.score);

  return scored.slice(0, topK).map((s) => s.rec);
}
