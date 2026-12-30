import type { DocKind } from "@zeke/shared/docRules";
import { type ReactNode, useCallback, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, useDocSession, useDocSessionValue } from "../lib/useDocSession.ts";
import type { SpaceSummaryEncoded } from "../lib/useSpaces.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { AddedFileNote } from "./added-files.tsx";
import { DocBanners, DocGone } from "./doc-banners.tsx";

/**
 * What every open document's page shares, whatever its editor (the prose
 * page `doc-page.tsx`, the grid `sheet-page.tsx`): the window's copy of
 * the doc (`useDocSession`), the doc as listed, kept once it leaves the
 * list (deleted, access ended), whether it is gone, the banners that offer
 * to save or discard unsent edits, and its Space.
 */
export interface DocumentFrameState {
  readonly store: DocSessionStore;
  /** The document's kind, whose word ("doc", "deck", "sheet") its banners and pages use. */
  readonly kind: DocKind;
  /** The doc as the list holds it now. */
  readonly listed: DocEncoded | undefined;
  /** The doc as listed, or as last listed once it left the list. */
  readonly doc: DocEncoded | undefined;
  /** Its title as stored: `""` when untitled (`docTitleOf` names it). */
  readonly title: string;
  /** The doc is gone with nothing to rescue: the page shows only that. */
  readonly gone: "access-ended" | "deleted" | null;
  readonly space: SpaceSummaryEncoded | undefined;
  /** Shows the doc's Space; `null` for a doc in no Space. */
  readonly backToSpace: (() => void) | null;
  /**
   * Save a copy of, or discard, the edits the room would not take; and
   * the document's other banners (`DocBanners`).
   */
  readonly banners: ReactNode;
}

export function useDocumentFrame(
  entry: AccountWorkspace,
  docs: DocsController,
  docId: string,
  options: {
    readonly kind?: DocKind;
    /** Whether the banners say so while offline: a page with no sync word in its bar. */
    readonly offlineBanner?: boolean;
  } = {},
): DocumentFrameState {
  const kind = options.kind ?? "doc";
  const store = useDocSession(entry.accountId, entry.workspace.id, docId);
  const listed = docs.workspace?.docs.find((doc) => doc.id === docId);
  const [known, setKnown] = useState(listed);
  if (listed !== undefined && listed !== known) {
    setKnown(listed);
  }
  const doc = listed ?? known;
  const gone = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).gone,
  );
  const title = doc?.title ?? "";
  const spaceId = doc?.spaceId ?? null;
  return {
    store,
    kind,
    listed,
    doc,
    title,
    gone,
    space: docs.spaces.summaryOf(spaceId),
    backToSpace: spaceId === null ? null : () => docs.showSpaces({ kind: "space", spaceId }),
    banners: (
      <>
        <AddedFileNote
          entry={entry}
          docId={docId}
          kind={kind}
          isAdding={docs.added.isAdding(docId)}
        />
        <DocBanners
          store={store}
          docKind={kind}
          offline={options.offlineBanner === true}
          onSaveCopy={() => docs.saveUnsentCopy(docId, title)}
          onDiscard={() => docs.discardUnsent(docId)}
        />
      </>
    ),
  };
}

/**
 * Opens a document's page once per attempt: Try again (or a doc opened
 * again after its session ended) is a page and a session of its own.
 */
export function useDocumentAttempt(): { readonly attempt: number; readonly reopen: () => void } {
  const [attempt, setAttempt] = useState(0);
  const reopen = useCallback(() => setAttempt((current) => current + 1), []);
  return { attempt, reopen };
}

/**
 * A document's page: its header, the window's notices, then the editor,
 * or only that it is gone.
 */
export function DocumentFrame({
  frame,
  header,
  notices,
  children,
}: {
  frame: DocumentFrameState;
  header: ReactNode;
  notices: ReactNode;
  children: ReactNode;
}) {
  return (
    <main
      aria-label={docTitleOf(frame.title)}
      // `relative`: a page's toasts sit at its bottom left (`PrivateCopyNotice`).
      // `ph-no-capture`: a deck or a sheet never reaches session replay (`lib/analytics.ts`).
      className="ph-no-capture relative flex min-w-0 flex-1 flex-col bg-background"
    >
      {header}
      {notices === null ? null : <div className="px-4 pt-2 empty:hidden">{notices}</div>}
      {frame.gone !== null ? <DocGone status={frame.gone} docKind={frame.kind} /> : children}
    </main>
  );
}
