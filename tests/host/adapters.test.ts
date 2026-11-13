// D4: every Next route under `app/api` is a thin adapter (RFC 0019 §6).
//
// Two properties, both executable:
//   1. the adapter hands the request (and its route context) to the host route
//      untouched, and returns exactly the Response the host produced — no
//      re-wrapping, no status or header rewriting;
//   2. the adapter source holds no business logic, so the same decisions cannot
//      be duplicated here and diverge from the Electron host later.
//
// The host routes are mocked: anything the adapter does on its own would show up
// as a missing/extra call or as a different Response object.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/host/cloudPorts", () => ({
  cloudPorts: { kind: "fake-cloud-ports" },
}));
vi.mock("@/host/routes/chat", () => ({ chat: vi.fn() }));
vi.mock("@/host/routes/today", () => ({ today: vi.fn() }));
vi.mock("@/host/routes/profile", () => ({
  getProfile: vi.fn(),
  updateProfile: vi.fn(),
}));
vi.mock("@/host/routes/customMeal", () => ({ customMeal: vi.fn() }));
vi.mock("@/host/routes/turnEvents", () => ({ turnEvents: vi.fn() }));
vi.mock("@/host/routes/memories", () => ({
  listMemories: vi.fn(),
  updateMemory: vi.fn(),
}));

import { cloudPorts } from "@/host/cloudPorts";
import { chat } from "@/host/routes/chat";
import { today } from "@/host/routes/today";
import { getProfile, updateProfile } from "@/host/routes/profile";
import { customMeal } from "@/host/routes/customMeal";
import { turnEvents } from "@/host/routes/turnEvents";

import { POST as chatPost } from "../../app/api/chat/route";
import { GET as todayGet } from "../../app/api/today/route";
import { GET as profileGet, PUT as profilePut } from "../../app/api/profile/route";
import { POST as customMealPost } from "../../app/api/custom-meal/route";
import { GET as turnEventsGet } from "../../app/api/turns/[id]/events/route";
import { GET as memoriesGet, POST as memoriesPost } from "../../app/api/memories/route";
import { listMemories, updateMemory } from "@/host/routes/memories";

/** A Response the mock host returns; identity is the assertion. */
function hostResponse(body = "host", status = 200): Response {
  return new Response(body, { status });
}

function request(url: string, method = "GET", body?: string): Request {
  return new Request(url, {
    method,
    ...(body ? { body, headers: { "content-type": "application/json" } } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("app/api adapters forward to src/host/routes", () => {
  it("chat: POST /api/chat forwards the request and the runtime keep-alive hook", async () => {
    const forwarded = hostResponse("chat");
    vi.mocked(chat).mockResolvedValue(forwarded);
    const incoming = request("http://localhost/api/chat", "POST", '{"message":"hi"}');

    const actual = await chatPost(incoming);

    expect(actual).toBe(forwarded);
    expect(chat).toHaveBeenCalledTimes(1);
    const [passedRequest, passedPorts, ctx] = vi.mocked(chat).mock.calls[0]!;
    expect(passedRequest).toBe(incoming);
    // The adapter chooses the cloud host. `scheduleBackground` is the one
    // field replaced: waitUntil is per request and must not be written onto
    // the process-wide cloudPorts object.
    expect(passedPorts).toMatchObject(cloudPorts);
    expect(passedPorts).not.toBe(cloudPorts);
    expect(passedPorts).toHaveProperty("scheduleBackground", expect.any(Function));
    // `waitUntil` is injectable precisely so the host layer need not import it.
    expect(ctx).toMatchObject({ keepAlive: expect.any(Function) });
  });

  it("today: GET /api/today forwards the request", async () => {
    const forwarded = hostResponse("today");
    vi.mocked(today).mockResolvedValue(forwarded);
    const incoming = request("http://localhost/api/today");

    const actual = await todayGet(incoming);

    expect(actual).toBe(forwarded);
    expect(today).toHaveBeenCalledWith(incoming, cloudPorts);
  });

  it("profile: GET and PUT both forward the request", async () => {
    const getForwarded = hostResponse("profile-get");
    const putForwarded = hostResponse("profile-put", 200);
    vi.mocked(getProfile).mockResolvedValue(getForwarded);
    vi.mocked(updateProfile).mockResolvedValue(putForwarded);
    const getRequest = request("http://localhost/api/profile");
    const putRequest = request("http://localhost/api/profile", "PUT", "{}");

    expect(await profileGet(getRequest)).toBe(getForwarded);
    expect(await profilePut(putRequest)).toBe(putForwarded);
    expect(getProfile).toHaveBeenCalledWith(getRequest, cloudPorts);
    expect(updateProfile).toHaveBeenCalledWith(putRequest, cloudPorts);
  });

  it("custom-meal: POST /api/custom-meal forwards the request", async () => {
    const forwarded = hostResponse("custom-meal");
    vi.mocked(customMeal).mockResolvedValue(forwarded);
    const incoming = request("http://localhost/api/custom-meal", "POST", "{}");

    const actual = await customMealPost(incoming);

    expect(actual).toBe(forwarded);
    expect(customMeal).toHaveBeenCalledWith(incoming, cloudPorts);
  });

  it("turn events: GET /api/turns/:id/events forwards the request and the id context", async () => {
    const forwarded = hostResponse("events");
    vi.mocked(turnEvents).mockResolvedValue(forwarded);
    const incoming = request("http://localhost/api/turns/turn-1/events?since=2");
    const ctx = { params: { id: "turn-1" } };

    const actual = await turnEventsGet(incoming, ctx);

    expect(actual).toBe(forwarded);
    expect(turnEvents).toHaveBeenCalledWith(incoming, cloudPorts, ctx);
  });

  it("memories: GET and POST /api/memories forward the request", async () => {
    const listed = hostResponse("memories");
    const updated = hostResponse("memory-updated");
    vi.mocked(listMemories).mockResolvedValue(listed);
    vi.mocked(updateMemory).mockResolvedValue(updated);
    const getRequest = request("http://localhost/api/memories");
    const postRequest = request("http://localhost/api/memories", "POST", "{}");

    expect(await memoriesGet(getRequest)).toBe(listed);
    expect(await memoriesPost(postRequest)).toBe(updated);
    expect(listMemories).toHaveBeenCalledWith(getRequest, cloudPorts);
    expect(updateMemory).toHaveBeenCalledWith(postRequest, cloudPorts);
  });
});

// ─── The adapter source has no logic to drift ─────────────────────────────

interface AdapterSpec {
  readonly file: string;
  readonly hostModule: string;
  /** Next route config that was on the route before extraction, if any. */
  readonly routeConfig: boolean;
}

const ADAPTERS: readonly AdapterSpec[] = [
  { file: "app/api/chat/route.ts", hostModule: "@/host/routes/chat", routeConfig: true },
  { file: "app/api/today/route.ts", hostModule: "@/host/routes/today", routeConfig: true },
  { file: "app/api/profile/route.ts", hostModule: "@/host/routes/profile", routeConfig: false },
  {
    file: "app/api/custom-meal/route.ts",
    hostModule: "@/host/routes/customMeal",
    routeConfig: true,
  },
  {
    file: "app/api/turns/[id]/events/route.ts",
    hostModule: "@/host/routes/turnEvents",
    routeConfig: true,
  },
  {
    file: "app/api/memories/route.ts",
    hostModule: "@/host/routes/memories",
    routeConfig: true,
  },
];

/** Tokens that can only appear if a decision was left inline. */
const INLINE_LOGIC = [
  "createUserSupabase",
  "createServerSupabase",
  "getSessionFromHeader",
  "assertSessionSubject",
  "checkQuota",
  "quotaRejectionBody",
  "createTurnStream",
  "loadTurnReplay",
  "request.json(",
  "console.",
  "process.env",
  "new Response(",
  "status:",
];

describe("app/api adapters hold no business logic", () => {
  for (const adapter of ADAPTERS) {
    it(`${adapter.file} only imports the host route and forwards`, () => {
      const source = readFileSync(adapter.file, "utf-8");

      expect(source).toContain(`from "${adapter.hostModule}"`);
      // The cloud host is chosen here, not inside the route.
      expect(source).toContain('from "@/host/cloudPorts"');
      expect(source).toContain("cloudPorts");
      // The only other import allowed is `waitUntil` (chat), which is the
      // adapter's job to inject; the host layer must not depend on it.
      expect(source).not.toContain("next/server");
      for (const token of INLINE_LOGIC) {
        expect(source).not.toContain(token);
      }
    });

    it(`${adapter.file} keeps its Next runtime configuration`, () => {
      const source = readFileSync(adapter.file, "utf-8");
      if (adapter.routeConfig) {
        expect(source).toContain('export const runtime = "nodejs"');
        expect(source).toContain('export const dynamic = "force-dynamic"');
      } else {
        // /api/profile never declared them; adding them here would be a
        // behaviour change disguised as cleanup.
        expect(source).not.toContain("export const runtime");
        expect(source).not.toContain("export const dynamic");
      }
    });
  }
});
