import type { Editor } from "@tiptap/core";
import { truncateDocCommentQuote } from "@zeke/shared/docRules";
import { relativePositionOf } from "./remoteCursors.ts";

/** Where a comment's text starts and ends, each a base64 Yjs relative position. */
export interface CommentAnchor {
  readonly start: string;
  readonly end: string;
}

/**
 * The text someone asked to comment on. The caller sends `anchor` to the
 * server, and the doc's room marks that text for them: the window never
 * writes a comment mark into the doc itself. `anchor` is `null` when the
 * doc cannot map positions yet; the comment then stands on the whole doc.
 */
export interface CommentSelection {
  readonly from: number;
  readonly to: number;
  /** The selected text as the comment quotes it: at most `docCommentQuoteMaxLength` characters. */
  readonly text: string;
  readonly anchor: CommentAnchor | null;
}

export const commentSelectionOf = (editor: Editor, from: number, to: number): CommentSelection => {
  const { state } = editor;
  const start = relativePositionOf(state, from);
  const end = relativePositionOf(state, to);
  return {
    from,
    to,
    text: truncateDocCommentQuote(state.doc.textBetween(from, to, "\n")),
    anchor: start === undefined || end === undefined ? null : { start, end },
  };
};
