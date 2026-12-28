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

export interface BrowserOpenResult {
  ok: boolean;
  tabId: number;
  url: string;
  title: string;
}

export interface BrowserSnapshotElement {
  refId: string;
  role: string;
  tag: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  href?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
}

export interface BrowserSnapshotResult {
  ok: boolean;
  tabId: number;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number; scrollHeight: number };
  elements: BrowserSnapshotElement[];
  textExcerpt?: string;
}

export interface BrowserActionResult {
  ok: boolean;
  tabId: number;
  url: string;
  title: string;
  x?: number;
  y?: number;
  refId?: string;
  typedChars?: number;
  submitted?: boolean;
  direction?: string;
  amount?: number;
  scroll?: { x: number; y: number; scrollHeight: number };
}

export interface BrowserScreenshotResult {
  ok: boolean;
  tabId: number;
  url: string;
  title: string;
  width: number;
  height: number;
  mimeType: string;
  imageBase64?: string;
  captureAttachmentId?: string;
  captureMediaUrl?: string;
  captureLocalPath?: string;
}

export interface BrowserControlBridge {
  isEnabled(): boolean;
  isConnected(): boolean;
  isPaused(): boolean;
  open(
    params: { url: string; newTab?: boolean; timeoutMs?: number },
    signal?: AbortSignal
  ): Promise<BrowserOpenResult>;
  snapshot(
    params: { tabId?: number; maxElements?: number; includeText?: boolean },
    signal?: AbortSignal
  ): Promise<BrowserSnapshotResult>;
  click(
    params: {
      refId?: string;
      x?: number;
      y?: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      tabId?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserActionResult>;
  type(
    params: {
      refId?: string;
      text: string;
      clear?: boolean;
      submit?: boolean;
      tabId?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserActionResult>;
  scroll(
    params: {
      direction?: 'down' | 'up' | 'left' | 'right';
      amount?: number;
      refId?: string;
      tabId?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserActionResult>;
  screenshot(
    params: {
      tabId?: number;
      fullPage?: boolean;
      format?: 'jpeg' | 'png';
      quality?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserScreenshotResult>;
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
  browserControl?: BrowserControlBridge;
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
