import { cn } from "../lib/utils.ts";
import { CommentBubbleIcon } from "./comment-thread.tsx";

/** What a header's Comments button shows and does (a deck's, a workbook's). */
export interface CommentsButtonState {
  readonly open: boolean;
  /** Open threads in the whole document, those no longer anchored included. */
  readonly openCount: number;
  readonly onToggle: () => void;
}

/**
 * Opens and closes a document's comments (B7, B13, C18, D26): a speech
 * bubble and, when there are any, the open threads. As high as the
 * header's other buttons, and closer set in a narrow window.
 */
export function CommentsButton({
  open,
  openCount,
  onToggle,
  narrow,
}: CommentsButtonState & { readonly narrow: boolean }) {
  return (
    <button
      type="button"
      aria-label={openCount > 0 ? `Comments, ${openCount} open` : "Comments"}
      aria-pressed={open}
      onClick={onToggle}
      className={cn(
        "flex shrink-0 h-7 items-center rounded-md whitespace-nowrap text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
        narrow ? "min-w-7 justify-center gap-1 px-1.5" : "gap-[5px] px-2",
        open && "bg-muted text-foreground",
      )}
    >
      <CommentBubbleIcon strokeWidth={1.9} className="size-[18px] shrink-0" />
      {openCount > 0 ? (
        <span aria-hidden="true" className="text-detail">
          {openCount}
        </span>
      ) : null}
    </button>
  );
}
