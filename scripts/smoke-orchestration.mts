/**
 * One live orchestrated turn (RFC 0020 M4 acceptance sentence).
 *
 *   npm run smoke:orchestration
 *
 * Prints, per agent, token counts, cost and latency, which subagents were
 * delegated, the single terminal event, and whether the numeric gate accepted
 * every figure against the fact ledger. Skips (exit 0) when the selected
 * provider has no API key. Retries once when the request itself fails.
 */

import { createCatalog, SEED_FOODS } from "../src/catalog";
import { COMPOUND_QUERY } from "../src/eval/orchestrationCases";
import { DeepSeekAdapter, resolveProviderProfile } from "../src/harness/modelAdapter";
import type { AnyTurnEvent } from "../src/harness/turn";
import { closeAfterBackground } from "../src/host/background";
import { chat } from "../src/host/routes/chat";
import { createLocalEmbedder } from "../src/local/embedder";
import { importCorpusIfNeeded } from "../src/local/corpusImport";
import { LOCAL_SUBJECT_ID, openLocalDatabase } from "../src/local/db";
import { createLocalPorts } from "../src/local/ports";
import { createLocalTraceStore } from "../src/local/stores";
import {
  composeGateNotes,
  delegateStatuses,
  evidenceResearcherNotes,
  orchestrationSmokeProblems,
} from "../src/eval/orchestrationSmoke";
import { loadEnvLocal } from "./lib/env";

const ASSETS_DIR = new URL("../desktop/embed-assets/", import.meta.url).pathname;

function keyName(providerId: string): string {
  if (providerId === "deepseek") return "DEEPSEEK_API_KEY";
  if (providerId === "commandcode") return "COMMANDCODE_API_KEY";
  return "NUTRIBUDDY_MODEL_API_KEY";
}

async function once(): Promise<{ frames: Record<string, unknown>[]; events: AnyTurnEvent[] }> {
  const local = await openLocalDatabase();
  let idle: (() => Promise<void>) | undefined;
  try {
    await importCorpusIfNeeded({
      db: local.db,
      assetsDir: ASSETS_DIR,
      log: (message) => console.log(`corpus: ${message}`),
    });
    await local.db.query(
      `insert into public.user_profile (user_id, allergies, medications, kcal_target)
       values ($1, '{}', '{}', 1900)`,
      [LOCAL_SUBJECT_ID],
    );
    const ports = createLocalPorts({
      db: local.db,
      catalog: createCatalog(SEED_FOODS),
      embed: createLocalEmbedder({ assetsDir: ASSETS_DIR }),
      createModelAdapter: () => new DeepSeekAdapter({ env: process.env }),
    });
    idle = () => ports.whenBackgroundIdle?.() ?? Promise.resolve();
    const response = await chat(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: COMPOUND_QUERY }),
      }),
      ports,
    );
    const frames = (await response.text())
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const turnId = frames.find((frame) => frame.type === "turn_meta")?.turnId;
    const events =
      typeof turnId === "string"
        ? await createLocalTraceStore({
            db: local.db,
            userId: LOCAL_SUBJECT_ID,
            turnId,
          }).listByTurn(turnId)
        : [];
    console.log(`http ${response.status}`);
    return { frames, events };
  } finally {
    await closeAfterBackground(idle ?? (() => Promise.resolve()), () => local.close());
  }
}

function summarize(events: readonly AnyTurnEvent[], frames: readonly Record<string, unknown>[]): void {
  const terminals = events.filter((event) => event.type === "turn_end");
  const delegates = events.flatMap((event) =>
    event.type === "step" && event.agentEvent.type === "act" && event.agentEvent.toolCall?.name.startsWith("delegate_")
      ? [event.agentEvent.toolCall.name]
      : [],
  );
  const byAgent = new Map<string, { calls: number; inTok: number; outTok: number; reasoning: number; cost: number; latency: number }>();
  for (const event of events) {
    if (event.type !== "model_call") continue;
    const name = event.agent ?? "unknown";
    const row = byAgent.get(name) ?? { calls: 0, inTok: 0, outTok: 0, reasoning: 0, cost: 0, latency: 0 };
    row.calls += 1;
    row.inTok += event.usage?.promptTokens ?? 0;
    row.outTok += event.usage?.completionTokens ?? 0;
    row.reasoning += event.usage?.reasoningTokens ?? 0;
    row.cost += event.costUsd ?? 0;
    row.latency += event.latencyMs ?? 0;
    byAgent.set(name, row);
  }
  const numeric = events.filter(
    (event) => event.type === "gate_verdict" && event.checkName === "output_numeric_provenance",
  );
  console.log(`terminal events: ${terminals.length}`);
  console.log(`stopReason: ${terminals.at(-1)?.type === "turn_end" ? terminals.at(-1)?.result.stopReason : "none"}`);
  const cached = events.filter((event) => {
    if (event.type !== "step" || event.agentEvent.type !== "observe") return false;
    const outcome = event.agentEvent.toolOutcome;
    return (
      outcome?.kind === "ok" &&
      typeof outcome.data === "object" &&
      outcome.data !== null &&
      !Array.isArray(outcome.data) &&
      (outcome.data as { cached?: unknown }).cached === true
    );
  }).length;
  console.log(`delegates: ${delegates.join(", ") || "(none)"}`);
  console.log(`cached delegates: ${cached}`);
  for (const delegate of delegateStatuses(events)) {
    console.log(`delegate ${delegate.name} status=${delegate.status} reason=${delegate.reason || "(none)"}`);
  }
  const tasks = events.flatMap((event) => {
    if (event.type !== "step" || event.agentEvent.type !== "act") return [];
    const call = event.agentEvent.toolCall;
    if (!call?.name.startsWith("delegate_")) return [];
    const task = typeof call.args.task === "string" ? call.args.task : "";
    return [`${call.name} taskChars=${task.length}`];
  });
  if (tasks.length > 0) console.log(tasks.join("\n"));
  for (const event of events) {
    if (event.type !== "context_assembled") continue;
    if (event.agent && event.agent !== "orchestrator") continue;
    const parts = event.sections
      .map((section) => `${section.name}=${section.tokens}${section.overBudget ? " over" : ""}`)
      .join(" ");
    console.log(`context step ${event.step}: ${parts}`);
  }
  for (const [agent, row] of byAgent) {
    console.log(
      `agent ${agent}: calls=${row.calls} in=${row.inTok} out=${row.outTok} reasoning=${row.reasoning} costUsd=${row.cost.toFixed(6)} latencyMs=${row.latency}`,
    );
  }
  for (const event of numeric) {
    if (event.type !== "gate_verdict") continue;
    console.log(`numeric gate ${event.verdict}: ${event.evidence}`);
  }
  for (const note of composeGateNotes(events)) console.log(note);
  for (const note of evidenceResearcherNotes(events)) console.log(note);
  const terminalFrame = frames.at(-1);
  const reply = typeof terminalFrame?.reply === "string" ? terminalFrame.reply : "";
  console.log(`reply chars: ${reply.length}`);
  const terminal = events.find((event) => event.type === "turn_end");
  const timings = terminal && terminal.type === "turn_end" ? terminal.timings : undefined;
  if (timings) {
    console.log(
      `wallClockMs=${timings.wallClockMs} routeMs=${timings.routeMs} executeMs=${timings.executeMs} composeMs=${timings.composeMs}`,
    );
  }
  const contextSteps = events.filter(
    (event) => event.type === "context_assembled" && (!event.agent || event.agent === "orchestrator"),
  ).length;
  console.log(`orchestrator rewrites: ${Math.max(0, contextSteps - 1)}`);
}

async function main(): Promise<number> {
  const env = loadEnvLocal();
  for (const [key, value] of Object.entries(env)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  const profile = resolveProviderProfile({ env: process.env });
  const name = keyName(profile.id);
  if (!process.env[name]) {
    console.log(`smoke:orchestration skipped: ${name} is unset`);
    return 0;
  }
  console.log(`provider: ${profile.id}`);
  let last: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(`attempt ${attempt}`);
      const result = await once();
      summarize(result.events, result.frames);
      const problems = orchestrationSmokeProblems(result.events);
      for (const problem of problems) console.error(`smoke: ${problem}`);
      if (problems.length > 0) return 1;
      return 0;
    } catch (error) {
      last = error;
      console.error(`attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.error(`smoke:orchestration failed: ${last instanceof Error ? last.message : String(last)}`);
  return 1;
}

main().then((code) => process.exit(code));
