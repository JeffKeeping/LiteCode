import type {
  BailListener,
  EventMap,
  InvariantCheck,
  InvariantViolation,
  LiteContext,
  LitePlugin,
  ServiceMap,
  WaterfallEvents,
  WaterfallMiddleware,
  WaterfallResult,
} from './types.js';
import { InvariantViolationError } from './types.js';

interface PendingPlugin {
  plugin: LitePlugin<any>;
  config: unknown;
  childCtx: LiteContextImpl;
  activated: boolean;
  cleanup?: (() => void | Promise<void>) | void;
}

interface KernelSharedState {
  strictInvariants: boolean;
  violations: InvariantViolation[];
  onViolation?: (violation: InvariantViolation) => void;
}

export interface KernelOptions {
  scopeId?: string;
  strictInvariants?: boolean;
  onInvariantViolation?: (violation: InvariantViolation) => void;
}

class LiteContextImpl implements LiteContext {
  readonly scopeId: string;
  private readonly parent: LiteContextImpl | null;
  private readonly host: LiteContextImpl;
  private readonly shared: KernelSharedState;
  private readonly services = new Map<string, unknown>();
  private readonly emitListeners = new Map<string, Set<(payload: any) => void>>();
  private readonly serialListeners = new Map<string, Set<(payload: any) => void | Promise<void>>>();
  private readonly bailListeners = new Map<string, Set<BailListener>>();
  private readonly waterfallMiddlewares = new Map<string, Set<WaterfallMiddleware>>();
  private readonly invariants = new Map<string, InvariantCheck>();
  private readonly children = new Set<LiteContextImpl>();
  private readonly disposers: Array<() => void | Promise<void>> = [];
  private readonly pendingPlugins = new Set<PendingPlugin>();
  private _disposed = false;

  constructor(
    scopeId: string,
    parent: LiteContextImpl | null,
    shared: KernelSharedState,
    host?: LiteContextImpl
  ) {
    this.scopeId = scopeId;
    this.parent = parent;
    this.host = host ?? this;
    this.shared = shared;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  get strictInvariants(): boolean {
    return this.shared.strictInvariants;
  }

  private assertNotDisposed(op: string): void {
    if (this._disposed) {
      throw new Error(`Cannot perform "${op}" on disposed LiteContext scope "${this.scopeId}"`);
    }
  }

  fork(scopeId: string): LiteContext {
    this.assertNotDisposed('fork');
    const child = new LiteContextImpl(`${this.scopeId}/${scopeId}`, this.host, this.shared);
    this.children.add(child);
    return child;
  }

  private createPluginFiber(pluginName: string): LiteContextImpl {
    const fiber = new LiteContextImpl(`${this.scopeId}/plugin:${pluginName}`, this.host, this.shared, this.host);
    this.children.add(fiber);
    return fiber;
  }

  provide<K extends keyof ServiceMap & string>(key: K, service: ServiceMap[K]): () => void {
    this.assertNotDisposed(`provide:${key}`);
    const target = this.host;
    target.services.set(key, service);
    target.emit('kernel/service-provided', { key, scopeId: this.scopeId });
    void target.tryActivatePendingPlugins();

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (target.services.get(key) === service) {
        target.services.delete(key);
        target.emit('kernel/service-removed', { key, scopeId: this.scopeId });
      }
    };
    this.onDispose(release);
    return release;
  }

  get<K extends keyof ServiceMap & string>(key: K): ServiceMap[K] | undefined {
    let cursor: LiteContextImpl | null = this.host;
    while (cursor) {
      if (cursor.services.has(key)) {
        return cursor.services.get(key) as ServiceMap[K];
      }
      cursor = cursor.parent;
    }
    return undefined;
  }

  require<K extends keyof ServiceMap & string>(key: K): NonNullable<ServiceMap[K]> {
    const svc = this.get(key);
    if (svc === undefined || svc === null) {
      throw new Error(`Required service "${key}" is not provided in scope "${this.scopeId}"`);
    }
    return svc as NonNullable<ServiceMap[K]>;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  async use<TConfig = undefined>(
    plugin: LitePlugin<TConfig>,
    config?: TConfig
  ): Promise<() => Promise<void>> {
    this.assertNotDisposed(`use:${plugin.name}`);
    const childCtx = this.createPluginFiber(plugin.name);
    const entry: PendingPlugin = {
      plugin,
      config,
      childCtx,
      activated: false,
    };

    if (this.areDependenciesReady(plugin.inject)) {
      await this.activatePlugin(entry);
    } else {
      this.host.pendingPlugins.add(entry);
      childCtx.onDispose(() => {
        this.host.pendingPlugins.delete(entry);
      });
    }

    return async () => {
      this.host.pendingPlugins.delete(entry);
      await childCtx.dispose();
    };
  }

  private areDependenciesReady(inject?: readonly string[]): boolean {
    if (!inject || inject.length === 0) return true;
    return inject.every((dep) => this.has(dep));
  }

  private async activatePlugin(entry: PendingPlugin): Promise<void> {
    if (entry.activated || entry.childCtx.disposed) return;
    entry.activated = true;
    this.pendingPlugins.delete(entry);

    // Optional soft dependencies degrade cleanly (undefined when missing)
    const cleanup = await entry.plugin.apply(entry.childCtx, entry.config);
    if (typeof cleanup === 'function') {
      entry.cleanup = cleanup;
      entry.childCtx.onDispose(cleanup);
    }
    this.emit('kernel/plugin-activated', {
      plugin: entry.plugin.name,
      scopeId: entry.childCtx.scopeId,
      missingOptional: (entry.plugin.optional ?? []).filter((dep) => !this.has(dep)),
    });
  }

  private async tryActivatePendingPlugins(): Promise<void> {
    const queue = Array.from(this.pendingPlugins);
    for (const entry of queue) {
      if (!entry.activated && !entry.childCtx.disposed && this.areDependenciesReady(entry.plugin.inject)) {
        await this.activatePlugin(entry);
      }
    }
    for (const child of this.children) {
      await child.tryActivatePendingPlugins();
    }
  }

  private getScopeChainRootFirst(): LiteContextImpl[] {
    const chain: LiteContextImpl[] = [];
    let cursor: LiteContextImpl | null = this.host;
    while (cursor) {
      chain.push(cursor);
      cursor = cursor.parent;
    }
    return chain.reverse();
  }

  on<E extends keyof EventMap & string>(event: E, listener: EventMap[E]): () => void {
    this.assertNotDisposed(`on:${event}`);
    const target = this.host;
    let set = target.emitListeners.get(event);
    if (!set) {
      set = new Set();
      target.emitListeners.set(event, set);
    }
    set.add(listener);
    const off = () => {
      set?.delete(listener);
    };
    this.onDispose(off);
    return off;
  }

  onSerial<TPayload = any>(
    event: string,
    listener: (payload: TPayload) => void | Promise<void>
  ): () => void {
    this.assertNotDisposed(`onSerial:${event}`);
    const target = this.host;
    let set = target.serialListeners.get(event);
    if (!set) {
      set = new Set();
      target.serialListeners.set(event, set);
    }
    set.add(listener);
    const off = () => {
      set?.delete(listener);
    };
    this.onDispose(off);
    return off;
  }

  onBail<TPayload = any, TResult = any>(
    event: string,
    listener: BailListener<TPayload, TResult>
  ): () => void {
    this.assertNotDisposed(`onBail:${event}`);
    const target = this.host;
    let set = target.bailListeners.get(event);
    if (!set) {
      set = new Set();
      target.bailListeners.set(event, set);
    }
    set.add(listener);
    const off = () => {
      set?.delete(listener);
    };
    this.onDispose(off);
    return off;
  }

  onWaterfall<E extends keyof WaterfallEvents & string>(
    event: E,
    middleware: WaterfallMiddleware<WaterfallEvents[E], WaterfallResult[E]>
  ): () => void {
    this.assertNotDisposed(`onWaterfall:${event}`);
    const target = this.host;
    let set = target.waterfallMiddlewares.get(event);
    if (!set) {
      set = new Set();
      target.waterfallMiddlewares.set(event, set);
    }
    set.add(middleware);
    const off = () => {
      set?.delete(middleware);
    };
    this.onDispose(off);
    return off;
  }

  emit<TPayload = any>(event: string, payload: TPayload): void {
    const chain = this.getScopeChainRootFirst();
    for (const scope of chain) {
      const listeners = scope.emitListeners.get(event);
      if (!listeners) continue;
      for (const fn of Array.from(listeners)) {
        fn(payload);
      }
    }
  }

  async serial<TPayload = any>(event: string, payload: TPayload): Promise<void> {
    const chain = this.getScopeChainRootFirst();
    for (const scope of chain) {
      const listeners = scope.serialListeners.get(event);
      if (!listeners) continue;
      for (const fn of Array.from(listeners)) {
        await fn(payload);
      }
    }
  }

  async bail<TPayload = any, TResult = any>(
    event: string,
    payload: TPayload
  ): Promise<TResult | undefined> {
    const chain = this.getScopeChainRootFirst();
    for (const scope of chain) {
      const listeners = scope.bailListeners.get(event);
      if (!listeners) continue;
      for (const fn of Array.from(listeners)) {
        const res = await fn(payload);
        if (res !== undefined) {
          return res as TResult;
        }
      }
    }
    return undefined;
  }

  async waterfall<E extends keyof WaterfallEvents & string>(
    event: E,
    payload: WaterfallEvents[E],
    terminal: (finalPayload: WaterfallEvents[E]) => Promise<WaterfallResult[E]>
  ): Promise<WaterfallResult[E]> {
    const middlewares: WaterfallMiddleware<WaterfallEvents[E], WaterfallResult[E]>[] = [];
    const chain = this.getScopeChainRootFirst();
    for (const scope of chain) {
      const set = scope.waterfallMiddlewares.get(event);
      if (set) {
        for (const mw of set) {
          middlewares.push(mw);
        }
      }
    }

    const dispatch = async (
      idx: number,
      currentPayload: WaterfallEvents[E]
    ): Promise<WaterfallResult[E]> => {
      if (idx >= middlewares.length) {
        return terminal(currentPayload);
      }
      const mw = middlewares[idx]!;
      let called = false;
      return mw(currentPayload, async (nextPayload?: WaterfallEvents[E]) => {
        if (called) {
          throw new Error(`Waterfall next() called multiple times on event "${event}"`);
        }
        called = true;
        return dispatch(idx + 1, nextPayload !== undefined ? nextPayload : currentPayload);
      });
    };

    return dispatch(0, payload);
  }

  registerInvariant(check: InvariantCheck): () => void {
    this.assertNotDisposed(`registerInvariant:${check.name}`);
    const target = this.host;
    target.invariants.set(check.name, check);
    const off = () => {
      target.invariants.delete(check.name);
    };
    this.onDispose(off);
    return off;
  }

  assertInvariant(name: string, condition: boolean, message: string, details?: unknown): void {
    if (condition) return;
    const violation: InvariantViolation = {
      name,
      message,
      scopeId: this.scopeId,
      timestamp: Date.now(),
      details,
    };
    this.shared.violations.push(violation);
    this.shared.onViolation?.(violation);
    this.emit('kernel/invariant-violation', violation);
    if (this.shared.strictInvariants) {
      throw new InvariantViolationError(violation);
    }
  }

  verifyAllInvariants(): InvariantViolation[] {
    const found: InvariantViolation[] = [];
    const inspect = (scope: LiteContextImpl) => {
      for (const inv of scope.invariants.values()) {
        const res = inv.check();
        if (!res.ok) {
          const violation: InvariantViolation = {
            name: inv.name,
            message: res.message ?? `Invariant "${inv.name}" failed`,
            scopeId: scope.scopeId,
            timestamp: Date.now(),
            details: res.details,
          };
          found.push(violation);
          this.shared.violations.push(violation);
          this.shared.onViolation?.(violation);
          if (this.shared.strictInvariants) {
            throw new InvariantViolationError(violation);
          }
        }
      }
      for (const child of scope.children) {
        inspect(child);
      }
    };
    inspect(this);
    return found;
  }

  onDispose(fn: () => void | Promise<void>): () => void {
    if (this._disposed) {
      void fn();
      return () => {};
    }
    this.disposers.push(fn);
    return () => {
      const idx = this.disposers.indexOf(fn);
      if (idx >= 0) this.disposers.splice(idx, 1);
    };
  }

  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;

    // Child-first Fiber disposal in reverse creation order
    const childrenReverse = Array.from(this.children).reverse();
    for (const child of childrenReverse) {
      await child.dispose();
    }
    this.children.clear();
    this.pendingPlugins.clear();

    // Reverse-order disposer execution (LIFO)
    const errors: unknown[] = [];
    for (let i = this.disposers.length - 1; i >= 0; i--) {
      try {
        await this.disposers[i]!();
      } catch (err) {
        errors.push(err);
      }
    }
    this.disposers.length = 0;
    this.emitListeners.clear();
    this.serialListeners.clear();
    this.bailListeners.clear();
    this.waterfallMiddlewares.clear();
    this.invariants.clear();
    this.services.clear();

    if (this.parent) {
      this.parent.children.delete(this);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `Errors while disposing scope "${this.scopeId}"`);
    }
  }
}

export function createKernel(options: KernelOptions = {}): LiteContext {
  const shared: KernelSharedState = {
    strictInvariants: options.strictInvariants ?? process.env.LITE_AGENT_STRICT_INVARIANTS === '1',
    violations: [],
    onViolation: options.onInvariantViolation,
  };
  return new LiteContextImpl(options.scopeId ?? 'root', null, shared);
}
