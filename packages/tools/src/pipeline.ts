import type { JsonValue, LiteContext } from '@lite-agent/kernel';
import {
  PermissionEngine,
  tightenDecision,
  type PermissionDecision,
} from '@lite-agent/permissions';
import type { EscalationRequest } from '@lite-agent/sandbox';
import { deepFreeze, validateJsonSchema } from './factory.js';
import type {
  BuiltTool,
  ToolContentBlock,
  ToolExecutionOutcome,
  ToolRunContext,
  ToolsPresentationMode,
} from './types.js';

export interface ToolRestrictMask {
  allow?: readonly string[];
  deny?: readonly string[];
}

export interface ToolPreExecutePayload {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  args: Readonly<Record<string, unknown>>;
  decision: PermissionDecision;
  reason?: string;
}

export interface ToolPostExecutePayload {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  args: Readonly<Record<string, unknown>>;
  output: JsonValue;
  modelBlocks: ToolContentBlock[];
  additionalContexts: string[];
  blockedReason?: string;
}

const REPEAT_REMINDER_THRESHOLDS = new Set([3, 5, 8]);

export class ToolRegistry {
  private readonly tools = new Map<string, BuiltTool<any, any>>();

  register(tool: BuiltTool<any, any>): () => void {
    this.tools.set(tool.name, tool);
    return () => {
      if (this.tools.get(tool.name) === tool) {
        this.tools.delete(tool.name);
      }
    };
  }

  get(name: string): BuiltTool<any, any> | undefined {
    return this.tools.get(name);
  }

  listAll(): BuiltTool<any, any>[] {
    return Array.from(this.tools.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Agent-scoped tool restriction & presentation mode filtering.
   * Hidden tools are removed from the exported schema completely to save prompt tokens.
   */
  getVisibleTools(options: {
    mask?: ToolRestrictMask;
    mode?: ToolsPresentationMode;
  } = {}): BuiltTool<any, any>[] {
    const mode = options.mode ?? 'native';
    const allowSet = options.mask?.allow ? new Set(options.mask.allow) : null;
    const denySet = options.mask?.deny ? new Set(options.mask.deny) : null;

    return this.listAll().filter((t) => {
      if (mode === 'code') return t.name === 'run_code';
      if (mode === 'native' && t.name === 'run_code') return false;
      if (allowSet && !allowSet.has(t.name)) return false;
      if (denySet && denySet.has(t.name)) return false;
      return true;
    });
  }
}

/**
 * 5-Stage Tool Execution Pipeline:
 * 1. tools/pre-execute (waterfall, frozen args, monotonic permission tightening)
 * 2. guard() (synchronous monotonic deny gate, irreversible once denied)
 * 3. tools/execute (around waterfall: WAL checkpoint, timeout, metrics)
 * 4. tools/post-execute (waterfall: spill, additionalContexts, blocking feedback)
 * 5. finalizeContent() final review + deep freeze -> emits tools/result
 */
export class ToolPipeline {
  readonly registry: ToolRegistry;
  private readonly kernel: LiteContext;
  private readonly permissions: PermissionEngine;
  private readonly repeatTracker = new Map<string, { sig: string; count: number }>();

  constructor(options: {
    kernel: LiteContext;
    registry: ToolRegistry;
    permissions: PermissionEngine;
  }) {
    this.kernel = options.kernel;
    this.registry = options.registry;
    this.permissions = options.permissions;
  }

  async execute(params: {
    toolName: string;
    rawArgs: unknown;
    ctx: ToolRunContext;
    mode?: ToolsPresentationMode;
    mask?: ToolRestrictMask;
    isCodeModeSubCall?: boolean;
  }): Promise<ToolExecutionOutcome> {
    const startedAt = Date.now();
    const { toolName, ctx } = params;
    const stagesVisited: number[] = [];
    const recordStage = (stage: number) => {
      const prev = stagesVisited[stagesVisited.length - 1] ?? 0;
      this.kernel.assertInvariant(
        'tool-pipeline-monotonic-order',
        stage > prev,
        `Tool pipeline stage order violated: ${prev} -> ${stage}`,
        { toolName, toolCallId: ctx.toolCallId }
      );
      stagesVisited.push(stage);
    };

    // Pure code mode rejects direct non-run_code tool calls from model before policy
    if (params.mode === 'code' && !params.isCodeModeSubCall && toolName !== 'run_code') {
      return this.makeErrorOutcome(
        ctx.toolCallId,
        toolName,
        `Direct call to "${toolName}" is disallowed in tools.mode="code". Invoke it via run_code instead.`,
        startedAt,
        true
      );
    }

    const tool = this.registry.get(toolName);
    if (!tool) {
      return this.makeErrorOutcome(ctx.toolCallId, toolName, `Unknown tool: "${toolName}"`, startedAt, false);
    }

    if (params.mask) {
      if (params.mask.allow && !params.mask.allow.includes(toolName)) {
        return this.makeErrorOutcome(ctx.toolCallId, toolName, `Tool "${toolName}" is masked out for this agent scope`, startedAt, true);
      }
      if (params.mask.deny && params.mask.deny.includes(toolName)) {
        return this.makeErrorOutcome(ctx.toolCallId, toolName, `Tool "${toolName}" is restricted in this agent scope`, startedAt, true);
      }
    }

    const validated = tool.validateArgs(params.rawArgs);
    if (!validated.ok) {
      return this.makeErrorOutcome(ctx.toolCallId, toolName, validated.error, startedAt, false);
    }
    const frozenArgs = validated.value;
    const callCard = tool.presentCall(frozenArgs);

    // Stage 1: tools/pre-execute (waterfall) — args frozen, cannot be silently rewritten
    recordStage(1);
    const prePayload: ToolPreExecutePayload = {
      sessionId: ctx.sessionId,
      toolCallId: ctx.toolCallId,
      toolName,
      args: frozenArgs,
      decision: 'allow',
    };
    const preResult = await this.kernel.waterfall<string>(
      'tools/pre-execute',
      prePayload,
      async (finalPayload) => finalPayload
    );
    const hookDecision: PermissionDecision = preResult?.decision ?? 'allow';

    // Stage 2: guard() — synchronous monotonic deny gate + full PermissionEngine authorization
    recordStage(2);
    let gateLockedDeny = hookDecision === 'deny';
    const guardGate = (decision: PermissionDecision): PermissionDecision => {
      if (gateLockedDeny) return 'deny';
      if (decision === 'deny') {
        gateLockedDeny = true;
        return 'deny';
      }
      return tightenDecision(hookDecision, decision);
    };

    const escalation = extractEscalation(frozenArgs);
    const auth = await this.permissions.authorize(
      {
        sessionId: ctx.sessionId,
        toolCallId: ctx.toolCallId,
        toolName,
        args: frozenArgs as Record<string, unknown>,
        isReadOnly: tool.isReadOnly(frozenArgs),
        isDestructive: tool.isDestructive(frozenArgs),
        allowRemote: tool.allowRemote,
        workspacePath: ctx.workspacePath,
        escalation,
        sourceSubagentId: ctx.sourceSubagentId,
        sourceSubagentRole: ctx.sourceSubagentRole,
        axesOverride: ctx.permissionAxesSnapshot,
      },
      guardGate('allow')
    );

    if (guardGate(auth.decision) !== 'allow') {
      const reason = preResult?.reason ?? auth.reason;
      const resultCard = {
        ...tool.presentResult(frozenArgs, reason, true),
        status: 'denied' as const,
        summary: reason,
      };
      const outcome: ToolExecutionOutcome = {
        toolCallId: ctx.toolCallId,
        toolName,
        ok: false,
        denied: true,
        error: reason,
        modelBlocks: [{ type: 'text', text: `[PERMISSION DENIED] ${reason}` }],
        callCard,
        resultCard,
        presentationMeta: { denied: true, reason },
        additionalContexts: [],
        durationMs: Date.now() - startedAt,
      };
      this.kernel.emit('tools/result', outcome);
      return outcome;
    }

    // Stage 3: tools/execute (around waterfall: WAL checkpoint, timeout, metrics)
    recordStage(3);
    const effectiveCtx: ToolRunContext = {
      ...ctx,
      sandboxMode: auth.effectiveSandboxMode,
    };

    let output: JsonValue;
    try {
      output = await this.kernel.waterfall<string>(
        'tools/execute',
        { sessionId: ctx.sessionId, toolCallId: ctx.toolCallId, toolName, args: frozenArgs },
        async () => {
          return runWithTimeout(
            () => tool.execute(frozenArgs, effectiveCtx),
            tool.timeoutMs,
            ctx.signal,
            toolName
          );
        }
      );
      const outErr = validateJsonSchema(output, tool.outputSchema, `${toolName}.output`);
      if (outErr) {
        throw new Error(`Tool output schema violation: ${outErr}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const outcome = this.makeErrorOutcome(ctx.toolCallId, toolName, message, startedAt, false, callCard);
      this.kernel.emit('tools/result', outcome);
      return outcome;
    }

    // Stage 4: tools/post-execute (waterfall: spill, additionalContexts, blocking feedback)
    recordStage(4);
    const initialModelBlocks = tool.renderForModel(frozenArgs, output);
    const additionalContexts: string[] = [];

    // Built-in consecutive repeat-call reminder at thresholds [3, 5, 8]
    const repeatMsg = this.trackConsecutiveRepeat(ctx.sessionId, toolName, frozenArgs);
    if (repeatMsg) {
      additionalContexts.push(repeatMsg);
    }

    const postResult: ToolPostExecutePayload = await this.kernel.waterfall<string>(
      'tools/post-execute',
      {
        sessionId: ctx.sessionId,
        toolCallId: ctx.toolCallId,
        toolName,
        args: frozenArgs,
        output,
        modelBlocks: initialModelBlocks,
        additionalContexts,
      },
      async (p) => p
    );

    // Stage 5: finalizeContent() final review + deep freeze -> broadcast tools/result
    recordStage(5);
    const meta = tool.presentationMeta(frozenArgs, output);
    const finalBlocks = deepFreeze(postResult.modelBlocks.slice()) as unknown as ToolContentBlock[];
    const finalContexts = deepFreeze(postResult.additionalContexts.slice()) as unknown as string[];
    const resultCard = tool.presentResult(frozenArgs, meta, Boolean(postResult.blockedReason));

    const outcome: ToolExecutionOutcome = {
      toolCallId: ctx.toolCallId,
      toolName,
      ok: !postResult.blockedReason,
      error: postResult.blockedReason,
      output: deepFreeze(output) as JsonValue,
      modelBlocks: finalBlocks,
      callCard,
      resultCard,
      presentationMeta: meta,
      additionalContexts: finalContexts,
      durationMs: Date.now() - startedAt,
    };

    this.kernel.emit('tools/result', outcome);
    return outcome;
  }

  private trackConsecutiveRepeat(
    sessionId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>
  ): string | null {
    const sig = `${toolName}:${JSON.stringify(args)}`;
    const prev = this.repeatTracker.get(sessionId);
    const count = prev && prev.sig === sig ? prev.count + 1 : 1;
    this.repeatTracker.set(sessionId, { sig, count });
    if (REPEAT_REMINDER_THRESHOLDS.has(count)) {
      return `[Repeat Guard] You have invoked "${toolName}" with identical arguments ${count} consecutive times. Re-evaluate your approach instead of repeating the same call.`;
    }
    return null;
  }

  private makeErrorOutcome(
    toolCallId: string,
    toolName: string,
    error: string,
    startedAt: number,
    denied: boolean,
    callCard?: ToolExecutionOutcome['callCard']
  ): ToolExecutionOutcome {
    return {
      toolCallId,
      toolName,
      ok: false,
      denied,
      error,
      modelBlocks: [{ type: 'text', text: `[TOOL ERROR: ${toolName}] ${error}` }],
      callCard: callCard ?? { kind: 'generic', title: toolName },
      resultCard: {
        kind: 'generic',
        title: toolName,
        status: denied ? 'denied' : 'error',
        summary: error,
      },
      presentationMeta: { error },
      additionalContexts: [],
      durationMs: Date.now() - startedAt,
    };
  }
}

function extractEscalation(args: Readonly<Record<string, unknown>>): Partial<EscalationRequest> | undefined {
  if (typeof args.sandbox_permissions === 'string') {
    return {
      sandbox_permissions: args.sandbox_permissions as EscalationRequest['sandbox_permissions'],
      justification: typeof args.justification === 'string' ? args.justification : undefined,
    };
  }
  return undefined;
}

async function runWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  toolName: string
): Promise<T> {
  if (signal.aborted) {
    throw new Error(`Tool "${toolName}" aborted before execution`);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    onAbort = () => {
      reject(new Error(`Tool "${toolName}" aborted by user`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([fn(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
