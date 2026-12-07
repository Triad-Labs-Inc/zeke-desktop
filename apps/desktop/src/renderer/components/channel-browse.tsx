import { PlusIcon } from "lucide-react";
import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import {
  type DirectoryTab,
  directoryChannels,
  directoryNeedle,
  directoryRows,
  directoryTabCounts,
  directoryTabs,
  directoryTabTitles,
} from "../lib/channelDirectory.ts";
import { CreateChannelContext } from "../lib/createChannel.ts";
import { type ChannelEntry, type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { LeaveChannelDialog, type LeaveChannelOpener } from "./channel-actions.tsx";
import { ChannelBrowseRow, type ChannelRowActions } from "./channel-browse-row.tsx";
import { useMounted } from "./channels.tsx";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs.tsx";

/**
 * Browse channels' plain button, for a page with nothing else to show
 * (the channel page when the person is in no channel): it opens Browse
 * channels. The sidebar, its Channels menu, the rail's "+" and the quick
 * switcher open it too.
 */
export function BrowseChannelsButton({ pages }: { pages: WorkspacePageController }) {
  return (
    <Button variant="outline" onClick={() => pages.go("browse-channels")}>
      Browse channels
    </Button>
  );
}

/** What a tab says when it shows nothing, with no search typed. */
const emptyTabLines: Readonly<Record<DirectoryTab, string>> = {
  all: "There are no channels yet.",
  joined: "You have not joined any channels yet.",
  "not-joined": "You are in every public channel.",
  archived: "No channels are archived.",
};

/** "1 channel", "12 channels". */
const channelCount = (count: number) => (count === 1 ? "1 channel" : `${count} channels`);

/**
 * Browse channels, the workspace's channel directory, a page of its own
 * (`pages.go("browse-channels")`) for anyone who may browse (never a
 * guest; the server answers them 403). Opening it loads the public
 * channels again. It lists them with the private channels the person is
 * in (`directoryChannels`), under All, Joined, Not joined and Archived,
 * each with its count, narrowed at once by the search, which matches
 * names and descriptions.
 *
 * Open shows a channel the person is in; Preview shows a public one read
 * only, without joining it; Join joins in place, the row turning to
 * Joined; Joined leaves after a confirmation (`LeaveChannelDialog`).
 * "+ Create channel" opens the window's Create channel dialog, for those
 * who may create channels.
 */
export function ChannelBrowsePage({
  entry,
  channels,
  messages,
  pages,
  notices,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  messages: MessagesController;
  pages: WorkspacePageController;
  notices: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<DirectoryTab>("all");
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const leave = useRef<LeaveChannelOpener>(null);
  const leaveFrom = useRef<HTMLElement | null>(null);
  const mounted = useMounted();
  const openCreateChannel = useContext(CreateChannelContext);
  const { act } = channels;
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const shown = channelsOf(channels, entry);
  const browse = shown?.browse ?? null;

  useEffect(() => {
    void act(() => window.zeke.browseChannels(accountId, workspaceId));
  }, [act, accountId, workspaceId]);

  const all = directoryChannels(browse?.channels ?? [], shown);
  const needle = directoryNeedle(query);
  const counts = directoryTabCounts(all, needle);
  const rows = directoryRows(all, tab, needle);
  const loading = browse === null || (browse.status === "loading" && browse.channels.length === 0);
  const reload = () => act(() => window.zeke.browseChannels(accountId, workspaceId));

  /** Runs `call`, then shows the channel, unless it went wrong or the user left Browse. */
  const showAfter = async (
    channel: ChannelEntry,
    call: () => ReturnType<typeof window.zeke.selectChannel>,
  ) => {
    if ((await act(call)) && mounted.current) {
      pages.show("channel", channel.id);
    }
  };
  const actions: ChannelRowActions = {
    onOpen: (channel) =>
      void showAfter(channel, () => window.zeke.selectChannel(accountId, workspaceId, channel.id)),
    onPreview: (channel) =>
      void showAfter(channel, () => window.zeke.viewChannel(accountId, workspaceId, channel.id)),
    onJoin: (channel) =>
      void act(() => window.zeke.joinChannel(accountId, workspaceId, channel.id)),
    onLeave: (channel) => {
      leaveFrom.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      leave.current?.openFor(channel);
    },
  };

  return (
    <main aria-labelledby={headingId} className="flex min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-6">
        <h1
          ref={heading}
          id={headingId}
          tabIndex={-1}
          className="truncate font-display text-base/5 font-bold focus:outline-none"
        >
          Browse channels
        </h1>
        <p className="min-w-0 truncate font-mono text-[11px]/4 text-muted-foreground">
          {loading ? null : channelCount(counts.all)}
        </p>
        {openCreateChannel === null ? null : (
          <Button
            variant="outline"
            size="md"
            className="ml-auto"
            onClick={(event) => openCreateChannel(event.currentTarget)}
          >
            <PlusIcon aria-hidden="true" />
            Create channel
          </Button>
        )}
      </header>
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {notices}
          <SearchInput
            label="Search channels"
            value={query}
            onValueChange={setQuery}
            onClear={() => setQuery("")}
            className="w-full"
          />
          <Tabs<DirectoryTab>
            value={tab}
            onValueChange={(next) => {
              if (next !== null) setTab(next);
            }}
            className="gap-0"
          >
            <TabsList aria-label="Show channels" className="border-b border-border">
              {directoryTabs.map((value) => (
                <TabsTrigger key={value} value={value}>
                  {directoryTabTitles[value]}
                  {loading ? null : (
                    <>
                      <span
                        aria-hidden="true"
                        className="text-[13px]/[18px] font-normal text-muted-foreground tabular-nums"
                      >
                        {counts[value]}
                      </span>
                      <span className="sr-only"> ({counts[value]})</span>
                    </>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <Notice text={channels.notice} />
          {loading ? (
            <p role="status" className="py-6 text-center text-sm/5 text-muted-foreground">
              Loading the channels…
            </p>
          ) : (
            <>
              {browse.status === "unreachable" ? (
                <div className="flex flex-wrap items-center gap-3">
                  <p role="alert" className="text-sm/5">
                    Zeke could not load the channels.
                  </p>
                  <Button variant="outline" pendingAnnouncement="Loading" onClick={reload}>
                    Try again
                  </Button>
                </div>
              ) : null}
              {rows.length === 0 ? (
                <p role="status" className="py-6 text-center text-sm/5 text-muted-foreground">
                  {needle === "" ? emptyTabLines[tab] : `No channels match “${query.trim()}”.`}
                </p>
              ) : (
                <ul
                  aria-label={`${directoryTabTitles[tab]} channels`}
                  className="flex flex-col rounded-md border border-border"
                >
                  {rows.map((channel) => (
                    <ChannelBrowseRow
                      key={channel.id}
                      entry={entry}
                      channel={channel}
                      actions={actions}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
      <LeaveChannelDialog
        ref={leave}
        entry={entry}
        channels={channels}
        messages={messages}
        finalFocus={() =>
          leaveFrom.current?.isConnected === true ? leaveFrom.current : heading.current
        }
      />
    </main>
  );
}
