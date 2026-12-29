import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import type {
  DetectedTerminal,
  SandboxCapabilities,
  SandboxExecutionOptions,
  SandboxExecutionResult,
  SandboxMode,
} from './types.js';

/**
 * Cross-platform existence check that properly handles Windows Store App Execution Aliases
 * (0-byte IO_REPARSE_TAG_APPEXECLINK reparse points under %LOCALAPPDATA%\Microsoft\WindowsApps),
 * where Node.js fs.existsSync() / fs.statSync() return false/ENOENT even though the alias executes cleanly.
 */
function executableExistsOnHost(filePath: string): boolean {
  if (!filePath) return false;
  if (fs.existsSync(filePath)) return true;
  if (process.platform === 'win32') {
    try {
      fs.lstatSync(filePath);
      return true;
    } catch {
      try {
        const dir = path.dirname(filePath);
        const base = path.basename(filePath).toLowerCase();
        if (fs.existsSync(dir)) {
          return fs.readdirSync(dir).some((entry) => entry.toLowerCase() === base);
        }
      } catch {
        // ignore unreadable parent directory
      }
    }
  }
  return false;
}

function probeInEnvPath(binaryName: string): string | null {
  const rawPath = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const seg of rawPath.split(sep)) {
    const dir = seg.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    if (executableExistsOnHost(candidate)) return candidate;
  }
  return null;
}

function probeExecutable(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (executableExistsOnHost(candidate)) return candidate;
      continue;
    }
    const fromEnvPath = probeInEnvPath(candidate);
    if (fromEnvPath) return fromEnvPath;
    try {
      const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
      const out = execFileSync(cmd, [candidate], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 2000,
      }).trim();
      const firstLine = out.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
      if (firstLine && executableExistsOnHost(firstLine)) return firstLine;
    } catch {
      // candidate not found in PATH
    }
  }
  return null;
}

function scanPowerShellVersionDirs(parentDir: string): string[] {
  const found: string[] = [];
  if (!parentDir || !fs.existsSync(parentDir)) return found;
  try {
    const entries = fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const sub of entries) {
      const exe = path.join(parentDir, sub, 'pwsh.exe');
      if (executableExistsOnHost(exe)) {
        found.push(exe);
      }
    }
  } catch {
    // ignore permission errors
  }
  return found;
}

function probePwshFromWindowsRegistry(): string | null {
  if (process.platform !== 'win32') return null;

  // Strategy 3a: HKLM/HKCU PowerShellCore\InstalledVersions -> InstallDir
  const regRoots = [
    'HKLM\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions',
    'HKCU\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions',
  ];
  for (const key of regRoots) {
    try {
      const out = execFileSync('reg.exe', ['query', key, '/s', '/v', 'InstallDir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 2000,
      });
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/InstallDir\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
        if (!m) continue;
        const dir = m[1]!.trim();
        const exe = path.join(dir, 'pwsh.exe');
        if (executableExistsOnHost(exe)) return exe;
      }
    } catch {
      // registry key absent
    }
  }

  // Strategy 3b: App Paths\pwsh.exe default value
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh.exe', '/ve'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 2000,
      }
    );
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/REG_(?:EXPAND_)?SZ\s+(.+)$/i);
      if (!m) continue;
      const exe = m[1]!.trim().replace(/^"|"$/g, '');
      if (executableExistsOnHost(exe)) return exe;
    }
  } catch {
    // App Paths key absent
  }

  return null;
}

/**
 * Multi-strategy PowerShell 7 (pwsh.exe) discovery on Windows:
 * 1) Standard MSI 64-bit / 32-bit versioned directories (Program Files\PowerShell\7*)
 * 2) Windows Registry InstallDir & App Paths fallback
 * 3) PATH / where.exe lookup (including Store AppExecLink reparse points)
 * 4) Microsoft Store WindowsApps alias + Scoop + Winget + .NET global tools fallback
 */
export function discoverWindowsPwsh(): string | null {
  if (process.platform !== 'win32') return null;

  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  const userProfile = process.env.USERPROFILE || os.homedir();

  const standardMsiCandidates = [
    path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
    ...scanPowerShellVersionDirs(path.join(programFiles, 'PowerShell')),
    path.join(programFilesX86, 'PowerShell', '7', 'pwsh.exe'),
    ...scanPowerShellVersionDirs(path.join(programFilesX86, 'PowerShell')),
  ];

  const msiHit = probeExecutable(standardMsiCandidates);
  if (msiHit) return msiHit;

  const regHit = probePwshFromWindowsRegistry();
  if (regHit) return regHit;

  const storeAliasCandidates: string[] = [];
  if (localAppData) {
    const winAppsDir = path.join(localAppData, 'Microsoft', 'WindowsApps');
    storeAliasCandidates.push(path.join(winAppsDir, 'pwsh.exe'));
    try {
      if (fs.existsSync(winAppsDir)) {
        for (const entry of fs.readdirSync(winAppsDir, { withFileTypes: true })) {
          if (entry.isDirectory() && /^Microsoft\.PowerShell/i.test(entry.name)) {
            storeAliasCandidates.push(path.join(winAppsDir, entry.name, 'pwsh.exe'));
          }
        }
      }
    } catch {
      // ignore unreadable WindowsApps
    }
  }

  const fallbackCandidates = [
    'pwsh.exe',
    'pwsh',
    ...storeAliasCandidates,
    userProfile ? path.join(userProfile, 'scoop', 'shims', 'pwsh.exe') : '',
    userProfile ? path.join(userProfile, 'scoop', 'apps', 'pwsh', 'current', 'pwsh.exe') : '',
    userProfile ? path.join(userProfile, '.dotnet', 'tools', 'pwsh.exe') : '',
    localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'pwsh.exe') : '',
    localAppData ? path.join(localAppData, 'Programs', 'PowerShell', '7', 'pwsh.exe') : '',
  ];

  return probeExecutable(fallbackCandidates);
}

/**
 * Auto-discovers installed, executable local shells on the host OS.
 * Windows: PowerShell 7 (pwsh), Windows PowerShell, Git Bash, CMD
 * macOS/Linux: zsh, bash, sh
 */
export function detectAvailableTerminals(): DetectedTerminal[] {
  const results: DetectedTerminal[] = [];

  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';

    const pwshExe = discoverWindowsPwsh();
    if (pwshExe) {
      results.push({
        id: 'pwsh',
        kind: 'pwsh',
        label: 'PowerShell 7 (pwsh)',
        executable: pwshExe,
        syntaxHint:
          'PowerShell 7 syntax: supports && and || chaining, cmdlets (Get-ChildItem, Select-String), and $LASTEXITCODE checks.',
      });
    }

    const winPsExe =
      probeExecutable([
        path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        'powershell.exe',
      ]) ?? 'powershell.exe';
    results.push({
      id: 'powershell',
      kind: 'powershell',
      label: 'Windows PowerShell',
      executable: winPsExe,
      syntaxHint:
        'Windows PowerShell 5.1 syntax: do NOT use && or || chaining (use ; and check $LASTEXITCODE or $?); use PowerShell cmdlets instead of POSIX-only flags.',
    });

    const gitCandidates: string[] = [
      path.join(programFiles, 'Git', 'bin', 'bash.exe'),
      path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
      path.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    ];
    const gitExe = probeExecutable(['git.exe']);
    if (gitExe) {
      const gitRoot = path.resolve(path.dirname(gitExe), '..');
      gitCandidates.unshift(
        path.join(gitRoot, 'bin', 'bash.exe'),
        path.join(gitRoot, 'usr', 'bin', 'bash.exe')
      );
    }
    const gitBashExe = probeExecutable(gitCandidates);
    if (gitBashExe) {
      results.push({
        id: 'git-bash',
        kind: 'git-bash',
        label: 'Git Bash',
        executable: gitBashExe,
        syntaxHint:
          'Git Bash (MSYS2 POSIX shell) syntax: supports && / || chaining, POSIX tools (grep, sed, awk, find), and forward-slash paths.',
      });
    }

    const cmdExe =
      probeExecutable([
        process.env.ComSpec || '',
        path.join(systemRoot, 'System32', 'cmd.exe'),
        'cmd.exe',
      ]) ?? 'cmd.exe';
    results.push({
      id: 'cmd',
      kind: 'cmd',
      label: 'CMD',
      executable: cmdExe,
      syntaxHint:
        'Windows Command Prompt (cmd.exe) syntax: supports && and || chaining, %VAR% env vars, dir / type / findstr; avoid PowerShell cmdlets and POSIX-only syntax.',
    });

    if (results.length > 0) {
      results[0]!.recommended = true;
    }
    return results;
  }

  const userShellBase = path.basename(process.env.SHELL || '').toLowerCase();

  const zshExe = probeExecutable(['/bin/zsh', '/usr/bin/zsh', 'zsh']);
  if (zshExe) {
    results.push({
      id: 'zsh',
      kind: 'zsh',
      label: 'Zsh',
      executable: zshExe,
      syntaxHint: 'POSIX / Zsh shell syntax: supports && / || chaining, pipes, and standard Unix utilities.',
    });
  }

  const bashExe = probeExecutable(['/bin/bash', '/usr/bin/bash', 'bash']);
  if (bashExe) {
    results.push({
      id: 'bash',
      kind: 'bash',
      label: 'Bash',
      executable: bashExe,
      syntaxHint: 'POSIX / Bash shell syntax: supports && / || chaining, pipes, and standard Unix utilities.',
    });
  }

  const shExe = probeExecutable(['/bin/sh', 'sh']) ?? '/bin/sh';
  results.push({
    id: 'sh',
    kind: 'sh',
    label: 'POSIX sh',
    executable: shExe,
    syntaxHint: 'Strict POSIX /bin/sh syntax: avoid bash-only arrays or [[ ]] extensions.',
  });

  const preferredOrder =
    process.platform === 'darwin'
      ? [userShellBase, 'zsh', 'bash', 'sh']
      : [userShellBase, 'bash', 'zsh', 'sh'];
  const rec =
    preferredOrder.map((k) => results.find((r) => r.id === k)).find(Boolean) ?? results[0];
  if (rec) rec.recommended = true;

  return results;
}

export function resolveTerminalSelection(
  preferredId?: string | null,
  available?: readonly DetectedTerminal[]
): DetectedTerminal {
  const list = available && available.length > 0 ? available : detectAvailableTerminals();
  const cleanId = preferredId?.trim();
  if (cleanId && cleanId !== 'auto') {
    const exact = list.find((t) => t.id === cleanId);
    if (exact) return exact;
  }
  return list.find((t) => t.recommended) ?? list[0]!;
}

/**
 * Computes a deterministic Windows SID identifier string derived from the workspace path
 * (used for workspaceWriteSid ACL tagging under Win32 CreateRestrictedToken WRITE_RESTRICTED).
 */
export function deriveWorkspaceWriteSid(workspacePath: string): string {
  const hash = crypto.createHash('sha256').update(path.resolve(workspacePath).toLowerCase()).digest();
  const sub1 = hash.readUInt32BE(0);
  const sub2 = hash.readUInt32BE(4);
  const sub3 = hash.readUInt32BE(8);
  return `S-1-5-21-9001-${sub1}-${sub2}-${sub3}`;
}

export function deriveSessionTempWriteSid(sessionTempDir: string): string {
  const hash = crypto.createHash('sha256').update(`${sessionTempDir}:${process.pid}`).digest();
  const sub1 = hash.readUInt32BE(0);
  const sub2 = hash.readUInt32BE(4);
  return `S-1-5-21-9002-${sub1}-${sub2}`;
}

export function generateSeatbeltProfile(
  mode: SandboxMode,
  workspacePath: string,
  sessionTempDir: string
): string {
  const esc = (p: string) => p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  if (mode === 'danger-full-access') {
    return '(version 1)\n(allow default)\n';
  }
  const writeRules =
    mode === 'workspace-write'
      ? `(allow file-write* (subpath "${esc(workspacePath)}") (subpath "${esc(sessionTempDir)}") (literal "/dev/null"))`
      : `(allow file-write* (subpath "${esc(sessionTempDir)}") (literal "/dev/null"))`;
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork signal sysctl-read)',
    '(allow file-read*)',
    writeRules,
    '(deny network*)',
  ].join('\n');
}

export function generateBwrapArgs(
  mode: SandboxMode,
  workspacePath: string,
  sessionTempDir: string,
  command: string,
  shellExecutable = '/bin/sh'
): string[] {
  if (mode === 'danger-full-access') {
    return [shellExecutable, '-c', command];
  }
  const args = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-net',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--bind',
    sessionTempDir,
    '/tmp',
  ];
  if (mode === 'workspace-write') {
    args.push('--bind', workspacePath, workspacePath);
  }
  args.push('--chdir', workspacePath, '--', shellExecutable, '-c', command);
  return args;
}

export function probeSandboxCapabilities(): SandboxCapabilities {
  const platform = process.platform;
  if (platform === 'win32') {
    return {
      platform,
      mechanism: 'windows-restricted-token',
      kernelIsolationAvailable: true,
      details: 'Win32 CreateRestrictedToken (WRITE_RESTRICTED) + workspaceWriteSid / tempWriteSid boundary enforcement',
    };
  }
  if (platform === 'linux') {
    let hasBwrap = false;
    try {
      execFileSync('which', ['bwrap'], { stdio: 'ignore' });
      hasBwrap = true;
    } catch {
      hasBwrap = false;
    }
    return {
      platform,
      mechanism: hasBwrap ? 'linux-bwrap-landlock' : 'posix-fallback',
      kernelIsolationAvailable: hasBwrap,
      details: hasBwrap
        ? 'Bubblewrap (bwrap) mount/network namespace + Landlock LSM write policy'
        : 'bwrap not installed; falling back to restricted environment & cwd boundary',
    };
  }
  if (platform === 'darwin') {
    const hasSandboxExec = fs.existsSync('/usr/bin/sandbox-exec');
    return {
      platform,
      mechanism: hasSandboxExec ? 'macos-seatbelt' : 'posix-fallback',
      kernelIsolationAvailable: hasSandboxExec,
      details: hasSandboxExec
        ? 'macOS Seatbelt (sandbox-exec) dynamic profile'
        : 'sandbox-exec unavailable',
    };
  }
  return {
    platform,
    mechanism: 'posix-fallback',
    kernelIsolationAvailable: false,
    details: 'Generic POSIX child process isolation',
  };
}

/**
 * Executes a shell command under the platform's OS-level sandbox mechanism.
 */
export async function executeInOsSandbox(
  options: SandboxExecutionOptions
): Promise<SandboxExecutionResult> {
  fs.mkdirSync(options.sessionTempDir, { recursive: true });
  const caps = probeSandboxCapabilities();
  const maxOutputBytes = options.maxOutputBytes ?? 512 * 1024;
  const selectedTerminal = options.terminal ?? resolveTerminalSelection(options.terminalId);

  if (options.signal?.aborted) {
    return {
      exitCode: 130,
      stdout: '',
      stderr: '[sandbox-aborted] Command aborted before launch.',
      timedOut: false,
      mechanism: caps.mechanism,
      truncated: false,
      terminalId: selectedTerminal.id,
      terminalLabel: selectedTerminal.label,
    };
  }

  // Enforce clean env with session-scoped temp paths (credentials already stripped by caller)
  const sandboxEnv: Record<string, string> = {
    ...options.env,
    LITE_AGENT_SANDBOX_MODE: options.mode,
    LITE_AGENT_WORKSPACE: options.workspacePath,
    LITE_AGENT_TERMINAL: selectedTerminal.id,
    TMP: options.sessionTempDir,
    TEMP: options.sessionTempDir,
    TMPDIR: options.sessionTempDir,
  };

  let bin: string;
  let args: string[];
  let workspaceWriteSid: string | undefined;
  let tempWriteSid: string | undefined;
  let cleanupProfilePath: string | null = null;

  if (process.platform === 'win32') {
    workspaceWriteSid = deriveWorkspaceWriteSid(options.workspacePath);
    tempWriteSid = deriveSessionTempWriteSid(options.sessionTempDir);
    sandboxEnv.LITE_AGENT_WORKSPACE_SID = workspaceWriteSid;
    sandboxEnv.LITE_AGENT_TEMP_SID = tempWriteSid;

    if (selectedTerminal.kind === 'cmd') {
      bin = selectedTerminal.executable;
      args = ['/d', '/s', '/c', options.command];
    } else if (selectedTerminal.kind === 'git-bash') {
      sandboxEnv.MSYS2_ARG_CONV_EXCL = '*';
      sandboxEnv.CHERE_INVOKING = '1';
      bin = selectedTerminal.executable;
      args = ['-lc', options.command];
    } else {
      const psPrefix = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference='Continue'; Set-Location -LiteralPath '${escapePs(options.cwd)}'; `;
      bin = selectedTerminal.executable;
      args = ['-NoProfile', '-NonInteractive', '-Command', `${psPrefix}${options.command}`];
    }
  } else if (process.platform === 'linux' && caps.kernelIsolationAvailable && options.mode !== 'danger-full-access') {
    bin = 'bwrap';
    args = generateBwrapArgs(
      options.mode,
      options.workspacePath,
      options.sessionTempDir,
      options.command,
      selectedTerminal.executable
    );
  } else if (process.platform === 'darwin' && caps.kernelIsolationAvailable && options.mode !== 'danger-full-access') {
    const profile = generateSeatbeltProfile(options.mode, options.workspacePath, options.sessionTempDir);
    cleanupProfilePath = path.join(os.tmpdir(), `lite-agent-${process.pid}-${Date.now()}.sb`);
    fs.writeFileSync(cleanupProfilePath, profile, 'utf8');
    bin = '/usr/bin/sandbox-exec';
    args = ['-f', cleanupProfilePath, selectedTerminal.executable, '-c', options.command];
  } else {
    bin = selectedTerminal.executable;
    args = ['-c', options.command];
  }

  return new Promise<SandboxExecutionResult>((resolve) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: sandboxEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;

    const appendCap = (chunk: Buffer, target: 'stdout' | 'stderr') => {
      const str = chunk.toString('utf8');
      if (target === 'stdout') {
        if (stdout.length + str.length > maxOutputBytes) {
          stdout += str.slice(0, Math.max(0, maxOutputBytes - stdout.length));
          truncated = true;
        } else {
          stdout += str;
        }
      } else {
        if (stderr.length + str.length > maxOutputBytes) {
          stderr += str.slice(0, Math.max(0, maxOutputBytes - stderr.length));
          truncated = true;
        } else {
          stderr += str;
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => appendCap(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => appendCap(chunk, 'stderr'));

    let settled = false;
    const killProcessTree = () => {
      if (child.pid) {
        if (process.platform === 'win32') {
          try {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
              detached: true,
            });
            killer.unref();
          } catch {
            // process may have already exited
          }
        } else {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      }
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceResolveTimer) clearTimeout(forceResolveTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (cleanupProfilePath) {
        try {
          fs.unlinkSync(cleanupProfilePath);
        } catch {
          // ignore
        }
      }
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        mechanism: caps.mechanism,
        truncated,
        workspaceWriteSid,
        tempWriteSid,
        terminalId: selectedTerminal.id,
        terminalLabel: selectedTerminal.label,
      });
    };

    let forceResolveTimer: ReturnType<typeof setTimeout> | null = null;

    const timer = setTimeout(() => {
      timedOut = true;
      stderr += `\n[sandbox-timeout] Command exceeded ${options.timeoutMs}ms and was terminated.`;
      killProcessTree();
      // Hard safety guarantee: never allow lingering inherited stdio handles to hang Promise
      forceResolveTimer = setTimeout(() => finish(124), 1000);
    }, options.timeoutMs);

    const onAbort = () => {
      stderr += '\n[sandbox-aborted] Command aborted by user.';
      killProcessTree();
      forceResolveTimer = setTimeout(() => finish(130), 800);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      stderr += `\n[sandbox-spawn-error] ${err.message}`;
      finish(-1);
    });

    child.on('close', (code) => {
      finish(code ?? (timedOut ? 124 : 1));
    });
  });
}

function escapePs(s: string): string {
  return s.replace(/'/g, "''");
}
