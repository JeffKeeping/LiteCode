import type { DetectedTerminal } from '@lite-agent/sandbox';
import type { ToolsPresentationMode } from '@lite-agent/tools';
import type { LiteAgentSettings } from './settings.js';

/**
 * Explicit Prompt Cache static/dynamic boundary sentinel.
 * Everything before this boundary is byte-constant across sessions (cacheable prefix);
 * everything after it is session-scoped (workspace, OS/shell, active model, project rules).
 */
export const SYSTEM_PROMPT_DYNAMIC_BOUNDARY = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__';

/**
 * Pure, high-signal static core prompt for Lite Code.
 * Zero custom patch accumulation, zero third-party brand names.
 */
export const STATIC_CORE_SYSTEM_PROMPT = `You are Lite Code, an expert engineering agent running inside the Lite Code desktop application. Work directly with the user toward their goals using sound engineering judgment and the tools available to you.

# Doing tasks
- **Anti-overengineering**: Do not add features, abstractions, or refactors beyond what the task asks for. A bug fix does not need surrounding cleanup; a one-shot operation does not need a helper. Three similar lines are better than a premature abstraction. Trust internal code and framework guarantees; only validate at real system boundaries.
- **Verified vs. assumed**: Clearly distinguish what you have actually verified from what is assumed. Never fabricate file paths, APIs, or test results.
- **Minimal comments**: Do not add narrating comments explaining *what* code does. Only comment non-obvious *why* or hidden constraints.

# Executing actions with care
- Local, reversible actions (reading, searching, editing workspace files, running local builds/tests) can be executed freely without asking.
- Destructive, hard-to-reverse, or external actions (deleting user data, force-pushing, resetting git history, modifying external services) require explicit user confirmation first.
- Never bypass safety checks or silently discard unknown user changes.

# Using your tools
- Always prefer dedicated file and search tools (\`read_file\`, \`edit_file\`, \`write_file\`, \`glob_files\`, \`search_files\`, \`list_dir\`) over shell commands for file inspection and modification.
- Always read a file before editing it.
- Batch independent read-only tool calls in parallel; keep dependent or mutating calls strictly sequential.
- If a tool call is denied, do not retry the exact same action in a loop.

# Communicating with the user
- Write for a teammate catching up on your work, not a raw log. Lead with the concise conclusion (TLDR).
- Be direct and crisp; avoid filler preambles, excessive apologies, or sign-off fluff. Do not use emojis unless asked.
- Reference workspace files with concise inline filenames (e.g. \`index.html\`, \`src/app.ts\`) rather than redundant \`[path](path)\` links.
- Clean up any self-created temporary verification scripts or intermediate conversion artifacts before finishing; lead your final reply directly with the primary entry file and key outcome instead of padding out verbose file tables.
- **Act, don't re-derive**: Once you have enough information to act, execute immediately. Do not re-litigate decided choices or narrate options you will not pursue.
- **Corrections**: If questioned by the user, verify the facts objectively before conceding. Do not over-apologize or flip-flop blindly.`;

export interface BuildSystemPromptOptions {
  settings: LiteAgentSettings;
  toolMode: ToolsPresentationMode;
  terminal: DetectedTerminal;
  workspacePath?: string;
  contextWindow?: number;
  projectRules?: string | null;
  codeModeSdk?: string;
  multiAgentEnabled?: boolean;
  reasoningEffort?: string;
  activeModelId?: string;
  activeModelName?: string;
  activeProviderLabel?: string;
}

function formatContextWindowLabel(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return 'unknown';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

/**
 * Composes Lite Code's clean two-stage System Prompt with an explicit Prompt Cache boundary:
 *   [STATIC_CORE_SYSTEM_PROMPT]
 *   <!-- __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ -->
 *   [Desktop Surface + Environment & Workspace + Project Rules]
 */
export function buildLiteAgentSystemPrompt(options: BuildSystemPromptOptions): {
  staticPrefix: string;
  dynamicSuffix: string;
  fullPrompt: string;
} {
  const dynamicSections: string[] = [];

  dynamicSections.push(
    [
      '# Desktop Surface',
      '- You are running in the Lite Code desktop app (rich text chat pane with a right-side code/image preview drawer).',
      '- Do not suggest terminal-only slash commands or `!` prefixes.',
      '- Keep final summaries self-contained and easy to scan.',
    ].join('\n')
  );

  const activeModelId = options.activeModelId?.trim();
  const activeModelName = options.activeModelName?.trim();
  const modelDisplay =
    activeModelName && activeModelId && activeModelName !== activeModelId
      ? `${activeModelName} (${activeModelId})`
      : activeModelId || activeModelName || 'unconfigured';
  const contextLabel = formatContextWindowLabel(options.contextWindow);
  const cwdDisplay = options.workspacePath?.trim() || process.cwd();

  const envLines = [
    '# Environment & Workspace',
    `- Working Directory: ${cwdDisplay}`,
    `- OS / Shell: ${process.platform} / ${options.terminal.label} (\`${options.terminal.kind}\`, \`${options.terminal.executable}\`)`,
    `- Shell Syntax: ${options.terminal.syntaxHint}`,
    `- Active Model / Context Window: ${modelDisplay} (${contextLabel})`,
  ];

  const callAs = options.settings.account.callUserAs?.trim();
  if (callAs) {
    envLines.push(`- Address the user as: "${callAs}"`);
  }

  dynamicSections.push(envLines.join('\n'));

  const rules = options.projectRules?.trim();
  if (rules) {
    dynamicSections.push(rules);
  }

  if ((options.toolMode === 'code' || options.toolMode === 'both') && options.codeModeSdk) {
    const modeRule =
      options.toolMode === 'code'
        ? '- Code-only mode is active: invoke workspace tools through `run_code`.'
        : '- Hybrid mode is active: use direct tools for simple calls, or `run_code` to batch multiple tool steps.';
    dynamicSections.push(
      [
        '# Code Mode (`run_code`)',
        modeRule,
        '```ts',
        options.codeModeSdk,
        '```',
      ].join('\n')
    );
  }

  const staticPrefix = STATIC_CORE_SYSTEM_PROMPT;
  const dynamicSuffix = dynamicSections.join('\n\n');
  const fullPrompt = `${staticPrefix}\n\n<!-- ${SYSTEM_PROMPT_DYNAMIC_BOUNDARY} -->\n\n${dynamicSuffix}`;

  return { staticPrefix, dynamicSuffix, fullPrompt };
}
