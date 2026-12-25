import type { ReactNode } from "react";

/** The header across the top of a page of the main column. */
export function PageHeader({
  title,
  heading,
  meta,
  action,
}: {
  title: string;
  /** Drawn in place of the plain title, such as Studio's editable breadcrumb; holds the `h1`. */
  heading?: ReactNode;
  /** A quiet line beside the title, such as how many people. */
  meta?: string | undefined;
  /** A button at the header's end. */
  action?: ReactNode;
}) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-pane-border px-6">
      {heading ?? (
        <h1 title={title} className="truncate text-base font-semibold">
          {title}
        </h1>
      )}
      {meta === undefined ? null : (
        <p className="min-w-0 truncate tabular-nums text-xs text-muted-foreground">{meta}</p>
      )}
      {action}
    </header>
  );
}
