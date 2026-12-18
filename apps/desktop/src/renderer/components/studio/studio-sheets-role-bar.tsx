import { EyeIcon, FilterIcon } from "lucide-react";
import { memo } from "react";
import { commentKeys } from "../../lib/commentKeys.ts";
import { CommentBubbleIcon } from "../comment-thread.tsx";
import { Button } from "../ui/button.tsx";
import { useShortcutHint } from "../ui/shortcuts.tsx";
import type { SheetCommentAction } from "./studio-sheets-comments.tsx";

/** The read-only roles a workbook's line speaks for. */
export type SheetReadOnlyRole = "view" | "comment";

/** The line in place of the toolbar (boards D24, D26), in its role's words. */
export const sheetRoleLine = (
  role: SheetReadOnlyRole,
  spaceName: string | null,
): { readonly chip: string; readonly text: string } =>
  role === "view"
    ? {
        chip: "View only",
        text: `You can view this sheet, filter it for yourself, and copy cells. ${
          spaceName === null
            ? "People who can edit it can change your role."
            : `Members who can edit ${spaceName} can change your role.`
        }`,
      }
    : {
        chip: "Can comment",
        text: "Select a cell or range, then Comment.",
      };

/**
 * A viewer's or commenter's workbook (boards D24, D26): one calm line in
 * place of the toolbar, its role in a chip, then Filter, which filters for
 * this person alone. A commenter's has its Comment button before Filter,
 * which starts a comment on the selected cell or range (⌥⌘M does the same),
 * as a deck's commenter line (C18). Take a private copy sits in the header
 * (`SheetHeaderActions`).
 */
export const StudioSheetsRoleBar = memo(function StudioSheetsRoleBar({
  role,
  spaceName,
  filterOpen,
  filterActive,
  onToggleFilter,
  comment = null,
}: {
  role: SheetReadOnlyRole;
  spaceName: string | null;
  filterOpen: boolean;
  filterActive: boolean;
  onToggleFilter: () => void;
  /** A commenter's Comment button (`SheetsToolbarSlot.comment`); `null` for none. */
  comment?: SheetCommentAction | null;
}) {
  const line = sheetRoleLine(role, spaceName);
  const commenter = role === "comment";
  const commentKey = useShortcutHint(commentKeys);
  return (
    <div
      data-testid="sheets-role-bar"
      className="flex h-11 shrink-0 items-center gap-2.5 border-b border-border bg-background px-4"
    >
      <div role="status" className="flex min-w-0 flex-1 items-center gap-2.5">
        <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-[3px] text-xs/4 font-semibold text-muted-foreground">
          {commenter ? (
            <CommentBubbleIcon className="size-3" />
          ) : (
            <EyeIcon aria-hidden="true" strokeWidth={2} className="size-3" />
          )}
          {line.chip}
        </span>
        <p className="min-w-0 flex-1 truncate text-[13px]/[18px] text-muted-foreground">
          {line.text}
        </p>
      </div>
      {commenter && comment !== null ? (
        <Button
          type="button"
          variant="outline"
          aria-label="Comment"
          aria-keyshortcuts={commentKey.ariaKeyshortcuts}
          disabled={!comment.enabled}
          onClick={comment.start}
          className="h-auto shrink-0 gap-1.5 rounded-lg px-2.5 py-1 text-[13px] font-medium"
        >
          <CommentBubbleIcon className="size-3.5" />
          Comment
          <span aria-hidden="true" className="text-[13px] font-medium text-muted-foreground/80">
            {commentKey.text}
          </span>
        </Button>
      ) : null}
      <Button
        type="button"
        variant={filterOpen || filterActive ? "secondary" : "ghost"}
        size="md"
        aria-label="Filter column"
        aria-pressed={filterOpen || filterActive}
        onClick={onToggleFilter}
        className="h-6 shrink-0 gap-1 px-2 text-[11px] [&_svg]:size-3"
      >
        <FilterIcon aria-hidden="true" />
        <span>{filterActive ? "Filtered" : "Filter"}</span>
      </Button>
    </div>
  );
});
