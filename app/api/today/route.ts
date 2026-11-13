// Thin Next.js adapter for GET /api/today (D4, ADR 0008).
//
// The handler itself is host-neutral and shared with the Electron host; see
// `src/host/routes/today.ts`.

import { cloudPorts } from "@/host/cloudPorts";
import { today } from "@/host/routes/today";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return today(request, cloudPorts);
}
