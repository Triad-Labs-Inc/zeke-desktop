import { hereNowLabel } from "../lib/spaces.ts";
import { cn } from "../lib/utils.ts";

/**
 * A2's "2 here now" after a Space document's title: how many people have
 * it open, in the presence green; nothing while nobody does. The hidden
 * comma keeps a screen reader from running it into the title.
 */
export function HereNowBadge({ count, size }: { count: number; size: "home" | "sidebar" }) {
  if (count <= 0) {
    return null;
  }
  return (
    <span
      data-here-now=""
      className={cn("shrink-0 text-online", size === "home" ? "text-[13px]/5" : "text-xs/4")}
    >
      <span className="sr-only">,</span> {hereNowLabel(count)}
    </span>
  );
}
