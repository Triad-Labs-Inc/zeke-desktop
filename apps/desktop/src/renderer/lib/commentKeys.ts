/**
 * The keys that start a comment on what is selected, in a deck and in a
 * workbook alike: ⌥⌘M, or Alt+Ctrl+M off a Mac.
 */

/** The keys as `useShortcutHint` writes them. */
export const commentKeys = "alt+mod+m";

/** What {@link isCommentKey} reads of a key press (a DOM or a React keyboard event). */
export interface CommentKeyPress {
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

/**
 * Whether a key press is {@link commentKeys}. Read by `code`, never
 * `key`: on a Mac, Option+M types "µ", so `key` never says M there.
 */
export const isCommentKey = (event: CommentKeyPress): boolean =>
  event.code === "KeyM" && event.altKey && (event.metaKey || event.ctrlKey) && !event.shiftKey;
