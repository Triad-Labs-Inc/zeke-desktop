import { highlightSegments, searchMaxQueryLength, searchTextParts } from "@zeke/shared/searchQuery";
import {
  ChevronDownIcon,
  FileIcon,
  LinkIcon,
  PinIcon,
  SearchIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from "react";
import { type FindScope, scopeLabel } from "../lib/inChannelFind.ts";
import { plainExcerpt } from "../lib/mentions.ts";
import { dayAndTime, deletedAccountName } from "../lib/messageGroups.ts";
import type { ChannelSearchHit, ChannelSearchResults, FromPerson } from "../lib/channelSearch.ts";
import type { useChannelSearch } from "../lib/useChannelSearch.ts";
import { useNow } from "../lib/useNow.ts";
import { cn } from "../lib/utils.ts";
import { Highlighted } from "./highlighted-text.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SideDrawer } from "./side-drawer.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/** The words of the sort choice. */
const sortLabels = { newest: "Newest", relevant: "Best match" } as const;

/** "3 results", "1 result", "No results". */
export const resultsWords = (count: number, more: boolean) =>
  count === 0
    ? "No results"
    : `${count}${more ? "+" : ""} ${count === 1 && !more ? "result" : "results"}`;

/** A filter pill: a toggle, filled while on. */
function FilterPill({
  label,
  icon,
  pressed,
  onPressedChange,
}: {
  label: string;
  icon: ReactNode;
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={() => onPressedChange(!pressed)}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs/4 focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-3.5",
        pressed
          ? "border-clay/40 bg-clay/12 font-medium text-foreground"
          : "border-border bg-background text-muted-foreground hover:text-foreground",
      )}
    >
      {icon}
      {label}
    </button>
  );
}

/**
 * The From filter: a pill that lists the people to keep, and once one is
 * picked a clay chip "from:@Name" with its own ×.
 */
function FromFilter({
  people,
  from,
  onFrom,
}: {
  people: ReadonlyArray<FromPerson>;
  from: FromPerson | null;
  onFrom: (from: FromPerson | null) => void;
}) {
  if (from !== null) {
    return (
      <span
        data-from-chip=""
        className="flex h-7 shrink-0 items-center gap-1 rounded-full border border-clay/40 bg-clay/12 pr-1 pl-2.5 font-mono text-[11px] text-foreground"
      >
        from:@{from.name}
        <button
          type="button"
          aria-label={`Stop keeping only messages from ${from.name}`}
          onClick={() => onFrom(null)}
          className="flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <XIcon aria-hidden="true" className="size-3" />
        </button>
      </span>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-border bg-background px-2.5 text-xs/4 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-3.5"
          />
        }
      >
        <UserRoundIcon aria-hidden="true" />
        From
        <ChevronDownIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" size="sm" className="max-h-72 w-56">
        {people.length === 0 ? (
          <DropdownMenuItem disabled>Nobody to pick yet</DropdownMenuItem>
        ) : (
          people.map((person) => (
            <DropdownMenuItem
              key={person.userId}
              label={person.name}
              onSelect={() => onFrom(person)}
            >
              <InitialAvatar userId={person.userId} name={person.name} size="xs" />
              <span className="truncate">{person.name}</span>
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One result: who and when, the words found marked, and its chips. */
function HitCard({
  hit,
  parts,
  people,
  selected,
  active,
  now,
  onJump,
}: {
  hit: ChannelSearchHit;
  now: Date;
  parts: ReturnType<typeof searchTextParts>;
  people: ReadonlyArray<FromPerson>;
  selected: boolean;
  active: boolean;
  onJump: () => void;
}) {
  const name =
    hit.author?.name ??
    (hit.slackAuthor === null ? deletedAccountName : (hit.slackAuthor.name ?? "Someone"));
  const excerpt = plainExcerpt(hit.excerpt, people);
  const inThread = hit.parentMessageId !== null || hit.replyCount > 0;
  return (
    <li>
      <button
        type="button"
        data-search-hit=""
        data-active={active ? "" : undefined}
        aria-current={selected ? "true" : undefined}
        onClick={onJump}
        className={cn(
          "flex w-full flex-col gap-1.5 rounded-[10px] border bg-background px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-ring",
          selected ? "border-clay/40 bg-message-hover" : "border-border hover:bg-message-hover",
          active && !selected && "border-foreground/30",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <InitialAvatar userId={hit.author?.userId ?? null} name={name} size="xs" />
          <span className="truncate text-[13px]/[18px] font-semibold">{name}</span>
          <time dateTime={hit.createdAt} className="shrink-0 text-xs/4 text-muted-foreground">
            {dayAndTime(hit.createdAt, now)}
          </time>
        </span>
        {excerpt === "" ? null : (
          <span className="text-[13px]/[18px] break-words whitespace-pre-wrap">
            {hit.excerptCutBefore ? "…" : null}
            <Highlighted
              segments={highlightSegments(excerpt, parts)}
              markClassName="bg-transparent font-semibold text-clay"
            />
            {hit.excerptCut ? "…" : null}
          </span>
        )}
        {inThread || hit.isPinned === true || hit.fileCount > 0 || hit.hasLink ? (
          <span className="flex flex-wrap items-center gap-1.5 text-[11px]/4 text-muted-foreground">
            {hit.parentMessageId !== null ? (
              <span className="rounded-full bg-muted px-2 py-0.5">In a thread</span>
            ) : hit.replyCount > 0 ? (
              <span className="rounded-full bg-muted px-2 py-0.5">
                In a thread · {hit.replyCount} {hit.replyCount === 1 ? "reply" : "replies"}
              </span>
            ) : null}
            {hit.isPinned === true ? (
              <span className="flex items-center gap-1 rounded-full bg-muted px-2 py-0.5">
                <PinIcon aria-hidden="true" className="size-3" />
                Pinned
              </span>
            ) : null}
            {hit.fileCount > 0 ? (
              <span className="rounded-full bg-muted px-2 py-0.5">
                {hit.fileCount === 1 ? "1 file" : `${hit.fileCount} files`}
              </span>
            ) : null}
            {hit.hasLink ? <span className="rounded-full bg-muted px-2 py-0.5">Link</span> : null}
          </span>
        ) : null}
      </button>
    </li>
  );
}

/** The results, or why there are none. */
function ResultsBody({
  results,
  children,
}: {
  results: ChannelSearchResults;
  children: ReactNode;
}) {
  if (results.status === "idle") {
    return (
      <p className="px-1 py-6 text-center text-[13px]/5 text-muted-foreground">
        Search every message here, as far back as it keeps them.
      </p>
    );
  }
  if (results.status === "loading") {
    return (
      <p role="status" className="px-1 py-6 text-center text-[13px]/5 text-muted-foreground">
        Searching…
      </p>
    );
  }
  if (results.status === "error") {
    return (
      <p role="alert" className="px-1 py-6 text-center text-[13px]/5 text-muted-foreground">
        {results.message}
      </p>
    );
  }
  return results.hits.length === 0 ? (
    <p className="px-1 py-6 text-center text-[13px]/5 text-muted-foreground">
      Nothing matches here. Try other words, or search the whole workspace.
    </p>
  ) : (
    <ol aria-label="Results" className="flex flex-col gap-2">
      {children}
    </ol>
  );
}

/**
 * Search inside the channel on screen (⌘F, or the header's Search): the
 * box scoped to the channel (`in:#design`), the From, Has file, Has link
 * and Pinned filters, the count and the order, then the results as cards.
 * A result (a click, or ↑ ↓ and Enter) brings its message into view in the
 * main list (a reply: its thread's message), marked, and stays selected;
 * "Search all workspace" hands the words to the workspace's search.
 */
export function ChannelSearchDrawer({
  id,
  scope,
  search,
  people,
  viewedId,
  onJump,
  onSearchWorkspace,
  onClose,
  focusWhenClosed,
}: {
  id: string;
  scope: FindScope;
  search: ReturnType<typeof useChannelSearch>;
  /** Who the From filter lists, and the names of mention tokens. */
  people: ReadonlyArray<FromPerson>;
  /** The message last jumped to, shown selected. */
  viewedId: string | null;
  onJump: (hit: ChannelSearchHit) => void;
  onSearchWorkspace: () => void;
  onClose: () => void;
  focusWhenClosed: () => HTMLElement | null;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [active, setActive] = useState(0);
  const now = new Date(useNow(60_000));
  const where = scope.isConversation ? scope.name : `#${scope.name}`;
  const parts = useMemo(() => searchTextParts(search.query), [search.query]);
  const hits = search.results.status === "loaded" ? search.results.hits : [];
  const activeIndex = Math.min(active, Math.max(0, hits.length - 1));
  const { filters, setFilters } = search;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (hits.length > 0) {
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((activeIndex + step + hits.length) % hits.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const hit = hits[activeIndex];
      if (hit !== undefined) {
        onJump(hit);
      }
      return;
    }
    if (event.key === "Escape" && search.text !== "") {
      // The box first: the next Escape closes the drawer.
      event.preventDefault();
      search.setText("");
    }
  };

  return (
    <SideDrawer
      id={id}
      title="Search"
      place={where}
      hint="⌘F"
      closeLabel="Close search"
      onClose={onClose}
      focusWhenClosed={focusWhenClosed}
      focusOnOpen={() => input.current}
      dataAttribute="channel-search"
    >
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-border bg-sidebar px-4 py-3">
        <div
          role="search"
          className="flex h-9 items-center gap-2 rounded-md border border-border bg-background px-2 focus-within:border-foreground"
        >
          <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span
            data-find-scope=""
            className="flex h-6 max-w-40 shrink-0 items-center truncate rounded-[5px] border border-border bg-muted px-1.5 font-mono text-[11px]/[14px] text-muted-foreground"
          >
            {scopeLabel(scope)}
          </span>
          <input
            ref={input}
            type="search"
            aria-label={`Search in ${where}`}
            placeholder="Search messages…"
            value={search.text}
            maxLength={searchMaxQueryLength}
            onChange={(event) => {
              setActive(0);
              search.setText(event.target.value);
            }}
            onKeyDown={onKeyDown}
            className="h-7 min-w-0 flex-1 bg-transparent text-sm/5 outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
          />
          {search.text === "" ? null : (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                search.setText("");
                input.current?.focus();
              }}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
        <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-1.5">
          <FromFilter
            people={people}
            from={filters.from}
            onFrom={(from) => setFilters({ ...filters, from })}
          />
          <FilterPill
            label="Has file"
            icon={<FileIcon aria-hidden="true" />}
            pressed={filters.hasFile}
            onPressedChange={(hasFile) => setFilters({ ...filters, hasFile })}
          />
          <FilterPill
            label="Has link"
            icon={<LinkIcon aria-hidden="true" />}
            pressed={filters.hasLink}
            onPressedChange={(hasLink) => setFilters({ ...filters, hasLink })}
          />
          <FilterPill
            label="Pinned"
            icon={<PinIcon aria-hidden="true" />}
            pressed={filters.pinned}
            onPressedChange={(pinned) => setFilters({ ...filters, pinned })}
          />
        </div>
        <div className="flex items-center gap-2 text-xs/4 text-muted-foreground">
          <span role="status" className="min-w-0 flex-1">
            {search.results.status === "loaded"
              ? resultsWords(search.results.hits.length, search.results.more)
              : null}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="md"
                  aria-label={`Sort: ${sortLabels[search.sort]}`}
                  className="h-6 px-1.5 text-xs/4 text-muted-foreground"
                />
              }
            >
              {sortLabels[search.sort]}
              <ChevronDownIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent size="sm" className="w-40">
              <DropdownMenuRadioGroup
                value={search.sort}
                onValueChange={(next) => {
                  if (next === "newest" || next === "relevant") {
                    search.setSort(next);
                  }
                }}
              >
                <DropdownMenuRadioItem value="newest" closeOnSelect>
                  Newest
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="relevant" closeOnSelect>
                  Best match
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <ResultsBody results={search.results}>
          {hits.map((hit, index) => (
            <HitCard
              key={hit.messageId}
              hit={hit}
              parts={parts}
              people={people}
              selected={hit.messageId === viewedId || hit.parentMessageId === viewedId}
              active={index === activeIndex}
              now={now}
              onJump={() => {
                setActive(index);
                onJump(hit);
              }}
            />
          ))}
        </ResultsBody>
        {search.results.status === "loaded" && search.results.loadMoreError !== null ? (
          <p role="alert" className="mt-2 text-center text-xs/4 text-muted-foreground">
            {search.results.loadMoreError}
          </p>
        ) : null}
        {search.results.status === "loaded" && search.results.nextCursor !== null ? (
          <div className="mt-3 flex justify-center">
            <Button
              variant="ghost"
              size="md"
              disabled={search.results.loadingMore}
              onClick={search.loadMore}
            >
              {search.results.loadingMore ? "Loading more…" : "Show more"}
            </Button>
          </div>
        ) : null}
      </div>
      <footer className="flex h-10 shrink-0 items-center gap-2 border-t border-border bg-background px-4 text-xs/4 text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">↑ ↓ Step matches · Enter to jump</span>
        <Button
          variant="ghost"
          size="md"
          onClick={onSearchWorkspace}
          className="h-7 shrink-0 px-1.5 text-xs/4 text-muted-foreground"
        >
          Search all workspace
          <span aria-hidden="true">↗</span>
        </Button>
      </footer>
    </SideDrawer>
  );
}
