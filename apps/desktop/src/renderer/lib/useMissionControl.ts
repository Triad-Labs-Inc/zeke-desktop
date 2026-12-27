import { useEffect, useState } from "react";

/**
 * Whether Mission Control is open over the window, as the main process
 * sees it. A key or a press reaches the page only once it is closed, so
 * either ends it here too, should macOS ever fail to say so.
 */
export function useMissionControl(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => window.zeke.onMissionControlChanged(setOpen), []);
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setOpen(false);
    window.addEventListener("keydown", close, true);
    window.addEventListener("pointerdown", close, true);
    return () => {
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("pointerdown", close, true);
    };
  }, [open]);
  return open;
}
