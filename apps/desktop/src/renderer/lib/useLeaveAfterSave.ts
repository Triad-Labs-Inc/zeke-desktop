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

/**
 * Leaving an editor saves what is pending first. If a change cannot be saved,
 * the person is asked, since leaving would lose it with no editor left to say
 * so. One leave runs at a time, and none acts once the editor is gone: the
 * host may have opened another file by then.
 */
export const useLeaveAfterSave = (whenSaved: () => Promise<boolean>): LeaveAfterSave => {
  const mounted = useMounted();
  // Blocks a second leave at once, before React has re-rendered with "saving".
  const busy = useRef(false);
  const [state, setState] = useState<LeaveState>({ kind: "idle" });

  const leave = useCallback(
    (run: () => void) => {
      if (busy.current) {
        return;
      }
      busy.current = true;
      setState({ kind: "saving" });
      void whenSaved().then((saved) => {
        if (!mounted.current) {
          return;
        }
        if (saved) {
          busy.current = false;
          setState({ kind: "idle" });
          run();
        } else {
          setState({ kind: "asking", run });
        }
      });
    },
    [mounted, whenSaved],
  );

  const confirmLeave = useCallback(() => {
    if (state.kind === "asking") {
      busy.current = false;
      setState({ kind: "idle" });
      state.run();
    }
  }, [state]);

  const cancelLeave = useCallback(() => {
    busy.current = false;
    setState({ kind: "idle" });
  }, []);

  return {
    leave,
    leaving: state.kind === "saving",
    asking: state.kind === "asking",
    confirmLeave,
    cancelLeave,
  };
};
