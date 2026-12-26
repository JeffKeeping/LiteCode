import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/**
 * Isolated Credentials Vault (.credentials.yaml).
 * Physically separated from settings.yaml; secrets are resolved per-request
 * and NEVER injected into child process environments.
 */
export class CredentialsVault {
  private readonly filePath: string;
  private secrets = new Map<string, string>();

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, '.credentials.yaml');
    this.reload();
  }

  get path(): string {
    return this.filePath;
  }

  reload(): void {
    this.secrets.clear();
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = parseYaml(fs.readFileSync(this.filePath, 'utf8')) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            this.secrets.set(k, v.trim());
          }
        }
      }
    } catch {
      // Ignore unreadable credentials file
    }
  }

  /**
   * Resolves a key name (e.g. DEEPSEEK_API_KEY) first from .credentials.yaml,
   * then optionally from current host process env (without mutating child envs).
   */
  resolve(keyRef: string): string | undefined {
    const stored = this.secrets.get(keyRef);
    if (stored) return stored;
    const fromHost = process.env[keyRef];
    return fromHost && fromHost.trim() ? fromHost.trim() : undefined;
  }

  has(keyRef: string): boolean {
    return Boolean(this.resolve(keyRef));
  }

  /**
   * Returns masked previews (e.g. "sk-****89ab") safe to send to UI settings modal.
   */
  getMaskedStatus(keyRefs: string[]): Record<string, { configured: boolean; preview: string }> {
    const out: Record<string, { configured: boolean; preview: string }> = {};
    for (const ref of keyRefs) {
      const val = this.resolve(ref);
      if (!val) {
        out[ref] = { configured: false, preview: '' };
      } else {
        const prefix = val.slice(0, Math.min(4, val.length));
        const suffix = val.length > 8 ? val.slice(-4) : '';
        out[ref] = { configured: true, preview: `${prefix}••••${suffix}` };
      }
    }
    return out;
  }

  setSecret(keyRef: string, value: string): void {
    const trimmed = value.trim();
    if (!trimmed) {
      this.secrets.delete(keyRef);
    } else {
      this.secrets.set(keyRef, trimmed);
    }
    this.persist();
  }

  deleteSecret(keyRef: string): void {
    this.secrets.delete(keyRef);
    this.persist();
  }

  /**
   * Strips all known credential keys from a child process environment dictionary.
   */
  sanitizeChildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const blocked = new Set([
      ...this.secrets.keys(),
      'DEEPSEEK_API_KEY',
      'DASHSCOPE_API_KEY',
      'ZHIPU_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'CUSTOM_GATEWAY_API_KEY',
    ]);
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) continue;
      if (blocked.has(k)) continue;
      clean[k] = v;
    }
    return clean;
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const obj: Record<string, string> = {};
    for (const [k, v] of Array.from(this.secrets.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      obj[k] = v;
    }
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, stringifyYaml(obj, { indent: 2 }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}
