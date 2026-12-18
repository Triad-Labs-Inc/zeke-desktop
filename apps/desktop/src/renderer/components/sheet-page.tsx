import { type ReactNode, useMemo, useState } from "react";
import type * as Y from "yjs";
import type { DocEncoded } from "../../docsIpc.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import type { SpaceWorkbook } from "../lib/spaceWorkbook.ts";
import { generateNextSheetName } from "../lib/studioSheetsGridModel.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useDocSessionValue } from "../lib/useDocSession.ts";
import { useNow } from "../lib/useNow.ts";
import {
  makeUseSpaceSheetsSession,
  spaceNewSheetId,
  spaceSheetEditRefused,
} from "../lib/useSpaceSheetsSession.ts";
import { sheetPageViewOf, useSpaceWorkbook, useWorkbookValues } from "../lib/useSpaceWorkbook.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  DocumentFrame,
  type DocumentFrameState,
  useDocumentAttempt,
  useDocumentFrame,
} from "./document-frame.tsx";
import { KindTile } from "./doc-kind-mark.tsx";
import { docNoticeOf } from "./doc-banners.tsx";
import { EditorPresence } from "./doc-presence.tsx";
import { SyncWord } from "./doc-save-word.tsx";
import { StudioSheetsViewer } from "./studio/studio-sheets-viewer.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A workbook in a Space (board D23): the editor's header (kind tile, name,
 * the Space and when it was last edited), then Studio's Sheets grid
 * editing the window's Yjs copy of the doc (`useSpaceSheetsSession`), with
 * its values calculated by main's IronCalc (`useSpaceWorkbook`). The copy
 * is the docs' (`useDocSession`): it opens at once from this computer's
 * cache, edits made offline wait in main and go once it reconnects, and a
 * rescue of unsent edits works as a doc's does. Every banner and page
 * says "sheet" (`useDocumentFrame`'s kind): offline (C19), access removed
 * with edits to rescue over a dimmed toolbar or with nothing to keep
 * (C20), and the size limit's warning and its end (C21, D25).
 *
 * While nothing can show yet the frame shows with grey shapes where the
 * grid will be, and if it cannot open it says so with Try again and a way
 * back to the Space (board C22, in "sheet" words). Rows and columns are
 * never inserted or deleted: a Space workbook cannot say so.
 *
 * Opens on mount, closes on unmount; the caller keys it by account,
 * workspace and doc. Each Try again is a page and a session of its own.
 */
export function SheetPage(props: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
}) {
  const { attempt, reopen } = useDocumentAttempt();
  return <OpenSheetPage key={attempt} {...props} onReopen={reopen} />;
}

function OpenSheetPage({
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
  const frame = useDocumentFrame(entry, docs, docId, { kind: "sheets", offlineBanner: true });
  const ydoc = useDocSessionValue(frame.store, (snapshot) => snapshot.ydoc);
  const title = docTitleOf(frame.title);
  return (
    <DocumentFrame
      frame={frame}
      header={
        <SheetHeader
          doc={frame.doc}
          spaceName={frame.space?.name ?? null}
          presence={<EditorPresence store={frame.store} userId={entry.accountId} />}
          saveWord={<SyncWord store={frame.store} saved />}
        />
      }
      notices={notices}
    >
      {ydoc === null ? (
        <SheetLoading title={title} />
      ) : (
        <SheetBody
          // A new copy (after unsent edits were discarded): a new grid, with its own undo.
          key={ydoc.guid}
          ydoc={ydoc}
          frame={frame}
          docId={docId}
          title={title}
          onTryAgain={onReopen}
        />
      )}
    </DocumentFrame>
  );
}

/**
 * The editor's header (D23): kind tile, name, and the Space with when it
 * was last edited; at the right, the live save word ("Saved", "Saving…",
 * "Offline") and the faces of who else is here.
 */
function SheetHeader({
  doc,
  spaceName,
  presence,
  saveWord,
}: {
  doc: DocEncoded | undefined;
  spaceName: string | null;
  presence: ReactNode;
  saveWord: ReactNode;
}) {
  const now = useNow(60_000);
  const then = doc === undefined ? Number.NaN : Date.parse(doc.editedAt);
  const edited = Number.isNaN(then) ? null : `Edited ${relativeTime(then, now)}`;
  const line = [spaceName, edited].filter((part) => part !== null).join(" · ");
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-4">
      <KindTile kind="sheets" size="header" />
      <div className="flex min-w-0 flex-1 flex-col">
        <h1 className="truncate text-[15px]/5 font-semibold text-foreground">
          {docTitleOf(doc?.title ?? "")}
        </h1>
        {line === "" ? null : <p className="truncate text-xs/4 text-muted-foreground">{line}</p>}
      </div>
      {saveWord}
      {presence}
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
        <p className="text-[13px]/[18px] text-muted-foreground">Opening {title}…</p>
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
      <h2 className="font-display text-lg/6 font-bold text-foreground">
        This sheet couldn't be opened
      </h2>
      <p className="max-w-md text-sm/5 text-muted-foreground">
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

function SheetBody({
  ydoc,
  ...props
}: {
  ydoc: Y.Doc;
  frame: DocumentFrameState;
  docId: string;
  title: string;
  onTryAgain: () => void;
}) {
  const workbook = useSpaceWorkbook(ydoc);
  return workbook === null ? (
    <SheetLoading title={props.title} />
  ) : (
    <SheetWorkbook workbook={workbook} {...props} />
  );
}

function SheetWorkbook({
  workbook,
  frame,
  docId,
  title,
  onTryAgain,
}: {
  workbook: SpaceWorkbook;
  frame: DocumentFrameState;
  docId: string;
  title: string;
  onTryAgain: () => void;
}) {
  const { shown, charts, calcProblem } = useWorkbookValues(workbook);
  const store = frame.store;
  const useSheetsSession = useMemo(
    () => makeUseSpaceSheetsSession(workbook, () => store.get().state?.canEdit === true),
    [store, workbook],
  );
  const error = useDocSessionValue(store, (snapshot) => snapshot.error);
  const state = useDocSessionValue(store, (snapshot) => snapshot.state);
  const canEdit = state?.canEdit === true;
  // Edits kept for a rescue (C20): the banner sits over a dimmed toolbar.
  const rescuing = useDocSessionValue(
    store,
    (snapshot) => docNoticeOf(snapshot, "sheets")?.kind === "rescue",
  );
  const role = state?.role ?? null;
  // A viewer's or commenter's line (D24); any other read-only grid keeps the toolbar's.
  const readOnlyRole = role === "view" || role === "comment" ? role : undefined;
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
    return <NoSheets workbook={workbook} canEdit={canEdit} banners={frame.banners} />;
  }
  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        rescuing && "[&_[role=toolbar]]:pointer-events-none [&_[role=toolbar]]:opacity-50",
      )}
    >
      <div className="px-4 empty:hidden [&>*]:mt-3 [&>*]:mb-0">{frame.banners}</div>
      {calcProblem === null ? null : (
        <p role="status" className="px-4 pt-2 text-[13px]/5 text-muted-foreground">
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
        presence={store}
        readOnlyRole={readOnlyRole}
        spaceName={frame.space?.name ?? null}
      />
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
      <p className="text-sm/5 text-muted-foreground">This sheet has nothing in it.</p>
      {canEdit ? <Button onClick={addSheet}>Add sheet</Button> : null}
      {refused ? (
        <p className="text-[13px]/5 text-muted-foreground">{spaceSheetEditRefused}</p>
      ) : null}
    </div>
  );
}
