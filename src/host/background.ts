// Work the turn schedules after the terminal event, such as the memory curator.
// The route does not await it. The process that owns the database does, before
// close, so a write does not land on a closed PGlite.

export interface BackgroundQueue {
  schedule(work: Promise<void>): void;
  whenIdle(): Promise<void>;
}

export function createBackgroundQueue(onError: (error: unknown) => void): BackgroundQueue {
  const pending = new Set<Promise<void>>();
  return {
    schedule(work) {
      const tracked = work.then(
        () => undefined,
        (error: unknown) => {
          onError(error);
        },
      );
      pending.add(tracked);
      void tracked.finally(() => pending.delete(tracked));
    },
    async whenIdle() {
      while (pending.size > 0) {
        await Promise.all([...pending]);
      }
    },
  };
}

export async function closeAfterBackground(
  idle: () => Promise<void>,
  close: () => Promise<void>,
): Promise<void> {
  await idle();
  await close();
}
