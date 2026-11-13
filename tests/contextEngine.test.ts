import { describe, expect, it } from "vitest";
import { assembleContext, assemblePinnedRegion } from "../src/harness/contextAssembler";
import { turn, type AnyTurnEvent } from "../src/harness/turn";
import { Tracer } from "../src/harness/tracer";
import type { ChatMessage, ModelAdapter } from "../src/harness/types";
import { assembleContextV2 } from "../src/agent/context/assemble";
import { DEFAULT_CONTEXT_BUDGET } from "../src/agent/context/budget";
import { createSummaryCache, type Summarizer } from "../src/agent/context/summarizer";
import { estimateTokens } from "../src/agent/context/tokens";

const pinned = { systemPrompt: "SYS", userProfile: "PROFILE" };

function adapter(content = "ok"): ModelAdapter {
  return { generate: async () => ({ content, stop: true }) };
}

async function systemPromptOf(userInput: string): Promise<string> {
  const tracer = new Tracer();
  const seen: string[] = [];
  const recording: ModelAdapter = {
    async generate(request) {
      seen.push(request.messages.find((message) => message.role === "system")?.content ?? "");
      return { content: "ok", stop: true };
    },
  };
  const events: AnyTurnEvent[] = [];
  const gen = turn({ tag: "utterance", content: userInput }, { adapter: recording, tracer });
  let next = await gen.next();
  while (!next.done) {
    events.push(next.value);
    next = await gen.next();
  }
  expect(events.some((event) => event.type === "context_assembled")).toBe(true);
  return seen[0] ?? "";
}

describe("context engine", () => {
  it("counts CJK as one token and other characters as a quarter", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("蛋白")).toBe(2);
    expect(estimateTokens("蛋a")).toBe(2);
  });

  it("matches assembleContext when nothing is compressed or remembered", async () => {
    const history: ChatMessage[] = [
      { role: "user", content: "earlier" },
      { role: "assistant", content: "reply" },
    ];
    const legacy = assembleContext({ pinned, history, userInput: "now" });
    const next = await assembleContextV2({ pinned, history, userInput: "now" });
    expect(next.messages).toEqual(legacy);
    expect(next.stablePrefix).toBe(assemblePinnedRegion(pinned));
  });

  it("keeps stablePrefix bytes identical for two different inputs", async () => {
    const first = await assembleContextV2({
      pinned,
      history: [{ role: "user", content: "one history", turnId: "t-1" }],
      userInput: "question A",
      coreMemory: "likes oats",
    });
    const second = await assembleContextV2({
      pinned,
      history: [{ role: "user", content: "other history", turnId: "t-9" }],
      userInput: "question B, much longer and different",
      recalledMemory: "asked about eggs",
    });
    expect(first.stablePrefix).toBe(second.stablePrefix);
    expect(first.stablePrefix).toBe(assemblePinnedRegion(pinned));
    expect(first.messages[0]).toEqual({ role: "system", content: first.stablePrefix });

    const turnA = await systemPromptOf("how much protein in an egg?");
    const turnB = await systemPromptOf("why does vitamin D matter at all?");
    expect(turnA).toBe(turnB);
    expect(turnA.length).toBeGreaterThan(0);
  });

  it("places this turn's user input before its transcript, and each tool result after its call", async () => {
    const assembled = await assembleContextV2({
      pinned,
      history: [
        { role: "user", content: "PRIOR", turnId: "t-1" },
        { role: "assistant", content: "prior reply" },
      ],
      userInput: "THIS-TURN",
      transcript: [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "query_catalog", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: "TOOL-RESULT" },
      ],
      notice: "NOTICE",
    });
    const contents = assembled.messages.map((message) => message.content);
    const userAt = contents.indexOf("THIS-TURN");
    const toolAt = assembled.messages.findIndex((message) => message.role === "tool");
    const assistantAt = assembled.messages.findIndex((message) => message.tool_calls !== undefined);
    expect(contents.indexOf("PRIOR")).toBeLessThan(userAt);
    expect(userAt).toBeLessThan(assistantAt);
    expect(toolAt).toBe(assistantAt + 1);
    expect(assembled.messages[toolAt]?.tool_call_id).toBe(
      assembled.messages[assistantAt]?.tool_calls?.[0]?.id,
    );
    expect(assembled.messages.at(-1)).toEqual({ role: "system", content: "NOTICE" });
  });

  it("keeps an over-budget user input whole and marks the section", async () => {
    const question = "问".repeat(12);
    const assembled = await assembleContextV2({
      pinned,
      history: [],
      userInput: question,
      budget: { ...DEFAULT_CONTEXT_BUDGET, turnInput: 4 },
    });
    const user = assembled.messages.find((message) => message.role === "user");
    expect(user?.content).toBe(question);
    expect(assembled.sections.find((section) => section.name === "turnInput")).toEqual({
      name: "turnInput",
      tokens: 12,
      budget: 4,
      overBudget: true,
    });
  });

  it("truncates a section to its token budget and leaves the prefix whole", async () => {
    const recalled = "记".repeat(40);
    const assembled = await assembleContextV2({
      pinned,
      history: [],
      userInput: "q",
      recalledMemory: recalled,
      budget: { ...DEFAULT_CONTEXT_BUDGET, recalledMemory: 8, stablePrefix: 1 },
    });
    const section = assembled.sections.find((item) => item.name === "recalledMemory");
    expect(section?.tokens).toBeLessThanOrEqual(8);
    expect(assembled.stablePrefix).toBe(assemblePinnedRegion(pinned));
    expect(assembled.sections.find((item) => item.name === "stablePrefix")?.tokens).toBeGreaterThan(1);
    const recalledMessage = assembled.messages.find((message) => message.content.includes("RECALLED MEMORY"));
    expect(recalledMessage?.content.length).toBeLessThan(recalled.length);
  });

  it("replaces the oldest turns with one cached summary once conversation overflows", async () => {
    const calls: string[] = [];
    const summarizer: Summarizer = {
      async summarize(input) {
        calls.push(`${input.range.startTurnId}..${input.range.endTurnId}`);
        return "kept the eggs";
      },
    };
    const cache = createSummaryCache();
    const history: ChatMessage[] = [
      { role: "user", content: "甲".repeat(20), turnId: "t-old-1" },
      { role: "assistant", content: "old answer one" },
      { role: "user", content: "乙".repeat(20), turnId: "t-old-2" },
      { role: "assistant", content: "old answer two" },
      { role: "user", content: "丙".repeat(8), turnId: "t-new" },
      { role: "assistant", content: "recent" },
    ];
    const budget = { ...DEFAULT_CONTEXT_BUDGET, conversation: 24 };
    const first = await assembleContextV2({ pinned, history, userInput: "now", summarizer, summaryCache: cache, budget, userId: "user-a" });
    expect(calls).toEqual(["t-old-1..t-old-2"]);
    const text = first.messages.map((message) => message.content).join("\n");
    expect(text).toContain("[CONVERSATION SUMMARY]");
    expect(text).toContain("kept the eggs");
    expect(text).toContain("丙".repeat(8));
    expect(text).not.toContain("甲".repeat(20));
    expect(first.sections.find((section) => section.name === "conversation")?.tokens).toBeLessThanOrEqual(24);

    await assembleContextV2({ pinned, history, userInput: "now", summarizer, summaryCache: cache, budget, userId: "user-a" });
    expect(calls).toEqual(["t-old-1..t-old-2"]);
  });

  it("does not compress when no summarizer is wired", async () => {
    const history: ChatMessage[] = [
      { role: "user", content: "甲".repeat(30), turnId: "t-1" },
      { role: "user", content: "乙".repeat(30), turnId: "t-2" },
    ];
    const assembled = await assembleContextV2({
      pinned,
      history,
      userInput: "q",
      budget: { ...DEFAULT_CONTEXT_BUDGET, conversation: 10 },
    });
    const text = assembled.messages.map((message) => message.content).join("\n");
    expect(text).toContain("甲".repeat(30));
    expect(text).toContain("乙".repeat(30));
    expect(text).not.toContain("[CONVERSATION SUMMARY]");
  });

  it("shortens tool messages from earlier turns and keeps this turn's tool text", async () => {
    const long = "x".repeat(400);
    const history: ChatMessage[] = [
      { role: "user", content: "yesterday", turnId: "t-1" },
      {
        role: "tool",
        tool_call_id: "call-old",
        content: JSON.stringify({ tool: "query_catalog", factIds: ["fact-1"], rows: long }),
      },
    ];
    const transcript: ChatMessage[] = [
      { role: "tool", tool_call_id: "call-now", content: `LIVE-${long}` },
    ];
    const assembled = await assembleContextV2({ pinned, history, transcript, userInput: "today" });
    const stale = assembled.messages.find((message) => message.tool_call_id === "call-old");
    const live = assembled.messages.find((message) => message.tool_call_id === "call-now");
    expect(stale?.content).not.toContain(long);
    expect(JSON.parse(stale?.content ?? "{}")).toEqual({
      tool: "query_catalog",
      factIds: ["fact-1"],
      summary: expect.any(String),
    });
    expect(live?.content).toContain(long);
  });

  it("uses the injected summarizer rather than the turn adapter when one is wired", async () => {
    const tracer = new Tracer();
    let turnCalls = 0;
    const turnAdapter = adapter("from-turn");
    const wrapped: ModelAdapter = {
      async generate(request) {
        turnCalls += 1;
        return turnAdapter.generate(request);
      },
    };
    const history: ChatMessage[] = [
      { role: "user", content: "甲".repeat(40), turnId: "t-1" },
      { role: "user", content: "乙".repeat(40), turnId: "t-2" },
    ];
    const gen = turn(
      { tag: "utterance", content: "now" },
      {
        adapter: wrapped,
        tracer,
        history,
        contextBudget: { ...DEFAULT_CONTEXT_BUDGET, conversation: 20 },
        summarizer: { summarize: async () => "compact" },
        summaryCache: createSummaryCache(),
      },
    );
    let next = await gen.next();
    while (!next.done) next = await gen.next();
    expect(turnCalls).toBe(1);
    const prompt = tracer.events().find((event) => event.type === "model_prompt")?.payload ?? "";
    expect(prompt).toContain("compact");
    expect(prompt).not.toContain("甲".repeat(40));
  });
});
