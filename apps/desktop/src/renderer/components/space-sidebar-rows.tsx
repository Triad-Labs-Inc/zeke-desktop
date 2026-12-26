import { ChevronRightIcon, LockIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { DocPlace } from "../lib/arrangedPlaces.ts";
import type { SpaceMark } from "../lib/docsSidebar.ts";
import { memberCountLabel } from "../lib/spaces.ts";
import { cn } from "../lib/utils.ts";
import { DropLine, dropRowClass, useDragItem, useDropTarget, useRefuses } from "./arranging.tsx";
import { Collapsible, CollapsiblePanel } from "./ui/collapsible.tsx";

/**
 * A Space in the sidebar's one list (board 14), Personal first among them:
 * its chevron opens and closes its documents; its name opens its home. At
 * the row's end, a lock when only the person is in it, how many people are,
 * or in words that they can only view or comment. The Space on screen takes
 * the sidebar's selection, as an open doc does.
 *
 * A doc dropped on the row goes on top of the Space, and the row opens when
 * one is held over it. Another Space goes above or below the whole of it,
 * its documents too; nothing goes above Personal.
 */
export function SpaceGroupRow({
  place,
  previous,
  name,
  icon,
  mark,
  open,
  current,
  onOpenChange,
  onOpenSpace,
  menu = null,
  children,
}: {
  /** The top of the Space, or of Personal. */
  place: DocPlace;
  /** The Space above it in the list; `null` for the first after Personal, and for Personal. */
  previous: string | null;
  name: string;
  /** 16 wide: the Space mark, or for Personal the person's face. */
  icon: ReactNode;
  /** `null` for Personal, which is always the person's alone. */
  mark: SpaceMark | null;
  open: boolean;
  current: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSpace: () => void;
  /** A button over the row's right end, shown on hover or focus. */
  menu?: ReactNode;
  children: ReactNode;
}) {
  const spaceId = place.kind === "space" ? place.spaceId : null;
  const { dragging, drag, keys } = useDragItem({ kind: "space", id: spaceId ?? "personal" });
  const into = useDropTarget(
    (dragged) => (dragged.kind === "space" ? null : { spot: { kind: "into", place }, zone: "on" }),
    { closed: !open, onOpen: () => onOpenChange(true) },
  );
  const beside = useDropTarget((dragged, ratio) =>
    dragged.kind !== "space"
      ? null
      : spaceId !== null && ratio < 0.5
        ? { spot: { kind: "after-space", after: previous }, zone: "before" }
        : { spot: { kind: "after-space", after: spaceId }, zone: "after" },
  );
  const refuses = useRefuses(place);
  return (
    <Collapsible
      render={<li />}
      open={open}
      onOpenChange={onOpenChange}
      className="relative gap-0"
      {...beside.drop}
    >
      <DropLine mark={beside.mark} />
      <div
        {...drag}
        {...into.drop}
        className={cn(
          "group/row relative flex h-[30px] min-w-0 items-center gap-1.5 rounded-sm pl-2 text-sm font-normal text-sidebar-foreground",
          current ? "bg-sidebar-accent" : "hover:bg-accent",
          dropRowClass(into.mark, dragging || refuses),
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? `Hide the documents of ${name}` : `Show the documents of ${name}`}
          onClick={() => onOpenChange(!open)}
          className="-mx-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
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
          {...keys}
          className={cn(
            "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm pr-2 text-left",
            "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            current && "font-medium",
            menu !== null && "pr-8",
          )}
        >
          {icon}
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {mark === null ? null : (
            <span
              className={cn(
                "flex shrink-0",
                // Over the room kept for the ⋯, which takes its place.
                menu !== null &&
                  "-mr-6 group-focus-within/row:opacity-0 group-hover/row:opacity-0 group-has-aria-expanded/row:opacity-0",
              )}
            >
              <SpaceMarkWords mark={mark} />
            </span>
          )}
        </button>
        {menu}
      </div>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}

function SpaceMarkWords({ mark }: { mark: SpaceMark }) {
  if (mark.kind === "only-you") {
    return (
      <span title="Only you" className="shrink-0 text-muted-foreground">
        <LockIcon aria-hidden="true" strokeWidth={2.2} className="size-3" />
        <span className="sr-only">, only you</span>
      </span>
    );
  }
  const words = mark.kind === "role" ? mark.words : memberCountLabel(mark.count);
  return (
    <span title={words} className="shrink-0 text-xs font-normal text-muted-foreground">
      <span className="sr-only">, </span>
      {mark.kind === "role" ? (
        words
      ) : (
        <>
          <span aria-hidden="true">{mark.count}</span>
          <span className="sr-only">{words}</span>
        </>
      )}
    </span>
  );
}
