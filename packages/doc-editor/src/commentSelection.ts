import type { Editor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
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

/** Why a range cannot take a comment: it holds no text, or only code. */
export type CommentRefusal = "empty" | "code";

/**
 * Why the text between `from` and `to` cannot take a comment, or `null`
 * when it can. The doc's room leaves code (a code block, or text under
 * inline `code`) unmarked (`docCommentMarks.ts`), so a range holding only
 * code would make a comment with no text to show.
 */
export const commentRefusalOf = (
  state: EditorState,
  from: number,
  to: number,
): CommentRefusal | null => {
  if (from >= to || state.doc.textBetween(from, to, "\n").trim() === "") return "empty";
  // `docSchema` always holds the comment mark.
  const comment = state.schema.marks["comment"]!;
  let commentable = false;
  state.doc.nodesBetween(from, to, (node, pos, parent) => {
    if (commentable) return false;
    if (!node.isText) return true;
    // Blank text beside code (a space after it) gives the comment nothing to show.
    commentable =
      parent !== null &&
      parent.type.allowsMarkType(comment) &&
      !node.marks.some((mark) => mark.type.excludes(comment)) &&
      (node.text ?? "").slice(Math.max(0, from - pos), to - pos).trim() !== "";
    return false;
  });
  return commentable ? null : "code";
};

export type CommentableSelection =
  | { readonly ok: true; readonly selection: CommentSelection }
  | { readonly ok: false; readonly reason: CommentRefusal };

/** The comment selection between `from` and `to`, unless it is empty or only code. */
export const commentableSelectionOf = (
  editor: Editor,
  from: number,
  to: number,
): CommentableSelection => {
  const reason = commentRefusalOf(editor.state, from, to);
  return reason === null
    ? { ok: true, selection: commentSelectionOf(editor, from, to) }
    : { ok: false, reason };
};

/**
 * The doc positions of the page's text selection over the body, or
 * `null` for none or a bare caret. A body that only reads never takes the
 * focus, so ProseMirror's own selection does not follow the person's: the
 * page's (`document.getSelection()`) does. An end outside the body (a
 * selection begun in the title) stands at the body's start or end.
 */
export const domSelectionRange = (
  view: EditorView,
  selection: Selection | null,
): { readonly from: number; readonly to: number } | null => {
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(view.dom)) return null;
  const size = view.state.doc.content.size;
  const body = document.createRange();
  body.selectNodeContents(view.dom);
  const positionOf = (node: Node, offset: number): number => {
    if (view.dom.contains(node)) return view.posAtDOM(node, offset);
    // Outside the body: before it, its start; after it, its end. A point is
    // compared, not a node: an element holding the body (a Select All's end)
    // comes before it as a node, but its end point comes after.
    return body.comparePoint(node, offset) < 0 ? 0 : size;
  };
  try {
    const start = positionOf(range.startContainer, range.startOffset);
    const end = positionOf(range.endContainer, range.endOffset);
    const from = Math.max(0, Math.min(start, end, size));
    const to = Math.min(size, Math.max(start, end, 0));
    return from < to ? { from, to } : null;
  } catch {
    // `posAtDOM` throws for a node ProseMirror does not draw.
    return null;
  }
};
