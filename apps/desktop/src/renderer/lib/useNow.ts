import { useEffect, useState } from "react";

/**
 * The time now, in epoch milliseconds, read again every `intervalMs`, so
 * words such as "2 minutes ago" stay true while they are on screen. The
 * timer stops when the component unmounts.
 */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
