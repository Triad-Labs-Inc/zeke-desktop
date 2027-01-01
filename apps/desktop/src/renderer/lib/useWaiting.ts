import { useCallback, useRef, useState } from "react";

/** `slow` once it takes longer than anyone should be held for. */
export type Waiting = "saving" | "slow" | null;

/** Main has no limit of its own: the keychain can wait for the person, and the disk for itself. */
const patienceMs = 5_000;

/** What a window or page that waits for main may hold, and for how long. */
export function useWaiting() {
  const [waiting, setWaiting] = useState<Waiting>(null);
  // Two presses can come before anything is drawn.
  const now = useRef<Waiting>(null);
  const during = useCallback(async <Value>(work: Promise<Value>): Promise<Value> => {
    const show = (next: Waiting) => {
      now.current = next;
      setWaiting(next);
    };
    show("saving");
    const timer = window.setTimeout(() => show("slow"), patienceMs);
    try {
      return await work;
    } finally {
      window.clearTimeout(timer);
      show(null);
    }
  }, []);
  return { waiting, now, during };
}
