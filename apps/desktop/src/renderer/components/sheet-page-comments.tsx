import {
  type WorkbookCommentAnchorPlace,
  workbookCommentAnchorFor,
} from "@zeke/doc-format/workbookEditing";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import type { DocSessionState } from "../../docsIpc.ts";
import type { AnchoredCommentsMode } from "../lib/anchoredComments.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { isOpenComment } from "../lib/docComments.ts";
import type { SharePerson } from "../lib/docShare.ts";
import { spaceIdOf } from "../lib/docsSidebar.ts";
import {
  type SheetCommentTarget,
  sheetCommentRange,
  sheetCommentsView,
} from "../lib/sheetComments.ts";
import {
  type AnchoredCommentsSide,
  useAnchoredCommentsSide,
} from "../lib/useAnchoredCommentsSide.ts";
import { type DocCommentsController, useDocComments } from "../lib/useDocComments.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useDocSessionValue } from "../lib/useDocSession.ts";
import { useNarrowEditor } from "../lib/useNarrowWindow.ts";
import { useSheetCommentAnchors } from "../lib/useSheetCommentAnchors.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { CommentsButtonState } from "./comments-button.tsx";
import type { DocumentFrameState } from "./document-frame.tsx";
import { type SheetCommentDraft, SheetCommentsPanel } from "./sheet-comments-panel.tsx";
import type {
  SheetRevealTarget,
  StudioSheetsCommentProps,
} from "./studio/studio-sheets-comments.tsx";

/**
 * A Space workbook's comments in its page (#440, board D26): read for who
 * may comment on a workbook in a Space, never a viewer's or a private
 * workbook's. `useSheetComments` is the page's (the header's button, and
 * History closing them), `useSheetGridComments` the grid's (its corners,
 * starting a comment, the panel beside it or, in a narrow window, the
 * drawer over it).
 */

/** A Space workbook's comments in its page, for the grid and the header. */
export interface SheetComments {
  /** Whether the person may comment on this workbook now: a Space workbook, never a viewer. */
  readonly enabled: boolean;
  readonly controller: DocCommentsController;
  /** Where each comment stands now in the window's copy, by comment id. */
  readonly anchors: ReadonlyMap<string, WorkbookCommentAnchorPlace>;
  readonly side: AnchoredCommentsSide;
  /** The header's Comments button; `null` for who may not comment. */
  readonly button: CommentsButtonState | null;
}

/**
 * Whether a comment the window's copy does not place stands nowhere: the
 * room's copy has arrived, or none will for now (offline, ended), so an
 * offline workbook never leaves an Inbox comment waiting.
 */
const placesSettledOf = (state: DocSessionState | null): boolean =>
  state !== null && (state.synced || (state.status !== "connecting" && state.status !== "live"));

/**
 * The workbook's comments. The room's role only, never the list's: a list
 * that still says edit for someone the room now has as a viewer must not
 * ask for comments. A workbook the list does not yet have in a Space (a
 * private one, or one still loading) reads nothing. In a narrow window
 * they stay shut until asked for, so the grid keeps its width.
 */
export function useSheetComments({
  entry,
  docs,
  docId,
  frame,
  ydoc,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  frame: DocumentFrameState;
  ydoc: Y.Doc | null;
}): SheetComments {
  const doc = frame.doc;
  const canComment = useDocSessionValue(
    frame.store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).canComment,
  );
  const inSpace = doc !== undefined && spaceIdOf(doc) !== null;
  const enabled = canComment && inSpace && frame.gone === null;
  const role = useDocSessionValue(frame.store, (snapshot) => snapshot.state?.role ?? null);
  const controller = useDocComments({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    canComment: enabled,
  });
  const anchors = useSheetCommentAnchors(ydoc, enabled);
  const placesSettled = useDocSessionValue(frame.store, (snapshot) =>
    placesSettledOf(snapshot.state),
  );
  const focus = docs.commentFocus?.docId === docId ? docs.commentFocus : null;
  // This computer's copy may not have an Inbox comment's place yet: it waits for the room's.
  const placeWaits = focus !== null && !placesSettled && !anchors.has(focus.commentId);
  const narrow = useNarrowEditor();
  const side = useAnchoredCommentsSide({
    canComment: enabled,
    // A commenter's comments show from the start where there is room (C18).
    opensAtFirst: role === "comment" && !narrow,
    focus,
    refusesFocus: role === "view" || (doc !== undefined && !inSpace),
    loading: controller.loading || placeWaits,
    modeOf: (commentId): AnchoredCommentsMode => (anchors.has(commentId) ? "scope" : "all"),
    clearFocus: docs.clearCommentFocus,
  });
  const openCount = useMemo(
    () => controller.comments.filter(isOpenComment).length,
    [controller.comments],
  );
  const button = enabled ? { open: side.open, openCount, onToggle: side.toggle } : null;
  return { enabled, controller, anchors, side, button };
}

/** The grid's part of the comments: its props, the cells to bring, and the panel or drawer. */
export interface SheetGridComments {
  /** `null` for who may not comment: the grid draws nothing of them. */
  readonly grid: StudioSheetsCommentProps | null;
  readonly revealTarget: SheetRevealTarget | null;
  /** Beside the grid, or over its right side in a narrow window; `null` while shut. */
  readonly panel: ReactNode;
}

/**
 * The comments as the grid shows them, seen from sheet `activeSheetId`:
 * every thread placed once (`sheetCommentsView`) for the corners and the
 * panel. A thread picked in the panel, or opened from the Inbox, brings
 * its cells (on any sheet); one no longer on a sheet is only selected. A
 * new comment's target is read from the window's copy as its box opens;
 * the box goes when the comments close, the person may no longer comment,
 * or its sheet is deleted. Once made, the comments open at it.
 */
export function useSheetGridComments({
  comments,
  ydoc,
  workbook,
  activeSheetId,
  people,
  userId,
}: {
  comments: SheetComments;
  ydoc: Y.Doc | null;
  /** The workbook as the grid shows it. */
  workbook: StudioSheetsWorkbook;
  activeSheetId: string | undefined;
  people: ReadonlyArray<SharePerson>;
  userId: string;
}): SheetGridComments {
  const { enabled, controller, anchors, side } = comments;
  const sheetIds = useMemo(() => workbook.sheets.map((sheet) => sheet.sheetId), [workbook.sheets]);
  const view = useMemo(
    () =>
      enabled
        ? sheetCommentsView(controller.comments, anchors, sheetIds, activeSheetId ?? null)
        : null,
    [enabled, controller.comments, anchors, sheetIds, activeSheetId],
  );
  const threads = useMemo(
    () =>
      view === null ? [] : [...view.allOpen, ...view.allResolved].flatMap((group) => group.threads),
    [view],
  );

  // A move to another sheet drops an Inbox comment still waiting, so it never pulls the person back.
  const dropFocus = side.dropFocus;
  const lastSheetId = useRef(activeSheetId);
  useEffect(() => {
    const last = lastSheetId.current;
    lastSheetId.current = activeSheetId;
    if (last !== undefined && activeSheetId !== last) dropFocus();
  }, [activeSheetId, dropFocus]);

  const [revealTarget, setRevealTarget] = useState<SheetRevealTarget | null>(null);
  const revealRequests = useRef(0);
  const revealCells = useCallback(
    (
      target: Pick<WorkbookCommentAnchorPlace, "sheetId" | "start"> & {
        readonly end?: string | null | undefined;
      },
    ) => {
      const range = sheetCommentRange(target);
      if (range === null) return;
      revealRequests.current += 1;
      setRevealTarget({ sheetId: target.sheetId, ...range, request: revealRequests.current });
    },
    [],
  );
  const reveal = useCallback(
    (commentId: string) => {
      const anchor = anchors.get(commentId);
      if (anchor !== undefined) revealCells(anchor);
    },
    [anchors, revealCells],
  );
  const sideSelect = side.select;
  const selectThread = useCallback(
    (commentId: string) => {
      sideSelect(commentId);
      reveal(commentId);
    },
    [sideSelect, reveal],
  );
  // An Inbox comment's cells, brought once its thread shows.
  const { reveal: inboxReveal, revealed } = side;
  useEffect(() => {
    if (inboxReveal === null) return;
    reveal(inboxReveal.commentId);
    revealed(inboxReveal.request);
  }, [inboxReveal, revealed, reveal]);

  const [draft, setDraft] = useState<SheetCommentDraft | null>(null);
  if (draft !== null && (!enabled || !side.open || !sheetIds.includes(draft.target.sheetId))) {
    setDraft(null);
  }
  const draftKeys = useRef(0);
  // The draft open now: a slow send from a draft since cancelled or replaced
  // must not move the grid or the panel away from what the person does next.
  const openDraftKey = useRef<number | null>(null);
  useEffect(() => {
    openDraftKey.current = draft?.key ?? null;
  }, [draft]);
  const setOpen = side.setOpen;
  const startComment = useCallback(
    (target: SheetCommentTarget) => {
      if (ydoc === null) return;
      const anchor = workbookCommentAnchorFor(ydoc, target);
      if (anchor === null) return;
      draftKeys.current += 1;
      setDraft({ key: draftKeys.current, target: anchor });
      setOpen(true);
    },
    [ydoc, setOpen],
  );
  const onDraftDone = useCallback(
    (key: number) => setDraft((current) => (current?.key === key ? null : current)),
    [],
  );

  const activeCommentId = side.activeCommentId;
  const focusThread = side.focusThread;
  const grid = useMemo(
    (): StudioSheetsCommentProps | null =>
      view === null
        ? null
        : {
            threads,
            activeCommentId,
            onSelectComment: focusThread,
            onStartComment: startComment,
          },
    [view, threads, activeCommentId, focusThread, startComment],
  );

  const you = useMemo(
    () => ({ userId, name: people.find((person) => person.isYou)?.name ?? "You" }),
    [userId, people],
  );
  const narrow = useNarrowEditor();
  const panel =
    view === null || !side.open ? null : (
      <SheetCommentsPanel
        workbook={workbook}
        view={view}
        mode={side.mode}
        onModeChange={side.setMode}
        comments={controller}
        people={people}
        activeCommentId={activeCommentId}
        onSelectComment={selectThread}
        focusRequest={side.focusRequest}
        you={you}
        draft={draft}
        onDraftDone={onDraftDone}
        onCreated={(made, sent) => {
          if (openDraftKey.current !== sent.key) return;
          // Back to the draft's cells, which may be on a sheet the person left
          // since, so the new thread shows where it was anchored.
          revealCells(sent.target);
          focusThread(made.id);
        }}
        onClose={side.close}
        drawer={narrow}
      />
    );
  return {
    grid,
    revealTarget,
    panel:
      panel === null ? null : narrow ? (
        // Over the grid's right side (F31a), so the grid keeps its width.
        <div className="absolute inset-y-0 right-0 z-10 flex shadow-lg">{panel}</div>
      ) : (
        panel
      ),
  };
}
