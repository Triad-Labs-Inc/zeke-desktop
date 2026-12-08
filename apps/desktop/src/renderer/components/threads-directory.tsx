import type { FollowedThreadsViewEncoded } from "@zeke/shared";
import { useId } from "react";
import { formatDay } from "../lib/days.ts";
import {
  isThreadPicked,
  threadLatestReplyLine,
  threadParentLine,
  threadPlaceOf,
} from "../lib/followedThreads.ts";
import { shortRelativeTime } from "../lib/relativeTime.ts";
import { repliesCount } from "../lib/threads.ts";
import { type FollowedThread, followedThreadsOf } from "../lib/useFollowedThreads.ts";
import type { MainProcessView } from "../lib/useMainProcessView.ts";
import { useNow } from "../lib/useNow.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { ChannelMark } from "./channels.tsx";
import { ReplierAvatar } from "./slack-profile.tsx";
import { AvatarGroup } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { Switch } from "./ui/switch.tsx";

type FollowedThreadsController = MainProcessView<FollowedThreadsViewEncoded>;

/**
 * Home's Chats | Threads switch, at the top of Home's sidebar in either
 * view (`HomeSidebar`, which keeps it in one place in the tree). A clay
 * dot on Threads says a followed thread has replies the person has not
 * seen.
 */
export function HomeViewSwitch({
  pages,
  hasUnread,
  className,
}: {
  pages: WorkspacePageController;
  hasUnread: boolean;
  className?: string | undefined;
}) {
  return (
    <SegmentedControl<"chats" | "threads">
      aria-label="Home view"
      value={pages.homeView}
      onValueChange={(next) => {
        if (next !== null) pages.setHomeView(next);
      }}
      {...(className === undefined ? {} : { className })}
    >
      <SegmentedControlItem value="chats">Chats</SegmentedControlItem>
      <SegmentedControlItem value="threads">
        Threads
        {hasUnread ? (
          <>
            <span
              aria-hidden="true"
              data-threads-dot=""
              className="size-1.5 shrink-0 rounded-full bg-clay"
            />
            <span className="sr-only">, unread replies</span>
          </>
        ) : null}
      </SegmentedControlItem>
    </SegmentedControl>
  );
}

/**
 * Home's Threads view, in the sidebar's place at the DMs list's width,
 * under Chats | Threads: "Threads" with the Unreads switch, then each thread
 * the person follows, latest reply first, as a card. Picking one opens it
 * beside the list (`ThreadsPane`); "Show older threads" asks for the
 * next page. The main process keeps the list (`FollowedThreads`), the
 * Unreads switch included, which starts off in each workspace.
 */
export function ThreadsDirectory({
  entry,
  pages,
  threads,
}: {
  entry: AccountWorkspace;
  pages: WorkspacePageController;
  threads: FollowedThreadsController;
}) {
  const headingId = useId();
  const now = useNow(60_000);
  const shown = followedThreadsOf(threads.view, entry);
  const { act } = threads;
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const unreadsOnly = shown?.unreadsOnly ?? false;
  const items = shown?.items ?? [];
  const setUnreadsOnly = (on: boolean) =>
    act(() => window.zeke.setThreadsUnreadsOnly(accountId, workspaceId, on));
  const loading = shown === undefined || (shown.status !== "loaded" && items.length === 0);

  return (
    <section aria-labelledby={headingId} className="flex min-h-0 flex-1 flex-col">
      <div className="px-4 py-2.5">
        <div className="flex items-center gap-2">
          <h2
            id={headingId}
            className="min-w-0 flex-1 truncate font-display text-[15px]/5 font-bold tracking-[-0.01em] text-sidebar-foreground"
          >
            Threads
          </h2>
          <label className="flex shrink-0 items-center gap-1.5 text-[11.5px]/4 font-medium text-muted-foreground">
            Unreads
            <Switch checked={unreadsOnly} onCheckedChange={(on) => void setUnreadsOnly(on)} />
          </label>
        </div>
      </div>
      <nav aria-label="Threads" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3">
        {shown?.status === "error" && items.length === 0 ? (
          <div className="flex flex-wrap items-center gap-x-2 px-2.5 py-1.5 text-[13px]/4">
            <p className="text-muted-foreground">{shown.error}</p>
            <Button
              variant="link"
              className="h-auto p-0"
              pendingAnnouncement="Loading"
              onClick={() => act(() => window.zeke.refreshFollowedThreads(accountId, workspaceId))}
            >
              Try again
            </Button>
          </div>
        ) : loading ? (
          <p role="status" className="px-2.5 py-1.5 text-[13px]/4 text-muted-foreground">
            Loading threads…
          </p>
        ) : items.length === 0 ? (
          <EmptyThreads unreadsOnly={unreadsOnly} onShowAll={() => setUnreadsOnly(false)} />
        ) : (
          <>
            <ul aria-labelledby={headingId} className="flex flex-col gap-1">
              {items.map((thread) => (
                <ThreadCard
                  key={`${thread.channelId} ${thread.parentMessageId}`}
                  thread={thread}
                  viewerId={accountId}
                  current={isThreadPicked(thread, pages.thread)}
                  now={now}
                  onOpen={() =>
                    pages.openThread({
                      channelId: thread.channelId,
                      parentMessageId: thread.parentMessageId,
                    })
                  }
                />
              ))}
            </ul>
            {shown?.error === null || shown?.error === undefined ? null : (
              <p role="alert" className="mt-2 px-2.5 text-[13px]/4 text-muted-foreground">
                {shown.error}
              </p>
            )}
            {shown !== undefined && shown.hasMore ? (
              <Button
                variant="ghost"
                className="mx-auto mt-2"
                pendingAnnouncement="Loading older threads"
                disabled={shown.loadingMore}
                onClick={() =>
                  act(() => window.zeke.loadMoreFollowedThreads(accountId, workspaceId))
                }
              >
                Show older threads
              </Button>
            ) : null}
          </>
        )}
      </nav>
    </section>
  );
}

/** No threads to list: none yet, or, with Unreads on, none with news. */
function EmptyThreads({
  unreadsOnly,
  onShowAll,
}: {
  unreadsOnly: boolean;
  onShowAll: () => Promise<unknown>;
}) {
  return (
    <div role="status" className="flex flex-col items-start gap-1 px-2.5 py-3">
      <p className="text-[13px]/4 font-medium text-sidebar-foreground">
        {unreadsOnly ? "All caught up" : "No threads yet"}
      </p>
      <p className="text-[12.5px]/4 text-muted-foreground">
        {unreadsOnly
          ? "No unread threads right now."
          : "Threads you start, reply to, or follow will appear here."}
      </p>
      {unreadsOnly ? (
        <Button variant="link" className="mt-1 h-auto p-0" onClick={onShowAll}>
          Show all threads
        </Button>
      ) : null}
    </div>
  );
}

/**
 * One thread: where it is and when its latest reply came, a clay NEW
 * with replies the person has not seen, who wrote its message and the
 * start of it, the latest reply, then the recent repliers and how many
 * replies it has.
 */
function ThreadCard({
  thread,
  viewerId,
  current,
  now,
  onOpen,
}: {
  thread: FollowedThread;
  viewerId: string;
  current: boolean;
  now: number;
  onOpen: () => void;
}) {
  const place = threadPlaceOf(thread, viewerId);
  const parent = threadParentLine(thread, viewerId);
  const latest = threadLatestReplyLine(thread, viewerId);
  const at = Date.parse(thread.lastReplyAt);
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
      >
        <span className="flex items-center gap-1.5 text-[11.5px]/4 text-muted-foreground">
          {place.kind === "channel" ? (
            <span className="flex min-w-0 flex-1 items-center gap-1">
              <ChannelMark visibility={place.visibility} />
              <span className="truncate font-medium">{place.name}</span>
              {place.visibility === "private" ? <span className="sr-only">, private</span> : null}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate font-medium">{place.title}</span>
          )}
          {thread.hasNew ? (
            <span
              data-new-pill=""
              className="shrink-0 rounded-full bg-clay px-1.5 text-[10px]/4 font-semibold tracking-[0.06em] text-clay-foreground"
            >
              <span className="sr-only">, </span>NEW
            </span>
          ) : null}
          {Number.isNaN(at) ? null : (
            <time
              dateTime={thread.lastReplyAt}
              title={formatDay(thread.lastReplyAt)}
              className="shrink-0"
            >
              <span className="sr-only">, </span>
              {shortRelativeTime(at, now)}
            </time>
          )}
        </span>
        <span className="line-clamp-2 text-[13px]/[18px] break-words">
          <span className={thread.hasNew ? "font-semibold" : "font-medium"}>{parent.writer}</span>
          <span className="sr-only">:</span>{" "}
          <span className={parent.quiet ? "text-muted-foreground" : undefined}>{parent.text}</span>
        </span>
        {latest === null ? null : (
          <span
            data-latest-reply=""
            className="line-clamp-2 text-[12px]/4 break-words text-muted-foreground"
          >
            <span className="sr-only">Latest reply, </span>
            <span className="font-medium text-sidebar-foreground">{latest.writer}:</span>{" "}
            {latest.text}
          </span>
        )}
        <span className="flex items-center gap-2 pt-0.5">
          {thread.recentRepliers.length === 0 ? null : (
            <AvatarGroup aria-hidden="true" className="-space-x-1.5">
              {thread.recentRepliers.map((replier) => (
                <ReplierAvatar key={replier.userId} replier={replier} />
              ))}
            </AvatarGroup>
          )}
          <span className="text-[12px]/4 font-medium text-muted-foreground">
            <span className="sr-only">, </span>
            {repliesCount(thread.replyCount)}
          </span>
        </span>
      </button>
    </li>
  );
}
