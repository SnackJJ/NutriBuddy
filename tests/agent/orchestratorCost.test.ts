import { describe, expect, it } from "vitest";
import { assembleContextV2 } from "@/agent/context/assemble";
import { delegateContextDigest } from "@/agent/context/toolDigest";
import {
  orchestratorDimensionNote,
  readOrchestratorConfig,
} from "@/agent/runtime/orchestratorConfig";

describe("orchestrator cost", () => {
  it("shows a delegate result to the orchestrator as summary and fact ids", () => {
    const rendered = JSON.stringify({
      status: "ok",
      artifactId: "a1",
      summary: "燕麦 180 g",
      factIds: ["f1"],
      childModelCalls: [{ promptTokens: 50000 }],
      cached: true,
    });
    expect(delegateContextDigest("delegate_meal_logging", rendered)).toBe(
      JSON.stringify({ summary: "燕麦 180 g", factIds: ["f1"] }),
    );
    expect(delegateContextDigest("log_meal", rendered)).toBe(rendered);
  });

  it("counts this turn's transcript on context_assembled", async () => {
    const assembled = await assembleContextV2({
      pinned: { systemPrompt: "sys" },
      history: [],
      userInput: "问",
      transcript: [{ role: "tool", content: "x".repeat(40), tool_call_id: "t1" }],
    });
    const section = assembled.sections.find((item) => item.name === "transcript");
    expect(section?.tokens).toBeGreaterThan(0);
    expect(section?.overBudget).toBeUndefined();
  });

  it("reads the orchestrator tier and thinking from the environment", () => {
    expect(readOrchestratorConfig({})).toEqual({ tier: "flash", thinking: false });
    expect(readOrchestratorConfig({ NUTRIBUDDY_ORCHESTRATOR_TIER: "flash" })).toEqual({
      tier: "flash",
      thinking: false,
    });
    expect(readOrchestratorConfig({ NUTRIBUDDY_ORCHESTRATOR_THINKING: "on" })).toEqual({
      tier: "flash",
      thinking: true,
    });
    expect(
      readOrchestratorConfig({
        NUTRIBUDDY_ORCHESTRATOR_TIER: "pro",
        NUTRIBUDDY_ORCHESTRATOR_THINKING: "off",
      }),
    ).toEqual({ tier: "pro", thinking: false });
    expect(
      orchestratorDimensionNote(
        { tier: "flash", thinking: false },
        { tier: "pro", thinking: true },
      ),
    ).toContain("pro, thinking on → flash, thinking off");
  });
});
