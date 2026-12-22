// In-memory ProceduralStore for scripted & unit tests.
// Enforces the exact same proposal -> confirm state machine as SQL migration 0022.

import { randomUUID } from "node:crypto";
import { defaultProposalSummary } from "./row";
import {
  routineToggleSchema,
  routineUpsertSchema,
  styleUpdateSchema,
  type DailyRoutine,
  type ProceduralCommitResult,
  type ProceduralProposal,
  type ProceduralStore,
  type ProceduralStoreOptions,
  type ProceduralVoidResult,
  type RoutineTogglePayload,
  type RoutineUpsertPayload,
  type StylePreference,
  type StyleUpdatePayload,
} from "./types";

export interface ProceduralMemoryTable {
  proposals: ProceduralProposal[];
  routines: DailyRoutine[];
  styles: Map<string, StylePreference>;
}

export function createProceduralMemoryTable(): ProceduralMemoryTable {
  return {
    proposals: [],
    routines: [],
    styles: new Map(),
  };
}

function cloneRoutine(row: DailyRoutine): DailyRoutine {
  return {
    ...row,
    triggerKeywords: [...row.triggerKeywords],
    steps: [...row.steps],
    allowedTools: [...row.allowedTools],
  };
}

function cloneStyle(row: StylePreference): StylePreference {
  return {
    ...row,
    emphasis: [...row.emphasis],
  };
}

function cloneProposal(row: ProceduralProposal): ProceduralProposal {
  return {
    ...row,
    payload: JSON.parse(JSON.stringify(row.payload)) as ProceduralProposal["payload"],
  };
}

export function createInMemoryProceduralStore(
  options: ProceduralStoreOptions & {
    readonly table?: ProceduralMemoryTable;
    readonly idFactory?: () => string;
  },
): ProceduralStore {
  const table = options.table ?? createProceduralMemoryTable();
  const now = options.now ?? (() => new Date().toISOString());
  const nextId = options.idFactory ?? (() => `proc-prop-${randomUUID()}`);
  const { userId } = options;

  return {
    async listRoutines(opts) {
      return table.routines
        .filter((r) => r.userId === userId && (!opts?.enabledOnly || r.enabled))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug))
        .map(cloneRoutine);
    },

    async getStylePreference() {
      const found = table.styles.get(userId);
      return found ? cloneStyle(found) : null;
    },

    async listPendingProposals() {
      return table.proposals
        .filter((p) => p.userId === userId && p.status === "proposed")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(cloneProposal);
    },

    async getProposal(id) {
      const found = table.proposals.find((p) => p.id === id && p.userId === userId);
      return found ? cloneProposal(found) : undefined;
    },

    async proposeRoutineUpsert(input, summary) {
      const parsed = routineUpsertSchema.parse(input);
      const ts = now();
      const row: ProceduralProposal = {
        id: nextId(),
        userId,
        proposalKind: "routine_upsert",
        payload: parsed,
        summary: summary?.trim() || defaultProposalSummary("routine_upsert", parsed),
        status: "proposed",
        createdAt: ts,
        decidedAt: null,
      };
      table.proposals.push(row);
      return cloneProposal(row);
    },

    async proposeRoutineToggle(input, summary) {
      const parsed = routineToggleSchema.parse(input);
      const ts = now();
      const row: ProceduralProposal = {
        id: nextId(),
        userId,
        proposalKind: "routine_toggle",
        payload: parsed,
        summary: summary?.trim() || defaultProposalSummary("routine_toggle", parsed),
        status: "proposed",
        createdAt: ts,
        decidedAt: null,
      };
      table.proposals.push(row);
      return cloneProposal(row);
    },

    async proposeStyleUpdate(input, summary) {
      const parsed = styleUpdateSchema.parse(input);
      const ts = now();
      const row: ProceduralProposal = {
        id: nextId(),
        userId,
        proposalKind: "style_update",
        payload: parsed,
        summary: summary?.trim() || defaultProposalSummary("style_update", parsed),
        status: "proposed",
        createdAt: ts,
        decidedAt: null,
      };
      table.proposals.push(row);
      return cloneProposal(row);
    },

    async commitProposal(proposalId): Promise<ProceduralCommitResult> {
      const idx = table.proposals.findIndex(
        (p) => p.id === proposalId && p.userId === userId && p.status === "proposed",
      );
      if (idx === -1) return { kind: "not_committable" };
      const prop = table.proposals[idx];
      const ts = now();

      if (prop.proposalKind === "routine_toggle") {
        const toggle = prop.payload as RoutineTogglePayload;
        const rIdx = table.routines.findIndex(
          (r) =>
            r.userId === userId &&
            ((toggle.routineId && r.id === toggle.routineId) ||
              (toggle.slug && r.slug === toggle.slug)),
        );
        if (rIdx === -1) return { kind: "not_committable" };

        table.proposals[idx] = { ...prop, status: "committed", decidedAt: ts };
        const current = table.routines[rIdx];
        const next: DailyRoutine = {
          ...current,
          enabled: toggle.enabled,
          version: current.version + 1,
          sourceProposalId: prop.id,
          updatedAt: ts,
        };
        table.routines[rIdx] = next;
        return {
          kind: "committed",
          proposalId: prop.id,
          targetKind: "routine",
          targetId: next.id,
          version: next.version,
        };
      }

      if (prop.proposalKind === "routine_upsert") {
        const input = prop.payload as RoutineUpsertPayload;
        table.proposals[idx] = { ...prop, status: "committed", decidedAt: ts };
        const existingIdx = table.routines.findIndex(
          (r) => r.userId === userId && r.slug === input.slug,
        );
        if (existingIdx !== -1) {
          const current = table.routines[existingIdx];
          const next: DailyRoutine = {
            ...current,
            name: input.name,
            triggerScene: input.triggerScene,
            triggerKeywords: [...input.triggerKeywords],
            steps: [...input.steps],
            allowedTools: [...input.allowedTools],
            enabled: input.enabled,
            version: current.version + 1,
            sourceProposalId: prop.id,
            updatedAt: ts,
          };
          table.routines[existingIdx] = next;
          return {
            kind: "committed",
            proposalId: prop.id,
            targetKind: "routine",
            targetId: next.id,
            version: next.version,
          };
        }

        const created: DailyRoutine = {
          id: randomUUID(),
          userId,
          slug: input.slug,
          name: input.name,
          triggerScene: input.triggerScene,
          triggerKeywords: [...input.triggerKeywords],
          steps: [...input.steps],
          allowedTools: [...input.allowedTools],
          enabled: input.enabled,
          version: 1,
          sourceProposalId: prop.id,
          createdAt: ts,
          updatedAt: ts,
        };
        table.routines.push(created);
        return {
          kind: "committed",
          proposalId: prop.id,
          targetKind: "routine",
          targetId: created.id,
          version: created.version,
        };
      }

      const style = prop.payload as StyleUpdatePayload;
      table.proposals[idx] = { ...prop, status: "committed", decidedAt: ts };
      const prev = table.styles.get(userId);
      const next: StylePreference = {
        userId,
        tone: style.tone ?? null,
        responseFormat: style.responseFormat ?? null,
        verbosity: style.verbosity ?? null,
        emphasis: [...(style.emphasis ?? [])],
        version: prev ? prev.version + 1 : 1,
        sourceProposalId: prop.id,
        createdAt: prev?.createdAt ?? ts,
        updatedAt: ts,
      };
      table.styles.set(userId, next);
      return {
        kind: "committed",
        proposalId: prop.id,
        targetKind: "style_preference",
        targetId: userId,
        version: next.version,
      };
    },

    async voidProposal(proposalId): Promise<ProceduralVoidResult> {
      const idx = table.proposals.findIndex(
        (p) => p.id === proposalId && p.userId === userId && p.status === "proposed",
      );
      if (idx === -1) return { kind: "not_committable" };
      table.proposals[idx] = {
        ...table.proposals[idx],
        status: "voided",
        decidedAt: now(),
      };
      return { kind: "voided", proposalId };
    },
  };
}
