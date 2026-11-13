// D10a: `src/host` stays runtime-neutral, and the cloud implementation is
// quarantined in exactly one file.
//
// The point of `src/host` is that two hosts (Next on Vercel, Electron on
// Windows) execute the same functions. A `next/server` or `@vercel/functions`
// import would re-couple the shared layer to one of them; an electron import
// would drag the desktop process into the web build. Supabase is allowed only in
// `cloudPorts.ts`: every other file must reach IO through `ports.ts`, or the
// desktop host cannot replace it.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CLOUD_PORTS = join("src", "host", "cloudPorts.ts");

function hostSources(): string[] {
  const root = "src/host";
  return readdirSync(root, { recursive: true, encoding: "utf-8" })
    .filter((entry) => entry.endsWith(".ts"))
    .map((entry) => join(root, entry));
}

function read(file: string): string {
  return readFileSync(file, "utf-8");
}

describe("src/host is host-neutral", () => {
  it("has the five extracted routes", () => {
    const files = hostSources();
    for (const route of ["chat", "today", "profile", "customMeal", "turnEvents"]) {
      expect(files).toContain(join("src", "host", "routes", `${route}.ts`));
    }
  });

  it("imports neither Next nor Vercel runtime modules", () => {
    for (const file of hostSources()) {
      const source = read(file);
      expect(source, file).not.toMatch(/from\s+["']next(\/|["'])/);
      expect(source, file).not.toMatch(/@vercel\/functions/);
      expect(source, file).not.toMatch(/from\s+["']electron["']/);
    }
  });

  it("does not export Next route configuration of its own", () => {
    for (const file of hostSources()) {
      const source = read(file);
      expect(source, file).not.toContain("export const runtime");
      expect(source, file).not.toContain("export const dynamic");
    }
  });

  it("keeps Supabase out of every file except cloudPorts.ts", () => {
    const withSupabase = hostSources().filter((file) => {
      const source = read(file);
      return (
        /from\s+["']@supabase\/supabase-js["']/.test(source) ||
        /from\s+["']@\/lib\/supabase["']/.test(source) ||
        /\bcreateClient\s*\(/.test(source)
      );
    });

    // Route files hold no client at all; ports.ts holds types only; cloudPorts
    // is the single composition file that is allowed to know the cloud exists.
    expect(withSupabase).toEqual([CLOUD_PORTS]);
    expect(read(CLOUD_PORTS)).toContain('from "@/lib/supabase"');
  });

  it("keeps the routes free of direct store imports", () => {
    for (const file of hostSources().filter((entry) => entry.includes(`${join("src", "host", "routes")}`))) {
      const source = read(file);
      // A route may import pure helpers (parsers, NDJSON framing, quota math),
      // but not a store implementation: those arrive through ScopedPorts.
      // Type-only imports are fine (they erase at compile time).
      expect(source, file).not.toMatch(/import\s+(?!type\b)[^;]*from\s+["']@\/lib\/(supabase|proposalStore|mealLogStore|sqlQueryRunner|dailyUsage|memoryStore|drugInteractions|userSafetyContext)["']/);
      expect(source, file).not.toMatch(/import\s+(?!type\b)[^;]*from\s+["']@\/harness\/supabaseTraceStore["']/);
      expect(source, file).not.toMatch(/import\s+(?!type\b)[^;]*from\s+["']@\/evidence\/(registry|retrieval|embedding)["']/);
    }
  });

  it("exposes the handlers as plain functions, not Next handlers", async () => {
    const chatRoute = await import("@/host/routes/chat");
    const todayRoute = await import("@/host/routes/today");
    const profileRoute = await import("@/host/routes/profile");
    const customMealRoute = await import("@/host/routes/customMeal");
    const turnEventsRoute = await import("@/host/routes/turnEvents");

    expect(typeof chatRoute.chat).toBe("function");
    expect(typeof todayRoute.today).toBe("function");
    expect(typeof profileRoute.getProfile).toBe("function");
    expect(typeof profileRoute.updateProfile).toBe("function");
    expect(typeof customMealRoute.customMeal).toBe("function");
    expect(typeof turnEventsRoute.turnEvents).toBe("function");

    // Next conventions are not part of the host contract.
    expect("runtime" in chatRoute).toBe(false);
    expect("dynamic" in chatRoute).toBe(false);
  });
});
