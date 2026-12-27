import fs from 'node:fs';
import path from 'node:path';
import type { JsonlSessionStore, SurfaceNodeState } from '@lite-agent/session';

export interface SearchHit {
  sessionId: string;
  sessionTitle: string;
  seq: number;
  layer: SurfaceNodeState;
  snippet: string;
  timestamp: number;
  score: number;
  /** Round-17 Item 9: Total matching messages aggregated into this deduplicated session card */
  matchCount?: number;
}

export interface SearchOptions {
  query: string;
  activeSessionId?: string;
  layers?: SurfaceNodeState[];
  limit?: number;
}

/**
 * Lazy-loaded SQLite FTS5 (unicode61) Full-Text Search Index.
 * - openAt: 'first-search' (zero cold-start overhead!)
 * - Uses in-memory TEMP FTS5 table overlay for active-session priority
 * - Indexes across all 3 SessionSurface layers: current / shadowed / log-only
 * - Falls back gracefully to in-memory full-text matcher if node:sqlite is unavailable.
 */
export class LazyFts5SearchIndex {
  private readonly dbPath: string;
  private readonly store: JsonlSessionStore;
  private db: any = null;
  private opened = false;
  private sqliteAvailable = false;
  private indexedSessionMaxSeq = new Map<string, number>();

  constructor(dataDir: string, store: JsonlSessionStore) {
    this.dbPath = path.join(dataDir, 'search-fts5.sqlite');
    this.store = store;
  }

  get isOpened(): boolean {
    return this.opened;
  }

  get engineName(): 'sqlite-fts5' | 'js-fallback' | 'unopened' {
    if (!this.opened) return 'unopened';
    return this.sqliteAvailable ? 'sqlite-fts5' : 'js-fallback';
  }

  private async ensureOpened(): Promise<void> {
    if (this.opened) return;
    this.opened = true;
    try {
      const sqliteMod: any = await import('node:sqlite');
      if (typeof sqliteMod?.DatabaseSync === 'function') {
        fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
        this.db = new sqliteMod.DatabaseSync(this.dbPath);
        this.db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(
            session_id UNINDEXED,
            seq UNINDEXED,
            layer UNINDEXED,
            ts UNINDEXED,
            title,
            body,
            tokenize='unicode61'
          );
          CREATE TEMP VIRTUAL TABLE IF NOT EXISTS active_session_fts USING fts5(
            session_id UNINDEXED,
            seq UNINDEXED,
            layer UNINDEXED,
            ts UNINDEXED,
            title,
            body,
            tokenize='unicode61'
          );
        `);
        this.sqliteAvailable = true;
      }
    } catch {
      this.sqliteAvailable = false;
    }
  }

  private syncStoreToSqlite(activeSessionId?: string): void {
    if (!this.db) return;
    const insertPersistent = this.db.prepare(
      'INSERT INTO session_fts(session_id, seq, layer, ts, title, body) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const deleteSession = this.db.prepare('DELETE FROM session_fts WHERE session_id = ?');

    for (const meta of this.store.listSessions()) {
      const surface = this.store.getSurface(meta.id);
      const nodes = surface.getAllNodes();
      const maxSeq = nodes.length > 0 ? nodes[nodes.length - 1]!.event.seq : 0;
      if (this.indexedSessionMaxSeq.get(meta.id) === maxSeq) continue;

      deleteSession.run(meta.id);
      for (const node of nodes) {
        const text = extractSearchableText(node.event.payload);
        if (!text) continue;
        insertPersistent.run(meta.id, node.event.seq, node.state, node.event.timestamp, meta.title, text);
      }
      this.indexedSessionMaxSeq.set(meta.id, maxSeq);
    }

    // Refresh TEMP overlay table for active session priority
    this.db.exec('DELETE FROM active_session_fts');
    if (activeSessionId) {
      const meta = this.store.getMetadata(activeSessionId);
      if (meta) {
        const insertTemp = this.db.prepare(
          'INSERT INTO active_session_fts(session_id, seq, layer, ts, title, body) VALUES (?, ?, ?, ?, ?, ?)'
        );
        for (const node of this.store.getSurface(activeSessionId).getAllNodes()) {
          const text = extractSearchableText(node.event.payload);
          if (!text) continue;
          insertTemp.run(meta.id, node.event.seq, node.state, node.event.timestamp, meta.title, text);
        }
      }
    }
  }

  async search(options: SearchOptions): Promise<SearchHit[]> {
    const query = options.query.trim();
    if (!query) return [];
    const limit = options.limit ?? 25;
    const allowedLayers = new Set<SurfaceNodeState>(
      options.layers ?? ['current', 'shadowed', 'log-only']
    );

    await this.ensureOpened();

    if (this.sqliteAvailable && this.db) {
      this.syncStoreToSqlite(options.activeSessionId);
      const ftsQuery = buildFtsQuery(query);
      if (ftsQuery) {
        try {
          const hits: SearchHit[] = [];
          const seen = new Set<string>();

          // 1. Active session TEMP table overlay first (priority boost)
          const rawLimit = Math.max(limit * 8, 120);
          if (options.activeSessionId) {
            const activeRows = this.db
              .prepare(
                `SELECT session_id, seq, layer, ts, title, snippet(active_session_fts, 5, '[', ']', '...', 18) AS snip, bm25(active_session_fts) AS rank
                 FROM active_session_fts WHERE active_session_fts MATCH ? ORDER BY rank LIMIT ?`
              )
              .all(ftsQuery, rawLimit) as any[];
            for (const row of activeRows) {
              if (!allowedLayers.has(row.layer)) continue;
              const key = `${row.session_id}:${row.seq}`;
              seen.add(key);
              hits.push({
                sessionId: String(row.session_id),
                sessionTitle: String(row.title),
                seq: Number(row.seq),
                layer: row.layer as SurfaceNodeState,
                snippet: String(row.snip ?? ''),
                timestamp: Number(row.ts),
                score: 100 - Number(row.rank ?? 0),
              });
            }
          }

          // 2. Persistent cross-session FTS5 index
          const rows = this.db
            .prepare(
              `SELECT session_id, seq, layer, ts, title, snippet(session_fts, 5, '[', ']', '...', 18) AS snip, bm25(session_fts) AS rank
               FROM session_fts WHERE session_fts MATCH ? ORDER BY rank LIMIT ?`
            )
            .all(ftsQuery, rawLimit) as any[];
          for (const row of rows) {
            if (!allowedLayers.has(row.layer)) continue;
            const key = `${row.session_id}:${row.seq}`;
            if (seen.has(key)) continue;
            seen.add(key);
            hits.push({
              sessionId: String(row.session_id),
              sessionTitle: String(row.title),
              seq: Number(row.seq),
              layer: row.layer as SurfaceNodeState,
              snippet: String(row.snip ?? ''),
              timestamp: Number(row.ts),
              score: 50 - Number(row.rank ?? 0),
            });
          }

          if (hits.length > 0) return deduplicateHitsBySession(hits, limit);
        } catch {
          // Fall through to substring search for CJK / punctuation queries
        }
      }
    }

    // Fallback substring matcher (also catches CJK partial characters that unicode61 tokenizes loosely)
    return this.fallbackSubstringSearch(query, allowedLayers, options.activeSessionId, limit);
  }

  private fallbackSubstringSearch(
    query: string,
    allowedLayers: Set<SurfaceNodeState>,
    activeSessionId: string | undefined,
    limit: number
  ): SearchHit[] {
    const qLower = query.toLowerCase();
    const hits: SearchHit[] = [];
    for (const meta of this.store.listSessions()) {
      const surface = this.store.getSurface(meta.id);
      for (const node of surface.getAllNodes()) {
        if (!allowedLayers.has(node.state)) continue;
        const text = extractSearchableText(node.event.payload);
        const hay = `${meta.title}\n${text}`;
        const idx = hay.toLowerCase().indexOf(qLower);
        if (idx === -1) continue;
        const start = Math.max(0, idx - 32);
        const snippet = hay.slice(start, Math.min(hay.length, idx + query.length + 64)).replace(/\s+/g, ' ');
        hits.push({
          sessionId: meta.id,
          sessionTitle: meta.title,
          seq: node.event.seq,
          layer: node.state,
          snippet,
          timestamp: node.event.timestamp,
          score: meta.id === activeSessionId ? 100 : 50,
        });
      }
    }
    return deduplicateHitsBySession(hits, limit);
  }

  close(): void {
    try {
      this.db?.close?.();
    } catch {
      // ignore
    }
    this.db = null;
  }
}

/**
 * Round-17 Item 9 (P0): Strictly deduplicates search results by `sessionId` so each matching
 * session appears at most once with its most relevant snippet and aggregated `matchCount`.
 */
function deduplicateHitsBySession(rawHits: readonly SearchHit[], limit: number): SearchHit[] {
  const bySession = new Map<string, { best: SearchHit; count: number }>();
  for (const hit of rawHits) {
    const existing = bySession.get(hit.sessionId);
    if (!existing) {
      bySession.set(hit.sessionId, { best: { ...hit }, count: 1 });
    } else {
      existing.count += 1;
      if (
        hit.score > existing.best.score ||
        (hit.score === existing.best.score && hit.timestamp > existing.best.timestamp)
      ) {
        existing.best = { ...hit };
      }
    }
  }
  return Array.from(bySession.values())
    .map(({ best, count }) => ({ ...best, matchCount: count }))
    .sort((a, b) => b.score - a.score || b.timestamp - a.timestamp)
    .slice(0, limit);
}

function buildFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/["'*()^:]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}

function extractSearchableText(payload: Record<string, unknown>): string {
  const fields = [
    payload.text,
    payload.content,
    payload.summaryText,
    payload.prunedContent,
    payload.inlineSummary,
    payload.thinking,
  ];
  const parts: string[] = [];
  for (const f of fields) {
    if (typeof f === 'string' && f.trim()) parts.push(f);
  }
  return parts.join('\n').slice(0, 8000);
}
