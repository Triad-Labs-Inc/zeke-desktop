import { CopyIcon, FilterIcon } from "lucide-react";
import { memo } from "react";
import { Button } from "../ui/button.tsx";

/** The read-only roles a workbook's line speaks for. */
export type SheetReadOnlyRole = "view" | "comment";

/** The line in place of the toolbar (board D24), in its role's words. */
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
        text: "Cell comments are on their way in this release. Until they arrive you can view this sheet, filter it for yourself and copy cells.",
      };

/**
 * A viewer's or commenter's workbook (board D24): one calm line in place of
 * the toolbar, then Take a private copy (into Studio, where they can edit
 * it), and Filter, which filters for this person alone.
 */
export const StudioSheetsRoleBar = memo(function StudioSheetsRoleBar({
  role,
  spaceName,
  filterOpen,
  filterActive,
  onToggleFilter,
  onPrivateCopy,
}: {
  role: SheetReadOnlyRole;
  spaceName: string | null;
  filterOpen: boolean;
  filterActive: boolean;
  onToggleFilter: () => void;
  /** Saves a private copy into Studio; left out, or `null` while one cannot be taken. */
  onPrivateCopy?: (() => void) | null;
}) {
  const line = sheetRoleLine(role, spaceName);
  return (
    <div
      role="status"
      data-testid="sheets-role-bar"
      className="flex h-11 shrink-0 items-center gap-2.5 border-b border-border px-4"
    >
      <span className="shrink-0 rounded-full bg-muted px-2.5 py-[3px] text-xs/4 font-semibold text-muted-foreground">
        {line.chip}
      </span>
      <p className="min-w-0 flex-1 truncate text-[13px]/[18px] text-muted-foreground">
        {line.text}
      </p>
      {onPrivateCopy === undefined ? null : (
        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={onPrivateCopy === null}
          onClick={() => onPrivateCopy?.()}
          className="h-6 shrink-0 gap-1 px-2 text-[11px] [&_svg]:size-3"
        >
          <CopyIcon aria-hidden="true" />
          <span>Take a private copy</span>
        </Button>
      )}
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
