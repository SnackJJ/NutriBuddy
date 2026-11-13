// Thin Next.js adapter for POST /api/chat (D4, ADR 0008).
//
// Every response decision — parsing, auth, quota, portfolio assembly, the NDJSON
// stream — lives in `src/host/routes/chat.ts`, which the Electron host calls
// directly. This file only supplies the runtime's keep-alive hook and Next's
// route configuration.

import { waitUntil } from "@vercel/functions";
import { cloudPorts } from "@/host/cloudPorts";
import { chat } from "@/host/routes/chat";

// The cloud host wires the flash summarizer (`cloudPorts.createSummarizer`).
// This adapter does not build a second one.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return chat(
    request,
    {
      ...cloudPorts,
      scheduleBackground: (work) => {
        waitUntil(work);
      },
    },
    { keepAlive: waitUntil },
  );
}
