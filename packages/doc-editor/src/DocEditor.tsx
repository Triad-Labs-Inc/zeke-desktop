import { Placeholder } from "@tiptap/extensions";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { createCollaborativeDocExtensions, isSafeDocLinkUrl } from "@zeke/doc-format";
import type { DocAccessRole } from "@zeke/shared/docRules";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type Ref,
} from "react";
import type * as Y from "yjs";
import { CommentButton, type CommentSelection } from "./CommentButton.tsx";
import { createKeyRouter, DocEditorKeys } from "./keyRouter.ts";
import { ReadOnlyGuard } from "./readOnlyGuard.ts";
import {
  type LocalCursor,
  RemoteCursors,
  remoteCursorsKey,
  type RemoteCursorStore,
} from "./remoteCursors.ts";
import { SelectionToolbar } from "./SelectionToolbar.tsx";
import { SlashMenu } from "./SlashMenu.tsx";

/** What the person may do in the body: the doc role they hold. */
export type DocEditorMode = DocAccessRole;

export type DocEditorHandle = {
  /** Puts the caret in the body, at its start or (by default) its end. */
  readonly focus: (position?: "start" | "end") => void;
  /** The Tiptap editor, for callers that need a command the props lack. */
  readonly getEditor: () => Editor;
};

export type DocEditorProps = {
  /** The doc's text. The caller creates, syncs and destroys it. */
  readonly ydoc: Y.Doc;
  readonly mode: DocEditorMode;
  /** Shown in an empty line while editing. */
  readonly placeholder?: string;
  readonly autoFocus?: boolean;
  /** Called with a safe address when a link is clicked; the editor never navigates. */
  readonly onOpenLink?: (href: string) => void;
  /** Offered in comment mode as a "Comment" button over a selection. */
  readonly onRequestComment?: (selection: CommentSelection) => void;
  readonly className?: string;
  readonly editorRef?: Ref<DocEditorHandle>;
  /** The others' carets and selections to draw; read without rendering React. */
  readonly remoteCursors?: RemoteCursorStore;
  /**
   * Called (at most ten times a second) with the person's own caret or
   * selection while the body has focus, and `null` when it has none or
   * they may only view.
   */
  readonly onLocalCursorChange?: (cursor: LocalCursor | null) => void;
};

export const defaultDocPlaceholder = "Start writing, or type / for blocks…";

// A mutable value the editor reads at draw time. Not a ref: the extensions
// are built during render, where `react(refs)` forbids handing over a ref's
// reader, and `react(immutability)` forbids mutating a plain state object.
const createBox = <A,>(initial: A) => {
  let value = initial;
  return {
    get: () => value,
    set: (next: A) => {
      value = next;
    },
  };
};

/**
 * A doc's body, bound to `ydoc`. Typing changes `ydoc` at once and the
 * editor shows changes applied to it, so the window never waits on IPC or
 * the network for a keystroke.
 *
 * Typing renders no React: `shouldRerenderOnTransaction` is off and each
 * menu reads the editor itself, re-rendering only when it opens, moves or
 * closes. Changing `mode` keeps the same editor.
 */
export function DocEditor({
  ydoc,
  mode,
  placeholder,
  autoFocus = false,
  onOpenLink,
  onRequestComment,
  className,
  editorRef,
  remoteCursors,
  onLocalCursorChange,
}: DocEditorProps) {
  const container = useRef<HTMLDivElement>(null);
  // The editor reads the placeholder when it draws an empty line, so a new
  // one goes into this box rather than into a new editor.
  const [placeholderText] = useState(() => createBox(placeholder ?? defaultDocPlaceholder));
  useLayoutEffect(() => {
    placeholderText.set(placeholder ?? defaultDocPlaceholder);
  }, [placeholderText, placeholder]);
  const [keyRouter] = useState(createKeyRouter);
  // Read by the cursor plugin when it sends, so new values need no new editor.
  const [cursorMode] = useState(() => createBox<DocEditorMode>(mode));
  const [cursorCallback] = useState(() => createBox(onLocalCursorChange));
  useLayoutEffect(() => {
    cursorCallback.set(onLocalCursorChange);
  }, [cursorCallback, onLocalCursorChange]);

  const extensions = useMemo(
    () => [
      ...createCollaborativeDocExtensions(ydoc),
      Placeholder.configure({ placeholder: placeholderText.get }),
      DocEditorKeys.configure({ router: keyRouter }),
      ReadOnlyGuard,
      RemoteCursors.configure({
        store: remoteCursors ?? null,
        sharesCursor: () => cursorMode.get() !== "view",
        onLocalCursorChange: cursorCallback.get,
      }),
    ],
    [ydoc, keyRouter, placeholderText, remoteCursors, cursorMode, cursorCallback],
  );

  const editor = useEditor(
    {
      extensions,
      editable: mode === "edit",
      autofocus: autoFocus ? "end" : false,
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
    },
    [extensions],
  );

  useEffect(() => {
    if (editor.isEditable !== (mode === "edit")) {
      editor.setEditable(mode === "edit", false);
    }
    if (cursorMode.get() !== mode) {
      cursorMode.set(mode);
      // Lets the cursor plugin see the new mode (a viewer shares no caret).
      editor.view.dispatch(editor.state.tr.setMeta(remoteCursorsKey, false));
    }
  }, [editor, mode, cursorMode]);

  useImperativeHandle(
    editorRef,
    () => ({
      focus: (position = "end") => {
        editor.commands.focus(position);
      },
      getEditor: () => editor,
    }),
    [editor],
  );

  // Links never navigate the window. A click opens one through `onOpenLink`
  // when reading; while editing, a click places the caret and Cmd/Ctrl-click opens.
  const handleLinkClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    const anchor = target instanceof Element ? target.closest("a[href]") : null;
    if (anchor === null || !editor.view.dom.contains(anchor)) return;
    event.preventDefault();
    if (event.type !== "click") return;
    if (mode === "edit" && !(event.metaKey || event.ctrlKey)) return;
    const href = (anchor.getAttribute("href") ?? "").trim();
    if (isSafeDocLinkUrl(href)) onOpenLink?.(href);
  };

  return (
    <div
      ref={container}
      className={className === undefined ? "zeke-doc-editor" : `zeke-doc-editor ${className}`}
      data-mode={mode}
      onClick={handleLinkClick}
      onAuxClick={handleLinkClick}
    >
      <EditorContent editor={editor} className="zeke-doc-editor__body" />
      {mode === "edit" ? (
        <>
          <SelectionToolbar editor={editor} container={container} keyRouter={keyRouter} />
          <SlashMenu editor={editor} container={container} keyRouter={keyRouter} />
        </>
      ) : null}
      {mode === "comment" && onRequestComment !== undefined ? (
        <CommentButton editor={editor} container={container} onRequestComment={onRequestComment} />
      ) : null}
    </div>
  );
}
