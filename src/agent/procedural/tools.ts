// Agent-facing tools for reading & proposing procedural memory (routines + style preferences).
//
// Models can read routines/styles and draft immutable proposals ONLY; live writes
// happen exclusively through the user-confirmed `proposal_confirm` short-circuit.

import type { HandlerOutcome, JsonValue } from "@/harness/toolOutcome";
import type { ToolHandler, ToolSchema } from "@/harness/types";
import {
  RESPONSE_FORMATS,
  ROUTINE_ALLOWED_TOOLS,
  STYLE_EMPHASIS_KEYS,
  STYLE_TONES,
  STYLE_VERBOSITIES,
  routineToggleSchema,
  routineUpsertSchema,
  styleUpdateSchema,
  type ProceduralProposal,
  type ProceduralStore,
} from "./types";

export const LIST_ROUTINES_SCHEMA: ToolSchema = {
  type: "function",
  function: {
    name: "list_routines",
    description:
      "List the user's saved daily nutrition routines (enabled and disabled) and current style preferences.",
    parameters: {
      type: "object",
      properties: {
        enabledOnly: { type: "boolean" },
      },
    },
  },
};

export const PROPOSE_ROUTINE_SCHEMA: ToolSchema = {
  type: "function",
  function: {
    name: "propose_routine",
    description:
      "Draft an immutable proposal to create, update, or enable/disable a user daily nutrition routine. " +
      "Does NOT modify live routines until the user explicitly confirms.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["upsert", "toggle"] },
        routineId: { type: "string" },
        slug: { type: "string", description: "Lowercase identifier, e.g. breakfast_review." },
        name: { type: "string", description: "Human-readable name, e.g. 早餐打卡复盘." },
        triggerScene: { type: "string", description: "When this routine should activate." },
        triggerKeywords: { type: "array", items: { type: "string" } },
        steps: { type: "array", items: { type: "string" } },
        allowedTools: {
          type: "array",
          items: { type: "string", enum: [...ROUTINE_ALLOWED_TOOLS] },
        },
        enabled: { type: "boolean" },
        summary: { type: "string" },
      },
      required: ["action"],
    },
  },
};

export const PROPOSE_STYLE_PREFERENCE_SCHEMA: ToolSchema = {
  type: "function",
  function: {
    name: "propose_style_preference",
    description:
      "Draft an immutable proposal to update the user's structured communication style preferences. " +
      "Style only affects tone/formatting and never weakens safety gates. Does NOT take effect until confirmed.",
    parameters: {
      type: "object",
      properties: {
        tone: { type: "string", enum: [...STYLE_TONES], nullable: true },
        responseFormat: { type: "string", enum: [...RESPONSE_FORMATS], nullable: true },
        verbosity: { type: "string", enum: [...STYLE_VERBOSITIES], nullable: true },
        emphasis: {
          type: "array",
          items: { type: "string", enum: [...STYLE_EMPHASIS_KEYS] },
        },
        summary: { type: "string" },
      },
    },
  },
};

export const PROCEDURAL_TOOL_SCHEMAS = [
  LIST_ROUTINES_SCHEMA,
  PROPOSE_ROUTINE_SCHEMA,
  PROPOSE_STYLE_PREFERENCE_SCHEMA,
] as const;

function proposalOutcome(proposal: ProceduralProposal): HandlerOutcome {
  const payloadJson = JSON.parse(JSON.stringify(proposal.payload)) as JsonValue;
  return {
    kind: "ok",
    data: {
      proposal_id: proposal.id,
      status: proposal.status,
      proposal: {
        id: proposal.id,
        proposal_kind: proposal.proposalKind,
        summary: proposal.summary,
        payload: payloadJson,
        created_at: proposal.createdAt,
      },
    },
  };
}

function zodErrorMessage(issues: readonly { readonly path: PropertyKey[]; readonly message: string }[]): string {
  return issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

export function createProceduralHandlers(store: ProceduralStore): Map<string, ToolHandler> {
  const listRoutines: ToolHandler = async (args): Promise<HandlerOutcome> => {
    const enabledOnly = args.enabledOnly === true;
    const [routines, stylePreference] = await Promise.all([
      store.listRoutines({ enabledOnly }),
      store.getStylePreference(),
    ]);
    return {
      kind: "ok",
      data: {
        routines: routines.map((r) => ({
          id: r.id,
          slug: r.slug,
          name: r.name,
          triggerScene: r.triggerScene,
          triggerKeywords: [...r.triggerKeywords],
          steps: [...r.steps],
          allowedTools: [...r.allowedTools],
          enabled: r.enabled,
          version: r.version,
        })),
        stylePreference: stylePreference
          ? {
              tone: stylePreference.tone,
              responseFormat: stylePreference.responseFormat,
              verbosity: stylePreference.verbosity,
              emphasis: [...stylePreference.emphasis],
              version: stylePreference.version,
            }
          : null,
      },
    };
  };

  const proposeRoutine: ToolHandler = async (args): Promise<HandlerOutcome> => {
    const action = args.action;
    const summary = typeof args.summary === "string" ? args.summary : undefined;

    if (action === "toggle") {
      const parsed = routineToggleSchema.safeParse({
        routineId: args.routineId,
        slug: args.slug,
        enabled: args.enabled,
      });
      if (!parsed.success) {
        const message = zodErrorMessage(parsed.error.issues);
        return { kind: "typed_error", message, data: { error: message } };
      }
      const proposal = await store.proposeRoutineToggle(parsed.data, summary);
      return proposalOutcome(proposal);
    }

    if (action === "upsert" || action === undefined) {
      const parsed = routineUpsertSchema.safeParse({
        slug: args.slug,
        name: args.name,
        triggerScene: args.triggerScene,
        triggerKeywords: args.triggerKeywords,
        steps: args.steps,
        allowedTools: args.allowedTools,
        enabled: args.enabled,
      });
      if (!parsed.success) {
        const message = zodErrorMessage(parsed.error.issues);
        return { kind: "typed_error", message, data: { error: message } };
      }
      const proposal = await store.proposeRoutineUpsert(parsed.data, summary);
      return proposalOutcome(proposal);
    }

    return {
      kind: "typed_error",
      message: `Unknown routine proposal action "${String(action)}". Use "upsert" or "toggle".`,
      data: { error: "invalid_action" },
    };
  };

  const proposeStyle: ToolHandler = async (args): Promise<HandlerOutcome> => {
    const parsed = styleUpdateSchema.safeParse({
      tone: args.tone,
      responseFormat: args.responseFormat,
      verbosity: args.verbosity,
      emphasis: args.emphasis,
    });
    if (!parsed.success) {
      const message = zodErrorMessage(parsed.error.issues);
      return { kind: "typed_error", message, data: { error: message } };
    }
    if (
      parsed.data.tone === undefined &&
      parsed.data.responseFormat === undefined &&
      parsed.data.verbosity === undefined &&
      parsed.data.emphasis === undefined
    ) {
      const message = "At least one style preference field (tone, responseFormat, verbosity, emphasis) must be provided.";
      return { kind: "typed_error", message, data: { error: message } };
    }
    const summary = typeof args.summary === "string" ? args.summary : undefined;
    const proposal = await store.proposeStyleUpdate(parsed.data, summary);
    return proposalOutcome(proposal);
  };

  return new Map([
    ["list_routines", listRoutines],
    ["propose_routine", proposeRoutine],
    ["propose_style_preference", proposeStyle],
  ]);
}
