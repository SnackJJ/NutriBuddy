// Local stores (ticket D6) — the desktop counterparts of the `src/lib` Supabase
// adapters, all sharing one PGlite connection and the same ports:
//
//   QueryRunner     queryRunner.ts   (D5)
//   TraceStore      trace.ts         migration 0011's append_turn_event
//   ProposalStore   proposal.ts      migration 0009/0010 commit + void
//   MealLogStore    mealLedger.ts    migration 0002/0014 meal ledger
//   DailyUsageReader dailyUsage.ts   one aggregate over `turns`
//   MemoryStore     profile.ts       migration 0001/0007 versioned profile
//   evidence ports  evidence.ts      registry / pinned set / retrieved text
//
// Composition root wiring is deliberately not here: the desktop host owns which
// store is injected into which turn port (D9/D10), because that is also where
// identity and the data directory come from.

export { createLocalQueryRunner, LOCAL_QUERY_FUNCTIONS } from "./queryRunner";

export {
  createLocalTraceStore,
  LocalTraceStore,
  type LocalTraceStoreOptions,
} from "./trace";

export {
  createLocalProposalStore,
  type LocalProposalStoreOptions,
} from "./proposal";

export {
  createLocalMealLogStore,
  listLocalMealRecords,
  type LocalMealStoreOptions,
} from "./mealLedger";

export {
  createLocalDailyUsageReader,
  type LocalDailyUsageOptions,
} from "./dailyUsage";

export {
  createLocalMemoryStore,
  createLocalProfileGateway,
  type LocalProfileStoreOptions,
} from "./profile";

export {
  createLocalAgentMemoryStore,
  type LocalAgentMemoryStoreOptions,
} from "./layeredMemory";

export {
  createLocalCitationRegistry,
  createLocalEvidenceTextSource,
  loadLocalPinnedEvidence,
} from "./evidence";

export {
  createLocalProceduralStore,
  type LocalProceduralStoreOptions,
} from "./procedural";
