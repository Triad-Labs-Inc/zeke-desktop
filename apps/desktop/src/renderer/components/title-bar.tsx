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

/**
 * Starts a one-to-one conversation from the quick switcher without letting
 * a late answer pull the person away from a newer channel, page, or workspace.
 * Because `startConversation` selects the new DM in the main process, a late
 * arrival restores the newer channel selection when the person has moved on.
 */
function useMessagePerson(
  accountId: string,
  workspaceId: string,
  channels: ChannelsController,
  pages: WorkspacePageController,
  shown: WorkspaceChannels | undefined,
) {
  const mounted = useRef(true);
  const requestId = useRef(0);
  const latestNav = useRef({
    location: pages.location,
    page: pages.page,
    show: pages.show,
    shown,
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    latestNav.current = {
      location: pages.location,
      page: pages.page,
      show: pages.show,
      shown,
    };
  });
  return (userId: string) => {
    const attempt = requestId.current + 1;
    requestId.current = attempt;
    const startLocation = latestNav.current.location;
    const startPage = latestNav.current.page;
    let movedWhileWaiting: typeof latestNav.current | null = null;
    void channels
      .act(async () => {
        const next = await window.zeke.startConversation(accountId, workspaceId, [userId]);
        // Snapshot before `channels.act` applies `next` and reconciles `pages.location`.
        const current = latestNav.current;
        if (
          !mounted.current ||
          requestId.current !== attempt ||
          !sameLocation(current.location, startLocation) ||
          current.page !== startPage
        ) {
          movedWhileWaiting = current;
        }
        return next;
      })
      .then((opened) => {
        if (!opened || !mounted.current || requestId.current !== attempt) {
          return;
        }
        if (movedWhileWaiting !== null) {
          const channelId = movedWhileWaiting.location.channelId;
          if (channelId !== null) {
            const unjoined =
              knownChannelOf(movedWhileWaiting.shown, channelId)?.isInChannel === false;
            void channels.act(() =>
              unjoined
                ? window.zeke.viewChannel(accountId, workspaceId, channelId)
                : window.zeke.selectChannel(accountId, workspaceId, channelId),
            );
          }
          return;
        }
        latestNav.current.show("channel");
      });
  };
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
  const messagePerson = useMessagePerson(accountId, workspaceId, channels, pages, shown);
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
  const closeSearch = () => setSearch((previous) => ({ ...previous, open: false }));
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
          else closeSearch();
        }}
        returnFocus={returnFocus}
        workspaceName={selected.workspace.name}
        accountId={accountId}
        workspaceId={workspaceId}
        channels={knownChannelsOf(shown)}
        people={candidates?.people ?? []}
        currentChannelId={pages.location.channelId}
        badgeOf={(channel) => badgeCountOf(channel, rowUnread(channel.id))}
        onOpenChannel={(channelId) => {
          closeSearch();
          pages.openChannel(channelId);
        }}
        onMessagePerson={(userId) => {
          closeSearch();
          messagePerson(userId);
        }}
        onSearchWorkspace={
          onSearchWorkspace === undefined
            ? undefined
            : (query) => {
                closeSearch();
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
