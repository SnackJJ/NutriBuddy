// Local PGlite ProceduralStore (migration 0022).
// Runs every operation under the bound subject + `authenticated` role so RLS
// and the commit/void RPCs enforce identical semantics to the cloud host.

import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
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
} from "@/agent/procedural/row";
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
} from "@/agent/procedural/types";
import { withRole, withSubject } from "../db/roles";
import { errorMessage } from "./errors";

export interface LocalProceduralStoreOptions extends ProceduralStoreOptions {
  readonly db: PGlite;
}

export function createLocalProceduralStore(
  options: LocalProceduralStoreOptions,
): ProceduralStore {
  const { db, userId } = options;
  const now = options.now ?? (() => new Date().toISOString());

  function asSession<T>(fn: () => Promise<T>): Promise<T> {
    return withSubject(db, userId, () => withRole(db, "authenticated", fn));
  }

  async function insertProposal(
    kind: ProceduralProposalKind,
    payload: ProceduralProposalPayload,
    summary?: string,
  ): Promise<ProceduralProposal> {
    const id = `proc-prop-${randomUUID()}`;
    const text = summary?.trim() || defaultProposalSummary(kind, payload);
    const stamp = now();
    const result = await asSession(() =>
      db.query<ProceduralProposalDbRow>(
        `insert into public.procedural_proposals (
           id, user_id, proposal_kind, payload, summary, status, created_at
         ) values ($1, $2::uuid, $3, $4::jsonb, $5, 'proposed', $6::timestamptz)
         returning *`,
        [id, userId, kind, JSON.stringify(toDbProposalPayload(kind, payload)), text, stamp],
      ),
    );
    return rowToProceduralProposal(result.rows[0]);
  }

  return {
    async listRoutines(opts) {
      const sql = opts?.enabledOnly
        ? `select * from public.procedural_routines where enabled = true order by updated_at desc, slug asc`
        : `select * from public.procedural_routines order by updated_at desc, slug asc`;
      const result = await asSession(() => db.query<ProceduralRoutineDbRow>(sql));
      return result.rows.map(rowToDailyRoutine);
    },

    async getStylePreference() {
      const result = await asSession(() =>
        db.query<ProceduralStyleDbRow>(
          `select * from public.procedural_style_preferences limit 1`,
        ),
      );
      return result.rows[0] ? rowToStylePreference(result.rows[0]) : null;
    },

    async listPendingProposals() {
      const result = await asSession(() =>
        db.query<ProceduralProposalDbRow>(
          `select * from public.procedural_proposals
            where status = 'proposed'
            order by created_at desc`,
        ),
      );
      return result.rows.map(rowToProceduralProposal);
    },

    async getProposal(id) {
      const result = await asSession(() =>
        db.query<ProceduralProposalDbRow>(
          `select * from public.procedural_proposals where id = $1`,
          [id],
        ),
      );
      return result.rows[0] ? rowToProceduralProposal(result.rows[0]) : undefined;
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
        const result = await asSession(() =>
          db.query<{ result: unknown }>(
            `select public.commit_procedural_proposal($1::text) as result`,
            [proposalId],
          ),
        );
        return mapProceduralCommitRpc(result.rows[0]?.result);
      } catch (error) {
        return { kind: "error", cause: errorMessage(error) };
      }
    },

    async voidProposal(proposalId): Promise<ProceduralVoidResult> {
      try {
        const result = await asSession(() =>
          db.query<{ result: unknown }>(
            `select public.void_procedural_proposal($1::text) as result`,
            [proposalId],
          ),
        );
        return mapProceduralVoidRpc(result.rows[0]?.result);
      } catch (error) {
        return { kind: "error", cause: errorMessage(error) };
      }
    },
  };
}
