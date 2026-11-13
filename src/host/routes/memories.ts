import type { AgentMemoryStore, MemoryRecord, MemoryStatus } from "@/agent/memory/types";
import type { HostPorts } from "../ports";

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function authorizedStore(
  request: Request,
  ports: HostPorts,
): Promise<{ store: AgentMemoryStore } | Response> {
  const session = await ports.resolveSession(request);
  if (!session) return json({ error: "unauthorized" }, 401);
  try {
    ports.assertSessionSubject(session);
  } catch {
    return json({ error: "unauthorized" }, 401);
  }
  const store = ports.createScoped(session).layeredMemory;
  if (!store) return json({ error: "memories_unavailable" }, 503);
  return { store };
}

function view(row: MemoryRecord) {
  return {
    id: row.id,
    kind: row.kind,
    content: row.content,
    status: row.status,
    confidence: row.confidence,
    createdAt: row.createdAt,
  };
}

/** GET /api/memories?status=pending|active */
export async function listMemories(request: Request, ports: HostPorts): Promise<Response> {
  const gate = await authorizedStore(request, ports);
  if (gate instanceof Response) return gate;
  const status = new URL(request.url).searchParams.get("status") ?? "pending";
  if (status !== "pending" && status !== "active") {
    return json({ error: "status must be pending or active" }, 400);
  }
  try {
    const rows =
      status === "pending"
        ? await gate.store.listPending()
        : await gate.store.listActive(50);
    return json({ status: status as MemoryStatus, memories: rows.map(view) }, 200);
  } catch (error) {
    console.error("[memories] list failed", error);
    return json({ error: "memories_unavailable" }, 503);
  }
}

/** POST /api/memories { id, action: confirm|reject|archive } */
export async function updateMemory(request: Request, ports: HostPorts): Promise<Response> {
  const gate = await authorizedStore(request, ports);
  if (gate instanceof Response) return gate;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (typeof body !== "object" || body === null) return json({ error: "Invalid JSON body" }, 400);
  const record = body as Record<string, unknown>;
  const id = record.id;
  const action = record.action;
  if (typeof id !== "string" || id.length === 0) return json({ error: "id is required" }, 400);
  if (action !== "confirm" && action !== "reject" && action !== "archive") {
    return json({ error: "action must be confirm, reject, or archive" }, 400);
  }
  try {
    const updated =
      action === "confirm"
        ? await gate.store.confirm(id)
        : action === "reject"
          ? await gate.store.reject(id)
          : await gate.store.archive(id);
    if (!updated) return json({ error: "not_found" }, 404);
    return json({ memory: view(updated) }, 200);
  } catch (error) {
    console.error("[memories] update failed", error);
    return json({ error: "memories_unavailable" }, 503);
  }
}
