import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface DiscoveredInstructionFile {
  path: string;
  sha256: string;
  content: string;
}

export interface DiscoveredWorkspaceInstructions {
  combinedHash: string;
  files: DiscoveredInstructionFile[];
  formattedBlock: string;
}

const INSTRUCTION_FILENAMES = [
  'AGENTS.md',
  'CLAUDE.md',
  path.join('.litecode', 'rules.md'),
  path.join('.litecode', 'instructions.md'),
];

const MAX_ANCESTOR_DEPTH = 4;
const MAX_TOTAL_CHARS = 12_000;

/**
 * Round-28 (OpenCode-inspired Hierarchical Instruction Discovery):
 * Walks upward from the active workspace (up to 4 ancestor levels) discovering `AGENTS.md`,
 * `CLAUDE.md`, and `.litecode/rules.md`. Caches by combined SHA-256 so unchanged rules never
 * invalidate prompt KV cache or duplicate context tokens!
 */
export function discoverWorkspaceInstructions(
  workspacePath: string | null | undefined
): DiscoveredWorkspaceInstructions | null {
  if (!workspacePath || !workspacePath.trim()) return null;
  const startDir = path.resolve(workspacePath.trim());
  if (!fs.existsSync(startDir)) return null;

  const dirsToCheck: string[] = [];
  let cur = startDir;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    dirsToCheck.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    // Stop walking upward once we hit a git root (keep root included)
    if (depth > 0 && fs.existsSync(path.join(cur, '.git'))) break;
    cur = parent;
  }

  // Order from outermost ancestor -> innermost workspace so closer rules override broader ones
  dirsToCheck.reverse();

  const seenPaths = new Set<string>();
  const files: DiscoveredInstructionFile[] = [];
  let remainingChars = MAX_TOTAL_CHARS;

  for (const dir of dirsToCheck) {
    if (remainingChars <= 0) break;
    for (const rel of INSTRUCTION_FILENAMES) {
      const full = path.join(dir, rel);
      const normKey = process.platform === 'win32' ? full.toLowerCase() : full;
      if (seenPaths.has(normKey)) continue;
      seenPaths.add(normKey);

      try {
        if (!fs.existsSync(full)) continue;
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) continue;
        const raw = fs.readFileSync(full, 'utf8').trim();
        if (!raw) continue;
        const trimmed = raw.slice(0, remainingChars);
        remainingChars -= trimmed.length;
        const sha256 = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');
        files.push({ path: full, sha256, content: trimmed });
      } catch {
        // ignore unreadable rule file
      }
      if (remainingChars <= 0) break;
    }
  }

  if (files.length === 0) return null;

  const combinedHash = crypto
    .createHash('sha256')
    .update(files.map((f) => `${f.path}:${f.sha256}`).join('\n'))
    .digest('hex');

  const formattedBlock = [
    '<workspace-instructions>',
    'Follow these repository-scoped instructions discovered in the workspace hierarchy:',
    ...files.map((f) => `## ${path.basename(f.path)} (${f.path})\n${f.content}`),
    '</workspace-instructions>',
  ].join('\n\n');

  return { combinedHash, files, formattedBlock };
}
