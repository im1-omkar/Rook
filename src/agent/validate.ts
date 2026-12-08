import type { JSONSchemaProperty, Tool, ToolCall } from '../ai/types.ts';

export type ValidationResult = { ok: true } | { ok: false; error: string };

function validatePropertyValue(
  key: string,
  value: unknown,
  schema: JSONSchemaProperty,
): string | undefined {
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') {
        return `Argument "${key}" must be a string, got ${typeof value}.`;
      }
      break;
    case 'boolean':
      if (typeof value !== 'boolean') {
        return `Argument "${key}" must be a boolean, got ${typeof value}.`;
      }
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `Argument "${key}" must be a finite number, got ${typeof value}.`;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        return `Argument "${key}" must be >= ${schema.minimum}, got ${value}.`;
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        return `Argument "${key}" must be <= ${schema.maximum}, got ${value}.`;
      }
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return `Argument "${key}" must be an integer, got ${typeof value === 'number' ? value : typeof value}.`;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        return `Argument "${key}" must be >= ${schema.minimum}, got ${value}.`;
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        return `Argument "${key}" must be <= ${schema.maximum}, got ${value}.`;
      }
      break;
    case 'array':
      if (!Array.isArray(value)) {
        return `Argument "${key}" must be an array.`;
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          const itemErr = validatePropertyValue(`${key}[${i}]`, value[i], schema.items);
          if (itemErr) return itemErr;
        }
      }
      break;
    case 'object':
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return `Argument "${key}" must be an object.`;
      }
      break;
  }

  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    return `Argument "${key}" must be one of: ${schema.enum.join(', ')}.`;
  }

  return undefined;
}

export function validateToolArguments(tool: Tool, toolCall: ToolCall): ValidationResult {
  if (toolCall.parseError) {
    return {
      ok: false,
      error: `Invalid arguments for tool "${tool.name}": ${toolCall.parseError}`,
    };
  }

  const args = toolCall.arguments;
  const { properties, required = [], additionalProperties } = tool.parameters;

  for (const reqKey of required) {
    if (!(reqKey in args) || args[reqKey] === undefined) {
      return {
        ok: false,
        error: `Missing required argument "${reqKey}" for tool "${tool.name}".`,
      };
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const propSchema = properties[key];
    if (!propSchema) {
      if (additionalProperties === false) {
        return {
          ok: false,
          error: `Unexpected argument "${key}" for tool "${tool.name}".`,
        };
      }
      continue;
    }

    const propError = validatePropertyValue(key, value, propSchema);
    if (propError) {
      return { ok: false, error: propError };
    }
  }

  return { ok: true };
}
