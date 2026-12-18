import { type ReactNode, useCallback, useMemo, useState } from "react";
import type * as Y from "yjs";
import type { DocEncoded } from "../../docsIpc.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, useDocSession, useDocSessionValue } from "../lib/useDocSession.ts";
import { useNow } from "../lib/useNow.ts";
import { makeUseSpaceSheetsSession } from "../lib/useSpaceSheetsSession.ts";
import { sheetPageViewOf, useSpaceWorkbook } from "../lib/useSpaceWorkbook.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { DocBanners, DocGone } from "./doc-banners.tsx";
import { KindTile } from "./doc-kind-mark.tsx";
import { StudioSheetsViewer } from "./studio/studio-sheets-viewer.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A workbook in a Space (board D23): the editor's header (kind tile, name,
 * the Space and when it was last edited), then Studio's Sheets grid
 * editing the window's Yjs copy of the doc (`useSpaceSheetsSession`), with
 * its values calculated by main's IronCalc (`useSpaceWorkbook`). The copy
 * is the docs' (`useDocSession`): it opens at once from this computer's
 * cache, edits made offline wait in main and go once it reconnects, and a
 * rescue of unsent edits works as a doc's does.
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
  const [attempt, setAttempt] = useState(0);
  const reopen = useCallback(() => setAttempt((current) => current + 1), []);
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
  const store = useDocSession(entry.accountId, entry.workspace.id, docId);
  const listed = docs.workspace?.docs.find((doc) => doc.id === docId);
  // The doc as last listed, for a doc that leaves the list (deleted, access ended).
  const [known, setKnown] = useState(listed);
  if (listed !== undefined && listed !== known) {
    setKnown(listed);
  }
  const doc = listed ?? known;
  const ydoc = useDocSessionValue(store, (snapshot) => snapshot.ydoc);
  const gone = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).gone,
  );
  const space = docs.spaces.summaryOf(doc?.spaceId ?? null);
  const title = docTitleOf(doc?.title ?? "");
  return (
    <main aria-label={title} className="flex min-w-0 flex-1 flex-col bg-background">
      <SheetHeader doc={doc} spaceName={space?.name ?? null} />
      {notices === null ? null : <div className="px-4 pt-2">{notices}</div>}
      {gone !== null ? (
        <DocGone status={gone} />
      ) : ydoc === null ? (
        <SheetLoading title={title} />
      ) : (
        <SheetBody
          // A new copy (after unsent edits were discarded): a new grid, with its own undo.
          key={ydoc.guid}
          ydoc={ydoc}
          store={store}
          docId={docId}
          title={title}
          banners={
            <DocBanners
              store={store}
              onSaveCopy={() => docs.saveUnsentCopy(docId, doc?.title ?? "")}
              onDiscard={() => docs.discardUnsent(docId)}
            />
          }
          onTryAgain={onReopen}
          spaceName={space?.name ?? null}
          onBackToSpace={
            doc?.spaceId === null || doc?.spaceId === undefined
              ? null
              : () => docs.showSpaces({ kind: "space", spaceId: doc.spaceId! })
          }
        />
      )}
    </main>
  );
}

/** The editor's header (D23): kind tile, name, and the Space with when it was last edited. */
function SheetHeader({
  doc,
  spaceName,
}: {
  doc: DocEncoded | undefined;
  spaceName: string | null;
}) {
  const now = useNow(60_000);
  const then = doc === undefined ? Number.NaN : Date.parse(doc.editedAt);
  const edited = Number.isNaN(then) ? null : `Edited ${relativeTime(then, now)}`;
  const line = [spaceName, edited].filter((part) => part !== null).join(" · ");
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-4">
      <KindTile kind="sheets" size="narrow" />
      <div className="flex min-w-0 flex-col">
        <h1 className="truncate text-[15px]/5 font-semibold text-foreground">
          {docTitleOf(doc?.title ?? "")}
        </h1>
        {line === "" ? null : <p className="truncate text-xs/4 text-muted-foreground">{line}</p>}
      </div>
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

/** Studio refuses nothing here: a Space session never saves through Studio. */
const noStudioSaves = () =>
  Promise.resolve({
    ok: false,
    error: "invalid_request",
    message: "A Space workbook saves as you edit.",
  } as const);
const nothingToReload = () => Promise.resolve();

function SheetBody({
  ydoc,
  store,
  docId,
  title,
  banners,
  spaceName,
  onTryAgain,
  onBackToSpace,
}: {
  ydoc: Y.Doc;
  store: DocSessionStore;
  docId: string;
  title: string;
  banners: ReactNode;
  spaceName: string | null;
  onTryAgain: () => void;
  onBackToSpace: (() => void) | null;
}) {
  const { workbook, shown, charts, calcProblem } = useSpaceWorkbook(ydoc);
  const useSheetsSession = useMemo(() => makeUseSpaceSheetsSession(workbook), [workbook]);
  const error = useDocSessionValue(store, (snapshot) => snapshot.error);
  const state = useDocSessionValue(store, (snapshot) => snapshot.state);
  const canEdit = state?.canEdit === true;
  const view = sheetPageViewOf({ error, state, sheetCount: shown.sheets.length });
  // A workbook the room has sent once never goes back to loading.
  const [wasReady, setWasReady] = useState(false);
  if (view === "ready" && !wasReady) {
    setWasReady(true);
  }
  if (view === "failed" && !wasReady) {
    return (
      <SheetFailed spaceName={spaceName} onTryAgain={onTryAgain} onBackToSpace={onBackToSpace} />
    );
  }
  if (view === "loading" || shown.sheets.length === 0) {
    return view === "loading" ? (
      <SheetLoading title={title} />
    ) : (
      <div className="flex flex-1 flex-col px-6 pt-6">
        {banners}
        <p className="text-sm/5 text-muted-foreground">This sheet has nothing in it.</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-4 empty:hidden [&>*]:mt-3 [&>*]:mb-0">{banners}</div>
      {calcProblem === null ? null : (
        <p role="status" className="px-4 pt-2 text-[13px]/5 text-muted-foreground">
          {calcProblem}
        </p>
      )}
      <StudioSheetsViewer
        fileId={docId}
        versionId={null}
        versionNumber={null}
        workbook={shown}
        charts={charts}
        title={title}
        readOnly={!canEdit}
        onPatchDocument={noStudioSaves}
        onReloadLatest={nothingToReload}
        useSheetsSession={useSheetsSession}
      />
    </div>
  );
}
