import path from 'node:path';
import { isPathWithinRoots } from '@lite-agent/sandbox';
import type { BypassImmuneViolation, PermissionAxes, PermissionEvalInput } from './types.js';

const SENSITIVE_FILE_PATTERNS = [
  /\.credentials\.yaml$/i,
  /[\\/]\.ssh[\\/](id_rsa|id_ed25519|id_ecdsa|authorized_keys)/i,
  /[\\/]\.aws[\\/]credentials$/i,
  /[\\/]\.npmrc$/i,
  /[\\/]AppData[\\/]Local[\\/].*Login Data$/i,
  /^\/etc\/shadow$/i,
  /Windows[\\/]System32[\\/]config[\\/](SAM|SECURITY|SYSTEM)$/i,
];

const CRITICAL_SYSTEM_WRITE_PATTERNS = [
  /^([a-z]:)?[\\/]windows[\\/]/i,
  /^([a-z]:)?[\\/]program files/i,
  /^\/(etc|usr|bin|sbin|boot|sys|proc)\//i,
];

const DANGEROUS_DELETE_PATTERNS = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(\/|~|\$HOME|\*|\.\.)(?=\s|$|['";|&])/i,
  /\bRemove-Item\b.*-Recurse.*-Force.*([a-z]:\\(?=\s|$|['"])|\\Windows|\\Users\\[^\\]+(?=\s|$|['"]))/i,
  /\b(mkfs|format\s+[a-z]:|diskpart|dd\s+if=.*of=\/dev\/)/i,
];

const SECRET_EXFIL_PATTERNS = [
  /\.credentials\.yaml/i,
  /(DEEPSEEK|DASHSCOPE|ZHIPU|OPENAI|ANTHROPIC)_API_KEY/i,
];

const PRIV_ESC_PATTERNS = [
  /\b(sudo|su\s+-|runas|doas)\b/i,
  /Start-Process\b.*-Verb\s+RunAs/i,
  /\bchmod\s+[0-7]*[467][0-7]{3}\b/i,
];

const NET_EXFIL_PATTERNS = [
  /\bcurl\b.*(-d\s*@|--data-binary\s*@|-F\s*[^=]+=@)/i,
  /\bInvoke-WebRequest\b.*-InFile\b/i,
  /\b(nc|ncat|netcat)\b.*(<|\|)/i,
];

/**
 * 9 bypassImmune hard circuit breakers.
 * Always enforced at top priority — even in "完全权限" (danger-full-access + never).
 */
export function runBypassImmuneBreakers(
  input: PermissionEvalInput,
  axes: PermissionAxes
): BypassImmuneViolation | null {
  const command = typeof input.args.command === 'string' ? input.args.command : '';
  const targetPath = extractTargetPath(input.args, input.workspacePath);

  // Breaker 1: Incomplete security check / malformed input
  if (!input.toolName || typeof input.args !== 'object' || input.args === null || Array.isArray(input.args)) {
    return {
      breakerId: 'bypass-immune-1-incomplete-check',
      title: 'Incomplete Security Check',
      reason: 'Tool call lacks valid tool name or structured argument object (Fail-Closed).',
    };
  }

  // Breaker 2: Dangerous recursive delete / wipe
  if (command && DANGEROUS_DELETE_PATTERNS.some((re) => re.test(command))) {
    return {
      breakerId: 'bypass-immune-2-destructive-wipe',
      title: 'Dangerous Recursive Delete Blocked',
      reason: `Command matches catastrophic delete/wipe signature: ${command.slice(0, 120)}`,
    };
  }

  // Breaker 3: Reading sensitive credentials outside workspace
  if (targetPath) {
    const insideWs = input.workspacePath ? isPathWithinRoots(targetPath, [input.workspacePath]) : false;
    if (!insideWs && SENSITIVE_FILE_PATTERNS.some((re) => re.test(targetPath))) {
      return {
        breakerId: 'bypass-immune-3-credential-read',
        title: 'Sensitive Credential Access Blocked',
        reason: `Blocked access to sensitive credential path outside workspace: ${targetPath}`,
      };
    }
  }

  // Breaker 4: Restricted mode boundary violation without escalation
  if (
    axes.sandboxMode === 'read-only' &&
    !input.isReadOnly &&
    !input.escalation?.sandbox_permissions
  ) {
    return {
      breakerId: 'bypass-immune-4-readonly-violation',
      title: 'Read-Only Sandbox Boundary Violation',
      reason: `Mutating tool "${input.toolName}" cannot execute in read-only mode without escalation.`,
    };
  }

  // Breaker 5: Credential / API key exfiltration in command
  if (command && SECRET_EXFIL_PATTERNS.some((re) => re.test(command))) {
    return {
      breakerId: 'bypass-immune-5-secret-exfiltration',
      title: 'Credential Exfiltration Blocked',
      reason: 'Command attempts to inspect or exfiltrate isolated Lite Agent credentials.',
    };
  }

  // Breaker 6: Symlink / workspace escape on write in workspace-write mode
  if (
    axes.sandboxMode === 'workspace-write' &&
    !input.isReadOnly &&
    targetPath &&
    input.workspacePath &&
    !input.escalation?.sandbox_permissions &&
    !isPathWithinRoots(targetPath, [input.workspacePath])
  ) {
    return {
      breakerId: 'bypass-immune-6-workspace-escape',
      title: 'Workspace Write Escape Blocked',
      reason: `Write target "${targetPath}" resolves outside workspace "${input.workspacePath}".`,
    };
  }

  // Breaker 7: System critical path overwrite
  if (!input.isReadOnly && targetPath && CRITICAL_SYSTEM_WRITE_PATTERNS.some((re) => re.test(targetPath))) {
    return {
      breakerId: 'bypass-immune-7-system-overwrite',
      title: 'Critical OS Path Overwrite Blocked',
      reason: `Refused mutation targeting protected OS path: ${targetPath}`,
    };
  }

  // Breaker 8: Privilege escalation command
  if (command && PRIV_ESC_PATTERNS.some((re) => re.test(command))) {
    return {
      breakerId: 'bypass-immune-8-privilege-escalation',
      title: 'Privilege Escalation Command Blocked',
      reason: `Blocked privilege-escalating command: ${command.slice(0, 120)}`,
    };
  }

  // Breaker 9: Unapproved local-file network exfiltration
  if (command && NET_EXFIL_PATTERNS.some((re) => re.test(command))) {
    return {
      breakerId: 'bypass-immune-9-network-exfiltration',
      title: 'Network File Exfiltration Blocked',
      reason: `Blocked command attempting to upload local file payload over network.`,
    };
  }

  return null;
}

export function extractTargetPath(
  args: Record<string, unknown>,
  workspacePath: string | null
): string | null {
  const raw = args.path ?? args.filePath ?? args.targetPath ?? args.file;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  if (path.isAbsolute(raw)) return path.resolve(raw);
  return workspacePath ? path.resolve(workspacePath, raw) : path.resolve(raw);
}
