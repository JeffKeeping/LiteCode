import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { LiteContext } from './types.js';

export interface ConfigSnapshot<T> {
  revision: number;
  value: T;
  loadedAt: number;
}

export class DeclarativeConfigWatcher<T extends Record<string, unknown>> {
  private readonly filePath: string;
  private readonly defaults: T;
  private snapshot: ConfigSnapshot<T>;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<(snap: ConfigSnapshot<T>) => void>();

  constructor(filePath: string, defaults: T) {
    this.filePath = filePath;
    this.defaults = structuredClone(defaults);
    this.snapshot = {
      revision: 1,
      value: this.loadFromDiskSync(),
      loadedAt: Date.now(),
    };
  }

  private loadFromDiskSync(): T {
    try {
      if (!fs.existsSync(this.filePath)) {
        return structuredClone(this.defaults);
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = (parseYaml(raw) as Partial<T> | null) ?? {};
      return deepMerge(structuredClone(this.defaults), parsed);
    } catch {
      return structuredClone(this.defaults);
    }
  }

  getSnapshot(): ConfigSnapshot<T> {
    return {
      revision: this.snapshot.revision,
      value: structuredClone(this.snapshot.value),
      loadedAt: this.snapshot.loadedAt,
    };
  }

  subscribe(listener: (snap: ConfigSnapshot<T>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Optimistic-lock atomic write to YAML config file.
   */
  update(expectedRevision: number, patch: Partial<T>): ConfigSnapshot<T> {
    if (expectedRevision !== this.snapshot.revision) {
      throw new Error(
        `Settings revision conflict: expected ${expectedRevision}, actual ${this.snapshot.revision}`
      );
    }
    const nextValue = deepMerge(structuredClone(this.snapshot.value), patch);
    this.persistSync(nextValue);
    this.snapshot = {
      revision: this.snapshot.revision + 1,
      value: nextValue,
      loadedAt: Date.now(),
    };
    this.notify();
    return this.getSnapshot();
  }

  replace(nextValue: T): ConfigSnapshot<T> {
    const merged = deepMerge(structuredClone(this.defaults), nextValue);
    this.persistSync(merged);
    this.snapshot = {
      revision: this.snapshot.revision + 1,
      value: merged,
      loadedAt: Date.now(),
    };
    this.notify();
    return this.getSnapshot();
  }

  private persistSync(value: T): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, stringifyYaml(value, { indent: 2 }), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  startWatching(ctx?: LiteContext): () => void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const targetName = path.basename(this.filePath);
    try {
      this.watcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && filename !== targetName) return;
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          const reloaded = this.loadFromDiskSync();
          if (JSON.stringify(reloaded) !== JSON.stringify(this.snapshot.value)) {
            this.snapshot = {
              revision: this.snapshot.revision + 1,
              value: reloaded,
              loadedAt: Date.now(),
            };
            this.notify();
          }
        }, 80);
      });
    } catch {
      // Filesystem watch optional in constrained environments
    }

    const stop = () => {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      this.watcher?.close();
      this.watcher = null;
    };
    ctx?.onDispose(stop);
    return stop;
  }

  private notify(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) {
      fn(snap);
    }
  }
}

export function deepMerge<T extends Record<string, any>>(target: T, source: Record<string, any>): T {
  for (const [key, val] of Object.entries(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      target[key] !== null &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key])
    ) {
      target[key as keyof T] = deepMerge({ ...target[key] }, val);
    } else if (val !== undefined) {
      target[key as keyof T] = structuredClone(val);
    }
  }
  return target;
}
