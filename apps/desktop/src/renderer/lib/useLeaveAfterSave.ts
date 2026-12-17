import { useCallback, useRef, useState } from "react";
import type { SlidesSession } from "./slidesSession.ts";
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

/**
 * Leaving an editor saves what is pending first. If a change cannot be saved,
 * the person is asked, since leaving would lose it with no editor left to say
 * so. One leave runs at a time, and none acts once the editor is gone: the
 * host may have opened another file by then.
 */
export const useLeaveAfterSave = (session: SlidesSession): LeaveAfterSave => {
  const mounted = useMounted();
  const leavingRef = useRef(false);
  const [leaving, setLeaving] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);

  const leave = useCallback(
    (run: () => void) => {
      if (leavingRef.current) {
        return;
      }
      leavingRef.current = true;
      setLeaving(true);
      void session.whenSaved().then((saved) => {
        leavingRef.current = false;
        if (!mounted.current) {
          return;
        }
        setLeaving(false);
        if (saved) {
          run();
        } else {
          setPendingLeave(() => run);
        }
      });
    },
    [mounted, session],
  );

  const confirmLeave = useCallback(() => {
    const run = pendingLeave;
    setPendingLeave(null);
    run?.();
  }, [pendingLeave]);

  const cancelLeave = useCallback(() => setPendingLeave(null), []);

  return { leave, leaving, asking: pendingLeave !== null, confirmLeave, cancelLeave };
};
