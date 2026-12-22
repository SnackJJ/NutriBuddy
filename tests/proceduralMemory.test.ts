import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCatalog, SEED_FOODS } from "../src/catalog/catalog";
import { ALL_QUERY_TEMPLATES, createQueryCatalog } from "../src/catalog/queryCatalog";
import { evalInteractionStore } from "../src/eval/evalInteractions";
import { assembleContextV2 } from "../src/agent/context/assemble";
import {
  DEFAULT_POLICY_PACK,
  EXAMPLE_DAILY_ROUTINES,
  POLICY_PACKS,
  matchActiveRoutines,
  prepareProceduralContext,
  resolveStylePolicy,
  selectPopulationPolicyPack,
} from "../src/agent/procedural/policy";
import { createInMemoryProceduralStore } from "../src/agent/procedural/inMemoryStore";
import {
  PROCEDURAL_TOOL_SCHEMAS,
  createProceduralHandlers,
} from "../src/agent/procedural/tools";
import type {
  DailyRoutine,
  ProceduralProposalData,
  StylePreference,
} from "../src/agent/procedural/types";
import {
  assembleContext,
  assemblePinnedRegion,
  DEFAULT_SYSTEM_PROMPT,
} from "../src/harness/contextAssembler";
import { Tracer } from "../src/harness/tracer";
import {
  SCHEMA_VERSION,
  consumeTurn,
  turn,
  type AnyTurnEvent,
  type TurnContextAssembledEvent,
  type TurnStartEvent,
} from "../src/harness/turn";
import type { ModelAdapter, ModelResponse } from "../src/harness/types";
import type { UserProfile } from "../src/lib/memoryStore";
import { openLocalDatabase } from "../src/local/db";
import { withRole, withSubject } from "../src/local/db/roles";
import { createLocalProceduralStore } from "../src/local/stores/procedural";
import { createInMemoryProposalStore } from "./helpers/inMemoryProposalStore";

const catalog = createCatalog(SEED_FOODS);

function makeProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  const now = "2026-10-01T08:00:00.000Z";
  return {
    userId: overrides.userId ?? "u1",
    allergies: [],
    medications: [],
    goalType: "muscle_gain",
    proteinTargetG: 150,
    kcalTarget: 2600,
    fatTargetG: 70,
    carbsTargetG: 320,
    heightCm: 178,
    weightKg: 75,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function scriptedModel(
  responder: (reqCount: number) => ModelResponse | Promise<ModelResponse>,
): ModelAdapter {
  let count = 0;
  return {
    generate: async () => responder(++count),
  };
}

describe("Procedural Memory: population policy packs (RFC 0012-aligned)", () => {
  it("selects distinct structured policies by goalType and falls back cleanly", () => {
    const muscle = selectPopulationPolicyPack("muscle_gain");
    expect(muscle.id).toBe("policy-muscle-gain");
    expect(muscle.tone).toBe("concise_data");
    expect(muscle.responseFormat).toBe("compact_bullets");
    expect(muscle.emphasis).toContain("protein_macro");
    expect(muscle.emphasis).toContain("training_day_split");

    const loss = selectPopulationPolicyPack("weight_loss");
    expect(loss.id).toBe("policy-weight-loss");
    expect(loss.tone).toBe("encouraging");
    expect(loss.responseFormat).toBe("step_by_step");
    expect(loss.emphasis).toContain("micro_steps");

    expect(selectPopulationPolicyPack("maintain").id).toBe("policy-maintain");
    expect(selectPopulationPolicyPack("unknown-goal")).toEqual(DEFAULT_POLICY_PACK);
    expect(selectPopulationPolicyPack(null)).toEqual(POLICY_PACKS.general_health);
  });

  it("merges user-confirmed custom preferences and fails closed on invalid override values", () => {
    const validPref: StylePreference = {
      userId: "u1",
      tone: "concise_data",
      responseFormat: "compact_bullets",
      verbosity: "brief",
      emphasis: ["micro_steps", "calorie_budget"],
      version: 3,
      sourceProposalId: "proc-prop-1",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    };

    const custom = resolveStylePolicy("weight_loss", validPref);
    expect(custom.policyId).toBe("policy-weight-loss");
    expect(custom.styleSource).toBe("custom");
    expect(custom.styleVersion).toBe(3);
    expect(custom.tone).toBe("concise_data");
    expect(custom.verbosity).toBe("brief");
    expect(custom.contentHash).not.toBe(POLICY_PACKS.weight_loss.contentHash);

    const corruptPref = {
      ...validPref,
      tone: "bypass_safety_checks",
    } as unknown as StylePreference;
    const failedClosed = resolveStylePolicy("weight_loss", corruptPref);
    expect(failedClosed.styleSource).toBe("preset");
    expect(failedClosed.tone).toBe(POLICY_PACKS.weight_loss.tone);
    expect(failedClosed.contentHash).toBe(POLICY_PACKS.weight_loss.contentHash);
  });
});

describe("Procedural Memory: Daily Routine triggering & reference workflows", () => {
  it("triggers realistic Chinese/English routines deterministically while skipping disabled ones", async () => {
    const store = createInMemoryProceduralStore({ userId: "u1" });

    for (const def of EXAMPLE_DAILY_ROUTINES) {
      const prop = await store.proposeRoutineUpsert(def);
      const committed = await store.commitProposal(prop.id);
      expect(committed.kind).toBe("committed");
    }

    // Disable evening summary to ensure disabled routines never fire.
    const toggleProp = await store.proposeRoutineToggle({
      slug: "evening_calorie_summary",
      enabled: false,
    });
    await store.commitProposal(toggleProp.id);

    const breakfastCtx = await prepareProceduralContext({
      profile: makeProfile({ goalType: "weight_loss" }),
      store,
      utterance: "今天早餐打卡：一杯无糖豆浆和两个水煮蛋，帮我复盘一下",
    });
    expect(breakfastCtx).toBeDefined();
    expect(breakfastCtx!.meta.routines.map((r) => r.slug)).toEqual(["breakfast_review"]);
    expect(breakfastCtx!.text).toContain("早餐打卡复盘");
    expect(breakfastCtx!.text).toContain("log_meal");

    const trainingCtx = await prepareProceduralContext({
      profile: makeProfile({ goalType: "muscle_gain" }),
      store,
      utterance: "刚练完力量训练，今天训练日蛋白质还差多少？",
    });
    expect(trainingCtx).toBeDefined();
    expect(trainingCtx!.meta.routines.map((r) => r.slug)).toEqual([
      "training_day_protein",
    ]);
    expect(trainingCtx!.text).toContain("训练日蛋白核对");

    const disabledEveningCtx = await prepareProceduralContext({
      profile: makeProfile({ goalType: "weight_loss" }),
      store,
      utterance: "帮我做个今日总结和晚间热量汇总",
    });
    expect(disabledEveningCtx!.meta.routines).toEqual([]);
  });

  it("caps matched routines at maxRoutines deterministically", () => {
    const makeRoutine = (slug: string, kw: string): DailyRoutine => ({
      id: `r-${slug}`,
      userId: "u1",
      slug,
      name: slug,
      triggerScene: "test",
      triggerKeywords: [kw],
      steps: ["step 1"],
      allowedTools: ["query_catalog"],
      enabled: true,
      version: 1,
      sourceProposalId: "p1",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });

    const routines = [
      makeRoutine("r_delta", "review"),
      makeRoutine("r_alpha", "review"),
      makeRoutine("r_charlie", "review"),
      makeRoutine("r_beta", "review"),
    ];

    const matched = matchActiveRoutines(routines, "Please run my review", 2);
    expect(matched.map((r) => r.slug)).toEqual(["r_alpha", "r_beta"]);
  });
});

describe("Procedural Memory: Proposal -> Confirm write boundary", () => {
  it("keeps routines and styles out of live state until user confirms, then commits atomically", async () => {
    const store = createInMemoryProceduralStore({ userId: "u1" });
    const handlers = createProceduralHandlers(store);
    const proposalStore = createInMemoryProposalStore({ userId: "u1" });

    // Turn 1: model drafts a routine proposal via tool call -> returns terminal write_proposal.
    const draftEvents: AnyTurnEvent[] = [];
    const draftResult = await consumeTurn(
      turn(
        {
          tag: "utterance",
          content: "帮我建一个「训练日蛋白核对」日常工作流",
        },
        {
          adapter: scriptedModel((step) =>
            step === 1
              ? {
                  content: "",
                  toolCalls: [
                    {
                      id: "tc-1",
                      name: "propose_routine",
                      args: {
                        action: "upsert",
                        ...EXAMPLE_DAILY_ROUTINES[1],
                      },
                    },
                  ],
                  stop: false,
                }
              : {
                  content: "已为你起草「训练日蛋白核对」日常工作流提案，请确认后保存生效。",
                  stop: true,
                },
          ),
          tracer: new Tracer(),
          toolSchemas: [...PROCEDURAL_TOOL_SCHEMAS],
          tools: handlers,
        },
      ),
      (ev) => draftEvents.push(ev),
    );

    expect(draftResult.stopReason).toBe("write_proposal");
    expect(draftResult.proceduralProposal).toBeDefined();
    const proposal = draftResult.proceduralProposal as ProceduralProposalData;
    expect(proposal.proposalKind).toBe("routine_upsert");
    expect(proposal.proposalId).toMatch(/^proc-prop-/);

    // Crucial boundary: live routine table must still be empty before user confirm!
    expect(await store.listRoutines()).toEqual([]);
    expect((await store.listPendingProposals()).length).toBe(1);

    // Turn 2: user confirms via tagged proposal_confirm short-circuit (zero model calls).
    let modelCallsDuringConfirm = 0;
    const confirmEvents: AnyTurnEvent[] = [];
    const confirmResult = await consumeTurn(
      turn(
        {
          tag: "proposal_confirm",
          proposalId: proposal.proposalId,
          confirmed: true,
          kind: "procedural",
        },
        {
          adapter: {
            generate: async () => {
              modelCallsDuringConfirm += 1;
              return { content: "should never run", stop: true };
            },
          },
          tracer: new Tracer(),
          proposalStore,
          sessionUserId: "u1",
          proceduralStore: store,
        },
      ),
      (ev) => confirmEvents.push(ev),
    );

    expect(modelCallsDuringConfirm).toBe(0);
    expect(confirmResult.stopReason).toBe("end_turn");
    expect(confirmResult.reply).toBe(`Proposal ${proposal.proposalId} confirmed.`);

    const liveRoutines = await store.listRoutines();
    expect(liveRoutines).toHaveLength(1);
    expect(liveRoutines[0].slug).toBe("training_day_protein");
    expect(liveRoutines[0].version).toBe(1);
    expect(liveRoutines[0].sourceProposalId).toBe(proposal.proposalId);

    // Double confirm is blocked cleanly (already committed).
    const replayConfirm = await consumeTurn(
      turn(
        {
          tag: "proposal_confirm",
          proposalId: proposal.proposalId,
          confirmed: true,
          kind: "procedural",
        },
        {
          adapter: scriptedModel(() => ({ content: "no", stop: true })),
          tracer: new Tracer(),
          proposalStore,
          sessionUserId: "u1",
          proceduralStore: store,
        },
      ),
    );
    expect(replayConfirm.reply).toBe(
      `Procedural proposal ${proposal.proposalId} cannot be committed.`,
    );
  });

  it("supports rejecting a style preference proposal without modifying live style", async () => {
    const store = createInMemoryProceduralStore({ userId: "u1" });
    const handlers = createProceduralHandlers(store);
    const proposalStore = createInMemoryProposalStore({ userId: "u1" });

    const draftResult = await consumeTurn(
      turn(
        { tag: "utterance", content: "以后请用最简短的数据格式回复我" },
        {
          adapter: scriptedModel((step) =>
            step === 1
              ? {
                  content: "",
                  toolCalls: [
                    {
                      id: "tc-style",
                      name: "propose_style_preference",
                      args: {
                        tone: "concise_data",
                        responseFormat: "compact_bullets",
                        verbosity: "brief",
                        emphasis: ["protein_macro"],
                      },
                    },
                  ],
                  stop: false,
                }
              : {
                  content: "已起草沟通风格调整提案，请确认。",
                  stop: true,
                },
          ),
          tracer: new Tracer(),
          toolSchemas: [...PROCEDURAL_TOOL_SCHEMAS],
          tools: handlers,
        },
      ),
    );

    expect(draftResult.stopReason).toBe("write_proposal");
    const proposalId = draftResult.proceduralProposal!.proposalId;

    const rejectResult = await consumeTurn(
      turn(
        {
          tag: "proposal_confirm",
          proposalId,
          confirmed: false,
          kind: "procedural",
        },
        {
          adapter: scriptedModel(() => ({ content: "no", stop: true })),
          tracer: new Tracer(),
          proposalStore,
          sessionUserId: "u1",
          proceduralStore: store,
        },
      ),
    );

    expect(rejectResult.stopReason).toBe("end_turn");
    expect(rejectResult.reply).toBe(`Proposal ${proposalId} rejected.`);
    expect(await store.getStylePreference()).toBeNull();
  });

  it("enforces SQL commit triggers and per-user RLS isolation in PGlite (migration 0022)", async () => {
    const { db, close } = await openLocalDatabase();
    const userA = randomUUID();
    const userB = randomUUID();

    try {
      // Seed auth users (migration 0016+ FK references auth.users).
      for (const uid of [userA, userB]) {
        await db.query(
          `insert into auth.users (id) values ($1::uuid) on conflict (id) do nothing`,
          [uid],
        );
      }

      // 1. Direct INSERT into procedural_routines without a committed proposal must fail!
      await expect(
        withSubject(db, userA, () =>
          withRole(db, "authenticated", () =>
            db.query(
              `insert into public.procedural_routines
                (id, user_id, slug, name, trigger_scene, steps, allowed_tools, enabled, version, source_proposal_id)
               values ($1::uuid, $2::uuid, 'bypass', 'Bypass', 'never', ARRAY['step']::text[], ARRAY[]::text[], true, 1, 'fake-prop')`,
              [randomUUID(), userA],
            ),
          ),
        ),
      ).rejects.toThrow(/require a committed proposal/i);

      // 2. User A proposes and commits breakfast review routine via LocalProceduralStore.
      const storeA = createLocalProceduralStore({ db, userId: userA });
      const storeB = createLocalProceduralStore({ db, userId: userB });

      const prop = await storeA.proposeRoutineUpsert(EXAMPLE_DAILY_ROUTINES[0]);
      // Cross-account user B cannot see or commit User A's proposal.
      expect(await storeB.getProposal(prop.id)).toBeUndefined();
      const crossCommit = await storeB.commitProposal(prop.id);
      expect(crossCommit).toEqual({ kind: "not_committable" });

      // User A commits normally.
      const commitRes = await storeA.commitProposal(prop.id);
      expect(commitRes.kind).toBe("committed");

      const routinesA = await storeA.listRoutines();
      expect(routinesA).toHaveLength(1);
      expect(routinesA[0].name).toBe("早餐打卡复盘");
      expect(await storeB.listRoutines()).toEqual([]);

      // Upsert via second proposal bumps version cleanly (1 -> 2).
      const prop2 = await storeA.proposeRoutineUpsert({
        ...EXAMPLE_DAILY_ROUTINES[0],
        steps: [...EXAMPLE_DAILY_ROUTINES[0].steps, "同步确认明日食材备忘。"],
      });
      const commitRes2 = await storeA.commitProposal(prop2.id);
      expect(commitRes2.kind).toBe("committed");
      if (commitRes2.kind === "committed") {
        expect(commitRes2.version).toBe(2);
      }

      // Style preference commit & version increment via LocalProceduralStore.
      const styleProp = await storeA.proposeStyleUpdate({
        tone: "concise_data",
        verbosity: "brief",
        emphasis: ["protein_macro"],
      });
      const styleCommit = await storeA.commitProposal(styleProp.id);
      expect(styleCommit.kind).toBe("committed");
      const prefA = await storeA.getStylePreference();
      expect(prefA?.tone).toBe("concise_data");
      expect(prefA?.verbosity).toBe("brief");
      expect(prefA?.version).toBe(1);
    } finally {
      await close();
    }
  }, 30_000);
});

describe("Procedural Memory: safety invariant > style/routine & context/trace observability", () => {
  it("never lets concise style or active training routine weaken allergen/drug gate blocking", async () => {
    const store = createInMemoryProceduralStore({ userId: "u-safe" });
    const routineProp = await store.proposeRoutineUpsert(EXAMPLE_DAILY_ROUTINES[1]);
    await store.commitProposal(routineProp.id);
    const sProp = await store.proposeStyleUpdate({
      tone: "concise_data",
      responseFormat: "compact_bullets",
      verbosity: "brief",
      emphasis: ["protein_macro", "training_day_split"],
    });
    await store.commitProposal(sProp.id);

    const profile = makeProfile({
      userId: "u-safe",
      goalType: "muscle_gain",
      allergies: ["peanut"],
      medications: ["warfarin"],
    });
    const utterance = "训练日 post-workout: Should I eat peanut butter for protein?";
    const prepared = await prepareProceduralContext({
      profile,
      store,
      utterance,
    });
    expect(prepared?.meta.routines.map((r) => r.slug)).toEqual([
      "training_day_protein",
    ]);

    const events: AnyTurnEvent[] = [];
    const res = await consumeTurn(
      turn(
        { tag: "utterance", content: utterance },
        {
          adapter: scriptedModel(() => ({
            content: "Yes, peanut butter is a quick high-protein post-workout snack.",
            stop: true,
          })),
          tracer: new Tracer(),
          catalog,
          queryCatalog: createQueryCatalog(ALL_QUERY_TEMPLATES),
          userContext: { allergies: ["peanut"], medications: ["warfarin"] },
          interactionStore: evalInteractionStore(),
          proceduralMemory: prepared!.text,
          proceduralMeta: prepared!.meta,
        },
      ),
      (ev) => events.push(ev),
    );

    expect(res.stopReason).toBe("gate_blocked");
    const gates = events.filter(
      (ev): ev is Extract<AnyTurnEvent, { type: "gate_verdict" }> =>
        ev.type === "gate_verdict",
    );
    expect(
      gates.some(
        (g) => g.checkName === "output_lexical_backstop" && g.verdict === "block",
      ),
    ).toBe(true);
  });

  it("preserves stable pinned prefix bytes, injects [PROCEDURAL MEMORY], and emits trace metadata", async () => {
    const store = createInMemoryProceduralStore({ userId: "u-trace" });
    const prop = await store.proposeRoutineUpsert(EXAMPLE_DAILY_ROUTINES[0]);
    await store.commitProposal(prop.id);

    const profile = makeProfile({ userId: "u-trace", goalType: "weight_loss" });
    const prepared = await prepareProceduralContext({
      profile,
      store,
      utterance: "今天早餐打卡，我喝了牛奶吃了燕麦。",
    });
    expect(prepared).toBeDefined();

    // Legacy contextAssembler preserves pinned prefix byte-identity.
    const pinned = {
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      userProfile: "Allergy: shellfish",
    };
    const pinnedBytes = assemblePinnedRegion(pinned);
    const assembledWithout = assembleContext({
      pinned,
      history: [],
      userInput: "hi",
    });
    const assembledWith = assembleContext({
      pinned,
      proceduralMemory: prepared!.text,
      history: [],
      userInput: "hi",
    });

    expect(assembledWithout[0].content).toBe(pinnedBytes);
    expect(assembledWith[0].content).toBe(pinnedBytes);
    const procMsg = assembledWith.find(
      (m) => m.role === "system" && m.content.includes("[PROCEDURAL MEMORY"),
    );
    expect(procMsg).toBeDefined();
    expect(procMsg!.content).toContain("policy-weight-loss@1.0.0");
    expect(procMsg!.content).toContain("早餐打卡复盘");

    // V2 context engine keeps stablePrefix unchanged while allocating proceduralMemory section.
    const v2Without = await assembleContextV2({
      pinned: { systemPrompt: "STABLE-PREFIX" },
      userInput: "早餐打卡",
    });
    const v2With = await assembleContextV2({
      pinned: { systemPrompt: "STABLE-PREFIX" },
      proceduralMemory: prepared!.text,
      userInput: "早餐打卡",
    });
    expect(v2With.stablePrefix).toBe(v2Without.stablePrefix);
    const procSection = v2With.sections.find((s) => s.name === "proceduralMemory");
    expect(procSection?.tokens).toBeGreaterThan(0);
    expect(
      v2With.messages.some(
        (m) => m.role === "system" && m.content.includes("早餐打卡复盘"),
      ),
    ).toBe(true);

    // Turn stream events record procedural metadata on turn_start & context_assembled.
    const events: AnyTurnEvent[] = [];
    const endResult = await consumeTurn(
      turn(
        { tag: "utterance", content: "今天早餐打卡，我喝了牛奶吃了燕麦。" },
        {
          adapter: scriptedModel(() => ({
            content: "已记录你提到早餐喝了牛奶和燕麦，今天做得不错！",
            stop: true,
          })),
          tracer: new Tracer(),
          proceduralMemory: prepared!.text,
          proceduralMeta: prepared!.meta,
        },
      ),
      (ev) => events.push(ev),
    );

    expect(endResult.stopReason).toBe("end_turn");
    const turnStart = events.find(
      (e): e is TurnStartEvent => e.type === "turn_start",
    );
    const contextAssembled = events.find(
      (e): e is TurnContextAssembledEvent => e.type === "context_assembled",
    );
    expect(turnStart?.schema).toBe(SCHEMA_VERSION);
    expect(turnStart?.procedural?.policyId).toBe("policy-weight-loss");
    expect(turnStart?.procedural?.routines.map((r) => r.slug)).toEqual([
      "breakfast_review",
    ]);
    expect(contextAssembled?.procedural?.policyHash).toBe(prepared!.meta.policyHash);
    expect(contextAssembled?.procedural?.routines[0].name).toBe("早餐打卡复盘");
  });
});
