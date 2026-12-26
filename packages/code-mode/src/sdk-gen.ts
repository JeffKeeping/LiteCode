import type { BuiltTool, JsonSchemaNode } from '@lite-agent/tools';

function schemaToTsType(schema: JsonSchemaNode | undefined): string {
  if (!schema) return 'unknown';
  if (schema.enum && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(' | ');
  }
  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (t) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array':
      return `Array<${schemaToTsType(schema.items)}>`;
    case 'object': {
      const props = schema.properties ?? {};
      const required = new Set(schema.required ?? []);
      const keys = Object.keys(props).sort((a, b) => a.localeCompare(b));
      if (keys.length === 0) return 'Record<string, unknown>';
      const fields = keys.map(
        (k) => `  ${JSON.stringify(k)}${required.has(k) ? '' : '?'}: ${schemaToTsType(props[k])};`
      );
      return `{\n${fields.join('\n')}\n}`;
    }
    default:
      return 'unknown';
  }
}

function schemaToPyType(schema: JsonSchemaNode | undefined): string {
  if (!schema) return 'Any';
  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (t) {
    case 'string':
      return 'str';
    case 'integer':
      return 'int';
    case 'number':
      return 'float';
    case 'boolean':
      return 'bool';
    case 'array':
      return `list[${schemaToPyType(schema.items)}]`;
    case 'object':
      return 'dict[str, Any]';
    default:
      return 'Any';
  }
}

/**
 * Generates byte-deterministic alphabetically sorted TypeScript SDK declarations
 * for all visible tools (preserves KV Cache prefix across turns).
 */
export function generateTypeScriptSdk(tools: readonly BuiltTool<any, any>[]): string {
  const sorted = [...tools]
    .filter((t) => t.name !== 'run_code')
    .sort((a, b) => a.name.localeCompare(b.name));

  const argsEntries = sorted.map(
    (t) => `  ${JSON.stringify(t.name)}: ${schemaToTsType(t.inputSchema)};`
  );
  const outEntries = sorted.map(
    (t) => `  ${JSON.stringify(t.name)}: ${schemaToTsType(t.outputSchema)};`
  );
  const methods = sorted.map(
    (t) =>
      `  /** ${t.description.replace(/\*\//g, '* /')} */\n  ${t.name}(args: ToolArgsMap[${JSON.stringify(t.name)}]): Promise<ToolOutputMap[${JSON.stringify(t.name)}]>;`
  );

  return [
    '// Deterministic Lite Agent Code Mode TypeScript SDK',
    'export interface ToolArgsMap {',
    ...argsEntries,
    '}',
    '',
    'export interface ToolOutputMap {',
    ...outEntries,
    '}',
    '',
    'declare const tools: {',
    ...methods,
    '};',
  ].join('\n');
}

/**
 * Generates byte-deterministic alphabetically sorted Python TypedDict declarations.
 */
export function generatePythonSdk(tools: readonly BuiltTool<any, any>[]): string {
  const sorted = [...tools]
    .filter((t) => t.name !== 'run_code')
    .sort((a, b) => a.name.localeCompare(b.name));

  const lines: string[] = [
    '# Deterministic Lite Agent Code Mode Python SDK',
    'from typing import Any, TypedDict',
    '',
  ];
  for (const t of sorted) {
    const className =
      t.name
        .split(/[^a-zA-Z0-9]+/)
        .map((s) => (s ? s[0]!.toUpperCase() + s.slice(1) : ''))
        .join('') + 'Args';
    lines.push(`class ${className}(TypedDict, total=False):`);
    const props = t.inputSchema.properties ?? {};
    const keys = Object.keys(props).sort((a, b) => a.localeCompare(b));
    if (keys.length === 0) {
      lines.push('    pass');
    } else {
      for (const k of keys) {
        lines.push(`    ${k}: ${schemaToPyType(props[k])}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}
