import { describe, expect, it } from "vitest";
import { noteDelegateProgress } from "@/lib/delegateProgress";

describe("delegate progress", () => {
  it("records a start and then the artifact summary, not the answer", () => {
    const started = noteDelegateProgress([], {
      type: "act",
      toolCall: { name: "delegate_meal_logging" },
    });
    expect(started).toEqual([{ name: "delegate_meal_logging", state: "running", summary: "" }]);
    const done = noteDelegateProgress(started, {
      type: "observe",
      toolResult: {
        name: "delegate_meal_logging",
        result: JSON.stringify({ summary: "燕麦 180 g", childModelCalls: [{ content: "hidden" }] }),
      },
    });
    expect(done).toEqual([{ name: "delegate_meal_logging", state: "done", summary: "燕麦 180 g" }]);
    expect(noteDelegateProgress(done, { type: "observe", toolResult: { name: "submit_answer", result: "answer" } })).toBe(done);
  });
});
