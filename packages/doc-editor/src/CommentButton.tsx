import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import type { RefObject } from "react";
import { CommentIcon } from "./icons.tsx";
import {
  anchorOf,
  keepSelection,
  useEditorSnapshot,
  usePlacement,
  type Anchored,
} from "./snapshot.ts";

export type CommentSelection = {
  readonly from: number;
  readonly to: number;
  readonly text: string;
};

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
    if (selection.empty || selection instanceof NodeSelection) return closed;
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
      onClick={() =>
        onRequestComment({
          from: snapshot.from,
          to: snapshot.to,
          text: editor.state.doc.textBetween(snapshot.from, snapshot.to, "\n"),
        })
      }
    >
      <CommentIcon />
      Comment
    </button>
  );
}
