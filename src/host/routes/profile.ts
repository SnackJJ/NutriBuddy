import { handleGetProfile, handleUpdateProfile } from "@/lib/profileApi";
import type { HostPorts } from "../ports";

// The profile store runs on the service role on purpose: migration 0007
// removed the authenticated write policies on user_profile, so this
// validated API is the sole write door (ADD §Memory). Identity, however,
// comes exclusively from the verified session below (issue #65) — the
// client can no longer assert a userId. Which client that is belongs to the
// host's `ScopedPorts`, not to this route.

function unauthorized(): Response {
  return new Response(
    JSON.stringify({ error: "Authentication required" }),
    { status: 401, headers: { "Content-Type": "application/json" } },
  );
}

/** GET /api/profile — fetch the authenticated user's profile. */
export async function getProfile(
  request: Request,
  ports: HostPorts,
): Promise<Response> {
  const session = await ports.resolveSession(request);
  if (!session) {
    return unauthorized();
  }

  const store = ports.createScoped(session).profileStore;
  return handleGetProfile(session.userId, store);
}

/** PUT /api/profile — update the authenticated user's profile. */
export async function updateProfile(
  request: Request,
  ports: HostPorts,
): Promise<Response> {
  const session = await ports.resolveSession(request);
  if (!session) {
    return unauthorized();
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(
      JSON.stringify({ error: "Invalid JSON body" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  // Strip any client-sent userId so it can neither select the target row
  // nor leak into the patch.
  const { userId: _ignored, ...patchBody } = body as Record<string, unknown>;

  const store = ports.createScoped(session).profileStore;
  return handleUpdateProfile(session.userId, patchBody, store);
}
