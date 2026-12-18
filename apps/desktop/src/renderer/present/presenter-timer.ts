import { useCallback, useEffect, useState } from "react";

const twoDigits = (value: number) => String(value).padStart(2, "0");

/** Minutes and seconds, as 04:12; past an hour, 1:04:12. */
export const formatPresenterTime = (elapsedMs: number): string => {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}:${twoDigits(minutes)}:${twoDigits(seconds)}`
    : `${twoDigits(minutes)}:${twoDigits(seconds)}`;
};

interface TimerState {
  /** Time counted before the last start, in milliseconds. */
  readonly counted: number;
  /** When it last started, or `null` while paused. */
  readonly since: number | null;
}

/** The presenter's timer: it starts with the presentation, and pauses, resumes and resets. */
export const usePresenterTimer = () => {
  const [state, setState] = useState<TimerState>(() => ({ counted: 0, since: Date.now() }));
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (state.since === null) {
      return undefined;
    }
    const tick = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(tick);
  }, [state.since]);

  const toggle = useCallback(() => {
    const at = Date.now();
    setNow(at);
    setState((prev) =>
      prev.since === null
        ? { counted: prev.counted, since: at }
        : { counted: prev.counted + (at - prev.since), since: null },
    );
  }, []);

  const reset = useCallback(() => {
    const at = Date.now();
    setNow(at);
    setState((prev) => ({ counted: 0, since: prev.since === null ? null : at }));
  }, []);

  return {
    elapsedMs: state.counted + (state.since === null ? 0 : Math.max(0, now - state.since)),
    running: state.since !== null,
    toggle,
    reset,
  };
};
