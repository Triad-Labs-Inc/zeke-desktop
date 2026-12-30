import {
  activeBlockKind,
  commentableSelectionOf,
  commentRefusalOf,
  createRemoteCursorStore,
  type DocBlockCommentTarget,
  type DocChangeMark,
  DocEditor,
  type DocEditorHandle,
  domSelectionRange,
  insertTable,
  isInTable,
  isSafeDocLinkUrl,
  type LocalCursor,
  parseLinkInput,
  type RemoteCursorStore,
  setBlockKind,
} from "@zeke/doc-editor";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import {
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Y from "yjs";
import { base64ToBytes, bytesToBase64 } from "../../src/lib/base64.ts";
import {
  type EditorConfig,
  type EditorErrorReason,
  type DocRange,
  type EditorToNativeMessage,
  encodeMessage,
  type FormatCommand,
  readNativeToEditor,
  type ToolbarState,
} from "../../src/lib/docEditorBridge.ts";
import { sameToolbarState } from "../../src/lib/docFormattingModel.ts";
import { darkColors, lightColors } from "../../src/theme/tokens.ts";
import { createPageMedia, type PageMedia } from "./pageMedia.ts";

/**
 * The doc editor inside the iPhone's WebView: `@zeke/doc-editor` bound to a
 * Y.Doc the screen fills through `snapshot` and `update` messages
 * (`src/lib/docEditorBridge.ts`).
 *
 * Typing changes the Y.Doc and the page at once, as on the desktop; each
 * local change is posted to the screen afterwards as a Yjs update, merged
 * with any made in the same task, so a keystroke never waits on the
 * bridge. The room's edits are applied with the `remote` origin and never
 * posted back.
 *
 * The others' carets and selections come as a whole list (`cursors`) into
 * one store for the page's life, which the editor draws without rendering
 * React, as on the desktop; the person's own goes back as `cursor`.
 *
 * What an agent changed comes as a whole list (`changeMarks`), drawn beside
 * the blocks while someone looks at it, as on the desktop.
 *
 * Comments come as a whole list too (`comments`): the open ones' ids,
 * whose text the doc already marks, and the selected one. They outlive a
 * snapshot (the marks are in every copy of the doc); the editor draws none
 * for a viewer, whatever the list holds. A tap on an open comment's text
 * goes to the screen as `commentSelected`, except while an editor is
 * typing: then it only places the caret.
 *
 * Images and link previews come from the screen, never the network
 * (`pageMedia.ts`). A tap on an image opens the screen's own sheet
 * (`showImageToolbar={false}`); its commands (caption, size, Replace,
 * Delete) come back by the block's id. The screen uploads images itself
 * and sends only the stored image's id and sides (`insertImage`,
 * `replaceImage`), once this page shows the doc.
 */

/** The origin of every change the screen sends: never posted back. */
const remoteOrigin = "remote";

const nothing = () => undefined;

interface Shown {
  readonly ydoc: Y.Doc;
  readonly config: EditorConfig;
  /** The text a comment is being written about, highlighted; `null` for none. */
  readonly draftRange: DocRange | null;
}

/** The comments the page draws: the open ones, the one selected, and those on whole blocks. */
interface ShownComments {
  readonly openIds: ReadonlySet<string>;
  readonly activeId: string | null;
  readonly blocks: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The block a comment is being written about, ringed; `null` for none. */
  readonly draftBlockId: string | null;
}

const noComments: ShownComments = {
  openIds: new Set(),
  activeId: null,
  blocks: new Map(),
  draftBlockId: null,
};

const noChanges: ReadonlyArray<DocChangeMark> = [];

type PageEditor = ReturnType<DocEditorHandle["getEditor"]>;

/** What the keyboard's bar shows for the editor's selection now. */
const toolbarStateOf = (editor: PageEditor): ToolbarState => {
  const { from, to, empty } = editor.state.selection;
  const link: unknown = editor.isActive("link") ? editor.getAttributes("link")["href"] : null;
  return {
    block: activeBlockKind(editor),
    inCode: editor.isActive("codeBlock"),
    inTable: isInTable(editor.state),
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    strike: editor.isActive("strike"),
    code: editor.isActive("code"),
    link: typeof link === "string" ? link : null,
    canComment: !empty && commentRefusalOf(editor.state, from, to) === null,
  };
};

/** Runs a button of the keyboard's bar on the body, keeping its focus (and the keyboard) up. */
const runCommand = (
  editor: PageEditor,
  command: FormatCommand,
  reject: (message: string) => void,
) => {
  switch (command.kind) {
    case "mark": {
      const chain = editor.chain().focus();
      switch (command.mark) {
        case "bold":
          chain.toggleBold().run();
          return;
        case "italic":
          chain.toggleItalic().run();
          return;
        case "strike":
          chain.toggleStrike().run();
          return;
        case "code":
          chain.toggleCode().run();
          return;
      }
      return;
    }
    case "block":
      if (command.block === "divider") {
        if (!isInTable(editor.state)) {
          editor.chain().focus().setHorizontalRule().run();
        }
      } else if (command.block === "table") {
        insertTable(editor);
      } else {
        setBlockKind(editor, command.block);
      }
      return;
    case "setLink": {
      const result = parseLinkInput(command.href);
      if (!result.ok) {
        reject(result.message);
        return;
      }
      if (editor.state.selection.empty && !editor.isActive("link")) {
        // A caret with no link under it: the address goes in as its own linked text.
        editor
          .chain()
          .focus()
          .insertContent({
            type: "text",
            text: result.href,
            marks: [{ type: "link", attrs: { href: result.href } }],
          })
          .run();
        return;
      }
      editor.chain().focus().extendMarkRange("link").setLink({ href: result.href }).run();
      return;
    }
    case "unsetLink":
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      return;
  }
};

/**
 * Posts what the keyboard's bar shows whenever it changes: after each
 * transaction (typing, a selection, a command) and on focus, but only
 * when some value differs, so typing posts nothing.
 */
function ToolbarReporter({
  editorRef,
  report,
}: {
  readonly editorRef: RefObject<DocEditorHandle | null>;
  readonly report: (state: ToolbarState) => void;
}) {
  useEffect(() => {
    const editor = editorRef.current?.getEditor();
    if (editor === undefined) return undefined;
    const read = () => report(toolbarStateOf(editor));
    read();
    editor.on("transaction", read);
    editor.on("focus", read);
    return () => {
      editor.off("transaction", read);
      editor.off("focus", read);
    };
  }, [editorRef, report]);
  return null;
}

/**
 * Reports whether the current DOM text selection inside the body can take a
 * comment, for both editors and commenters (used by Android's selection
 * Comment bar where iOS's native UIMenu module is absent).
 */
function CommentSelectionReporter({
  editorRef,
  report,
}: {
  readonly editorRef: RefObject<DocEditorHandle | null>;
  readonly report: (canComment: boolean) => void;
}) {
  useEffect(() => {
    const editor = editorRef.current?.getEditor();
    if (editor === undefined) return undefined;
    const read = () => {
      const range = domSelectionRange(editor.view, document.getSelection());
      report(range !== null && commentRefusalOf(editor.state, range.from, range.to) === null);
    };
    read();
    document.addEventListener("selectionchange", read);
    editor.on("transaction", read);
    editor.on("blur", read);
    return () => {
      document.removeEventListener("selectionchange", read);
      editor.off("transaction", read);
      editor.off("blur", read);
      report(false);
    };
  }, [editorRef, report]);
  return null;
}

interface EditorHostOptions {
  readonly container: HTMLElement;
  /** Sends a message to the screen (`window.ReactNativeWebView.postMessage`). */
  readonly post: (text: string) => void;
}

/** The page's colours: the app's own tokens (`src/theme/tokens.ts`), as `@zeke/doc-editor` reads them. */
const applyTheme = (root: HTMLElement, theme: EditorConfig["theme"]) => {
  const colors = theme === "dark" ? darkColors : lightColors;
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
  const variables: ReadonlyArray<readonly [string, string]> = [
    ["--background", colors.surfacePaper],
    ["--foreground", colors.onSurface],
    ["--muted-foreground", colors.secondary],
    ["--muted", colors.surfaceMuted],
    ["--accent", colors.hover],
    ["--border", colors.border],
    ["--border-strong", colors.borderStrong],
    ["--control-border", colors.controlBorder],
    ["--ring", colors.link],
    ["--popover", colors.popover],
    ["--popover-foreground", colors.onSurface],
    ["--destructive", colors.problem],
    ["--primary", colors.action],
    ["--primary-soft", colors.actionSoft],
    ["--link", colors.link],
    ["--caret", colors.onSurface],
  ];
  for (const [name, value] of variables) {
    root.style.setProperty(name, value);
  }
};

/** Grows the title's field to its text: the title wraps like the text it heads. */
const fitToText = (field: HTMLTextAreaElement) => {
  field.style.height = "0px";
  field.style.height = `${String(field.scrollHeight)}px`;
};

/** A title as it is saved: one line, single spaces, trimmed (as on the desktop). */
const cleanTitle = (title: string) => title.replace(/\s+/g, " ").trim();

/**
 * The doc's title. For who may edit, a field that holds what the person
 * types (it is not controlled): a new title from the screen replaces it
 * unless they are writing in it, and Return or leaving the field renames
 * the doc, only when they changed it, so a rename someone else made while
 * the field had the focus is never undone. Empty is a title too, shown as
 * "Untitled". For anyone else, a heading that never takes the focus.
 */
function DocTitle({
  title,
  editable,
  onRename,
  editorRef,
}: {
  readonly title: string;
  readonly editable: boolean;
  readonly onRename: (title: string) => void;
  readonly editorRef: RefObject<DocEditorHandle | null>;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  /** The screen's title now, for a field left unchanged. */
  const latest = useRef(title);
  /** The field's text when it took the focus, or when it last renamed. */
  const start = useRef("");
  /** Whether the field renamed the doc since it took the focus. */
  const renamed = useRef(false);

  // After every render: a title the screen sent shows, unless the person is writing one.
  useLayoutEffect(() => {
    latest.current = title;
    const element = field.current;
    if (element === null) return;
    if (document.activeElement !== element && element.value !== title) {
      element.value = title;
    }
    fitToText(element);
  });

  if (!editable) {
    return <h1 className="zeke-doc-title">{title === "" ? "Untitled" : title}</h1>;
  }

  const commit = (element: HTMLTextAreaElement) => {
    const next = cleanTitle(element.value);
    if (next !== cleanTitle(start.current)) {
      start.current = element.value;
      renamed.current = true;
      onRename(next);
    }
  };

  return (
    <textarea
      ref={field}
      className="zeke-doc-title"
      aria-label="Title"
      rows={1}
      defaultValue={title}
      maxLength={docTitleMaxLength}
      placeholder="Untitled"
      onFocus={(event: FocusEvent<HTMLTextAreaElement>) => {
        start.current = event.currentTarget.value;
        renamed.current = false;
      }}
      onBlur={(event: FocusEvent<HTMLTextAreaElement>) => {
        const element = event.currentTarget;
        commit(element);
        if (!renamed.current && element.value !== latest.current) {
          // Left unchanged: the screen's title, which may have changed meanwhile.
          element.value = latest.current;
          fitToText(element);
        }
      }}
      onInput={(event: FormEvent<HTMLTextAreaElement>) => {
        const element = event.currentTarget;
        // A pasted line break stays out of the title.
        if (element.value.includes("\n")) {
          element.value = element.value.replace(/\n/g, " ");
        }
        fitToText(element);
      }}
      onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === "Enter") {
          // Return leaves the title for the start of the body.
          event.preventDefault();
          commit(event.currentTarget);
          editorRef.current?.focus("start");
        }
      }}
    />
  );
}

/** What the chip names a link by: its site, or the address an email goes to. */
const linkLabel = (href: string) => {
  try {
    const url = new URL(href);
    return url.protocol === "mailto:" ? url.pathname : url.host;
  } catch {
    return href;
  }
};

/** Keeps the focus where it is: tapping the chip leaves the caret, and the keyboard, up. */
const keepFocus = (event: PointerEvent | ReactMouseEvent) => event.preventDefault();

/**
 * While editing, a tap on a link only places the caret (the editor opens
 * one on Cmd/Ctrl-click, which a phone has no way to do). With the caret
 * on a safe link, this chip under its line offers to open it.
 */
function LinkChip({
  editorRef,
  onOpen,
}: {
  readonly editorRef: RefObject<DocEditorHandle | null>;
  readonly onOpen: (href: string) => void;
}) {
  const [link, setLink] = useState<{ readonly href: string; readonly top: number } | null>(null);
  const chip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // The editor's handle is set before this effect runs: it is the page's sibling before this.
    const editor = editorRef.current?.getEditor();
    if (editor === undefined) return undefined;
    const read = () => {
      const raw: unknown = editor.isActive("link") ? editor.getAttributes("link")["href"] : null;
      const href = typeof raw === "string" ? raw.trim() : "";
      // The page holds the chip, and places it: the chip has no layout while hidden.
      const page = chip.current?.parentElement;
      if (!editor.isFocused || !isSafeDocLinkUrl(href) || page === null || page === undefined) {
        setLink(null);
        return;
      }
      const caret = editor.view.coordsAtPos(editor.state.selection.from);
      // Derived: 8pt under the caret's line, in the page's own coordinates.
      const top = caret.bottom - page.getBoundingClientRect().top + 8;
      setLink((shown) => (shown?.href === href && shown.top === top ? shown : { href, top }));
    };
    read();
    editor.on("selectionUpdate", read);
    editor.on("update", read);
    editor.on("focus", read);
    editor.on("blur", read);
    return () => {
      editor.off("selectionUpdate", read);
      editor.off("update", read);
      editor.off("focus", read);
      editor.off("blur", read);
    };
  }, [editorRef]);

  return (
    <div
      ref={chip}
      className="zeke-link-chip"
      hidden={link === null}
      style={link === null ? undefined : { top: `${String(link.top)}px` }}
    >
      <span className="zeke-link-chip__label">{link === null ? "" : linkLabel(link.href)}</span>
      <button
        type="button"
        className="zeke-link-chip__open"
        aria-label={link === null ? "Open link" : `Open ${linkLabel(link.href)}`}
        onPointerDown={keepFocus}
        onMouseDown={keepFocus}
        onClick={() => {
          if (link !== null) onOpen(link.href);
        }}
      >
        Open
      </button>
    </div>
  );
}

function EditorPage({
  shown,
  comments,
  changes,
  onSelectComment,
  copyText,
  send,
  editorRef,
  reportToolbar,
  reportCommentSelection,
  remoteCursors,
  reportCursor,
  media,
  requestBlockComment,
}: {
  readonly shown: Shown;
  readonly comments: ShownComments;
  readonly changes: ReadonlyArray<DocChangeMark>;
  readonly onSelectComment: (commentId: string) => void;
  readonly copyText: (text: string) => Promise<void>;
  readonly send: (message: EditorToNativeMessage) => void;
  readonly editorRef: RefObject<DocEditorHandle | null>;
  readonly reportToolbar: (state: ToolbarState) => void;
  readonly reportCommentSelection: (canComment: boolean) => void;
  readonly remoteCursors: RemoteCursorStore;
  readonly reportCursor: (cursor: LocalCursor | null) => void;
  readonly media: PageMedia;
  readonly requestBlockComment: (target: DocBlockCommentTarget) => void;
}) {
  const { ydoc, config, draftRange } = shown;
  const commenting = config.mode !== "view" && config.showComments;
  return (
    <main className="zeke-doc-page">
      <DocTitle
        title={config.title}
        editable={config.mode === "edit"}
        editorRef={editorRef}
        onRename={(title) => send({ type: "rename", title })}
      />
      {config.meta === "" ? null : <p className="zeke-doc-meta">{config.meta}</p>}
      <DocEditor
        // A snapshot brings a new Y.Doc: a new editor for it.
        key={ydoc.guid}
        ydoc={ydoc}
        mode={config.mode}
        showComments={config.showComments}
        placeholder={config.placeholder}
        // iOS's selection menu and the bar above the keyboard take their place.
        showSelectionToolbar={false}
        showSlashMenu={false}
        editorRef={editorRef}
        draftCommentRange={draftRange}
        openCommentIds={comments.openIds}
        activeCommentId={comments.activeId}
        changeMarks={changes}
        copyText={copyText}
        onSelectComment={onSelectComment}
        onOpenLink={(href) => send({ type: "openLink", href })}
        remoteCursors={remoteCursors}
        onLocalCursorChange={reportCursor}
        fitCursorFlags
        // The screen's sheet takes the image's toolbar and handles' place.
        showImageToolbar={false}
        imageAdapter={media.imageAdapter}
        // Only an editor's pasted link has the server read its page.
        linkPreviewAdapter={config.mode === "edit" ? media.editingPreviews : media.readOnlyPreviews}
        openBlockComments={comments.blocks}
        draftCommentBlockId={commenting ? comments.draftBlockId : null}
        {...(commenting ? { onRequestBlockComment: requestBlockComment } : {})}
      />
      {config.mode === "edit" ? (
        // Keyed by the doc: a snapshot brings a new editor to watch.
        <>
          <LinkChip
            key={`link:${ydoc.guid}`}
            editorRef={editorRef}
            onOpen={(href) => send({ type: "openLink", href })}
          />
          <ToolbarReporter
            key={`toolbar:${ydoc.guid}`}
            editorRef={editorRef}
            report={reportToolbar}
          />
        </>
      ) : null}
      {commenting ? (
        <CommentSelectionReporter
          key={`comment-selection:${ydoc.guid}`}
          editorRef={editorRef}
          report={reportCommentSelection}
        />
      ) : null}
    </main>
  );
}

/**
 * Mounts the editor in `container` and answers the screen's messages
 * through `receive`. Says `ready` once mounted; nothing shows before the
 * first `snapshot`.
 */
export const startEditorHost = ({ container, post }: EditorHostOptions) => {
  let shown: Shown | null = null;
  let comments: ShownComments = noComments;
  let changes = noChanges;
  const listeners = new Set<() => void>();
  const editorRef: RefObject<DocEditorHandle | null> = { current: null };
  let pending: Array<Uint8Array> = [];
  let flushScheduled = false;
  let stopUpdates: () => void = nothing;
  /** A comment to bring into view once a doc shows: asked before the first snapshot. */
  let pendingScroll: string | null = null;

  const send = (message: EditorToNativeMessage) => post(encodeMessage(message));

  const copyText = (text: string) => {
    send({ type: "copyText", text });
    return Promise.resolve();
  };

  const media = createPageMedia({ send, canResolve: () => shown?.config.mode === "edit" });

  /** Someone who may comment asked to comment on a whole image. */
  const requestBlockComment = (target: DocBlockCommentTarget) => {
    if (shown === null || shown.config.mode === "view" || !shown.config.showComments) return;
    send({ type: "blockCommentRequested", blockId: target.blockId, quote: target.quote });
  };

  /** Scrolls to the comment asked for, once the editor shows a doc; never a viewer's. */
  const scrollToPending = () => {
    const handle = editorRef.current;
    if (pendingScroll === null || shown === null || handle === null) return;
    const commentId = pendingScroll;
    pendingScroll = null;
    if (shown.config.mode !== "view") handle.scrollToComment(commentId);
  };

  const remoteCursors = createRemoteCursorStore();
  /** The person's caret, from the editor (throttled there), or `null` when it has none. */
  const reportCursor = (cursor: LocalCursor | null) =>
    send({ type: "cursor", anchor: cursor?.anchor ?? null, head: cursor?.head ?? null });

  const reportError = (reason: EditorErrorReason) => send({ type: "error", reason });

  /** The bar's state the screen has: a new one goes only when it differs. */
  let toolbar: ToolbarState | null = null;
  const reportToolbar = (state: ToolbarState) => {
    if (toolbar !== null && sameToolbarState(toolbar, state)) return;
    toolbar = state;
    send({ type: "toolbarState", state });
  };

  let commentSelection = false;
  const reportCommentSelection = (canComment: boolean) => {
    if (commentSelection === canComment) return;
    commentSelection = canComment;
    send({ type: "commentSelection", canComment });
  };

  /**
   * Comment was tapped: the text selected on the page, which is the
   * person's selection even where the body only reads (it never takes the
   * focus, so the editor's own selection stays put), else the editor's
   * while the body has the focus: with the title's, the editor's is an
   * old one. Never for a viewer.
   */
  const requestComment = () => {
    const editor = editorRef.current?.getEditor();
    if (shown === null || editor === undefined) return;
    if (shown.config.mode === "view" || !shown.config.showComments) return;
    const { selection } = editor.state;
    const range =
      domSelectionRange(editor.view, document.getSelection()) ??
      (!selection.empty && editor.view.hasFocus()
        ? { from: selection.from, to: selection.to }
        : null);
    const result =
      range === null
        ? ({ ok: false, reason: "empty" } as const)
        : commentableSelectionOf(editor, range.from, range.to);
    send(
      result.ok
        ? { type: "commentRequested", selection: result.selection }
        : { type: "commentUnavailable", reason: result.reason },
    );
  };

  /**
   * Whether the body had the focus when the last touch began: a tap on
   * commented text then only moves the caret of someone typing.
   */
  let typingAtPress = false;
  const onPress = () => {
    typingAtPress = editorRef.current?.getEditor().view.hasFocus() ?? false;
  };
  document.addEventListener("pointerdown", onPress, true);
  document.addEventListener("touchstart", onPress, { capture: true, passive: true });

  /** A tap on an open comment's text: the screen opens its thread. */
  const selectComment = (commentId: string) => {
    if (shown === null || shown.config.mode === "view" || !shown.config.showComments) return;
    if (!comments.openIds.has(commentId)) return;
    if (shown.config.mode === "edit") {
      if (typingAtPress) return;
      // The tap also focused the body: the keyboard stays down under the thread.
      setTimeout(() => editorRef.current?.getEditor().commands.blur(), 0);
    }
    send({ type: "commentSelected", commentId });
  };

  /** Posts this task's local edits as one update, after the keystroke has drawn. */
  const flushLocal = () => {
    flushScheduled = false;
    const updates = pending;
    pending = [];
    if (updates.length === 0) {
      return;
    }
    const merged = updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
    send({ type: "update", update: bytesToBase64(merged) });
  };

  /** Shows `next` before answering: the editor is on the page once a snapshot is taken. */
  const show = (next: Shown | null, nextComments: ShownComments = comments) => {
    shown = next;
    comments = nextComments;
    flushSync(() => {
      for (const listener of listeners) {
        listener();
      }
    });
  };

  /** A change to the shown Y.Doc: the person's own goes to the screen; the room's never. */
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === remoteOrigin) {
      return;
    }
    if (shown === null || shown.config.mode !== "edit") {
      // Only an editor's own edits leave the page; the screen refuses others too.
      return;
    }
    pending.push(update);
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flushLocal);
    }
  };

  const watch = (ydoc: Y.Doc) => {
    ydoc.on("update", onUpdate);
    return () => ydoc.off("update", onUpdate);
  };

  const replaceDoc = (bytes: Uint8Array, config: EditorConfig) => {
    // Edits made on the copy being replaced are dropped with it.
    pending = [];
    const ydoc = new Y.Doc();
    try {
      Y.applyUpdate(ydoc, bytes, remoteOrigin);
    } catch {
      ydoc.destroy();
      reportError("snapshot");
      return;
    }
    stopUpdates();
    const previous = shown?.ydoc;
    stopUpdates = watch(ydoc);
    applyTheme(document.documentElement, config.theme);
    show({ ydoc, config, draftRange: null });
    previous?.destroy();
  };

  const receive = (text: string) => {
    const message = readNativeToEditor(text);
    if (message === undefined || media.receive(message)) {
      return;
    }
    switch (message.type) {
      case "snapshot": {
        const bytes = base64ToBytes(message.update);
        if (bytes === undefined) {
          reportError("snapshot");
          return;
        }
        replaceDoc(bytes, message.config);
        scrollToPending();
        return;
      }
      case "update": {
        const bytes = base64ToBytes(message.update);
        if (shown === null || bytes === undefined) {
          return;
        }
        try {
          Y.applyUpdate(shown.ydoc, bytes, remoteOrigin);
        } catch {
          reportError("update");
        }
        return;
      }
      case "config":
        if (shown !== null) {
          applyTheme(document.documentElement, message.config.theme);
          show({ ...shown, config: message.config });
        }
        return;
      case "blur":
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        editorRef.current?.getEditor().commands.blur();
        return;
      case "command": {
        const editor = editorRef.current?.getEditor();
        if (shown === null || editor === undefined || shown.config.mode !== "edit") return;
        runCommand(editor, message.command, (why) => send({ type: "linkRejected", message: why }));
        return;
      }
      case "requestComment":
        requestComment();
        return;
      case "draftComment":
        if (shown !== null) {
          show({ ...shown, draftRange: message.range });
        }
        return;
      case "cursors":
        remoteCursors.replace(message.cursors);
        return;
      case "comments": {
        const next: ShownComments = {
          openIds: new Set(message.openIds),
          activeId: message.activeId,
          blocks: new Map(message.blocks.map((block) => [block.blockId, block.commentIds])),
          draftBlockId: comments.draftBlockId,
        };
        if (shown === null) {
          // Kept for the snapshot to come.
          comments = next;
        } else {
          show(shown, next);
        }
        return;
      }
      case "changeMarks":
        changes = message.marks;
        // Else kept for the snapshot to come.
        if (shown !== null) show(shown);
        return;
      case "scrollToChange":
        // Once the earlier wording is laid out.
        requestAnimationFrame(() => editorRef.current?.scrollToChange(message.group));
        return;
      case "draftBlockComment": {
        const next = { ...comments, draftBlockId: message.blockId };
        if (shown === null) comments = next;
        else show(shown, next);
        return;
      }
      case "scrollToComment":
        pendingScroll = message.commentId;
        scrollToPending();
        return;
      case "insertImage":
        if (shown?.config.mode === "edit") editorRef.current?.insertImage(message.image);
        return;
      case "replaceImage":
        if (shown?.config.mode === "edit") {
          editorRef.current?.setImage(message.blockId, message.image);
        }
        return;
      case "updateImage":
        if (shown?.config.mode === "edit") {
          editorRef.current?.updateImageAttrs(message.blockId, message.patch);
        }
        return;
      case "deleteBlock":
        if (shown?.config.mode === "edit") editorRef.current?.deleteBlock(message.blockId);
        return;
      default:
        return;
    }
  };

  function App() {
    const current = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => shown,
    );
    const currentComments = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => comments,
    );
    const currentChanges = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => changes,
    );
    return current === null ? null : (
      <EditorPage
        shown={current}
        comments={currentComments}
        changes={currentChanges}
        copyText={copyText}
        onSelectComment={selectComment}
        send={send}
        editorRef={editorRef}
        reportToolbar={reportToolbar}
        reportCommentSelection={reportCommentSelection}
        remoteCursors={remoteCursors}
        reportCursor={reportCursor}
        media={media}
        requestBlockComment={requestBlockComment}
      />
    );
  }

  // The screen shows "Done" while the keyboard is up for the title or the
  // body, and the formatting bar only for the body.
  let focused = false;
  let bodyFocused = false;
  const onFocusChange = () => {
    const now = container.contains(document.activeElement);
    const body =
      now && (editorRef.current?.getEditor().view.dom.contains(document.activeElement) ?? false);
    if (now !== focused || body !== bodyFocused) {
      focused = now;
      bodyFocused = body;
      send({ type: "focus", focused: now, body });
    }
  };
  // `focusout` fires before the next element has the focus: read it a task later.
  const onFocusOut = () => setTimeout(onFocusChange, 0);
  document.addEventListener("focusin", onFocusChange);
  document.addEventListener("focusout", onFocusOut);

  const root = createRoot(container, {
    onUncaughtError: () => reportError("render"),
  });
  flushSync(() => root.render(<App />));
  send({ type: "ready" });

  return { receive };
};
