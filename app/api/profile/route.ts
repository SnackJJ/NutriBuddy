// Thin Next.js adapter for /api/profile (D4, ADR 0008).
//
// Identity, the service-role write door and the response bodies live in
// `src/host/routes/profile.ts`, shared with the Electron host.

import { cloudPorts } from "@/host/cloudPorts";
import { getProfile, updateProfile } from "@/host/routes/profile";

export async function GET(request: Request): Promise<Response> {
  return getProfile(request, cloudPorts);
}

export async function PUT(request: Request): Promise<Response> {
  return updateProfile(request, cloudPorts);
}
