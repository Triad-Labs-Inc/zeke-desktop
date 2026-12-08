import { ChevronLeftIcon, ChevronRightIcon, ClockIcon, SearchIcon } from "lucide-react";
import type { UnreadViewEncoded } from "@zeke/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { placeName } from "../lib/conversations.ts";
import { modalDialogIsOpen } from "../lib/modalDialog.ts";
import { type Location, sameLocation } from "../lib/navigationHistory.ts";
import { useRecordChannelVisits } from "../lib/quickSwitcherRecents.ts";
import {
  type ChannelsController,
  channelsOf,
  knownChannelOf,
  knownChannelsOf,
  type WorkspaceChannels,
} from "../lib/useChannels.ts";
import { badgeCountOf } from "../lib/sidebarSections.ts";
import { rowUnreadsIn } from "../lib/useUnread.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { type AccountWorkspace, findSelectedEntry } from "../lib/workspaces.ts";
import { candidatesOf, loadCandidates } from "./conversations.tsx";
import { QuickSwitcherModal } from "./quick-switcher-modal.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { useShortcut, useShortcutHint } from "./ui/shortcuts.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** The title bar's keys: Back, Forward and Search. `mod` is ⌘ on macOS, Ctrl elsewhere. */
const backKeys = "mod+[";
const forwardKeys = "mod+]";
const searchKeys = "mod+t";
/** Search's second key, as other apps have it; a message box keeps it for a link. */
const searchOtherKeys = "mod+k";

/** A dialog's typed text stays where it is: no title bar key runs over one. */
const noModalDialog = () => !modalDialogIsOpen();

/**
 * ⌘K belongs to the message box with the focus (where it adds a link via
 * `FormattingShortcuts`) and stays out of popovers such as `LinkPopover`:
 * ui-sdk runs the newest of two shortcuts that may both run, so Search
 * steps aside there rather than racing it.
 */
const searchByOtherKeys = () =>
  noModalDialog() &&
  (document.activeElement?.closest('[data-link-keys], [data-slot="popover-content"]') ?? null) ===
    null;

/** What a recent place is called in the Recents list, or `undefined` once its channel is gone. */
function recentName(
  location: Location,
  shown: WorkspaceChannels | undefined,
  viewerId: string,
): string | undefined {
  if (location.channelId === null) {
    return location.place === "dms"
      ? "Direct messages"
      : location.place === "inbox"
        ? "Inbox"
        : location.place === "members"
          ? "Members"
          : undefined;
  }
  const channel = knownChannelOf(shown, location.channelId);
  return channel === undefined ? undefined : placeName(channel, viewerId);
}

/**
 * The 40-pixel bar across the top of the window. On macOS it holds the
 * traffic lights at its left (`windowFrame.ts` centres them in it, and
 * its controls start past them, `--traffic-lights-inset`) and moves the
 * window from anywhere that is not a control; in full screen, and on a
 * native frame, its controls start at its own edge. Then Back and
 * Forward through the workspace's history, Recents (the places visited
 * lately in the workspace), and in its middle Search, which opens the
 * quick switcher (⌘T or ⌘K, `QuickSwitcherModal`): the way in to search.
 * Each of them is a move of `useWorkspacePage`, which closes Settings.
 *
 * `onSearchWorkspace` searches messages and files across the workspace,
 * from the switcher; without it the switcher only jumps.
 */
export function TitleBar({
  workspaces,
  channels,
  unread,
  pages,
  onSearchWorkspace,
}: {
  workspaces: WorkspacesController;
  channels: ChannelsController;
  unread: UnreadViewEncoded | undefined;
  pages: WorkspacePageController;
  onSearchWorkspace?: ((query: string) => void) | undefined;
}) {
  const selected = findSelectedEntry(workspaces.view);
  return (
    // A plain element, not a landmark: the page's header is the channel's.
    <div className="window-drag grid h-(--title-bar-height) shrink-0 grid-cols-[1fr_minmax(0,440px)_1fr] items-center gap-3 border-b border-sidebar-border bg-sidebar px-4 inset-title-bar:pl-(--traffic-lights-inset)">
      {selected === undefined ? (
        <>
          <div className="flex items-center gap-1">
            <HistoryButtons pages={pages} />
          </div>
          <div />
          <div />
        </>
      ) : (
        // Its own state for each workspace: Search opens empty in another.
        <WorkspaceTitleBar
          key={`${selected.accountId}/${selected.workspace.id}`}
          selected={selected}
          channels={channels}
          unread={unread}
          pages={pages}
          onSearchWorkspace={onSearchWorkspace}
        />
      )}
    </div>
  );
}

interface DmAttempt {
  readonly cancelMark: number;
  readonly startSelectedChannelId: string | null;
  /** Non-null channel ids navigated to strictly after this attempt started, in order. */
  readonly observedChannels: Array<string>;
}

/**
 * Picks the channel to restore (if any) when a DM attempt settles:
 * - Active attempt: `null` unless an external navigation (e.g. a notification click)
 *   moved to another channel strictly after this attempt started, ignoring this DM's
 *   own push and any earlier cancelled DM pushes.
 * - Cancelled attempt: a newer completed DM, else the newest non-cancelled channel
 *   observed after starting, else the channel selected before starting.
 */
function resolveDmRestoreTarget(
  attempt: DmAttempt,
  cancelled: boolean,
  startedChannelId: string | null,
  cancelledChannelIds: ReadonlySet<string>,
  lastCompletedDm: string | null,
): string | null {
  const movedTo =
    attempt.observedChannels.findLast(
      (id) => id !== startedChannelId && !cancelledChannelIds.has(id),
    ) ?? null;
  if (!cancelled) {
    return movedTo;
  }
  if (lastCompletedDm !== null && lastCompletedDm !== startedChannelId) {
    return lastCompletedDm;
  }
  if (movedTo !== null) {
    return movedTo;
  }
  return attempt.startSelectedChannelId !== startedChannelId
    ? attempt.startSelectedChannelId
    : null;
}

/**
 * Starts a one-to-one conversation from the quick switcher while keeping the
 * modal pending (matching `NewConversationDialog`). Tracks channel moves made
 * strictly after each request starts so cancelled requests and late pushes never
 * override newer navigation (channels, other DMs, or notification clicks).
 */
function useMessagePerson(
  accountId: string,
  workspaceId: string,
  channels: ChannelsController,
  pages: WorkspacePageController,
  shown: WorkspaceChannels | undefined,
  onDone: () => void,
) {
  const [pending, setPending] = useState(false);
  const mounted = useRef(true);
  const inFlight = useRef<Array<DmAttempt>>([]);
  const cancelCount = useRef(0);
  const lastCompletedDm = useRef<string | null>(null);
  // Tracks cancelled DM channel ids until no DM attempts remain in flight.
  const cancelledChannelIds = useRef(new Set<string>());
  const latestNav = useRef({
    location: pages.location,
    show: pages.show,
    shown,
    onDone,
  });
  useEffect(() => {
    // Re-armed on mount so React StrictMode's double-effect stays valid.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const previousLocation = latestNav.current.location;
    if (!sameLocation(pages.location, previousLocation)) {
      const nextChannelId = pages.location.channelId;
      if (nextChannelId !== null) {
        for (const attempt of inFlight.current) {
          attempt.observedChannels.push(nextChannelId);
        }
      }
      // Any navigation away from the last completed DM supersedes it as restore target.
      if (nextChannelId !== lastCompletedDm.current) {
        lastCompletedDm.current = null;
      }
    }
    latestNav.current = {
      location: pages.location,
      show: pages.show,
      shown,
      onDone,
    };
  });
  const restoreChannel = (channelId: string, currentShown: WorkspaceChannels | undefined) => {
    const unjoined = knownChannelOf(currentShown, channelId)?.isInChannel === false;
    void channels.act(() =>
      unjoined
        ? window.zeke.viewChannel(accountId, workspaceId, channelId)
        : window.zeke.selectChannel(accountId, workspaceId, channelId),
    );
  };
  const cancel = () => {
    cancelCount.current += 1;
    setPending(false);
  };
  const start = (userId: string) => {
    if (pending) {
      return;
    }
    const attempt: DmAttempt = {
      cancelMark: cancelCount.current,
      startSelectedChannelId:
        latestNav.current.location.channelId ?? latestNav.current.shown?.selectedChannelId ?? null,
      observedChannels: [],
    };
    inFlight.current.push(attempt);
    setPending(true);
    void window.zeke.startConversation(accountId, workspaceId, [userId]).then(
      (next) => {
        inFlight.current = inFlight.current.filter((entry) => entry !== attempt);
        const cancelled = cancelCount.current !== attempt.cancelMark;
        if (!mounted.current) {
          if (inFlight.current.length === 0) {
            cancelledChannelIds.current.clear();
          }
          return;
        }
        const startedChannelId =
          next.notice === null ? (next.workspace?.selectedChannelId ?? null) : null;
        if (cancelled && startedChannelId !== null) {
          cancelledChannelIds.current.add(startedChannelId);
        }
        const restoreId = resolveDmRestoreTarget(
          attempt,
          cancelled,
          startedChannelId,
          cancelledChannelIds.current,
          lastCompletedDm.current,
        );
        const hasActiveAttempt = inFlight.current.some(
          (entry) => cancelCount.current === entry.cancelMark,
        );
        // Clear only after `resolveDmRestoreTarget` has read `cancelledChannelIds`.
        if (inFlight.current.length === 0) {
          cancelledChannelIds.current.clear();
        }
        if (cancelled) {
          if (startedChannelId !== null && !hasActiveAttempt && restoreId !== null) {
            restoreChannel(restoreId, latestNav.current.shown);
          }
          return;
        }
        setPending(false);
        if (restoreId !== null) {
          latestNav.current.onDone();
          // Main process only changed selection if the DM actually started.
          if (startedChannelId !== null) {
            restoreChannel(restoreId, latestNav.current.shown);
          }
          return;
        }
        if (startedChannelId !== null) {
          lastCompletedDm.current = startedChannelId;
        }
        void channels
          .act(() => Promise.resolve(next))
          .then((opened) => {
            if (!mounted.current || cancelCount.current !== attempt.cancelMark) {
              return;
            }
            latestNav.current.onDone();
            if (opened) {
              latestNav.current.show("channel", startedChannelId ?? undefined);
            }
          });
      },
      (error: unknown) => {
        inFlight.current = inFlight.current.filter((entry) => entry !== attempt);
        const cancelled = cancelCount.current !== attempt.cancelMark;
        if (inFlight.current.length === 0) {
          cancelledChannelIds.current.clear();
        }
        if (!mounted.current || cancelled) {
          return;
        }
        setPending(false);
        latestNav.current.onDone();
        void channels.act(() => Promise.reject(error));
      },
    );
  };
  return { pending, start, cancel };
}

/** The bar's controls for the workspace on screen, and its keys. */
function WorkspaceTitleBar({
  selected,
  channels,
  unread,
  pages,
  onSearchWorkspace,
}: {
  selected: AccountWorkspace;
  channels: ChannelsController;
  unread: UnreadViewEncoded | undefined;
  pages: WorkspacePageController;
  onSearchWorkspace: ((query: string) => void) | undefined;
}) {
  const { accountId } = selected;
  const workspaceId = selected.workspace.id;
  const shown = channelsOf(channels, selected);
  const candidates = candidatesOf(channels, selected);
  useRecordChannelVisits(accountId, workspaceId, pages.location.channelId);
  // `opening` counts the openings, so each one starts the switcher afresh.
  const [search, setSearch] = useState({ open: false, opening: 0 });
  // Where the focus was before the switcher opened, for it to go back to.
  const returnFocus = useRef<HTMLElement | null>(null);
  const closeSearch = () => setSearch((previous) => ({ ...previous, open: false }));
  const dm = useMessagePerson(accountId, workspaceId, channels, pages, shown, closeSearch);
  const dismissSearch = () => {
    dm.cancel();
    closeSearch();
  };
  const rowUnread = rowUnreadsIn(unread, { accountId, workspaceId });
  const openSearch = () => {
    if (!search.open) {
      returnFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (shown !== undefined && (candidates === null || candidates.status === "unreachable")) {
        void loadCandidates(channels, selected);
      }
    }
    setSearch((previous) =>
      previous.open ? previous : { open: true, opening: previous.opening + 1 },
    );
  };
  const searchHint = useShortcutHint(searchKeys);
  useShortcut(searchKeys, openSearch, { when: noModalDialog });
  useShortcut(searchOtherKeys, openSearch, { when: searchByOtherKeys });
  useShortcut(backKeys, pages.goBack, { when: noModalDialog });
  useShortcut(forwardKeys, pages.goForward, { when: noModalDialog });

  const recents = pages.recents.flatMap((location) => {
    const name = recentName(location, shown, selected.accountId);
    return name === undefined ? [] : [{ location, name }];
  });

  return (
    <>
      <div className="flex items-center gap-1">
        <HistoryButtons pages={pages} />
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Recents"
                      className="size-6 rounded-[5px] text-muted-foreground [&_svg]:size-3.5"
                    />
                  }
                />
              }
            >
              <ClockIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">Recents</TooltipContent>
          </Tooltip>
          <DropdownMenuContent aria-label="Recents" side="bottom" align="start" className="w-64">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Recents</DropdownMenuLabel>
              {recents.length === 0 ? (
                <DropdownMenuItem disabled>Places you visit show here.</DropdownMenuItem>
              ) : (
                recents.map(({ location, name }) => (
                  <DropdownMenuItem
                    key={location.channelId ?? location.place}
                    label={name}
                    aria-current={sameLocation(location, pages.location) ? "page" : undefined}
                    className="aria-[current=page]:font-medium"
                    onSelect={() => pages.open(location)}
                  >
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                  </DropdownMenuItem>
                ))
              )}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <button
        type="button"
        aria-keyshortcuts={searchHint.ariaKeyshortcuts}
        onClick={openSearch}
        className="flex h-[26px] min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-muted px-2.5 text-xs/4 text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          <SearchIcon aria-hidden="true" className="size-[13px] shrink-0" />
          <span className="truncate">Search {selected.workspace.name}</span>
        </span>
        <span aria-hidden="true" className="shrink-0 font-mono text-[11px]/[14px] font-medium">
          {searchHint.text}
        </span>
      </button>
      <div />
      <QuickSwitcherModal
        open={search.open}
        opening={search.opening}
        onOpenChange={(open) => {
          if (open) openSearch();
          else dismissSearch();
        }}
        returnFocus={returnFocus}
        workspaceName={selected.workspace.name}
        accountId={accountId}
        workspaceId={workspaceId}
        channels={knownChannelsOf(shown)}
        people={candidates?.people ?? []}
        currentChannelId={pages.location.channelId}
        badgeOf={(channel) => badgeCountOf(channel, rowUnread(channel.id))}
        pending={dm.pending}
        onOpenChannel={(channelId) => {
          dismissSearch();
          pages.openChannel(channelId);
        }}
        onMessagePerson={(userId) => {
          dm.start(userId);
        }}
        onSearchWorkspace={
          onSearchWorkspace === undefined
            ? undefined
            : (query) => {
                dismissSearch();
                onSearchWorkspace(query);
              }
        }
      />
    </>
  );
}

/** Back and Forward, with their keys in their tooltips; off at either end. */
function HistoryButtons({ pages }: { pages: WorkspacePageController }) {
  const backHint = useShortcutHint(backKeys);
  const forwardHint = useShortcutHint(forwardKeys);
  return (
    <>
      <HistoryButton
        label="Go back"
        hint={`Back ${backHint.text}`}
        keys={backHint.ariaKeyshortcuts}
        disabled={!pages.canGoBack}
        onClick={pages.goBack}
      >
        <ChevronLeftIcon aria-hidden="true" />
      </HistoryButton>
      <HistoryButton
        label="Go forward"
        hint={`Forward ${forwardHint.text}`}
        keys={forwardHint.ariaKeyshortcuts}
        disabled={!pages.canGoForward}
        onClick={pages.goForward}
      >
        <ChevronRightIcon aria-hidden="true" />
      </HistoryButton>
    </>
  );
}

function HistoryButton({
  label,
  hint,
  keys,
  disabled,
  onClick,
  children,
}: {
  label: string;
  hint: string;
  keys: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            aria-keyshortcuts={keys}
            // Not `disabled`: the focus and the tooltip stay, and a press does nothing.
            aria-disabled={disabled ? true : undefined}
            onClick={() => {
              if (!disabled) onClick();
            }}
            className="size-6 rounded-[5px] aria-disabled:opacity-40 [&_svg]:size-3.5"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">{hint}</TooltipContent>
    </Tooltip>
  );
}
