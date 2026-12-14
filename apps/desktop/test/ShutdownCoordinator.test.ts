import { assert, describe, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vitest";
import { closeActionFor, quitsWhenLastWindowCloses } from "../src/main/macOptions/windowClosing.ts";
import { makeShutdownCoordinator } from "../src/main/studio/ShutdownCoordinator.ts";
import { membershipStatusOf, type WorkspaceLists } from "../src/main/workspaces/workspaceLists.ts";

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

    // If updater.install fails later, resetAfterFailedUpdate ensures the next ⌘Q still confirms & flushes.
    coordinator.resetAfterFailedUpdate();
    allowUpdate = false;
    const nextQuit = makeQuitEvent();
    coordinator.onBeforeQuit(nextQuit);
    assert.isTrue(nextQuit.prevented);
    await vi.runAllTimersAsync();
    assert.isFalse(coordinator.isQuitting());
  });

  it("proceeds to quit after withinMillis even if a shutdown step hangs, and sets quitting on ready_to_quit", async () => {
    let quits = 0;
    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => true,
      confirmActiveRuns: async () => true,
      saveDocSync: () => new Promise<void>(() => {}),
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

    // After prepareForUpdateInstall reaches ready_to_quit, onBeforeQuit must set quitting = true
    // so macOS window-close never hides the window instead of closing it.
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
});

describe("Window closing with active Studio runs", () => {
  it("hides the window on macOS while Studio runs are active even when keepRunning is off, without trapping non-macOS", () => {
    assert.strictEqual(
      closeActionFor({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        quitting: false,
        installingUpdate: false,
      }),
      "hide",
    );
    assert.isFalse(
      quitsWhenLastWindowCloses({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        installingUpdate: false,
      }),
    );
    assert.strictEqual(
      closeActionFor({
        onMac: false,
        keepRunning: false,
        hasActiveRuns: true,
        quitting: false,
        installingUpdate: false,
      }),
      "close",
    );
  });

  it("still closes when quitting or installing an update", () => {
    assert.strictEqual(
      closeActionFor({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        quitting: true,
        installingUpdate: false,
      }),
      "close",
    );
    assert.strictEqual(
      closeActionFor({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        quitting: false,
        installingUpdate: true,
      }),
      "close",
    );
  });
});

describe("Workspaces.membershipStatusOf (main-only background authorization)", () => {
  it("distinguishes confirmed, unknown, and revoked independently of the active UI account", () => {
    const lists: WorkspaceLists = {
      lastLoad: 2,
      byAccount: new Map([
        [
          "acct-bg",
          {
            status: "loaded",
            workspaces: [{ id: "ws-bg", name: "Background", role: "member" }],
            everLoaded: true,
            session: "tok-bg",
            load: undefined,
            refusedToken: undefined,
          },
        ],
        [
          "acct-loading",
          {
            status: "loading",
            workspaces: [],
            everLoaded: false,
            session: "tok-loading",
            load: 2,
            refusedToken: undefined,
          },
        ],
        [
          "acct-unreachable-after-load",
          {
            status: "unreachable",
            workspaces: [{ id: "ws-kept", name: "Kept", role: "member" }],
            everLoaded: true,
            session: "tok-ok",
            load: undefined,
            refusedToken: undefined,
          },
        ],
        [
          "acct-refused",
          {
            status: "loaded",
            workspaces: [{ id: "ws-stale", name: "Stale", role: "member" }],
            everLoaded: true,
            session: "tok-401",
            load: undefined,
            refusedToken: "tok-401",
          },
        ],
      ]),
    };

    assert.strictEqual(membershipStatusOf(lists, "acct-bg", "ws-bg"), "confirmed");
    assert.strictEqual(membershipStatusOf(lists, "acct-bg", "ws-removed"), "revoked");
    assert.strictEqual(membershipStatusOf(lists, "acct-loading", "ws-any"), "unknown");
    assert.strictEqual(membershipStatusOf(lists, "acct-signed-out", "ws-any"), "revoked");
    // Revoked stays revoked even when a later refresh fails with network unreachable.
    assert.strictEqual(
      membershipStatusOf(lists, "acct-unreachable-after-load", "ws-gone"),
      "revoked",
    );
    // A 401-refused token never returns confirmed.
    assert.strictEqual(membershipStatusOf(lists, "acct-refused", "ws-stale"), "unknown");
  });
});
