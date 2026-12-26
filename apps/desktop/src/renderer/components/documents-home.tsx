import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  FolderIcon,
  FolderOpenIcon,
  type LucideIcon,
  SearchIcon,
  ShapesIcon,
  UploadIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { type CreatableDocKind, creatableDocKinds } from "../../desktopDocKinds.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import {
  type AnyFolder,
  type DocPlace,
  itemsOfDocs,
  type PlaceItem,
  refOf,
} from "../lib/arrangedPlaces.ts";
import type { AddedFile } from "../../addedFilesIpc.ts";
import { filesOnTheWay, fromFileWords, withFilesOnTheWay } from "../lib/addedFiles.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import type { DropRow } from "../lib/dropRules.ts";
import { docKindOf, editedWhen, type HomeSort, kindLabel } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useNarrowSidebar } from "../lib/useNarrowWindow.ts";
import { useNow } from "../lib/useNow.ts";
import { cn } from "../lib/utils.ts";
import {
  BelowFolderTarget,
  DropLine,
  dropRowClass,
  useDragItem,
  useDropRow,
  useLandsBelow,
  useRefuses,
} from "./arranging.tsx";
import { DropListContext } from "./arranging-context.ts";
import { KindTile } from "./doc-kind-mark.tsx";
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
 * and column, the header, the tabs with sort, search and New, and the
 * list of docs and folders. A Space's home (`space-home.tsx`), Personal's (`personal-home.tsx`)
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
            onClick={() => docs.showSpaces(null)}
            className="flex shrink-0 items-center gap-2 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ShapesIcon
              aria-hidden="true"
              className="size-[15px] @max-[760px]:hidden group-data-[narrow]/space:hidden"
            />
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
 * gives way to `firstTab`, which is always among them. A home people arrange
 * (`arranged`) starts in its own order, which one that is not (yet) never
 * offers.
 */
export function useHomeFilters<Tab extends string>(
  firstTab: Tab,
  tabs: ReadonlyArray<{ readonly tab: Tab }>,
  arranged = false,
) {
  const [chosen, setTab] = useState(firstTab);
  const tab = tabs.some((each) => each.tab === chosen) ? chosen : firstTab;
  if (tab !== chosen) {
    setTab(tab);
  }
  /** The selected tab's button, for a row that leaves the list to give the focus to. */
  const selectedTab = useRef<HTMLButtonElement>(null);
  const [chosenSort, setSort] = useState<HomeSort>("order");
  const sort = chosenSort === "order" && !arranged ? "edited" : chosenSort;
  const sorts: ReadonlyArray<HomeSort> = arranged
    ? ["order", "edited", "name"]
    : ["edited", "name"];
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  return {
    tab,
    setTab,
    selectedTab,
    sort,
    sorts,
    setSort,
    query,
    setQuery,
    searching,
    setSearching,
  };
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
  const {
    tab,
    setTab,
    selectedTab,
    sort,
    sorts,
    setSort,
    query,
    setQuery,
    searching,
    setSearching,
  } = filters;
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
          <SortMenu sort={sort} sorts={sorts} editedLabel={editedLabel} onSort={setSort} />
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

/** Sort: Space order ▾, its menu the orders the list can take. */
function SortMenu({
  sort,
  sorts,
  editedLabel,
  onSort,
}: {
  sort: HomeSort;
  sorts: ReadonlyArray<HomeSort>;
  editedLabel: string;
  onSort: (sort: HomeSort) => void;
}) {
  const labels: Readonly<Record<HomeSort, string>> = {
    order: "Space order",
    edited: editedLabel,
    name: "Name",
  };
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
          {sorts.map((each) => (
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

/** Each kind of document, as every New lists them: a home's, the sidebar's and a folder's. */
function NewKindItems({ onNew }: { onNew: (kind: CreatableDocKind) => void }) {
  return creatableDocKinds.map((kind) => (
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
  ));
}

/** What New offers: each kind of document, then files of the computer and `children` under a separator. */
export function NewMenuItems({
  onNew,
  onChooseFiles,
  children = null,
}: {
  onNew: (kind: CreatableDocKind) => void;
  /** Files of the computer made into documents, for who does not drag. */
  onChooseFiles: () => void;
  /** What else New offers here ({@link NewMenuAction}). */
  children?: ReactNode;
}) {
  return (
    <>
      <NewKindItems onNew={onNew} />
      <DropdownMenuSeparator className="my-1" />
      <NewMenuAction icon={UploadIcon} label="Choose files…" onSelect={onChooseFiles} />
      {children}
    </>
  );
}

/** What New offers in Personal and beside the sidebar's title: the kinds, a folder, a Space. */
export function PersonalNewItems({
  onNew,
  onChooseFiles,
  onNewFolder,
  onNewSpace,
  children = null,
}: {
  onNew: (kind: CreatableDocKind) => void;
  onChooseFiles: () => void;
  onNewFolder: () => void;
  onNewSpace: () => void;
  children?: ReactNode;
}) {
  return (
    <NewMenuItems onNew={onNew} onChooseFiles={onChooseFiles}>
      {children}
      <NewMenuAction icon={FolderPlusIcon} label="New folder" onSelect={onNewFolder} />
      <NewMenuAction icon={ShapesIcon} label="New Space" onSelect={onNewSpace} />
    </NewMenuItems>
  );
}

/** One of New's other actions: an icon under the kind tiles, and its words. */
export function NewMenuAction({
  icon: Icon,
  label,
  onSelect,
}: {
  icon: LucideIcon;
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

/** The menus of a home's rows, at their right end on hover or focus; `null` for a row without one. */
export interface HomeMenus {
  readonly doc: (doc: DocEncoded) => ReactNode;
  readonly folder: (folder: AnyFolder) => ReactNode;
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

/** One row of a home's list, flat: a doc in an open folder comes after the folder's own row. */
interface HomeListRow {
  readonly item: PlaceItem;
  /** The folder the doc is in; `null` at the top. */
  readonly folder: AnyFolder | null;
  /** Where it is, to drop beside it; `null` in a list nobody arranges. */
  readonly row: DropRow | null;
  /** It is the last row of this open folder, which it may be itself; `null` for any other. */
  readonly ends: DropRow | null;
}

/** A file on its way in, where its document will be. */
interface HomeFileRow {
  readonly file: AddedFile;
  readonly isInFolder: boolean;
}

/** What a home shows of the files added to it. */
export interface HomeAddedFiles {
  /** Every file, for where a document came from. */
  readonly files: ReadonlyArray<AddedFile>;
  /** Those with no document yet that the list shows. */
  readonly onTheWay: ReadonlyArray<AddedFile>;
}

const noAddedFiles: HomeAddedFiles = { files: [], onTheWay: [] };

function homeListRows(
  items: ReadonlyArray<PlaceItem>,
  place: DocPlace | null,
  closedFolders: ReadonlyArray<string>,
  files: ReadonlyArray<AddedFile>,
  inFolder: { readonly folder: AnyFolder; readonly row: DropRow | null } | null = null,
): ReadonlyArray<HomeListRow | HomeFileRow> {
  // A list in another order than its own has no spots: they are all on top.
  const here = place !== null ? filesOnTheWay(files, place) : inFolder === null ? files : [];
  const rowsOf = (item: PlaceItem): ReadonlyArray<HomeListRow | HomeFileRow> => {
    const index = items.indexOf(item);
    const before = items[index - 1];
    const open = item.kind === "folder" && !closedFolders.includes(item.id);
    const row =
      place === null
        ? null
        : {
            place,
            item: refOf(item),
            previous: before === undefined ? null : refOf(before),
            open,
            ...(inFolder === null || inFolder.row === null ? {} : { folder: inFolder.row }),
          };
    const inside =
      open && item.kind === "folder"
        ? homeListRows(
            itemsOfDocs(item.docs),
            place === null ? null : { ...place, folderId: item.id },
            closedFolders,
            files,
            { folder: item.folder, row },
          )
        : [];
    const ends =
      inFolder !== null
        ? index === items.length - 1
          ? inFolder.row
          : null
        : open && inside.length === 0
          ? row
          : null;
    return [{ item, folder: inFolder?.folder ?? null, row, ends }, ...inside];
  };
  return withFilesOnTheWay(items, here).flatMap((shown) =>
    "row" in shown ? rowsOf(shown.row) : [{ file: shown.file, isInFolder: inFolder !== null }],
  );
}

/**
 * The list: a header row of columns (wide only), then one row per
 * document, each a button that opens it, and per folder, one that closes
 * it over its documents; the arrow keys move between them, Home and End to
 * the first and last. With a `place`, the rows are all that is in it in the
 * order people arrange, so they can be dropped between (`arranging.tsx`).
 */
export function HomeRows({
  items,
  place = null,
  added = noAddedFiles,
  column,
  unsentDocIds,
  menus,
  hereNowOf,
  onOpen,
  query,
}: {
  items: ReadonlyArray<PlaceItem>;
  place?: DocPlace | null;
  added?: HomeAddedFiles;
  column: HomeColumn;
  /** The docs with edits made here that have not reached the server yet. */
  unsentDocIds: ReadonlyArray<string>;
  menus?: HomeMenus;
  /** How many people have a doc open now ("here now"). */
  hereNowOf: (doc: DocEncoded) => number;
  onOpen: (docId: string) => void;
  /** The search box's words, for the line that says nothing matches. */
  query: string;
}) {
  const list = useRef<HTMLUListElement>(null);
  const now = useNow(60_000);
  // Folders start open, so a home shows all it holds.
  const [closedFolders, setClosedFolders] = useState<ReadonlyArray<string>>([]);
  const setOpen = (folderId: string, open: boolean) =>
    setClosedFolders((ids) =>
      open ? ids.filter((id) => id !== folderId) : [...new Set([...ids, folderId])],
    );
  const rows = homeListRows(items, place, closedFolders, added.onTheWay);
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-row]") ?? [])];
    const focused = document.activeElement;
    const at = focused instanceof HTMLButtonElement ? buttons.indexOf(focused) : -1;
    // Keys pressed in a row's menus, or on their buttons, come here too: they are not the list's.
    const next = at === -1 || event.altKey ? null : nextRowOf(event.key, at, buttons.length);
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
        <DropListContext value="page">
          <ul
            ref={list}
            data-drop-list=""
            aria-label="Documents"
            onKeyDown={onKeyDown}
            className="flex flex-col"
          >
            {rows.map((shown, index) => {
              if ("file" in shown) return <HomeFileRow key={shown.file.id} {...shown} />;
              const { item, folder, row, ends } = shown;
              return item.kind === "folder" ? (
                row === null ? null : (
                  <HomeFolderRow
                    key={item.id}
                    row={row}
                    ends={ends}
                    last={index === rows.length - 1}
                    folder={item.folder}
                    count={item.docs.length}
                    onOpenChange={(open) => setOpen(item.id, open)}
                    menu={menus?.folder(item.folder) ?? null}
                  />
                )
              ) : (
                <HomeRow
                  key={item.id}
                  doc={item.doc}
                  row={row}
                  ends={ends}
                  last={index === rows.length - 1}
                  folder={folder}
                  column={column}
                  now={now}
                  unsent={unsentDocIds.includes(item.id)}
                  hereNow={hereNowOf(item.doc)}
                  from={fromFileWords(added.files, item.id)}
                  onOpen={() => onOpen(item.id)}
                  menu={menus?.doc(item.doc) ?? null}
                />
              );
            })}
          </ul>
        </DropListContext>
      )}
    </div>
  );
}

const homeRowClass =
  "flex h-11 w-full items-center text-left hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @max-[760px]:h-14 group-data-[narrow]/space:h-14 @max-[760px]:gap-3 group-data-[narrow]/space:gap-3";

/** The foot of an open folder's last row: the line of a drop below it, and that drop's place at the list's end. */
function FolderEnd({ ends, last }: { ends: DropRow | null; last: boolean }) {
  const below = useLandsBelow(ends);
  if (ends === null) return null;
  return (
    <>
      {below ? <DropLine mark="after" /> : null}
      {last ? <BelowFolderTarget row={ends} /> : null}
    </>
  );
}

/** A folder among a home's rows, as in the sidebar: it opens and closes over its documents. */
function HomeFolderRow({
  row,
  ends,
  last,
  folder,
  count,
  onOpenChange,
  menu,
}: {
  row: DropRow;
  ends: DropRow | null;
  last: boolean;
  folder: AnyFolder;
  count: number;
  onOpenChange: (open: boolean) => void;
  menu: ReactNode;
}) {
  const open = row.open === true;
  const Icon = open ? FolderOpenIcon : FolderIcon;
  const { dragging, drag, keys } = useDragItem(row.item);
  const { mark, drop, inFolder } = useDropRow(row, {
    closed: !open,
    onOpen: () => onOpenChange(true),
  });
  const refuses = useRefuses({ ...row.place, folderId: folder.id });
  return (
    <li className="group/row relative border-b border-border" {...drag} {...drop}>
      <DropLine mark={mark} inset={inFolder ? "left-[34px]" : "left-0"} />
      <FolderEnd ends={ends} last={last} />
      <button
        type="button"
        data-row=""
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        {...keys}
        className={cn(homeRowClass, dropRowClass(mark, dragging || refuses))}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5 pl-2 @max-[760px]:gap-3 group-data-[narrow]/space:gap-3 @max-[760px]:pl-0 group-data-[narrow]/space:pl-0">
          <span
            aria-hidden="true"
            className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-kind-doc-tile text-kind-doc @max-[760px]:size-7 group-data-[narrow]/space:size-7"
          >
            <Icon strokeWidth={2.2} className="size-3.5" />
          </span>
          <span className="truncate text-sm font-medium text-foreground">{folder.name}</span>
          <span className="text-detail text-muted-foreground">
            <span aria-hidden="true">{count}</span>
            <span className="sr-only">
              , {count} {count === 1 ? "document" : "documents"}
            </span>
          </span>
        </span>
        <span className="w-[420px] shrink-0 text-sm text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          Folder
        </span>
      </button>
      {menu}
    </li>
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

/** A file being made into a document, listed from the moment it was dropped (board 13). */
function HomeFileRow({ file, isInFolder }: HomeFileRow) {
  return (
    // `ph-no-capture`: a file's name never reaches session replay.
    <li aria-busy="true" className="ph-no-capture border-b border-border">
      <div
        className={cn(homeRowClass, "bg-drop-tint hover:bg-drop-tint", isInFolder && "pl-[34px]")}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5 pl-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          <KindTile kind={file.kind} />
          <span className="truncate text-sm font-medium text-foreground">
            {docTitleOf(file.title)}
          </span>
        </span>
        <span className="w-[110px] shrink-0 text-sm text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {kindLabel(file.kind)}
        </span>
        <span className="w-[310px] shrink-0 text-sm text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          Adding…
        </span>
        <span className="hidden @max-[760px]:contents group-data-[narrow]/space:contents">
          <KindTile kind={file.kind} size="narrow" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-medium text-foreground">
              {docTitleOf(file.title)}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {kindLabel(file.kind)} · Adding…
            </span>
          </span>
        </span>
      </div>
    </li>
  );
}

function HomeRow({
  doc,
  row,
  ends,
  last,
  folder,
  column,
  now,
  unsent,
  hereNow,
  from,
  onOpen,
  menu,
}: {
  doc: DocEncoded;
  row: DropRow | null;
  ends: DropRow | null;
  last: boolean;
  folder: AnyFolder | null;
  column: HomeColumn;
  now: number;
  unsent: boolean;
  hereNow: number;
  /** The file it was just made from, in the third column's place. */
  from: string | null;
  onOpen: () => void;
  menu: ReactNode;
}) {
  const kind = docKindOf(doc);
  const { dragging, drag, keys } = useDragItem({ kind: "doc", id: doc.id });
  const { mark, drop } = useDropRow(row);
  const control = from === null ? (column.control?.(doc) ?? null) : null;
  const when = editedWhen(doc.editedAt, new Date(now));
  return (
    <li className="group/row relative border-b border-border" {...drag} {...drop}>
      <DropLine mark={mark} inset={folder === null ? "left-0" : "left-[34px]"} />
      <FolderEnd ends={ends} last={last} />
      <button
        type="button"
        data-row=""
        onClick={onOpen}
        // Sorted another way, a step in the list's own order would not show.
        {...(row === null ? {} : keys)}
        className={cn(
          homeRowClass,
          from !== null && "bg-drop-tint",
          // Under its folder's name.
          folder !== null && "pl-[34px]",
          control !== null && "@max-[760px]:pr-18 group-data-[narrow]/space:pr-18",
          dropRowClass(mark, dragging),
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5 pl-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          <KindTile kind={kind} />
          <span className="truncate text-sm font-medium text-foreground">
            {docTitleOf(doc.title)}
            {folder === null ? null : <span className="sr-only">, in {folder.name}</span>}
          </span>
          <HereNowBadge count={hereNow} size="home" />
          {unsent ? <UnsentMark /> : null}
        </span>
        <span className="w-[110px] shrink-0 text-sm text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {kindLabel(kind)}
        </span>
        <span className="flex w-[200px] shrink-0 items-center gap-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {from === null ? (
            column.cell(doc)
          ) : (
            <span className="ph-no-capture truncate text-sm text-muted-foreground">{from}</span>
          )}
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
              {[kindLabel(kind), from ?? column.words(doc), when]
                .filter((part) => part !== null && part !== "")
                .join(" · ")}
            </span>
          </span>
        </span>
      </button>
      {control === null ? null : (
        <span className="absolute inset-y-0 right-[110px] flex w-[200px] items-center @max-[760px]:right-9 @max-[760px]:w-auto group-data-[narrow]/space:right-9 group-data-[narrow]/space:w-auto">
          {control}
        </span>
      )}
      {menu}
    </li>
  );
}
