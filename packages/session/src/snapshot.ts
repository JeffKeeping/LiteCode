import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SnapshotDiffFile {
  path: string;
  added: number;
  removed: number;
}

/**
 * Round-28 (OpenCode-inspired Hidden Git-Tree Snapshot Store):
 * Captures lightweight content-addressed filesystem snapshots under `<dataDir>/snapshots/<wsHash>`
 * using an isolated `GIT_DIR` + `GIT_WORK_TREE` bare repo — NEVER touching or polluting the user's
 * own `.git` directory or staging area! Enables atomic turn-level `/undo` file rollback & exact diffs.
 */
export class WorkspaceSnapshotStore {
  private readonly rootDir: string;
  private gitAvailable: boolean | null = null;

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, 'snapshots');
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private getGitDirForWorkspace(workspacePath: string): string {
    const resolved = path.resolve(workspacePath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    return path.join(this.rootDir, hash);
  }

  private async isGitReady(): Promise<boolean> {
    if (this.gitAvailable !== null) return this.gitAvailable;
    try {
      await execFileAsync('git', ['--version'], { timeout: 3000, windowsHide: true });
      this.gitAvailable = true;
    } catch {
      this.gitAvailable = false;
    }
    return this.gitAvailable;
  }

  private async runGit(
    gitDir: string,
    workspacePath: string,
    args: string[],
    timeoutMs = 8000
  ): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.safecrlf=false',
        '-c',
        'core.quotepath=false',
        '--git-dir',
        gitDir,
        '--work-tree',
        workspacePath,
        ...args,
      ],
      {
        cwd: workspacePath,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }
    );
  }

  private async ensureInitialized(workspacePath: string): Promise<string | null> {
    if (!workspacePath || !fs.existsSync(workspacePath)) return null;
    if (!(await this.isGitReady())) return null;
    const gitDir = this.getGitDirForWorkspace(workspacePath);
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
      fs.mkdirSync(gitDir, { recursive: true });
      await execFileAsync('git', ['init', '--bare', gitDir], {
        timeout: 4000,
        windowsHide: true,
      });
      // Ignore heavy build/dependency folders & nested .git inside snapshot index
      const excludePath = path.join(gitDir, 'info', 'exclude');
      fs.mkdirSync(path.dirname(excludePath), { recursive: true });
      fs.writeFileSync(
        excludePath,
        [
          '.git/',
          'node_modules/',
          'dist/',
          'build/',
          'release/',
          'target/',
          '.next/',
          '__pycache__/',
          '*.exe',
          '*.asar',
        ].join('\n') + '\n',
        'utf8'
      );
    }
    return gitDir;
  }

  /**
   * Captures current workspace file state as an immutable Git tree hash (non-destructive).
   * Returns null if git is unavailable or workspace is inaccessible.
   */
  async capture(workspacePath: string): Promise<string | null> {
    try {
      const resolved = path.resolve(workspacePath);
      const gitDir = await this.ensureInitialized(resolved);
      if (!gitDir) return null;
      await this.runGit(gitDir, resolved, ['add', '-A']);
      const { stdout } = await this.runGit(gitDir, resolved, ['write-tree']);
      const treeHash = stdout.trim();
      return /^[0-9a-f]{40}$/i.test(treeHash) ? treeHash : null;
    } catch {
      return null;
    }
  }

  /**
   * Lists changed files + added/removed line counts between two captured snapshot trees.
   */
  async diffTrees(
    workspacePath: string,
    fromTree: string,
    toTree: string
  ): Promise<SnapshotDiffFile[]> {
    try {
      const resolved = path.resolve(workspacePath);
      const gitDir = await this.ensureInitialized(resolved);
      if (!gitDir) return [];
      const { stdout } = await this.runGit(gitDir, resolved, [
        'diff-tree',
        '-r',
        '--numstat',
        fromTree,
        toTree,
      ]);
      const files: SnapshotDiffFile[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0]!, 10) || 0;
        const removed = parts[1] === '-' ? 0 : Number.parseInt(parts[1]!, 10) || 0;
        const relPath = parts.slice(2).join('\t').trim();
        if (relPath) files.push({ path: relPath, added, removed });
      }
      return files;
    } catch {
      return [];
    }
  }

  /**
   * Restores the workspace cleanly back to `targetTree`, reverting modified files and deleting
   * files newly created after `targetTree` (computed against current state).
   */
  async restoreTree(
    workspacePath: string,
    targetTree: string
  ): Promise<{ restored: boolean; restoredFiles: string[]; removedFiles: string[] }> {
    try {
      const resolved = path.resolve(workspacePath);
      const gitDir = await this.ensureInitialized(resolved);
      if (!gitDir) return { restored: false, restoredFiles: [], removedFiles: [] };

      // Capture current state first so we know which files were newly created after targetTree
      const currentTree = await this.capture(resolved);
      const restoredFiles: string[] = [];
      const removedFiles: string[] = [];

      if (currentTree && currentTree !== targetTree) {
        const { stdout } = await this.runGit(gitDir, resolved, [
          'diff-tree',
          '-r',
          '--name-status',
          targetTree,
          currentTree,
        ]);
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const parts = line.split('\t');
          const status = parts[0]?.trim() ?? '';
          const relPath = parts.slice(1).join('\t').trim();
          if (!relPath) continue;
          if (status.startsWith('A')) {
            // File did not exist in targetTree -> remove it
            const full = path.resolve(resolved, relPath);
            if (full.startsWith(resolved) && fs.existsSync(full)) {
              fs.rmSync(full, { force: true });
              removedFiles.push(relPath);
            }
          } else {
            restoredFiles.push(relPath);
          }
        }
      }

      // Restore all tracked files in targetTree back onto work-tree
      await this.runGit(gitDir, resolved, ['read-tree', targetTree]);
      await this.runGit(gitDir, resolved, ['checkout-index', '-a', '-f']);
      return { restored: true, restoredFiles, removedFiles };
    } catch {
      return { restored: false, restoredFiles: [], removedFiles: [] };
    }
  }
}
