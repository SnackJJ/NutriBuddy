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

function spec(): SubagentSpec<z.infer<typeof artifact>> {
  let n = 0;
  return {
    name: "meal_logger",
    briefSchema: z.object({ task: z.string() }),
    artifactSchema: artifact,
    systemPrompt: "You are the meal_logger.",
    tools: new Map([["ping", async () => ({ kind: "ok" as const, data: { n: ++n } })]]),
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

function ctx(adapter: ModelAdapter) {
  return {
    adapter,
    ledger: createFactLedger(),
    artifacts: createArtifactStore(),
    parentSpanId: "parent",
  };
}

describe("subagent token budget", () => {
  it("accepts an artifact when one prompt is past the old 8000 total but under the prompt cap", async () => {
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        return {
          content: "",
          stop: false,
          usage: usage(12_000, 40),
          toolCalls: [{ id: "a", name: "return_artifact", args: { summary: "noted" } }],
        };
      },
    };
    const result = await runSubagent(spec(), { task: "记下" }, ctx(adapter));
    expect(result.status).toBe("ok");
  });

  it("keeps going when resent prompts make totalTokens add up past 8000", async () => {
    let calls = 0;
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        calls += 1;
        const spent = usage(2_800, 200);
        if (calls < 4) {
          return { content: "", stop: false, usage: spent, toolCalls: [{ id: `t${calls}`, name: "ping", args: { n: calls } }] };
        }
        return {
          content: "",
          stop: false,
          usage: spent,
          toolCalls: [{ id: "ok", name: "return_artifact", args: { summary: "noted" } }],
        };
      },
    };
    const result = await runSubagent(spec(), { task: "记下" }, ctx(adapter));
    expect(calls).toBe(4);
    expect(result.status).toBe("ok");
  });

  it("stops when one prompt exceeds the prompt cap", async () => {
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        return {
          content: "",
          stop: true,
          usage: usage(SUBAGENT_BUDGET.maxPromptTokens + 1, 1),
        };
      },
    };
    const result = await runSubagent(spec(), { task: "记下" }, ctx(adapter));
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.reason).toMatch(/token budget exceeded/);
      expect(result.reason).toMatch(/prompt/);
    }
  });

  it("names the last rejection and the steps used when the budget stops the next call", async () => {
    let calls = 0;
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            stop: false,
            usage: usage(100, 20),
            toolCalls: [{ id: "bad", name: "return_artifact", args: {} }],
          };
        }
        return { content: "", stop: true, usage: usage(SUBAGENT_BUDGET.maxPromptTokens + 1, 1) };
      },
    };
    const result = await runSubagent(spec(), { task: "记下" }, ctx(adapter));
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.reason).toMatch(/token budget exceeded/);
    expect(result.reason).toMatch(/steps 2/);
    expect(result.reason).toMatch(/summary/);
  });

  it("stops when completion tokens add up past the completion cap", async () => {
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        return {
          content: "",
          stop: true,
          usage: usage(100, SUBAGENT_BUDGET.maxCompletionTokens + 1),
        };
      },
    };
    const result = await runSubagent(spec(), { task: "记下" }, ctx(adapter));
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.reason).toMatch(/token budget exceeded/);
      expect(result.reason).toMatch(/completion/);
    }
  });
});
