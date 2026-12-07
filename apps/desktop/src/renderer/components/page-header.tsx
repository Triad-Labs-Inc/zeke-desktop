import type { ReactNode } from "react";

/** The header across the top of a page of the main column. */
export function PageHeader({
  title,
  meta,
  action,
}: {
  title: string;
  /** A quiet line beside the title, such as how many people. */
  meta?: string | undefined;
  /** A button at the header's end. */
  action?: ReactNode;
}) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b px-6">
      <h1 title={title} className="truncate font-display text-base/5 font-bold">
        {title}
      </h1>
      {meta === undefined ? null : (
        <p className="min-w-0 truncate font-mono text-[11px]/4 text-muted-foreground">{meta}</p>
      )}
      {action}
    </header>
  );
}
