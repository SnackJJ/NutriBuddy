// D10a: the routes execute on injected host ports.
//
// Each case builds a `createFakeHost()` — a complete HostPorts implementation
// with no Supabase, no client, no environment — and drives a route through it.
// If a route still reached for the cloud implementation, these tests would fail
// because the fake would never be called (or the import would hit an unmocked
// module and blow up). Together with `boundaries.test.ts`, this is the proof
// that a second host only has to implement `src/host/ports.ts`.

import { describe, expect, it, vi } from "vitest";
import { chat } from "@/host/routes/chat";
import { today } from "@/host/routes/today";
import { getProfile, updateProfile } from "@/host/routes/profile";
import { todayDateString } from "@/lib/todayTotals";
import { createFakeHost, dailyTotalsObservation, fakeProfile } from "./fakePorts";

function post(body: unknown): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function bareRequest(url: string): Request {
  return new Request(url);
}

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("chat route on injected ports", () => {
  it("completes a turn with the injected adapter and trace store", async () => {
    const host = createFakeHost();

    const response = await chat(post({ message: "how much protein is in an egg?" }), host.ports);
    const frames = (await response.text())
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(response.status).toBe(200);
    expect(frames.at(-1)!.type).toBe("terminal");
    expect(host.calls.modelRequests.length).toBeGreaterThan(0);
    expect(host.trace.events.length).toBeGreaterThan(0);
  });

  it("reads the quota limits from the host, before the adapter is built", async () => {
    const host = createFakeHost({
      quotaLimits: { dailyTurns: 0, dailyCostUsd: 1, maxTurnCostUsd: 0.5 },
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await chat(post({ message: "hi" }), host.ports);

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      error: "quota_exceeded",
      scope: "daily_turns",
      limit: 0,
    });
    // A refusal happens before any port that could spend money exists.
    expect(host.calls.modelRequests).toHaveLength(0);
    expect(host.trace.events).toHaveLength(0);
    // The refusal log is a route concern, still emitted through the same port.
    expect(warn.mock.calls.some((call) => String(call[0]).startsWith("[quota] "))).toBe(true);
    warn.mockRestore();
  });
});

describe("today route on injected ports", () => {
  it("answers with the totals and targets the injected stores return", async () => {
    const host = createFakeHost({
      dailyTotals: dailyTotalsObservation({
        total_kcal: "450",
        total_protein_g: "30",
        total_fat_g: "10",
        total_carbs_g: "50",
        meal_count: "2",
      }),
      profile: fakeProfile({
        kcalTarget: 2000,
        proteinTargetG: 150,
        fatTargetG: 60,
        carbsTargetG: 250,
      }),
    });

    const response = await today(bareRequest("http://localhost/api/today"), host.ports);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      date: todayDateString(),
      consumed: { kcal: 450, proteinG: 30, fatG: 10, carbsG: 50 },
      targets: {
        kcalTarget: 2000,
        proteinTargetG: 150,
        fatTargetG: 60,
        carbsTargetG: 250,
      },
      remaining: { kcal: 1550, proteinG: 120, fatG: 50, carbsG: 200 },
      mealCount: 2,
    });
  });

  it("keeps the 401 before touching any scoped port", async () => {
    const host = createFakeHost({ session: null });

    const response = await today(bareRequest("http://localhost/api/today"), host.ports);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });
});

describe("profile route on injected ports", () => {
  it("GET and PUT run entirely against the injected profile store", async () => {
    const host = createFakeHost({
      profile: fakeProfile({ goalType: "weight_loss", kcalTarget: 1800 }),
    });

    const got = await getProfile(bareRequest("http://localhost/api/profile"), host.ports);
    expect(got.status).toBe(200);
    expect((await got.json()) as { profile: { goalType: string } }).toMatchObject({
      profile: { goalType: "weight_loss", kcalTarget: 1800 },
    });

    const put = await updateProfile(
      jsonRequest("http://localhost/api/profile", "PUT", {
        goalType: "maintain",
        // A client-asserted userId must not reach the store.
        userId: "someone-else",
      }),
      host.ports,
    );

    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({
      profile: { userId: "user-1", goalType: "maintain" },
    });
    expect(host.state.profile?.goalType).toBe("maintain");
  });

  it("PUT rejects an invalid patch with the same 400 as the cloud route", async () => {
    const host = createFakeHost();

    const response = await updateProfile(
      jsonRequest("http://localhost/api/profile", "PUT", { goalType: "not-a-goal" }),
      host.ports,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Validation failed" });
  });
});
