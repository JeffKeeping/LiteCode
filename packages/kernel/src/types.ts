export type EventMode = 'emit' | 'serial' | 'bail' | 'waterfall';

export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

// Extensible registries via TypeScript declaration merging or dynamic keys
export interface ServiceMap {
  [key: string]: unknown;
}

export interface EventMap {
  [event: string]: (payload: any) => void | Promise<void>;
}

export interface WaterfallEvents {
  [event: string]: any;
}

export interface WaterfallResult {
  [event: string]: any;
}

export type WaterfallNext<TPayload, TResult> = (
  updatedPayload?: TPayload
) => Promise<TResult>;

export type WaterfallMiddleware<TPayload = any, TResult = any> = (
  payload: TPayload,
  next: WaterfallNext<TPayload, TResult>
) => Promise<TResult>;

export type BailListener<TPayload = any, TResult = any> = (
  payload: TPayload
) => TResult | undefined | Promise<TResult | undefined>;

export interface LitePlugin<TConfig = unknown> {
  name: string;
  inject?: readonly (keyof ServiceMap & string)[];
  optional?: readonly (keyof ServiceMap & string)[];
  apply(
    ctx: LiteContext,
    config: TConfig
  ): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}

export interface InvariantViolation {
  name: string;
  message: string;
  scopeId: string;
  timestamp: number;
  details?: unknown;
}

export class InvariantViolationError extends Error {
  readonly violation: InvariantViolation;
  constructor(violation: InvariantViolation) {
    super(`[Invariant:${violation.name}] ${violation.message}`);
    this.name = 'InvariantViolationError';
    this.violation = violation;
  }
}

export interface InvariantCheck {
  name: string;
  check: () => { ok: boolean; message?: string; details?: unknown };
}

export interface LiteContext {
  readonly scopeId: string;
  readonly disposed: boolean;
  readonly strictInvariants: boolean;
  fork(scopeId: string): LiteContext;
  provide<K extends keyof ServiceMap & string>(key: K, service: ServiceMap[K]): () => void;
  get<K extends keyof ServiceMap & string>(key: K): ServiceMap[K] | undefined;
  require<K extends keyof ServiceMap & string>(key: K): NonNullable<ServiceMap[K]>;
  has(key: string): boolean;
  use<TConfig = undefined>(plugin: LitePlugin<TConfig>, config?: TConfig): Promise<() => Promise<void>>;
  on<E extends keyof EventMap & string>(event: E, listener: EventMap[E]): () => void;
  onSerial<TPayload = any>(event: string, listener: (payload: TPayload) => void | Promise<void>): () => void;
  onBail<TPayload = any, TResult = any>(event: string, listener: BailListener<TPayload, TResult>): () => void;
  onWaterfall<E extends keyof WaterfallEvents & string>(
    event: E,
    middleware: WaterfallMiddleware<WaterfallEvents[E], WaterfallResult[E]>
  ): () => void;
  emit<TPayload = any>(event: string, payload: TPayload): void;
  serial<TPayload = any>(event: string, payload: TPayload): Promise<void>;
  bail<TPayload = any, TResult = any>(event: string, payload: TPayload): Promise<TResult | undefined>;
  waterfall<E extends keyof WaterfallEvents & string>(
    event: E,
    payload: WaterfallEvents[E],
    terminal: (finalPayload: WaterfallEvents[E]) => Promise<WaterfallResult[E]>
  ): Promise<WaterfallResult[E]>;
  registerInvariant(check: InvariantCheck): () => void;
  assertInvariant(name: string, condition: boolean, message: string, details?: unknown): void;
  verifyAllInvariants(): InvariantViolation[];
  onDispose(fn: () => void | Promise<void>): () => void;
  dispose(): Promise<void>;
}
