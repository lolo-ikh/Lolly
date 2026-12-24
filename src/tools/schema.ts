export type ValueType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export interface ParamDef {
  type: ValueType;
  description: string;
  required?: boolean;
  items?: ParamDef;
  enum?: string[];
  default?: unknown;
}

export type Args = Record<string, unknown>;

export interface Tool<P extends Args = Args> {
  name: string;
  description: string;
  parameters: Record<string, ParamDef>;
  /** True for tools that change files or run commands (these ask for permission). */
  sideEffect?: boolean;
  execute(args: P): Promise<string> | string;
}

export function defineTool<P extends Args>(tool: Tool<P>): Tool<P> {
  return tool;
}

function typeOf(value: unknown): ValueType | 'null' {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'object') return 'object';
  return 'string';
}

/** Lightweight runtime validation - the same job zod does in the book's examples. */
export function validate<P extends Args>(tool: Tool<P>, raw: unknown): P {
  const input =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Args) : {};
  const result: Args = {};

  for (const [key, def] of Object.entries(tool.parameters)) {
    const value = input[key] ?? def.default;
    if (value === undefined || value === null) {
      if (def.required) {
        throw new Error(
          `${tool.name}: missing required argument "${key}" (${def.description})`,
        );
      }
      continue;
    }

    const actual = typeOf(value);
    if (actual !== def.type) {
      throw new Error(
        `${tool.name}: argument "${key}" must be ${def.type}, received ${actual}`,
      );
    }
    if (def.enum && !def.enum.includes(String(value))) {
      throw new Error(
        `${tool.name}: argument "${key}" must be one of: ${def.enum.join(', ')}`,
      );
    }
    result[key] = value;
  }

  return result as P;
}

/** Convert a tool definition into Ollama's function-tool wire format. */
export function toOllamaTool(tool: Tool): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, def] of Object.entries(tool.parameters)) {
    const property: Record<string, unknown> = {
      type: def.type,
      description: def.description,
    };
    if (def.items) {
      property.items = { type: def.items.type, description: def.items.description };
    }
    if (def.enum) property.enum = def.enum;
    properties[key] = property;
    if (def.required) required.push(key);
  }

  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: { type: 'object', properties, required },
    },
  };
}
