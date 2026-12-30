import type {
  BoardCardHost,
  BoardChangedItem,
  BoardComments,
  BoardEditorHandle,
  BoardFullness,
  BoardStatus,
} from "@zeke/board-editor";
import { docAgentChangedItems } from "@zeke/shared/docAgentRunsView";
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
import { boardNotDuplicated } from "../../whiteboardIpc.ts";
import type { BoardExportFormat } from "../lib/boardExport.ts";
import { useBoardCanvas } from "../lib/boardCanvas.ts";
import { isCommentKey } from "../lib/commentKeys.ts";
import type { DocShareSources } from "../lib/docShare.ts";
import { boardConnectionsOf } from "../lib/boardPresence.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { documentPageViewOf } from "../lib/documentPageView.ts";
import { type BoardCardSources, useBoardCards } from "../lib/useBoardCards.ts";
import { useBoardPictures } from "../lib/useBoardPictures.ts";
import { useBoardPrivateCopy } from "../lib/useBoardPrivateCopy.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { useDocAgentRuns } from "../lib/useDocAgentRuns.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, shallowEqual, useDocSessionValue } from "../lib/useDocSession.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { SavedCopyNotice } from "./deck-banners.tsx";
import { DocAgentBar } from "./doc-agent-bar.tsx";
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
import { PrivateCopyNotice } from "./private-copy-notice.tsx";
import { Button } from "./ui/button.tsx";
import { WhiteboardExportDialog } from "./whiteboard-export-dialog.tsx";
import { useWhiteboardComments } from "./whiteboard-comments.tsx";
import { useWhiteboardHistory } from "./whiteboard-history.tsx";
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
  /** What its cards need of the window. */
  cardSources: BoardCardSources;
  /** The workspace's people, for `@` in comments. */
  shareSources: DocShareSources;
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
  readonly isEmpty: boolean;
}

function OpenWhiteboardPage({
  entry,
  docs,
  docId,
  notices,
  cardSources,
  shareSources,
  onReopen,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  cardSources: BoardCardSources;
  shareSources: DocShareSources;
  onReopen: () => void;
}) {
  const frame = useDocumentFrame(entry, docs, docId, { kind: "whiteboard" });
  const { store } = frame;
  const board = useRef<BoardEditorHandle>(null);
  const ydoc = useDocSessionValue(store, (snapshot) => snapshot.ydoc);
  const [told, setTold] = useState<ShownStatus | null>(null);
  const onStatus = useCallback(
    ({ look, canEdit, isNewerFormat, fullness, itemCount }: BoardStatus) => {
      const isEmpty = itemCount === 0;
      const next = { ydoc, look, canEdit, isNewerFormat, level: fullness.level, isEmpty };
      setTold((shown) => (shallowEqual(shown, next) ? shown : next));
    },
    [ydoc],
  );
  // A replaced copy's board says nothing of the new one.
  const status = told?.ydoc === ydoc ? told : null;
  const [pictureProblem, setPictureProblem] = useState<string | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  const place = { accountId: entry.accountId, workspaceId: entry.workspace.id, docId };
  const pictures = useBoardPictures(place, setPictureProblem);
  const cards = useBoardCards({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docs,
    sources: cardSources,
  });
  const comments = useWhiteboardComments({
    entry,
    docs,
    docId,
    frame,
    ydoc,
    board,
    people: shareSources.people,
  });
  const history = useWhiteboardHistory({
    entry,
    docs,
    docId,
    frame,
    pictures,
    cards: cards?.host ?? null,
    commentsOpen: comments.isOpen,
    closeComments: comments.close,
  });
  const duplicate = useDuplicateBoard({ docs, docId, title: frame.title, ydoc, say: setSaid });
  const privateCopy = useBoardPrivateCopy({
    source: { ...place, title: docTitleOf(frame.title) },
    frame,
    ydoc,
    cards,
  });
  const [exportFormat, setExportFormat] = useState<BoardExportFormat | null>(null);
  const isShared = frame.doc !== undefined && !isOutsideSpaces(frame.doc);
  const isOpen = status !== null && frame.gone === null;
  const agents = useBoardAgents({ entry, docId, frame, board });
  return (
    <DocumentFrame
      frame={frame}
      header={
        <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-pane-border px-3.5">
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
              isHistoryOpen={history.isOpen}
              onHistory={history.toggle}
              comments={isOpen ? comments.button : null}
              // A board of a newer format may hold what this app would leave out of a copy.
              onDuplicate={isOpen && !status.isNewerFormat ? duplicate : null}
              onPrivateCopy={isOpen && !status.isEmpty ? privateCopy.ask : null}
              onExport={isOpen && cards !== null && history.cover === null ? setExportFormat : null}
              look={
                isOpen && history.cover === null ? (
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
          <div className="flex items-center gap-3 pb-2 text-detail">
            <Notice text={pictureProblem} />
            <Button variant="ghost" size="sm" onClick={() => setPictureProblem(null)}>
              Dismiss
            </Button>
          </div>
        )}
        {said === null ? null : (
          <div className="flex items-center gap-3 pb-2 text-detail">
            {said.kind === "problem" ? (
              <Notice text={said.text} />
            ) : (
              <p role="status" className="text-muted-foreground">
                {said.text}
              </p>
            )}
            {said.kind === "working" ? null : (
              <Button variant="ghost" size="sm" onClick={() => setSaid(null)}>
                Dismiss
              </Button>
            )}
          </div>
        )}
      </div>
      <WhiteboardBanners frame={frame} docs={docs} docId={docId} status={status} />
      <div
        className="flex min-h-0 flex-1"
        onKeyDown={(event) => {
          // From the list of comments too, but not from a new comment being written.
          if (!isCommentKey(event) || isInNewComment(event.target)) return;
          if (comments.canvas === undefined || history.cover !== null) return;
          event.preventDefault();
          board.current?.startComment();
        }}
      >
        <div className="flex min-w-0 flex-1 flex-col">
          {history.cover}
          <div hidden={history.cover !== null} className="relative flex min-h-0 flex-1 flex-col">
            {agents.bar}
            {ydoc === null || cards === null ? (
              <WhiteboardLoading title={docTitleOf(frame.title)} />
            ) : (
              <WhiteboardBody
                // A new copy (refused or unsent edits were dropped) loads again before it shows.
                key={ydoc.guid}
                ydoc={ydoc}
                frame={frame}
                docId={docId}
                changedItems={agents.changedItems}
                coveredTop={agents.coveredTop}
                pictures={pictures}
                cards={cards.host}
                comments={comments.canvas}
                board={board}
                onStatus={onStatus}
                onReopen={onReopen}
              />
            )}
          </div>
        </div>
        {history.panel}
        {isOpen ? comments.panel : null}
      </div>
      {cards === null ? null : (
        <WhiteboardExportDialog
          format={isOpen ? exportFormat : null}
          onClose={() => setExportFormat(null)}
          place={place}
          board={board}
          cards={cards.cards}
          title={docTitleOf(frame.title)}
          onSaved={(fileName) => setSaid({ kind: "done", text: `Saved as ${fileName}.` })}
        />
      )}
      <PrivateCopyNotice
        copy={privateCopy.copy}
        docKind="whiteboard"
        title={docTitleOf(frame.title)}
        spaceName={frame.space?.name ?? null}
        cards={privateCopy.cardCount}
        leftOut={privateCopy.unreadable}
      />
    </DocumentFrame>
  );
}

/** How far the bar of agents' changes stands from the edge of the board. */
const barInset = 12;

/** What agents changed on a Space's board: the bar over it, and what it outlines. */
function useBoardAgents({
  entry,
  docId,
  frame: { store, doc, gone },
  board,
}: {
  entry: AccountWorkspace;
  docId: string;
  frame: DocumentFrameState;
  board: RefObject<BoardEditorHandle | null>;
}): {
  readonly bar: ReactNode;
  readonly changedItems: ReadonlyArray<BoardChangedItem>;
  readonly coveredTop: number;
} {
  const canUndo = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).bodyMode === "edit",
  );
  const canSeeHistory = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, doc?.role).canSeeHistory,
  );
  const { runs, view } = useDocAgentRuns({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    isInSpace: gone === null && typeof doc?.spaceId === "string",
    // By the listed role until the session says, as on a doc's page.
    canEdit: canSeeHistory,
  });
  const [height, setHeight] = useState(0);
  const onResize = useCallback((by: number) => setHeight((before) => before + by), []);
  const { marks } = view;
  const changedItems = useMemo(() => docAgentChangedItems(marks), [marks]);
  const shown = useRef(changedItems);
  useEffect(() => {
    shown.current = changedItems;
  });
  const showChanges = useCallback(
    () => void board.current?.showItems(shown.current.map(({ id }) => id)),
    [board],
  );
  const leave = useCallback(() => board.current?.focus(), [board]);
  const settle = useCallback(() => board.current?.settle(), [board]);
  return {
    changedItems,
    coveredTop: height === 0 ? 0 : height + barInset,
    bar:
      runs === null ? null : (
        <DocAgentBar
          overBoard
          viewerId={entry.accountId}
          view={view}
          runs={runs}
          canUndo={canUndo}
          beforeUndo={settle}
          onResize={onResize}
          onScrollToChange={showChanges}
          onLeave={leave}
        />
      ),
  };
}

function WhiteboardBody({
  ydoc,
  frame,
  docId,
  changedItems,
  coveredTop,
  pictures,
  cards,
  comments,
  board,
  onStatus,
  onReopen,
}: {
  ydoc: Y.Doc;
  frame: DocumentFrameState;
  docId: string;
  changedItems: ReadonlyArray<BoardChangedItem>;
  coveredTop: number;
  pictures: ReturnType<typeof useBoardPictures>;
  cards: BoardCardHost;
  comments: BoardComments | undefined;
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
      changedItems={changedItems}
      coveredTop={coveredTop}
      pictures={pictures}
      cards={cards}
      comments={comments}
      board={board}
      onStatus={onStatus}
    />
  );
}

const isInNewComment = (target: EventTarget): boolean =>
  target instanceof Element && target.closest(".zeke-board-comment") !== null;

/** A line under the header about what the person asked for from the ⋯. */
interface Said {
  readonly kind: "working" | "done" | "problem";
  readonly text: string;
}

/** The board alone: the window's copy still holds what was deleted, for undo, and the comments' places. */
const contentsOf = async (ydoc: Y.Doc): Promise<Uint8Array> => {
  const { readWhiteboardFromYDoc, whiteboardToYjsUpdate } =
    await import("@zeke/doc-format/whiteboardEditing");
  return whiteboardToYjsUpdate(readWhiteboardFromYDoc(ydoc));
};

/**
 * Duplicates the board as this window shows it, unsent edits too, into a
 * new private one, and opens it unless the person left meanwhile; `null`
 * while a copy is being made.
 */
function useDuplicateBoard({
  docs,
  docId,
  title,
  ydoc,
  say,
}: {
  docs: DocsController;
  docId: string;
  title: string;
  ydoc: Y.Doc | null;
  say: (said: Said | null) => void;
}): (() => void) | null {
  const [isCopying, setIsCopying] = useState(false);
  const isShown = useRef(true);
  useEffect(() => {
    isShown.current = true;
    return () => {
      isShown.current = false;
    };
  }, []);
  if (ydoc === null || isCopying) return null;
  return () => {
    setIsCopying(true);
    say({ kind: "working", text: "Duplicating this whiteboard…" });
    void contentsOf(ydoc)
      .then((update) => docs.duplicateWhiteboard({ docId, title: docTitleOf(title), update }))
      .catch(() => ({ ok: false, error: boardNotDuplicated }) as const)
      .then((answer) => {
        if (!isShown.current) return;
        setIsCopying(false);
        say(answer.ok ? null : { kind: "problem", text: answer.error });
        if (answer.ok) docs.open(answer.docId);
      });
  };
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

/** Loading (C22a): the page at once, and one quiet line. */
function WhiteboardLoading({ title }: { title: string }) {
  return (
    <div
      role="status"
      aria-label={`Opening ${title}…`}
      className="flex min-h-0 flex-1 items-center justify-center"
    >
      <p className="text-detail text-muted-foreground">Opening {title}…</p>
    </div>
  );
}
