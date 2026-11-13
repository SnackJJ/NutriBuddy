// One attempt remembers a successful delegation by agent plus the normalized
// brief, and a brief that names another agent waits until that agent finishes.
// A gate retry does not carry delegate tools, so this cache is not the retry
// policy. It only collapses a repeated brief inside the attempt that has tools.

import { createHash } from "node:crypto";
import type { StoredArtifact } from "./artifacts";
import type { SubagentResult } from "./runSubagent";

export interface NormalizedBrief {
  readonly task: string;
  readonly dependsOn: readonly string[];
}

export function normalizeBrief(raw: Readonly<Record<string, unknown>>): NormalizedBrief {
  const task = String(raw.task ?? "")
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ");
  const listed = Array.isArray(raw.dependsOn) ? raw.dependsOn : [];
  const dependsOn = [
    ...new Set(listed.map((item) => String(item).trim()).filter((item) => item.length > 0)),
  ].sort();
  return { task, dependsOn };
}

export function briefKey(agent: string, brief: NormalizedBrief): string {
  const canonical = JSON.stringify({ agent, task: brief.task, dependsOn: brief.dependsOn });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

type OkResult = Extract<SubagentResult, { status: "ok" }>;

interface Saved {
  readonly result: OkResult;
  readonly stored: StoredArtifact;
}

interface Deferred {
  readonly promise: Promise<SubagentResult>;
  readonly resolve: (result: SubagentResult) => void;
}

function deferred(): Deferred {
  let resolve: (result: SubagentResult) => void = () => {};
  const promise = new Promise<SubagentResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export interface DelegateRun {
  readonly result: SubagentResult;
  readonly cached: boolean;
}

export interface DelegateCache {
  run(
    agent: string,
    brief: NormalizedBrief,
    execute: () => Promise<{ readonly result: SubagentResult; readonly stored?: StoredArtifact }>,
  ): Promise<DelegateRun>;
  recall(artifactId: string): StoredArtifact | undefined;
}

export function createDelegateCache(): DelegateCache {
  const saved = new Map<string, Saved>();
  const byArtifact = new Map<string, StoredArtifact>();
  const inflightByKey = new Map<string, Promise<SubagentResult>>();
  const inflightByAgent = new Map<string, Promise<SubagentResult>[]>();

  return {
    recall(artifactId) {
      return byArtifact.get(artifactId);
    },
    async run(agent, brief, execute) {
      const key = briefKey(agent, brief);
      const hit = saved.get(key);
      if (hit) {
        return {
          cached: true,
          result: { ...hit.result, childModelCalls: [] },
        };
      }
      const existing = inflightByKey.get(key);
      if (existing) {
        return { cached: false, result: await existing };
      }

      const gate = deferred();
      inflightByKey.set(key, gate.promise);
      const jobs = inflightByAgent.get(agent) ?? [];
      jobs.push(gate.promise);
      inflightByAgent.set(agent, jobs);

      const work = Promise.resolve().then(async () => {
        for (const dep of brief.dependsOn) {
          if (dep === agent) continue;
          await Promise.all(inflightByAgent.get(dep) ?? []);
        }
        try {
          const done = await execute();
          if (done.result.status === "ok" && done.stored) {
            saved.set(key, { result: done.result, stored: done.stored });
            byArtifact.set(done.stored.artifactId, done.stored);
          }
          gate.resolve(done.result);
          return done.result;
        } catch (error) {
          const failed: SubagentResult = {
            status: "failed",
            reason: error instanceof Error ? error.message : String(error),
            childModelCalls: [],
          };
          gate.resolve(failed);
          return failed;
        }
      });
      return { cached: false, result: await work };
    },
  };
}
