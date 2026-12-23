import type { WorkbookCommentAnchorPlace } from "@zeke/doc-format/workbookEditing";
import type { StudioSheetDefinition, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { XIcon } from "lucide-react";
import { type KeyboardEvent, useMemo } from "react";
import type { DocCommentEncoded } from "../../docsIpc.ts";
import type {
  AnchoredCommentsMode,
  AnchoredCommentsView,
  AnchoredThread,
} from "../lib/anchoredComments.ts";
import { mentionedIdsIn } from "../lib/docComments.ts";
import { cn } from "../lib/utils.ts";
import type { SharePerson } from "../lib/docShare.ts";
import {
  cellCommentRequestAnchor,
  type SheetCommentTarget,
  sheetCommentAnchorLabel,
  sheetCommentQuote,
} from "../lib/sheetComments.ts";
import type { DocCommentsController } from "../lib/useDocComments.ts";
import { type AnchoredCommentsCopy, AnchoredCommentsPanel } from "./anchored-comments-panel.tsx";
import { type CommentAuthor, CommentComposerCore } from "./comment-thread.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A Space workbook's comments beside its grid (boards B13, B14, D26):
 * 296 wide (as a narrow window's drawer over the grid, 280 wide and closed
 * with Escape too, F31a), a "Comments" heading with ✕, the new comment being written
 * (what it is on, then the box), then {@link AnchoredCommentsPanel} with
 * a workbook's words. `view` comes from `sheetCommentsView`, which the
 * sheet page also reads for the grid's corners and counts.
 */

/** A new comment being written on a cell or range; `key` is new for each new draft. */
export interface SheetCommentDraft {
  readonly key: number;
  /** Where it goes, as the workbook reads now (`workbookCommentAnchorFor`). */
  readonly target: SheetCommentTarget;
}

/** "Comments", with the open threads beside it when there are any (board B13: "Comments 3"). */
const commentsHeading = (openCount: number): string =>
  openCount > 0 ? `Comments ${openCount}` : "Comments";

export function SheetCommentsPanel({
  workbook,
  view,
  mode,
  onModeChange,
  comments,
  people,
  activeCommentId,
  onSelectComment,
  focusRequest,
  you,
  draft = null,
  onDraftDone,
  onCreated,
  onClose,
  drawer = false,
}: {
  /** The workbook as it reads now, for sheet names and each cell's row and column labels. */
  workbook: StudioSheetsWorkbook;
  view: AnchoredCommentsView<WorkbookCommentAnchorPlace>;
  mode: AnchoredCommentsMode;
  onModeChange: (mode: AnchoredCommentsMode) => void;
  comments: DocCommentsController;
  people: ReadonlyArray<SharePerson>;
  activeCommentId: string | null;
  onSelectComment: (commentId: string) => void;
  focusRequest?: number | undefined;
  /** Who writes a new comment. */
  you: CommentAuthor;
  draft?: SheetCommentDraft | null | undefined;
  /** The draft with this key was sent (`true`) or dropped (`false`); a newer one stays. */
  onDraftDone?: ((key: number, sent: boolean) => void) | undefined;
  /** The draft sent `comment`: the page selects it if that draft is still the one open. */
  onCreated?: ((comment: DocCommentEncoded, draft: SheetCommentDraft) => void) | undefined;
  /** The ✕ in the heading; none when left out. */
  onClose?: (() => void) | undefined;
  /** Drawn as a narrow window's drawer over the grid, which Escape closes. */
  drawer?: boolean | undefined;
}) {
  const sheetsById = useMemo(
    () => new Map(workbook.sheets.map((sheet) => [sheet.sheetId, sheet])),
    [workbook.sheets],
  );

  const copy = useMemo(
    (): AnchoredCommentsCopy => ({
      summary: (shown, open) => `${shown === "scope" ? "This sheet" : "All sheets"} · ${open} open`,
      switchTo: (shown) => (shown === "scope" ? "All sheets" : "This sheet"),
      resolved: (shown, count) =>
        `${count} resolved ${shown === "scope" ? "on this sheet" : "in this workbook"}`,
      hideResolved: "Hide resolved",
      scopeHeading: (sheetId) =>
        (sheetId === null ? undefined : sheetsById.get(sheetId)?.name) ?? "Not on a sheet",
      empty: (shown) =>
        shown === "scope" ? "No open comments on this sheet." : "No open comments.",
      loading: "Loading comments…",
    }),
    [sheetsById],
  );

  const labelOf = (thread: AnchoredThread<WorkbookCommentAnchorPlace>) =>
    sheetCommentAnchorLabel({
      place: thread.anchor,
      sheet: thread.anchor === null ? undefined : sheetsById.get(thread.anchor.sheetId),
      quote: thread.comment.quote,
    });

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // A field's own Escape (a draft, a reply) puts it away first and stops there.
    if (drawer && onClose !== undefined && event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  return (
    <aside
      aria-label="Comments"
      onKeyDown={onKeyDown}
      className={cn(
        "flex shrink-0 flex-col border-l border-border bg-background",
        drawer ? "w-[280px]" : "w-[296px]",
      )}
    >
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border pr-2 pl-4">
        <h2 className="text-[13px] font-semibold text-foreground">
          {commentsHeading(view.counts.open)}
        </h2>
        {onClose === undefined ? null : (
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Close comments"
            onClick={onClose}
            className="size-7 p-0 text-muted-foreground [&_svg]:size-4"
          >
            <XIcon aria-hidden="true" />
          </Button>
        )}
      </div>
      {draft === null ? null : (
        <div className="shrink-0 px-[10px] pt-3">
          <NewSheetComment
            key={draft.key}
            target={draft.target}
            sheet={sheetsById.get(draft.target.sheetId)}
            comments={comments}
            people={people}
            you={you}
            onCreated={onCreated === undefined ? undefined : (made) => onCreated(made, draft)}
            onDone={(sent) => onDraftDone?.(draft.key, sent)}
          />
        </div>
      )}
      <AnchoredCommentsPanel
        view={view}
        mode={mode}
        onModeChange={onModeChange}
        copy={copy}
        labelOf={labelOf}
        comments={comments}
        people={people}
        activeCommentId={activeCommentId}
        onSelectComment={onSelectComment}
        focusRequest={focusRequest}
      />
    </aside>
  );
}

/** The box for a new comment on a cell or range: what it is on, then the shared composer. */
function NewSheetComment({
  target,
  sheet,
  comments,
  people,
  you,
  onCreated,
  onDone,
}: {
  target: SheetCommentTarget;
  sheet: StudioSheetDefinition | undefined;
  comments: DocCommentsController;
  people: ReadonlyArray<SharePerson>;
  you: CommentAuthor;
  onCreated: ((comment: DocCommentEncoded) => void) | undefined;
  onDone: (sent: boolean) => void;
}) {
  const label = sheetCommentAnchorLabel({
    place: { sheetId: target.sheetId, start: target.start, end: target.end ?? null },
    sheet,
    quote: "",
  });
  return (
    <section
      aria-label="New comment"
      className="flex flex-col gap-3 rounded-[10px] border-[1.5px] border-foreground bg-background p-3"
    >
      <p className="truncate text-xs/4 text-muted-foreground">{label}</p>
      <CommentComposerCore
        you={you}
        people={people}
        kept={comments.drafts.newComment}
        onSend={(value) =>
          comments.createComment(
            {
              body: value.text,
              quote: sheetCommentQuote(sheet, target),
              anchor: cellCommentRequestAnchor(target),
              mentionedUserIds: mentionedIdsIn(value.text, value.picks),
            },
            onCreated,
          )
        }
        onDone={onDone}
      />
    </section>
  );
}
