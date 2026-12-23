import type { BoardEditorHandle, BoardFullness, BoardStatus } from "@zeke/board-editor";
import type { WhiteboardLook } from "@zeke/shared/whiteboard";
import {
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
import { useBoardCanvas } from "../lib/boardCanvas.ts";
import { boardConnectionsOf } from "../lib/boardPresence.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { documentPageViewOf } from "../lib/documentPageView.ts";
import { useBoardPictures } from "../lib/useBoardPictures.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, shallowEqual, useDocSessionValue } from "../lib/useDocSession.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { SavedCopyNotice } from "./deck-banners.tsx";
import { EditorPresence, type PresencePick } from "./doc-presence.tsx";
import { DocsSidebarToggle } from "./docs-sidebar-toggle.tsx";
import {
  DocumentBar,
  documentBarOf,
  type DocumentBarState,
  type DocumentBarWords,
} from "./document-bars.tsx";
import {
  DocumentFrame,
  type DocumentFrameState,
  useDocumentAttempt,
  useDocumentFrame,
} from "./document-frame.tsx";
import {
  DocumentFailed,
  DocumentSyncWord,
  DocumentTitle,
  isOutsideSpaces,
} from "./document-header.tsx";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { BoardLookSwitch, WhiteboardHeaderActions } from "./whiteboard-page-actions.tsx";

/**
 * A whiteboard in a Space, or a private one: its header, then the canvas
 * (`whiteboard-canvas.tsx`, loaded when the first board opens) over the
 * window's Yjs copy of the doc. Edits merge as people make them and offline
 * ones wait in main, as a deck's do, so there is never a conflict to settle.
 *
 * Opens on mount, closes on unmount; the caller keys it by account,
 * workspace and doc. Each Try again is a page and a session of its own.
 */
export function WhiteboardPage(props: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
}) {
  const { attempt, reopen } = useDocumentAttempt();
  return <OpenWhiteboardPage key={attempt} {...props} onReopen={reopen} />;
}

/** What the page shows of the state `ydoc`'s board last told; not its zoom, which changes with every wheel turn. */
interface ShownStatus {
  readonly ydoc: Y.Doc | null;
  readonly look: WhiteboardLook;
  readonly canEdit: boolean;
  readonly isNewerFormat: boolean;
  readonly level: BoardFullness["level"];
}

function OpenWhiteboardPage({
  entry,
  docs,
  docId,
  notices,
  onReopen,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  onReopen: () => void;
}) {
  const frame = useDocumentFrame(entry, docs, docId, { kind: "whiteboard" });
  const { store } = frame;
  const board = useRef<BoardEditorHandle>(null);
  const ydoc = useDocSessionValue(store, (snapshot) => snapshot.ydoc);
  const [told, setTold] = useState<ShownStatus | null>(null);
  const onStatus = useCallback(
    ({ look, canEdit, isNewerFormat, fullness }: BoardStatus) => {
      const next = { ydoc, look, canEdit, isNewerFormat, level: fullness.level };
      setTold((shown) => (shallowEqual(shown, next) ? shown : next));
    },
    [ydoc],
  );
  // A replaced copy's board says nothing of the new one.
  const status = told?.ydoc === ydoc ? told : null;
  const [pictureProblem, setPictureProblem] = useState<string | null>(null);
  const place = { accountId: entry.accountId, workspaceId: entry.workspace.id, docId };
  const pictures = useBoardPictures(place, setPictureProblem);
  useDroppedCommentFocus(docs, docId);
  const isShared = frame.doc !== undefined && !isOutsideSpaces(frame.doc);
  const isOpen = status !== null && frame.gone === null;
  return (
    <DocumentFrame
      frame={frame}
      header={
        <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-3.5">
          <DocsSidebarToggle />
          <DocumentTitle frame={frame} docs={docs} docId={docId} edited={frame.gone === null} />
          {isShared && frame.gone === null ? (
            <BoardFaces store={store} userId={entry.accountId} board={board} />
          ) : null}
          <DocumentSyncWord store={store} />
          {frame.gone !== null ? null : (
            <WhiteboardHeaderActions
              entry={entry}
              doc={frame.doc}
              docs={docs}
              store={store}
              look={
                isOpen ? (
                  <BoardLookSwitch
                    look={status.look}
                    canChange={status.canEdit}
                    onChange={(look) => board.current?.setLook(look)}
                  />
                ) : null
              }
            />
          )}
        </header>
      }
      notices={null}
    >
      <div className="px-4 pt-2 empty:hidden">
        {notices}
        {pictureProblem === null ? null : (
          <div className="flex items-center gap-3 pb-2 text-[13px]/5">
            <Notice text={pictureProblem} />
            <Button variant="ghost" size="md" onClick={() => setPictureProblem(null)}>
              Dismiss
            </Button>
          </div>
        )}
      </div>
      <WhiteboardBanners frame={frame} docs={docs} docId={docId} status={status} />
      {ydoc === null ? (
        <WhiteboardLoading title={docTitleOf(frame.title)} />
      ) : (
        <WhiteboardBody
          // A new copy (refused or unsent edits were dropped) loads again before it shows.
          key={ydoc.guid}
          ydoc={ydoc}
          frame={frame}
          docId={docId}
          pictures={pictures}
          board={board}
          onStatus={onStatus}
          onReopen={onReopen}
        />
      )}
    </DocumentFrame>
  );
}

function WhiteboardBody({
  ydoc,
  frame,
  docId,
  pictures,
  board,
  onStatus,
  onReopen,
}: {
  ydoc: Y.Doc;
  frame: DocumentFrameState;
  docId: string;
  pictures: ReturnType<typeof useBoardPictures>;
  board: RefObject<BoardEditorHandle | null>;
  onStatus: (status: BoardStatus) => void;
  onReopen: () => void;
}) {
  const { store } = frame;
  const error = useDocSessionValue(store, (snapshot) => snapshot.error);
  const state = useDocSessionValue(store, (snapshot) => snapshot.state);
  const canvas = useBoardCanvas();
  const [everReady, setEverReady] = useState(false);
  const view = documentPageViewOf({
    error,
    state,
    // Anything at all: a board with nothing on it still holds its look (`newSpaceDocs.ts`).
    hasContent: ydoc.store.clients.size > 0,
    everReady,
  });
  if (view === "ready" && !everReady) {
    setEverReady(true);
  }
  if (view === "failed" || canvas === "failed") {
    return (
      <DocumentFailed
        kind="whiteboard"
        error={view === "failed" ? error : "Something went wrong while opening it."}
        spaceName={frame.space?.name ?? null}
        onTryAgain={onReopen}
        onBackToSpace={frame.backToSpace}
      />
    );
  }
  if (view === "loading" || canvas === null) {
    return <WhiteboardLoading title={docTitleOf(frame.title)} />;
  }
  return (
    <canvas.WhiteboardCanvas
      store={store}
      ydoc={ydoc}
      docId={docId}
      canEdit={state?.canEdit === true}
      pictures={pictures}
      board={board}
      onStatus={onStatus}
    />
  );
}

/**
 * Who else is here; a face goes to where its person is on the board, and is
 * a button only while they are somewhere on it.
 */
function BoardFaces({
  store,
  userId,
  board,
}: {
  store: DocSessionStore;
  userId: string;
  board: RefObject<BoardEditorHandle | null>;
}) {
  // As one string: cursors move many times a second, who has one rarely changes.
  const placed = useSyncExternalStore(store.cursors.subscribe, () => {
    const cursors = store.cursors.get();
    const ids = new Set([...cursors.values()].map((cursor) => cursor.userId));
    return [...ids]
      .filter((id) => boardConnectionsOf(cursors, id).length > 0)
      .toSorted()
      .join(" ");
  });
  const pick = useMemo((): PresencePick => {
    const people = new Set(placed.split(" "));
    return {
      label: (name) => `Go to ${name}`,
      of: (personId) =>
        people.has(personId)
          ? () => {
              boardConnectionsOf(store.cursors.get(), personId).some(
                (connectionId) => board.current?.showPerson(connectionId) === true,
              );
            }
          : undefined,
    };
  }, [placed, store, board]);
  return <EditorPresence store={store} userId={userId} fadeWhileAway pick={pick} />;
}

/** A full board's words where the person can still make room, and where nothing more is taken. */
const barWords: Readonly<Record<"can-edit" | "locked", DocumentBarWords>> = {
  "can-edit": {
    sizeNear: "This whiteboard is nearly full.",
    sizeNearAdvice: "Deleting what you no longer need, or starting another one, will make room.",
    sizeReached: "This whiteboard is full.",
    sizeReachedStill: "Delete something to make room, or carry on in a new whiteboard.",
  },
  locked: {
    sizeNear: "This whiteboard is nearly full.",
    sizeNearAdvice: "Deleting what is no longer needed will make room.",
    sizeReached: "This whiteboard has reached its size limit. New edits can't be saved.",
    sizeReachedStill: "You can still read it.",
  },
};

/**
 * The bars and banners under the header, as a deck's: a rescue, how full
 * the board is (its bytes, as main weighs them, or its items, as the canvas
 * counts them), else the document's own (`DocBanners`).
 */
function WhiteboardBanners({
  frame,
  docs,
  docId,
  status,
}: {
  frame: DocumentFrameState;
  docs: DocsController;
  docId: string;
  status: ShownStatus | null;
}) {
  const { store } = frame;
  const own = useDocSessionValue(store, documentBarOf, shallowEqual);
  const isUnsupported = useDocSessionValue(
    store,
    (snapshot) => snapshot.state?.unsupportedFormat === true,
  );
  const sessionTakesEdits = useDocSessionValue(
    store,
    (snapshot) => snapshot.state?.canEdit === true,
  );
  const canEdit = sessionTakesEdits && status?.canEdit !== false;
  const level = status?.level ?? "roomy";
  const bar: DocumentBarState =
    own?.kind === "rescue" || own?.kind === "size-reached"
      ? own
      : level === "full"
        ? { kind: "size-reached" }
        : level === "nearly-full"
          ? { kind: "size-near" }
          : own;
  // The canvas says so itself when the board names the newer format.
  const isSaidOnCanvas = isUnsupported && status?.isNewerFormat === true;
  return (
    <>
      <DocumentBar
        store={store}
        kind="whiteboard"
        bar={bar}
        words={barWords[canEdit ? "can-edit" : "locked"]}
        onSaveCopy={() => docs.saveUnsentCopy(docId, frame.title)}
        onDiscard={() => docs.discardUnsent(docId)}
      />
      <SavedCopyNotice docId={docId} />
      <div className="px-4 empty:hidden [&>*]:my-3">
        {own !== null || isSaidOnCanvas ? null : frame.banners}
      </div>
    </>
  );
}

/** An Inbox comment opens its board; no comment shows on one, so the request is only dropped. */
function useDroppedCommentFocus(docs: DocsController, docId: string) {
  const { commentFocus, clearCommentFocus } = docs;
  const request = commentFocus?.docId === docId ? commentFocus.request : null;
  useEffect(() => {
    if (request !== null) clearCommentFocus(request);
  }, [request, clearCommentFocus]);
}

/** Loading (C22a): the page at once, and one quiet line. */
function WhiteboardLoading({ title }: { title: string }) {
  return (
    <div
      role="status"
      aria-label={`Opening ${title}…`}
      className="flex min-h-0 flex-1 items-center justify-center"
    >
      <p className="text-[13px]/[18px] text-muted-foreground">Opening {title}…</p>
    </div>
  );
}
