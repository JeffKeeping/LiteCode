import fs from 'node:fs';
import path from 'node:path';
import { executeInOsSandbox } from '@lite-agent/sandbox';
import { buildTool } from './factory.js';
import type { BuiltTool } from './types.js';

function resolvePathInWorkspace(rawPath: string, workspacePath: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(workspacePath, rawPath);
}

function computeLineDiffStats(before: string, after: string): { addedLines: number; removedLines: number } {
  const a = before === '' ? [] : before.split(/\r?\n/);
  const b = after === '' ? [] : after.split(/\r?\n/);
  if (a.length === 0) return { addedLines: b.length, removedLines: 0 };
  if (b.length === 0) return { addedLines: 0, removedLines: a.length };

  // Fast trim common prefix & suffix, then LCS on small slice or multiset fallback for large files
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

  if (midA.length * midB.length <= 250_000) {
    const m = midA.length;
    const n = midB.length;
    let prev = new Uint32Array(n + 1);
    let curr = new Uint32Array(n + 1);
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        curr[j] = midA[i - 1] === midB[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
      curr.fill(0);
    }
    const lcs = prev[n]!;
    return { addedLines: n - lcs, removedLines: m - lcs };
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

export function createBuiltinTools(): BuiltTool<any, any>[] {
  const readFileTool = buildTool({
    name: 'read_file',
    description: 'Read a text file from disk (supports optional 1-indexed startLine/endLine range).',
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
        totalLines: lines.length,
        startLine: start,
        endLine: end,
        content: slice,
      };
    },
    renderForModel(_args, out: any) {
      return [
        {
          type: 'text',
          text: `File: ${out.path} (lines ${out.startLine}-${out.endLine} of ${out.totalLines})\n${out.content}`,
        },
      ];
    },
    presentCall(args) {
      return { kind: 'read', title: '读取文件', path: String(args.path) };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'read',
        title: `读取 ${path.basename(String(meta.path ?? ''))}`,
        status: 'ok',
        path: String(meta.path ?? ''),
        summary: `第 ${meta.startLine}-${meta.endLine} 行 / 共 ${meta.totalLines} 行`,
        content: String(meta.content ?? '').slice(0, 6000),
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
      const queryLower = String(args.query).toLowerCase();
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
      return { query: String(args.query), root, matches };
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

      const before = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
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

      const diffStats = computeLineDiffStats(before, after);
      return {
        path: fullPath,
        bytesWritten: Buffer.byteLength(after, 'utf8'),
        before: before.slice(0, 120_000),
        after: after.slice(0, 120_000),
        addedLines: diffStats.addedLines,
        removedLines: diffStats.removedLines,
      };
    },
    renderForModel(_args, out: any) {
      return [{ type: 'text', text: `Wrote ${out.bytesWritten} bytes to ${out.path}` }];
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
      if (!before.includes(target)) {
        throw new Error(`Target snippet not found in "${fullPath}"`);
      }
      const after = before.replace(target, replacement);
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

      const diffStats = computeLineDiffStats(target, replacement);
      return {
        path: fullPath,
        before: before.slice(0, 120_000),
        after: after.slice(0, 120_000),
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
    description: 'Execute a shell command inside the OS-level sandbox.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        sandbox_permissions: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Optional escalation mode (must pair with justification)',
        },
        justification: { type: 'string', description: 'Why this command or escalation is needed' },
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
      const res = await executeInOsSandbox({
        command: String(args.command),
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
        command: String(args.command),
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        timedOut: res.timedOut,
        mechanism: res.mechanism,
        terminalId: res.terminalId ?? 'default',
        terminalLabel: res.terminalLabel ?? res.mechanism,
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
      return { kind: 'terminal', title: '终端执行', command: String(args.command) };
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
    timeoutMs: 25_000,
    async execute(args, ctx) {
      const rawUrl = String(args.url);
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported protocol: ${parsed.protocol}`);
      }
      const host = parsed.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      ) {
        throw new Error(`SSRF blocked: private or loopback host "${host}" is forbidden.`);
      }
      const res = await fetch(rawUrl, { signal: ctx.signal });
      const text = (await res.text()).slice(0, 32_000);
      return { url: rawUrl, status: res.status, content: text };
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
    description: 'Update the session structured task checklist displayed in the Inspector.',
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
            },
            required: ['id', 'text', 'status'],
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
      const todos = Array.isArray(args.todos) ? args.todos : [];
      ctx.emitSessionEvent?.('todo/update', { todos });
      return { count: todos.length, todos };
    },
    renderForModel(_args, out: any) {
      return [{ type: 'text', text: `Updated ${out.count} todo items.` }];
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

  return [
    readFileTool,
    listDirTool,
    searchFilesTool,
    writeFileTool,
    editFileTool,
    runShellTool,
    webFetchTool,
    todoWriteTool,
    exitPlanModeTool,
  ];
}
