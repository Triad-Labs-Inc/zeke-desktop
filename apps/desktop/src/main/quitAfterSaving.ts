/**
 * Holds a quit until the app's last writes finish, without Electron;
 * `index.ts` wires it to `before-quit`. Electron does not wait for work a
 * `before-quit` listener starts, so the first quit is put off while
 * `save` runs, then asked for again. The quit that follows passes, and a
 * later one (should that quit have been cancelled) saves again. With
 * nothing to save (`needsSave`), a quit is never held.
 *
 * `save` gets at most `withinMillis`: a stuck disk or lock never keeps
 * the app from quitting. Its failure quits all the same.
 *
 * The quit is asked for again on a later task, never in a microtask: a
 * quit Electron starts itself (SIGTERM, ⌘Q, the Dock's Quit) runs this
 * listener from native code, and microtasks run before Electron is done
 * with that first, cancelled quit. A quit asked for then is overwritten
 * by the cancellation: the window closes, but the app keeps running.
 */

/** The part of Electron's `before-quit` event this needs. */
interface QuitEvent {
  preventDefault(): void;
}

export const makeQuitAfterSaving = (options: {
  /** Whether anything waits to be written; read at the quit. */
  readonly needsSave: () => boolean;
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
    if (phase === "idle" && !options.needsSave()) {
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
      setTimeout(() => {
        phase = "saved";
        options.quit();
      }, 0);
    });
  };
};
