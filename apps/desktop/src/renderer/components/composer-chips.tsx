import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import type { ChipLook, ComposerChip, MentionChip } from "../lib/mentions.ts";
import { cn } from "../lib/utils.ts";
import { mentionChipClass } from "./mention-chip.tsx";
import { SlackMark } from "./slack-mark.tsx";

/**
 * The message box's mention chips, drawn behind its text area.
 *
 * The box stays a plain `<textarea>` (AGENTS.md, "Mentions"), which cannot
 * colour part of its text. So while the box holds a chip, this layer sits
 * under the text area with the same text, padding, font and wrapping, and
 * draws every character itself, the chips on their tint; the text area
 * keeps the caret, the selection, the keys, the input method and undo,
 * with its own text made transparent (`chipTextAreaClass`). Its selected
 * text still shows, drawn by the text area over this layer, except a
 * selection that is exactly one chip, which this layer draws as the
 * selected chip instead (`selected`).
 *
 * It follows the text area's scrolling and its width (a scroll bar can
 * take some), after every render, at each scroll and at each new size, which
 * another font can give it without either. A chip keeps exactly
 * the width of its words (`mentionChipClass` with `inBox`), so every
 * character here lies under the text area's own.
 */
export function ComposerChips({
  text,
  chips,
  selected,
  readerId,
  slackPeople,
  lookOf,
  textClass = composerTextClass,
  textarea,
}: {
  text: string;
  chips: ReadonlyArray<ComposerChip>;
  /** The chip the selection holds exactly, if any. */
  selected: ComposerChip | undefined;
  /** The person writing: a chip of their own name is the solid one. */
  readerId: string;
  /**
   * The people only in Slack the box may name (picked in a Slack-linked
   * channel/DM or already on an edited message): their chip is the neutral
   * one, its `@` drawn as the Slack mark (`BoxSlackMark`), which takes no
   * width of its own.
   */
  slackPeople: ReadonlySet<string>;
  /** The look of each chip, in a box whose chips are not only people (Studio's). */
  lookOf?: (chip: ComposerChip) => ChipLook;
  /** The text area's own padding and type, when they are not a message's. */
  textClass?: string;
  textarea: RefObject<HTMLTextAreaElement | null>;
}) {
  const inner = useRef<HTMLDivElement>(null);

  // Reads and writes only the two elements, so it never changes.
  const follow = useCallback(() => {
    const element = textarea.current;
    const layer = inner.current;
    if (element === null || layer === null) {
      return;
    }
    layer.style.width = `${element.clientWidth}px`;
    layer.style.transform = `translateY(${-element.scrollTop}px)`;
  }, [textarea]);
  // After every render: the text, the box's height or its width may have changed.
  useLayoutEffect(follow);
  useEffect(() => {
    const element = textarea.current;
    if (element === null) {
      return undefined;
    }
    element.addEventListener("scroll", follow);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow);
    observer?.observe(element);
    return () => {
      element.removeEventListener("scroll", follow);
      observer?.disconnect();
    };
  }, [textarea, follow]);

  const pieces: Array<ReactNode> = [];
  let from = 0;
  for (const chip of chips) {
    pieces.push(text.slice(from, chip.start));
    const own = lookOf?.(chip);
    const look =
      chip === selected ? "selected" : (own?.look ?? chipLook(chip, readerId, slackPeople));
    const words = text.slice(chip.start, chip.end);
    const inSlack = slackPeople.has(chip.userId) && words.startsWith("@");
    pieces.push(
      <span key={chip.start} data-chip={look} className={mentionChipClass(look, true)}>
        {inSlack ? (
          <>
            <BoxSlackMark />
            {words.slice(1)}
          </>
        ) : own?.isChannel === true && words.startsWith("@") ? (
          <>
            <BoxChannelMark />
            {words.slice(1)}
          </>
        ) : (
          words
        )}
      </span>,
    );
    from = chip.end;
  }
  // A last line break needs a character after it to take its line, as it
  // does in the text area.
  pieces.push(`${text.slice(from)}​`);

  return (
    <div
      aria-hidden="true"
      data-composer-chips=""
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      <div
        ref={inner}
        className={cn(textClass, "wrap-break-word whitespace-pre-wrap text-foreground")}
      >
        {pieces}
      </div>
    </div>
  );
}

/**
 * The Slack mark of a chip of someone only in Slack in the box, in place
 * of its `@`. A sent message ends such a chip with the mark
 * (`MentionSlackMark`), but in the box that would take width the text
 * area's words do not have, and the text after it would no longer lie
 * under the caret. So the `@` stays, transparent, keeping exactly its
 * width, and the mark is drawn over it, centred and absolutely placed:
 * no character moves.
 */
function BoxSlackMark() {
  return (
    <span data-chip-slack-mark="" className="relative">
      <span className="text-transparent">@</span>
      <SlackMark className="absolute inset-0 m-auto size-[0.7em]" />
    </span>
  );
}

/** The `#` of a channel's chip, over its `@` as the Slack mark is: the text area keeps the `@`. */
function BoxChannelMark() {
  return (
    <span data-chip-channel-mark="" className="relative">
      <span className="text-transparent">@</span>
      <span className="absolute inset-0 text-center text-muted-foreground">#</span>
    </span>
  );
}

/**
 * How a chip the selection does not hold is drawn: the neutral one for
 * someone only in Slack, solid for the person writing, tinted otherwise.
 */
const chipLook = (
  chip: ComposerChip,
  readerId: string,
  slackPeople: ReadonlySet<string>,
): MentionChip => {
  if (slackPeople.has(chip.userId)) {
    return "slack";
  }
  return chip.userId === readerId ? "you" : "other";
};

/**
 * The padding and type of the message box's text, which the text area and
 * the chips' layer both take, so every character of the layer lies under
 * the text area's own. The layer adds the text area's own wrapping
 * (`pre-wrap`, breaking long words).
 */
export const composerTextClass = "px-3.5 pt-2.5 pb-1 text-message";

/**
 * The text area's classes while the box holds a chip: its own text
 * transparent over {@link ComposerChips}, the caret still the text's
 * colour, and the selection's text still shown, except a selection that is
 * exactly one chip (`data-chip-selected`), which the layer draws.
 */
export const chipTextAreaClass =
  "text-transparent caret-foreground data-[chip-selected]:selection:bg-transparent data-[chip-selected]:selection:text-transparent";
