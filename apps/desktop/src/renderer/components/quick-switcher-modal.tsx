import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { ClockIcon, CompassIcon, SearchIcon, UsersIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, type RefObject, useRef, useState } from "react";
import { conversationParticipants, isConversation } from "../lib/conversations.ts";
import {
  browseChannelsLabel,
  canSearchWorkspace,
  matchSegments,
  offersBrowseChannels,
  operatorHints,
  type SwitcherChannelItem,
  type SwitcherDoc,
  type SwitcherItem,
  type SwitcherPerson,
  switcherNeedle,
  switcherSections,
  withOperator,
} from "../lib/quickSwitcher.ts";
import {
  type QuickSwitcherRecents,
  readQuickSwitcherRecents,
  recordRecentSearch,
  removeRecentSearch,
} from "../lib/quickSwitcherRecents.ts";
import { type SettingsSection, settingsSectionOf } from "../lib/settingsSections.ts";
import { kindLabel } from "../lib/spaces.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { ChannelMark } from "./channels.tsx";
import { KindIcon } from "./doc-kind-mark.tsx";
import { Highlighted } from "./highlighted-text.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Badge } from "./ui/badge.tsx";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "./ui/command.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog.tsx";
import { useShortcutHint } from "./ui/shortcuts.tsx";

/** The value of the "Search all messages & files" row. */
const searchAllValue = "search-all";

/** The value of the Browse channels row. */
const browseChannelsValue = "browse-channels";

/** What the switcher opens, starts and searches, for the title bar to carry out. */
export interface QuickSwitcherActions {
  /** Opens a channel or conversation; the title bar closes the switcher. */
  readonly onOpenChannel: (channelId: string) => void;
  /** Starts (or opens) the one-to-one with someone; the title bar keeps the modal pending until done. */
  readonly onMessagePerson: (userId: string) => void;
  /** True while starting a conversation from a person pick (prevents duplicate submits). */
  readonly pending?: boolean;
  /**
   * Searches messages and files across the workspace for `query` (trimmed,
   * never blank), already remembered as a recent search; the title bar
   * closes the switcher and shows the search results.
   */
  readonly onSearchWorkspace: (query: string) => void;
  /**
   * Opens Browse channels; the title bar closes the switcher. Left out for
   * who may not browse (a guest), and the switcher then never offers it.
   */
  readonly onBrowseChannels?: (() => void) | undefined;
  /** Opens a doc in Docs; the title bar closes the switcher. */
  readonly onOpenDoc: (docId: string) => void;
  /** Opens a page of Settings; the title bar closes the switcher. */
  readonly onOpenSettings: (section: SettingsSection) => void;
}

/**
 * The quick switcher (⌘T, ⌘K, or the title bar's Search): a 580-pixel
 * dialog with the search box, its operator hints, and one list. Empty, it
 * offers the channels and direct messages opened lately, with their
 * unread counts, and the searches run lately; typed into, it narrows the
 * workspace's channels, direct messages, people and docs, and the pages
 * of Settings, at once, with nothing asked of the network, and offers to search all messages and files.
 *
 * The arrow keys move the highlight, Enter opens it, ⌘Enter (Ctrl+Enter
 * elsewhere) searches all messages and files, and Escape closes, with the
 * focus going back where it was before the switcher opened
 * (`returnFocus`). Each opening (`opening`) starts afresh.
 */
export function QuickSwitcherModal({
  open,
  opening,
  onOpenChange,
  returnFocus,
  workspaceName,
  accountId,
  workspaceId,
  channels,
  people,
  currentChannelId,
  badgeOf,
  docs,
  currentDocId,
  settingsSections,
  ...actions
}: QuickSwitcherActions & {
  open: boolean;
  opening: number;
  onOpenChange: (open: boolean) => void;
  /** The element focused before the switcher opened, focused again when it closes. */
  returnFocus: RefObject<HTMLElement | null>;
  workspaceName: string;
  accountId: string;
  workspaceId: string;
  channels: ReadonlyArray<ChannelEntry>;
  people: ReadonlyArray<SwitcherPerson>;
  currentChannelId: string | null;
  badgeOf: (channel: ChannelEntry) => number;
  /** The workspace's docs, a Space's among them, with their kind. */
  docs: ReadonlyArray<SwitcherDoc>;
  currentDocId: string | null;
  /** The pages of Settings there are for the viewer. */
  settingsSections: ReadonlyArray<SettingsSection>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        // Typing starts at once.
        initialFocus='[data-slot="command-input"]'
        finalFocus={() => {
          const element = returnFocus.current;
          return element?.isConnected === true ? element : undefined;
        }}
        showCloseButton={false}
        // `ph-no-capture`: never in session replay (`lib/analytics.ts`).
        className="ph-no-capture flex max-h-[min(560px,calc(100vh-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[580px]"
      >
        <DialogTitle className="sr-only">Search {workspaceName}</DialogTitle>
        <DialogDescription className="sr-only">
          Jump to a channel, direct message, person, doc or settings page, or search messages and
          files.
        </DialogDescription>
        <QuickSwitcher
          key={opening}
          accountId={accountId}
          workspaceId={workspaceId}
          channels={channels}
          people={people}
          currentChannelId={currentChannelId}
          badgeOf={badgeOf}
          docs={docs}
          currentDocId={currentDocId}
          settingsSections={settingsSections}
          onClose={() => onOpenChange(false)}
          {...actions}
        />
      </DialogContent>
    </Dialog>
  );
}

function QuickSwitcher({
  accountId,
  workspaceId,
  channels,
  people,
  currentChannelId,
  badgeOf,
  docs,
  currentDocId,
  settingsSections,
  onClose,
  onOpenChannel,
  onMessagePerson,
  pending = false,
  onSearchWorkspace,
  onBrowseChannels,
  onOpenDoc,
  onOpenSettings,
}: QuickSwitcherActions & {
  accountId: string;
  workspaceId: string;
  channels: ReadonlyArray<ChannelEntry>;
  people: ReadonlyArray<SwitcherPerson>;
  currentChannelId: string | null;
  badgeOf: (channel: ChannelEntry) => number;
  docs: ReadonlyArray<SwitcherDoc>;
  currentDocId: string | null;
  settingsSections: ReadonlyArray<SettingsSection>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  // Read once per opening: the visits recorded since are the ones before it.
  const [recents, setRecents] = useState<QuickSwitcherRecents>(() =>
    readQuickSwitcherRecents(accountId, workspaceId),
  );
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const searchAllHint = useShortcutHint("mod+enter");

  const sections = switcherSections(
    {
      viewerId: accountId,
      channels,
      people,
      recentChannelIds: recents.channelIds,
      recentSearches: recents.searches,
      currentChannelId,
      badgeOf,
      docs,
      recentDocIds: recents.docIds,
      currentDocId,
      settingsSections,
    },
    query,
  );
  const items = new Map<string, SwitcherItem>(
    sections.flatMap((section) => section.items.map((item) => [item.key, item] as const)),
  );
  const needle = switcherNeedle(query)?.text ?? "";
  const searchable = canSearchWorkspace(query);
  const browsable = onBrowseChannels !== undefined && offersBrowseChannels(query);

  const searchWorkspace = (text: string) => {
    if (!canSearchWorkspace(text)) {
      return;
    }
    recordRecentSearch(accountId, workspaceId, text);
    onSearchWorkspace(text.trim());
  };
  const forgetSearch = (text: string) =>
    setRecents(removeRecentSearch(accountId, workspaceId, text));

  const run = (value: string) => {
    if (pending) {
      return;
    }
    if (value === searchAllValue) {
      searchWorkspace(query);
      return;
    }
    if (value === browseChannelsValue) {
      onBrowseChannels?.();
      return;
    }
    const item = items.get(value);
    if (item?.kind === "channel") {
      onOpenChannel(item.channel.id);
    } else if (item?.kind === "person") {
      onMessagePerson(item.userId);
    } else if (item?.kind === "recent-search") {
      searchWorkspace(item.query);
    } else if (item?.kind === "doc") {
      onOpenDoc(item.docId);
    } else if (item?.kind === "settings") {
      onOpenSettings(item.section);
    }
  };

  const changeQuery = (next: string) => {
    setQuery(next);
    input.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      searchWorkspace(query);
      return;
    }
    if (event.key === "Escape") {
      // Closes at once, typed text and all: the switcher opens empty next time.
      event.preventDefault();
      onClose();
      return;
    }
    const chosen = highlighted === null ? undefined : items.get(highlighted);
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      query === "" &&
      chosen?.kind === "recent-search"
    ) {
      event.preventDefault();
      forgetSearch(chosen.query);
    }
  };

  return (
    <Command
      query={query}
      onQueryChange={setQuery}
      // Narrowed and ordered by `switcherSections`.
      filter={false}
      onValueChange={setHighlighted}
      onAction={run}
      className="min-h-0 flex-1 gap-0"
    >
      <div className="flex flex-col gap-2 border-b border-border p-3">
        <div className="relative">
          <CommandInput
            ref={input}
            aria-label="Jump to a channel or person"
            aria-keyshortcuts={searchable ? searchAllHint.ariaKeyshortcuts : undefined}
            placeholder="Jump to or search for anything"
            className="h-9 pr-9 text-sm"
            onKeyDown={onKeyDown}
          />
          {query === "" ? null : (
            <button
              type="button"
              aria-label="Clear"
              // The focus stays in the box.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => changeQuery("")}
              className="absolute top-1/2 right-1 flex size-7 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
        <div role="group" aria-label="Search filters" className="flex flex-wrap gap-1.5">
          {operatorHints.map((hint) => (
            <button
              key={hint.insert}
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => changeQuery(withOperator(query, hint.insert))}
              className="h-7 rounded-sm border border-input bg-quiet-button px-2 text-xs text-muted-foreground hover:bg-quiet-button-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            >
              {hint.label}
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        <CommandList aria-label="Matches">
          {sections.map((section) => (
            <CommandGroup key={section.id}>
              <CommandGroupLabel>{section.title}</CommandGroupLabel>
              {section.items.map((item) => (
                <SwitcherRow
                  key={item.key}
                  item={item}
                  viewerId={accountId}
                  needle={needle}
                  onForgetSearch={forgetSearch}
                />
              ))}
            </CommandGroup>
          ))}
          {browsable ? (
            <CommandGroup>
              <CommandGroupLabel>Actions</CommandGroupLabel>
              <CommandItem
                value={browseChannelsValue}
                label={browseChannelsLabel}
                className="gap-2"
              >
                <CompassIcon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate">
                  <Highlighted segments={matchSegments(browseChannelsLabel, needle)} />
                </span>
              </CommandItem>
            </CommandGroup>
          ) : null}
          {searchable ? (
            <CommandGroup>
              <CommandItem
                value={searchAllValue}
                label={`Search all messages & files for "${query.trim()}"`}
                className="mt-1 gap-2"
              >
                <SearchIcon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate">
                  Search all messages &amp; files for “{query.trim()}”
                </span>
                <Keys>{searchAllHint.text}</Keys>
              </CommandItem>
            </CommandGroup>
          ) : null}
        </CommandList>
        <CommandEmpty>Nothing matches.</CommandEmpty>
      </div>
      <div
        aria-hidden="true"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-2 text-xs text-muted-foreground"
      >
        <span>
          <Keys>↑↓</Keys> Move
        </span>
        <span>
          <Keys>↵</Keys> Open
        </span>
        <span>
          <Keys>{searchAllHint.text}</Keys> Search all
        </span>
        <span>
          <Keys>Esc</Keys> Close
        </span>
      </div>
    </Command>
  );
}

/** Keys as the footer and the search row show them. */
function Keys({ children }: { children: ReactNode }) {
  return (
    <span data-keys="" className="text-xs font-medium">
      {children}
    </span>
  );
}

function SwitcherRow({
  item,
  viewerId,
  needle,
  onForgetSearch,
}: {
  item: SwitcherItem;
  viewerId: string;
  needle: string;
  onForgetSearch: (query: string) => void;
}) {
  if (item.kind === "recent-search") {
    return (
      <CommandItem
        value={item.key}
        label={item.query}
        aria-keyshortcuts="Backspace Delete"
        className="group/row gap-2"
        onSelect={(event) => {
          // The × forgets the search rather than running it.
          if (event.target instanceof Element && event.target.closest("[data-forget]") !== null) {
            event.preventDefault();
            onForgetSearch(item.query);
          }
        }}
      >
        <ClockIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{item.query}</span>
        {/* For the pointer; the keyboard's way is Delete on the highlighted row. */}
        <span
          aria-hidden="true"
          data-forget=""
          title="Remove from recent searches"
          className="-my-0.5 flex size-6 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground opacity-0 group-hover/row:opacity-100 group-data-highlighted/row:opacity-100 hover:bg-background hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </span>
      </CommandItem>
    );
  }
  if (item.kind === "doc") {
    return (
      <CommandItem value={item.key} label={item.name} className="gap-2">
        <span className="flex w-[18px] shrink-0 justify-center">
          <KindIcon kind={item.docKind} className="size-3.5" />
        </span>
        <span title={item.name} className="min-w-0 flex-1 truncate">
          <Highlighted segments={matchSegments(item.name, needle)} />
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {kindLabel(item.docKind)}
          {item.spaceName === null ? "" : ` · ${item.spaceName}`}
        </span>
      </CommandItem>
    );
  }
  if (item.kind === "settings") {
    const { icon: Icon } = settingsSectionOf(item.section);
    return (
      <CommandItem value={item.key} label={item.name} className="gap-2">
        <span className="flex w-[18px] shrink-0 justify-center text-muted-foreground">
          <Icon aria-hidden="true" className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate">
          <Highlighted segments={matchSegments(item.name, needle)} />
        </span>
      </CommandItem>
    );
  }
  if (item.kind === "person") {
    return (
      <CommandItem value={item.key} label={item.name} className="gap-2">
        <InitialAvatar userId={item.userId} name={item.name} size="2xs" />
        <span className="min-w-0 flex-1 truncate">
          <Highlighted segments={matchSegments(item.name, needle)} />
        </span>
      </CommandItem>
    );
  }
  return (
    <CommandItem value={item.key} label={item.name} className="gap-2">
      <ChannelIcon item={item} viewerId={viewerId} />
      <span title={item.name} className="min-w-0 flex-1 truncate">
        <Highlighted segments={matchSegments(item.name, needle)} />
      </span>
      {item.channel.visibility === "private" && !isConversation(item.channel) ? (
        <span className="sr-only">, private</span>
      ) : null}
      {item.badge > 0 ? (
        <>
          <Badge
            variant={isConversation(item.channel) ? "count-quiet" : "count"}
            aria-hidden="true"
          >
            {unreadCountLabel(item.badge)}
          </Badge>
          <span className="sr-only">
            ,{" "}
            {isConversation(item.channel)
              ? unreadCountWords(item.badge, "unread message", "unread messages")
              : unreadCountWords(item.badge, "unread mention", "unread mentions")}
          </span>
        </>
      ) : null}
    </CommandItem>
  );
}

/** A channel's `#` or lock; a conversation's person, or two people for a group. */
function ChannelIcon({ item, viewerId }: { item: SwitcherChannelItem; viewerId: string }) {
  const { channel } = item;
  if (!isConversation(channel)) {
    return <ChannelMark visibility={channel.visibility} className="w-[18px]" />;
  }
  const { otherCount, otherZeke, otherSlack } = conversationParticipants(channel, viewerId);
  if (otherCount > 1) {
    return (
      <span
        aria-hidden="true"
        className="flex size-[18px] shrink-0 items-center justify-center text-muted-foreground"
      >
        <UsersIcon className="size-3.5" />
      </span>
    );
  }
  return (
    <InitialAvatar
      // The notes are the viewer's own, so they get the viewer's tint.
      userId={
        channel.conversation.isNotes ? viewerId : (otherZeke?.userId ?? otherSlack?.id ?? null)
      }
      name={otherZeke?.name ?? otherSlack?.name ?? item.name}
      size="2xs"
    />
  );
}
