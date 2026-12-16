import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import type { RefObject } from "react";
import { commentSelectionOf, type CommentSelection } from "./commentSelection.ts";
import { CommentIcon } from "./icons.tsx";
import {
  anchorOf,
  keepSelection,
  useEditorSnapshot,
  usePlacement,
  type Anchored,
} from "./snapshot.ts";

type CommentSnapshot = { readonly open: false } | ({ readonly open: true } & Anchored);

const closed: CommentSnapshot = { open: false };

export type CommentButtonProps = {
  readonly editor: Editor;
  readonly container: RefObject<HTMLDivElement | null>;
  readonly onRequestComment: (selection: CommentSelection) => void;
};

/** A quiet "Comment" button over a selection, for someone who can comment but not edit. */
export function CommentButton({ editor, container, onRequestComment }: CommentButtonProps) {
  const [snapshot, refresh] = useEditorSnapshot<CommentSnapshot>(editor, () => {
    const { selection } = editor.state;
    if (
      selection.empty ||
      selection instanceof NodeSelection ||
      selection instanceof CellSelection
    ) {
      return closed;
    }
    const { from, to } = selection;
    return { open: true, from, to, ...anchorOf(editor, container.current, from, to) };
  });

  const root = usePlacement<HTMLButtonElement>(
    container,
    snapshot.open ? snapshot : null,
    "above",
    refresh,
  );

  if (!snapshot.open) return null;

  return (
    <button
      ref={root}
      type="button"
      className="zeke-doc-comment-button"
      onMouseDown={keepSelection}
      onClick={() => onRequestComment(commentSelectionOf(editor, snapshot.from, snapshot.to))}
    >
      <CommentIcon />
      Comment
    </button>
  );
}
