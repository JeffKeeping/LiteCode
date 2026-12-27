import crypto from 'node:crypto';
import {
  isPathWithinRoots,
  sandboxModeRank,
  validateEscalation,
  type SandboxMode,
} from '@lite-agent/sandbox';
import { extractTargetPath, runBypassImmuneBreakers } from './bypass-immune.js';
import type {
  ApprovalPolicy,
  ApprovalRequestPayload,
  ApprovalResponder,
  DenyRule,
  PermissionAxes,
  PermissionDecision,
  PermissionEvalInput,
  PermissionEvalResult,
  PermissionPreset,
} from './types.js';
import { tightenDecision } from './types.js';

const SAFE_READONLY_SHELL_RE =
  /^\s*(pwd|ls|dir|Get-Location|Get-ChildItem|cat|type|head|tail|git\s+(status|log|diff|branch)|node\s+-v|npm\s+-v|pnpm\s+-v|python\s+--version|echo\s+[^|><&;]+)\s*$/i;

export function presetToAxes(
  preset: Exclude<PermissionPreset, 'custom'>,
  planMode = false,
  autoFastPath = true
): PermissionAxes {
  if (preset === 'full') {
    return {
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      planMode,
      autoFastPath: true,
    };
  }
  if (preset === 'strict') {
    return {
      sandboxMode: 'workspace-write',
      approvalPolicy: 'ask',
      planMode,
      autoFastPath: false,
    };
  }
  return {
    sandboxMode: 'workspace-write',
    approvalPolicy: 'ask',
    planMode,
    autoFastPath,
  };
}

export function axesToPreset(
  axes: Pick<PermissionAxes, 'sandboxMode' | 'approvalPolicy'> & { autoFastPath?: boolean }
): PermissionPreset {
  if (axes.sandboxMode === 'workspace-write' && axes.approvalPolicy === 'ask') {
    return axes.autoFastPath === false ? 'strict' : 'review';
  }
  if (axes.sandboxMode === 'danger-full-access' && axes.approvalPolicy === 'never') return 'full';
  return 'custom';
}

export class PermissionEngine {
  private readonly alwaysDenyRules: DenyRule[] = [];
  private readonly sessionAxes = new Map<string, PermissionAxes>();
  private readonly sessionApprovedTools = new Map<string, Set<string>>();
  private approvalResponder: ApprovalResponder | null = null;

  constructor(initialDenyRules: DenyRule[] = []) {
    this.alwaysDenyRules.push(...initialDenyRules);
  }

  addAlwaysDenyRule(rule: DenyRule): void {
    this.alwaysDenyRules.push(rule);
  }

  setApprovalResponder(responder: ApprovalResponder | null): void {
    this.approvalResponder = responder;
  }

  hasSessionAxes(sessionId: string): boolean {
    return this.sessionAxes.has(sessionId);
  }

  getAxes(sessionId: string): PermissionAxes {
    const existing = this.sessionAxes.get(sessionId);
    if (existing) return { ...existing };
    const defaults = presetToAxes('review');
    this.sessionAxes.set(sessionId, defaults);
    return { ...defaults };
  }

  setAxes(sessionId: string, patch: Partial<PermissionAxes>): PermissionAxes {
    const next: PermissionAxes = { ...this.getAxes(sessionId), ...patch };
    this.sessionAxes.set(sessionId, next);
    return { ...next };
  }

  applyPreset(sessionId: string, preset: Exclude<PermissionPreset, 'custom'>): PermissionAxes {
    const current = this.getAxes(sessionId);
    const next = presetToAxes(preset, current.planMode, preset !== 'strict');
    this.sessionAxes.set(sessionId, next);
    return { ...next };
  }

  /**
   * Pure synchronous policy evaluation (Deny-First -> 9 bypassImmune -> 3-axis -> Auto fast path).
   */
  evaluateStatic(input: PermissionEvalInput): PermissionEvalResult {
    const axes = input.axesOverride ? { ...input.axesOverride } : this.getAxes(input.sessionId);
    try {
      // 1. Always-Deny Rules (highest priority, cannot be overridden)
      const denyHit = this.matchAlwaysDeny(input);
      if (denyHit) {
        return {
          decision: 'deny',
          reason: `Matched alwaysDenyRule "${denyHit.id}": ${denyHit.description}`,
          breakerId: denyHit.id,
          effectiveSandboxMode: axes.sandboxMode,
        };
      }

      // 2. 9 bypassImmune hard circuit breakers (cannot be bypassed even in full access)
      const breaker = runBypassImmuneBreakers(input, axes);
      if (breaker) {
        return {
          decision: 'deny',
          reason: `[${breaker.title}] ${breaker.reason}`,
          breakerId: breaker.breakerId,
          effectiveSandboxMode: axes.sandboxMode,
        };
      }

      // 3. Validate escalation ladder (WIDER_MODES)
      const esc = validateEscalation(axes.sandboxMode, input.escalation);
      if (!esc.ok) {
        return {
          decision: 'deny',
          reason: esc.reason ?? 'Invalid escalation request',
          effectiveSandboxMode: axes.sandboxMode,
        };
      }
      const effectiveMode: SandboxMode =
        input.escalation?.sandbox_permissions &&
        sandboxModeRank(input.escalation.sandbox_permissions) > sandboxModeRank(axes.sandboxMode)
          ? input.escalation.sandbox_permissions
          : axes.sandboxMode;

      // 4. Plan Mode axis: mutating tools stay in schema (KV Cache safe), blocked during planning
      if (axes.planMode && !input.isReadOnly && input.toolName !== 'exit_plan_mode' && input.toolName !== 'todo_write') {
        return {
          decision: 'deny',
          reason:
            'Plan Mode is active: mutating operations are paused until exit_plan_mode is called. Produce or refine the plan first.',
          effectiveSandboxMode: effectiveMode,
        };
      }

      // 5. Escalation beyond current sandbox requires explicit approval
      if (esc.requiresApproval) {
        return {
          decision: 'ask',
          reason: `Escalation requested (${axes.sandboxMode} -> ${effectiveMode}): ${input.escalation?.justification}`,
          riskScore: 0.78,
          effectiveSandboxMode: effectiveMode,
        };
      }

      // 6. Full-access / approvalPolicy === 'never'
      if (axes.approvalPolicy === 'never') {
        return {
          decision: 'allow',
          reason: 'Allowed under approvalPolicy=never (passed alwaysDeny & 9 bypassImmune checks)',
          effectiveSandboxMode: effectiveMode,
        };
      }

      // 7. Session-remembered approval
      if (this.sessionApprovedTools.get(input.sessionId)?.has(input.toolName)) {
        return {
          decision: 'allow',
          reason: `Approved for session (${input.toolName})`,
          effectiveSandboxMode: effectiveMode,
        };
      }

      // 8. Auto two-tier fast path under "请求审查" (ask + autoFastPath)
      if (axes.autoFastPath) {
        const fast = this.evaluateAutoFastPath(input, axes);
        if (fast) return { ...fast, effectiveSandboxMode: effectiveMode };
      }

      // Default in 'ask' mode: require interactive approval
      const score = this.scoreRisk(input);
      return {
        decision: 'ask',
        reason: `Approval required for "${input.toolName}" (risk=${score.toFixed(2)})`,
        riskScore: score,
        effectiveSandboxMode: effectiveMode,
      };
    } catch (err) {
      // Fail-Closed on any internal evaluation error
      return {
        decision: 'deny',
        reason: `Permission evaluator threw error (Fail-Closed): ${err instanceof Error ? err.message : String(err)}`,
        effectiveSandboxMode: axes.sandboxMode,
      };
    }
  }

  /**
   * Complete authorization flow including monotonic external decision merging & interactive approval card.
   */
  async authorize(
    input: PermissionEvalInput,
    externalDecision: PermissionDecision = 'allow'
  ): Promise<PermissionEvalResult> {
    const base = this.evaluateStatic(input);
    const mergedDecision = tightenDecision(base.decision, externalDecision);

    if (mergedDecision === 'deny') {
      return {
        ...base,
        decision: 'deny',
        reason: base.decision === 'deny' ? base.reason : 'Denied by stricter hook/plugin policy',
      };
    }

    if (mergedDecision === 'allow') {
      return { ...base, decision: 'allow' };
    }

    // mergedDecision === 'ask' -> Fail-Closed if no active approval responder
    if (!this.approvalResponder) {
      return {
        ...base,
        decision: 'deny',
        reason: 'Approval unavailable: no active interactive approval responder (Fail-Closed)',
      };
    }

    const requestPayload: ApprovalRequestPayload = {
      requestId: `apr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      summary: summarizeToolAction(input),
      argsPreview: input.args,
      requestedMode: input.escalation?.sandbox_permissions,
      justification:
        input.escalation?.justification ??
        (typeof input.args.justification === 'string' ? input.args.justification : undefined),
      riskScore: base.riskScore ?? 0.5,
      sourceSubagentId: input.sourceSubagentId,
      sourceSubagentRole: input.sourceSubagentRole,
      createdAt: Date.now(),
    };

    try {
      const resolution = await this.approvalResponder(requestPayload);
      if (resolution.approved) {
        if (resolution.rememberForSession) {
          let set = this.sessionApprovedTools.get(input.sessionId);
          if (!set) {
            set = new Set();
            this.sessionApprovedTools.set(input.sessionId, set);
          }
          set.add(input.toolName);
        }
        return {
          ...base,
          decision: 'allow',
          reason: resolution.reason ?? 'Approved by user',
        };
      }
      return {
        ...base,
        decision: 'deny',
        reason: resolution.reason ?? 'Rejected by user',
      };
    } catch (err) {
      return {
        ...base,
        decision: 'deny',
        reason: `Approval channel error (Fail-Closed): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private matchAlwaysDeny(input: PermissionEvalInput): DenyRule | undefined {
    const command = typeof input.args.command === 'string' ? input.args.command : '';
    const targetPath = extractTargetPath(input.args, input.workspacePath) ?? '';
    for (const rule of this.alwaysDenyRules) {
      if (rule.toolPattern && rule.toolPattern.test(input.toolName)) return rule;
      if (rule.commandPattern && command && rule.commandPattern.test(command)) return rule;
      if (rule.pathPattern && targetPath && rule.pathPattern.test(targetPath)) return rule;
    }
    return undefined;
  }

  /**
   * Auto two-tier fast path:
   * Tier 1: Deterministic check (read-only tools, safe read-only shell commands, non-destructive in-workspace edits).
   * Tier 2: Lightweight risk classifier scoring; only low-risk (<0.25) auto-passes.
   */
  private evaluateAutoFastPath(
    input: PermissionEvalInput,
    axes: PermissionAxes
  ): Omit<PermissionEvalResult, 'effectiveSandboxMode'> | null {
    // Tier 1: Deterministic fast path
    if (input.isReadOnly && !input.isDestructive && !input.allowRemote) {
      return {
        decision: 'allow',
        reason: 'Auto fast-path (Tier 1): read-only local inspection tool',
        fastPathUsed: 'deterministic',
        riskScore: 0.05,
      };
    }
    if (input.toolName === 'run_shell' && typeof input.args.command === 'string') {
      if (SAFE_READONLY_SHELL_RE.test(input.args.command)) {
        return {
          decision: 'allow',
          reason: 'Auto fast-path (Tier 1): allowlisted read-only shell command',
          fastPathUsed: 'deterministic',
          riskScore: 0.08,
        };
      }
    }

    // Tier 2: Lightweight risk classifier
    const score = this.scoreRisk(input);
    if (
      score < 0.25 &&
      !input.isDestructive &&
      axes.sandboxMode === 'workspace-write' &&
      input.workspacePath
    ) {
      const targetPath = extractTargetPath(input.args, input.workspacePath);
      if (targetPath && isPathWithinRoots(targetPath, [input.workspacePath])) {
        return {
          decision: 'allow',
          reason: `Auto fast-path (Tier 2 classifier): low-risk in-workspace operation (score=${score.toFixed(2)})`,
          fastPathUsed: 'classifier',
          riskScore: score,
        };
      }
    }

    return null;
  }

  private scoreRisk(input: PermissionEvalInput): number {
    let score = 0.1;
    if (!input.isReadOnly) score += 0.25;
    if (input.isDestructive) score += 0.45;
    if (input.allowRemote) score += 0.3;
    if (input.toolName === 'run_shell') {
      score += 0.35;
      const cmd = String(input.args.command ?? '');
      if (/[|;&><`]|\$\(/.test(cmd)) score += 0.2;
      if (/\b(rm|del|rmdir|git\s+push|git\s+reset|npm\s+publish|curl|wget)\b/i.test(cmd)) score += 0.25;
    }
    return Math.min(1, score);
  }
}

function summarizeToolAction(input: PermissionEvalInput): string {
  if (input.toolName === 'run_shell') {
    return `执行终端命令: ${String(input.args.command ?? '').slice(0, 120)}`;
  }
  if (input.args.path || input.args.filePath) {
    return `${input.toolName}: ${String(input.args.path ?? input.args.filePath)}`;
  }
  return `调用工具 ${input.toolName}`;
}
