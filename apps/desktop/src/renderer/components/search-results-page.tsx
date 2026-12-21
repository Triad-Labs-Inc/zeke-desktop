import {
  formatSearchQuery,
  type ParsedSearchQuery,
  parseSearchQuery,
  type SearchFileType,
  type SearchSort,
  type SearchTab,
  searchFileTypes,
  searchMaxQueryLength,
  searchSorts,
  searchTabLabels,
  searchTabs,
  searchTextParts,
} from "@zeke/shared/searchQuery";
import { PlusIcon, SearchIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { canSearchWorkspace, rowNameOf } from "../lib/quickSwitcher.ts";
import { recordRecentSearch } from "../lib/quickSwitcherRecents.ts";
import {
  filterTokensOf,
  fileTypeLabels,
  fitsSearch,
  type NamedChannel,
  type PinnedAuthor,
  personDetailOf,
  queryWithDraft,
  resolveChannel,
  resolvePerson,
  sameName,
  type SearchControls,
  type SearchFilterKey,
  type SearchPersonName,
  searchPlanOf,
  sortLabels,
  tabNarrows,
  tabTakesHas,
  withoutFilter,
} from "../lib/searchResults.ts";
import { usePublicChannelsForSearch } from "../lib/usePublicChannelsForSearch.ts";
import { type ChannelsController, channelsOf, knownChannelsOf } from "../lib/useChannels.ts";
import { type MembersController, membersOf } from "../lib/useMembers.ts";
import { useNow } from "../lib/useNow.ts";
import { useWorkspaceSearch } from "../lib/useWorkspaceSearch.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { candidatesOf, loadCandidates } from "./conversations.tsx";
import { SearchResultsBody } from "./search-results-body.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";

/**
 * Search results for the whole workspace, in the main column (the rail and
 * the sidebar stay): the search box with its filters as removable tokens
 * and quick ways to add one, the tabs (Messages, Docs, Files, Channels,
 * People), Sort on Messages, Docs and Files and Type on Files, then the
 * results (`SearchResultsBody`). Docs take `in:` (shared with that
 * channel) and `from:` (their owner), never `has:`, whose quick filters
 * leave while Docs shows.
 *
 * The box holds the free text; Enter searches it, operators typed there
 * joining the tokens, and the search is remembered among the quick
 * switcher's recent searches. Backspace in an empty box takes off the
 * last token; Escape anywhere on the page (or Close) goes back to what
 * the results covered.
 *
 * `in:` and `from:` name a channel and a person, resolved here to the ids
 * the server takes, from what the window has (the channels and
 * conversations, the public channels listed for Browse, the members and
 * the people the person may message). The public channels load when an
 * `in:` names none of the person's own, or `+ in:` opens, except for a
 * guest, who may search only their own. A name that matches nothing is
 * never dropped for an unfiltered search: the page says so, with the
 * filter to remove in one click; so does a name the public channels could
 * not be loaded to check. While those lists load, it waits. A person
 * picked from `+ from:` (or from the chooser two people with one name
 * get) is searched by id while the `from:` still names them, so another
 * with the same name is never searched in their place.
 *
 * The page is keyed by workspace and by each opening, so nothing of one
 * workspace's search ever shows in another.
 */
export function SearchResultsPage({
  entry,
  channels,
  members,
  pages,
  onOpenDoc,
  initialQuery,
  notices,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  members: MembersController;
  pages: WorkspacePageController;
  /** Leaves the results for a doc found, open in Docs. */
  onOpenDoc: (docId: string) => void;
  /** The query the results opened with, as the box writes it. */
  initialQuery: string;
  notices: ReactNode;
}) {
  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const [query, setQuery] = useState<ParsedSearchQuery>(() => parseSearchQuery(initialQuery));
  const [queryRevision, setQueryRevision] = useState(0);
  const [controls, setControls] = useState<SearchControls>({
    tab: "messages",
    sort: "newest",
    fileType: "all",
  });
  const [pinnedAuthor, setPinnedAuthor] = useState<PinnedAuthor | null>(null);
  const now = useNow(60_000);

  const shown = channelsOf(channels, entry);
  const candidates = candidatesOf(channels, entry);
  const workspaceMembers = membersOf(members, entry);
  const known = useMemo(() => knownChannelsOf(shown), [shown]);

  // The people the window may message: loaded once, as the quick switcher does.
  const candidatesMissing =
    shown !== undefined && (candidates === null || candidates.status === "unreachable");
  const askedCandidates = useRef(false);
  useEffect(() => {
    if (candidatesMissing && !askedCandidates.current) {
      askedCandidates.current = true;
      void loadCandidates(channels, entry);
    }
  }, [candidatesMissing, channels, entry]);

  const namedChannels = useMemo((): ReadonlyArray<NamedChannel> => {
    const seen = new Set<string>();
    const named: Array<NamedChannel> = [];
    const add = (id: string, name: string) => {
      if (!seen.has(id)) {
        seen.add(id);
        named.push({ id, name });
      }
    };
    for (const channel of known) {
      add(channel.id, rowNameOf(channel, accountId));
    }
    for (const channel of shown?.browse?.channels ?? []) {
      add(channel.id, channel.name);
    }
    if (shown?.viewedChannel !== undefined && shown.viewedChannel !== null) {
      add(shown.viewedChannel.id, rowNameOf(shown.viewedChannel, accountId));
    }
    return named;
  }, [known, shown, accountId]);

  const people = useMemo((): ReadonlyArray<SearchPersonName> => {
    const byId = new Map<string, SearchPersonName>();
    for (const member of workspaceMembers?.members ?? []) {
      byId.set(member.userId, { userId: member.userId, name: member.name, email: member.email });
    }
    for (const person of candidates?.people ?? []) {
      if (!byId.has(person.userId)) {
        byId.set(person.userId, { userId: person.userId, name: person.name, email: person.email });
      }
    }
    for (const channel of known) {
      for (const person of channel.conversation?.people ?? []) {
        if (!byId.has(person.userId)) {
          byId.set(person.userId, { userId: person.userId, name: person.name, email: null });
        }
      }
    }
    return [...byId.values()];
  }, [workspaceMembers, candidates, known]);

  const publicChannels = usePublicChannelsForSearch(
    channels,
    entry,
    shown,
    query.inChannel,
    namedChannels,
  );
  const peopleLoading =
    workspaceMembers?.status === "loading" ||
    candidates?.status === "loading" ||
    (workspaceMembers === undefined && candidates === null);
  const channel = useMemo(
    () => resolveChannel(query.inChannel, namedChannels, publicChannels.load),
    [query.inChannel, namedChannels, publicChannels.load],
  );
  const person = useMemo(
    () => resolvePerson(query.fromPerson, people, accountId, peopleLoading, pinnedAuthor),
    [query.fromPerson, people, accountId, peopleLoading, pinnedAuthor],
  );
  const plan = useMemo(
    () => searchPlanOf(query, controls, channel, person),
    [query, controls, channel, person],
  );
  const searchTarget = useMemo(
    () => (plan.kind === "search" ? { key: plan.key, options: plan.options } : null),
    [plan],
  );
  const search = useWorkspaceSearch(accountId, workspaceId, searchTarget);

  /** Shows `next` at once, its free text in the box; a `from:` naming someone else drops the pin. */
  const runQuery = useCallback(
    (next: ParsedSearchQuery, remember: boolean) => {
      setQuery(next);
      setQueryRevision((revision) => revision + 1);
      const fromPerson = next.fromPerson;
      setPinnedAuthor((pinned) =>
        pinned !== null && fromPerson !== null && sameName(pinned.name, fromPerson) ? pinned : null,
      );
      const written = formatSearchQuery(next);
      if (remember && canSearchWorkspace(written)) {
        recordRecentSearch(accountId, workspaceId, written);
      }
    },
    [accountId, workspaceId],
  );
  const removeFilter = useCallback(
    (key: SearchFilterKey) => runQuery(withoutFilter(query, key), false),
    [query, runQuery],
  );
  /** Searches messages from `picked`, by id. */
  const pickAuthor = useCallback(
    (picked: SearchPersonName) => {
      runQuery({ ...query, fromPerson: picked.name }, false);
      setPinnedAuthor({ name: picked.name, userId: picked.userId });
    },
    [query, runQuery],
  );
  const submitDraft = useCallback(
    (draftText: string) => {
      const next = queryWithDraft(query, draftText);
      if (fitsSearch(next)) {
        runQuery(next, true);
      }
    },
    [query, runQuery],
  );
  const tokens = useMemo(() => filterTokensOf(query), [query]);
  const queryParts = useMemo(() => searchTextParts(query.text), [query.text]);
  const searchContext = useMemo(
    () => ({
      viewerId: accountId,
      parts: queryParts,
      now,
      people,
    }),
    [accountId, queryParts, now, people],
  );
  const onQuickChange = useCallback((next: ParsedSearchQuery) => runQuery(next, false), [runQuery]);

  /**
   * Escape anywhere on the page goes back to what the results covered,
   * unless a menu or a select open over it takes it first (those sit
   * outside the page, in a portal).
   */
  const onPageKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    ) {
      return;
    }
    event.preventDefault();
    pages.closeSearch();
  };

  const narrows = tabNarrows(controls.tab);
  return (
    <main
      aria-label="Search results"
      onKeyDown={onPageKeyDown}
      // `ph-no-capture`: never in session replay (`lib/analytics.ts`).
      className="ph-no-capture flex min-w-0 flex-1 flex-col bg-background"
    >
      <header className="flex shrink-0 flex-col gap-2 border-b px-6 pt-3 pb-2.5">
        <SearchQueryBar
          workspaceName={entry.workspace.name}
          queryText={query.text}
          queryRevision={queryRevision}
          tokens={tokens}
          onSubmit={submitDraft}
          onRemoveFilter={removeFilter}
          onClose={pages.closeSearch}
        />
        <QuickFilters
          query={query}
          channelNames={namedChannels}
          channelsLoading={publicChannels.menuLoading}
          people={people}
          viewerId={accountId}
          onChange={onQuickChange}
          onPickAuthor={pickAuthor}
          onOpenChannels={publicChannels.loadForMenu}
          takesHas={tabTakesHas(controls.tab)}
        />
      </header>
      <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">{notices}</div>
      <Tabs<SearchTab>
        value={controls.tab}
        onValueChange={(value) => {
          if (value !== null) setControls((previous) => ({ ...previous, tab: value }));
        }}
        className="min-h-0 flex-1 gap-0"
      >
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b px-6 pt-1.5 pb-1.5">
          <TabsList aria-label="Results" className="flex-1">
            {searchTabs.map((tab) => (
              <TabsTrigger key={tab} value={tab}>
                {searchTabLabels[tab]}
              </TabsTrigger>
            ))}
          </TabsList>
          {narrows ? (
            <ChoiceSelect<SearchSort>
              label="Sort"
              value={controls.sort}
              choices={searchSorts}
              labels={sortLabels}
              onChange={(sort) => setControls((previous) => ({ ...previous, sort }))}
            />
          ) : null}
          {controls.tab === "files" ? (
            <ChoiceSelect<SearchFileType>
              label="Type"
              value={controls.fileType}
              choices={searchFileTypes}
              labels={fileTypeLabels}
              onChange={(fileType) => setControls((previous) => ({ ...previous, fileType }))}
            />
          ) : null}
        </div>
        {searchTabs.map((tab) => (
          <TabsContent
            key={tab}
            value={tab}
            className="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-none focus-visible:-outline-offset-2"
          >
            {tab === controls.tab ? (
              <SearchResultsBody
                entry={entry}
                pages={pages}
                known={known}
                messageable={candidates}
                query={query}
                controls={controls}
                plan={plan}
                search={search}
                onOpenDoc={onOpenDoc}
                context={searchContext}
                onRemoveFilter={removeFilter}
                onRetryChannels={publicChannels.retry}
                onPickAuthor={pickAuthor}
                onResetType={() => setControls((previous) => ({ ...previous, fileType: "all" }))}
                onSearchMessages={() =>
                  setControls((previous) => ({ ...previous, tab: "messages" }))
                }
              />
            ) : null}
          </TabsContent>
        ))}
      </Tabs>
    </main>
  );
}

/** "Sort: Newest ▾", "Type: All files ▾". */
function ChoiceSelect<T extends string>({
  label,
  value,
  choices,
  labels,
  onChange,
}: {
  label: string;
  value: T;
  choices: ReadonlyArray<T>;
  labels: Readonly<Record<T, string>>;
  onChange: (value: T) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(chosen) => {
        const match = choices.find((choice) => choice === chosen);
        if (match !== undefined) onChange(match);
      }}
    >
      <SelectTrigger size="sm" aria-label={label} className="text-xs/4">
        <span className="text-muted-foreground">{label}:</span>
        <SelectValue>{labels[value]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice} value={choice}>
            {labels[choice]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const quickClass =
  "h-6 gap-1 rounded-[5px] border border-dashed border-border bg-background px-2 font-mono text-[11px]/[14px] text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-3";

/**
 * The search input and removable filter tokens, owning the uncommitted `draft`
 * state locally so typing never re-renders the results list or filter menus.
 */
function SearchQueryBar({
  workspaceName,
  queryText,
  queryRevision,
  tokens,
  onSubmit,
  onRemoveFilter,
  onClose,
}: {
  workspaceName: string;
  queryText: string;
  queryRevision: number;
  tokens: ReadonlyArray<{ readonly key: SearchFilterKey; readonly label: string }>;
  onSubmit: (draft: string) => void;
  onRemoveFilter: (key: SearchFilterKey) => void;
  onClose: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(queryText);
  const [syncedRevision, setSyncedRevision] = useState(queryRevision);
  if (syncedRevision !== queryRevision) {
    setSyncedRevision(queryRevision);
    setDraft(queryText);
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      onSubmit(draft);
      return;
    }
    const last = tokens.at(-1);
    if (
      event.key === "Backspace" &&
      last !== undefined &&
      event.currentTarget.selectionStart === 0 &&
      event.currentTarget.selectionEnd === 0
    ) {
      event.preventDefault();
      onRemoveFilter(last.key);
    }
  };
  return (
    <div className="flex items-center gap-2">
      <div
        // A click on the bar's empty part types into the box.
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault();
            input.current?.focus();
          }
        }}
        className="flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-md border border-input bg-background px-2.5 py-1 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50"
      >
        <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        {tokens.map((token) => (
          <span
            key={token.key}
            data-search-token={token.key}
            className="flex h-6 max-w-60 items-center gap-1 rounded-[5px] border border-border bg-muted pr-0.5 pl-2 font-mono text-[11px]/[14px] text-foreground"
          >
            <span className="truncate">{token.label}</span>
            <button
              type="button"
              aria-label={`Remove ${token.label}`}
              onClick={() => onRemoveFilter(token.key)}
              className="flex size-5 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          </span>
        ))}
        <input
          ref={input}
          type="search"
          aria-label="Search messages and files"
          placeholder={tokens.length === 0 ? `Search ${workspaceName}` : "Add words"}
          value={draft}
          maxLength={searchMaxQueryLength}
          // Typing starts at once.
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          className="h-7 min-w-24 flex-1 bg-transparent text-sm/5 outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        />
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Close search"
        onClick={onClose}
        className="text-muted-foreground"
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

/**
 * `+ in:`, `+ from:`, `+ has:file`, `+ has:link` (the last two only on a
 * tab that takes them): each adds its filter, or picks its name.
 */
const QuickFilters = memo(function QuickFilters({
  query,
  channelNames,
  channelsLoading,
  people,
  viewerId,
  onChange,
  onPickAuthor,
  onOpenChannels,
  takesHas,
}: {
  query: ParsedSearchQuery;
  channelNames: ReadonlyArray<NamedChannel>;
  /** The public channels are loading, to join the list. */
  channelsLoading: boolean;
  people: ReadonlyArray<SearchPersonName>;
  viewerId: string;
  onChange: (next: ParsedSearchQuery) => void;
  /** Someone picked from `+ from:`, searched by id. */
  onPickAuthor: (person: SearchPersonName) => void;
  /** `+ in:` opened: the public channels load if they are not there yet. */
  onOpenChannels: () => void;
  /** Whether the tab shown takes `has:file` and `has:link` (not Docs). */
  takesHas: boolean;
}) {
  const others = useMemo(
    () =>
      people
        .filter((person) => person.userId !== viewerId)
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    [people, viewerId],
  );
  return (
    <div role="group" aria-label="Add a filter" className="flex flex-wrap items-center gap-1.5">
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) onOpenChannels();
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" className={quickClass} aria-label="Add in: filter">
              <PlusIcon aria-hidden="true" />
              in:
            </Button>
          }
        />
        <DropdownMenuContent
          aria-label="Search in"
          align="start"
          className="max-h-72 w-60 overflow-y-auto"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>Search in</DropdownMenuLabel>
            {channelNames.length === 0 && !channelsLoading ? (
              <DropdownMenuItem disabled>No channels yet.</DropdownMenuItem>
            ) : (
              channelNames.map((named) => (
                <DropdownMenuItem
                  key={named.id}
                  label={named.name}
                  onSelect={() => onChange({ ...query, inChannel: named.name })}
                >
                  <span className="min-w-0 flex-1 truncate">{named.name}</span>
                </DropdownMenuItem>
              ))
            )}
            {channelsLoading ? (
              <DropdownMenuItem disabled>Loading public channels…</DropdownMenuItem>
            ) : null}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" className={quickClass} aria-label="Add from: filter">
              <PlusIcon aria-hidden="true" />
              from:
            </Button>
          }
        />
        <DropdownMenuContent
          aria-label="Search from"
          align="start"
          className="max-h-72 w-60 overflow-y-auto"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>From</DropdownMenuLabel>
            <DropdownMenuItem label="Me" onSelect={() => onChange({ ...query, fromPerson: "me" })}>
              Me
            </DropdownMenuItem>
            {others.map((person) => {
              // Two people with one name: their emails tell them apart.
              const detail = personDetailOf(person, others);
              return (
                <DropdownMenuItem
                  key={person.userId}
                  label={detail === null ? person.name : `${person.name} ${detail}`}
                  onSelect={() => onPickAuthor(person)}
                >
                  <span className="min-w-0 flex-1 truncate">{person.name}</span>
                  {detail === null ? null : (
                    <span className="max-w-32 shrink-0 truncate text-xs/4 text-muted-foreground">
                      {detail}
                    </span>
                  )}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {takesHas ? (
        <>
          <ToggleFilter
            label="has:file"
            on={query.hasFile}
            onToggle={() => onChange({ ...query, hasFile: !query.hasFile })}
          />
          <ToggleFilter
            label="has:link"
            on={query.hasLink}
            onToggle={() => onChange({ ...query, hasLink: !query.hasLink })}
          />
        </>
      ) : null}
    </div>
  );
});

function ToggleFilter({
  label,
  on,
  onToggle,
}: {
  label: string;
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      variant="ghost"
      aria-pressed={on}
      onClick={onToggle}
      className={`${quickClass} aria-pressed:border-solid aria-pressed:bg-muted aria-pressed:text-foreground`}
    >
      {on ? null : <PlusIcon aria-hidden="true" />}
      {label}
    </Button>
  );
}
