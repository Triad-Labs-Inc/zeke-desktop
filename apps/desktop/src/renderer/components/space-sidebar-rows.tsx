import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { SpaceIcon } from "./doc-kind-mark.tsx";
import { Collapsible, CollapsiblePanel } from "./ui/collapsible.tsx";

/**
 * A Space in the Docs sidebar (boards A1 to A3): its chevron opens and
 * closes its documents; its name opens its home. A Space where the person
 * can only view or comment says so in grey at the row's end. The Space on
 * screen takes the sidebar's selection, as an open doc does.
 */
export function SpaceGroupRow({
  name,
  roleHint,
  open,
  current,
  onOpenChange,
  onOpenSpace,
  children,
}: {
  name: string;
  roleHint: string | null;
  open: boolean;
  current: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSpace: () => void;
  children: ReactNode;
}) {
  return (
    <Collapsible render={<li />} open={open} onOpenChange={onOpenChange} className="gap-0">
      <div
        className={cn(
          "group/row flex h-[30px] min-w-0 items-center gap-1.5 rounded-sm pl-2 text-sm/5 font-medium text-sidebar-foreground",
          current ? "bg-sidebar-accent" : "hover:bg-accent",
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? `Hide the documents of ${name}` : `Show the documents of ${name}`}
          onClick={() => onOpenChange(!open)}
          className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ChevronRightIcon
            aria-hidden="true"
            strokeWidth={2.6}
            className={cn("size-3 transition-transform", open && "rotate-90")}
          />
        </button>
        <button
          type="button"
          aria-current={current ? "page" : undefined}
          onClick={onOpenSpace}
          className={cn(
            "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm pr-2 text-left",
            "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            current && "font-semibold",
          )}
        >
          <SpaceIcon
            className={cn(
              "size-[15px]",
              current || open ? "text-sidebar-foreground" : "text-muted-foreground",
            )}
          />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {roleHint === null ? null : (
            <span className="shrink-0 text-xs/4 font-normal text-muted-foreground">
              <span className="sr-only">, </span>
              {roleHint}
            </span>
          )}
        </button>
      </div>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}
