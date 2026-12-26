import type { JsonlSessionStore } from '@lite-agent/session';
import type { PermissionAxes } from '@lite-agent/permissions';
import type { ToolsPresentationMode } from '@lite-agent/tools';

export interface RuntimeContextState {
  sandboxMode: PermissionAxes['sandboxMode'];
  approvalPolicy: PermissionAxes['approvalPolicy'];
  planMode: boolean;
  workspacePath: string | null;
  toolMode: ToolsPresentationMode;
  reasoningEffort?: string;
  activeGoal?: string | null;
  executionTerminal?: {
    id: string;
    label: string;
    kind: string;
    syntaxHint: string;
  } | null;
}

/**
 * Static Prefix Guardian (RuntimeContextProjection):
 * Dynamic runtime state NEVER modifies the byte-constant System Prompt.
 * Instead, it diffs against the last committed snapshot and appends a tail
 * plugin-sourced runtime/context message ONLY when something changed.
 */
export class RuntimeContextProjection {
  private readonly lastSnapshots = new Map<string, string>();

  syncIfChanged(
    sessionId: string,
    store: JsonlSessionStore,
    current: RuntimeContextState
  ): { changed: boolean; snapshotText?: string } {
    const serialized = JSON.stringify({
      sandboxMode: current.sandboxMode,
      approvalPolicy: current.approvalPolicy,
      planMode: current.planMode,
      workspacePath: current.workspacePath ?? null,
      toolMode: current.toolMode,
      reasoningEffort: current.reasoningEffort ?? 'high',
      activeGoal: current.activeGoal ?? null,
      executionTerminal: current.executionTerminal?.id ?? null,
    });

    if (this.lastSnapshots.get(sessionId) === serialized) {
      return { changed: false };
    }
    this.lastSnapshots.set(sessionId, serialized);

    const lines = [
      '<runtime-context-snapshot>',
      `sandbox_mode: ${current.sandboxMode}`,
      `approval_policy: ${current.approvalPolicy}`,
      `plan_mode: ${current.planMode ? 'active' : 'off'}`,
      `tool_mode: ${current.toolMode}`,
      `reasoning_effort: ${current.reasoningEffort ?? 'high'}`,
      `workspace: ${current.workspacePath ?? '(none)'}`,
      ...(current.executionTerminal
        ? [
            `execution_terminal: ${current.executionTerminal.label} (${current.executionTerminal.kind})`,
            `terminal_syntax: ${current.executionTerminal.syntaxHint}`,
          ]
        : []),
      ...(current.activeGoal ? [`active_goal: ${current.activeGoal}`] : []),
      '</runtime-context-snapshot>',
    ];
    const snapshotText = lines.join('\n');

    store.append(sessionId, {
      type: 'runtime/context',
      source: 'plugin',
      payload: {
        snapshotText,
        state: current,
      },
    });
    return { changed: true, snapshotText };
  }
}
