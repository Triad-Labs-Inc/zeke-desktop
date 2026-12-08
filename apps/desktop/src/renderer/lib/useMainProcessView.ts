import { useCallback, useEffect, useRef, useState } from "react";

/** Shown when the main process does not answer at all. */
const noAnswer = "Zeke could not do that. Try again.";

export interface MainProcessView<View> {
  /** The main process's latest view; `undefined` until it first answers. */
  readonly view: View | undefined;
  /** A problem reaching the main process, or the view's own notice. */
  readonly notice: string | null;
  /**
   * Runs one `window.zeke` call and shows the view it answers with.
   * Resolves to that view, or to `undefined` when the main process did not
   * answer. Returns the promise, so a Button stays pending until it settles.
   */
  readonly act: (call: () => Promise<View>) => Promise<View | undefined>;
  /**
   * Asks for the view again, quietly, for something the person did not
   * do (the window getting focus): an answer is shown like `act`'s, and a
   * failure changes nothing on screen, since there is nothing to try again.
   */
  readonly refresh: () => Promise<void>;
}

/**
 * A view the main process keeps, such as the accounts or the workspaces.
 * It asks once with `get`, then follows the views the main process pushes
 * through `onChanged`, so a change made elsewhere (a sign-in that finishes
 * in the browser) shows up without polling.
 *
 * A pushed view is always the newest. An answer to a call was made when
 * the call finished in the main process, so it is shown only if no push
 * arrived while the call was running; otherwise a slow answer could paint
 * an older view over a newer push.
 *
 * `get` and `onChanged` must keep their identity between renders; pass
 * functions declared outside the component.
 */
// `_tag` keeps the constraint from being a weak type (all optional), which
// a view without a notice, such as the release notes', would not satisfy.
export function useMainProcessView<
  View extends { readonly _tag: string; readonly notice?: string | null },
>(
  name: string,
  get: () => Promise<View>,
  onChanged: (listener: (view: View) => void) => () => void,
): MainProcessView<View> {
  const [view, setView] = useState<View>();
  const [failed, setFailed] = useState(false);
  const pushCount = useRef(0);

  useEffect(() => {
    let active = true;
    const stop = onChanged((next) => {
      pushCount.current += 1;
      setView(next);
      setFailed(false);
    });
    const pushesBefore = pushCount.current;
    get().then(
      (first) => {
        if (active && pushCount.current === pushesBefore) setView(first);
      },
      (error: unknown) => {
        console.error(`Could not get the ${name}`, error);
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      stop();
    };
  }, [name, get, onChanged]);

  const act = useCallback(
    async (call: () => Promise<View>) => {
      const pushesBefore = pushCount.current;
      try {
        const next = await call();
        if (pushCount.current === pushesBefore) {
          setView(next);
          // An answer: whatever call failed before, the screen is current again.
          setFailed(false);
        }
        setFailed(false);
        return next;
      } catch (error) {
        console.error(`A call about the ${name} failed`, error);
        setFailed(true);
        return undefined;
      }
    },
    [name],
  );

  const refresh = useCallback(async () => {
    const pushesBefore = pushCount.current;
    try {
      const next = await get();
      if (pushCount.current === pushesBefore) {
        setView(next);
        // An answer: whatever call failed before, the screen is current again.
        setFailed(false);
      }
    } catch (error) {
      console.error(`Could not get the ${name} again`, error);
    }
  }, [name, get]);

  return { view, notice: failed ? noAnswer : (view?.notice ?? null), act, refresh };
}

export interface MainProcessActions<View> {
  /** The main process's latest view; `undefined` until it first answers. */
  readonly view: View | undefined;
  /** A problem reaching the main process, or the view's own notice. */
  readonly notice: string | null;
  /**
   * Runs one `window.zeke` call and shows the view it answers with.
   * Resolves to `true` when the call finished without a problem (the main
   * process answered, with no notice), so a dialog knows it can close.
   * Returns the promise, so a Button stays pending until it settles.
   */
  readonly act: (call: () => Promise<View>) => Promise<boolean>;
  /**
   * Like {@link act}, resolving to the answered view (or `undefined` when
   * the main process did not answer) for callers that inspect the answer.
   */
  readonly actView: (call: () => Promise<View>) => Promise<View | undefined>;
}

/**
 * {@link useMainProcessView} for a view whose actions a dialog waits on,
 * such as the workspaces or the members.
 */
export function useMainProcessActions<
  View extends { readonly _tag: string; readonly notice: string | null },
>(
  name: string,
  get: () => Promise<View>,
  onChanged: (listener: (view: View) => void) => () => void,
): MainProcessActions<View> {
  const { view, notice, act } = useMainProcessView(name, get, onChanged);
  const actAndReport = useCallback(
    async (call: () => Promise<View>) => {
      const next = await act(call);
      return next !== undefined && next.notice === null;
    },
    [act],
  );
  return { view, notice, act: actAndReport, actView: act };
}
