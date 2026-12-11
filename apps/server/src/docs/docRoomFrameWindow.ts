/** A connection's frames are counted in fixed windows this long, so a flood closes it. */
export const frameWindowMs = 5_000;

/** The frames one connection sent in its current window. */
export interface FrameWindow {
  startedAt: number;
  count: number;
}

/** Counts one frame of `connectionId` in `counts`; whether it is within `max`. */
export const admitFrame = (
  counts: Map<string, FrameWindow>,
  max: number,
  connectionId: string,
  now: number,
) => {
  const window = counts.get(connectionId);
  if (window === undefined || now - window.startedAt >= frameWindowMs) {
    counts.set(connectionId, { startedAt: now, count: 1 });
    return true;
  }
  window.count += 1;
  return window.count <= max;
};
