import type { WorkbookCommentAnchorPlace } from "@zeke/doc-format/workbookEditing";
import type { StudioSheetDefinition } from "@zeke/shared/studioSheets";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { AnchoredThread } from "../../lib/anchoredComments.ts";
import { commentKeys, isCommentKey } from "../../lib/commentKeys.ts";
import { relativeTime } from "../../lib/relativeTime.ts";
import {
  noSheetGridCommentMarks,
  type SheetCommentCorner,
  type SheetCommentTarget,
  type SheetGridCommentMarks,
  sheetCommentTargetFromSelection,
  sheetGridCommentMarks,
} from "../../lib/sheetComments.ts";
import {
  isCellInRange,
  type NormalizedSheetRange,
  type SheetSelectionRange,
} from "../../lib/studioSheetsGridModel.ts";
import { useAfterMenuClose } from "../../lib/useAfterMenuClose.ts";
import { useNow } from "../../lib/useNow.ts";
import { cn } from "../../lib/utils.ts";
import { repliesWord } from "../comment-thread.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { useShortcutHint } from "../ui/shortcuts.tsx";

/**
 * Comments on a Space workbook's cells and ranges in its grid (board D26):
 * a small ink corner on a cell with an open thread, whose hover shows the
 * thread and whose click opens it; the selected thread's cells tinted grey
 * inside a 2 px ink frame; "Comment" on a cell's right-click menu and ⌥⌘M.
 * Only a grid given {@link StudioSheetsCommentProps} draws any of it:
 * Studio's grid, a viewer's and a private workbook's never do.
 */

/** What the grid needs to show a workbook's comments and start new ones. */
export interface StudioSheetsCommentProps {
  /** Every thread with where it stands, in reading order (`sheetCommentsView`), open and resolved. */
  readonly threads: ReadonlyArray<AnchoredThread<WorkbookCommentAnchorPlace>>;
  readonly activeCommentId: string | null;
  /** A corner was clicked: the page opens its thread. */
  readonly onSelectComment: (commentId: string) => void;
  /** Comment on the selected cell or range, from the right-click menu, ⌥⌘M or a button. */
  readonly onStartComment: (target: SheetCommentTarget) => void;
}

/** Starting a comment on the selection, as a button beside the grid offers it (⌥⌘M does the same). */
export interface SheetCommentAction {
  readonly enabled: boolean;
  readonly start: () => void;
}

/**
 * Cells to show, from outside the grid (a thread picked in the Comments
 * panel or opened from the Inbox): the grid moves to their sheet, selects
 * them and scrolls their top-left cell into view, once per `request`.
 */
export interface SheetRevealTarget {
  readonly sheetId: string;
  readonly startRow: number;
  readonly startCol: number;
  readonly endRow: number;
  readonly endCol: number;
  /** Shows the charts too, over the grid. */
  readonly withCharts?: boolean;
  readonly request: number;
}

/** The preview card's width in pixels. */
const previewWidthPx = 260;
const previewGapPx = 4;

/** What one cell draws of the comments: its corner and, when the selected thread covers it, its frame. */
export function SheetCellCommentMarks({
  row,
  col,
  cellRef,
  marks,
  onSelectComment,
}: {
  row: number;
  col: number;
  /** The cell's canonical A1 address. */
  cellRef: string;
  marks: SheetGridCommentMarks;
  onSelectComment: (commentId: string) => void;
}) {
  const corner = marks.cornerByCell.get(cellRef);
  const range = marks.selectedRange;
  const framed = range !== null && isCellInRange(row, col, range);
  if (corner === undefined && !framed) return null;
  return (
    <>
      {framed ? <SheetCellCommentFrame row={row} col={col} range={range} /> : null}
      {corner === undefined ? null : (
        <SheetCellCommentCorner corner={corner} cellRef={cellRef} onSelect={onSelectComment} />
      )}
    </>
  );
}

/** The selected thread's grey tint over one of its cells, with the ink frame on the range's edges. */
function SheetCellCommentFrame({
  row,
  col,
  range,
}: {
  row: number;
  col: number;
  range: NormalizedSheetRange;
}) {
  return (
    <span
      aria-hidden="true"
      data-testid="sheet-comment-frame"
      data-edges={[
        row === range.startRow ? "top" : "",
        col === range.endCol ? "right" : "",
        row === range.endRow ? "bottom" : "",
        col === range.startCol ? "left" : "",
      ]
        .filter((edge) => edge !== "")
        .join(" ")}
      className={cn(
        "pointer-events-none absolute inset-0 border-primary bg-primary/[0.08]",
        row === range.startRow && "border-t-2",
        col === range.endCol && "border-r-2",
        row === range.endRow && "border-b-2",
        col === range.startCol && "border-l-2",
      )}
    />
  );
}

/**
 * A corner at a cell's top right: hovering shows its thread's first
 * message, a click opens the thread. Its presses are its own, never the
 * start of a selection or an edit.
 */
function SheetCellCommentCorner({
  corner,
  cellRef,
  onSelect,
}: {
  corner: SheetCommentCorner;
  cellRef: string;
  onSelect: (commentId: string) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [hoverAt, setHoverAt] = useState<{ left: number; top: number } | null>(null);
  const showPreview = () => {
    const rect = button.current?.getBoundingClientRect();
    if (rect === undefined) return;
    const right = rect.right + previewGapPx;
    const fits = right + previewWidthPx <= window.innerWidth;
    setHoverAt({ left: fits ? right : Math.max(0, rect.left - previewWidthPx), top: rect.top });
  };
  // The card is fixed to where the corner was: a scroll would leave it behind.
  const previewOpen = hoverAt !== null;
  useEffect(() => {
    if (!previewOpen) return undefined;
    const dismiss = () => setHoverAt(null);
    window.addEventListener("scroll", dismiss, { capture: true, passive: true });
    window.addEventListener("wheel", dismiss, { capture: true, passive: true });
    return () => {
      window.removeEventListener("scroll", dismiss, { capture: true });
      window.removeEventListener("wheel", dismiss, { capture: true });
    };
  }, [previewOpen]);
  return (
    <>
      <button
        ref={button}
        type="button"
        tabIndex={-1}
        data-comment-corner={cellRef}
        data-active={corner.active ? "true" : undefined}
        aria-label={
          corner.count === 1 ? `Comment on ${cellRef}` : `${corner.count} comments on ${cellRef}`
        }
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setHoverAt(null);
          onSelect(corner.threadId);
        }}
        onPointerEnter={showPreview}
        onPointerLeave={() => setHoverAt(null)}
        className="absolute top-0 right-0 z-[1] flex size-3 cursor-pointer items-start justify-end"
      >
        {/* Board D26: 8 px, or 9 while its thread is open. */}
        <span
          aria-hidden="true"
          className={cn(
            "block size-0 border-t-primary border-l-transparent",
            corner.active ? "border-t-[9px] border-l-[9px]" : "border-t-[8px] border-l-[8px]",
          )}
        />
      </button>
      {hoverAt === null
        ? null
        : createPortal(
            <SheetCommentPreviewCard corner={corner} left={hoverAt.left} top={hoverAt.top} />,
            document.body,
          )}
    </>
  );
}

/** A quiet card with a thread's first message, beside the corner being hovered. */
function SheetCommentPreviewCard({
  corner,
  left,
  top,
}: {
  corner: SheetCommentCorner;
  left: number;
  top: number;
}) {
  const now = useNow(60_000);
  const { preview, count } = corner;
  const at = Date.parse(preview.createdAt);
  return (
    <div
      role="tooltip"
      data-testid="sheet-comment-preview"
      // `ph-no-capture`: a portal outside Studio's page, so it says so itself (`lib/analytics.ts`).
      className="ph-no-capture pointer-events-none fixed z-50 flex flex-col gap-1 rounded-lg border border-border bg-popover p-3 text-foreground shadow-md"
      style={{ left, top, width: previewWidthPx }}
    >
      <p className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-detail font-semibold">{preview.authorName}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {Number.isNaN(at) ? null : relativeTime(at, now)}
        </span>
      </p>
      <p className="line-clamp-3 text-detail whitespace-pre-wrap wrap-anywhere">{preview.body}</p>
      {preview.replyCount > 0 || count > 1 ? (
        <p className="text-xs text-muted-foreground">
          {[
            preview.replyCount > 0 ? repliesWord(preview.replyCount) : "",
            count > 1 ? `${count} threads here` : "",
          ]
            .filter((part) => part !== "")
            .join(" · ")}
        </p>
      ) : null}
    </div>
  );
}

/** The right-click menu on a cell, opened at the pointer, with "Comment" and its keys. */
function SheetCommentContextMenu({
  at,
  onComment,
  onClosed,
}: {
  at: { readonly x: number; readonly y: number };
  onComment: () => void;
  onClosed: () => void;
}) {
  const [open, setOpen] = useState(true);
  const afterMenu = useAfterMenuClose();
  const hint = useShortcutHint(commentKeys);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        afterMenu.onOpenChange(next);
        setOpen(next);
      }}
      onOpenChangeComplete={(next) => {
        afterMenu.onOpenChangeComplete(next);
        if (!next) onClosed();
      }}
    >
      <DropdownMenuTrigger
        render={
          <button
            ref={afterMenu.trigger}
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="pointer-events-none fixed size-0 opacity-0"
            style={{ left: at.x, top: at.y }}
          />
        }
      />
      <DropdownMenuContent align="start" className="w-[200px]">
        <DropdownMenuItem
          label="Comment"
          aria-keyshortcuts={hint.ariaKeyshortcuts}
          onClick={() => afterMenu.afterClose(onComment)}
        >
          Comment
          <DropdownMenuShortcut>{hint.text}</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The grid's comment behaviour, for `studio-sheets-viewer.tsx`: the marks
 * on the sheet shown, the right-click menu, ⌥⌘M, the action a button
 * offers, and moving to cells asked for from outside. With `comments`
 * left out every part is inert: no marks, no menu, no keys.
 */
export function useStudioSheetsComments({
  comments,
  revealTarget,
  activeSheet,
  sheetIds,
  selection,
  normSelection,
  scrollerRef,
  gridRowCount,
  gridColCount,
  visibleRowSet,
  onBeforeMove,
  onSelectRange,
  onSwitchSheet,
  onClearFilter,
  onScrollTo,
}: {
  comments: StudioSheetsCommentProps | null | undefined;
  revealTarget: SheetRevealTarget | null | undefined;
  activeSheet: StudioSheetDefinition | undefined;
  sheetIds: ReadonlyArray<string>;
  selection: SheetSelectionRange;
  normSelection: NormalizedSheetRange;
  scrollerRef: RefObject<HTMLDivElement | null>;
  /** The rows and columns the grid draws now. */
  gridRowCount: number;
  gridColCount: number;
  /** The rows a column filter leaves shown; `undefined` with no filter on. */
  visibleRowSet: ReadonlySet<number> | undefined;
  /** Ends a cell edit before the selection moves. */
  onBeforeMove: () => void;
  onSelectRange: (next: SheetSelectionRange) => void;
  onSwitchSheet: (sheetId: string) => void;
  onClearFilter: () => void;
  onScrollTo: (row: number, col: number) => void;
}) {
  const sheetId = activeSheet?.sheetId;
  const threads = comments?.threads;
  const activeCommentId = comments?.activeCommentId ?? null;
  const marks = useMemo(
    () =>
      threads === undefined || sheetId === undefined
        ? noSheetGridCommentMarks
        : sheetGridCommentMarks(threads, activeCommentId, sheetId),
    [threads, activeCommentId, sheetId],
  );

  const [menu, setMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly target: SheetCommentTarget;
  } | null>(null);

  // The latest selection and callbacks, read when a key, a menu or a button
  // acts, so the handlers below stay the same across renders and the grid's
  // memoised rows and the role bar never redraw for them.
  const latest = useRef({
    comments,
    sheetId,
    selection,
    normSelection,
    onBeforeMove,
    onSelectRange,
  });
  useLayoutEffect(() => {
    latest.current = { comments, sheetId, selection, normSelection, onBeforeMove, onSelectRange };
  });

  const startOnSelection = useCallback(() => {
    const now = latest.current;
    if (now.comments === null || now.comments === undefined || now.sheetId === undefined) return;
    now.comments.onStartComment(sheetCommentTargetFromSelection(now.sheetId, now.selection));
  }, []);

  const hasComments = comments !== null && comments !== undefined;
  const hasSheet = sheetId !== undefined;
  const action = useMemo<SheetCommentAction | null>(
    () => (hasComments ? { enabled: hasSheet, start: startOnSelection } : null),
    [hasComments, hasSheet, startOnSelection],
  );

  /** Handles ⌥⌘M on the grid; `true` when the key was the grid's to take. */
  const onGridKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): boolean => {
      if (!hasComments || !isCommentKey(event)) return false;
      event.preventDefault();
      startOnSelection();
      return true;
    },
    [hasComments, startOnSelection],
  );

  const contextMenu = useCallback(
    (event: MouseEvent<HTMLTableCellElement>, row: number, col: number) => {
      const now = latest.current;
      if (now.sheetId === undefined) return;
      event.preventDefault();
      now.onBeforeMove();
      // A press inside the selection comments on all of it; outside, on that cell.
      const next = isCellInRange(row, col, now.normSelection)
        ? now.selection
        : { anchor: { row, col }, focus: { row, col } };
      if (next !== now.selection) now.onSelectRange(next);
      setMenu({
        x: event.clientX,
        y: event.clientY,
        target: sheetCommentTargetFromSelection(now.sheetId, next),
      });
    },
    [],
  );
  const onCellContextMenu = hasComments && hasSheet ? contextMenu : undefined;

  const menuElement: ReactNode =
    menu === null || comments === null || comments === undefined ? null : (
      <SheetCommentContextMenu
        key={`${menu.x} ${menu.y} ${menu.target.start} ${menu.target.end ?? ""}`}
        at={menu}
        onComment={() => comments.onStartComment(menu.target)}
        onClosed={() => {
          setMenu(null);
          // Back to the grid unless the comment's box took the focus.
          if (document.activeElement === null || document.activeElement === document.body) {
            scrollerRef.current?.focus();
          }
        }}
      />
    );

  // The scroll to a request's cells waits for a render that draws them: a
  // scroll asked for before the grid grows to them (or before a filter
  // hiding them is cleared) is clamped by the browser to the old size. It
  // is dropped once the person moves on (another sheet, another cell).
  // Declared before the effect that sets it, so it first runs in the render
  // after, once the selection and the grid's size are those of the request.
  const pendingScroll = useRef<{
    readonly sheetId: string;
    readonly row: number;
    readonly col: number;
  } | null>(null);
  useEffect(() => {
    const pending = pendingScroll.current;
    if (pending === null) return;
    if (
      sheetId !== pending.sheetId ||
      selection.anchor.row !== pending.row ||
      selection.anchor.col !== pending.col
    ) {
      pendingScroll.current = null;
      return;
    }
    const drawn =
      pending.row <= gridRowCount &&
      pending.col <= gridColCount &&
      (visibleRowSet === undefined || visibleRowSet.has(pending.row));
    if (!drawn) return;
    pendingScroll.current = null;
    onScrollTo(pending.row, pending.col);
  });

  // Each request is followed once: to its sheet first, then (once that
  // sheet shows) its cells. A request for a sheet the workbook lacks is
  // dropped. A column filter that hides any of the cells is cleared, so the
  // selection stays on them.
  const followed = useRef(0);
  useEffect(() => {
    if (revealTarget === null || revealTarget === undefined) return;
    if (revealTarget.request === followed.current) return;
    if (sheetId !== revealTarget.sheetId) {
      if (sheetIds.includes(revealTarget.sheetId)) {
        onBeforeMove();
        onSwitchSheet(revealTarget.sheetId);
      } else {
        followed.current = revealTarget.request;
      }
      return;
    }
    followed.current = revealTarget.request;
    onBeforeMove();
    if (visibleRowSet !== undefined) {
      for (let row = revealTarget.startRow; row <= revealTarget.endRow; row += 1) {
        if (!visibleRowSet.has(row)) {
          onClearFilter();
          break;
        }
      }
    }
    // A new selection always renders again, which runs the scroll above.
    onSelectRange({
      anchor: { row: revealTarget.startRow, col: revealTarget.startCol },
      focus: { row: revealTarget.endRow, col: revealTarget.endCol },
    });
    pendingScroll.current = {
      sheetId: revealTarget.sheetId,
      row: revealTarget.startRow,
      col: revealTarget.startCol,
    };
  }, [
    revealTarget,
    sheetId,
    sheetIds,
    visibleRowSet,
    onBeforeMove,
    onClearFilter,
    onSelectRange,
    onSwitchSheet,
  ]);

  return {
    marks: hasComments ? marks : null,
    onSelectComment: comments?.onSelectComment,
    action,
    onGridKeyDown,
    onCellContextMenu,
    menuElement,
  };
}
