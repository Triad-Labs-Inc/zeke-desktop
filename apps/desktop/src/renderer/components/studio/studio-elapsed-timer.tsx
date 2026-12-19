import { formatStudioElapsed } from "../../lib/studioActivityBursts.ts";
import { useNow } from "../../lib/useNow.ts";
import { cn } from "../../lib/utils.ts";

/**
 * Live "0:38" / "1m 48s" since `sinceMs`. It ticks once a second, so render
 * it only for work in progress and only as a leaf: the parent never
 * re-renders on the tick, and idle rows never start a timer.
 */
export function StudioElapsedTimer({
  sinceMs,
  className,
}: {
  readonly sinceMs: number;
  readonly className?: string;
}) {
  const now = useNow(1000);
  return (
    <span data-studio-elapsed="" className={cn("font-mono tabular-nums", className)}>
      {formatStudioElapsed(now - sinceMs)}
    </span>
  );
}
