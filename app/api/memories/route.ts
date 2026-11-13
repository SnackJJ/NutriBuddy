// Thin Next.js adapter for /api/memories (RFC 0020 M3).
//
// The handler is host-neutral. The Electron host calls the same functions.

import { cloudPorts } from "@/host/cloudPorts";
import { listMemories, updateMemory } from "@/host/routes/memories";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return listMemories(request, cloudPorts);
}

export async function POST(request: Request): Promise<Response> {
  return updateMemory(request, cloudPorts);
}
