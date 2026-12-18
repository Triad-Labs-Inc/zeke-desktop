import { EyeIcon } from "lucide-react";
import { memo, type ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import type { SlideCommentAction } from "./studio-slides-comment-draft.tsx";

/** The read-only roles a Space deck's line speaks for. */
export type DeckReadOnlyRole = "view" | "comment";

/** The line in place of the toolbar, in its role's words (boards C17, C18). */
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
        text: "Select an object or some text, then Comment.",
      };

/** The speech bubble of a commenter's chip and Comment button (board C18). */
function SpeechBubbleIcon({ className }: { className: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M4 5h16v11H9l-5 4z" />
    </svg>
  );
}

/**
 * A viewer's or commenter's deck (boards C17, C18): one calm line in place
 * of the toolbar, its role in a chip, then the zoom at the right. A
 * commenter's has its Comment button before the zoom, which starts a
 * comment on what is selected (⌥⌘M does the same).
 */
export const StudioSlidesRoleBar = memo(function StudioSlidesRoleBar({
  role,
  spaceName,
  zoom,
  comment,
}: {
  role: DeckReadOnlyRole;
  spaceName: string | null;
  /** The editor's zoom menu (`SlidesToolbarSlot.zoom`). */
  zoom: ReactNode;
  /** A commenter's Comment button (`SlidesToolbarSlot.comment`); `null` for none. */
  comment: SlideCommentAction | null;
}) {
  const line = deckRoleLine(role, spaceName);
  const commenter = role === "comment";
  return (
    <div
      data-testid="slides-role-bar"
      className="flex h-11 shrink-0 items-center justify-between gap-2.5 border-b border-border bg-background px-4"
    >
      <div role="status" className="flex min-w-0 items-center gap-[10px]">
        <span className="flex shrink-0 items-center gap-[6px] rounded-full bg-muted px-[10px] py-[3px] text-[12px]/4 font-semibold text-muted-foreground">
          {commenter ? (
            <SpeechBubbleIcon className="size-3" />
          ) : (
            <EyeIcon aria-hidden="true" strokeWidth={2} className="size-3" />
          )}
          {line.chip}
        </span>
        <p className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground">{line.text}</p>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {commenter && comment !== null ? (
          <Button
            type="button"
            variant="outline"
            aria-label="Comment"
            aria-keyshortcuts="Alt+Meta+M"
            disabled={!comment.enabled}
            onClick={comment.start}
            className="h-auto gap-[6px] rounded-lg px-[10px] py-1 text-[13px] font-medium"
          >
            <SpeechBubbleIcon className="size-3.5" />
            Comment
            <span aria-hidden="true" className="text-[13px] font-medium text-muted-foreground/80">
              ⌥⌘M
            </span>
          </Button>
        ) : null}
        {zoom}
      </div>
    </div>
  );
});
