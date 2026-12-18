import { useCallback, useRef, useState } from "react";
import { useMounted } from "./useMounted.ts";

export interface LeaveAfterSave {
  /** Saves what is pending, then runs `run`; asks first if a change cannot be saved. */
  readonly leave: (run: () => void) => void;
  /** True while a leave waits for its save. */
  readonly leaving: boolean;
  /** True while the person is asked whether to leave without saving. */
  readonly asking: boolean;
  readonly confirmLeave: () => void;
  readonly cancelLeave: () => void;
}

type LeaveState =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "asking"; readonly run: () => void };

const idle: LeaveState = { kind: "idle" };

/**
 * Leaving an editor saves what is pending first. If a change cannot be saved,
 * the person is asked, since leaving would lose it with no editor left to say
 * so. One leave runs at a time, and none acts once the editor is gone: the
 * host may have opened another file by then.
 */
export const useLeaveAfterSave = (whenSaved: () => Promise<boolean>): LeaveAfterSave => {
  const mounted = useMounted();
  // The ref is the source of truth, so a second click before React re-renders
  // already sees "saving"; the state only drives what is shown.
  const current = useRef<LeaveState>(idle);
  const [state, setState] = useState<LeaveState>(idle);
  const moveTo = useCallback((next: LeaveState) => {
    current.current = next;
    setState(next);
  }, []);

  const leave = useCallback(
    (run: () => void) => {
      if (current.current.kind !== "idle") {
        return;
      }
      moveTo({ kind: "saving" });
      // A failed wait counts as not saved, so the person is asked.
      void whenSaved()
        .catch(() => false)
        .then((saved) => {
          if (!mounted.current) {
            return;
          }
          if (saved) {
            moveTo(idle);
            run();
          } else {
            moveTo({ kind: "asking", run });
          }
        });
    },
    [mounted, moveTo, whenSaved],
  );

  const confirmLeave = useCallback(() => {
    const leaving = current.current;
    if (leaving.kind === "asking") {
      moveTo(idle);
      leaving.run();
    }
  }, [moveTo]);

  const cancelLeave = useCallback(() => moveTo(idle), [moveTo]);

  return {
    leave,
    leaving: state.kind === "saving",
    asking: state.kind === "asking",
    confirmLeave,
    cancelLeave,
  };
};
