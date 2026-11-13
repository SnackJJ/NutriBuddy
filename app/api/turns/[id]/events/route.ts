// Thin Next.js adapter for GET /api/turns/:id/events (D4, ADR 0008).
//
// Replay, authorization and NDJSON framing live in
// `src/host/routes/turnEvents.ts`, shared with the Electron host.

import { cloudPorts } from "@/host/cloudPorts";
import { turnEvents } from "@/host/routes/turnEvents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  ctx: { params: { id: string } },
): Promise<Response> {
  return turnEvents(request, cloudPorts, ctx);
}
