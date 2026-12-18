import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Asking the title bar's ⌘T switcher to open from elsewhere in the window
 * (the Docs sidebar's "Search docs"), without passing its state around:
 * the title bar listens ({@link useQuickSwitcherRequests}), anyone asks.
 */

const listeners = new Set<() => void>();

/** Opens the quick switcher, as ⌘T does. */
export function requestQuickSwitcher() {
  for (const listener of listeners) {
    listener();
  }
}

/** Runs `open` whenever something asks for the quick switcher. */
export function useQuickSwitcherRequests(open: () => void) {
  const latest = useRef(open);
  useLayoutEffect(() => {
    latest.current = open;
  });
  useEffect(() => {
    const listener = () => latest.current();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
}
