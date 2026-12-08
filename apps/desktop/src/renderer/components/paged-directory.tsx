import { type ReactNode, useId } from "react";
import type { ThreadPlace } from "../lib/followedThreads.ts";
import { cn } from "../lib/utils.ts";
import { ChannelMark } from "./channels.tsx";
import { Button } from "./ui/button.tsx";
import { Switch } from "./ui/switch.tsx";

/** What a paged list says of itself, as the main process keeps it. */
export interface DirectoryList {
  readonly status: "idle" | "loading" | "loaded" | "error";
  readonly error: string | null;
  readonly hasMore: boolean;
  readonly reloading?: boolean | undefined;
  readonly loadingMore: boolean;
}

/**
 * A list that takes the sidebar's place at the DMs list's width, read a
 * page at a time (Home's Threads view, the Inbox): its title with the
 * Unreads switch and an `action`, any `controls` under them, then its
 * cards (`children`), newest first. While nothing is shown it says it is
 * loading, or why it could not load with Try again, or `empty`; under the
 * cards, why the last ask failed, and "Show older …" while there are
 * more, off while a page is out. The main process keeps the list; the
 * window only asks.
 */
export function PagedDirectory({
  title,
  unreadsOnly,
  onUnreadsOnly,
  action,
  controls,
  list,
  itemCount,
  loadingWords,
  onRetry,
  empty,
  more,
  children,
}: {
  title: string;
  unreadsOnly: boolean;
  onUnreadsOnly: (on: boolean) => Promise<unknown>;
  /** A button beside the Unreads switch (the Inbox's Mark all read). */
  action?: ReactNode;
  /** What sits under the title (the Inbox's filter and paused line). */
  controls?: ReactNode;
  /** The list, or `undefined` until the main process has it for this workspace. */
  list: DirectoryList | undefined;
  itemCount: number;
  /** "Loading threads…". */
  loadingWords: string;
  onRetry: () => Promise<unknown>;
  /** What stands in for the cards when there are none. */
  empty: ReactNode;
  /** "Show older …": its words, what it announces while out, and the ask. */
  more: {
    readonly label: string;
    readonly announcement: string;
    readonly load: () => Promise<unknown>;
  };
  children: ReactNode;
}) {
  const headingId = useId();
  const loading = list === undefined || (list.status !== "loaded" && itemCount === 0);
  return (
    <section aria-labelledby={headingId} className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          "flex flex-col gap-2.5 px-4",
          controls === undefined ? "py-2.5" : "pt-2.5 pb-2",
        )}
      >
        <div className="flex items-center gap-2">
          <h2
            id={headingId}
            className="min-w-0 flex-1 truncate font-display text-[15px]/5 font-bold tracking-[-0.01em] text-sidebar-foreground"
          >
            {title}
          </h2>
          <label className="flex shrink-0 items-center gap-1.5 text-[11.5px]/4 font-medium text-muted-foreground">
            Unreads
            <Switch checked={unreadsOnly} onCheckedChange={(on) => void onUnreadsOnly(on)} />
          </label>
          {action}
        </div>
        {controls}
      </div>
      <nav aria-label={title} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3">
        {list?.status === "error" && itemCount === 0 ? (
          <div className="flex flex-wrap items-center gap-x-2 px-2.5 py-1.5 text-[13px]/4">
            <p className="text-muted-foreground">{list.error}</p>
            <Button
              variant="link"
              className="h-auto p-0"
              pendingAnnouncement="Loading"
              onClick={onRetry}
            >
              Try again
            </Button>
          </div>
        ) : loading ? (
          <p role="status" className="px-2.5 py-1.5 text-[13px]/4 text-muted-foreground">
            {loadingWords}
          </p>
        ) : itemCount === 0 ? (
          empty
        ) : (
          <>
            <ul aria-labelledby={headingId} className="flex flex-col gap-1">
              {children}
            </ul>
            {list.error === null ? null : (
              <p role="alert" className="mt-2 px-2.5 text-[13px]/4 text-muted-foreground">
                {list.error}
              </p>
            )}
            {list.hasMore ? (
              <Button
                variant="ghost"
                className="mx-auto mt-2"
                pendingAnnouncement={more.announcement}
                // A first page out (a reload) would refuse it: it waits for that too.
                disabled={list.loadingMore || list.reloading === true || list.status === "loading"}
                onClick={more.load}
              >
                {more.label}
              </Button>
            ) : null}
          </>
        )}
      </nav>
    </section>
  );
}

/**
 * One card of a paged list: a button filling its row, drawn on the
 * sidebar's accent with a hairline border while it is the one picked
 * (`aria-current="page"`).
 */
export function DirectoryCard({
  current,
  onOpen,
  children,
  ...data
}: {
  current: boolean;
  onOpen: () => void;
  children: ReactNode;
} & { readonly [key: `data-${string}`]: string | undefined }) {
  return (
    <li>
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        className={cn(
          "flex w-full flex-col gap-1 rounded-[9px] border border-transparent p-2.5 text-left text-sidebar-foreground",
          "hover:not-aria-[current=page]:bg-accent aria-[current=page]:border-border aria-[current=page]:bg-sidebar-accent",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
        {...data}
      >
        {children}
      </button>
    </li>
  );
}

/** Where a card's item is: a channel's mark and name (and "private"), or a conversation's title. */
export function PlaceLabel({ place }: { place: ThreadPlace }) {
  return place.kind === "channel" ? (
    <span className="flex min-w-0 flex-1 items-center gap-1">
      <ChannelMark visibility={place.visibility} />
      <span className="truncate font-medium">{place.name}</span>
      {place.visibility === "private" ? <span className="sr-only">, private</span> : null}
    </span>
  ) : (
    <span className="min-w-0 flex-1 truncate font-medium">{place.title}</span>
  );
}
