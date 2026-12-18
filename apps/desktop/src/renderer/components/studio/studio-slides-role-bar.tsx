import { EyeIcon, MessageSquareIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

/** The read-only roles a Space deck's line speaks for. */
export type DeckReadOnlyRole = "view" | "comment";

/**
 * The line in place of the toolbar, in its role's words: a viewer's
 * (board C17); a commenter's says comments are on their way, as a
 * workbook's does (D24), until Slides comments arrive (C18's Comment).
 */
export const deckRoleLine = (
  role: DeckReadOnlyRole,
  spaceName: string | null,
): { readonly chip: string; readonly text: string } =>
  role === "view"
    ? {
        chip: "View only",
        text: `You can view this deck. ${
          spaceName === null
            ? "People who can edit it can change your role."
            : `Members who can edit ${spaceName} can change your role.`
        }`,
      }
    : {
        chip: "Can comment",
        text: "Comments on slides are on their way in this release. Until they arrive you can select objects, read speaker notes, present and export.",
      };

/**
 * A viewer's or commenter's deck (boards C17, C18): one calm line in place
 * of the toolbar, its role in a chip, then the zoom at the right.
 */
export const StudioSlidesRoleBar = memo(function StudioSlidesRoleBar({
  role,
  spaceName,
  zoom,
}: {
  role: DeckReadOnlyRole;
  spaceName: string | null;
  /** The editor's zoom menu (`SlidesToolbarSlot.zoom`). */
  zoom: ReactNode;
}) {
  const line = deckRoleLine(role, spaceName);
  const Icon = role === "view" ? EyeIcon : MessageSquareIcon;
  return (
    <div
      role="status"
      data-testid="slides-role-bar"
      className="flex h-11 shrink-0 items-center justify-between gap-2.5 border-b border-border bg-background px-4"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-[3px] text-xs/4 font-semibold text-muted-foreground">
          <Icon aria-hidden="true" strokeWidth={2} className="size-3" />
          {line.chip}
        </span>
        <p className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground">{line.text}</p>
      </div>
      {zoom}
    </div>
  );
});
