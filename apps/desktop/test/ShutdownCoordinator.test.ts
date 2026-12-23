import { assert, describe, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vitest";
import { makeShutdownCoordinator } from "../src/main/studio/ShutdownCoordinator.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const makeQuitEvent = () => {
  const event = { prevented: false, preventDefault: () => (event.prevented = true) };
  return event;
};

describe("ShutdownCoordinator", () => {
  it("keeps quitting = false when user cancels quit confirmation with active runs", async () => {
    const quittingStates: Array<boolean> = [];
    let runnerShutdowns = 0;
    let docSaves = 0;
    let walCheckpoints = 0;
    let quits = 0;

    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 2,
      needsDocSave: () => true,
      confirmActiveRuns: async () => false,
      saveDocSync: async () => {
        docSaves += 1;
      },
      shutdownRunner: async () => {
        runnerShutdowns += 1;
      },
      checkpointStudio: async () => {
        walCheckpoints += 1;
      },
      quit: () => {
        quits += 1;
      },
      onQuittingChanged: (next) => quittingStates.push(next),
      withinMillis: 3_000,
    });

    const first = makeQuitEvent();
    coordinator.onBeforeQuit(first);
    assert.isTrue(first.prevented);
    await vi.runAllTimersAsync();

    // Cancelled quit NEVER leaves `quitting = true` and runs zero teardown.
    assert.isFalse(coordinator.isQuitting());
    assert.deepStrictEqual(quittingStates, [false]);
    assert.strictEqual(runnerShutdowns, 0);
    assert.strictEqual(docSaves, 0);
    assert.strictEqual(walCheckpoints, 0);
    assert.strictEqual(quits, 0);
  });

  it("flushes DocSync, shuts down Runner, checkpoints Studio WAL, and re-quits on a macrotask when confirmed", async () => {
    const order: Array<string> = [];
    let quits = 0;

    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 1,
      needsDocSave: () => true,
      confirmActiveRuns: async (count, intent) => {
        order.push(`confirm:${count}:${intent}`);
        return true;
      },
      saveDocSync: async () => {
        order.push("docSync");
      },
      shutdownRunner: async () => {
        order.push("runner");
      },
      checkpointStudio: async () => {
        order.push("wal");
      },
      quit: () => {
        quits += 1;
      },
      onQuittingChanged: (next) => order.push(`quitting:${String(next)}`),
      withinMillis: 3_000,
    });

    const event = makeQuitEvent();
    coordinator.onBeforeQuit(event);
    assert.isTrue(event.prevented);

    // Must NOT re-quit in a microtask (preserves `quitAfterSaving.ts` invariant).
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
    assert.strictEqual(quits, 0);

    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(quits, 1);
    assert.isTrue(coordinator.isQuitting());
    assert.strictEqual(order[0], "confirm:1:quit");
    assert.strictEqual(order[1], "quitting:true");
    assert.isTrue(order.includes("docSync"));
    assert.isTrue(order.includes("runner"));
    // WAL checkpoint runs AFTER runner shutdown and doc save.
    assert.strictEqual(order.at(-1), "wal");

    // Re-triggered before-quit passes cleanly without preventing default.
    const followUp = makeQuitEvent();
    coordinator.onBeforeQuit(followUp);
    assert.isFalse(followUp.prevented);
  });

  it("gates update install through the same active-run confirmation and barrier", async () => {
    let allowUpdate = false;
    let runnerShutdowns = 0;
    let walCheckpoints = 0;

    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 1,
      needsDocSave: () => false,
      confirmActiveRuns: async (_count, intent) => {
        assert.strictEqual(intent, "update");
        return allowUpdate;
      },
      saveDocSync: async () => {},
      shutdownRunner: async () => {
        runnerShutdowns += 1;
      },
      checkpointStudio: async () => {
        walCheckpoints += 1;
      },
      quit: () => {},
      onQuittingChanged: () => {},
      withinMillis: 3_000,
    });

    const cancelled = await coordinator.prepareForUpdateInstall();
    assert.strictEqual(cancelled, "cancelled");
    assert.strictEqual(runnerShutdowns, 0);
    assert.strictEqual(walCheckpoints, 0);

    allowUpdate = true;
    const proceed = await coordinator.prepareForUpdateInstall();
    assert.strictEqual(proceed, "proceed");
    assert.strictEqual(runnerShutdowns, 1);
    assert.strictEqual(walCheckpoints, 1);
  });

  it("resets cleanly via resetAfterFailedUpdate so future quits still confirm and flush", async () => {
    let confirmCalls = 0;
    let runnerShutdowns = 0;
    let quits = 0;

    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 1,
      needsDocSave: () => false,
      confirmActiveRuns: async () => {
        confirmCalls += 1;
        return true;
      },
      saveDocSync: async () => {},
      shutdownRunner: async () => {
        runnerShutdowns += 1;
      },
      checkpointStudio: async () => {},
      quit: () => {
        quits += 1;
      },
      onQuittingChanged: () => {},
      withinMillis: 1_000,
    });

    assert.strictEqual(await coordinator.prepareForUpdateInstall(), "proceed");
    assert.strictEqual(confirmCalls, 1);
    assert.strictEqual(runnerShutdowns, 1);

    // Simulate Squirrel.Mac failing to install: app stays open.
    coordinator.resetAfterFailedUpdate();
    assert.isFalse(coordinator.isQuitting());

    // Subsequent quit must still preventDefault, confirm active runs, and run barrier.
    const quitEvent = makeQuitEvent();
    coordinator.onBeforeQuit(quitEvent);
    assert.isTrue(quitEvent.prevented);
    await vi.runAllTimersAsync();

    assert.strictEqual(confirmCalls, 2);
    assert.strictEqual(runnerShutdowns, 2);
    assert.strictEqual(quits, 1);
  });

  it("refuses update install once a quit has already been confirmed", async () => {
    let resolveBarrier: (() => void) | undefined;
    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => false,
      confirmActiveRuns: async () => true,
      saveDocSync: async () => {},
      shutdownRunner: () =>
        new Promise<void>((resolve) => {
          resolveBarrier = resolve;
        }),
      checkpointStudio: async () => {},
      quit: () => {},
      onQuittingChanged: () => {},
      withinMillis: 2_000,
    });

    const event = makeQuitEvent();
    coordinator.onBeforeQuit(event);
    assert.isTrue(event.prevented);
    assert.isTrue(coordinator.isQuitting());

    assert.strictEqual(await coordinator.prepareForUpdateInstall(), "cancelled");
    resolveBarrier?.();
    await vi.runAllTimersAsync();
  });

  it("proceeds after timeout fallback if shutdown barrier hangs", async () => {
    let quits = 0;

    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => false,
      confirmActiveRuns: async () => true,
      saveDocSync: async () => {},
      shutdownRunner: () => new Promise<void>(() => {}),
      checkpointStudio: async () => {},
      quit: () => {
        quits += 1;
      },
      onQuittingChanged: () => {},
      withinMillis: 500,
    });

    const first = makeQuitEvent();
    coordinator.onBeforeQuit(first);
    assert.isTrue(first.prevented);
    assert.strictEqual(quits, 0);

    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1);
    assert.strictEqual(quits, 1);
  });

  it("saves the open doc again once the windows have answered, for an edit they only sent then", async () => {
    const inMain: Array<string> = ["typed earlier"];
    const saves: Array<ReadonlyArray<string>> = [];
    const answer = Promise.withResolvers<void>();
    let quits = 0;
    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => true,
      confirmActiveRuns: async () => true,
      saveDocSync: async () => {
        saves.push([...inMain]);
      },
      saveStudioEditors: async () => {
        await answer.promise;
        inMain.push("still being typed");
      },
      shutdownRunner: async () => undefined,
      checkpointStudio: async () => undefined,
      quit: () => {
        quits += 1;
      },
      onQuittingChanged: () => undefined,
      withinMillis: 3_000,
    });

    coordinator.onBeforeQuit(makeQuitEvent());
    await vi.advanceTimersByTimeAsync(0);
    // What main already had never waits for a window that may hang.
    assert.deepStrictEqual(saves, [["typed earlier"]]);
    assert.strictEqual(quits, 0);

    answer.resolve();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepStrictEqual(saves.at(-1), ["typed earlier", "still being typed"]);
    assert.strictEqual(quits, 1);
  });

  it("sets quitting = true on before-quit after prepareForUpdateInstall reaches ready_to_quit", async () => {
    const updateCoord = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => false,
      confirmActiveRuns: async () => true,
      saveDocSync: async () => {},
      shutdownRunner: async () => {},
      checkpointStudio: async () => {},
      quit: () => {},
      onQuittingChanged: () => {},
      withinMillis: 500,
    });

    assert.strictEqual(await updateCoord.prepareForUpdateInstall(), "proceed");
    assert.isFalse(updateCoord.isQuitting());
    const afterUpdate = makeQuitEvent();
    updateCoord.onBeforeQuit(afterUpdate);
    assert.isFalse(afterUpdate.prevented);
    assert.isTrue(updateCoord.isQuitting());
  });

  it("cancels a concurrent prepareForUpdateInstall while shutting down", async () => {
    let resolveBarrier: (() => void) | undefined;
    let runnerShutdowns = 0;
    let walCheckpoints = 0;

    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => false,
      confirmActiveRuns: async () => true,
      saveDocSync: async () => {},
      shutdownRunner: () => {
        runnerShutdowns += 1;
        return new Promise<void>((resolve) => {
          resolveBarrier = resolve;
        });
      },
      checkpointStudio: async () => {
        walCheckpoints += 1;
      },
      quit: () => {},
      onQuittingChanged: () => {},
      withinMillis: 2_000,
    });

    const first = coordinator.prepareForUpdateInstall();
    const second = coordinator.prepareForUpdateInstall();
    assert.strictEqual(await second, "cancelled");

    resolveBarrier?.();
    assert.strictEqual(await first, "proceed");
    assert.strictEqual(runnerShutdowns, 1);
    assert.strictEqual(walCheckpoints, 1);
  });
});
