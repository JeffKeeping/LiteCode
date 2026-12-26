import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';

/**
 * 1. Goal Multi-Turn Autonomous Engine
 * Uses GoalRef { id, revision } CAS optimistic lock (max 256 rounds) and immediately
 * yields control whenever fresh human input arrives.
 */
export interface GoalRef {
  id: string;
  revision: number;
}

export interface GoalRunResult {
  ref: GoalRef;
  roundsExecuted: number;
  status: 'achieved' | 'yielded_to_human' | 'cas_conflict' | 'max_rounds_reached';
  lastSummary: string;
}

export class GoalOrchestrator {
  private readonly revisions = new Map<string, number>();

  createGoal(id = `goal_${crypto.randomBytes(4).toString('hex')}`): GoalRef {
    const rev = (this.revisions.get(id) ?? 0) + 1;
    this.revisions.set(id, rev);
    return { id, revision: rev };
  }

  bumpRevision(id: string): number {
    const rev = (this.revisions.get(id) ?? 0) + 1;
    this.revisions.set(id, rev);
    return rev;
  }

  async runGoal(params: {
    ref: GoalRef;
    maxRounds?: number;
    hasHumanInput: () => boolean;
    executeRound: (round: number) => Promise<{ done: boolean; summary: string }>;
  }): Promise<GoalRunResult> {
    const cap = Math.min(256, Math.max(1, params.maxRounds ?? 256));
    let lastSummary = '';
    for (let round = 1; round <= cap; round++) {
      // CAS optimistic lock prevents stale continuation after goal revision changed
      if (this.revisions.get(params.ref.id) !== params.ref.revision) {
        return { ref: params.ref, roundsExecuted: round - 1, status: 'cas_conflict', lastSummary };
      }
      // Immediately yield control if new human input arrives
      if (params.hasHumanInput()) {
        return { ref: params.ref, roundsExecuted: round - 1, status: 'yielded_to_human', lastSummary };
      }
      const step = await params.executeRound(round);
      lastSummary = step.summary;
      if (step.done) {
        return { ref: params.ref, roundsExecuted: round, status: 'achieved', lastSummary };
      }
    }
    return { ref: params.ref, roundsExecuted: cap, status: 'max_rounds_reached', lastSummary };
  }
}

/**
 * 2. Workflow Script Runner (isolated Worker Thread exposing phase / log / agent / parallel / pipeline)
 */
export interface WorkflowRunResult {
  ok: boolean;
  result: unknown;
  phases: string[];
  logs: string[];
  error?: string;
}

export async function runWorkflowScript(params: {
  script: string;
  invokeAgent: (role: string, prompt: string) => Promise<string>;
  timeoutMs?: number;
}): Promise<WorkflowRunResult> {
  const timeoutMs = params.timeoutMs ?? 120_000;
  const phases: string[] = [];
  const logs: string[] = [];

  const bootstrap = `
    const { parentPort, workerData } = require('node:worker_threads');
    const pending = new Map();
    let seq = 1;
    parentPort.on('message', (msg) => {
      if (msg && msg.kind === 'agent_reply') {
        const slot = pending.get(msg.id);
        if (!slot) return;
        pending.delete(msg.id);
        if (msg.ok) slot.resolve(msg.output);
        else slot.reject(new Error(msg.error));
      }
    });
    const phase = (name) => parentPort.postMessage({ kind: 'phase', name: String(name) });
    const log = (...args) => parentPort.postMessage({ kind: 'log', text: args.map(String).join(' ') });
    const agent = (role, prompt) => new Promise((resolve, reject) => {
      const id = seq++;
      pending.set(id, { resolve, reject });
      parentPort.postMessage({ kind: 'agent_call', id, role: String(role), prompt: String(prompt) });
    });
    const parallel = (tasks) => Promise.all(tasks.map((fn) => (typeof fn === 'function' ? fn() : fn)));
    const pipeline = async (initial, stages) => {
      let acc = initial;
      for (const stage of stages) acc = await stage(acc);
      return acc;
    };
    (async () => {
      try {
        const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
        const fn = new AsyncFn('phase', 'log', 'agent', 'parallel', 'pipeline', workerData.script);
        const result = await fn(phase, log, agent, parallel, pipeline);
        parentPort.postMessage({ kind: 'done', ok: true, result });
      } catch (err) {
        parentPort.postMessage({ kind: 'done', ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
  `;

  return new Promise<WorkflowRunResult>((resolve) => {
    let settled = false;
    const worker = new Worker(bootstrap, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: { script: params.script },
    });

    const finish = (out: WorkflowRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(out);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, result: null, phases, logs, error: `Workflow timed out (${timeoutMs}ms)` });
    }, timeoutMs);

    worker.on('message', (msg: any) => {
      if (settled || !msg) return;
      if (msg.kind === 'phase') phases.push(String(msg.name));
      else if (msg.kind === 'log') logs.push(String(msg.text));
      else if (msg.kind === 'agent_call') {
        void params
          .invokeAgent(String(msg.role), String(msg.prompt))
          .then((output) => worker.postMessage({ kind: 'agent_reply', id: msg.id, ok: true, output }))
          .catch((err) =>
            worker.postMessage({
              kind: 'agent_reply',
              id: msg.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
      } else if (msg.kind === 'done') {
        finish({ ok: Boolean(msg.ok), result: msg.result, phases, logs, error: msg.error });
      }
    });

    worker.on('error', (err) => finish({ ok: false, result: null, phases, logs, error: err.message }));
  });
}

/**
 * 3. Ralph Clean-Context Iteration Engine:
 * Launches a clean-context subagent per round (max 64 rounds), passing state ONLY
 * through a JSON-Schema-bounded handoff payload (max 16384 chars) and workspace files.
 */
export interface RalphHandoff {
  done: boolean;
  summary: string;
  nextStep: string;
  artifacts?: string[];
}

export const RALPH_MAX_ROUNDS = 64;
export const RALPH_MAX_HANDOFF_CHARS = 16_384;

export async function runRalphIterations(params: {
  initialObjective: string;
  maxRounds?: number;
  runCleanRound: (round: number, handoff: RalphHandoff) => Promise<RalphHandoff>;
}): Promise<{ rounds: number; completed: boolean; finalHandoff: RalphHandoff }> {
  const cap = Math.min(RALPH_MAX_ROUNDS, Math.max(1, params.maxRounds ?? RALPH_MAX_ROUNDS));
  let handoff: RalphHandoff = {
    done: false,
    summary: 'Initial clean iteration',
    nextStep: params.initialObjective,
    artifacts: [],
  };

  for (let round = 1; round <= cap; round++) {
    const next = await params.runCleanRound(round, handoff);
    const serialized = JSON.stringify(next);
    if (serialized.length > RALPH_MAX_HANDOFF_CHARS) {
      handoff = {
        done: Boolean(next.done),
        summary: String(next.summary ?? '').slice(0, 7500),
        nextStep: String(next.nextStep ?? '').slice(0, 7500),
        artifacts: Array.isArray(next.artifacts) ? next.artifacts.slice(0, 20) : [],
      };
    } else {
      handoff = next;
    }
    if (handoff.done) {
      return { rounds: round, completed: true, finalHandoff: handoff };
    }
  }
  return { rounds: cap, completed: false, finalHandoff: handoff };
}
