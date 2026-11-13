// Local ProposalStore (ticket D6): proposals table + migration 0009/0010 RPCs.
//
// Semantics mirror `src/lib/proposalStore.ts`:
//   * `store` inserts an immutable `proposed` row and returns the stored view;
//   * `get` is user-scoped by RLS, so another subject's id reads as absent;
//   * `commitProposalAndInsertMeal` / `voidProposal` call the reviewed SQL
//     functions, which own ownership, status transitions, the 30-minute TTL and
//     the meal-ledger insert in one transaction. The store never pre-checks
//     ownership or status (RFC 0001 §1.1 — the collapse is deliberate);
//   * the jsonb verdict maps to the same `CommitResult` / `VoidResult`
//     discriminants as the cloud adapter, and a thrown database error becomes
//     `{ kind: "error", cause }` rather than surfacing as an exception.
//
// Identity: the store binds one subject, standing in for the session-scoped
// Supabase client (issue #62 / ADD §Multi-User). `store()` still writes
// `params.userId`, so a mismatch is rejected by the RLS policy instead of being
// papered over — exactly what the cloud insert does.

import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import type {
  CommitResult,
  Proposal,
  ProposalInput,
  ProposalStatus,
  ProposalStore,
  VoidResult,
} from "../../harness/logMeal";
import { withRole, withSubject } from "../db/roles";
import { asRecord, errorMessage, numeric } from "./errors";

interface ProposalDbRow {
  readonly id: string;
  readonly user_id: string;
  readonly food_id: string;
  readonly food_name: string;
  readonly canonical_name: string;
  readonly portion_g: unknown;
  readonly meal_type: string;
  readonly kcal: unknown;
  readonly protein_g: unknown;
  readonly fat_g: unknown;
  readonly carbs_g: unknown;
  readonly nutrition_source: string;
  readonly match_type: string;
  readonly allergen_tags: readonly string[] | null;
  readonly status: string;
  readonly created_at: string;
}

export interface LocalProposalStoreOptions {
  readonly db: PGlite;
  /** Bound subject — only this user's proposals are commit/void-able. */
  readonly userId: string;
  /** Injectable clock, as in the cloud store; defaults to ISO now. */
  readonly now?: () => string;
  /** Id factory (tests can pin ids); defaults to `proposal-<uuid>`. */
  readonly idFactory?: () => string;
}

const INSERT_SQL = `
  insert into public.proposals (
    id, user_id, food_id, food_name, canonical_name, portion_g, meal_type,
    kcal, protein_g, fat_g, carbs_g, nutrition_source, match_type,
    allergen_tags, status, created_at
  ) values (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, $10, $11, $12, $13,
    $14, $15, $16
  )
  returning *
`;

const SELECT_COLUMNS = `
  id, user_id, food_id, food_name, canonical_name, portion_g, meal_type,
  kcal, protein_g, fat_g, carbs_g, nutrition_source, match_type,
  allergen_tags, status, created_at
`;

function rowToProposal(
  row: ProposalDbRow,
  allergenCoverage: Proposal["allergenCoverage"] = "reviewed",
): Proposal {
  return {
    id: row.id,
    userId: row.user_id,
    foodId: row.food_id,
    foodName: row.food_name,
    canonicalName: row.canonical_name,
    portionG: numeric(row.portion_g) ?? 0,
    mealType: row.meal_type,
    kcal: numeric(row.kcal) ?? 0,
    proteinG: numeric(row.protein_g) ?? 0,
    fatG: numeric(row.fat_g) ?? 0,
    carbsG: numeric(row.carbs_g) ?? 0,
    nutritionSource: row.nutrition_source,
    matchType: row.match_type as Proposal["matchType"],
    allergenTags: row.allergen_tags ?? [],
    allergenCoverage,
    status: row.status as ProposalStatus,
    createdAt: row.created_at,
  };
}

function mapCommitResult(data: unknown): CommitResult {
  const record = asRecord(data);
  if (!record) {
    return { kind: "error", cause: "unexpected commit RPC payload" };
  }

  const status = record.status;
  if (status === "not_committable") {
    // `reason: "expired"` is deliberately dropped, exactly as in the cloud
    // adapter: business rejection is one discriminant, not two shapes.
    return { kind: "not_committable" };
  }

  if (status === "committed") {
    const proposalId = record.proposal_id;
    const mealLogId = record.meal_log_id;
    if (typeof proposalId !== "string" || typeof mealLogId !== "number") {
      return {
        kind: "error",
        cause: "committed payload missing proposal_id or meal_log_id",
      };
    }
    return { kind: "committed", proposalId, mealLogId };
  }

  return {
    kind: "error",
    cause: `unexpected commit status: ${String(status)}`,
  };
}

function mapVoidResult(data: unknown): VoidResult {
  const record = asRecord(data);
  if (!record) {
    return { kind: "error", cause: "unexpected void RPC payload" };
  }

  const status = record.status;
  if (status === "not_committable") {
    return { kind: "not_committable" };
  }

  if (status === "voided") {
    const proposalId = record.proposal_id;
    if (typeof proposalId !== "string") {
      return { kind: "error", cause: "voided payload missing proposal_id" };
    }
    return { kind: "voided", proposalId };
  }

  return { kind: "error", cause: `unexpected void status: ${String(status)}` };
}

export function createLocalProposalStore(
  options: LocalProposalStoreOptions,
): ProposalStore {
  const { db } = options;
  const boundUserId = options.userId;
  const now = options.now ?? (() => new Date().toISOString());
  const idFactory = options.idFactory ?? (() => `proposal-${randomUUID()}`);

  /** All method bodies run as the bound session subject (RLS is the boundary). */
  function asSession<T>(fn: () => Promise<T>): Promise<T> {
    return withSubject(db, boundUserId, () =>
      withRole(db, "authenticated", fn),
    );
  }

  return {
    async store(params: ProposalInput): Promise<Proposal> {
      const id = idFactory();
      const createdAt = now();

      try {
        const result = await asSession(() =>
          db.query<ProposalDbRow>(INSERT_SQL, [
            id,
            params.userId,
            params.foodId,
            params.foodName,
            params.canonicalName,
            params.portionG,
            params.mealType,
            params.kcal,
            params.proteinG,
            params.fatG,
            params.carbsG,
            params.nutritionSource,
            params.matchType,
            [...params.allergenTags],
            "proposed",
            createdAt,
          ]),
        );
        const row = result.rows[0];
        return rowToProposal(row, params.allergenCoverage ?? "reviewed");
      } catch (error) {
        throw new Error(`Failed to store proposal: ${errorMessage(error)}`);
      }
    },

    async get(id: string): Promise<Proposal | undefined> {
      try {
        const result = await asSession(() =>
          db.query<ProposalDbRow>(
            `select ${SELECT_COLUMNS} from public.proposals where id = $1`,
            [id],
          ),
        );
        const row = result.rows[0];
        return row ? rowToProposal(row) : undefined;
      } catch (error) {
        throw new Error(`Failed to get proposal: ${errorMessage(error)}`);
      }
    },

    async commitProposalAndInsertMeal(
      proposalId: string,
      edit?: { readonly portionG: number; readonly alias?: string },
    ): Promise<CommitResult> {
      try {
        const result = await asSession(() =>
          db.query<{ result: unknown }>(
            "select public.commit_proposal_and_insert_meal($1::text, $2::numeric, $3::text) as result",
            [proposalId, edit?.portionG ?? null, edit?.alias ?? null],
          ),
        );
        return mapCommitResult(result.rows[0]?.result);
      } catch (error) {
        return { kind: "error", cause: errorMessage(error) };
      }
    },

    async voidProposal(proposalId: string): Promise<VoidResult> {
      try {
        const result = await asSession(() =>
          db.query<{ result: unknown }>(
            "select public.void_proposal($1::text) as result",
            [proposalId],
          ),
        );
        return mapVoidResult(result.rows[0]?.result);
      } catch (error) {
        return { kind: "error", cause: errorMessage(error) };
      }
    },
  };
}
