import { describe, expect, it } from "vitest";
import { closeAfterBackground, createBackgroundQueue } from "@/host/background";

describe("background work", () => {
  it("does not close the database until scheduled work has settled", async () => {
    const errors: unknown[] = [];
    const queue = createBackgroundQueue((error) => errors.push(error));
    let stage = "idle";
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    queue.schedule(
      (async () => {
        stage = "running";
        await gate;
        stage = "done";
      })(),
    );
    let closed = false;
    const closing = closeAfterBackground(
      () => queue.whenIdle(),
      async () => {
        closed = true;
      },
    );
    await Promise.resolve();
    expect(stage).toBe("running");
    expect(closed).toBe(false);
    release();
    await closing;
    expect(stage).toBe("done");
    expect(closed).toBe(true);
    expect(errors).toEqual([]);
  });

  it("settles when the background work rejects", async () => {
    const errors: unknown[] = [];
    const queue = createBackgroundQueue((error) => errors.push(error));
    queue.schedule(Promise.reject(new Error("PGlite is closed")));
    await queue.whenIdle();
    expect(errors.map((error) => (error instanceof Error ? error.message : String(error)))).toEqual([
      "PGlite is closed",
    ]);
  });
});
