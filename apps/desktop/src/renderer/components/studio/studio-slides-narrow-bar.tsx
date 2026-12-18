import { LockIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

/**
 * In place of the toolbar while the window is under 760 px (board F31a):
 * the deck shows read-only and asks for a wider window, in the calm line
 * a viewer's role bar uses, then the zoom at the right.
 */
export const SlidesNarrowReadOnlyBar = memo(function SlidesNarrowReadOnlyBar({
  zoom,
}: {
  /** The editor's zoom menu, or `null` where its ⋯ holds it. */
  zoom: ReactNode;
}) {
  return (
    <div
      role="status"
      data-testid="slides-narrow-bar"
      className="flex h-11 shrink-0 items-center justify-between gap-2.5 border-b border-border bg-background px-4"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-[3px] text-xs/4 font-semibold text-muted-foreground">
          <LockIcon aria-hidden="true" strokeWidth={2} className="size-3" />
          Read-only
        </span>
        <p className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground">
          Widen the window to edit this deck.
        </p>
      </div>
      {zoom}
    </div>
  );
});
