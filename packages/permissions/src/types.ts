import type { EscalationRequest, SandboxMode } from '@lite-agent/sandbox';

export type ApprovalPolicy = 'ask' | 'never';

export type PermissionDecision = 'deny' | 'ask' | 'allow';

export type PermissionPreset = 'strict' | 'review' | 'full' | 'custom';

export const DECISION_RANK: Record<PermissionDecision, number> = {
  deny: 0,
  ask: 1,
  allow: 2,
};

/**
 * Monotonic permission lattice: plugins/hooks can ONLY tighten a decision
 * (allow -> ask -> deny), never loosen deny or ask into allow.
 */
export function tightenDecision(
  a: PermissionDecision,
  b: PermissionDecision
): PermissionDecision {
  return DECISION_RANK[a] <= DECISION_RANK[b] ? a : b;
}

export interface PermissionAxes {
  sandboxMode: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  planMode: boolean;
  autoFastPath: boolean;
}

export interface DenyRule {
  id: string;
  description: string;
  toolPattern?: RegExp;
  commandPattern?: RegExp;
  pathPattern?: RegExp;
}

export interface BypassImmuneViolation {
  breakerId: string;
  title: string;
  reason: string;
}

export interface PermissionEvalInput {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  isReadOnly: boolean;
  isDestructive: boolean;
  allowRemote: boolean;
  workspacePath: string | null;
  escalation?: Partial<EscalationRequest>;
  sourceSubagentId?: string;
  sourceSubagentRole?: string;
  axesOverride?: PermissionAxes;
}

export interface ApprovalRequestPayload {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  summary: string;
  argsPreview: Record<string, unknown>;
  requestedMode?: SandboxMode;
  justification?: string;
  riskScore: number;
  sourceSubagentId?: string;
  sourceSubagentRole?: string;
  createdAt: number;
}

export interface ApprovalResolution {
  approved: boolean;
  rememberForSession?: boolean;
  reason?: string;
}

export type ApprovalResponder = (
  req: ApprovalRequestPayload
) => Promise<ApprovalResolution>;

export interface PermissionEvalResult {
  decision: PermissionDecision;
  reason: string;
  breakerId?: string;
  fastPathUsed?: 'deterministic' | 'classifier';
  riskScore?: number;
  effectiveSandboxMode: SandboxMode;
}
