import module from 'node:module';
import { Worker } from 'node:worker_threads';
import type { JsonValue } from '@lite-agent/kernel';
import type {
  ToolContentBlock,
  ToolPipeline,
  ToolRestrictMask,
  ToolRunContext,
} from '@lite-agent/tools';

export interface CodeModeLimits {
  computeMs: number;              // Default 60_000 ms real CPU busy time
  maxWallMs: number;              // Default 600_000 ms wall clock cap
  maxOldGenerationSizeMb: number; // Default 512 MB V8 heap cap
  maxOutputBytes: number;         // Default 64 MiB output cap
  maxParallelSubCalls: number;    // Default 10 bounded parallel sub-calls
}

export const DEFAULT_CODE_MODE_LIMITS: CodeModeLimits = {
  computeMs: 60_000,
  maxWallMs: 600_000,
  maxOldGenerationSizeMb: 512,
  maxOutputBytes: 64 * 1024 * 1024,
  maxParallelSubCalls: 10,
};

export interface CodeModeExecutionResult {
  ok: boolean;
  returnValue: JsonValue;
  logs: string[];
  subCallCount: number;
  deferredImages: Array<Extract<ToolContentBlock, { type: 'image' }>>;
  computeMsUsed: number;
  wallMsUsed: number;
  error?: string;
}

/**
 * Strips TypeScript annotations on the host side before shipping pure JS into the isolated worker.
 */
export function stripTypeScriptHostSide(code: string): string {
  const modAny = module as unknown as {
    stripTypeScriptTypes?: (src: string, opts?: { mode?: string }) => string;
  };
  if (typeof modAny.stripTypeScriptTypes === 'function') {
    try {
      return modAny.stripTypeScriptTypes(code, { mode: 'strip' });
    } catch {
      // Fallback if snippet is an async body (wrap then unwrap)
      const wrapped = `async function __lite_entry__() {\n${code}\n}`;
      try {
        const stripped = modAny.stripTypeScriptTypes(wrapped, { mode: 'strip' });
        const openIdx = stripped.indexOf('{');
        const closeIdx = stripped.lastIndexOf('}');
        if (openIdx >= 0 && closeIdx > openIdx) {
          return stripped.slice(openIdx + 1, closeIdx);
        }
      } catch {
        // Fall through to raw code
      }
    }
  }
  return code;
}

/**
 * Reconstructs an inbound cross-port frame safely using only own enumerable properties
 * to eliminate prototype pollution or forged message prototypes.
 */
function sanitizeInboundFrame(raw: unknown): Record<string, unknown> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    clean[key] = deepSanitizePlain((raw as Record<string, unknown>)[key], 0);
  }
  return clean;
}

function deepSanitizePlain(val: unknown, depth: number): unknown {
  if (depth > 16) return null;
  if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => deepSanitizePlain(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!Object.prototype.hasOwnProperty.call(val, key)) continue;
      out[key] = deepSanitizePlain((val as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  }
  return undefined;
}

/**
 * Runs a batch orchestration script in a brand-new, non-pooled isolated Worker Thread:
 * - Empty env: {} and empty execArgv: []
 * - 512 MB V8 heap limit
 * - Dual quotas: real CPU eventLoopUtilization() busy computeMs (polled every 25ms) + maxWallMs
 * - Every `await tools.xxx(args)` re-enters the full 5-stage ToolPipeline with parentCallId
 */
export async function runInIsolatedCodeWorker(params: {
  code: string;
  pipeline: ToolPipeline;
  parentCtx: ToolRunContext;
  mask?: ToolRestrictMask;
  limits?: Partial<CodeModeLimits>;
}): Promise<CodeModeExecutionResult> {
  const limits: CodeModeLimits = { ...DEFAULT_CODE_MODE_LIMITS, ...(params.limits ?? {}) };
  const strippedJs = stripTypeScriptHostSide(params.code);
  const availableToolNames = params.pipeline.registry
    .listAll()
    .filter((t) => t.name !== 'run_code')
    .filter((t) => (!params.mask?.allow || params.mask.allow.includes(t.name)))
    .filter((t) => (!params.mask?.deny || !params.mask.deny.includes(t.name)))
    .map((t) => t.name);

  const workerBootstrap = `
    const { parentPort, workerData } = require('node:worker_threads');
    const pending = new Map();
    let nextReqId = 1;

    parentPort.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'tool_response') {
        const slot = pending.get(msg.reqId);
        if (!slot) return;
        pending.delete(msg.reqId);
        if (msg.ok) slot.resolve(msg.output);
        else slot.reject(new Error(msg.error || 'Sub-tool failed'));
      }
    });

    const tools = Object.create(null);
    for (const name of workerData.toolNames) {
      tools[name] = (args = {}) => {
        const reqId = nextReqId++;
        return new Promise((resolve, reject) => {
          pending.set(reqId, { resolve, reject });
          parentPort.postMessage({ kind: 'tool_call', reqId, toolName: name, args });
        });
      };
    }
    Object.freeze(tools);

    const safeConsole = {
      log: (...items) => {
        const line = items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
        parentPort.postMessage({ kind: 'log', line });
      },
      warn: (...items) => safeConsole.log('[warn]', ...items),
      error: (...items) => safeConsole.log('[error]', ...items),
    };

    (async () => {
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        const fn = new AsyncFunction('tools', 'console', workerData.code);
        const value = await fn(tools, safeConsole);
        parentPort.postMessage({ kind: 'done', ok: true, value: value === undefined ? null : value });
      } catch (err) {
        parentPort.postMessage({
          kind: 'done',
          ok: false,
          error: err && err.message ? String(err.message) : String(err),
        });
      }
    })();
  `;

  const startedWall = Date.now();
  const logs: string[] = [];
  let outputBytes = 0;
  let subCallCount = 0;
  const deferredImages: Array<Extract<ToolContentBlock, { type: 'image' }>> = [];
  let activeSubCalls = 0;
  const waitingSubCalls: Array<() => void> = [];

  const acquireSubSlot = async () => {
    if (activeSubCalls < limits.maxParallelSubCalls) {
      activeSubCalls++;
      return;
    }
    await new Promise<void>((resolve) => waitingSubCalls.push(resolve));
    activeSubCalls++;
  };
  const releaseSubSlot = () => {
    activeSubCalls--;
    const next = waitingSubCalls.shift();
    if (next) next();
  };

  return new Promise<CodeModeExecutionResult>((resolve) => {
    let settled = false;
    let computeMsUsed = 0;

    // Never pool workers; empty env & execArgv + 512MB heap limit
    const worker = new Worker(workerBootstrap, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: {
        code: strippedJs,
        toolNames: availableToolNames,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: limits.maxOldGenerationSizeMb,
      },
    });

    const finish = (res: Omit<CodeModeExecutionResult, 'computeMsUsed' | 'wallMsUsed'>) => {
      if (settled) return;
      settled = true;
      clearInterval(eluInterval);
      clearTimeout(wallTimer);
      params.parentCtx.signal.removeEventListener('abort', onAbort);
      void worker.terminate();
      resolve({
        ...res,
        computeMsUsed: Math.round(computeMsUsed),
        wallMsUsed: Date.now() - startedWall,
      });
    };

    const onAbort = () => {
      finish({
        ok: false,
        returnValue: null,
        logs,
        subCallCount,
        deferredImages,
        error: 'Code Mode worker aborted by user',
      });
    };
    params.parentCtx.signal.addEventListener('abort', onAbort, { once: true });

    // Poll real CPU busy time every 25ms via eventLoopUtilization()
    let prevElu = worker.performance.eventLoopUtilization();
    const eluInterval = setInterval(() => {
      if (settled) return;
      try {
        const delta = worker.performance.eventLoopUtilization(prevElu);
        prevElu = worker.performance.eventLoopUtilization();
        computeMsUsed += delta.active;
        if (computeMsUsed >= limits.computeMs) {
          finish({
            ok: false,
            returnValue: null,
            logs,
            subCallCount,
            deferredImages,
            error: `Code Mode CPU compute quota exceeded (${limits.computeMs}ms busy time)`,
          });
        }
      } catch {
        // Worker exited
      }
    }, 25);

    const wallTimer = setTimeout(() => {
      finish({
        ok: false,
        returnValue: null,
        logs,
        subCallCount,
        deferredImages,
        error: `Code Mode wall-clock timeout exceeded (${limits.maxWallMs}ms)`,
      });
    }, limits.maxWallMs);

    worker.on('message', (rawMsg) => {
      if (settled) return;
      const frame = sanitizeInboundFrame(rawMsg);
      if (!frame || typeof frame.kind !== 'string') return;

      if (frame.kind === 'log' && typeof frame.line === 'string') {
        const bytes = Buffer.byteLength(frame.line, 'utf8');
        if (outputBytes + bytes <= limits.maxOutputBytes) {
          outputBytes += bytes;
          logs.push(frame.line);
        }
        return;
      }

      if (frame.kind === 'tool_call') {
        const reqId = Number(frame.reqId);
        const toolName = String(frame.toolName ?? '');
        const args = (frame.args ?? {}) as Record<string, unknown>;
        subCallCount += 1;

        void (async () => {
          await acquireSubSlot();
          try {
            const subOutcome = await params.pipeline.execute({
              toolName,
              rawArgs: args,
              mode: 'both',
              mask: params.mask,
              isCodeModeSubCall: true,
              ctx: {
                ...params.parentCtx,
                toolCallId: `${params.parentCtx.toolCallId}_sub_${reqId}`,
                parentCallId: params.parentCtx.toolCallId,
              },
            });

            // Defer image attachments from sub-calls with source marker
            for (const blk of subOutcome.modelBlocks) {
              if (blk.type === 'image') {
                deferredImages.push({ ...blk, sourceTool: toolName });
              }
            }

            if (!settled) {
              worker.postMessage({
                kind: 'tool_response',
                reqId,
                ok: subOutcome.ok,
                output: subOutcome.output ?? null,
                error: subOutcome.error,
              });
            }
          } catch (err) {
            if (!settled) {
              worker.postMessage({
                kind: 'tool_response',
                reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          } finally {
            releaseSubSlot();
          }
        })();
        return;
      }

      if (frame.kind === 'done') {
        const val = (frame.value ?? null) as JsonValue;
        const valBytes = Buffer.byteLength(JSON.stringify(val), 'utf8');
        if (outputBytes + valBytes > limits.maxOutputBytes) {
          finish({
            ok: false,
            returnValue: null,
            logs,
            subCallCount,
            deferredImages,
            error: `Code Mode output exceeded maxOutputBytes (${limits.maxOutputBytes})`,
          });
          return;
        }
        finish({
          ok: Boolean(frame.ok),
          returnValue: val,
          logs,
          subCallCount,
          deferredImages,
          error: typeof frame.error === 'string' ? frame.error : undefined,
        });
      }
    });

    worker.on('error', (err) => {
      finish({
        ok: false,
        returnValue: null,
        logs,
        subCallCount,
        deferredImages,
        error: `Worker runtime error: ${err.message}`,
      });
    });

    worker.on('exit', (code) => {
      if (!settled) {
        finish({
          ok: false,
          returnValue: null,
          logs,
          subCallCount,
          deferredImages,
          error: `Worker exited unexpectedly with code ${code}`,
        });
      }
    });
  });
}
