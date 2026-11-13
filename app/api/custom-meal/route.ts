// Thin Next.js adapter for POST /api/custom-meal (D4, ADR 0008).
//
// Validation and proposal creation live in `src/host/routes/customMeal.ts`,
// shared with the Electron host.

import { cloudPorts } from "@/host/cloudPorts";
import { customMeal } from "@/host/routes/customMeal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return customMeal(request, cloudPorts);
}
