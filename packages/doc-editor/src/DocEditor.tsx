import { InputRule, type AnyExtension } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import {
  createCollaborativeDocExtensions,
  docYjsFragmentName,
  isSafeDocLinkUrl,
} from "@zeke/doc-format";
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
import { ChangeMarks, changeMarksKey, type DocChangeMark, noChangeMarks } from "./changeMarks.ts";
import { CommentButton } from "./CommentButton.tsx";
import {
  CommentHighlights,
  commentHighlightsKey,
  type CommentHighlightsInput,
} from "./commentHighlights.ts";
import type { CommentSelection } from "./commentSelection.ts";
import { DocImageWithView } from "./DocImageView.tsx";
import { DocLinkPreviewWithView } from "./DocLinkPreviewView.tsx";
import { DocTableWithView, isInTable } from "./docTables.ts";
import {
  createImageUploadController,
  discardSources,
  docImageUploadFileOf,
  DocImageUploads,
  imageInsertPosOf,
  insertUploadedImage,
  pickImages,
  setUploadedImage,
} from "./imageUploads.ts";
import { createKeyRouter, DocEditorKeys } from "./keyRouter.ts";
import { LinkPreviewPaste } from "./linkPreviewPaste.ts";
import { MarkdownPaste } from "./markdownPaste.ts";
import { deleteBlock, findBlock, updateImageAttrs } from "./mediaCommands.ts";
import { DocMediaContext, noOpenBlockComments, type DocMediaEnvironment } from "./mediaContext.ts";
import type {
  DocBlockCommentTarget,
  DocImageAdapter,
  DocImageEditableAttrs,
  DocImageUploadFile,
  DocLinkPreviewAdapter,
  UploadedDocImage,
} from "./mediaTypes.ts";
import { ReadOnlyGuard } from "./readOnlyGuard.ts";
import {
  type LocalCursor,
  RemoteCursors,
  remoteCursorsKey,
  type RemoteCursorStore,
} from "./remoteCursors.ts";
import { SelectionToolbar } from "./SelectionToolbar.tsx";
import { SlashMenu } from "./SlashMenu.tsx";
import { TableToolbar } from "./TableToolbar.tsx";
import { UploadPlaceholders } from "./UploadCards.tsx";

/** What the person may do in the body: the doc role they hold. */
export type DocEditorMode = DocAccessRole;

export type DocEditorHandle = {
  /** Puts the caret in the body, at its start or (by default) its end. */
  readonly focus: (position?: "start" | "end") => void;
  /** The Tiptap editor, for callers that need a command the props lack. */
  readonly getEditor: () => Editor;
  /**
   * Scrolls the first text of the comment into view, or the block it stands
   * on (an image) when `openBlockComments` lists it; nothing for a viewer.
   */
  readonly scrollToComment: (commentId: string) => void;
  /** Scrolls the block `blockId` into view. */
  readonly scrollToBlock: (blockId: string) => void;
  /** Scrolls to the first of the changes `group` (`changeMarks`), its earlier wording if that shows. */
  readonly scrollToChange: (group: string) => void;
  /** Uploads images and adds them at the caret (from a drop on the page or the iPhone bar). */
  readonly uploadImages: (files: ReadonlyArray<DocImageUploadFile | File>) => void;
  /** Uploads `file` as the new image of the image block `blockId`, keeping everything else. */
  readonly replaceImage: (blockId: string, file: DocImageUploadFile) => void;
  /** Changes how the image block `blockId` is drawn; values the doc's rules refuse are ignored. */
  readonly updateImageAttrs: (blockId: string, patch: Partial<DocImageEditableAttrs>) => void;
  /** Removes the block `blockId`; undoable. */
  readonly deleteBlock: (blockId: string) => void;
  /**
   * Adds an image the app uploaded itself (the iPhone's own picker) near
   * the caret, as a block of its own; only while the body edits.
   */
  readonly insertImage: (image: UploadedDocImage) => void;
  /** Shows an image the app uploaded itself in the image block `blockId`, keeping the rest. */
  readonly setImage: (blockId: string, image: UploadedDocImage) => void;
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
  /**
   * Offered over a selection: a "Comment" button in comment mode (or
   * whenever `showComments` holds and the body only reads), and a Comment
   * action in the formatting bar in edit mode. Never to a viewer.
   */
  readonly onRequestComment?: (selection: CommentSelection) => void;
  /**
   * The comments whose text shows as commented: the open ones. A resolved
   * comment is left out, and its text reads as plain text again. A viewer
   * sees no comments, whatever this holds.
   */
  readonly openCommentIds?: ReadonlySet<string>;
  /** The open comment selected in the comments list: its text is highlighted. */
  readonly activeCommentId?: string | null;
  /** The text a new comment is being written about, highlighted while the composer has focus. */
  readonly draftCommentRange?: { readonly from: number; readonly to: number } | null;
  /** Called when someone who may comment clicks the text of an open comment. */
  readonly onSelectComment?: (commentId: string) => void;
  /**
   * Whether the person may comment; by default, whenever `mode` is not
   * `view`. Set it for someone whose role allows comments while the body
   * only reads (an editor of a doc that takes no edits now): they keep
   * the comment highlights and the Comment button.
   */
  readonly showComments?: boolean;
  /**
   * Whether the formatting bar shows over a selection while editing
   * (default `true`). The iPhone turns it off: iOS's own selection menu
   * and the bar above its keyboard take its place.
   */
  readonly showSelectionToolbar?: boolean;
  /** Whether typing `/` while editing opens the block menu (default `true`). */
  readonly showSlashMenu?: boolean;
  readonly className?: string;
  readonly editorRef?: Ref<DocEditorHandle>;
  /** What an agent changed, drawn beside the blocks and never kept in the doc. Keep it stable. */
  readonly changeMarks?: ReadonlyArray<DocChangeMark>;
  /** The others' carets and selections to draw; read without rendering React. */
  readonly remoteCursors?: RemoteCursorStore;
  /**
   * Called (at most ten times a second) with the person's own caret or
   * selection while the body has focus, and `null` when it has none or
   * they may only view.
   */
  readonly onLocalCursorChange?: (cursor: LocalCursor | null) => void;
  /**
   * Whether the others' name flags flip to whichever side of their caret
   * stays inside the body (default `false`). The iPhone turns it on: its
   * narrow page clips a flag at the end of a line.
   */
  readonly fitCursorFlags?: boolean;
  /**
   * How images are drawn and uploaded. Without `uploadImage`, nothing
   * offers to add an image; keep the object stable across renders.
   */
  readonly imageAdapter?: DocImageAdapter;
  /** How link previews are read; without it, a pasted link gets no card. Keep it stable. */
  readonly linkPreviewAdapter?: DocLinkPreviewAdapter;
  /**
   * Whether an image shows its floating toolbar and resize handles
   * (default `true`). The iPhone turns it off: a tap calls
   * `imageAdapter.onTapImage` for its own sheet instead.
   */
  readonly showImageToolbar?: boolean;
  /**
   * The open comments standing on whole blocks (images), by block id: the
   * block shows a count and a warm ring when one is selected. A viewer
   * sees none of it, whatever this holds.
   */
  readonly openBlockComments?: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The block a new comment is being written about, ringed while the composer is open. */
  readonly draftCommentBlockId?: string | null;
  /** Called when someone who may comment asks to comment on a whole block (an image). */
  readonly onRequestBlockComment?: (target: DocBlockCommentTarget) => void;
  /** Offers `/template` in the slash menu to insert a starter template. */
  readonly onPickTemplate?: () => void;
  /** Offers `/import` in the slash menu to import `.md`, `.html`, or `.txt` files. */
  readonly onImportFiles?: () => void;
};

export const defaultDocPlaceholder = "Start writing, or type / for blocks…";

const noOpenComments: ReadonlySet<string> = new Set();

// `MarkdownPaste` handles Markdown bold/italic/strike/code on paste with proper
// CommonMark flanking rules; disabling Tiptap's regex paste rules on those marks
// prevents false positives on plain text like `2 * 3 * 4` or rich HTML.
const inlineMarkdownMarkNames: ReadonlySet<string> = new Set(["bold", "italic", "strike", "code"]);
const marksWithoutPasteRules = new WeakMap<AnyExtension, AnyExtension>();
const withoutPasteRules = (extension: AnyExtension): AnyExtension => {
  const cached = marksWithoutPasteRules.get(extension);
  if (cached !== undefined) return cached;
  const extended = extension.extend({ addPasteRules: () => [] });
  marksWithoutPasteRules.set(extension, extended);
  return extended;
};

// Typing `---` or invoking `setHorizontalRule` inside a table cell would break
// out and split the table into two malformed tables; block it inside tables
// while keeping the exact schema of `HorizontalRule`.
const horizontalRuleGuarded = new WeakMap<AnyExtension, AnyExtension>();
const withoutHorizontalRuleInTable = (extension: AnyExtension): AnyExtension => {
  const cached = horizontalRuleGuarded.get(extension);
  if (cached !== undefined) return cached;
  const extended = extension.extend({
    addCommands() {
      const parent = this.parent?.();
      if (parent === undefined || typeof parent.setHorizontalRule !== "function")
        return parent ?? {};
      const original = parent.setHorizontalRule;
      return {
        ...parent,
        setHorizontalRule: () => (props) => (isInTable(props.state) ? false : original()(props)),
      };
    },
    addInputRules() {
      const rules = this.parent?.() ?? [];
      return rules.map(
        (rule) =>
          new InputRule({
            find: rule.find,
            undoable: rule.undoable,
            handler: (props) => {
              if (isInTable(props.state)) return null;
              return rule.handler(props);
            },
          }),
      );
    },
  });
  horizontalRuleGuarded.set(extension, extended);
  return extended;
};

/** The element of the block `blockId`, matched by attribute value so no id goes into a selector. */
const blockElementOf = (root: HTMLElement, blockId: string): Element | undefined =>
  [...root.querySelectorAll("[data-block-id]")].find(
    (element) => element.getAttribute("data-block-id") === blockId,
  );

const scrollIntoView = (target: Element | undefined) => {
  // jsdom has no `scrollIntoView`.
  if (target !== undefined && "scrollIntoView" in target) {
    target.scrollIntoView({ block: "center", behavior: "smooth" });
  }
};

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
  changeMarks = noChangeMarks,
  remoteCursors,
  onLocalCursorChange,
  fitCursorFlags = false,
  openCommentIds = noOpenComments,
  activeCommentId = null,
  draftCommentRange = null,
  onSelectComment,
  showComments = mode !== "view",
  showSelectionToolbar = true,
  showSlashMenu = true,
  imageAdapter,
  linkPreviewAdapter,
  showImageToolbar = true,
  openBlockComments = noOpenBlockComments,
  draftCommentBlockId = null,
  onRequestBlockComment,
  onPickTemplate,
  onImportFiles,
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
  // What the comment highlights go by: `view` hides them all.
  const commentMode: DocEditorMode = !showComments ? "view" : mode === "view" ? "comment" : mode;
  useLayoutEffect(() => {
    cursorCallback.set(onLocalCursorChange);
  }, [cursorCallback, onLocalCursorChange]);
  // What the comment plugin draws, and whom it tells about a click.
  const [comments] = useState(() =>
    createBox<CommentHighlightsInput>({
      mode: commentMode,
      openCommentIds,
      activeCommentId,
      draftRange: draftCommentRange,
    }),
  );
  const [changes] = useState(() => createBox(changeMarks));
  const [selectComment] = useState(() => createBox(onSelectComment));
  useLayoutEffect(() => {
    selectComment.set(onSelectComment);
  }, [selectComment, onSelectComment]);
  // Read when an upload starts or a link is pasted, so new adapters need no new editor.
  const [images] = useState(() => createBox(imageAdapter));
  const [linkPreviews] = useState(() => createBox(linkPreviewAdapter));
  useLayoutEffect(() => {
    images.set(imageAdapter);
    linkPreviews.set(linkPreviewAdapter);
  }, [images, imageAdapter, linkPreviews, linkPreviewAdapter]);
  const [uploads] = useState(() => createImageUploadController(images.get));
  // The node views call these through stable functions, so a parent's
  // inline callback renders no image or preview; only whether each is
  // given does.
  const [blockComment] = useState(() => createBox(onRequestBlockComment));
  const [openLink] = useState(() => createBox(onOpenLink));
  useLayoutEffect(() => {
    blockComment.set(onRequestBlockComment);
    openLink.set(onOpenLink);
  }, [blockComment, onRequestBlockComment, openLink, onOpenLink]);
  const [mediaCallbacks] = useState(() => ({
    selectComment: (commentId: string) => selectComment.get()?.(commentId),
    requestBlockComment: (target: DocBlockCommentTarget) => blockComment.get()?.(target),
    openLink: (href: string) => openLink.get()?.(href),
  }));

  const extensions = useMemo(
    () => [
      // The media blocks and tables keep `@zeke/doc-format`'s schema and draw with the app's node views.
      ...createCollaborativeDocExtensions(ydoc).map((extension) =>
        extension.name === DocImageWithView.name
          ? DocImageWithView
          : extension.name === DocLinkPreviewWithView.name
            ? DocLinkPreviewWithView
            : extension.name === DocTableWithView.name
              ? DocTableWithView
              : extension.name === "horizontalRule"
                ? withoutHorizontalRuleInTable(extension)
                : inlineMarkdownMarkNames.has(extension.name)
                  ? withoutPasteRules(extension)
                  : extension,
      ),
      Placeholder.configure({ placeholder: placeholderText.get }),
      DocEditorKeys.configure({ router: keyRouter }),
      ReadOnlyGuard,
      RemoteCursors.configure({
        store: remoteCursors ?? null,
        sharesCursor: () => cursorMode.get() !== "view",
        onLocalCursorChange: cursorCallback.get,
        fitFlags: fitCursorFlags,
      }),
      CommentHighlights.configure({ read: comments.get, onSelectComment: selectComment.get }),
      ChangeMarks.configure({
        fragment: ydoc.getXmlFragment(docYjsFragmentName),
        read: changes.get,
      }),
      DocImageUploads.configure({ controller: uploads }),
      LinkPreviewPaste.configure({ adapter: linkPreviews.get }),
      MarkdownPaste,
    ],
    [
      ydoc,
      keyRouter,
      placeholderText,
      remoteCursors,
      fitCursorFlags,
      cursorMode,
      cursorCallback,
      comments,
      selectComment,
      changes,
      uploads,
      linkPreviews,
    ],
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
    // Someone who may no longer edit sees no upload, Retry or Cancel.
    if (mode !== "edit") uploads.clear();
    if (cursorMode.get() !== mode) {
      cursorMode.set(mode);
      // Lets the cursor plugin see the new mode (a viewer shares no caret).
      editor.view.dispatch(editor.state.tr.setMeta(remoteCursorsKey, false));
    }
  }, [editor, mode, cursorMode, uploads]);

  useLayoutEffect(() => {
    const current = comments.get();
    if (
      current.mode === commentMode &&
      current.openCommentIds === openCommentIds &&
      current.activeCommentId === activeCommentId &&
      current.draftRange === draftCommentRange
    ) {
      return;
    }
    comments.set({
      mode: commentMode,
      openCommentIds,
      activeCommentId,
      draftRange: draftCommentRange,
    });
    editor.view.dispatch(editor.state.tr.setMeta(commentHighlightsKey, true));
  }, [editor, comments, commentMode, openCommentIds, activeCommentId, draftCommentRange]);

  useLayoutEffect(() => {
    if (changes.get() === changeMarks) return;
    changes.set(changeMarks);
    editor.view.dispatch(editor.state.tr.setMeta(changeMarksKey, true));
  }, [editor, changes, changeMarks]);

  useImperativeHandle(
    editorRef,
    () => ({
      focus: (position = "end") => {
        editor.commands.focus(position);
      },
      getEditor: () => editor,
      scrollToComment: (commentId) => {
        if (comments.get().mode === "view") return;
        // Matched by attribute value, so no id ever goes into a selector.
        const inText = [...editor.view.dom.querySelectorAll("[data-comment-id]")].find(
          (element) => element.getAttribute("data-comment-id") === commentId,
        );
        const blockId =
          inText === undefined
            ? [...openBlockComments].find(([, ids]) => ids.includes(commentId))?.[0]
            : undefined;
        scrollIntoView(
          inText ?? (blockId === undefined ? undefined : blockElementOf(editor.view.dom, blockId)),
        );
      },
      scrollToBlock: (blockId) => {
        scrollIntoView(blockElementOf(editor.view.dom, blockId));
      },
      scrollToChange: (group) => {
        const ofGroup = [...editor.view.dom.querySelectorAll("[data-change-group]")].filter(
          (element) => element.getAttribute("data-change-group") === group,
        );
        scrollIntoView(
          ofGroup.find((element) => element.classList.contains("zeke-doc-earlier")) ?? ofGroup[0],
        );
      },
      uploadImages: (files) => {
        if (!uploads.canUpload()) return;
        uploads.insert(
          editor.state.selection.from,
          files.map((file) => (file instanceof File ? docImageUploadFileOf(file) : file)),
        );
      },
      replaceImage: (blockId, file) => {
        if (
          uploads.canUpload() &&
          findBlock(editor.state, blockId)?.node.type.name === "docImage"
        ) {
          uploads.replace(blockId, file);
        }
      },
      updateImageAttrs: (blockId, patch) => {
        if (editor.isEditable) updateImageAttrs(editor, blockId, patch);
      },
      deleteBlock: (blockId) => {
        if (editor.isEditable) deleteBlock(editor, blockId);
      },
      insertImage: (image) => {
        insertUploadedImage(
          editor.view,
          imageInsertPosOf(editor.state, editor.state.selection.from),
          image,
        );
      },
      setImage: (blockId, image) => {
        setUploadedImage(editor.view, blockId, image);
      },
    }),
    [editor, comments, openBlockComments, uploads],
  );

  const showMediaComments = commentMode !== "view";
  const hasSelectComment = onSelectComment !== undefined;
  const hasBlockComment = onRequestBlockComment !== undefined;
  const hasOpenLink = onOpenLink !== undefined;
  const media = useMemo<DocMediaEnvironment>(
    () => ({
      mode,
      showComments: showMediaComments,
      showImageToolbar,
      imageAdapter,
      linkPreviewAdapter,
      openBlockComments,
      activeCommentId,
      draftCommentBlockId,
      onSelectComment: hasSelectComment ? mediaCallbacks.selectComment : undefined,
      onRequestBlockComment: hasBlockComment ? mediaCallbacks.requestBlockComment : undefined,
      onOpenLink: hasOpenLink ? mediaCallbacks.openLink : undefined,
      uploads,
    }),
    [
      mode,
      showMediaComments,
      showImageToolbar,
      imageAdapter,
      linkPreviewAdapter,
      openBlockComments,
      activeCommentId,
      draftCommentBlockId,
      hasSelectComment,
      hasBlockComment,
      hasOpenLink,
      mediaCallbacks,
      uploads,
    ],
  );

  const canUploadImages = mode === "edit" && imageAdapter?.uploadImage !== undefined;
  const onPickImages = useMemo(
    () =>
      canUploadImages
        ? () => {
            void pickImages(images.get()).then((files) => {
              if (files.length === 0) return;
              if (uploads.canUpload()) {
                uploads.insert(editor.state.selection.from, files);
              } else {
                discardSources(files);
              }
            });
          }
        : undefined,
    [canUploadImages, editor, images, uploads],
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
      data-comments={commentMode === "view" ? undefined : ""}
      onClick={handleLinkClick}
      onAuxClick={handleLinkClick}
    >
      <DocMediaContext.Provider value={media}>
        <EditorContent editor={editor} className="zeke-doc-editor__body" />
        <UploadPlaceholders uploads={uploads} />
      </DocMediaContext.Provider>
      {mode === "edit" && showSelectionToolbar ? (
        <>
          <SelectionToolbar
            editor={editor}
            container={container}
            keyRouter={keyRouter}
            {...(onRequestComment === undefined ? {} : { onRequestComment })}
          />
          <TableToolbar editor={editor} container={container} keyRouter={keyRouter} />
        </>
      ) : null}
      {mode === "edit" && showSlashMenu ? (
        <SlashMenu
          editor={editor}
          container={container}
          keyRouter={keyRouter}
          {...(onPickImages === undefined ? {} : { onPickImages })}
          {...(onPickTemplate === undefined ? {} : { onPickTemplate })}
          {...(onImportFiles === undefined ? {} : { onImportFiles })}
        />
      ) : null}
      {mode !== "edit" && showComments && onRequestComment !== undefined ? (
        <CommentButton editor={editor} container={container} onRequestComment={onRequestComment} />
      ) : null}
    </div>
  );
}
