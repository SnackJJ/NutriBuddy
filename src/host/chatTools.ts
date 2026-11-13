// The tool schemas a chat turn advertises (D10a).
//
// Shared by the route (they are sent to the model and passed to assembly) and
// the cloud host's cost bound (the bound prices every schema). Keeping one list
// means the bound cannot measure a tool set the turn does not actually offer.

import { LOG_MEAL_SCHEMA } from "@/harness/logMeal";
import { QUERY_CATALOG_SCHEMA } from "@/harness/queryCatalog";
import { SUBMIT_ANSWER_SCHEMA } from "@/harness/submitAnswer";

export const CHAT_TOOL_SCHEMAS = [
  LOG_MEAL_SCHEMA,
  QUERY_CATALOG_SCHEMA,
  SUBMIT_ANSWER_SCHEMA,
] as const;
