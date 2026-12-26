export const HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreModelSwitch',
  'PostModelSwitch',
  'PreToolUse',
  'PostToolUse',
  'PostToolBatch',
  'PostToolUseFailure',
  'PermissionRequest',
  'PreCompact',
  'PostCompact',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'TaskCompleted',
  'FileChanged',
  'ConfigChange',
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

export type HookHandlerType = 'command' | 'prompt' | 'agent' | 'http' | 'mcp_tool';

export interface DeclarativeHookRule {
  id: string;
  event: HookEventName;
  type: HookHandlerType;
  enabled: boolean;
  matcher?: string; // Optional regex matching toolName / modelId / path
  command?: string;
  url?: string;
  prompt?: string;
  agentRole?: string;
  mcpServer?: string;
  mcpTool?: string;
  timeoutMs?: number;
}

export interface HookExecutionOutcome {
  ruleId: string;
  event: HookEventName;
  blocked: boolean;
  feedback?: string;
  exitCode?: number;
  error?: string;
}
