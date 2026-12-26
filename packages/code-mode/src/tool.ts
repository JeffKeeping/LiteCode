import { buildTool, type BuiltTool, type ToolContentBlock, type ToolPipeline } from '@lite-agent/tools';
import { runInIsolatedCodeWorker, type CodeModeLimits } from './worker-runner.js';

export function createRunCodeTool(
  pipeline: ToolPipeline,
  limits?: Partial<CodeModeLimits>
): BuiltTool<any, any> {
  return buildTool({
    name: 'run_code',
    description:
      'Execute an async TypeScript/JavaScript orchestration script inside an isolated Worker Thread with typed `tools.*` bindings. Intermediate results stay in worker memory; only returned value and console.log summaries enter context.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async TypeScript/JavaScript body using `await tools.<name>(args)` and `return ...`' },
      },
      required: ['code'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: limits?.maxWallMs ?? 600_000,
    async execute(args, ctx) {
      const res = await runInIsolatedCodeWorker({
        code: String(args.code),
        pipeline,
        parentCtx: ctx,
        limits,
      });
      if (!res.ok) {
        throw new Error(res.error ?? 'run_code execution failed');
      }
      return {
        returnValue: res.returnValue,
        logs: res.logs,
        subCallCount: res.subCallCount,
        computeMsUsed: res.computeMsUsed,
        wallMsUsed: res.wallMsUsed,
        deferredImages: res.deferredImages as any,
      };
    },
    renderForModel(_args, out: any) {
      const blocks: ToolContentBlock[] = [
        {
          type: 'text',
          text: [
            `Code Mode completed (${out.subCallCount} sub-calls, CPU ${out.computeMsUsed}ms / Wall ${out.wallMsUsed}ms).`,
            out.logs?.length ? `Logs:\n${(out.logs as string[]).join('\n')}` : '',
            `Return:\n${JSON.stringify(out.returnValue, null, 2)}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ];
      if (Array.isArray(out.deferredImages)) {
        for (const img of out.deferredImages) {
          blocks.push(img);
        }
      }
      return blocks;
    },
    presentCall(args) {
      return {
        kind: 'terminal',
        title: 'Code Mode Worker',
        command: String(args.code).slice(0, 200),
      };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'terminal',
        title: `Code Mode (${meta.subCallCount ?? 0} 子调用)`,
        status: 'ok',
        exitCode: 0,
        stdout: `${(meta.logs ?? []).join('\n')}\n=> ${JSON.stringify(meta.returnValue)}`.trim(),
        summary: `CPU ${meta.computeMsUsed ?? 0}ms / 挂钟 ${meta.wallMsUsed ?? 0}ms`,
      };
    },
  });
}
