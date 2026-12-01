import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// UI SDK has no table, so these are plain elements in shadcn's shape (its
// names, `data-slot`), like the badge. The table is fixed-layout: columns
// keep their widths, and a cell's long text is cut by the caller
// (`truncate`) instead of widening the table. Settings › Slack's People
// and Channels tabs draw with it.

/** A table, full width, in a container of its own. */
function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <div data-slot="table-container" className="relative w-full">
      <table
        data-slot="table"
        className={cn("w-full table-fixed border-collapse text-left", className)}
        {...props}
      />
    </div>
  );
}

/** The header rows: column names, small and muted. */
function TableHeader({ className, ...props }: ComponentProps<"thead">) {
  return <thead data-slot="table-header" className={cn(className)} {...props} />;
}

function TableBody({ className, ...props }: ComponentProps<"tbody">) {
  return <tbody data-slot="table-body" className={cn(className)} {...props} />;
}

/** A row of the body, with a line above it; a header row has none. */
function TableRow({ className, ...props }: ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "border-t in-data-[slot=table-header]:border-t-0",
        "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        className,
      )}
      {...props}
    />
  );
}

/** A column's name. Give it `scope="col"`, and a width for a fixed column. */
function TableHead({ className, ...props }: ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-8 pr-4 text-left align-middle text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase last:pr-0",
        className,
      )}
      {...props}
    />
  );
}

function TableCell({ className, ...props }: ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn("min-w-0 pr-4 align-middle last:pr-0", className)}
      {...props}
    />
  );
}

export { Table, TableBody, TableCell, TableHead, TableHeader, TableRow };
