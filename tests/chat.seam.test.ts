// The chat route's seam into `turn()` (#135 review finding, 2026-09-17).
//
// This file exists because the seam silently dropped every evidence port:
// `assembleChatTurnPorts` accepted `evidenceText`, `evidenceSet`,
// `citationRegistry`, `retrievedEvidence` and `retrievalProvenance` in its input
// type and forwarded none of them, so through the only production entry point the
// model saw no evidence at all and the citation gate — which fail-closes when the
// evidence set is absent — stripped every citation.
//
// Nothing noticed, and the reason is worth keeping: the V1.1 acceptance evidence
// (a smoke script and the turn-level tests) hand-wires ports straight into
// `turn()`, which is a *different* seam from the one the product uses. A test that
// builds its own ports cannot fail when the route stops building them. So this
// asserts the forwarding itself, on the seam the route actually calls.
//
// It is also the guard for the pre-existing half: the V1.0 evidence trio was
// dropped here from the day it landed, which means the pinned evidence never
// reached the model in production either.

import { describe, expect, it } from "vitest";
import { assembleChatTurnPorts } from "../src/lib/chatApi";
import { Tracer } from "../src/harness/tracer";
import type { ModelAdapter } from "../src/harness/types";
import type { TurnEvidenceSet, TurnRetrieval } from "../src/harness/turn";

const adapter: ModelAdapter = {
  async generate() {
    return { content: "ok", stop: true };
  },
};

const EVIDENCE_SET: TurnEvidenceSet = {
  sourceVersion: "sources/catalog.json@test",
  sectionIds: ["ods-vitamin-d#vitamin-d-introduction"],
};

const RETRIEVAL: TurnRetrieval = {
  sourceVersion: "sources/catalog.json@test",
  hits: [
    {
      sectionId: "ods-vitamin-d#vitamin-d-introduction",
      chunkId: "ods-vitamin-d#vitamin-d-introduction#c1",
      score: 0.0164,
      via: ["lexical", "vector"],
    },
  ],
};

const registry = { entries: async () => [] };

describe("the chat seam forwards every evidence port", () => {
  it("carries the pinned trio and the retrieval pair into TurnPorts", () => {
    const assembly = assembleChatTurnPorts({
      kind: "utterance",
      adapter,
      tracer: new Tracer(),
      evidenceText: "PINNED-TEXT",
      evidenceSet: EVIDENCE_SET,
      citationRegistry: registry,
      retrievedEvidence: "RETRIEVED-TEXT",
      retrievalProvenance: RETRIEVAL,
    });

    if (!assembly.ok) throw new Error(`assembly failed: ${assembly.reason}`);
    const ports = assembly.ports;

    expect(ports.evidenceText).toBe("PINNED-TEXT");
    expect(ports.evidenceSet).toEqual(EVIDENCE_SET);
    expect(ports.citationRegistry).toBe(registry);
    expect(ports.retrievedEvidence).toBe("RETRIEVED-TEXT");
    expect(ports.retrievalProvenance).toEqual(RETRIEVAL);
  });

  it("forwards the summarizer and its cache, and leaves both absent when unwired", () => {
    const summarizer = { summarize: async () => "s" };
    const summaryCache = { get: () => undefined, set: () => undefined };
    const wired = assembleChatTurnPorts({
      kind: "utterance",
      adapter,
      tracer: new Tracer(),
      summarizer,
      summaryCache,
    });
    if (!wired.ok) throw new Error(wired.reason);
    expect(wired.ports.summarizer).toBe(summarizer);
    expect(wired.ports.summaryCache).toBe(summaryCache);

    const bare = assembleChatTurnPorts({ kind: "utterance", adapter, tracer: new Tracer() });
    if (!bare.ok) throw new Error(bare.reason);
    expect(bare.ports.summarizer).toBeUndefined();
    expect(bare.ports.summaryCache).toBeUndefined();
  });

  it("still assembles without any evidence, since a corpus is optional", () => {
    const assembly = assembleChatTurnPorts({ kind: "utterance", adapter, tracer: new Tracer() });
    if (!assembly.ok) throw new Error(`assembly failed: ${assembly.reason}`);

    // Absent rather than defaulted: "no corpus was assembled" and "the corpus was
    // empty" are different, and only the second is a configured turn.
    expect(assembly.ports.evidenceText).toBeUndefined();
    expect(assembly.ports.evidenceSet).toBeUndefined();
    expect(assembly.ports.retrievalProvenance).toBeUndefined();
    expect(assembly.ports.proceduralMemory).toBeUndefined();
    expect(assembly.ports.proceduralMeta).toBeUndefined();
  });

  it("forwards procedural memory text, trace metadata, and store when provided", () => {
    const proceduralMeta = {
      policyId: "policy-muscle-gain",
      policyVersion: "1.0.0",
      policyHash: "abc123def456",
      goalType: "muscle_gain",
      styleSource: "preset" as const,
      routines: [
        {
          id: "r1",
          slug: "training_day_protein",
          name: "训练日蛋白核对",
          version: 1,
          triggerScene: "训练日触发",
        },
      ],
    };
    const assembly = assembleChatTurnPorts({
      kind: "utterance",
      adapter,
      tracer: new Tracer(),
      proceduralMemory: "Communication Policy: policy-muscle-gain@1.0.0",
      proceduralMeta,
    });
    if (!assembly.ok) throw new Error(`assembly failed: ${assembly.reason}`);
    expect(assembly.ports.proceduralMemory).toContain("policy-muscle-gain@1.0.0");
    expect(assembly.ports.proceduralMeta).toEqual(proceduralMeta);
  });
});
