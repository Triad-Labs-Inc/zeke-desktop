import { Loader2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

/**
 * The raised box Studio's conversation shows a thing in: a document, a
 * codebase, an approval, a failure. A card is `studioCardClass` on whatever
 * element fits (a button, a section, a list item) with one or more
 * `StudioCardRow`s inside, or its own content in the title and detail styles.
 */
export const studioCardClass = "min-w-0 rounded-[12px] border border-border bg-card";

/** A card that waits for the person, or stands for work under way: a stronger edge, and a little rounder. */
export const studioStrongCardClass = "min-w-0 rounded-xl border border-border-strong bg-card";

export const studioCardTitleClass = "text-heading font-semibold text-foreground";
export const studioCardDetailClass = "text-detail text-muted-foreground";

/**
 * One line of a card: a mark, a title over a quiet second line, and what can
 * be done with it. The action moves under the words when the card is narrow.
 * Only spans, so a whole card can be one button.
 */
export function StudioCardRow({
  mark,
  title,
  detail,
  action,
  className,
}: {
  readonly mark?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly action?: ReactNode;
  readonly className?: string;
}) {
  return (
    <span className={cn("flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2", className)}>
      <span className="flex min-w-0 flex-1 basis-48 items-center gap-3">
        {mark}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn("truncate", studioCardTitleClass)}>{title}</span>
          {detail === undefined ? null : (
            <span className={cn("truncate", studioCardDetailClass)}>{detail}</span>
          )}
        </span>
      </span>
      {action === undefined ? null : (
        <span className="ml-auto flex shrink-0 items-center gap-2">{action}</span>
      )}
    </span>
  );
}

/** The 40-pixel tile a row's icon sits in. Decorative: the words beside it say what it is. */
export function StudioCardIcon({ children }: { readonly children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-card-fill text-muted-foreground [&_svg]:size-5"
    >
      {children}
    </span>
  );
}

/** The words beside `StudioWorkingMark`. */
export const studioWorkingTextClass = "text-working";

/** Work under way: a turning ring, still for someone who asked for less motion. */
export function StudioWorkingMark({ className }: { readonly className?: string }) {
  return (
    <Loader2Icon
      aria-hidden="true"
      data-studio-working-mark=""
      className={cn(
        "size-3.5 shrink-0 motion-safe:animate-spin",
        studioWorkingTextClass,
        className,
      )}
    />
  );
}
