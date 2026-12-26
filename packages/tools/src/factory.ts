import type { JsonValue } from '@lite-agent/kernel';
import type {
  BuiltTool,
  JsonSchemaNode,
  JsonSchemaObject,
  LiteToolDefinition,
  ToolCallCardView,
  ToolResultCardView,
} from './types.js';

export function deepFreeze<T>(value: T): Readonly<T> {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export function validateJsonSchema(
  value: unknown,
  schema: JsonSchemaNode,
  pathLabel = '$'
): string | null {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = types.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'array') return Array.isArray(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
      return typeof value === t;
    });
    if (!matches) {
      return `${pathLabel}: expected type ${types.join('|')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`;
    }
  }

  if (schema.enum && !schema.enum.some((e) => e === value)) {
    return `${pathLabel}: value must be one of [${schema.enum.map(String).join(', ')}]`;
  }

  if (schema.type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in obj) || obj[reqKey] === undefined) {
          return `${pathLabel}.${reqKey}: missing required property`;
        }
      }
    }
    if (schema.properties) {
      for (const [k, propSchema] of Object.entries(schema.properties)) {
        if (k in obj && obj[k] !== undefined) {
          const err = validateJsonSchema(obj[k], propSchema, `${pathLabel}.${k}`);
          if (err) return err;
        }
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const k of Object.keys(obj)) {
        if (!(k in schema.properties)) {
          return `${pathLabel}.${k}: unexpected property`;
        }
      }
    }
  }

  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const err = validateJsonSchema(value[i], schema.items, `${pathLabel}[${i}]`);
      if (err) return err;
    }
  }

  return null;
}

/**
 * buildTool() 6-fold Fail-Closed factory:
 * 1. isConcurrencySafe defaults to () => false (and degrades to false on invalid args or thrown error)
 * 2. isReadOnly defaults to () => false
 * 3. isDestructive defaults to () => false
 * 4. allowRemote defaults to false
 * 5. timeoutMs defaults to 60_000
 * 6. Input args are schema-validated and deep-frozen before pre-execute hooks
 */
export function buildTool<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput extends JsonValue = JsonValue,
>(def: LiteToolDefinition<TInput, TOutput>): BuiltTool<TInput, TOutput> {
  const allowRemote = def.allowRemote ?? false;
  const timeoutMs = def.timeoutMs ?? 60_000;
  const inputSchema: JsonSchemaObject = structuredClone(def.inputSchema);
  const outputSchema: JsonSchemaNode = structuredClone(def.outputSchema);

  const validateArgs = (
    args: unknown
  ): { ok: true; value: Readonly<TInput> } | { ok: false; error: string } => {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: `Tool "${def.name}" arguments must be a JSON object` };
    }
    const err = validateJsonSchema(args, inputSchema, def.name);
    if (err) return { ok: false, error: err };
    return { ok: true, value: deepFreeze(structuredClone(args) as TInput) };
  };

  return {
    name: def.name,
    description: def.description,
    inputSchema,
    outputSchema,
    allowRemote,
    timeoutMs,

    isConcurrencySafe(args: unknown): boolean {
      if (!def.isConcurrencySafe) return false;
      const checked = validateArgs(args);
      if (!checked.ok) return false;
      try {
        return Boolean(def.isConcurrencySafe(checked.value));
      } catch {
        return false; // Fail-Closed: degrade to serial
      }
    },

    isReadOnly(args: unknown): boolean {
      if (!def.isReadOnly) return false;
      const checked = validateArgs(args);
      if (!checked.ok) return false;
      try {
        return Boolean(def.isReadOnly(checked.value));
      } catch {
        return false; // Fail-Closed: treat as mutating
      }
    },

    isDestructive(args: unknown): boolean {
      if (!def.isDestructive) return false;
      const checked = validateArgs(args);
      if (!checked.ok) return true; // Fail-Closed: assume destructive on malformed input
      try {
        return Boolean(def.isDestructive(checked.value));
      } catch {
        return true;
      }
    },

    validateArgs,

    async execute(args, ctx) {
      return def.execute(args, ctx);
    },

    renderForModel(args, output) {
      return def.renderForModel(args, output);
    },

    presentationMeta(args, output) {
      return def.presentationMeta ? def.presentationMeta(args, output) : (output as JsonValue);
    },

    presentCall(args): ToolCallCardView {
      return (
        def.presentCall?.(args) ?? {
          kind: 'generic',
          title: def.name,
          subtitle: JSON.stringify(args).slice(0, 120),
        }
      );
    },

    presentResult(args, meta, isError): ToolResultCardView {
      const custom = def.presentResult?.(args, meta);
      if (custom) return custom;
      return {
        kind: 'generic',
        title: def.name,
        status: isError ? 'error' : 'ok',
        summary: typeof meta === 'string' ? meta.slice(0, 240) : JSON.stringify(meta).slice(0, 240),
      };
    },
  };
}
