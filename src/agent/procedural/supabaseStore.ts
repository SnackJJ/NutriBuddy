// Supabase-backed ProceduralStore (migration 0022).
// Writes proposals only; live routine/style tables mutate exclusively inside
// SECURITY INVOKER RPCs commit_procedural_proposal / void_procedural_proposal.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  defaultProposalSummary,
  mapProceduralCommitRpc,
  mapProceduralVoidRpc,
  rowToDailyRoutine,
  rowToProceduralProposal,
  rowToStylePreference,
  toDbProposalPayload,
  type ProceduralProposalDbRow,
  type ProceduralRoutineDbRow,
  type ProceduralStyleDbRow,
} from "./row";
import {
  routineToggleSchema,
  routineUpsertSchema,
  styleUpdateSchema,
  type ProceduralCommitResult,
  type ProceduralProposal,
  type ProceduralProposalKind,
  type ProceduralProposalPayload,
  type ProceduralStore,
  type ProceduralStoreOptions,
  type ProceduralVoidResult,
} from "./types";

export interface SupabaseProceduralStoreOptions extends ProceduralStoreOptions {
  readonly client: SupabaseClient;
}

export function createSupabaseProceduralStore(
  options: SupabaseProceduralStoreOptions,
): ProceduralStore {
  const { client, userId } = options;
  const now = options.now ?? (() => new Date().toISOString());

  async function insertProposal(
    kind: ProceduralProposalKind,
    payload: ProceduralProposalPayload,
    summary?: string,
  ): Promise<ProceduralProposal> {
    const id = `proc-prop-${randomUUID()}`;
    const text = summary?.trim() || defaultProposalSummary(kind, payload);
    const { data, error } = await client
      .from("procedural_proposals")
      .insert({
        id,
        user_id: userId,
        proposal_kind: kind,
        payload: toDbProposalPayload(kind, payload),
        summary: text,
        status: "proposed",
        created_at: now(),
      })
      .select("*")
      .single();
    if (error) throw new Error(`Failed to store procedural proposal: ${error.message}`);
    return rowToProceduralProposal(data as ProceduralProposalDbRow);
  }

  return {
    async listRoutines(opts) {
      let query = client
        .from("procedural_routines")
        .select("*")
        .order("updated_at", { ascending: false });
      if (opts?.enabledOnly) {
        query = query.eq("enabled", true);
      }
      const { data, error } = await query;
      if (error) throw new Error(`Failed to list procedural routines: ${error.message}`);
      return ((data ?? []) as ProceduralRoutineDbRow[]).map(rowToDailyRoutine);
    },

    async getStylePreference() {
      const { data, error } = await client
        .from("procedural_style_preferences")
        .select("*")
        .maybeSingle();
      if (error) throw new Error(`Failed to read style preference: ${error.message}`);
      return data ? rowToStylePreference(data as ProceduralStyleDbRow) : null;
    },

    async listPendingProposals() {
      const { data, error } = await client
        .from("procedural_proposals")
        .select("*")
        .eq("status", "proposed")
        .order("created_at", { ascending: false });
      if (error) throw new Error(`Failed to list procedural proposals: ${error.message}`);
      return ((data ?? []) as ProceduralProposalDbRow[]).map(rowToProceduralProposal);
    },

    async getProposal(id) {
      const { data, error } = await client
        .from("procedural_proposals")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (error) throw new Error(`Failed to get procedural proposal: ${error.message}`);
      return data ? rowToProceduralProposal(data as ProceduralProposalDbRow) : undefined;
    },

    async proposeRoutineUpsert(input, summary) {
      const parsed = routineUpsertSchema.parse(input);
      return insertProposal("routine_upsert", parsed, summary);
    },

    async proposeRoutineToggle(input, summary) {
      const parsed = routineToggleSchema.parse(input);
      return insertProposal("routine_toggle", parsed, summary);
    },

    async proposeStyleUpdate(input, summary) {
      const parsed = styleUpdateSchema.parse(input);
      return insertProposal("style_update", parsed, summary);
    },

    async commitProposal(proposalId): Promise<ProceduralCommitResult> {
      try {
        const { data, error } = await client.rpc("commit_procedural_proposal", {
          p_proposal_id: proposalId,
        });
        if (error) return { kind: "error", cause: error.message };
        return mapProceduralCommitRpc(data);
      } catch (err) {
        return { kind: "error", cause: err instanceof Error ? err.message : String(err) };
      }
    },

    async voidProposal(proposalId): Promise<ProceduralVoidResult> {
      try {
        const { data, error } = await client.rpc("void_procedural_proposal", {
          p_proposal_id: proposalId,
        });
        if (error) return { kind: "error", cause: error.message };
        return mapProceduralVoidRpc(data);
      } catch (err) {
        return { kind: "error", cause: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
