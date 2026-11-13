// D10a: the chat handler executes on host ports, with no Next and no Supabase.
//
// `tests/chat.route.test.ts` drives the Next adapter (and therefore the cloud
// ports). This file imports the host route itself and passes fakes, which is the
// property the desktop host needs: the same function, a different dependency
// set, the same wire format. It asserts the NDJSON contract a second host must
// reproduce — one JSON object per line, a `turn_meta` first frame,
// sequence-ordered events, exactly one terminal frame, and it last.

import { beforeEach, describe, expect, it } from "vitest";
import { SCHEMA_VERSION } from "@/harness/turn";
import { chat } from "@/host/routes/chat";
import { createFakeHost } from "./fakePorts";

function request(body: unknown): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function parseFrames(raw: string): Array<Record<string, unknown>> {
  // Every frame is exactly one line: a frame that buffered two events would
  // fail JSON.parse here rather than silently pass.
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  // The route logs nothing on the happy path with fake ports; keep failures
  // readable if that ever changes.
});

describe("host chat route on fake ports (no Next runtime)", () => {
  it("streams NDJSON: turn_meta first, ordered events, exactly one terminal last", async () => {
    const host = createFakeHost();

    const response = await chat(
      request({ message: "how much protein is in an egg?" }),
      host.ports,
    );

    expect(host.calls.resolveSession).toHaveLength(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/x-ndjson");
    expect(response.headers.get("Cache-Control")).toBe("no-cache, no-store");

    const frames = parseFrames(await response.text());

    // The page learns which turn it is watching from the very first frame, so a
    // refresh mid-turn can resume by replaying `/api/turns/:id/events`.
    expect(frames[0]).toMatchObject({
      type: "turn_meta",
      schema: SCHEMA_VERSION,
    });
    expect(typeof frames[0]!.turnId).toBe("string");

    const terminals = frames.filter((frame) => frame.type === "terminal");
    expect(terminals).toHaveLength(1);
    expect(frames.at(-1)!.type).toBe("terminal");

    const events = frames.slice(1, -1);
    expect(events.length).toBeGreaterThan(0);
    // One event per frame, in the order the turn produced them, starting at 0.
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
    // The model run actually happened, through the injected adapter.
    expect(host.calls.modelRequests.length).toBeGreaterThan(0);
    // And every event reached the injected trace store, not a database.
    expect(host.trace.events.length).toBeGreaterThan(0);
    expect(host.trace.events.map((event) => event.seq)).toEqual(
      events.map((_, index) => index),
    );
  });

  it("keeps error statuses host-level: 401 without a session, before any model call", async () => {
    const host = createFakeHost({ session: null });

    const response = await chat(request({ message: "hi" }), host.ports);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(host.calls.modelRequests).toHaveLength(0);
  });

  it("rejects a malformed body with the same 400 body as the adapter served", async () => {
    const host = createFakeHost();

    const response = await chat(request("{not json"), host.ports);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body" });
  });
});
