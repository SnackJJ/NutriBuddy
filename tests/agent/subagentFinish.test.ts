import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { SUBAGENT_BUDGET } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import { runSubagent, type SubagentSpec } from "@/agent/orchestration/runSubagent";
import type { ModelAdapter, ModelResponse, ModelUsage } from "@/harness/types";

const artifact = z.object({ summary: z.string() });

function usage(promptTokens: number, completionTokens: number): ModelUsage {
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

function spec(same: { n: number }): SubagentSpec<z.infer<typeof artifact>> {
  return {
    name: "meal_logger",
    briefSchema: z.object({ task: z.string() }),
    artifactSchema: artifact,
    systemPrompt: "You are the meal_logger.",
    tools: new Map([["ping", async () => ({ kind: "ok" as const, data: { n: same.n } })]]),
    toolSchemas: [
      {
        type: "function",
        function: { name: "ping", description: "Ping.", parameters: { type: "object", properties: {} } },
      },
    ],
    tier: "flash",
    budget: SUBAGENT_BUDGET,
  };
}

describe("subagent finish", () => {
  it("accepts return_artifact after tool results stop changing", async () => {
    let calls = 0;
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        calls += 1;
        if (calls < 4) {
          return {
            content: "",
            stop: false,
            usage: usage(80, 20),
            toolCalls: [{ id: `p${calls}`, name: "ping", args: { n: calls } }],
          };
        }
        return {
          content: "",
          stop: false,
          usage: usage(80, 20),
          toolCalls: [{ id: "done", name: "return_artifact", args: { summary: "noted" } }],
        };
      },
    };
    const result = await runSubagent(
      spec({ n: 1 }),
      { task: "记下" },
      {
        adapter,
        ledger: createFactLedger(),
        artifacts: createArtifactStore(),
        parentSpanId: "parent",
      },
    );
    expect(result.status).toBe("ok");
  });

  it("sends the artifact fields on return_artifact", async () => {
    let required: unknown;
    const adapter: ModelAdapter = {
      async generate(request): Promise<ModelResponse> {
        const tool = request.tools?.find((item) => item.function.name === "return_artifact");
        const parameters = tool?.function.parameters;
        required =
          parameters && typeof parameters === "object" && parameters !== null && "required" in parameters
            ? parameters.required
            : undefined;
        return {
          content: "",
          stop: false,
          usage: usage(40, 10),
          toolCalls: [{ id: "a", name: "return_artifact", args: { summary: "noted" } }],
        };
      },
    };
    const shaped: SubagentSpec<z.infer<typeof artifact>> = {
      ...spec({ n: 1 }),
      artifactSchema: z.object({
        summary: z.string(),
        uncertainties: z.array(z.string()),
        proposals: z.array(z.string()),
      }),
    };
    await runSubagent(shaped, { task: "记下" }, {
      adapter,
      ledger: createFactLedger(),
      artifacts: createArtifactStore(),
      parentSpanId: "parent",
    });
    expect(required).toEqual(["summary", "uncertainties", "proposals"]);
  });

  it("names the ledger fact when a typed number is rejected", async () => {
    const ledger = createFactLedger();
    ledger.register({
      value: 180,
      unit: "g",
      column: "portion_g",
      source: "lookup_portion(alias=一碗)",
      agent: "meal_logger",
      spanId: "s",
    });
    let calls = 0;
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            stop: false,
            usage: usage(80, 20),
            toolCalls: [{ id: "bad", name: "return_artifact", args: { summary: "180 g" } }],
          };
        }
        return { content: "", stop: true, usage: usage(80, 20) };
      },
    };
    const result = await runSubagent(
      spec({ n: 1 }),
      { task: "记下" },
      { adapter, ledger, artifacts: createArtifactStore(), parentSpanId: "parent" },
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.reason).toMatch(/\{\{fact:f1\}\}/);
  });
});
