export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export const WIDER_MODES: readonly SandboxMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
] as const;

export interface EscalationRequest {
  sandbox_permissions: SandboxMode;
  justification: string;
}

export type TerminalKind = 'cmd' | 'powershell' | 'pwsh' | 'git-bash' | 'zsh' | 'bash' | 'sh';

export interface DetectedTerminal {
  id: string;
  kind: TerminalKind;
  label: string;
  executable: string;
  recommended?: boolean;
  syntaxHint: string;
}

export interface SandboxExecutionOptions {
  command: string;
  cwd: string;
  workspacePath: string;
  sessionTempDir: string;
  mode: SandboxMode;
  timeoutMs: number;
  env: Record<string, string>;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  terminalId?: string | null;
  terminal?: DetectedTerminal;
}

export interface SandboxExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  mechanism: string;
  truncated: boolean;
  workspaceWriteSid?: string;
  tempWriteSid?: string;
  terminalId?: string;
  terminalLabel?: string;
}

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  mechanism: 'windows-restricted-token' | 'linux-bwrap-landlock' | 'macos-seatbelt' | 'posix-fallback';
  kernelIsolationAvailable: boolean;
  details: string;
}
