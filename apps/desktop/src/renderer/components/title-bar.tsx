import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  PanelLeftIcon,
  SearchIcon,
} from "lucide-react";
import type { UnreadViewEncoded } from "@zeke/shared";
import { canBrowseChannels } from "@zeke/shared/workspacePermissions";
import { type ReactNode, useRef, useState } from "react";
import { placeName } from "../lib/conversations.ts";
import { modalDialogIsOpen } from "../lib/modalDialog.ts";
import { focusSidebarToggle } from "../lib/sidebarHidden.ts";
import { type Location, type Place, sameLocation } from "../lib/navigationHistory.ts";
import { useMessagePerson } from "../lib/useMessagePerson.ts";
import { useRecordChannelVisits, useRecordDocVisits } from "../lib/quickSwitcherRecents.ts";
import { useQuickSwitcherRequests } from "../lib/quickSwitcherRequests.ts";
import type { SwitcherDoc } from "../lib/quickSwitcher.ts";
import { listedSettingsSections, type SettingsSection } from "../lib/settingsSections.ts";
import { docKindOf } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import {
  type ChannelsController,
  channelsOf,
  knownChannelOf,
  knownChannelsOf,
  type WorkspaceChannels,
} from "../lib/useChannels.ts";
import { badgeCountOf } from "../lib/sidebarSections.ts";
import { settingsTitle } from "../lib/useSettings.ts";
import { studioNeedsYouWords } from "../lib/studioProjects.ts";
import { useStudioStore } from "../lib/studioStore.ts";
import { useStudioTrail } from "../lib/studioThreadTrail.ts";
import { studioNeedsIn, studioThreadForestOf } from "../lib/studioThreadTree.ts";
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

/** The title bar's keys: the sidebar, Back, Forward and Search. `mod` is ⌘ on macOS, Ctrl elsewhere. */
const sidebarKeys = "mod+.";
const backKeys = "mod+[";
const forwardKeys = "mod+]";
const searchKeys = "mod+k";

/** A dialog's typed text stays where it is: no title bar key runs over one. */
const noModalDialog = () => !modalDialogIsOpen();

/** What a place without a channel is called in the Recents list; Home always has one. */
const placeTitles: Readonly<Record<Place, string | undefined>> = {
  home: undefined,
  dms: "Direct messages",
  inbox: "Inbox",
  drafts: "Drafts",
  saved: "Saved",
  docs: "Spaces",
  studio: "Studio",
  invite: "Invite people",
  "browse-channels": "Browse channels",
};

/** What a recent place is called in the Recents list, or `undefined` once its channel is gone. */
function recentName(
  location: Location,
  shown: WorkspaceChannels | undefined,
  viewerId: string,
): string | undefined {
  if (location.channelId === null) {
    return placeTitles[location.place];
  }
  const channel = knownChannelOf(shown, location.channelId);
  return channel === undefined ? undefined : placeName(channel, viewerId);
}

/**
 * The 40-pixel bar across the top of the window. On macOS it holds the
 * traffic lights at its left (`windowFrame.ts` centres them in it, and
 * its controls start past them, `--traffic-lights-inset`) and moves the
 * window from anywhere that is not a control; in full screen, and on a
 * native frame, its controls start at its own edge. Then the button that
 * hides and shows the sidebar, Back and Forward through the workspace's
 * history, Recents (the places visited lately in the workspace), and in its
 * middle Search, which opens the quick switcher (⌘K,
 * `QuickSwitcherModal`): the way in to search. Every move among them is one
 * of `useWorkspacePage`, which closes Settings. Back
 * while Settings is open only closes it: what it covers stays as it was.
 *
 * `onSearchWorkspace` searches messages and files across the workspace,
 * from the switcher (⌘Enter, "Search all messages & files", a recent
 * search).
 */
export function TitleBar({
  workspaces,
  channels,
  unread,
  pages,
  docs,
  closeSettings,
  onOpenSettings,
  hasConnectedAgents,
  hasConnections,
  onSearchWorkspace,
  sidebarShown,
  onToggleSidebar,
}: {
  workspaces: WorkspacesController;
  channels: ChannelsController;
  unread: UnreadViewEncoded | undefined;
  pages: WorkspacePageController;
  /** The workspace's docs, for ⌘K's Docs and Recent docs. */
  docs: DocsController;
  /** Closes Settings; `null` while it is closed. */
  closeSettings: (() => void) | null;
  /** Opens Settings at a page, for ⌘K's Settings; closing it gives the focus back to `returnTo`. */
  onOpenSettings: (section: SettingsSection, returnTo: HTMLElement | null) => void;
  /** Whether the server has connected agents: without them ⌘K does not list their page. */
  hasConnectedAgents: boolean;
  /** The same for connections, by what main says. */
  hasConnections: boolean;
  onSearchWorkspace: (query: string) => void;
  sidebarShown: boolean;
  /** `null` while the sidebar has to stay (Settings). */
  onToggleSidebar: (() => void) | null;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const sidebarToggle = (
    <SidebarToggle
      shown={sidebarShown}
      hidesStudio={!sidebarShown && pages.place === "studio"}
      onToggle={onToggleSidebar}
    />
  );
  return (
    // A plain element, not a landmark: the page's header is the channel's.
    <div className="window-drag grid h-(--title-bar-height) shrink-0 grid-cols-[1fr_minmax(0,440px)_1fr] items-center gap-3 border-b border-sidebar-border bg-sidebar px-4 inset-title-bar:pl-(--traffic-lights-inset)">
      {selected === undefined ? (
        <EmptyTitleBar pages={pages} closeSettings={closeSettings} sidebarToggle={sidebarToggle} />
      ) : (
        // Its own state for each workspace: Search opens empty in another.
        <WorkspaceTitleBar
          key={`${selected.accountId}/${selected.workspace.id}`}
          selected={selected}
          channels={channels}
          unread={unread}
          pages={pages}
          docs={docs}
          closeSettings={closeSettings}
          onOpenSettings={onOpenSettings}
          hasConnectedAgents={hasConnectedAgents}
          hasConnections={hasConnections}
          onSearchWorkspace={onSearchWorkspace}
          sidebarToggle={sidebarToggle}
        />
      )}
    </div>
  );
}

/** The bar with no workspace on screen, over Settings: Back alone does something, by its key too. */
function EmptyTitleBar({
  pages,
  closeSettings,
  sidebarToggle,
}: {
  pages: WorkspacePageController;
  closeSettings: (() => void) | null;
  sidebarToggle: ReactNode;
}) {
  useShortcut(closeSettings === null ? null : backKeys, () => closeSettings?.(), {
    when: noModalDialog,
  });
  return (
    <>
      <div className="flex items-center gap-1">
        {sidebarToggle}
        <HistoryButtons pages={pages} backHere={closeSettings} />
      </div>
      <div />
      <div />
    </>
  );
}

/** The bar's controls for the workspace on screen, and its keys. */
function WorkspaceTitleBar({
  selected,
  channels,
  unread,
  pages,
  docs,
  closeSettings,
  onOpenSettings,
  hasConnectedAgents,
  hasConnections,
  onSearchWorkspace,
  sidebarToggle,
}: {
  selected: AccountWorkspace;
  channels: ChannelsController;
  unread: UnreadViewEncoded | undefined;
  pages: WorkspacePageController;
  docs: DocsController;
  closeSettings: (() => void) | null;
  /** Opens Settings at a page, for ⌘K's Settings; closing it gives the focus back to `returnTo`. */
  onOpenSettings: (section: SettingsSection, returnTo: HTMLElement | null) => void;
  /** Whether the server has connected agents: without them ⌘K does not list their page. */
  hasConnectedAgents: boolean;
  /** The same for connections, by what main says. */
  hasConnections: boolean;
  onSearchWorkspace: (query: string) => void;
  sidebarToggle: ReactNode;
}) {
  const { accountId } = selected;
  const workspaceId = selected.workspace.id;
  const openDocId = pages.page === "docs" ? docs.openDocId : null;
  useRecordDocVisits(accountId, workspaceId, openDocId);
  const spaceNames = new Map(
    (docs.spaces.workspace?.spaces ?? []).map((space) => [space.id, space.name]),
  );
  const switcherDocs: ReadonlyArray<SwitcherDoc> = (docs.workspace?.docs ?? []).map((doc) => ({
    id: doc.id,
    title: doc.title,
    kind: docKindOf(doc),
    spaceName:
      doc.spaceId === undefined || doc.spaceId === null
        ? null
        : (spaceNames.get(doc.spaceId) ?? null),
  }));
  const shown = channelsOf(channels, selected);
  const candidates = candidatesOf(channels, selected);
  useRecordChannelVisits(accountId, workspaceId, pages.location.channelId);
  // `opening` counts the openings, so each one starts the switcher afresh.
  const [search, setSearch] = useState({ open: false, opening: 0 });
  // Where the focus was before the switcher opened, for it to go back to.
  const returnFocus = useRef<HTMLElement | null>(null);
  // Whether this opening ended in Settings, whose title then takes the focus.
  const wentToSettings = useRef(false);
  const closeSearch = () => setSearch((previous) => ({ ...previous, open: false }));
  const dm = useMessagePerson(accountId, workspaceId, channels, pages, shown, closeSearch);
  const dismissSearch = () => {
    dm.cancel();
    closeSearch();
  };
  const rowUnread = rowUnreadsIn(unread, { accountId, workspaceId });
  const openSearch = () => {
    if (!search.open) {
      wentToSettings.current = false;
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
  // The Docs sidebar's Search docs.
  useQuickSwitcherRequests(openSearch);
  // A doc opened from a whiteboard's card is no stop of the history: Back is the board.
  const backToBoard = pages.page === "docs" ? docs.backToBoard : null;
  // Studio is one stop too, and its threads are walked first.
  const inStudio = useStudioTrail();
  const backHere = closeSettings ?? backToBoard ?? inStudio.back;
  useShortcut(backKeys, backHere ?? pages.goBack, { when: noModalDialog });
  useShortcut(forwardKeys, inStudio.forward ?? pages.goForward, { when: noModalDialog });

  const recents = pages.recents.flatMap((location) => {
    const name = recentName(location, shown, selected.accountId);
    return name === undefined ? [] : [{ location, name }];
  });

  return (
    <>
      <div className="flex items-center gap-1">
        {sidebarToggle}
        <HistoryButtons pages={pages} backHere={backHere} forwardHere={inStudio.forward} />
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Recents"
                      className="text-muted-foreground"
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
        className="flex h-7 min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-muted px-2.5 text-detail text-muted-foreground hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          <SearchIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">Search {selected.workspace.name}</span>
        </span>
        <span aria-hidden="true" className="shrink-0 text-xs font-medium">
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
        returnFocus={() => (wentToSettings.current ? settingsTitle() : null) ?? returnFocus.current}
        workspaceName={selected.workspace.name}
        accountId={accountId}
        workspaceId={workspaceId}
        channels={knownChannelsOf(shown)}
        people={candidates?.people ?? []}
        currentChannelId={pages.location.channelId}
        badgeOf={(channel) => badgeCountOf(channel, rowUnread(channel.id))}
        docs={switcherDocs}
        currentDocId={openDocId}
        settingsSections={listedSettingsSections(
          selected.workspace.role,
          hasConnectedAgents,
          hasConnections,
        )}
        onOpenSettings={(section) => {
          dismissSearch();
          wentToSettings.current = true;
          onOpenSettings(section, returnFocus.current);
        }}
        onOpenDoc={(docId) => {
          dismissSearch();
          pages.go("docs");
          docs.open(docId);
        }}
        pending={dm.pending}
        onOpenChannel={(channelId) => {
          dismissSearch();
          pages.openChannel(channelId);
        }}
        onMessagePerson={(userId) => {
          dm.start(userId);
        }}
        onSearchWorkspace={(query) => {
          dismissSearch();
          onSearchWorkspace(query);
        }}
        onBrowseChannels={
          canBrowseChannels(selected.workspace.role)
            ? () => {
                dismissSearch();
                pages.go("browse-channels");
              }
            : undefined
        }
      />
    </>
  );
}

/**
 * Hides the sidebar for more room, and brings it back; off while it has to stay.
 * Hidden in Studio, a dot says that a thread in it needs the person.
 */
function SidebarToggle({
  shown,
  hidesStudio,
  onToggle,
}: {
  shown: boolean;
  /** Studio's threads are what it hides. */
  hidesStudio: boolean;
  onToggle: (() => void) | null;
}) {
  const hint = useShortcutHint(sidebarKeys);
  const needs = useStudioStore((s) =>
    hidesStudio ? studioNeedsYouWords(studioNeedsIn(studioThreadForestOf(s).mains)) : null,
  );
  const label = shown ? "Hide sidebar" : "Show sidebar";
  const toggle = () => {
    // Hiding what has the focus would drop it to the page.
    if (shown && document.activeElement?.closest("[data-sidebar-column]") != null) {
      focusSidebarToggle();
    }
    onToggle?.();
  };
  useShortcut(onToggle === null ? null : sidebarKeys, toggle, { when: noModalDialog });
  return (
    <TitleBarButton
      isSidebarToggle
      label={needs === null ? label : `${label}, ${needs}`}
      hint={needs === null ? `${label} ${hint.text}` : `${label} ${hint.text} · ${needs}`}
      keys={hint.ariaKeyshortcuts}
      disabled={onToggle === null}
      onClick={toggle}
    >
      <PanelLeftIcon aria-hidden="true" />
      {needs === null ? null : (
        <span
          aria-hidden="true"
          data-sidebar-needs=""
          className="absolute top-0 right-0 size-2.5 rounded-full border-2 border-sidebar bg-unread"
        />
      )}
    </TitleBarButton>
  );
}

/** Back and Forward, with their keys in their tooltips; off at either end. */
function HistoryButtons({
  pages,
  backHere = null,
  forwardHere = null,
}: {
  pages: WorkspacePageController;
  /**
   * Goes back before the history's own stops: out of Settings, or inside the
   * page on screen, to the whiteboard the open doc was opened from or to
   * Studio's thread before.
   */
  backHere?: (() => void) | null;
  /** The same way forward again. */
  forwardHere?: (() => void) | null;
}) {
  const backHint = useShortcutHint(backKeys);
  const forwardHint = useShortcutHint(forwardKeys);
  return (
    <>
      <TitleBarButton
        label="Go back"
        hint={`Back ${backHint.text}`}
        keys={backHint.ariaKeyshortcuts}
        disabled={backHere === null && !pages.canGoBack}
        onClick={backHere ?? pages.goBack}
      >
        <ChevronLeftIcon aria-hidden="true" />
      </TitleBarButton>
      <TitleBarButton
        label="Go forward"
        hint={`Forward ${forwardHint.text}`}
        keys={forwardHint.ariaKeyshortcuts}
        disabled={forwardHere === null && !pages.canGoForward}
        onClick={forwardHere ?? pages.goForward}
      >
        <ChevronRightIcon aria-hidden="true" />
      </TitleBarButton>
    </>
  );
}

function TitleBarButton({
  isSidebarToggle = false,
  label,
  hint,
  keys,
  disabled,
  onClick,
  children,
}: {
  /** Found by `focusSidebarToggle`. */
  isSidebarToggle?: boolean;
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
            data-sidebar-toggle={isSidebarToggle ? "" : undefined}
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            aria-keyshortcuts={keys}
            // Not `disabled`: the focus and the tooltip stay, and a press does nothing.
            aria-disabled={disabled ? true : undefined}
            onClick={() => {
              if (!disabled) onClick();
            }}
            className="relative aria-disabled:opacity-40"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">{hint}</TooltipContent>
    </Tooltip>
  );
}
