import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

/** The header across the top of a page of the main column. */
export function PageHeader({
  title,
  heading,
  meta,
  action,
  roomy = false,
}: {
  title: string;
  /** Drawn in place of the plain title, such as Studio's editable breadcrumb; holds the `h1`. */
  heading?: ReactNode;
  /** A quiet line beside the title, such as how many people. */
  meta?: string | undefined;
  /** A button at the header's end. */
  action?: ReactNode;
  /** Studio's taller bar, a container its actions fold to the width of (`@…/page-header:`). */
  roomy?: boolean;
}) {
  return (
    <header
      className={cn(
        "flex shrink-0 items-center gap-3 border-b border-pane-border px-6",
        roomy ? "@container/page-header h-14 short:h-11 short:px-3" : "h-12",
      )}
    >
      {heading ?? (
        <h1 title={title} className="truncate text-base font-semibold">
          {title}
        </h1>
      )}
      {meta === undefined ? null : (
        <p
          className={cn(
            "truncate tabular-nums text-xs text-muted-foreground",
            // The title needs a narrow bar's room more: the conversation says the same.
            roomy
              ? "hidden shrink-0 @[480px]/page-header:block short:@max-lg/page-header:hidden"
              : "min-w-0",
          )}
        >
          {meta}
        </p>
      )}
      {action}
    </header>
  );
}
