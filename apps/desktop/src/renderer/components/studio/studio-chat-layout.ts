/**
 * The measures Studio's conversation, its message box and everything stacked
 * between them share, so their edges always line up.
 */

/** The reading column. */
export const studioColumnClass = "mx-auto w-full max-w-[740px]";

/**
 * The room beside the column. Its parent, or one above, must be an `@container`.
 * Where scrollbars take room, the conversation's does so on both sides, and
 * what doesn't scroll keeps the same room free; that needs an `overflow` other
 * than visible, so set one beside this class.
 */
export const studioGutterClass =
  "px-4 [scrollbar-gutter:stable_both-edges] @xl:px-9 @max-[14rem]:px-2 @max-[14rem]:[scrollbar-gutter:auto]";

/**
 * A choice in or under the message box: words and a chevron, no box. The
 * negative margin of a row's first one lines its icon up with the text above.
 */
export const studioQuietTriggerClass = [
  "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-sm px-1.5 transition-colors hover:bg-accent",
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
  "disabled:pointer-events-none disabled:opacity-50",
].join(" ");
