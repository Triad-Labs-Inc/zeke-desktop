import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  type LucideIcon,
  SearchIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { type CreatableDocKind, creatableDocKinds } from "../../desktopDocKinds.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { docKindOf, editedWhen, type HomeSort, kindLabel } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useNarrowSidebar } from "../lib/useNarrowWindow.ts";
import { useNow } from "../lib/useNow.ts";
import { cn } from "../lib/utils.ts";
import { KindTile, SpaceIcon } from "./doc-kind-mark.tsx";
import { DocsSidebarToggle } from "./docs-sidebar-toggle.tsx";
import { HereNowBadge } from "./here-now-badge.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs.tsx";
import { UnsentMark } from "./unsent-mark.tsx";

/**
 * What every home is made of (boards A2, F31b, 14, 16, 18): the page bar
 * and column, the header, the tabs with sort, search and New, and the flat
 * list. A Space's home (`space-home.tsx`), Personal's (`personal-home.tsx`)
 * and Shared with me (`shared-with-me.tsx`) each fill them their own way.
 *
 * Below 760 pixels of column, and in a window under 1,100 px, where the
 * Spaces sidebar folds away and the column is wider again (F31b;
 * `data-narrow`), each row becomes two lines and Sort folds away. The arrow
 * keys move between the rows, Enter opens one.
 */

/**
 * The page bar (the Spaces sidebar's toggle in a narrow window, Spaces ›
 * name, then `actions`) and the 960 column under it.
 */
export function HomeFrame({
  name,
  docs,
  actions = null,
  children,
}: {
  name: string;
  docs: DocsController;
  /** At the bar's right end: a Space's faces, Members and ⋯. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  const narrow = useNarrowSidebar();
  return (
    <main
      aria-label={name === "" ? "Space" : name}
      // A window under 1,100 px lays the page out as a column under 760 px does.
      data-narrow={narrow ? "" : undefined}
      className="group/space @container flex min-w-0 flex-1 flex-col overflow-y-auto bg-background"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 px-4 @max-[760px]:px-3.5 group-data-[narrow]/space:px-3.5">
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-sm">
          <DocsSidebarToggle />
          <button
            type="button"
            onClick={() => docs.showSpaces({ kind: "overview" })}
            className="flex shrink-0 items-center gap-2 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <SpaceIcon className="size-[15px] @max-[760px]:hidden group-data-[narrow]/space:hidden" />
            Spaces
          </button>
          <ChevronRightIcon
            aria-hidden="true"
            strokeWidth={2.4}
            className="size-3 shrink-0 text-muted-foreground"
          />
          <span aria-current="page" className="truncate font-semibold text-foreground">
            {name}
          </span>
        </nav>
        {actions}
      </div>
      <div className="flex justify-center px-10 pt-7 pb-10 @max-[760px]:px-7 group-data-[narrow]/space:px-7 @max-[760px]:pt-[18px] group-data-[narrow]/space:pt-[18px]">
        <div className="flex w-full max-w-[960px] flex-col">{children}</div>
      </div>
    </main>
  );
}

/** A home's mark (52, wide only), name, description and access line. */
export function HomeHeader({
  mark,
  name,
  description,
  access,
}: {
  mark: ReactNode;
  name: string;
  description: string | null;
  /** Who can open it, with its icon; `null` for none. */
  access: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-2.5 pb-6 @max-[760px]:gap-1.5 group-data-[narrow]/space:gap-1.5 @max-[760px]:pb-[18px] group-data-[narrow]/space:pb-[18px]">
      <span className="flex @max-[760px]:hidden group-data-[narrow]/space:hidden">{mark}</span>
      <h1
        tabIndex={-1}
        className="font-display text-display font-bold tracking-[-0.02em] text-foreground outline-hidden @max-[760px]:text-3xl group-data-[narrow]/space:text-3xl"
      >
        {name}
      </h1>
      {description === null ? null : (
        <p className="text-message text-muted-foreground @max-[760px]:text-sm group-data-[narrow]/space:text-sm">
          {description}
        </p>
      )}
      {access === null ? null : (
        <p className="flex items-center gap-2 pt-0.5 text-detail text-muted-foreground">{access}</p>
      )}
    </header>
  );
}

/** The 52 tile a home without a face of its own shows its icon on. */
export function HomeTile({ children }: { children: ReactNode }) {
  return (
    <span className="flex size-[52px] items-center justify-center rounded-lg bg-muted text-foreground">
      {children}
    </span>
  );
}

/** Why a home's documents could not be read, with Try again; nothing for `null`. */
export function HomeLoadError({
  error,
  onTryAgain,
}: {
  error: string | null;
  onTryAgain: () => void;
}) {
  if (error === null) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 pb-3 text-detail">
      <p className="text-muted-foreground">{error}</p>
      <Button variant="link" size="inline" onClick={onTryAgain}>
        Try again
      </Button>
    </div>
  );
}

/**
 * A home's tab, sort and search, as the person set them; they start over
 * with the page. A tab that leaves `tabs` (Whiteboards, with the last one)
 * gives way to `firstTab`, which is always among them.
 */
export function useHomeFilters<Tab extends string>(
  firstTab: Tab,
  tabs: ReadonlyArray<{ readonly tab: Tab }>,
) {
  const [chosen, setTab] = useState(firstTab);
  const tab = tabs.some((each) => each.tab === chosen) ? chosen : firstTab;
  if (tab !== chosen) {
    setTab(tab);
  }
  /** The selected tab's button, for a row that leaves the list to give the focus to. */
  const selectedTab = useRef<HTMLButtonElement>(null);
  const [sort, setSort] = useState<HomeSort>("edited");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  return { tab, setTab, selectedTab, sort, setSort, query, setQuery, searching, setSearching };
}

type HomeFilters<Tab extends string> = ReturnType<typeof useHomeFilters<Tab>>;

/** A home's tabs with their counts, then Sort (wide only), search and `action` (New). */
export function HomeToolbar<Tab extends string>({
  tabs,
  tabsLabel,
  filters,
  editedLabel = "Last edited",
  searchLabel,
  action = null,
}: {
  tabs: ReadonlyArray<{ readonly tab: Tab; readonly label: string; readonly count: number }>;
  tabsLabel: string;
  filters: HomeFilters<Tab>;
  /** What the newest-edit-first order is called here. */
  editedLabel?: string;
  searchLabel: string;
  action?: ReactNode;
}) {
  const { tab, setTab, selectedTab, sort, setSort, query, setQuery, searching, setSearching } =
    filters;
  return (
    <div className="flex items-end justify-between gap-3 border-b border-border">
      <Tabs<Tab>
        // Afresh when a tab comes or goes: ui-sdk's one tab stop would go with the tab that had it.
        key={tabs.map((each) => each.tab).join(" ")}
        value={tab}
        onValueChange={(value) => {
          if (value !== null) setTab(value);
        }}
      >
        <TabsList aria-label={tabsLabel} className="-mb-px">
          {tabs.map(({ tab: each, label, count }) => (
            <TabsTrigger
              key={each}
              ref={each === tab ? selectedTab : undefined}
              value={each}
              className="h-9"
            >
              {label} {count}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="flex items-center gap-3.5 pb-1.5">
        {searching ? (
          <SearchInput
            label={searchLabel}
            autoFocus
            value={query}
            onValueChange={setQuery}
            onClear={() => {
              setQuery("");
              setSearching(false);
            }}
            className="w-48"
          />
        ) : null}
        <span className="contents @max-[760px]:hidden group-data-[narrow]/space:hidden">
          <SortMenu sort={sort} editedLabel={editedLabel} onSort={setSort} />
        </span>
        {searching ? null : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={searchLabel}
            className="text-muted-foreground"
            onClick={() => setSearching(true)}
          >
            <SearchIcon aria-hidden="true" className="size-4" />
          </Button>
        )}
        {action}
      </div>
    </div>
  );
}

const homeSorts: ReadonlyArray<HomeSort> = ["edited", "name"];

/** Sort: Last edited ▾, its menu the orders the list can take. */
function SortMenu({
  sort,
  editedLabel,
  onSort,
}: {
  sort: HomeSort;
  editedLabel: string;
  onSort: (sort: HomeSort) => void;
}) {
  const labels: Readonly<Record<HomeSort, string>> = { edited: editedLabel, name: "Name" };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="rounded-sm text-sm whitespace-nowrap text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          />
        }
      >
        Sort: {labels[sort]}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuRadioGroup<HomeSort>
          value={sort}
          onValueChange={(value) => {
            onSort(value);
          }}
        >
          {homeSorts.map((each) => (
            <DropdownMenuRadioItem key={each} value={each} closeOnSelect>
              {labels[each]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const kindLines: Readonly<Record<CreatableDocKind, string>> = {
  doc: "Writing, notes, plans",
  slides: "A deck to present",
  sheets: "Numbers, tables, charts",
  whiteboard: "Loose ideas, sketches",
};

/** New's menu is this wide wherever it opens. */
export const newMenuClass = "w-[260px] p-1.5";

/** New ▾ and its menu (board A2): {@link NewMenuItems} or {@link PersonalNewItems}. */
export function NewMenu({ creating, children }: { creating: boolean; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button disabled={creating} />}>
        New
        <ChevronDownIcon aria-hidden="true" strokeWidth={2.6} className="size-3!" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={newMenuClass}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What New offers: each kind of document, then `children` under a separator. */
export function NewMenuItems({
  onNew,
  children,
}: {
  onNew: (kind: CreatableDocKind) => void;
  /** What else New offers here ({@link NewMenuAction}). */
  children: ReactNode;
}) {
  return (
    <>
      {creatableDocKinds.map((kind) => (
        <DropdownMenuItem
          key={kind}
          label={kindLabel(kind)}
          onSelect={() => onNew(kind)}
          className="gap-2.5 p-2"
        >
          <KindTile kind={kind} />
          <span className="flex flex-col">
            <span className="text-sm font-medium text-foreground">{kindLabel(kind)}</span>
            <span className="text-xs text-muted-foreground">{kindLines[kind]}</span>
          </span>
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator className="my-1" />
      {children}
    </>
  );
}

/** What New offers in Personal and at the sidebar's foot (board 9): the kinds, a folder, a Space. */
export function PersonalNewItems({
  onNew,
  onNewFolder,
  onNewSpace,
}: {
  onNew: (kind: CreatableDocKind) => void;
  onNewFolder: () => void;
  onNewSpace: () => void;
}) {
  return (
    <NewMenuItems onNew={onNew}>
      <NewMenuAction icon={FolderPlusIcon} label="New folder" onSelect={onNewFolder} />
      <NewMenuAction icon={SpaceIcon} label="New Space" onSelect={onNewSpace} />
    </NewMenuItems>
  );
}

/** One of New's other actions: an icon under the kind tiles, and its words. */
export function NewMenuAction({
  icon: Icon,
  label,
  onSelect,
}: {
  icon: LucideIcon | typeof SpaceIcon;
  label: string;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem label={label} onSelect={onSelect} className="gap-2.5 p-2">
      <span className="flex w-6 shrink-0 justify-center">
        <Icon aria-hidden="true" strokeWidth={2.2} className="size-3.5 text-muted-foreground" />
      </span>
      <span className="text-sm font-medium text-foreground">{label}</span>
    </DropdownMenuItem>
  );
}

/**
 * A home's third column, which each home fills its own way: who made the
 * latest edit in a Space, whom a doc is shared with in Personal, who it
 * came from on Shared with me.
 */
export interface HomeColumn {
  readonly heading: string;
  /** The cell of a wide row. */
  readonly cell: (doc: DocEncoded) => ReactNode;
  /** The same in a narrow row's second line; `null` leaves it out. */
  readonly words: (doc: DocEncoded) => string | null;
  /**
   * A button of its own over the cell, as a row is one button already; at
   * the row's right end when narrow. `null` for a doc without one.
   */
  readonly control?: (doc: DocEncoded) => ReactNode;
}

/** A person in a home's third column: their face, then `children`. */
export function PersonCell({
  userId,
  name,
  children,
}: {
  userId: string;
  name: string;
  children: ReactNode;
}) {
  return (
    <>
      <span aria-hidden="true" className="contents">
        <InitialAvatar userId={userId} name={name} size="xs" />
      </span>
      <span className="truncate text-sm text-foreground">{children}</span>
    </>
  );
}

/**
 * The list: a header row of columns (wide only), then one row per
 * document, each a button that opens it; the arrow keys move between
 * them, Home and End to the first and last.
 */
export function HomeRows({
  rows,
  column,
  unsentDocIds,
  hereNowOf,
  onOpen,
  query,
}: {
  rows: ReadonlyArray<DocEncoded>;
  column: HomeColumn;
  /** The docs with edits made here that have not reached the server yet. */
  unsentDocIds: ReadonlyArray<string>;
  /** How many people have a doc open now ("here now"). */
  hereNowOf: (doc: DocEncoded) => number;
  onOpen: (docId: string) => void;
  /** The search box's words, for the line that says nothing matches. */
  query: string;
}) {
  const list = useRef<HTMLUListElement>(null);
  const now = useNow(60_000);
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-row]") ?? [])];
    const focused = document.activeElement;
    const at = focused instanceof HTMLButtonElement ? buttons.indexOf(focused) : -1;
    // Keys pressed in a row's Share menu, or on its button, come here too: they are not the list's.
    const next = at === -1 ? null : nextRowOf(event.key, at, buttons.length);
    if (next !== null) {
      event.preventDefault();
      buttons[next]?.focus();
    }
  };
  return (
    <div className="flex flex-col">
      <div
        aria-hidden="true"
        className="flex h-9 items-center border-b border-border text-detail text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden"
      >
        <span className="flex-1 pl-2">Name</span>
        <span className="w-[110px] shrink-0">Kind</span>
        <span className="w-[200px] shrink-0">{column.heading}</span>
        <span className="w-[110px] shrink-0">Edited</span>
      </div>
      {rows.length === 0 ? (
        <p className="py-6 text-sm text-muted-foreground">
          {query.trim() === ""
            ? "Nothing of this kind here yet."
            : `No documents match “${query.trim()}”.`}
        </p>
      ) : (
        <ul ref={list} aria-label="Documents" onKeyDown={onKeyDown} className="flex flex-col">
          {rows.map((doc) => (
            <HomeRow
              key={doc.id}
              doc={doc}
              column={column}
              now={now}
              unsent={unsentDocIds.includes(doc.id)}
              hereNow={hereNowOf(doc)}
              onOpen={() => onOpen(doc.id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** The row the arrow, Home and End keys move to from row `at` of `count`, or `null`. */
function nextRowOf(key: string, at: number, count: number): number | null {
  switch (key) {
    case "ArrowDown":
      return Math.min(at + 1, count - 1);
    case "ArrowUp":
      return Math.max(at - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

function HomeRow({
  doc,
  column,
  now,
  unsent,
  hereNow,
  onOpen,
}: {
  doc: DocEncoded;
  column: HomeColumn;
  now: number;
  unsent: boolean;
  hereNow: number;
  onOpen: () => void;
}) {
  const kind = docKindOf(doc);
  const control = column.control?.(doc) ?? null;
  const when = editedWhen(doc.editedAt, new Date(now));
  return (
    <li className="relative border-b border-border">
      <button
        type="button"
        data-row=""
        onClick={onOpen}
        className={cn(
          "flex h-11 w-full items-center text-left hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @max-[760px]:h-14 group-data-[narrow]/space:h-14 @max-[760px]:gap-3 group-data-[narrow]/space:gap-3",
          control !== null && "@max-[760px]:pr-10 group-data-[narrow]/space:pr-10",
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5 pl-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          <KindTile kind={kind} />
          <span className="truncate text-sm font-medium text-foreground">
            {docTitleOf(doc.title)}
          </span>
          <HereNowBadge count={hereNow} size="home" />
          {unsent ? <UnsentMark /> : null}
        </span>
        <span className="w-[110px] shrink-0 text-sm text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {kindLabel(kind)}
        </span>
        <span className="flex w-[200px] shrink-0 items-center gap-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {column.cell(doc)}
        </span>
        <span className="w-[110px] shrink-0 text-sm text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {when}
        </span>
        {/* The narrow window's two lines (F31b): the kind tile keeps its icon at full size. */}
        <span
          data-testid="space-row-lines"
          className="hidden @max-[760px]:contents group-data-[narrow]/space:contents"
        >
          <KindTile kind={kind} size="narrow" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-2.5">
              <span className="truncate text-sm font-medium text-foreground">
                {docTitleOf(doc.title)}
              </span>
              <HereNowBadge count={hereNow} size="home" />
              {unsent ? <UnsentMark /> : null}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {[kindLabel(kind), column.words(doc), when]
                .filter((part) => part !== null && part !== "")
                .join(" · ")}
            </span>
          </span>
        </span>
      </button>
      {control === null ? null : (
        <span className="absolute inset-y-0 right-[110px] flex w-[200px] items-center @max-[760px]:right-1 @max-[760px]:w-auto group-data-[narrow]/space:right-1 group-data-[narrow]/space:w-auto">
          {control}
        </span>
      )}
    </li>
  );
}
