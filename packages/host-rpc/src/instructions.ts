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

const SINGLE_INSTRUCTION_FILENAMES = [
  'AGENTS.md',
  path.join('.litecode', 'rules.md'),
  path.join('.litecode', 'instructions.md'),
];

const LITE_RULES_DIR = path.join('.lite', 'rules');
const MAX_ANCESTOR_DEPTH = 4;
const MAX_RULES_RECURSION_DEPTH = 4;
const MAX_TOTAL_CHARS = 12_000;

function collectLiteRuleFiles(rulesRoot: string, depth = 0): string[] {
  if (depth > MAX_RULES_RECURSION_DEPTH) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rulesRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(rulesRoot, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectLiteRuleFiles(full, depth + 1));
    } else if (entry.isFile() && /\.(?:md|markdown|txt)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Hierarchical workspace rule discovery:
 * Walks upward from the active workspace (up to 4 ancestor levels, stopping at git root)
 * discovering `AGENTS.md`, `.lite/rules/**`, and `.litecode/rules.md`.
 * Caches by combined SHA-256 so unchanged rules preserve prompt KV cache across turns.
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
    if (depth > 0 && fs.existsSync(path.join(cur, '.git'))) break;
    cur = parent;
  }

  // Order from outermost ancestor -> innermost workspace so closer rules override broader ones
  dirsToCheck.reverse();

  const seenPaths = new Set<string>();
  const files: DiscoveredInstructionFile[] = [];
  let remainingChars = MAX_TOTAL_CHARS;

  const tryReadRuleFile = (full: string) => {
    if (remainingChars <= 0) return;
    const normKey = process.platform === 'win32' ? full.toLowerCase() : full;
    if (seenPaths.has(normKey)) return;
    seenPaths.add(normKey);

    try {
      if (!fs.existsSync(full)) return;
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) return;
      const raw = fs.readFileSync(full, 'utf8').trim();
      if (!raw) return;
      const trimmed = raw.slice(0, remainingChars);
      remainingChars -= trimmed.length;
      const sha256 = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');
      files.push({ path: full, sha256, content: trimmed });
    } catch {
      // ignore unreadable rule file
    }
  };

  for (const dir of dirsToCheck) {
    if (remainingChars <= 0) break;
    for (const rel of SINGLE_INSTRUCTION_FILENAMES) {
      tryReadRuleFile(path.join(dir, rel));
      if (remainingChars <= 0) break;
    }
    const liteRulesRoot = path.join(dir, LITE_RULES_DIR);
    if (remainingChars > 0 && fs.existsSync(liteRulesRoot)) {
      for (const ruleFile of collectLiteRuleFiles(liteRulesRoot)) {
        tryReadRuleFile(ruleFile);
        if (remainingChars <= 0) break;
      }
    }
  }

  if (files.length === 0) return null;

  const combinedHash = crypto
    .createHash('sha256')
    .update(files.map((f) => `${f.path}:${f.sha256}`).join('\n'))
    .digest('hex');

  const formattedBlock = [
    '# Project Rules',
    ...files.map((f) => `## ${path.basename(f.path)} (${f.path})\n${f.content}`),
  ].join('\n\n');

  return { combinedHash, files, formattedBlock };
}
