// Tool dispatch shared by the pi loop. Argument checks stay here so a schema
// miss still surfaces the legacy dispatch_error text.

import {
  INFRA_ERROR_PUBLIC_CAUSE,
  isToolOutcomePayloadSerializable,
  normalizeLegacyToolResult,
  type ToolOutcome,
} from "../../harness/toolOutcome";
import type { ToolCall, ToolHandler, ToolSchema } from "../../harness/types";

interface ToolPropertySchema {
  readonly type?: string;
  readonly enum?: readonly unknown[];
  readonly description?: string;
}

interface ToolParameterSchema {
  readonly type?: string;
  readonly properties?: Record<string, ToolPropertySchema>;
  readonly required?: readonly string[];
}

function validateArgType(
  name: string,
  value: unknown,
  expectedType: string | undefined,
): string | null {
  switch (expectedType) {
    case "string":
      return typeof value === "string"
        ? null
        : `argument "${name}" must be a string, got ${typeof value}`;
    case "number":
      return typeof value === "number"
        ? null
        : `argument "${name}" must be a number, got ${typeof value}`;
    case "boolean":
      return typeof value === "boolean"
        ? null
        : `argument "${name}" must be a boolean, got ${typeof value}`;
    default:
      return null;
  }
}

function validateEnumValue(
  name: string,
  value: unknown,
  allowedValues: readonly unknown[] | undefined,
): string | null {
  if (!allowedValues || allowedValues.length === 0) {
    return null;
  }

  if (allowedValues.includes(value)) {
    return null;
  }

  const allowed = allowedValues.map(String).join(", ");
  return `argument "${name}" value "${String(value)}" not in allowed enum: [${allowed}]`;
}

function validateArgs(
  args: Readonly<Record<string, unknown>>,
  schema: ToolSchema,
): string | null {
  const params = schema.function.parameters as ToolParameterSchema;

  const required = params.required ?? [];
  const missing = required.filter((key) => !(key in args));
  if (missing.length > 0) {
    return `missing required argument(s): ${missing.join(", ")}`;
  }

  const properties = params.properties ?? {};
  for (const [name, value] of Object.entries(args)) {
    const property = properties[name];
    if (!property) {
      continue;
    }

    const typeError = validateArgType(name, value, property.type);
    if (typeError) {
      return typeError;
    }

    const enumError = validateEnumValue(name, value, property.enum);
    if (enumError) {
      return enumError;
    }
  }

  return null;
}

export async function dispatchTool(
  toolCall: ToolCall,
  tools: ReadonlyMap<string, ToolHandler> | undefined,
  toolSchemas: readonly ToolSchema[] | undefined,
): Promise<ToolOutcome> {
  const name = toolCall.name;
  const schema = toolSchemas?.find((s) => s.function.name === name);

  const handler = tools?.get(name);
  if (!handler) {
    return {
      kind: "dispatch_error",
      name,
      message: `tool "${name}" not found — no handler registered`,
    };
  }

  if (schema) {
    const validationError = validateArgs(toolCall.args, schema);
    if (validationError) {
      return {
        kind: "dispatch_error",
        name,
        message: `argument validation failed for "${name}": ${validationError}`,
      };
    }
  }

  try {
    const raw = await handler(toolCall.args);
    const outcome =
      typeof raw === "string"
        ? normalizeLegacyToolResult(name, raw)
        : ({ ...raw, name } as ToolOutcome);
    if (
      (outcome.kind === "ok" ||
        outcome.kind === "typed_miss" ||
        outcome.kind === "typed_error") &&
      !isToolOutcomePayloadSerializable(
        outcome.data,
        outcome.kind === "ok" ? outcome.observation : undefined,
        outcome.kind === "typed_miss" ? outcome.candidates : undefined,
      )
    ) {
      return {
        kind: "infra_error",
        name,
        cause: INFRA_ERROR_PUBLIC_CAUSE,
      };
    }
    return outcome;
  } catch {
    return {
      kind: "infra_error",
      name,
      cause: INFRA_ERROR_PUBLIC_CAUSE,
    };
  }
}
