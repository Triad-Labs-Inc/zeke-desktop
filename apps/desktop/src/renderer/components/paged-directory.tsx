import { FileTextIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { formatDay } from "../lib/days.ts";
import type { ThreadPlace } from "../lib/followedThreads.ts";
import { shortRelativeTime } from "../lib/relativeTime.ts";
import { cn } from "../lib/utils.ts";
import { ChannelMark } from "./channels.tsx";
import { Badge } from "./ui/badge.tsx";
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
 * A paged list of cards (the Inbox in its directory column, or Home's
 * Threads view embedded inside the workspace sidebar): its title with the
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
  embedded = false,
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
  /** True inside the Home sidebar column, which already provides outer padding. */
  embedded?: boolean;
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
      <div className={cn("flex flex-col gap-2.5 pb-2", embedded ? "px-2" : "px-4 pt-2.5")}>
        <div className="flex items-center gap-2">
          <h2
            id={headingId}
            className="min-w-0 flex-1 truncate text-heading font-semibold text-sidebar-foreground"
          >
            {title}
          </h2>
          <label className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            Unreads
            <Switch checked={unreadsOnly} onCheckedChange={(on) => void onUnreadsOnly(on)} />
          </label>
          {action}
        </div>
        {controls}
      </div>
      <nav
        aria-label={title}
        // `relative` contains `sr-only` spans inside scrolled cards within this scroller.
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]",
          !embedded && "px-2 pb-3",
        )}
      >
        {list?.status === "error" && itemCount === 0 ? (
          <div className="flex flex-wrap items-center gap-x-2 px-2.5 py-1.5 text-detail">
            <p className="text-muted-foreground">{list.error}</p>
            <Button variant="link" size="inline" pendingAnnouncement="Loading" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : loading ? (
          <p role="status" className="px-2.5 py-1.5 text-detail text-muted-foreground">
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
              <p role="alert" className="mt-2 px-2.5 text-detail text-muted-foreground">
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
 * (`aria-current="page"`). Its own `actions` sit at its foot, beside the
 * button and not inside it.
 */
export function DirectoryCard({
  current,
  onOpen,
  actions,
  children,
  ...data
}: {
  current: boolean;
  onOpen: () => void;
  actions?: ReactNode;
  children: ReactNode;
} & { readonly [key: `data-${string}`]: string | undefined }) {
  return (
    <li>
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        className={cn(
          "flex w-full flex-col gap-1 rounded-md border border-transparent p-2.5 text-left text-sidebar-foreground",
          "hover:not-aria-[current=page]:bg-accent aria-[current=page]:border-border aria-[current=page]:bg-sidebar-accent",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          actions !== undefined && "pb-10",
        )}
        {...data}
      >
        {children}
      </button>
      {actions === undefined ? null : (
        // Over the card's own foot; a press beside the buttons still opens the card.
        <div className="pointer-events-none relative -mt-9 px-1 pb-1.5 *:pointer-events-auto">
          {actions}
        </div>
      )}
    </li>
  );
}

/** The first line of a directory card: unread dot, place, optional tag, and timestamp. */
export function DirectoryCardTop({
  place,
  unread,
  timestamp,
  now,
  tag = null,
}: {
  place: CardPlace;
  unread: boolean;
  timestamp: string;
  now: number;
  tag?: string | null;
}) {
  const at = Date.parse(timestamp);
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {unread ? (
        <>
          <span
            aria-hidden="true"
            data-unread-dot=""
            className="size-1.5 shrink-0 rounded-full bg-unread"
          />
          <span className="sr-only">Unread, </span>
        </>
      ) : null}
      <PlaceLabel place={place} />
      {tag === null ? null : (
        <Badge variant="tag" className="h-4 px-1.5">
          <span className="sr-only">, </span>
          {tag}
        </Badge>
      )}
      {Number.isNaN(at) ? null : (
        <time dateTime={timestamp} title={formatDay(timestamp)} className="shrink-0">
          <span className="sr-only">, </span>
          {shortRelativeTime(at, now)}
        </time>
      )}
    </span>
  );
}

/** Where a card's item is: a channel or conversation, or a doc (an Inbox doc comment). */
export type CardPlace = ThreadPlace | { readonly kind: "doc"; readonly title: string };

/**
 * Where a card's item is: a channel's mark and name (and "private"), a
 * conversation's title, or a doc's icon and title.
 */
export function PlaceLabel({ place }: { place: CardPlace }) {
  if (place.kind === "doc") {
    return (
      <span className="flex min-w-0 flex-1 items-center gap-1">
        <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.9} />
        <span className="sr-only">Doc </span>
        <span className="truncate font-medium">{place.title}</span>
      </span>
    );
  }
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
