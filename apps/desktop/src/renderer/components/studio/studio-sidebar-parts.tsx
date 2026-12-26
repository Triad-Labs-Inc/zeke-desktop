import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import {
  noStudioNeeds,
  type StudioNeedsYou,
  studioNeedsYouWords,
  studioThreadsAtRest,
} from "../../lib/studioProjects.ts";
import { moveInStudioThreads } from "../../lib/studioThreadKeys.ts";
import { isStudioTreeAtWork, type StudioThreadNode } from "../../lib/studioThreadTree.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";

/**
 * What Studio's sidebar is built from. Its rows are roomier than Home's
 * (`pageButtonClass`), and share one lane at the left: a 14-pixel slot for a
 * chevron or a thread's status, then the text, 32 pixels in.
 */

/** What a row looks like at rest, under the pointer, with the focus, and chosen. */
export const studioRowClass = cn(
  "flex w-full min-w-0 items-center rounded-lg text-left text-sm text-sidebar-foreground",
  "hover:not-aria-[current]:bg-accent",
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
  "aria-[current]:bg-sidebar-accent",
);

/** A one-line row with an icon: a view, a file, or New project. */
export const studioNavRowClass = cn(
  studioRowClass,
  "h-9 shrink-0 gap-2.5 px-3 aria-[current=page]:font-medium",
  "[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
);

/**
 * What lies between Studio's name and Settled. In a low window it scrolls as
 * one, or its controls would leave the list below them no height; its edges
 * then reach out by as much as the controls' focus rings do.
 */
export function StudioSidebarPane({ children }: { readonly children: ReactNode }) {
  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col [scrollbar-width:thin]",
        "short:-mx-1 short:-mt-1 short:scroll-py-1 short:overflow-y-auto short:px-1 short:pt-1",
      )}
    >
      {children}
    </div>
  );
}

/**
 * The part that scrolls, under a line. It reaches 4 pixels past the controls
 * above, up to where the column's resize handle starts (`sidebar-resizer.tsx`),
 * so a scrollbar that takes room takes little of the rows'. Without one the
 * rows are exactly as wide as those controls. In a low window the pane
 * around it scrolls instead.
 */
export function StudioSidebarScroll({ children }: { readonly children: ReactNode }) {
  return (
    <div className="@container mt-2 flex min-h-0 flex-1 flex-col border-t border-border short:flex-none">
      <div className="-mr-1 min-h-0 flex-1 scroll-py-1 overflow-y-auto [scrollbar-width:thin] short:mr-0 short:flex-none short:overflow-visible">
        <div className="max-w-[100cqw] py-2">{children}</div>
      </div>
    </div>
  );
}

/**
 * The mark of a thread that waits on the person, or of a fold that hides
 * some: how many approvals to answer, else a dot for a question, for one that
 * was interrupted or failed, or for messages that wait. For the eye only: say
 * `studioNeedsYouWords` beside it.
 */
export function StudioNeedsYouMark({ needs }: { readonly needs: StudioNeedsYou }) {
  if (needs.approvals > 0) {
    return (
      <Badge variant="count" aria-hidden="true">
        {needs.approvals}
      </Badge>
    );
  }
  const dot =
    needs.questions > 0
      ? { title: "Needs an answer", className: "size-2 bg-needs-answer" }
      : needs.interrupted > 0
        ? { title: "Interrupted — click to continue or retry", className: "size-1.5 bg-clay" }
        : needs.failed > 0
          ? { title: "Failed", className: "size-1.5 bg-destructive" }
          : needs.messages > 0
            ? {
                title: "Messages from other threads are waiting for you",
                className: "size-1.5 bg-clay",
              }
            : needs.paused > 0
              ? {
                  title: "Paused — open it to say whether to keep going",
                  className: "size-1.5 bg-clay",
                }
              : null;
  return dot === null ? null : (
    <span
      aria-hidden="true"
      title={dot.title}
      className={cn("shrink-0 rounded-full", dot.className)}
    />
  );
}

/** The quiet label over a list, with how many it holds: "Threads · 7". */
export function StudioSectionHeading({
  title,
  count,
  note,
}: {
  readonly title: string;
  readonly count: number;
  /** A few words at the line's end, such as "2 repos linked". */
  readonly note?: string | undefined;
}) {
  return (
    <div className="flex shrink-0 items-baseline justify-between gap-2 px-2.5 pt-1 pb-1.5 text-xs text-muted-foreground">
      <h3 className="min-w-0 truncate font-semibold tracking-wider uppercase">
        {title} · {count}
      </h3>
      {note === undefined ? null : <span className="shrink-0">{note}</span>}
    </div>
  );
}

/**
 * A list of main threads, with the ones inside each under it. Past `limit`
 * main threads it folds the rest behind "Show N more", in place, but never
 * one whose tree is open, at work or waiting on the person
 * (`studioThreadsAtRest`). Arrow keys walk its rows (`moveInStudioThreads`).
 */
export function StudioThreadList({
  threads,
  label,
  limit,
  keptMainIds,
  children,
}: {
  readonly threads: ReadonlyArray<StudioThreadNode>;
  readonly label: string;
  readonly limit: number;
  /** Main threads that must stay in sight: with the open thread in their tree, or one being renamed. */
  readonly keptMainIds: ReadonlySet<string>;
  /** One main thread's `li`. */
  readonly children: (thread: StudioThreadNode) => ReactNode;
}) {
  const [showsAll, setShowsAll] = useState(false);
  const atRest = studioThreadsAtRest(
    threads,
    limit,
    (thread) => keptMainIds.has(thread.summary.chat.chatId) || isStudioTreeAtWork(thread),
  );
  const hiddenCount = threads.length - atRest.length;
  const words = showsAll ? "Show less" : `Show ${hiddenCount} more`;
  return (
    <div className="flex flex-col gap-0.5">
      <ul aria-label={label} onKeyDown={moveInStudioThreads} className="flex flex-col gap-0.5">
        {(showsAll ? threads : atRest).map((thread) => (
          <Fragment key={thread.summary.chat.chatId}>{children(thread)}</Fragment>
        ))}
      </ul>
      {hiddenCount > 0 ? (
        <button
          type="button"
          aria-expanded={showsAll}
          aria-label={`${words}, ${label}`}
          onClick={() => setShowsAll(!showsAll)}
          className={cn(studioRowClass, "h-7 gap-1.5 pr-2.5 pl-8 text-xs text-muted-foreground")}
        >
          {words}
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", showsAll && "rotate-180")}
          />
        </button>
      ) : null}
    </div>
  );
}

/**
 * A project, or the threads in none, as a fold of its threads in All
 * projects. Folded, its heading says what the threads inside need from the
 * person.
 */
export function StudioThreadGroup({
  name,
  threadsName,
  newThreadName,
  icon,
  note,
  needs: needsInside,
  open,
  busy,
  onToggle,
  onOpen,
  onNewThread,
  children,
}: {
  readonly name: string;
  /** What its fold button says it hides or shows: "Spring launch threads". */
  readonly threadsName: string;
  /** What its + is called: "New thread in Spring launch". */
  readonly newThreadName: string;
  readonly icon: ReactNode;
  readonly note: string;
  /** What its threads need from the person, at every depth. */
  readonly needs: StudioNeedsYou;
  readonly open: boolean;
  /** Studio is in the middle of an action: no new thread now. */
  readonly busy: boolean;
  readonly onToggle: () => void;
  /** Goes to the project's home; a group without one is only a heading. */
  readonly onOpen?: () => void;
  readonly onNewThread: () => void;
  readonly children: ReactNode;
}) {
  const needs = open ? noStudioNeeds : needsInside;
  const needsWords = studioNeedsYouWords(needs);
  const heading = (
    <>
      {icon}
      <span className={cn("min-w-0 truncate", open ? "font-semibold" : "font-medium")}>{name}</span>
    </>
  );
  const headingClass = "h-8 flex-1 gap-2 px-1";
  const iconButtonClass = cn(
    "flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground",
    "focus-visible:outline-2 focus-visible:outline-ring",
  );
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex h-10 items-center px-[5px]">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} ${threadsName}${needsWords === null ? "" : `, ${needsWords}`}`}
          onClick={onToggle}
          className={iconButtonClass}
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn("size-3.5 transition-transform", open && "rotate-90")}
          />
        </button>
        {onOpen === undefined ? (
          <h3 className={cn("flex min-w-0 items-center text-sm", headingClass)}>{heading}</h3>
        ) : (
          <button type="button" onClick={onOpen} className={cn(studioRowClass, headingClass)}>
            {heading}
          </button>
        )}
        <span className="flex shrink-0 empty:hidden @max-[230px]:mr-1">
          <StudioNeedsYouMark needs={needs} />
        </span>
        {/* In the narrowest sidebars the name needs this room more. */}
        <span className="shrink-0 px-1.5 text-xs text-muted-foreground tabular-nums @max-[230px]:hidden">
          {note}
        </span>
        <button
          type="button"
          aria-label={newThreadName}
          title={newThreadName}
          disabled={busy}
          onClick={onNewThread}
          className={cn(iconButtonClass, "disabled:pointer-events-none disabled:opacity-50")}
        >
          <PlusIcon aria-hidden="true" className="size-4" />
        </button>
      </div>
      {open ? children : null}
    </div>
  );
}
