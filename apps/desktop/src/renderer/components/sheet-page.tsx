import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type DocAgentChangedSheets,
  docAgentChangedSheets,
  docAgentSheetPlaceToShow,
} from "@zeke/shared/docAgentPlaces";
import { parseA1Ref } from "@zeke/shared/studioSheets";
import { LockIcon } from "lucide-react";
import * as Y from "yjs";
import type { DocEncoded } from "../../docsIpc.ts";
import { workbookNotExported } from "../../workbookIpc.ts";
import { docCapabilitiesOf, isEnded } from "../lib/docCapabilities.ts";
import { docTitleOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { takeSheetPlace } from "../lib/documentPlace.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import { canTakePrivateCopyOf, usePrivateCopy } from "../lib/studioPrivateCopy.ts";
import type { SpaceWorkbook } from "../lib/spaceWorkbook.ts";
import { generateNextSheetName } from "../lib/studioSheetsGridModel.ts";
import type { DocShareSources, SharePerson } from "../lib/docShare.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { shallowEqual, useDocSessionValue } from "../lib/useDocSession.ts";
import { useDocVersions } from "../lib/useDocVersions.ts";
import { useNow } from "../lib/useNow.ts";
import {
  makeUseSpaceSheetsSession,
  spaceNewSheetId,
  spaceSheetEditRefused,
} from "../lib/useSpaceSheetsSession.ts";
import { useSessionSheetsPresence } from "../lib/useSheetsPresence.ts";
import { sheetPageViewOf, useSpaceWorkbook, useWorkbookValues } from "../lib/useSpaceWorkbook.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { DocSessionState } from "../../docsIpc.ts";
import {
  DocumentFrame,
  type DocumentFrameState,
  useDocumentAttempt,
  useDocumentFrame,
} from "./document-frame.tsx";
import { KindTile } from "./doc-kind-mark.tsx";
import { docNoticeOf } from "./doc-banners.tsx";
import { DocHistoryPanel } from "./doc-history-panel.tsx";
import { EditorPresence } from "./doc-presence.tsx";
import { SyncWord } from "./doc-save-word.tsx";
import { DocsSidebarToggle } from "./docs-sidebar-toggle.tsx";
import { Notice } from "./notice.tsx";
import { PrivateCopyNotice } from "./private-copy-notice.tsx";
import { SheetHeaderActions } from "./sheet-page-actions.tsx";
import {
  type SheetComments,
  useSheetComments,
  useSheetGridComments,
} from "./sheet-page-comments.tsx";
import { SheetVersionPreview } from "./sheet-version-preview.tsx";
import { SpaceTile } from "./space-tile.tsx";
import { StudioSheetsRoleBar } from "./studio/studio-sheets-role-bar.tsx";
import type { SheetsToolbarSlot } from "./studio/studio-sheets-toolbar.tsx";
import { StudioSheetsViewer } from "./studio/studio-sheets-viewer.tsx";
import type { SheetRevealTarget } from "./studio/studio-sheets-comments.tsx";
import { useEditorAgentBar } from "./document-agent-bar.tsx";
import { Button } from "./ui/button.tsx";
import { cn } from "../lib/utils.ts";

/**
 * A workbook in a Space (board D23): the editor's header (kind tile, name,
 * the Space and when it was last edited), then Studio's Sheets grid
 * editing the window's Yjs copy of the doc (`useSpaceSheetsSession`), with
 * its values calculated by main's IronCalc (`useSpaceWorkbook`). The copy
 * is the docs' (`useDocSession`): it opens at once from this computer's
 * cache, edits made offline wait in main and go once it reconnects, and a
 * rescue of unsent edits works as a doc's does. Every banner and page
 * says "sheet" (`useDocumentFrame`'s kind): offline and reconnecting in
 * the header's status line, with the faces faded and no banner (C19),
 * access removed with edits to rescue in a bar over a dimmed toolbar or
 * with nothing to keep (C20), and the size limit's warning and its end,
 * which dims the toolbar too (C21, D25).
 *
 * While nothing can show yet the frame shows with grey shapes where the
 * grid will be, and if it cannot open it says so with Try again and a way
 * back to the Space (board C22, in "sheet" words). Rows and columns are
 * never inserted or deleted: a Space workbook cannot say so.
 *
 * Someone who may comment on a workbook in a Space gets its comments on
 * cells and ranges (#440, D26; `sheet-page-comments.tsx`): a Comments
 * button in the header, corners on the grid, and the comments beside
 * it (over it, in a narrow window). A viewer, and a private workbook, get
 * nothing of them: no comments are read and nothing shows.
 *
 * Opens on mount, closes on unmount; the caller keys it by account,
 * workspace and doc. Each Try again is a page and a session of its own.
 */
export function SheetPage(props: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  /** The workspace's people, for `@` in comments. */
  shareSources: DocShareSources;
}) {
  const { attempt, reopen } = useDocumentAttempt();
  return <OpenSheetPage key={attempt} {...props} onReopen={reopen} />;
}

function OpenSheetPage({
  entry,
  docs,
  docId,
  notices,
  shareSources,
  onReopen,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  shareSources: DocShareSources;
  onReopen: () => void;
}) {
  const frame = useDocumentFrame(entry, docs, docId, { kind: "sheets" });
  const store = frame.store;
  const ydoc = useDocSessionValue(store, (snapshot) => snapshot.ydoc);
  const title = docTitleOf(frame.title);
  const listedRole = frame.doc?.role;
  const canSeeHistory = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, listedRole).canSeeHistory,
  );
  const comments = useSheetComments({ entry, docs, docId, frame, ydoc });
  const history = useSheetHistory({
    entry,
    docs,
    docId,
    canSeeHistory,
    gone: frame.gone,
    commentsOpen: comments.side.open,
    closeComments: comments.side.close,
  });
  const workbook = useSpaceWorkbook(ydoc);
  // The grid's open sheet, for the header's CSV export.
  const [activeSheetId, setActiveSheetId] = useState<string | undefined>(undefined);
  const exporting = useSheetExport(frame.title, workbook, activeSheetId);
  const agents = useSheetAgents({ entry, docId, frame, workbook, activeSheetId });
  const privateCopy = useSheetPrivateCopy(entry, frame, docId, ydoc, workbook);
  const connection = useDocSessionValue(
    store,
    (snapshot) => sheetConnectionOf(snapshot.state),
    shallowEqual,
  );
  const sessionRole = useDocSessionValue(store, (snapshot) => snapshot.state?.role ?? null);
  const role = sessionRole ?? listedRole;
  // Loading (C22a): the header shows no actions until the session says something.
  const opening = useDocSessionValue(
    store,
    (snapshot) => snapshot.state === null && snapshot.error === null,
  );
  const quiet = opening || workbook === null || frame.gone !== null;
  return (
    <DocumentFrame
      frame={frame}
      header={
        <SheetHeader
          doc={frame.doc}
          spaceName={frame.space?.name ?? null}
          connection={frame.gone === null ? connection : null}
          presence={
            frame.gone !== null ? null : (
              <div
                className={cn(
                  "flex shrink-0 transition-opacity",
                  connection.kind !== null && "opacity-40",
                )}
              >
                <EditorPresence store={store} userId={entry.accountId} />
              </div>
            )
          }
          saveWord={frame.gone !== null ? null : <SyncWord store={store} saved offline={false} />}
          actions={
            quiet ? null : (
              <SheetHeaderActions
                entry={entry}
                doc={frame.doc}
                docs={docs}
                readOnly={role === "view" || role === "comment"}
                historyOpen={history.open}
                onHistory={canSeeHistory ? history.toggle : null}
                comments={comments.button}
                onExport={exporting.run}
                onPrivateCopy={privateCopy.ask}
              />
            )
          }
        />
      }
      notices={
        exporting.said === null ? (
          notices
        ) : (
          <>
            {notices}
            {exporting.said === null ? null : (
              <div className="flex items-center gap-3 text-detail">
                {exporting.said.kind === "problem" ? (
                  <Notice text={exporting.said.text} />
                ) : (
                  <p role="status" className="text-muted-foreground">
                    {exporting.said.text}
                  </p>
                )}
                <Button variant="ghost" size="sm" onClick={exporting.dismiss}>
                  Dismiss
                </Button>
              </div>
            )}
          </>
        )
      }
    >
      <PrivateCopyNotice
        copy={privateCopy.copy}
        docKind="sheets"
        title={title}
        spaceName={frame.space?.name ?? null}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {history.preview === null ? null : (
            <SheetVersionPreview
              preview={history.preview}
              onBack={history.backToCurrent}
              onOpenAsNewSheet={history.openAsNewSheet}
            />
          )}
          <div hidden={history.preview !== null} className="flex min-h-0 flex-1 flex-col">
            {agents.bar}
            {workbook === null ? (
              <SheetLoading title={title} />
            ) : (
              <SheetWorkbook
                // A new copy (after unsent edits were discarded): a new grid, with its own undo.
                key={ydoc?.guid}
                workbook={workbook}
                ydoc={ydoc}
                frame={frame}
                docId={docId}
                title={title}
                onTryAgain={onReopen}
                activeSheetId={activeSheetId}
                onActiveSheetChange={setActiveSheetId}
                comments={comments}
                changes={agents.changes}
                changeTarget={agents.target}
                people={shareSources.people}
                userId={entry.accountId}
              />
            )}
          </div>
        </div>
        {history.open ? (
          <DocHistoryPanel
            versions={history.versions}
            currentTitle={frame.title}
            onClose={history.close}
          />
        ) : null}
      </div>
    </DocumentFrame>
  );
}

/**
 * The workbook's History beside its grid, for who may edit it (AC6): the
 * versions the server kept (`useDocVersions`, kind `sheets`), one previewed
 * read-only in the grid's place. A role dropping below edit, or the sheet
 * going, closes it, and it stays closed. "Open as a new sheet" makes a new
 * private sheet of the person's own and opens it; the live workbook is
 * never touched. At most one of History and the comments shows: opening
 * one closes the other, as in Docs and decks.
 */
function useSheetHistory({
  entry,
  docs,
  docId,
  canSeeHistory,
  gone,
  commentsOpen,
  closeComments,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  canSeeHistory: boolean;
  gone: DocumentFrameState["gone"];
  commentsOpen: boolean;
  closeComments: () => void;
}) {
  const [wanted, setWanted] = useState(false);
  if (wanted && !canSeeHistory) {
    setWanted(false);
  }
  // The comments opening (their button, a corner, a new comment, the Inbox) closes the History.
  const [commentsWereOpen, setCommentsWereOpen] = useState(commentsOpen);
  if (commentsWereOpen !== commentsOpen) {
    setCommentsWereOpen(commentsOpen);
    if (commentsOpen && wanted) {
      setWanted(false);
    }
  }
  const open = wanted && canSeeHistory && gone === null;
  const versions = useDocVersions({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    kind: "sheets",
    open,
  });
  // The sheet this page shows, or `null` once it is gone: a copy that
  // answers after the person left the sheet does not pull them to it.
  const shownDocId = useRef<string | null>(docId);
  useEffect(() => {
    shownDocId.current = docId;
    return () => {
      shownDocId.current = null;
    };
  }, [docId]);
  const openAsNewSheet = async (versionId: string) => {
    const answer = await versions.openAsNewDoc(versionId);
    if (!answer.ok) {
      return answer.error;
    }
    if (shownDocId.current === docId) {
      setWanted(false);
      docs.open(answer.doc.id);
    }
    return null;
  };
  return {
    open,
    versions,
    preview: open ? versions.preview : null,
    toggle: () => {
      if (!wanted) closeComments();
      setWanted(!wanted);
    },
    close: () => setWanted(false),
    backToCurrent: () => versions.select(null),
    openAsNewSheet,
  };
}

/**
 * Download from the ⋯ (AC7), for everyone who can
 * open the sheet: the inputs the grid shows now (CSV: its open sheet,
 * `activeSheetId`) go to main, which calculates them, writes the file and
 * asks where to save it (`exportWorkbookCopy`). It says something only when
 * the copy failed, or was saved without part of the sheet (an `.xlsx` has
 * no charts): what it left out, quietly.
 */
function useSheetExport(
  title: string,
  workbook: SpaceWorkbook | null,
  activeSheetId: string | undefined,
) {
  const [said, setSaid] = useState<{
    readonly kind: "problem" | "left-out";
    readonly text: string;
  } | null>(null);
  const run = (format: "xlsx" | "csv") => {
    const inputs = workbook?.inputs();
    if (inputs === undefined || inputs.sheets.length === 0) {
      setSaid({ kind: "problem", text: "There is nothing to download yet." });
      return;
    }
    setSaid(null);
    const sheetId = format === "csv" ? activeSheetId : undefined;
    window.zeke
      .exportWorkbookCopy({
        workbook: inputs,
        title: docTitleOf(title),
        format,
        ...(sheetId === undefined ? {} : { sheetId }),
      })
      .then(
        (answer) =>
          setSaid(
            answer.status === "error"
              ? { kind: "problem", text: answer.message }
              : answer.status === "saved" && answer.warnings.length > 0
                ? { kind: "left-out", text: answer.warnings.join(" ") }
                : null,
          ),
        () => setSaid({ kind: "problem", text: workbookNotExported }),
      );
  };
  return { said, run, dismiss: () => setSaid(null) };
}

const noSubscribe = () => () => {};

/** Of two things that each move the grid, the one that changed last. */
function useLatestOf<A>(one: A, other: A): A {
  const [last, setLast] = useState({ one, other, latest: one });
  if (last.one === one && last.other === other) return last.latest;
  const next = { one, other, latest: last.other === other ? one : other };
  setLast(next);
  return next.latest;
}

const focusGrid = () => document.querySelector<HTMLElement>('[role="grid"]')?.focus();

/** What agents changed in a Space's workbook: the bar under its header, what it marks, and where that is. */
function useSheetAgents({
  entry,
  docId,
  frame,
  workbook,
  activeSheetId,
}: {
  entry: AccountWorkspace;
  docId: string;
  frame: DocumentFrameState;
  workbook: SpaceWorkbook | null;
  activeSheetId: string | undefined;
}) {
  const [target, setTarget] = useState<SheetRevealTarget | null>(null);
  const now = useRef({ changes: docAgentChangedSheets([]), workbook, activeSheetId });
  const goToChange = useCallback(() => {
    const { changes, workbook: shown, activeSheetId: sheetId } = now.current;
    const order = shown?.inputs().sheets.map((sheet) => sheet.sheetId) ?? [];
    const place = docAgentSheetPlaceToShow(changes, order, sheetId);
    const at = place === null ? null : parseA1Ref(place.cell ?? "A1");
    if (place === null || at === null) return;
    setTarget((last) => ({
      sheetId: place.sheetId,
      startRow: at.row,
      startCol: at.col,
      endRow: at.row,
      endCol: at.col,
      withCharts: place.isChart,
      // The comments count theirs from 1, and a card's is -1.
      request: (last?.request ?? -1) - 1,
    }));
  }, []);
  const { bar, marks } = useEditorAgentBar({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    frame,
    onShow: goToChange,
    onLeave: focusGrid,
  });
  const changes = useMemo(() => docAgentChangedSheets(marks), [marks]);
  useEffect(() => {
    now.current = { changes, workbook, activeSheetId };
  });
  return { bar, changes, target };
}

/**
 * "Take a private copy" (#439, E30), for everyone who can open the sheet,
 * from the ⋯ and a viewer's or commenter's header: it asks to confirm and
 * name the copy, then the window's Yjs copy as it is then goes to main,
 * which saves it into Studio's library. Nothing is written to the sheet or
 * its room. `ask` is `null` while a copy cannot be taken
 * (`canTakePrivateCopyOf`): opening, gone, a newer format, or no sheet.
 */
function useSheetPrivateCopy(
  entry: AccountWorkspace,
  frame: DocumentFrameState,
  docId: string,
  ydoc: Y.Doc | null,
  workbook: SpaceWorkbook | null,
) {
  const state = useDocSessionValue(frame.store, (snapshot) => snapshot.state);
  const sheetCount = useSyncExternalStore(
    workbook?.subscribe ?? noSubscribe,
    () => workbook?.inputs().sheets.length ?? 0,
  );
  const copy = usePrivateCopy(
    {
      accountId: entry.accountId,
      workspaceId: entry.workspace.id,
      docId,
      docKind: "sheets",
      title: docTitleOf(frame.title),
      spaceId: frame.doc?.spaceId ?? null,
      spaceName: frame.space?.name ?? null,
    },
    () => (ydoc === null ? null : Y.encodeStateAsUpdate(ydoc)),
  );
  const can = canTakePrivateCopyOf("sheets", state, sheetCount > 0);
  return { copy, ask: can && copy.status.step !== "saving" ? copy.ask : null };
}

/** Down or coming back (C19), with the edits waiting to save; nothing while live or ended. */
export interface SheetConnection {
  readonly kind: "offline" | "reconnecting" | null;
  readonly unsent: number;
}

export const sheetConnectionOf = (state: DocSessionState | null): SheetConnection => {
  if (state === null || isEnded(state)) {
    return { kind: null, unsent: 0 };
  }
  if (state.status === "offline") {
    return { kind: "offline", unsent: state.unsentCount };
  }
  // Retrying once the room's copy had arrived; the first open is loading.
  if (state.status === "connecting" && state.synced) {
    return { kind: "reconnecting", unsent: state.unsentCount };
  }
  return { kind: null, unsent: 0 };
};

const editsOf = (count: number) => `${count} ${count === 1 ? "edit" : "edits"}`;

/** The status line's words for a connection that is down (C19a) or coming back (C19b). */
export const sheetConnectionWords = ({ kind, unsent }: SheetConnection): string | null =>
  kind === "offline"
    ? unsent > 0
      ? `Offline · ${editsOf(unsent)} will save when you reconnect`
      : "Offline"
    : kind === "reconnecting"
      ? unsent > 0
        ? `Reconnecting… · ${editsOf(unsent)} waiting to save`
        : "Reconnecting…"
      : null;

/**
 * The editor's header (D23): kind tile, name, and under it the Space with
 * when it was last edited, or, while the connection is down or coming
 * back, that and the edits waiting (C19); a sheet in no Space says it is
 * private to you, with a lock (A7). At the right, the live save word
 * ("Saved", "Saving…"), the faces of who else is here, then
 * `SheetHeaderActions`: none while it opens (C22a) or once it is gone
 * (C20b).
 */
function SheetHeader({
  doc,
  spaceName,
  connection,
  presence,
  saveWord,
  actions,
}: {
  doc: DocEncoded | undefined;
  spaceName: string | null;
  /** `null` once the sheet is gone. */
  connection: SheetConnection | null;
  presence: ReactNode;
  saveWord: ReactNode;
  /** History, Share or Move to a Space, and the ⋯ (`SheetHeaderActions`); `null` for none. */
  actions: ReactNode;
}) {
  const now = useNow(60_000);
  const then = doc === undefined ? Number.NaN : Date.parse(doc.editedAt);
  const edited = Number.isNaN(then) ? null : `Edited ${relativeTime(then, now)}`;
  const isPrivate = doc !== undefined && spaceIdOf(doc) === null;
  const where = isPrivate ? "Personal" : spaceName;
  const waiting = connection === null ? null : sheetConnectionWords(connection);
  const line = [where, waiting === null ? edited : null]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-pane-border px-4">
      <DocsSidebarToggle />
      <KindTile kind="sheets" size="header" />
      <div className="flex min-w-0 flex-1 flex-col">
        <h1 className="truncate text-heading font-semibold text-foreground">
          {docTitleOf(doc?.title ?? "")}
        </h1>
        {line === "" && waiting === null ? null : (
          <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {isPrivate ? (
              <LockIcon aria-hidden="true" className="size-[11px] shrink-0" />
            ) : spaceName === null ? null : (
              <SpaceTile name={spaceName} size="line" />
            )}
            <span className="truncate">
              {line}
              {waiting === null ? null : (
                <>
                  {line === "" ? null : " · "}
                  <span className="text-foreground">{waiting}</span>
                </>
              )}
            </span>
          </p>
        )}
      </div>
      {saveWord}
      {presence}
      {actions}
    </header>
  );
}

/** Loading (C22a): grey shapes where the toolbar and grid will be, and one quiet line. */
function SheetLoading({ title }: { title: string }) {
  return (
    <div
      role="status"
      aria-label={`Opening ${title}…`}
      className="flex min-h-0 flex-1 flex-col bg-muted/40"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="h-3 w-40 rounded-[3px] bg-muted" />
      </div>
      <div className="flex flex-1 flex-col items-center gap-3.5 pt-7">
        <div className="flex w-full max-w-[800px] flex-col gap-3 bg-background/70 px-10 py-[34px]">
          <span className="h-2.5 w-[90px] rounded-[3px] bg-muted" />
          <span className="h-7 w-[420px] max-w-full rounded-[4px] bg-muted" />
        </div>
        <p className="text-detail text-muted-foreground">Opening {title}…</p>
      </div>
    </div>
  );
}

/** Failed to load (C22b), in "sheet" words: Try again, and back to its Space. */
function SheetFailed({
  spaceName,
  onTryAgain,
  onBackToSpace,
}: {
  spaceName: string | null;
  onTryAgain: () => void;
  onBackToSpace: (() => void) | null;
}) {
  return (
    <div
      role="alert"
      className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center"
    >
      <h2 className="text-lg font-semibold text-foreground">This sheet couldn't be opened</h2>
      <p className="max-w-md text-sm text-muted-foreground">
        Zeke couldn't reach the server and there is no copy on this computer yet.
      </p>
      <div className="flex gap-2 pt-2">
        <Button onClick={onTryAgain}>Try again</Button>
        {onBackToSpace === null ? null : (
          <Button variant="outline" onClick={onBackToSpace}>
            {spaceName === null ? "Back to the Space" : `Back to ${spaceName}`}
          </Button>
        )}
      </div>
    </div>
  );
}

function SheetWorkbook({
  workbook,
  ydoc,
  frame,
  docId,
  title,
  onTryAgain,
  activeSheetId,
  onActiveSheetChange,
  comments,
  changes,
  changeTarget,
  people,
  userId,
}: {
  workbook: SpaceWorkbook;
  ydoc: Y.Doc | null;
  frame: DocumentFrameState;
  docId: string;
  title: string;
  onTryAgain: () => void;
  activeSheetId: string | undefined;
  onActiveSheetChange: (sheetId: string) => void;
  comments: SheetComments;
  /** What an agent changed, while someone looks at it, and where to go to see it. */
  changes: DocAgentChangedSheets;
  changeTarget: SheetRevealTarget | null;
  people: ReadonlyArray<SharePerson>;
  userId: string;
}) {
  const { shown, charts, calcProblem } = useWorkbookValues(workbook);
  const gridComments = useSheetGridComments({
    comments,
    ydoc,
    workbook: shown,
    activeSheetId,
    people,
    userId,
  });
  // The cells of the whiteboard's card that opened it, taken once.
  const [cardCells] = useState(() => takeSheetPlace(docId));
  const revealTarget = useLatestOf(gridComments.revealTarget ?? cardCells, changeTarget);
  const store = frame.store;
  const useSheetsSession = useMemo(
    () => makeUseSpaceSheetsSession(workbook, () => store.get().state?.canEdit === true),
    [store, workbook],
  );
  const { collaborators, onPlace } = useSessionSheetsPresence(store);
  const error = useDocSessionValue(store, (snapshot) => snapshot.error);
  const state = useDocSessionValue(store, (snapshot) => snapshot.state);
  const canEdit = state?.canEdit === true;
  // Edits kept for a rescue (C20), or no room for more (C21b): the bar sits over a dimmed toolbar.
  const dimmed = useDocSessionValue(store, (snapshot) => {
    const kind = docNoticeOf(snapshot)?.kind;
    return kind === "rescue" || kind === "size-reached";
  });
  const role = state?.role ?? null;
  // A viewer's or commenter's line (D24); any other read-only grid keeps the toolbar.
  const readOnlyRole = role === "view" || role === "comment" ? role : undefined;
  const spaceName = frame.space?.name ?? null;
  const renderToolbar = useCallback(
    (slot: SheetsToolbarSlot) =>
      readOnlyRole !== undefined ? (
        <StudioSheetsRoleBar
          role={readOnlyRole}
          spaceName={spaceName}
          filterOpen={slot.filterOpen}
          filterActive={slot.filterActive}
          onToggleFilter={slot.onToggleFilter}
          comment={slot.comment ?? null}
        />
      ) : dimmed ? (
        // Shown, but out of reach of pointer and keyboard alike.
        <div inert data-testid="sheets-toolbar-dimmed" className="opacity-50">
          {slot.toolbar}
        </div>
      ) : (
        slot.toolbar
      ),
    [dimmed, readOnlyRole, spaceName],
  );
  const [everReady, setEverReady] = useState(false);
  const view = sheetPageViewOf({ error, state, sheetCount: shown.sheets.length, everReady });
  if (view === "ready" && !everReady) {
    setEverReady(true);
  }
  if (view === "failed") {
    return (
      <SheetFailed
        spaceName={frame.space?.name ?? null}
        onTryAgain={onTryAgain}
        onBackToSpace={frame.backToSpace}
      />
    );
  }
  if (view === "loading") {
    return <SheetLoading title={title} />;
  }
  if (shown.sheets.length === 0) {
    return (
      <SheetCommentsBeside panel={gridComments.panel}>
        <NoSheets workbook={workbook} canEdit={canEdit} banners={frame.banners} />
      </SheetCommentsBeside>
    );
  }
  return (
    <SheetCommentsBeside panel={gridComments.panel}>
      <div className="flex shrink-0 flex-col empty:hidden">{frame.banners}</div>
      {calcProblem === null ? null : (
        <p role="status" className="px-4 pt-2 text-detail text-muted-foreground">
          {calcProblem}
        </p>
      )}
      <StudioSheetsViewer
        fileId={docId}
        workbook={shown}
        charts={charts}
        title={title}
        readOnly={!canEdit}
        useSheetsSession={useSheetsSession}
        collaborators={collaborators}
        onPlace={onPlace}
        onActiveSheetChange={onActiveSheetChange}
        renderToolbar={renderToolbar}
        comments={gridComments.grid}
        revealTarget={revealTarget}
        changes={changes}
      />
    </SheetCommentsBeside>
  );
}

/** The grid (or what stands in its place) with the comments beside it, or over it as a drawer. */
function SheetCommentsBeside({ panel, children }: { panel: ReactNode; children: ReactNode }) {
  return (
    <div className="relative flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      {panel}
    </div>
  );
}

/**
 * A workbook with no sheet left (people deleted the last ones at once):
 * an editor can add a new, empty one, which opens in the grid.
 */
function NoSheets({
  workbook,
  canEdit,
  banners,
}: {
  workbook: SpaceWorkbook;
  canEdit: boolean;
  banners: ReactNode;
}) {
  const [refused, setRefused] = useState(false);
  const addSheet = () => {
    const sheetId = spaceNewSheetId();
    const name = generateNextSheetName(workbook.inputs().sheets);
    // Never undone, as adding a sheet from the tabs is not.
    const result = workbook.apply([{ op: "add_sheet", sheetId, name }], { undoable: false });
    setRefused(!result.ok);
  };
  return (
    <div className="flex flex-1 flex-col items-start gap-3 px-6 pt-6">
      {banners}
      <p className="text-sm text-muted-foreground">This sheet has nothing in it.</p>
      {canEdit ? <Button onClick={addSheet}>Add sheet</Button> : null}
      {refused ? (
        <p className="text-detail text-muted-foreground">{spaceSheetEditRefused}</p>
      ) : null}
    </div>
  );
}
