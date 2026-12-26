import type {
  BoardCommentPlaces,
  BoardComments,
  BoardEditorHandle,
  BoardNewComment,
} from "@zeke/board-editor";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type * as Y from "yjs";
import {
  boardCommentInput,
  boardCommentLabel,
  boardCommentPins,
  boardCommentsView,
} from "../lib/boardComments.ts";
import { commentKeys } from "../lib/commentKeys.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import type { SharePerson } from "../lib/docShare.ts";
import { spaceIdOf } from "../lib/docsSidebar.ts";
import { commentPlacesSettledOf, useAnchoredCommentsSide } from "../lib/useAnchoredCommentsSide.ts";
import { useDocComments } from "../lib/useDocComments.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useDocSessionValue } from "../lib/useDocSession.ts";
import { useNarrowEditor } from "../lib/useNarrowWindow.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type AnchoredCommentsCopy, AnchoredCommentsPanel } from "./anchored-comments-panel.tsx";
import { NewCommentBox } from "./comment-thread.tsx";
import type { CommentsButtonState } from "./comments-button.tsx";
import type { DocumentFrameState } from "./document-frame.tsx";
import { isOutsideSpaces } from "./document-header.tsx";
import { useShortcutHint } from "./ui/shortcuts.tsx";

const copy: AnchoredCommentsCopy = {
  summary: (_mode, open) => `This board · ${open} open`,
  switchTo: null,
  resolved: (_mode, count) => `Resolved ${count}`,
  hideResolved: "Hide resolved",
  scopeHeading: () => null,
  empty: () => "No open comments.",
  loading: "Loading comments…",
};

/** A whiteboard's comments in its page. */
export interface WhiteboardComments {
  /** For the canvas; `undefined` for who may not comment, who gets nothing of them. */
  readonly canvas: BoardComments | undefined;
  /** The header's button; `null` for who may not comment. */
  readonly button: CommentsButtonState | null;
  /** The threads beside the board; `null` while shut. */
  readonly panel: ReactNode;
  readonly isOpen: boolean;
  readonly close: () => void;
}

/** A comment being written. Another one, or the same one on something else, is another `key`. */
interface Draft extends BoardNewComment {
  readonly key: number;
  /** Written here before the person left the board: the focus stays where it is. */
  readonly isFromBefore: boolean;
}

/**
 * The comments of a whiteboard in a Space, for who may comment on it, as a
 * deck's: nothing is asked for or shown for a viewer or on a private
 * board. The room's role counts, never the list's, which may still say
 * edit for someone the room now has as a viewer.
 *
 * The canvas says where each comment stands and in what order; the threads
 * are numbered here, for the list and the pins alike. What someone writes
 * and has not sent stays with the board while the app runs, whatever
 * closes its box, but Cancel.
 */
export function useWhiteboardComments({
  entry,
  docs,
  docId,
  frame,
  ydoc,
  board,
  people,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  frame: DocumentFrameState;
  ydoc: Y.Doc | null;
  board: RefObject<BoardEditorHandle | null>;
  /** The workspace's people, for `@`. */
  people: ReadonlyArray<SharePerson>;
}): WhiteboardComments {
  const { doc, store } = frame;
  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const canComment = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).canComment,
  );
  const enabled = canComment && doc !== undefined && spaceIdOf(doc) !== null && frame.gone === null;
  const role = useDocSessionValue(store, (snapshot) => snapshot.state?.role ?? null);
  const controller = useDocComments({ accountId, workspaceId, docId, canComment: enabled });

  const [told, setTold] = useState<{
    readonly ydoc: Y.Doc | null;
    readonly places: BoardCommentPlaces;
  } | null>(null);
  const onPlaces = useCallback((places: BoardCommentPlaces) => setTold({ ydoc, places }), [ydoc]);
  // A replaced copy's canvas says nothing of the new one.
  const places = enabled && told?.ydoc === ydoc ? told.places : null;

  const isSettled = useDocSessionValue(store, (snapshot) => commentPlacesSettledOf(snapshot.state));
  const focus = docs.commentFocus?.docId === docId ? docs.commentFocus : null;
  // This computer's copy may not have an Inbox comment's place yet: it waits for the room's.
  const placeWaits =
    focus !== null && (places === null || (!isSettled && !places.has(focus.commentId)));
  const isNarrow = useNarrowEditor();
  const side = useAnchoredCommentsSide({
    canComment: enabled,
    opensAtFirst: role === "comment" && !isNarrow,
    focus,
    refusesFocus: role === "view" || isOutsideSpaces(doc),
    loading: controller.loading || placeWaits,
    modeOf: () => "all",
    clearFocus: docs.clearCommentFocus,
  });
  const { activeCommentId, focusThread, select, reveal, revealed, setOpen } = side;

  const view = useMemo(
    () => (enabled ? boardCommentsView(controller.comments, places ?? new Map()) : null),
    [enabled, controller.comments, places],
  );
  const pins = useMemo(
    () => (view === null ? [] : boardCommentPins(view, activeCommentId)),
    [view, activeCommentId],
  );

  // After the list has opened beside the board, which takes some of its width.
  useEffect(() => {
    if (activeCommentId !== null) board.current?.showComment(activeCommentId);
  }, [activeCommentId, board]);
  useEffect(() => {
    if (reveal === null) return;
    board.current?.showComment(reveal.commentId);
    revealed(reveal.request);
  }, [reveal, revealed, board]);
  const selectThread = useCallback(
    (commentId: string) => {
      select(commentId);
      board.current?.showComment(commentId);
    },
    [select, board],
  );

  /** What had the focus before the comments opened, for Escape. */
  const focusBefore = useRef<Element | null>(null);
  const onOpen = useCallback(
    (commentId: string) => {
      focusBefore.current = document.activeElement;
      focusThread(commentId);
    },
    [focusThread],
  );
  const closeByKey = () => {
    const before = focusBefore.current;
    setOpen(false);
    if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    else board.current?.focus();
  };

  // The box is open while there is a place for it: a send that succeeds clears that place, though
  // the box it went from may be gone, and this be another, opened as the person came back.
  const { createComment, drafts } = controller;
  const { boardPlace, newComment } = drafts;
  const kept = useSyncExternalStore(boardPlace.subscribe, boardPlace.get);
  const [before] = useState(() =>
    newComment.get().value.text.trim() === "" ? null : boardPlace.get(),
  );
  const [started, setStarted] = useState<{
    readonly comment: BoardNewComment | null;
    readonly key: number;
  }>({ comment: null, key: 0 });
  const draft = useMemo((): Draft | null => {
    if (kept === null || (kept !== started.comment && kept !== before)) return null;
    return { ...kept, key: started.key, isFromBefore: kept !== started.comment };
  }, [kept, started, before]);
  // Read when a send is answered: the person may have closed the box, or begun another, meanwhile.
  const openDraftKey = useRef<number | null>(null);
  useEffect(() => {
    openDraftKey.current = draft?.key ?? null;
  }, [draft]);
  // A box left with nothing written in it is not opened again.
  useEffect(
    () => () => {
      if (newComment.get().value.text.trim() === "") boardPlace.set(null);
    },
    [newComment, boardPlace],
  );
  const closeDraft = useCallback(() => boardPlace.set(null), [boardPlace]);
  const onStart = useCallback(
    (comment: BoardNewComment) => {
      boardPlace.set(comment);
      setStarted(({ key }) => ({ comment, key: key + 1 }));
    },
    [boardPlace],
  );

  const you = useMemo(
    () => ({ userId: accountId, name: people.find((person) => person.isYou)?.name ?? "You" }),
    [accountId, people],
  );
  const keyHint = useShortcutHint(commentKeys);
  const keys = useMemo(
    () => ({ label: keyHint.text, aria: keyHint.ariaKeyshortcuts }),
    [keyHint.text, keyHint.ariaKeyshortcuts],
  );
  const canvas = useMemo((): BoardComments | undefined => {
    if (!enabled) return undefined;
    return {
      pins,
      openId: activeCommentId,
      onOpen,
      onPlaces,
      onStart,
      keys,
      draft:
        draft === null
          ? null
          : {
              place: draft.place,
              box: (label) => (
                <NewCommentBox
                  key={draft.key}
                  label={label}
                  you={you}
                  people={people}
                  kept={newComment}
                  autoFocus={!draft.isFromBefore}
                  onSend={async (body, mentionedUserIds) => {
                    const place = boardPlace.get();
                    const error = await createComment(
                      boardCommentInput(draft, body, mentionedUserIds),
                      (made) => {
                        if (openDraftKey.current === draft.key) focusThread(made.id);
                      },
                    );
                    if (error === null && boardPlace.get() === place) boardPlace.set(null);
                    return error;
                  }}
                  onEscape={closeDraft}
                  onCancel={closeDraft}
                />
              ),
            },
    };
  }, [
    enabled,
    pins,
    activeCommentId,
    onOpen,
    onPlaces,
    onStart,
    keys,
    draft,
    you,
    people,
    boardPlace,
    newComment,
    createComment,
    focusThread,
    closeDraft,
  ]);

  const toggle = () => {
    focusBefore.current = document.activeElement;
    side.toggle();
  };
  return {
    canvas,
    button:
      view === null ? null : { open: side.open, openCount: view.counts.open, onToggle: toggle },
    isOpen: side.open,
    close: side.close,
    panel:
      view === null || !side.open ? null : (
        <aside
          aria-label="Comments"
          onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
            // A field's own Escape (its list of people) puts that away first and stops there.
            if (event.key !== "Escape" || event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            closeByKey();
          }}
          className="flex w-[296px] shrink-0 flex-col border-l border-pane-border bg-background"
        >
          <AnchoredCommentsPanel
            view={view}
            mode="all"
            onModeChange={side.setMode}
            copy={copy}
            labelOf={(thread) => boardCommentLabel(thread, places ?? new Map())}
            comments={controller}
            people={people}
            activeCommentId={activeCommentId}
            onSelectComment={selectThread}
            focusRequest={side.focusRequest}
          />
        </aside>
      ),
  };
}
