import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { executeInOsSandbox, resolveTerminalSelection } from '@lite-agent/sandbox';

function globPatternToRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

const execFileAsync = promisify(execFile);
let cachedRipgrepPath: string | null | undefined = undefined;

async function resolveRipgrepBinary(): Promise<string | null> {
  if (cachedRipgrepPath !== undefined) return cachedRipgrepPath;
  try {
    await execFileAsync('rg', ['--version'], { timeout: 2500, windowsHide: true });
    cachedRipgrepPath = 'rg';
    return 'rg';
  } catch {
    cachedRipgrepPath = null;
    return null;
  }
}

async function searchWithRipgrep(
  rgBin: string,
  query: string,
  searchRoot: string,
  workspacePath: string,
  maxMatches = 60
): Promise<Array<{ path: string; line: number; preview: string }> | null> {
  try {
    const args = [
      '--json',
      '--fixed-strings',
      '--ignore-case',
      '--max-count',
      '20',
      '--max-filesize',
      '512K',
      '--glob',
      '!node_modules/**',
      '--glob',
      '!.git/**',
      '--glob',
      '!dist/**',
      '--',
      query,
      searchRoot,
    ];
    const { stdout } = await execFileAsync(rgBin, args, {
      cwd: workspacePath,
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }).catch((err: any) => {
      // ripgrep exits with code 1 when zero matches are found (valid non-error result)
      if (err && (err.code === 1 || err.status === 1)) {
        return { stdout: String(err.stdout ?? '') };
      }
      throw err;
    });

    const matches: Array<{ path: string; line: number; preview: string }> = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim() || matches.length >= maxMatches) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type !== 'match') continue;
      const rawPath = parsed.data?.path?.text;
      const lineNum = Number(parsed.data?.line_number ?? 0);
      const previewText = String(parsed.data?.lines?.text ?? '').trim().slice(0, 140);
      if (!rawPath || lineNum <= 0) continue;
      const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(workspacePath, rawPath);
      matches.push({
        path: path.relative(workspacePath, abs) || path.basename(abs),
        line: lineNum,
        preview: previewText,
      });
    }
    return matches;
  } catch {
    return null;
  }
}
import { classifyFileExtension, parseAnyDocumentOrMedia } from './document-parser.js';
import { buildTool } from './factory.js';
import type { BuiltTool } from './types.js';

function resolvePathInWorkspace(rawPath: string, workspacePath: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(workspacePath, rawPath);
}

const MAX_DIFF_SNAPSHOT_CHARS = 2_000_000;

function normalizeLineEndings(raw: string): string {
  if (!raw) return '';
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Exact CRLF-normalized Myers O((N+M)*D) line diff counter matching DiffInspectorDrawer
 * 1-for-1 (Single Source of Truth so timeline `+X -Y` always matches the Diff drawer).
 */
function computeLineDiffStats(before: string, after: string): { addedLines: number; removedLines: number } {
  const normBefore = normalizeLineEndings(before);
  const normAfter = normalizeLineEndings(after);
  const a = normBefore === '' ? [] : normBefore.split('\n');
  const b = normAfter === '' ? [] : normAfter.split('\n');
  if (a.length === 0) return { addedLines: b.length, removedLines: 0 };
  if (b.length === 0) return { addedLines: 0, removedLines: a.length };

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length === 0 && midB.length === 0) return { addedLines: 0, removedLines: 0 };
  if (midA.length === 0) return { addedLines: midB.length, removedLines: 0 };
  if (midB.length === 0) return { addedLines: 0, removedLines: midA.length };

  const n = midA.length;
  const m = midB.length;
  const maxD = Math.min(n + m, 3000);
  const vOffset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      const kIdx = k + vOffset;
      let x =
        k === -d || (k !== d && v[kIdx - 1]! < v[kIdx + 1]!)
          ? v[kIdx + 1]!
          : v[kIdx - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && midA[x] === midB[y]) {
        x++;
        y++;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        const addedLines = Math.round((d + (m - n)) / 2);
        const removedLines = Math.round((d - (m - n)) / 2);
        return { addedLines: Math.max(0, addedLines), removedLines: Math.max(0, removedLines) };
      }
    }
  }

  const freq = new Map<string, number>();
  for (const line of midA) freq.set(line, (freq.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of midB) {
    const c = freq.get(line) ?? 0;
    if (c > 0) {
      common++;
      freq.set(line, c - 1);
    }
  }
  return { addedLines: midB.length - common, removedLines: midA.length - common };
}

export const WEB_FETCH_HARD_TIMEOUT_MS = 15_000;
const WEB_FETCH_MAX_BYTES = 128_000;

export interface CreateBuiltinToolsOptions {
  /** Override hard fetch timeout for web_fetch (defaults to 15_000ms) */
  webFetchTimeoutMs?: number;
  /** Strictly for isolated local unit tests against mock HTTP servers */
  allowLoopbackWebFetch?: boolean;
}

export function createBuiltinTools(options: CreateBuiltinToolsOptions = {}): BuiltTool<any, any>[] {
  const webFetchHardTimeoutMs = options.webFetchTimeoutMs ?? WEB_FETCH_HARD_TIMEOUT_MS;
  const allowLoopbackWebFetch = Boolean(options.allowLoopbackWebFetch);
  const readFileTool = buildTool({
    name: 'read_file',
    description:
      'Read and analyze a local file: supports text/code/Markdown (with optional 1-indexed startLine/endLine), Office documents (.docx/.pptx/.doc/.ppt), PDFs (.pdf), images (.png/.jpg/.webp — returned as multimodal visual input), and video metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or absolute file path' },
        startLine: { type: 'integer', description: '1-indexed inclusive start line' },
        endLine: { type: 'integer', description: '1-indexed inclusive end line' },
      },
      required: ['path'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 30_000,
    async execute(args, ctx) {
      const fullPath = resolvePathInWorkspace(String(args.path), ctx.workspacePath);
      const stat = fs.statSync(fullPath);
      const { category } = classifyFileExtension(fullPath);

      if (category === 'image') {
        const parsed = parseAnyDocumentOrMedia(fullPath);
        return {
          path: fullPath,
          category: 'image',
          mimeType: parsed.mimeType,
          width: parsed.width,
          height: parsed.height,
          imageBase64: parsed.imageBase64,
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          content: parsed.text,
        };
      }

      if (category === 'office' || category === 'pdf' || category === 'video') {
        const parsed = parseAnyDocumentOrMedia(fullPath);
        const lines = parsed.text.split(/\r?\n/);
        const start = Math.max(1, Number(args.startLine ?? 1));
        const end = Math.min(lines.length, Number(args.endLine ?? Math.min(lines.length, start + 399)));
        const slice = lines
          .slice(start - 1, end)
          .map((line, i) => `${start + i}: ${line}`)
          .join('\n');
        return {
          path: fullPath,
          category,
          formatLabel: parsed.formatLabel,
          pageCount: parsed.pageCount,
          totalLines: lines.length,
          startLine: start,
          endLine: end,
          content: slice,
        };
      }

      const raw = fs.readFileSync(fullPath, 'utf8');
      ctx.kernel.emit('fs/observed', {
        sessionId: ctx.sessionId,
        path: fullPath,
        content: raw,
        mtimeMs: stat.mtimeMs,
      });

      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine ?? 1));
      const end = Math.min(lines.length, Number(args.endLine ?? Math.min(lines.length, start + 399)));
      const slice = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n');

      return {
        path: fullPath,
        category: 'text',
        totalLines: lines.length,
        startLine: start,
        endLine: end,
        content: slice,
      };
    },
    renderForModel(_args, out: any) {
      if (out.category === 'image') {
        const blocks: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; mimeType: string; base64: string; sourceTool?: string }
        > = [{ type: 'text', text: out.content }];
        if (typeof out.imageBase64 === 'string' && out.imageBase64.length > 0) {
          blocks.push({
            type: 'image',
            mimeType: out.mimeType || 'image/png',
            base64: out.imageBase64,
            sourceTool: 'read_file',
          });
        }
        return blocks;
      }
      const header = out.formatLabel
        ? `Document (${out.formatLabel}${out.pageCount ? `, ${out.pageCount} pages` : ''}): ${out.path} (lines ${out.startLine}-${out.endLine} of ${out.totalLines})`
        : `File: ${out.path} (lines ${out.startLine}-${out.endLine} of ${out.totalLines})`;
      return [
        {
          type: 'text',
          text: `${header}\n${out.content}`,
        },
      ];
    },
    presentCall(args) {
      const p = String(args.path ?? '');
      const { category } = classifyFileExtension(p);
      return {
        kind: 'read',
        title: category === 'image' ? '分析图片' : '分析文件',
        path: p,
        meta: {
          category,
          ...(args.startLine !== undefined ? { startLine: Number(args.startLine) } : {}),
          ...(args.endLine !== undefined ? { endLine: Number(args.endLine) } : {}),
        },
      };
    },
    presentResult(_args, meta: any) {
      const isImage = meta?.category === 'image';
      return {
        kind: 'read',
        title: `${isImage ? '分析图片' : '分析文件'} ${path.basename(String(meta.path ?? ''))}`,
        status: 'ok',
        path: String(meta.path ?? ''),
        summary: isImage
          ? `${meta.width && meta.height ? `${meta.width}x${meta.height}` : '图片'}`
          : `#L${meta.startLine}-${meta.endLine}`,
        content: String(meta.content ?? '').slice(0, 6000),
        meta: {
          category: String(meta.category ?? 'text'),
          startLine: Number(meta.startLine ?? 1),
          endLine: Number(meta.endLine ?? 1),
          totalLines: Number(meta.totalLines ?? 1),
          ...(typeof meta.width === 'number' ? { width: meta.width } : {}),
          ...(typeof meta.height === 'number' ? { height: meta.height } : {}),
        },
      };
    },
  });

  const listDirTool = buildTool({
    name: 'list_dir',
    description: 'List files and subdirectories in a directory.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path relative to workspace (default ".")' },
      },
      required: [],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 15_000,
    async execute(args, ctx) {
      const target = resolvePathInWorkspace(String(args.path ?? '.'), ctx.workspacePath);
      const entries = fs
        .readdirSync(target, { withFileTypes: true })
        .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
        .slice(0, 200)
        .map((e) => ({
          name: e.name,
          kind: e.isDirectory() ? 'dir' : 'file',
        }));
      return { path: target, entries };
    },
    renderForModel(_args, out: any) {
      const lines = (out.entries as Array<{ name: string; kind: string }>).map(
        (e) => `${e.kind === 'dir' ? '[DIR] ' : '      '}${e.name}`
      );
      return [{ type: 'text', text: `Directory ${out.path} (${lines.length} entries):\n${lines.join('\n')}` }];
    },
    presentCall(args) {
      return { kind: 'search', title: '浏览目录', path: String(args.path ?? '.') };
    },
    presentResult(_args, meta: any) {
      const entries = (meta.entries ?? []) as Array<{ name: string; kind: string }>;
      return {
        kind: 'search',
        title: `目录 ${path.basename(String(meta.path ?? '.'))}`,
        status: 'ok',
        path: String(meta.path ?? ''),
        summary: `共 ${entries.length} 项`,
        matches: entries.slice(0, 40).map((e) => ({
          path: e.name,
          preview: e.kind === 'dir' ? '文件夹' : '文件',
        })),
      };
    },
  });

  const globFilesTool = buildTool({
    name: 'glob_files',
    description:
      'Find workspace files matching a glob pattern (e.g. "**/*.ts", "src/**/*.tsx", "*.json"), recursively skipping node_modules and .git.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern relative to search root (e.g. "**/*.ts")' },
        path: { type: 'string', description: 'Optional subdirectory root (default ".")' },
      },
      required: ['pattern'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 15_000,
    async execute(args, ctx) {
      const root = resolvePathInWorkspace(String(args.path ?? '.'), ctx.workspacePath);
      const pattern = String(args.pattern).trim();
      const matcher = globPatternToRegex(pattern);
      const hasSlash = pattern.includes('/') || pattern.includes('\\');
      const matches: string[] = [];
      const MAX_GLOB_MATCHES = 200;

      const walk = (dir: string, depth: number) => {
        if (depth > 10 || matches.length >= MAX_GLOB_MATCHES) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (matches.length >= MAX_GLOB_MATCHES) break;
          if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === 'release') continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            walk(full, depth + 1);
          } else if (e.isFile()) {
            const relFromRoot = path.relative(root, full).replace(/\\/g, '/');
            if (matcher.test(relFromRoot) || (!hasSlash && matcher.test(e.name))) {
              matches.push(path.relative(ctx.workspacePath, full).replace(/\\/g, '/') || e.name);
            }
          }
        }
      };

      walk(root, 0);
      matches.sort((a, b) => a.localeCompare(b));
      return { pattern, root, matches };
    },
    renderForModel(_args, out: any) {
      const files = (out.matches ?? []) as string[];
      if (files.length === 0) {
        return [{ type: 'text', text: `No files matched pattern "${out.pattern}".` }];
      }
      return [{ type: 'text', text: `Found ${files.length} files matching "${out.pattern}":\n${files.join('\n')}` }];
    },
    presentCall(args) {
      return { kind: 'search', title: '匹配文件', query: String(args.pattern ?? ''), path: String(args.path ?? '.') };
    },
    presentResult(_args, meta: any) {
      const files = (meta.matches ?? []) as string[];
      return {
        kind: 'search',
        title: `匹配 "${meta.pattern}"`,
        status: 'ok',
        path: String(meta.root ?? ''),
        summary: `${files.length} 个文件`,
        matches: files.slice(0, 40).map((f) => ({ path: f, preview: f })),
      };
    },
  });

  const searchFilesTool = buildTool({
    name: 'search_files',
    description: 'Search text across workspace files (recursively skips node_modules and .git).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive text substring to search for' },
        path: { type: 'string', description: 'Subdirectory root (default ".")' },
      },
      required: ['query'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 25_000,
    async execute(args, ctx) {
      const root = resolvePathInWorkspace(String(args.path ?? '.'), ctx.workspacePath);
      const query = String(args.query);

      // Prefer native `ripgrep` (<30ms across large repos) with zero-friction JS fallback
      const rgBin = await resolveRipgrepBinary();
      if (rgBin) {
        const rgMatches = await searchWithRipgrep(rgBin, query, root, ctx.workspacePath, 60);
        if (rgMatches !== null) {
          return { query, root, matches: rgMatches, engine: 'ripgrep' };
        }
      }

      const queryLower = query.toLowerCase();
      const matches: Array<{ path: string; line: number; preview: string }> = [];

      const walk = (dir: string, depth: number) => {
        if (depth > 6 || matches.length >= 60) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (matches.length >= 60) break;
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full, depth + 1);
          } else if (entry.isFile()) {
            try {
              const stat = fs.statSync(full);
              if (stat.size > 512 * 1024) continue;
              const txt = fs.readFileSync(full, 'utf8');
              const lines = txt.split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                if (lines[i]!.toLowerCase().includes(queryLower)) {
                  matches.push({
                    path: path.relative(ctx.workspacePath, full) || entry.name,
                    line: i + 1,
                    preview: lines[i]!.trim().slice(0, 140),
                  });
                  if (matches.length >= 60) break;
                }
              }
            } catch {
              // skip binary/unreadable
            }
          }
        }
      };

      walk(root, 0);
      return { query, root, matches, engine: 'js' };
    },
    renderForModel(_args, out: any) {
      const lines = (out.matches as Array<{ path: string; line: number; preview: string }>).map(
        (m) => `${m.path}:${m.line}: ${m.preview}`
      );
      return [
        {
          type: 'text',
          text: lines.length > 0 ? lines.join('\n') : `No matches found for "${out.query}"`,
        },
      ];
    },
    presentCall(args) {
      return { kind: 'search', title: '搜索代码', query: String(args.query) };
    },
    presentResult(_args, meta: any) {
      const matches = (meta.matches ?? []) as Array<{ path: string; line: number; preview: string }>;
      return {
        kind: 'search',
        title: `搜索 "${meta.query}"`,
        status: 'ok',
        summary: `命中 ${matches.length} 处`,
        matches: matches.slice(0, 30),
      };
    },
  });

  const writeFileTool = buildTool({
    name: 'write_file',
    description: 'Create a new file or overwrite an observed file with CAS version check.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path' },
        content: { type: 'string', description: 'Full UTF-8 file content' },
        overwrite: { type: 'boolean', description: 'Set true to overwrite an existing observed file' },
      },
      required: ['path', 'content'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 20_000,
    async execute(args, ctx) {
      const fullPath = resolvePathInWorkspace(String(args.path), ctx.workspacePath);
      const overwrite = Boolean(args.overwrite);
      const guardResult = await ctx.kernel.bail<{ sessionId: string; path: string; overwrite: boolean }, { ok: false; error: string }>(
        'fs/write-intent',
        { sessionId: ctx.sessionId, path: fullPath, overwrite }
      );
      if (guardResult && !guardResult.ok) {
        throw new Error(guardResult.error);
      }

      const existedBefore = fs.existsSync(fullPath);
      const before = existedBefore ? fs.readFileSync(fullPath, 'utf8') : '';
      const after = String(args.content);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const tmp = `${fullPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, after, 'utf8');
      fs.renameSync(tmp, fullPath);
      const stat = fs.statSync(fullPath);

      ctx.kernel.emit('fs/observed', {
        sessionId: ctx.sessionId,
        path: fullPath,
        content: after,
        mtimeMs: stat.mtimeMs,
      });
      ctx.emitSessionEvent?.('diff/recorded', {
        path: path.relative(ctx.workspacePath, fullPath) || fullPath,
        before: before.slice(0, 4000),
        after: after.slice(0, 4000),
        timestamp: Date.now(),
      });
      ctx.kernel.emit('file/changed', { sessionId: ctx.sessionId, path: fullPath });

      const normBefore = normalizeLineEndings(before);
      const normAfter = normalizeLineEndings(after);
      const diffStats = computeLineDiffStats(normBefore, normAfter);
      return {
        path: fullPath,
        created: !existedBefore,
        bytesWritten: Buffer.byteLength(after, 'utf8'),
        before: normBefore.length <= MAX_DIFF_SNAPSHOT_CHARS ? normBefore : normBefore.slice(0, MAX_DIFF_SNAPSHOT_CHARS),
        after: normAfter.length <= MAX_DIFF_SNAPSHOT_CHARS ? normAfter : normAfter.slice(0, MAX_DIFF_SNAPSHOT_CHARS),
        addedLines: diffStats.addedLines,
        removedLines: diffStats.removedLines,
      };
    },
    renderForModel(_args, out: any) {
      return [{ type: 'text', text: `Wrote ${out.bytesWritten} bytes to ${out.path}` }];
    },
    presentCall(args) {
      return { kind: 'diff', title: '创建文件', path: String(args.path) };
    },
    presentResult(_args, meta: any) {
      const created = Boolean(meta?.created);
      return {
        kind: 'diff',
        title: `${created ? '创建文件' : '编辑文件'} ${path.basename(String(meta.path ?? ''))}`,
        status: 'ok',
        path: String(meta.path ?? ''),
        summary: `+${meta.addedLines ?? 0} -${meta.removedLines ?? 0}`,
        before: String(meta.before ?? ''),
        after: String(meta.after ?? ''),
        addedLines: Number(meta.addedLines ?? 0),
        removedLines: Number(meta.removedLines ?? 0),
        meta: { created },
      };
    },
  });

  const editFileTool = buildTool({
    name: 'edit_file',
    description: 'Replace an exact text segment in an already-observed file (CAS protected).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path' },
        target: { type: 'string', description: 'Exact text to replace' },
        replacement: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'target', 'replacement'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 20_000,
    async execute(args, ctx) {
      const fullPath = resolvePathInWorkspace(String(args.path), ctx.workspacePath);
      const guardResult = await ctx.kernel.bail<{ sessionId: string; path: string }, { ok: false; error: string }>(
        'fs/edit-intent',
        { sessionId: ctx.sessionId, path: fullPath }
      );
      if (guardResult && !guardResult.ok) {
        throw new Error(guardResult.error);
      }

      const before = fs.readFileSync(fullPath, 'utf8');
      const target = String(args.target);
      const replacement = String(args.replacement);
      let after: string;
      if (before.includes(target)) {
        after = before.replace(target, replacement);
      } else {
        // CRLF-tolerant match on Windows: normalize line endings while preserving original EOL style
        const normBefore = normalizeLineEndings(before);
        const normTarget = normalizeLineEndings(target);
        if (!normBefore.includes(normTarget)) {
          throw new Error(`Target snippet not found in "${fullPath}"`);
        }
        const usesCrlf = /\r\n/.test(before);
        const normReplacement = normalizeLineEndings(replacement);
        const normAfter = normBefore.replace(normTarget, normReplacement);
        after = usesCrlf ? normAfter.replace(/\n/g, '\r\n') : normAfter;
      }
      const tmp = `${fullPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, after, 'utf8');
      fs.renameSync(tmp, fullPath);
      const stat = fs.statSync(fullPath);

      ctx.kernel.emit('fs/observed', {
        sessionId: ctx.sessionId,
        path: fullPath,
        content: after,
        mtimeMs: stat.mtimeMs,
      });
      ctx.emitSessionEvent?.('diff/recorded', {
        path: path.relative(ctx.workspacePath, fullPath) || fullPath,
        before: target.slice(0, 2000),
        after: replacement.slice(0, 2000),
        timestamp: Date.now(),
      });
      ctx.kernel.emit('file/changed', { sessionId: ctx.sessionId, path: fullPath });

      const normBefore = normalizeLineEndings(before);
      const normAfter = normalizeLineEndings(after);
      const diffStats = computeLineDiffStats(normBefore, normAfter);
      return {
        path: fullPath,
        before: normBefore.length <= MAX_DIFF_SNAPSHOT_CHARS ? normBefore : normBefore.slice(0, MAX_DIFF_SNAPSHOT_CHARS),
        after: normAfter.length <= MAX_DIFF_SNAPSHOT_CHARS ? normAfter : normAfter.slice(0, MAX_DIFF_SNAPSHOT_CHARS),
        addedLines: diffStats.addedLines,
        removedLines: diffStats.removedLines,
      };
    },
    renderForModel(_args, out: any) {
      return [{ type: 'text', text: `Edited ${out.path} successfully.` }];
    },
    presentCall(args) {
      return { kind: 'diff', title: '修改文件', path: String(args.path) };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'diff',
        title: `修改 ${path.basename(String(meta.path ?? ''))}`,
        status: 'ok',
        path: String(meta.path ?? ''),
        summary: `+${meta.addedLines ?? 0} -${meta.removedLines ?? 0}`,
        before: String(meta.before ?? ''),
        after: String(meta.after ?? ''),
        addedLines: Number(meta.addedLines ?? 0),
        removedLines: Number(meta.removedLines ?? 0),
      };
    },
  });

  const runShellTool = buildTool({
    name: 'run_shell',
    description:
      'Execute a shell command inside the OS-level sandbox. Set `background: true` for long-running dev servers or watchers.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        background: {
          type: 'boolean',
          description: 'When true, starts the process in the background and returns its PID and log file path immediately',
        },
        sandbox_permissions: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Optional escalation mode (must pair with justification)',
        },
        justification: { type: 'string', description: 'Short human-readable intent summary of what this command does (shown directly in the UI action log)' },
      },
      required: ['command'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: (args) => /\b(rm|del|rmdir|format|git\s+reset|git\s+push)\b/i.test(String(args.command ?? '')),
    allowRemote: false,
    timeoutMs: 60_000,
    async execute(args, ctx) {
      const command = String(args.command);
      if (args.background === true) {
        fs.mkdirSync(ctx.sessionTempDir, { recursive: true });
        const selectedTerminal = resolveTerminalSelection(ctx.terminalId);
        const logPath = path.join(ctx.sessionTempDir, `bg_${Date.now().toString(36)}.log`);
        const outFd = fs.openSync(logPath, 'a');
        let bin = selectedTerminal.executable;
        let spawnArgs: string[];
        if (process.platform === 'win32') {
          if (selectedTerminal.kind === 'cmd') {
            spawnArgs = ['/d', '/s', '/c', command];
          } else if (selectedTerminal.kind === 'git-bash') {
            spawnArgs = ['-lc', command];
          } else {
            const safeCwd = ctx.workspacePath.replace(/'/g, "''");
            spawnArgs = [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Set-Location -LiteralPath '${safeCwd}'; ${command}`,
            ];
          }
        } else {
          spawnArgs = ['-c', command];
        }
        const child = spawn(bin, spawnArgs, {
          cwd: ctx.workspacePath,
          env: ctx.env,
          windowsHide: true,
          detached: true,
          stdio: ['ignore', outFd, outFd],
        });
        fs.closeSync(outFd);
        child.unref();

        // Automatically terminate background child process tree when runtime disposes
        if (child.pid) {
          const pid = child.pid;
          ctx.kernel.onDispose(() => {
            try {
              if (process.platform === 'win32') {
                spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
                  stdio: 'ignore',
                  windowsHide: true,
                  detached: true,
                }).unref();
              } else {
                process.kill(-pid, 'SIGTERM');
              }
            } catch {
              // already exited
            }
          });
        }

        await new Promise((r) => setTimeout(r, 350));
        const preview = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(0, 2000) : '';
        return {
          command,
          background: true,
          pid: child.pid ?? 0,
          logPath,
          exitCode: 0,
          stdout: `Background process started (pid=${child.pid ?? 'unknown'}, log=${logPath}).${preview ? `\n${preview}` : ''}`,
          stderr: '',
          timedOut: false,
          mechanism: 'background',
          terminalId: selectedTerminal.id,
          terminalLabel: selectedTerminal.label,
          cwdLabel: path.basename(ctx.workspacePath) || ctx.workspacePath,
        };
      }

      const res = await executeInOsSandbox({
        command,
        cwd: ctx.workspacePath,
        workspacePath: ctx.workspacePath,
        sessionTempDir: ctx.sessionTempDir,
        mode: ctx.sandboxMode,
        terminalId: ctx.terminalId,
        timeoutMs: 55_000,
        env: ctx.env,
        signal: ctx.signal,
      });
      return {
        command,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        timedOut: res.timedOut,
        mechanism: res.mechanism,
        terminalId: res.terminalId ?? 'default',
        terminalLabel: res.terminalLabel ?? res.mechanism,
        cwdLabel: path.basename(ctx.workspacePath) || ctx.workspacePath,
      };
    },
    renderForModel(_args, out: any) {
      const parts = [
        `Exit Code: ${out.exitCode} (terminal=${out.terminalLabel ?? out.mechanism}, sandbox=${out.mechanism})`,
        out.stdout ? `STDOUT:\n${out.stdout}` : '',
        out.stderr ? `STDERR:\n${out.stderr}` : '',
      ].filter(Boolean);
      return [{ type: 'text', text: parts.join('\n\n') }];
    },
    presentCall(args) {
      return {
        kind: 'terminal',
        title: '运行命令',
        subtitle: typeof args.justification === 'string' && args.justification.trim() ? args.justification.trim() : undefined,
        command: String(args.command),
      };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'terminal',
        title: `终端 (${meta.terminalLabel ?? meta.mechanism ?? 'sandbox'})`,
        status: meta.exitCode === 0 ? 'ok' : 'error',
        exitCode: Number(meta.exitCode ?? 0),
        stdout: String(meta.stdout ?? ''),
        stderr: String(meta.stderr ?? ''),
        summary: `退出码 ${meta.exitCode}`,
        meta: {
          cwdLabel: String(meta.cwdLabel ?? ''),
          terminalLabel: String(meta.terminalLabel ?? ''),
        },
      };
    },
  });

  const webFetchTool = buildTool({
    name: 'web_fetch',
    description: 'Fetch a public HTTP/HTTPS web resource (blocks loopback/private/metadata SSRF hosts).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http:// or https:// URL' },
      },
      required: ['url'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    isDestructive: () => false,
    allowRemote: true,
    timeoutMs: Math.max(webFetchHardTimeoutMs + 1_500, 16_500),
    async execute(args, ctx) {
      const rawUrl = String(args.url);
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported protocol: ${parsed.protocol}`);
      }
      const host = parsed.hostname.toLowerCase();
      if (
        !allowLoopbackWebFetch &&
        (host === 'localhost' ||
          host === '127.0.0.1' ||
          host === '::1' ||
          host.startsWith('10.') ||
          host.startsWith('192.168.') ||
          host.startsWith('169.254.') ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(host))
      ) {
        throw new Error(`SSRF blocked: private or loopback host "${host}" is forbidden.`);
      }

      // Round-24 P0: Dedicated AbortController hard timeout covering BOTH headers AND body reading
      // so stalled upstream websites NEVER hang the turn state machine or leak open sockets.
      const fetchCtrl = new AbortController();
      let timedOut = false;
      const onParentAbort = () => fetchCtrl.abort();
      if (ctx.signal.aborted) {
        fetchCtrl.abort();
      } else {
        ctx.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      const hardTimer = setTimeout(() => {
        timedOut = true;
        fetchCtrl.abort();
      }, webFetchHardTimeoutMs);

      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        const res = await fetch(rawUrl, {
          signal: fetchCtrl.signal,
          redirect: 'follow',
        });

        let text = '';
        if (res.body && typeof res.body.getReader === 'function') {
          reader = res.body.getReader();
          const decoder = new TextDecoder('utf-8', { fatal: false });
          let totalBytes = 0;
          while (totalBytes < WEB_FETCH_MAX_BYTES) {
            if (fetchCtrl.signal.aborted) {
              throw new Error(
                timedOut
                  ? `web_fetch timed out after ${webFetchHardTimeoutMs}ms while reading body`
                  : 'web_fetch aborted'
              );
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const remaining = WEB_FETCH_MAX_BYTES - totalBytes;
              const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
              text += decoder.decode(slice, { stream: true });
              totalBytes += slice.byteLength;
              if (text.length >= 32_000) break;
            }
          }
          text += decoder.decode();
          text = text.slice(0, 32_000);
        } else {
          text = (await res.text()).slice(0, 32_000);
        }

        return { url: rawUrl, status: res.status, content: text };
      } catch (err) {
        if (timedOut) {
          throw new Error(`web_fetch timed out after ${webFetchHardTimeoutMs}ms: ${rawUrl}`);
        }
        throw err;
      } finally {
        clearTimeout(hardTimer);
        ctx.signal.removeEventListener('abort', onParentAbort);
        if (reader) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancellation error on already-closed stream
          }
        }
      }
    },
    renderForModel(_args, out: any) {
      return [{ type: 'text', text: `GET ${out.url} -> HTTP ${out.status}\n\n${out.content}` }];
    },
    presentCall(args) {
      return { kind: 'web', title: '网页获取', url: String(args.url) };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'web',
        title: `HTTP ${meta.status}`,
        status: Number(meta.status) < 400 ? 'ok' : 'error',
        url: String(meta.url ?? ''),
        summary: `获取 ${String(meta.content ?? '').length} 字符`,
        content: String(meta.content ?? '').slice(0, 2000),
      };
    },
  });

  const todoWriteTool = buildTool({
    name: 'todo_write',
    description:
      'Update the live task checklist shown above the user composer. Call INCREMENTALLY throughout a multi-step task: create the checklist up front, mark the current step `in_progress` before starting it, and mark each step `done` IMMEDIATELY when finished (never wait until the end to mark everything done at once). Set `merge: true` to patch individual item statuses by `id`, or omit `merge` to submit the full list. STRICT LANGUAGE RULE: Every todo item `text` MUST strictly match the user\'s conversation language (e.g. write concise, natural Simplified Chinese whenever the user writes in Chinese — never output English todos in a Chinese conversation, even if internal reasoning uses English).',
    inputSchema: {
      type: 'object',
      properties: {
        merge: {
          type: 'boolean',
          description: 'When true, merges incoming items by id into the existing checklist instead of replacing the entire list.',
        },
        todos: {
          type: 'array',
          description:
            'Checklist items shown directly to the user. Every item text MUST strictly match the user\'s conversation language (简体中文 for Chinese conversations).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: {
                type: 'string',
                description:
                  'Concise task title displayed to the user. MUST strictly use the same language as the user\'s messages (e.g. concise Simplified Chinese when the user communicates in Chinese; never English in a Chinese session).',
              },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
            },
            required: ['id', 'status'],
          },
        },
      },
      required: ['todos'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 10_000,
    async execute(args, ctx) {
      const normalizeStatus = (raw: unknown): 'pending' | 'in_progress' | 'done' => {
        const s = String(raw ?? '').trim().toLowerCase();
        if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished') return 'done';
        if (s === 'in_progress' || s === 'in-progress' || s === 'active' || s === 'running') return 'in_progress';
        return 'pending';
      };
      const rawTodos = Array.isArray(args.todos) ? args.todos : [];
      const todos = rawTodos
        .filter((item: any) => item && typeof item === 'object')
        .map((item: any, idx: number) => ({
          id: String(item.id ?? `todo_${idx + 1}`),
          ...(typeof item.text === 'string' && item.text.trim()
            ? { text: item.text.trim() }
            : typeof item.content === 'string' && item.content.trim()
              ? { text: item.content.trim() }
              : {}),
          status: normalizeStatus(item.status),
        }));
      const merge = Boolean(args.merge);
      ctx.emitSessionEvent?.('todo/update', { todos, merge });
      return { count: todos.length, merge, todos };
    },
    renderForModel(_args, out: any) {
      const doneCount = Array.isArray(out.todos)
        ? out.todos.filter((item: any) => item?.status === 'done').length
        : 0;
      return [
        {
          type: 'text',
          text: `Updated checklist (${doneCount}/${out.count} done). Continue updating todo_write incrementally as you start and finish each remaining step.`,
        },
      ];
    },
    presentCall() {
      return { kind: 'generic', title: '更新待办清单' };
    },
    presentResult(_args, meta: any) {
      return { kind: 'generic', title: '待办清单已更新', status: 'ok', summary: `共 ${meta.count} 项任务` };
    },
  });

  const exitPlanModeTool = buildTool({
    name: 'exit_plan_mode',
    description: 'Exit Plan Mode once the plan is ready so mutating tools can resume (preserves tool catalog & KV Cache).',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Approved plan summary' },
      },
      required: ['summary'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 10_000,
    async execute(args, ctx) {
      ctx.emitSessionEvent?.('plan/mode', { enabled: false, summary: String(args.summary) });
      return { exited: true, summary: String(args.summary) };
    },
    renderForModel(_args, out: any) {
      return [{ type: 'text', text: `Exited Plan Mode. Summary: ${out.summary}` }];
    },
    presentCall() {
      return { kind: 'generic', title: '退出规划模式' };
    },
    presentResult(_args, meta: any) {
      return { kind: 'generic', title: '已退出规划模式', status: 'ok', summary: String(meta.summary ?? '') };
    },
  });

  const previewPageCaptureTool = buildTool({
    name: 'preview_page_capture',
    description:
      'Render a local HTML file (workspace-relative or absolute path) or localhost dev server URL inside a silent hidden headless window, returning a compressed screenshot image for visual inspection alongside all runtime console.error and uncaught page exceptions. Always prefer this native tool over writing external Chrome/PowerShell screenshot scripts.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Local HTML file path (e.g. "index.html") or local http://127.0.0.1:PORT URL',
        },
        width: {
          type: 'number',
          description: 'Viewport width in CSS pixels (default 1280, range 320-1920)',
        },
        height: {
          type: 'number',
          description: 'Viewport height in CSS pixels (default 800, range 240-1440)',
        },
        waitMs: {
          type: 'number',
          description: 'Optional settle delay after page load in ms (default 800, max 5000)',
        },
      },
      required: ['target'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 30_000,
    async execute(args, ctx) {
      const rawTarget = String(args.target ?? '').trim();
      if (!rawTarget) throw new Error('target is required');

      const width = Math.max(320, Math.min(1920, Math.round(Number(args.width) || 1280)));
      const height = Math.max(240, Math.min(1440, Math.round(Number(args.height) || 800)));
      const waitMs = Math.max(0, Math.min(5000, Math.round(Number(args.waitMs ?? 800))));

      let resolvedTarget = rawTarget;
      if (/^https?:\/\//i.test(rawTarget)) {
        const parsed = new URL(rawTarget);
        const h = parsed.hostname.toLowerCase();
        if (h !== 'localhost' && h !== '127.0.0.1' && h !== '::1') {
          throw new Error(`preview_page_capture only permits local files or localhost URLs, got "${h}"`);
        }
      } else {
        const cleanPath = rawTarget.replace(/^file:\/\/\/?/i, '');
        resolvedTarget = resolvePathInWorkspace(cleanPath, ctx.workspacePath);
        if (!fs.existsSync(resolvedTarget)) {
          throw new Error(`Target file not found: ${resolvedTarget}`);
        }
      }

      if (!ctx.capturePage) {
        return {
          ok: false,
          url: resolvedTarget,
          viewport: { width, height },
          consoleErrors: [],
          pageErrors: [],
          consoleWarnings: [],
          error: 'Headless page capture requires the Electron desktop host runtime.',
        } as any;
      }

      const cap = await ctx.capturePage({
        target: resolvedTarget,
        workspacePath: ctx.workspacePath,
        width,
        height,
        waitMs,
      });
      return cap as any;
    },
    renderForModel(_args, out: any) {
      const lines: string[] = [
        `Headless preview capture (${out.ok ? 'OK' : 'FAILED'}): ${out.url}`,
        `Viewport: ${out.viewport?.width ?? 1280}x${out.viewport?.height ?? 800}`,
      ];
      if (out.title) lines.push(`Title: ${out.title}`);
      if (out.domSummary) lines.push(`DOM: ${out.domSummary}`);
      const consoleErrors: string[] = Array.isArray(out.consoleErrors) ? out.consoleErrors : [];
      const pageErrors: string[] = Array.isArray(out.pageErrors) ? out.pageErrors : [];
      const consoleWarnings: string[] = Array.isArray(out.consoleWarnings) ? out.consoleWarnings : [];
      lines.push(`Console errors (${consoleErrors.length}): ${consoleErrors.length ? consoleErrors.slice(0, 10).join(' | ') : 'none'}`);
      lines.push(`Uncaught page errors (${pageErrors.length}): ${pageErrors.length ? pageErrors.slice(0, 10).join(' | ') : 'none'}`);
      if (consoleWarnings.length > 0) {
        lines.push(`Console warnings (${consoleWarnings.length}): ${consoleWarnings.slice(0, 5).join(' | ')}`);
      }
      if (out.error) lines.push(`Error: ${out.error}`);

      const blocks: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; mimeType: string; base64: string; sourceTool?: string }
      > = [{ type: 'text', text: lines.join('\n') }];

      if (typeof out.imageBase64 === 'string' && out.imageBase64.length > 0) {
        blocks.push({
          type: 'image',
          mimeType: out.mimeType || 'image/jpeg',
          base64: out.imageBase64,
          sourceTool: 'preview_page_capture',
        });
      }
      return blocks;
    },
    presentCall(args) {
      return { kind: 'web', title: '静默视觉自检', path: String(args.target ?? ''), url: String(args.target ?? '') };
    },
    presentResult(_args, meta: any) {
      const errs =
        (Array.isArray(meta?.consoleErrors) ? meta.consoleErrors.length : 0) +
        (Array.isArray(meta?.pageErrors) ? meta.pageErrors.length : 0);
      const vw = Number(meta?.viewport?.width ?? 1280);
      const vh = Number(meta?.viewport?.height ?? 800);
      const summary = meta?.ok
        ? errs === 0
          ? `截图完成 · 无控制台报错 (${vw}x${vh})`
          : `截图完成 · 检测到 ${errs} 条报错`
        : String(meta?.error ?? '截图失败');
      const cardMeta: Record<string, any> = {
        width: vw,
        height: vh,
      };
      if (typeof meta?.mimeType === 'string' && meta.mimeType) {
        cardMeta.captureMimeType = meta.mimeType;
      }
      if (typeof meta?.captureAttachmentId === 'string' && meta.captureAttachmentId) {
        cardMeta.captureAttachmentId = meta.captureAttachmentId;
      }
      if (typeof meta?.captureMediaUrl === 'string' && meta.captureMediaUrl) {
        cardMeta.captureMediaUrl = meta.captureMediaUrl;
      }
      if (typeof meta?.captureLocalPath === 'string' && meta.captureLocalPath) {
        cardMeta.captureLocalPath = meta.captureLocalPath;
      }
      if (typeof meta?.title === 'string' && meta.title) {
        cardMeta.pageTitle = meta.title;
      }
      return {
        kind: 'web',
        title: '静默视觉自检',
        status: meta?.ok ? 'ok' : 'error',
        path: String(meta?.url ?? ''),
        summary,
        content: [
          summary,
          ...(Array.isArray(meta?.consoleErrors) ? meta.consoleErrors.map((e: string) => `[console.error] ${e}`) : []),
          ...(Array.isArray(meta?.pageErrors) ? meta.pageErrors.map((e: string) => `[pageerror] ${e}`) : []),
        ].join('\n'),
        meta: cardMeta,
      };
    },
  });

  return [
    readFileTool,
    listDirTool,
    globFilesTool,
    searchFilesTool,
    writeFileTool,
    editFileTool,
    runShellTool,
    webFetchTool,
    previewPageCaptureTool,
    todoWriteTool,
    exitPlanModeTool,
  ];
}
