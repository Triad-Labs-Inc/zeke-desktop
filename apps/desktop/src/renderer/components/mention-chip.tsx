import type { MentionChip } from "../lib/mentions.ts";
import { cn } from "../lib/utils.ts";
import { SlackMark } from "./slack-mark.tsx";

/**
 * The classes of a mention chip, the one look of a mention in a sent
 * message (`message-text.tsx`) and in the message box
 * (`composer-chips.tsx`): clay ink on a clay tint for someone else
 * (`other`), solid clay for the person looking (`you`), the neutral chip
 * for someone only in Slack (`slack`, which a sent message ends with the
 * Slack mark, `MentionSlackMark`), a link's colour for a Studio thread or
 * project (`thread`), and, in the box only, the stronger tint with a clay
 * ring of a chip the selection holds (`selected`: the first Backspace).
 *
 * An inline element, so a chip wraps with the line like words, each piece
 * keeping its rounded ends (`box-decoration-break: clone`). Its vertical
 * padding draws the tint over the line's full height without changing it.
 *
 * In the box (`inBox`) the chip lies behind the text area's own text and
 * must take exactly the width of its words, or the text after it would no
 * longer sit over the caret: its side padding is given back by a negative
 * margin, and it keeps the box's font weight. A sent message's chip takes
 * its padding and is medium (semibold for `you`).
 */
export const mentionChipClass = (chip: MentionChip | "selected", inBox: boolean) =>
  cn(
    "rounded-sm px-1 py-0.5 [box-decoration-break:clone]",
    inBox ? "-mx-1" : chip === "you" ? "font-semibold" : "font-medium",
    chip === "other" && "bg-mention-chip text-mention",
    chip === "you" && "bg-mention-solid text-mention-solid-foreground",
    chip === "slack" && "bg-muted text-foreground",
    chip === "thread" && "bg-link/10 text-link",
    chip === "selected" &&
      "bg-mention-chip-selected text-mention-chip-selected-foreground ring-[1.5px] ring-mention-chip-ring",
  );

/**
 * The end of a chip of someone only in Slack: the small Slack mark,
 * inline with the name so it wraps with it, and for a screen reader the
 * words "(in Slack)", which the mark itself (decorative) does not say.
 * The words are visually hidden and kept out of a selection
 * (`select-none`), so a copy of the text gets the name alone, as "Copy
 * text" (`mentionLook`'s words) does.
 */
export function MentionSlackMark() {
  return (
    <>
      <SlackMark className="ml-1 inline-block size-[0.7em] align-[-0.05em]" />
      <span className="sr-only select-none"> (in Slack)</span>
    </>
  );
}
