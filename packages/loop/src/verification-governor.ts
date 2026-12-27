import os from 'node:os';
import path from 'node:path';
import type { ReasoningEffort } from '@lite-agent/llm';
import type { ToolExecutionOutcome } from '@lite-agent/tools';

export type ModelFamily = 'deepseek' | 'kimi' | 'flash' | 'default';
export type ExecutionPhase = 'build' | 'verify';

export interface VerificationFamilyProfile {
  family: ModelFamily;
  isMaxTier: boolean;
  /** Target effort to smoothly step down to during Verification Phase (null = keep unchanged) */
  verifyStepDownEffort: ReasoningEffort | null;
  /** Hard cap on standard verification rounds (2 in Max mode) */
  maxVerifyRounds: number;
  /** Absolute step cap during Verification Phase */
  maxVerifySteps: number;
  /** Optional relative step cap vs Build Phase steps (e.g. Flash <= 35% of build steps) */
  maxVerifyBuildRatio: number | null;
  /** Maximum verification-phase shell calls */
  maxVerifyShellCalls: number;
  /** Consecutive tiny micro-edits threshold for soft warning */
  churnWarnThreshold: number;
  /** Consecutive tiny micro-edits threshold for urgent [CONVERGENCE_REQUIRED] */
  churnHardThreshold: number;
  /** Max failure/edit retries on an ephemeral temporary test script before circuit-breaking */
  ephemeralScriptMaxRetries: number;
  /** Extra fix+reverify round allowed ONLY when a concrete blocking error is detected */
  blockingErrorBonusRounds: number;
}

export interface VerificationGovernorSummary {
  family: ModelFamily;
  phase: ExecutionPhase;
  initialEffort: ReasoningEffort;
  effectiveEffort: ReasoningEffort;
  steppedDown: boolean;
  buildSteps: number;
  verifySteps: number;
  verifyRounds: number;
  verifyShellCalls: number;
  ephemeralScriptCycles: number;
  bonusEscapeRoundsUsed: number;
  convergenceRequired: boolean;
}

export function classifyModelFamily(modelId: string, providerId = ''): ModelFamily {
  const combined = `${modelId} ${providerId}`.toLowerCase();
  if (/kimi|moonshot/.test(combined)) return 'kimi';
  if (/deepseek|\bds[-_]?v[34]|\bds[-_]?r1\b/.test(combined)) return 'deepseek';
  if (/flash/.test(combined)) return 'flash';
  return 'default';
}

export function getVerificationProfile(
  family: ModelFamily,
  reasoningEffort: ReasoningEffort
): VerificationFamilyProfile {
  const isMaxTier = reasoningEffort === 'max' || reasoningEffort === 'xhigh';

  if (!isMaxTier) {
    return {
      family,
      isMaxTier: false,
      verifyStepDownEffort: null,
      maxVerifyRounds: 3,
      maxVerifySteps: 20,
      maxVerifyBuildRatio: null,
      maxVerifyShellCalls: 12,
      churnWarnThreshold: 3,
      churnHardThreshold: 5,
      ephemeralScriptMaxRetries: 2,
      blockingErrorBonusRounds: 1,
    };
  }

  switch (family) {
    case 'deepseek':
      return {
        family,
        isMaxTier: true,
        verifyStepDownEffort: 'high',
        maxVerifyRounds: 2,
        maxVerifySteps: 10,
        maxVerifyBuildRatio: null,
        maxVerifyShellCalls: 5,
        churnWarnThreshold: 2,
        churnHardThreshold: 3,
        ephemeralScriptMaxRetries: 2,
        blockingErrorBonusRounds: 1,
      };
    case 'kimi':
      return {
        family,
        isMaxTier: true,
        verifyStepDownEffort: 'high',
        maxVerifyRounds: 2,
        maxVerifySteps: 10,
        maxVerifyBuildRatio: null,
        maxVerifyShellCalls: 3,
        churnWarnThreshold: 3,
        churnHardThreshold: 5,
        ephemeralScriptMaxRetries: 1,
        blockingErrorBonusRounds: 1,
      };
    case 'flash':
      return {
        family,
        isMaxTier: true,
        verifyStepDownEffort: 'high',
        maxVerifyRounds: 2,
        maxVerifySteps: 8,
        maxVerifyBuildRatio: 0.35,
        maxVerifyShellCalls: 4,
        churnWarnThreshold: 2,
        churnHardThreshold: 3,
        ephemeralScriptMaxRetries: 2,
        blockingErrorBonusRounds: 1,
      };
    default:
      return {
        family,
        isMaxTier: true,
        verifyStepDownEffort: 'high',
        maxVerifyRounds: 2,
        maxVerifySteps: 12,
        maxVerifyBuildRatio: null,
        maxVerifyShellCalls: 6,
        churnWarnThreshold: 3,
        churnHardThreshold: 5,
        ephemeralScriptMaxRetries: 2,
        blockingErrorBonusRounds: 1,
      };
  }
}

const EPHEMERAL_SCRIPT_BASENAME_RE =
  /^(?:_test|_qa|_cdp|_probe|_verify|_check|_smoke|tmp_test|temp_test|verify_|probe_|cdp_|qa_check|smoke_tmp|test_tmp)[^/\\]*\.(?:m?js|cjs|ts|tsx|py|ps1|sh|bat|cmd)$/i;
const SCRIPT_EXT_RE = /\.(?:m?js|cjs|ts|py|ps1|sh|bat|cmd)$/i;
const EPHEMERAL_SHELL_PROBE_RE =
  /(?:_cdp|_qa|_test|_probe|_verify|tmp_test|temp_test|verify_|cdp_)\S*\.(?:m?js|cjs|ts|py|ps1|sh)|\b(?:puppeteer|playwright|chrome|chromium|msedge)\b[^\n]*--headless/i;

export function isEphemeralTestScriptPath(filePath: string, workspacePath?: string): boolean {
  const raw = String(filePath ?? '').trim();
  if (!raw) return false;
  const base = path.basename(raw);
  if (EPHEMERAL_SCRIPT_BASENAME_RE.test(base)) return true;

  const norm = raw.replace(/\\/g, '/').toLowerCase();
  const tmpNorm = os.tmpdir().replace(/\\/g, '/').toLowerCase();
  if (SCRIPT_EXT_RE.test(base)) {
    if (norm.startsWith(tmpNorm) || norm.includes('/.tmp/') || norm.includes('/tmp/')) {
      return true;
    }
    if (workspacePath) {
      const rel = path.relative(workspacePath, raw).replace(/\\/g, '/').toLowerCase();
      if (rel.startsWith('.tmp/') || rel.startsWith('tmp/')) {
        return true;
      }
    }
  }
  return false;
}

export function isEphemeralScriptShellCommand(command: string): boolean {
  return EPHEMERAL_SHELL_PROBE_RE.test(String(command ?? ''));
}

function isBlockingOutcomeError(outcome: ToolExecutionOutcome, commandStr: string): boolean {
  if (outcome.toolName === 'preview_page_capture') {
    if (!outcome.ok) return true;
    const out = outcome.output as Record<string, any> | undefined;
    if (!out || typeof out !== 'object') return false;
    const consoleErrs = Array.isArray(out.consoleErrors) ? out.consoleErrors.length : 0;
    const pageErrs = Array.isArray(out.pageErrors) ? out.pageErrors.length : 0;
    if (consoleErrs > 0 || pageErrs > 0) return true;
    if (typeof out.domSummary === 'string' && /\belements=0\b/.test(out.domSummary)) return true;
    return false;
  }

  if (outcome.toolName === 'run_shell') {
    // Failures inside ephemeral self-written probe scripts are NOT primary deliverable blockers!
    if (isEphemeralScriptShellCommand(commandStr)) return false;
    if (!outcome.ok) return true;
    const exitCode = outcome.resultCard?.exitCode;
    if (typeof exitCode === 'number' && exitCode !== 0) return true;
    return false;
  }

  return false;
}

/**
 * Round-17 (v0.2.13): Phase-Aware Max-Mode Verification Governor.
 * - Preserves full Max reasoning effort during Build Phase (architecture + core implementation).
 * - Smoothly steps down verification steps (Max -> High) once core deliverables land and verification starts.
 * - Enforces 2-round Stop-on-Green cap, ephemeral test-script circuit breaker, model-family step/shell quotas,
 *   two-tier soft (75%) / hard (100% [CONVERGENCE_REQUIRED]) signals, and a 1-round blocking-error escape hatch.
 */
export class VerificationGovernor {
  readonly family: ModelFamily;
  readonly profile: VerificationFamilyProfile;
  readonly initialEffort: ReasoningEffort;
  private readonly workspacePath: string;

  private phase: ExecutionPhase = 'build';
  private hasCoreDeliverable = false;
  private buildSteps = 0;
  private verifySteps = 0;
  private verifyRounds = 0;
  private verifyShellCalls = 0;
  private bonusEscapeRoundsUsed = 0;
  private softWarnEmitted = false;
  private hardConvergenceEmitted = false;
  private stopOnGreenEmitted = false;
  private stepDownNotified = false;
  private ephemeralScriptTouched = new Set<string>();
  private ephemeralScriptEditAfterFailCount = 0;
  private ephemeralScriptFailedRecently = false;
  private ephemeralScriptFailureCount = 0;
  private consecutiveSmallEditsByFile = new Map<string, number>();

  constructor(options: {
    modelId: string;
    providerId?: string;
    reasoningEffort: ReasoningEffort;
    workspacePath: string;
  }) {
    this.family = classifyModelFamily(options.modelId, options.providerId);
    this.initialEffort = options.reasoningEffort;
    this.profile = getVerificationProfile(this.family, options.reasoningEffort);
    this.workspacePath = options.workspacePath;
  }

  getPhase(): ExecutionPhase {
    return this.phase;
  }

  /**
   * Computes the effective reasoning effort for the upcoming LLM step.
   * Build Phase: always retains full configured effort (e.g. `max`).
   * Verification Phase (Max/XHigh): smoothly steps down to `high` to eliminate over-verification burn.
   */
  getEffectiveReasoningEffort(): ReasoningEffort {
    if (this.phase === 'verify' && this.profile.verifyStepDownEffort) {
      return this.profile.verifyStepDownEffort;
    }
    return this.initialEffort;
  }

  /**
   * Returns a one-time notice string when transitioning from `max` -> `high` in Verification Phase.
   */
  consumeStepDownNotice(): string | null {
    if (
      this.phase === 'verify' &&
      this.profile.verifyStepDownEffort &&
      this.profile.verifyStepDownEffort !== this.initialEffort &&
      !this.stepDownNotified
    ) {
      this.stepDownNotified = true;
      return `Phase-aware tiering (${this.family}): entered verification phase — stepping reasoning effort from "${this.initialEffort}" to "${this.profile.verifyStepDownEffort}"`;
    }
    return null;
  }

  onStepBegin(): void {
    if (this.phase === 'build') {
      this.buildSteps += 1;
    } else {
      this.verifySteps += 1;
    }
  }

  private getEffectiveMaxVerifySteps(): number {
    let cap = this.profile.maxVerifySteps;
    if (this.profile.maxVerifyBuildRatio !== null && this.buildSteps > 0) {
      const ratioCap = Math.max(4, Math.ceil(this.buildSteps * this.profile.maxVerifyBuildRatio));
      cap = Math.min(cap, ratioCap);
    }
    return cap + this.bonusEscapeRoundsUsed * 3;
  }

  private appendStepBudgetSignalIfNeeded(signals: string[]): void {
    if (this.phase !== 'verify' || this.hardConvergenceEmitted) return;
    const effectiveMaxSteps = this.getEffectiveMaxVerifySteps();
    const stepRatio = this.verifySteps / Math.max(1, effectiveMaxSteps);
    if (stepRatio >= 1) {
      this.hardConvergenceEmitted = true;
      signals.push(
        `<convergence-guardrail severity="urgent">[CONVERGENCE_REQUIRED] Verification step budget reached (${this.verifySteps}/${effectiveMaxSteps}). Stop invoking further verification or micro-edit tools, clean up any temporary debug scripts, mark completed todos done, summarize the delivered result, and finish this turn immediately.</convergence-guardrail>`
      );
    } else if (stepRatio >= 0.75 && !this.softWarnEmitted) {
      this.softWarnEmitted = true;
      const pct = Math.min(99, Math.round(stepRatio * 100));
      signals.push(
        `<convergence-guardrail level="warning">Verification step budget at ${pct}% (${this.verifySteps}/${effectiveMaxSteps}). Only 1 final verification/fix slot remains — focus strictly on blocking defects and wrap up.</convergence-guardrail>`
      );
    }
  }

  /**
   * Observes a completed tool outcome and returns zero or more system guardrail messages
   * to inject cleanly into the agent context.
   */
  observeToolOutcome(
    outcome: ToolExecutionOutcome,
    rawArgs?: Record<string, unknown>
  ): string[] {
    const signals: string[] = [];
    const targetPath = String(
      outcome.resultCard?.path ?? rawArgs?.path ?? rawArgs?.target ?? ''
    ).trim();
    const commandStr = String(rawArgs?.command ?? outcome.callCard?.command ?? '');

    // 1) Track file writes/edits: core deliverable vs ephemeral test script + micro-edit churn
    if (outcome.toolName === 'edit_file' || outcome.toolName === 'write_file' || outcome.toolName === 'create_file') {
      const isEphemeral = isEphemeralTestScriptPath(targetPath, this.workspacePath);
      const normPath = targetPath.toLowerCase();

      if (isEphemeral) {
        this.ephemeralScriptTouched.add(path.basename(targetPath));
        if (this.hasCoreDeliverable && this.phase === 'build') {
          this.phase = 'verify';
        }
        if (this.ephemeralScriptFailedRecently) {
          this.ephemeralScriptEditAfterFailCount += 1;
          this.ephemeralScriptFailedRecently = false;
          if (this.ephemeralScriptEditAfterFailCount >= this.profile.ephemeralScriptMaxRetries) {
            this.hardConvergenceEmitted = true;
            signals.push(
              `<convergence-guardrail severity="urgent">[CONVERGENCE_REQUIRED] Ephemeral test-script circuit breaker triggered (${this.ephemeralScriptEditAfterFailCount} edit-fail retries on temporary script "${path.basename(targetPath)}"). Stop debugging or patching temporary test scripts immediately, clean up temporary probe files (${Array.from(this.ephemeralScriptTouched).join(', ')}), verify core logic directly on the primary deliverable, and prepare final delivery.</convergence-guardrail>`
            );
          }
        }
      } else if (outcome.ok && targetPath) {
        this.hasCoreDeliverable = true;

        // Micro-edit churn guard (family-tuned: 2-3 for DeepSeek/Flash in Max, 3-5 default)
        const added = Number(outcome.resultCard?.addedLines ?? 0);
        const removed = Number(outcome.resultCard?.removedLines ?? 0);
        if (added <= 5 && removed <= 5 && added + removed > 0) {
          const nextCount = (this.consecutiveSmallEditsByFile.get(normPath) ?? 0) + 1;
          this.consecutiveSmallEditsByFile.set(normPath, nextCount);
          const fileName = path.basename(targetPath);
          if (nextCount === this.profile.churnWarnThreshold) {
            signals.push(
              `<convergence-guardrail>You have made ${nextCount} consecutive small edits (<=5 lines each) to "${fileName}" with no new error reported. If functional and visual requirements are already met, stop micro-tweaking now, summarize your work, and deliver the final result.</convergence-guardrail>`
            );
          } else if (nextCount >= this.profile.churnHardThreshold) {
            this.hardConvergenceEmitted = true;
            signals.push(
              `<convergence-guardrail severity="urgent">[CONVERGENCE_REQUIRED] Convergence limit reached (${nextCount} consecutive micro-edits on "${fileName}"). Do NOT make further cosmetic tweaks; immediately finalize any checklist items and deliver your concise summary to the user.</convergence-guardrail>`
            );
          }
        } else {
          this.consecutiveSmallEditsByFile.delete(normPath);
        }
      }
      this.appendStepBudgetSignalIfNeeded(signals);
      return signals;
    }

    // 2) Track verification tools (`preview_page_capture`, `run_shell`, `run_code`)
    const isVerifyTool =
      outcome.toolName === 'preview_page_capture' ||
      outcome.toolName === 'run_shell' ||
      outcome.toolName === 'run_code';

    if (!isVerifyTool) {
      this.appendStepBudgetSignalIfNeeded(signals);
      return signals;
    }

    const runsEphemeralProbe =
      outcome.toolName === 'run_shell' &&
      (isEphemeralScriptShellCommand(commandStr) ||
        Array.from(this.ephemeralScriptTouched).some((name) => commandStr.includes(name)));

    // Transition Build -> Verification Phase once core deliverable exists and a verification check runs
    if (this.hasCoreDeliverable && this.phase === 'build') {
      this.phase = 'verify';
    }

    // Check ephemeral script failure circuit breaker even before verify quotas exhaust
    if (runsEphemeralProbe) {
      const shellFailed =
        !outcome.ok ||
        (typeof outcome.resultCard?.exitCode === 'number' && outcome.resultCard.exitCode !== 0);
      if (shellFailed) {
        this.ephemeralScriptFailedRecently = true;
        this.ephemeralScriptFailureCount += 1;
        if (this.ephemeralScriptFailureCount >= this.profile.ephemeralScriptMaxRetries + 1) {
          this.hardConvergenceEmitted = true;
          signals.push(
            `<convergence-guardrail severity="urgent">[CONVERGENCE_REQUIRED] Ephemeral test-script circuit breaker triggered (${this.ephemeralScriptFailureCount} failed runs of temporary verification script). Stop fixing temporary scripts immediately, delete temporary files, verify the primary deliverable statically or with native preview_page_capture, and deliver now.</convergence-guardrail>`
          );
          return signals;
        }
      }
    }

    const blockingError = isBlockingOutcomeError(outcome, commandStr);
    if (blockingError) {
      // Genuine blocking bug discovered -> reset cosmetic churn counters so real fixes are never blocked
      this.consecutiveSmallEditsByFile.clear();
    }

    if (this.phase !== 'verify') {
      return signals;
    }

    if (outcome.toolName === 'run_shell') {
      this.verifyShellCalls += 1;
    }
    this.verifyRounds += 1;

    // Stop-on-Green: Round 1 passed with ZERO blocking errors in Max tier!
    if (
      this.profile.isMaxTier &&
      !blockingError &&
      this.verifyRounds === 1 &&
      !this.stopOnGreenEmitted
    ) {
      this.stopOnGreenEmitted = true;
      signals.push(
        `<convergence-guardrail level="stop-on-green">Verification round 1 passed with zero compile/runtime/console errors (Stop-on-Green). If all core functional and visual requirements are met, STOP verifying and editing immediately, remove any temporary files, mark todos done, and deliver the final response now.</convergence-guardrail>`
      );
      return signals;
    }

    // Blocking-error escape hatch: grant 1 bonus round if quota reached while a real blocker still exists
    const allowedRounds = this.profile.maxVerifyRounds + this.bonusEscapeRoundsUsed;
    const effectiveMaxSteps = this.getEffectiveMaxVerifySteps();
    const effectiveMaxShell = this.profile.maxVerifyShellCalls + this.bonusEscapeRoundsUsed;

    const roundRatio = this.verifyRounds / Math.max(1, allowedRounds);
    const stepRatio = this.verifySteps / Math.max(1, effectiveMaxSteps);
    const shellRatio = this.verifyShellCalls / Math.max(1, effectiveMaxShell);
    const maxUtil = Math.max(roundRatio, stepRatio, shellRatio);

    if (
      blockingError &&
      maxUtil >= 1 &&
      this.bonusEscapeRoundsUsed < this.profile.blockingErrorBonusRounds
    ) {
      this.bonusEscapeRoundsUsed += 1;
      signals.push(
        `<convergence-guardrail level="warning">Blocking error detected at verification budget boundary — granting 1 final escape-hatch round to fix the concrete defect and confirm resolution, then deliver immediately.</convergence-guardrail>`
      );
      return signals;
    }

    // Tier 2 (100%): Hard [CONVERGENCE_REQUIRED]
    if (maxUtil >= 1 && !this.hardConvergenceEmitted) {
      this.hardConvergenceEmitted = true;
      const reason =
        shellRatio >= 1
          ? `verification shell budget ${this.verifyShellCalls}/${effectiveMaxShell}`
          : stepRatio >= 1
            ? `verification step budget ${this.verifySteps}/${effectiveMaxSteps}`
            : `verification round budget ${this.verifyRounds}/${allowedRounds}`;
      signals.push(
        `<convergence-guardrail severity="urgent">[CONVERGENCE_REQUIRED] Verification quota reached (${reason}). Stop invoking further verification or micro-edit tools, clean up any temporary debug scripts, mark completed todos done, summarize the delivered result, and finish this turn immediately.</convergence-guardrail>`
      );
      return signals;
    }

    // Tier 1 (75%): Soft budget warning
    if (maxUtil >= 0.75 && !this.softWarnEmitted && !this.hardConvergenceEmitted) {
      this.softWarnEmitted = true;
      const pct = Math.min(99, Math.round(maxUtil * 100));
      signals.push(
        `<convergence-guardrail level="warning">Verification budget at ${pct}% (rounds ${this.verifyRounds}/${allowedRounds}, steps ${this.verifySteps}/${effectiveMaxSteps}, shell ${this.verifyShellCalls}/${effectiveMaxShell}). Only 1 verification/fix slot remains — address blocking defects only and wrap up.</convergence-guardrail>`
      );
    }

    return signals;
  }

  getSummary(): VerificationGovernorSummary {
    const effectiveEffort = this.getEffectiveReasoningEffort();
    return {
      family: this.family,
      phase: this.phase,
      initialEffort: this.initialEffort,
      effectiveEffort,
      steppedDown: effectiveEffort !== this.initialEffort,
      buildSteps: this.buildSteps,
      verifySteps: this.verifySteps,
      verifyRounds: this.verifyRounds,
      verifyShellCalls: this.verifyShellCalls,
      ephemeralScriptCycles: this.ephemeralScriptEditAfterFailCount + this.ephemeralScriptFailureCount,
      bonusEscapeRoundsUsed: this.bonusEscapeRoundsUsed,
      convergenceRequired: this.hardConvergenceEmitted,
    };
  }
}
