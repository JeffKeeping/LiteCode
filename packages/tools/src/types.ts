import type { JsonValue, LiteContext } from '@lite-agent/kernel';
import type { PermissionAxes } from '@lite-agent/permissions';
import type { SandboxMode } from '@lite-agent/sandbox';

export type JsonSchemaNode = {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  items?: JsonSchemaNode;
  enum?: JsonValue[];
  additionalProperties?: boolean | JsonSchemaNode;
  default?: JsonValue;
};

export type JsonSchemaObject = JsonSchemaNode & {
  type: 'object';
  properties: Record<string, JsonSchemaNode>;
};

export type ToolCardKind = 'generic' | 'terminal' | 'diff' | 'search' | 'read' | 'web';

export interface ToolCallCardView {
  kind: ToolCardKind;
  title: string;
  subtitle?: string;
  command?: string;
  path?: string;
  query?: string;
  url?: string;
  meta?: Record<string, JsonValue>;
}

export interface ToolResultCardView {
  kind: ToolCardKind;
  title: string;
  status: 'ok' | 'error' | 'denied';
  summary?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  path?: string;
  before?: string;
  after?: string;
  addedLines?: number;
  removedLines?: number;
  matches?: Array<{ path: string; line?: number; preview: string }>;
  content?: string;
  url?: string;
  meta?: Record<string, JsonValue>;
}

export type ToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; base64: string; attachmentId?: string; sourceTool?: string };

export interface PageCaptureRequest {
  target: string;
  workspacePath: string;
  width?: number;
  height?: number;
  waitMs?: number;
}

export interface PageCaptureResult {
  ok: boolean;
  url: string;
  title?: string;
  viewport: { width: number; height: number };
  imageBase64?: string;
  mimeType?: string;
  captureAttachmentId?: string;
  captureMediaUrl?: string;
  captureLocalPath?: string;
  consoleErrors: string[];
  pageErrors: string[];
  consoleWarnings: string[];
  domSummary?: string;
  error?: string;
}

export interface ToolRunContext {
  sessionId: string;
  toolCallId: string;
  workspacePath: string;
  sessionTempDir: string;
  sandboxMode: SandboxMode;
  permissionAxesSnapshot?: PermissionAxes;
  terminalId?: string | null;
  signal: AbortSignal;
  kernel: LiteContext;
  env: Record<string, string>;
  parentCallId?: string;
  sourceSubagentId?: string;
  sourceSubagentRole?: string;
  emitSessionEvent?: (type: string, payload: Record<string, unknown>) => void;
  capturePage?: (req: PageCaptureRequest) => Promise<PageCaptureResult>;
}

export interface LiteToolDefinition<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput extends JsonValue = JsonValue,
> {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
  outputSchema: JsonSchemaNode;
  isConcurrencySafe?: (args: TInput) => boolean;
  isReadOnly?: (args: TInput) => boolean;
  isDestructive?: (args: TInput) => boolean;
  allowRemote?: boolean;
  timeoutMs?: number;
  execute(args: TInput, ctx: ToolRunContext): Promise<TOutput>;
  renderForModel(args: TInput, output: TOutput): ToolContentBlock[];
  presentationMeta?(args: TInput, output: TOutput): JsonValue;
  presentCall?(args: TInput): ToolCallCardView | undefined;
  presentResult?(args: TInput, meta: JsonValue): ToolResultCardView | undefined;
}

export interface BuiltTool<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput extends JsonValue = JsonValue,
> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly outputSchema: JsonSchemaNode;
  readonly allowRemote: boolean;
  readonly timeoutMs: number;
  isConcurrencySafe(args: unknown): boolean;
  isReadOnly(args: unknown): boolean;
  isDestructive(args: unknown): boolean;
  validateArgs(args: unknown): { ok: true; value: Readonly<TInput> } | { ok: false; error: string };
  execute(args: Readonly<TInput>, ctx: ToolRunContext): Promise<TOutput>;
  renderForModel(args: Readonly<TInput>, output: TOutput): ToolContentBlock[];
  presentationMeta(args: Readonly<TInput>, output: TOutput): JsonValue;
  presentCall(args: Readonly<TInput>): ToolCallCardView;
  presentResult(args: Readonly<TInput>, meta: JsonValue, isError: boolean): ToolResultCardView;
}

export type ToolsPresentationMode = 'native' | 'code' | 'both';

export interface ToolExecutionOutcome {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  denied?: boolean;
  output?: JsonValue;
  error?: string;
  modelBlocks: ToolContentBlock[];
  callCard: ToolCallCardView;
  resultCard: ToolResultCardView;
  presentationMeta: JsonValue;
  additionalContexts: string[];
  durationMs: number;
}
