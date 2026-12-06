import { ChevronLeftIcon, ChevronRightIcon, ClockIcon, SearchIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { placeName } from "../lib/conversations.ts";
import { modalDialogIsOpen } from "../lib/modalDialog.ts";
import { type Location, sameLocation } from "../lib/navigationHistory.ts";
import { type ChannelsController, channelsOf, type WorkspaceChannels } from "../lib/useChannels.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { type AccountWorkspace, findSelectedEntry } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "./ui/command.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog.tsx";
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

/** A dialog's typed text stays where it is: no title bar key runs over one. */
const noModalDialog = () => !modalDialogIsOpen();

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
  const channel =
    shown?.channels.find((candidate) => candidate.id === location.channelId) ??
    (shown?.viewedChannel?.id === location.channelId ? shown.viewedChannel : undefined);
  return channel === undefined || channel === null ? undefined : placeName(channel, viewerId);
}

/**
 * The 40-pixel bar across the top of the window. On macOS it holds the
 * traffic lights at its left (`windowFrame.ts` centres them in it, and
 * its controls start past them, `--traffic-lights-inset`) and moves the
 * window from anywhere that is not a control; in full screen, and on a
 * native frame, its controls start at its own edge. Then Back and
 * Forward through the workspace's history, Recents (the places visited
 * lately in the workspace), and in its middle Search, which opens the
 * quick switcher (⌘T): the way in to search. Each of them is a move of
 * `useWorkspacePage`, which closes Settings.
 */
export function TitleBar({
  workspaces,
  channels,
  pages,
}: {
  workspaces: WorkspacesController;
  channels: ChannelsController;
  pages: WorkspacePageController;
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
          shown={channelsOf(channels, selected)}
          pages={pages}
        />
      )}
    </div>
  );
}

/** The bar's controls for the workspace on screen, and its keys. */
function WorkspaceTitleBar({
  selected,
  shown,
  pages,
}: {
  selected: AccountWorkspace;
  shown: WorkspaceChannels | undefined;
  pages: WorkspacePageController;
}) {
  // `opening` counts the openings, so each one starts the switcher afresh.
  const [search, setSearch] = useState({ open: false, opening: 0 });
  const openSearch = () =>
    setSearch((previous) =>
      previous.open ? previous : { open: true, opening: previous.opening + 1 },
    );
  const searchHint = useShortcutHint(searchKeys);
  useShortcut(searchKeys, openSearch, { when: noModalDialog });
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
      <Dialog
        open={search.open}
        onOpenChange={(open) => {
          if (open) openSearch();
          else setSearch((previous) => ({ ...previous, open: false }));
        }}
      >
        <DialogContent
          // Typing starts at once.
          initialFocus='[data-slot="command-input"]'
          className="gap-3 p-3 sm:max-w-lg"
        >
          <DialogTitle className="sr-only">Search {selected.workspace.name}</DialogTitle>
          <DialogDescription className="sr-only">
            Jump to a channel or direct message.
          </DialogDescription>
          <QuickSwitcher
            key={search.opening}
            viewerId={selected.accountId}
            shown={shown}
            onChoose={(channelId) => {
              setSearch((previous) => ({ ...previous, open: false }));
              pages.openChannel(channelId);
            }}
          />
        </DialogContent>
      </Dialog>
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

/** How many matches the quick switcher lists. */
const switcherLimit = 8;

/**
 * The quick switcher Search opens: the workspace's channels and direct
 * messages, narrowed as the person types. The arrow keys move the
 * highlight, Enter opens the highlighted match (the first one until an
 * arrow key moves), and Escape empties the field, then closes. Searching messages comes later,
 * through this same door. Mounted afresh at each opening, so it always
 * starts empty.
 */
function QuickSwitcher({
  viewerId,
  shown,
  onChoose,
}: {
  viewerId: string;
  shown: WorkspaceChannels | undefined;
  onChoose: (channelId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = (shown?.channels ?? [])
    .map((channel) => ({ channel, name: placeName(channel, viewerId) }))
    .filter(({ name }) => needle === "" || name.toLowerCase().includes(needle))
    .slice(0, switcherLimit);
  return (
    <Command
      query={query}
      onQueryChange={setQuery}
      // Narrowed above, to keep the list's order and its limit.
      filter={false}
      onAction={onChoose}
    >
      <CommandInput
        aria-label="Jump to a channel or person"
        placeholder="Jump to a channel or person"
      />
      <CommandList aria-label="Matches">
        {matches.map(({ channel, name }) => (
          <CommandItem key={channel.id} value={channel.id} label={name}>
            <span className="min-w-0 flex-1 truncate">{name}</span>
          </CommandItem>
        ))}
      </CommandList>
      <CommandEmpty>Nothing matches.</CommandEmpty>
    </Command>
  );
}
