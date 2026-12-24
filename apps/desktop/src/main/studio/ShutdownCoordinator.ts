/**
 * Unified confirmation and shutdown barrier shared by app quit (`before-quit`)
 * and auto-update installation (`Updates.ts`).
 *
 * Key invariants:
 * - `quitting` is set to `true` ONLY after active-run confirmation passes
 *   (never stuck `true` when the user cancels a quit).
 * - Gates `Updates.install` through the exact same active-run confirmation and
 *   shutdown barrier as `before-quit`, and resets cleanly via
 *   `resetAfterFailedUpdate()` if Squirrel.Mac / `updater.install` fails so
 *   future quits still confirm and flush properly.
 * - Preserves `quitAfterSaving.ts`'s macrotask (`setTimeout(..., 0)`) re-quit
 *   invariant so SIGTERM / ⌘Q / Dock Quit always exit cleanly after saving.
 */

export type ShutdownIntent = "quit" | "update";

export interface BeforeQuitEventLike {
  preventDefault(): void;
}

export interface ShutdownCoordinatorOptions {
  /** Number of active nonterminal Studio runs right now. */
  readonly getActiveRunCount: () => number;
  /** Whether `DocSync` has unsent edits needing flush before exit. */
  readonly needsDocSave: () => boolean;
  /** Prompts the user when `activeRunCount > 0`. Returns `true` to proceed, `false` to cancel. */
  readonly confirmActiveRuns: (count: number, intent: ShutdownIntent) => Promise<boolean>;
  /** Flushes `DocSync` edits. */
  readonly saveDocSync: () => Promise<void>;
  /** Has the windows save their open Studio editors, within its own short bound. */
  readonly saveStudioEditors?: () => Promise<void>;
  /** Gracefully stops `RunnerSupervisor` and kills tracked child PGIDs. */
  readonly shutdownRunner: () => Promise<void>;
  /** Sends the diagnostics still in flight, within their own short bound (`Telemetry.flush`). */
  readonly flushTelemetry?: () => Promise<void>;
  /** Flushes Studio SQLite WAL files cleanly (`StudioStore.checkpointAll`). */
  readonly checkpointStudio: () => Promise<void>;
  /** Re-triggers `app.quit()` on a macrotask after barrier completion. */
  readonly quit: () => void;
  /** Called only when quit is confirmed (`true`) or cancelled/reset (`false`). */
  readonly onQuittingChanged: (quitting: boolean) => void;
  /** Maximum time to wait for the shutdown barrier before proceeding anyway. */
  readonly withinMillis: number;
}

export interface ShutdownCoordinator {
  readonly onBeforeQuit: (event: BeforeQuitEventLike) => void;
  readonly prepareForUpdateInstall: () => Promise<"proceed" | "cancelled">;
  /** Resets coordinator phase if `updater.install` fails and the app stays open. */
  readonly resetAfterFailedUpdate: () => void;
  readonly isQuitting: () => boolean;
}

export const makeShutdownCoordinator = (
  options: ShutdownCoordinatorOptions,
): ShutdownCoordinator => {
  let phase: "idle" | "confirming" | "shutting_down" | "ready_to_quit" = "idle";
  let confirmedQuitting = false;
  let barrierPromise: Promise<void> | undefined;

  const setQuitting = (next: boolean) => {
    confirmedQuitting = next;
    options.onQuittingChanged(next);
  };

  const runBarrierOnce = (): Promise<void> => {
    if (barrierPromise !== undefined) {
      return barrierPromise;
    }
    const work = (async () => {
      const steps: Array<Promise<void>> = [
        Promise.resolve()
          .then(options.shutdownRunner)
          .catch(() => undefined),
      ];
      const flushTelemetry = options.flushTelemetry;
      if (flushTelemetry !== undefined) {
        steps.push(
          Promise.resolve()
            .then(flushTelemetry)
            .catch(() => undefined),
        );
      }
      const saveDocs = async () => {
        try {
          if (options.needsDocSave()) await options.saveDocSync();
        } catch {
          // A doc that cannot be saved never holds the quit.
        }
      };
      // At once, so a page that hangs never costs the edits main already has.
      steps.push(saveDocs());
      const { saveStudioEditors } = options;
      if (saveStudioEditors !== undefined) {
        steps.push(
          Promise.resolve()
            .then(saveStudioEditors)
            .catch(() => undefined)
            // Again: a Space sheet's cell still being typed in reaches main only now.
            .then(saveDocs),
        );
      }
      await Promise.all(steps);
      await Promise.resolve()
        .then(options.checkpointStudio)
        .catch(() => undefined);
    })();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.withinMillis);
    });

    barrierPromise = Promise.race([work, timeout]).finally(() => {
      clearTimeout(timer);
    });
    return barrierPromise;
  };

  const beginShutdownAndQuit = () => {
    phase = "shutting_down";
    setQuitting(true);
    void runBarrierOnce().then(() => {
      // Re-quit on a macrotask (never a microtask) to match `quitAfterSaving.ts`.
      setTimeout(() => {
        barrierPromise = undefined;
        phase = "ready_to_quit";
        options.quit();
      }, 0);
    });
  };

  const onBeforeQuit = (event: BeforeQuitEventLike) => {
    if (phase === "ready_to_quit") {
      setQuitting(true);
      phase = "idle";
      barrierPromise = undefined;
      return;
    }

    const activeCount = options.getActiveRunCount();
    event.preventDefault();
    if (phase === "confirming" || phase === "shutting_down") {
      return;
    }

    if (activeCount > 0) {
      phase = "confirming";
      void Promise.resolve()
        .then(() => options.confirmActiveRuns(activeCount, "quit"))
        .catch(() => false)
        .then((confirmed) => {
          if (!confirmed) {
            phase = "idle";
            setQuitting(false);
            return;
          }
          beginShutdownAndQuit();
        });
      return;
    }

    beginShutdownAndQuit();
  };

  const prepareForUpdateInstall = async (): Promise<"proceed" | "cancelled"> => {
    // Never race an already-confirmed quit with Squirrel.Mac's `quitAndInstall`.
    if (confirmedQuitting) {
      return "cancelled";
    }
    if (phase === "ready_to_quit") {
      return "proceed";
    }
    if (phase === "confirming" || phase === "shutting_down") {
      return "cancelled";
    }

    const activeCount = options.getActiveRunCount();
    if (activeCount > 0) {
      phase = "confirming";
      let confirmed = false;
      try {
        confirmed = await options.confirmActiveRuns(activeCount, "update");
      } catch {
        confirmed = false;
      }
      if (!confirmed || confirmedQuitting) {
        if (!confirmedQuitting) {
          phase = "idle";
          setQuitting(false);
        }
        return "cancelled";
      }
    }

    phase = "shutting_down";
    await runBarrierOnce();
    barrierPromise = undefined;
    phase = "ready_to_quit";
    return "proceed";
  };

  const resetAfterFailedUpdate = () => {
    if (!confirmedQuitting) {
      barrierPromise = undefined;
      phase = "idle";
    }
  };

  return {
    onBeforeQuit,
    prepareForUpdateInstall,
    resetAfterFailedUpdate,
    isQuitting: () => confirmedQuitting,
  };
};
