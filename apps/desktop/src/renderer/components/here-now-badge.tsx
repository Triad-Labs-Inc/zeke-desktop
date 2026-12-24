import { hereNowLabel } from "../lib/spaces.ts";
import { cn } from "../lib/utils.ts";

/**
 * A2's "2 here now" after a Space document's title: how many people have
 * it open, in green ink, as --online is too light for words; nothing while nobody does. The hidden
 * comma keeps a screen reader from running it into the title.
 */
export function HereNowBadge({ count, size }: { count: number; size: "home" | "sidebar" }) {
  if (count <= 0) {
    return null;
  }
  return (
    <span
      data-here-now=""
      className={cn(
        "shrink-0 text-pill-connected-foreground",
        size === "home" ? "text-detail" : "text-xs",
      )}
    >
      <span className="sr-only">,</span> {hereNowLabel(count)}
    </span>
  );
}
