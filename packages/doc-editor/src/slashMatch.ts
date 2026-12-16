import type { EditorState } from "@tiptap/pm/state";
import { isInTable } from "@tiptap/pm/tables";

export type SlashMatch = {
  /** The position of the `/`. */
  readonly from: number;
  /** The caret, at the end of the query. */
  readonly to: number;
  readonly query: string;
};

// A `/` at the start of the block or after a space, then up to 24 letters,
// digits or dashes, ending at the caret.
const slashPattern = /(?:^|\s)\/([\p{L}\p{N}-]{0,24})$/u;

/** The `/query` the caret sits at the end of, if any. Never inside code or tables. */
export const findSlashMatch = (state: EditorState): SlashMatch | null => {
  const { selection } = state;
  if (!selection.empty || isInTable(state)) return null;
  const { $from } = selection;
  const parent = $from.parent;
  if (!parent.isTextblock || parent.type.spec.code === true) return null;
  // Each inline leaf (a hard break) is one position, so it stands in as one
  // character and offsets in the text stay positions in the block.
  const before = parent.textBetween(0, $from.parentOffset, undefined, "￼");
  const match = slashPattern.exec(before);
  const query = match?.[1];
  if (query === undefined) return null;
  const slashOffset = before.length - query.length - 1;
  return { from: $from.start() + slashOffset, to: $from.pos, query };
};
