import { spawn } from 'node:child_process';
import type { LiteContext } from '@lite-agent/kernel';
import type { DeclarativeHookRule, HookEventName, HookExecutionOutcome } from './types.js';
import { validateWebhookUrlSsrf } from './ssrf.js';

export interface HookDispatchContext {
  sessionId?: string;
  toolName?: string;
  payload: Record<string, unknown>;
  env?: Record<string, string>;
  promptEvaluator?: (prompt: string, payload: Record<string, unknown>) => Promise<{ block: boolean; feedback?: string }>;
  agentEvaluator?: (role: string, payload: Record<string, unknown>) => Promise<{ block: boolean; feedback?: string }>;
  mcpInvoker?: (server: string, tool: string, payload: Record<string, unknown>) => Promise<{ block: boolean; feedback?: string }>;
}

/**
 * Dual-layer Hooks Engine:
 * - In-process high-speed governance rides directly on LiteKernel's waterfall bus
 * - External declarative 18-event hooks support 5 handler types (command/prompt/agent/http/mcp_tool)
 *   with exit-code-2 hard blocking and SSRF protection.
 */
export class HookEngine {
  private rules: DeclarativeHookRule[] = [];

  constructor(initialRules: DeclarativeHookRule[] = []) {
    this.rules = structuredClone(initialRules);
  }

  setRules(rules: DeclarativeHookRule[]): void {
    this.rules = structuredClone(rules);
  }

  listRules(): DeclarativeHookRule[] {
    return structuredClone(this.rules);
  }

  addRule(rule: DeclarativeHookRule): void {
    this.rules = [...this.rules.filter((r) => r.id !== rule.id), structuredClone(rule)];
  }

  removeRule(id: string): void {
    this.rules = this.rules.filter((r) => r.id !== id);
  }

  attachToKernel(ctx: LiteContext, getCleanEnv: () => Record<string, string>): void {
    ctx.onWaterfall('tools/pre-execute', async (payload: any, next) => {
      const outcomes = await this.dispatch('PreToolUse', {
        sessionId: payload.sessionId,
        toolName: payload.toolName,
        payload,
        env: getCleanEnv(),
      });
      const blocker = outcomes.find((o) => o.blocked);
      if (blocker) {
        return next({
          ...payload,
          decision: 'deny',
          reason: blocker.feedback ?? `Blocked by PreToolUse hook "${blocker.ruleId}"`,
        });
      }
      return next(payload);
    });

    ctx.onWaterfall('tools/post-execute', async (payload: any, next) => {
      const outcomes = await this.dispatch('PostToolUse', {
        sessionId: payload.sessionId,
        toolName: payload.toolName,
        payload,
        env: getCleanEnv(),
      });
      const feedback = outcomes.map((o) => o.feedback).filter(Boolean) as string[];
      const blocker = outcomes.find((o) => o.blocked);
      return next({
        ...payload,
        additionalContexts: [...(payload.additionalContexts ?? []), ...feedback],
        blockedReason: blocker ? (blocker.feedback ?? `Blocked by PostToolUse hook "${blocker.ruleId}"`) : payload.blockedReason,
      });
    });

    ctx.on('file/changed', (payload: any) => {
      void this.dispatch('FileChanged', {
        sessionId: payload.sessionId,
        payload,
        env: getCleanEnv(),
      });
    });
  }

  async dispatch(
    event: HookEventName,
    ctx: HookDispatchContext
  ): Promise<HookExecutionOutcome[]> {
    const matching = this.rules.filter((rule) => {
      if (!rule.enabled || rule.event !== event) return false;
      if (rule.matcher) {
        try {
          const re = new RegExp(rule.matcher);
          const candidate = ctx.toolName ?? String(ctx.payload.path ?? ctx.payload.modelId ?? '');
          if (!re.test(candidate)) return false;
        } catch {
          return false;
        }
      }
      return true;
    });

    const results: HookExecutionOutcome[] = [];
    for (const rule of matching) {
      results.push(await this.runSingleRule(rule, ctx));
    }
    return results;
  }

  private async runSingleRule(
    rule: DeclarativeHookRule,
    ctx: HookDispatchContext
  ): Promise<HookExecutionOutcome> {
    const timeoutMs = rule.timeoutMs ?? 15_000;
    try {
      switch (rule.type) {
        case 'command': {
          if (!rule.command) {
            return { ruleId: rule.id, event: rule.event, blocked: false, error: 'Missing command' };
          }
          const cmdRes = await runHookCommand(rule.command, ctx.payload, ctx.env ?? {}, timeoutMs);
          // Exit code 2 = mandatory hard block per architecture spec
          const blocked = cmdRes.exitCode === 2;
          return {
            ruleId: rule.id,
            event: rule.event,
            blocked,
            exitCode: cmdRes.exitCode,
            feedback: (cmdRes.stderr || cmdRes.stdout).trim() || undefined,
          };
        }

        case 'http': {
          if (!rule.url) {
            return { ruleId: rule.id, event: rule.event, blocked: false, error: 'Missing webhook URL' };
          }
          const ssrf = await validateWebhookUrlSsrf(rule.url);
          if (!ssrf.ok) {
            return { ruleId: rule.id, event: rule.event, blocked: false, error: ssrf.reason };
          }
          const res = await fetch(ssrf.url.toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: rule.event, sessionId: ctx.sessionId, payload: ctx.payload }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          const body = (await res.json().catch(() => ({}))) as { block?: boolean; feedback?: string };
          return {
            ruleId: rule.id,
            event: rule.event,
            blocked: Boolean(body.block),
            feedback: body.feedback,
          };
        }

        case 'prompt': {
          if (!rule.prompt || !ctx.promptEvaluator) {
            return { ruleId: rule.id, event: rule.event, blocked: false };
          }
          const r = await ctx.promptEvaluator(rule.prompt, ctx.payload);
          return { ruleId: rule.id, event: rule.event, blocked: r.block, feedback: r.feedback };
        }

        case 'agent': {
          if (!rule.agentRole || !ctx.agentEvaluator) {
            return { ruleId: rule.id, event: rule.event, blocked: false };
          }
          const r = await ctx.agentEvaluator(rule.agentRole, ctx.payload);
          return { ruleId: rule.id, event: rule.event, blocked: r.block, feedback: r.feedback };
        }

        case 'mcp_tool': {
          if (!rule.mcpServer || !rule.mcpTool || !ctx.mcpInvoker) {
            return { ruleId: rule.id, event: rule.event, blocked: false };
          }
          const r = await ctx.mcpInvoker(rule.mcpServer, rule.mcpTool, ctx.payload);
          return { ruleId: rule.id, event: rule.event, blocked: r.block, feedback: r.feedback };
        }
      }
    } catch (err) {
      return {
        ruleId: rule.id,
        event: rule.event,
        blocked: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

async function runHookCommand(
  command: string,
  payload: Record<string, unknown>,
  env: Record<string, string>,
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const isWin = process.platform === 'win32';
  const bin = isWin ? 'powershell.exe' : '/bin/sh';
  const args = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.stdin?.end(JSON.stringify(payload));

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ exitCode: 124, stdout, stderr: `${stderr}\nHook timed out` });
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}
