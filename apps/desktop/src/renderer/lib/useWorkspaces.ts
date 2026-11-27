import type { WorkspacesViewEncoded } from "@zeke/shared";
import { useCallback, useEffect, useRef, useState } from "react";

/** Shown when the main process does not answer at all. */
const noAnswer = "Zeke could not do that. Try again.";

export interface WorkspacesController {
  /** The main process's latest view; `undefined` until it first answers. */
  readonly view: WorkspacesViewEncoded | undefined;
  /** A problem reaching the main process, or the view's own notice. */
  readonly notice: string | null;
  /**
   * Runs one `window.zeke` workspace call and shows the view it answers
   * with. Resolves to `true` when the call finished without a problem, so
   * a dialog knows it can close. Returns the promise, so a Button stays
   * pending until it settles.
   */
  readonly act: (call: () => Promise<WorkspacesViewEncoded>) => Promise<boolean>;
}

/**
 * The workspaces from the main process, like `useAccounts`: it asks once,
 * then follows the views the main process pushes. A slow answer to a call
 * is shown only if no push arrived while the call was running, so it never
 * paints an older view over a newer push.
 */
export function useWorkspaces(): WorkspacesController {
  const [view, setView] = useState<WorkspacesViewEncoded>();
  const [failed, setFailed] = useState(false);
  const pushCount = useRef(0);

  useEffect(() => {
    let active = true;
    const stop = window.zeke.onWorkspacesChanged((next) => {
      pushCount.current += 1;
      setView(next);
      setFailed(false);
    });
    const pushesBefore = pushCount.current;
    window.zeke.getWorkspaces().then(
      (first) => {
        if (active && pushCount.current === pushesBefore) setView(first);
      },
      (error: unknown) => {
        console.error("Could not get the workspaces", error);
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      stop();
    };
  }, []);

  const act = useCallback(async (call: () => Promise<WorkspacesViewEncoded>) => {
    const pushesBefore = pushCount.current;
    try {
      const next = await call();
      if (pushCount.current === pushesBefore) setView(next);
      setFailed(false);
      return next.notice === null;
    } catch (error) {
      console.error("A workspace action failed", error);
      setFailed(true);
      return false;
    }
  }, []);

  return { view, notice: failed ? noAnswer : (view?.notice ?? null), act };
}
