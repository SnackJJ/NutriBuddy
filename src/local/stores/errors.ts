// Error helpers shared by the local stores.
//
// PGlite rejects with a `DatabaseError` carrying the Postgres SQLSTATE on
// `.code` (PGlite surfaces `42501`, `23514`, `22P02`, … just as PostgREST does
// for the cloud stores), but TypeScript sees `unknown`. Everything the stores
// need from a failure is one code and one message; keeping the unwrapping here
// means a store never has to `as` cast an error.

/** Postgres SQLSTATE on a PGlite failure, if it has one. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { readonly code?: unknown }).code;
  if (typeof code === "string" && code.length > 0) return code;
  if (typeof code === "number") return String(code);
  return undefined;
}

/** Human-readable message for logs / `cause` strings. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) return error;
  return "unknown database failure";
}

/** `undefined` for a non-object / non-array JSON value. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Numeric column from PGlite (`numeric` may arrive as a number already). */
export function numeric(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}
