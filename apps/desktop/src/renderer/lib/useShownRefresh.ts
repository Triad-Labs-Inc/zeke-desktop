import { useEffect } from "react";

const refreshEveryMs = 15_000;

/** Calls `refresh` when the window gets the focus, and every 15 seconds while it is shown. */
export function useShownRefresh(refresh: () => unknown): void {
  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        void refresh();
      }
    }, refreshEveryMs);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [refresh]);
}
