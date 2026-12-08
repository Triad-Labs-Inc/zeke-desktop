import type { HighlightSegment } from "@zeke/shared/searchQuery";
import { Fragment } from "react";
import { cn } from "../lib/utils.ts";

/**
 * Text with its matched pieces in `<mark>` (`highlightSegments`, or the
 * quick switcher's `matchSegments`): React text, never HTML, so a name
 * or a message someone else wrote can never inject markup.
 */
export function Highlighted({
  segments,
  markClassName,
}: {
  segments: ReadonlyArray<HighlightSegment>;
  /** The marks' look; bold on no background by default, as the quick switcher's rows. */
  markClassName?: string;
}) {
  return segments.map((segment, index) =>
    segment.matched ? (
      // The pieces of one text never move: the index is their key.
      <mark
        key={index}
        className={cn("bg-transparent font-semibold text-foreground", markClassName)}
      >
        {segment.text}
      </mark>
    ) : (
      // Plain text between the marks, so the text reads as one string.
      <Fragment key={index}>{segment.text}</Fragment>
    ),
  );
}
