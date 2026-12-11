/**
 * Holds a quit until the app's last writes finish, without Electron;
 * `index.ts` wires it to `before-quit`. Electron does not wait for work a
 * `before-quit` listener starts, so the first quit is put off while
 * `save` runs, then asked for again. The quit that follows passes, and a
 * later one (should that quit have been cancelled) saves again.
 *
 * `save` gets at most `withinMillis`: a stuck disk or lock never keeps
 * the app from quitting. Its failure quits all the same.
 */

/** The part of Electron's `before-quit` event this needs. */
interface QuitEvent {
  preventDefault(): void;
}

export const makeQuitAfterSaving = (options: {
  readonly save: () => Promise<void>;
  /** Asks for the quit again (`app.quit()`). */
  readonly quit: () => void;
  readonly withinMillis: number;
}) => {
  let phase: "idle" | "saving" | "saved" = "idle";
  return (event: QuitEvent) => {
    if (phase === "saved") {
      phase = "idle";
      return;
    }
    event.preventDefault();
    if (phase === "saving") {
      return;
    }
    phase = "saving";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.withinMillis);
    });
    const saved = Promise.resolve()
      .then(options.save)
      .catch(() => undefined);
    void Promise.race([saved, timeout]).then(() => {
      clearTimeout(timer);
      phase = "saved";
      options.quit();
    });
  };
};
