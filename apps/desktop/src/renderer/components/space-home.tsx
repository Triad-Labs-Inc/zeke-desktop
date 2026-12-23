import type { DocRole } from "@zeke/shared";
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EyeIcon,
  FileUpIcon,
  LayoutTemplateIcon,
  MessageSquareIcon,
  PencilIcon,
  SearchIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import {
  accessNote,
  editedByName,
  docKindOf,
  docsOfSpace,
  editedWhen,
  kindLabel,
  memberCountLabel,
  roleLine,
  spaceHomeRows,
  spaceHomeViewOf,
  type SpaceSort,
  spaceSorts,
  type SpaceTab,
  spaceTabs,
  tabCounts,
} from "../lib/spaces.ts";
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
import { MoveHereDialog } from "./move-here-dialog.tsx";
import { SpaceMenu } from "./space-dialogs.tsx";
import { TemplatePickerDialog } from "./doc-template-picker.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs.tsx";

/**
 * A Space's home (boards A2, A3, F31b, F32a): a flat list of everything in
 * it, with a kind tile, name, kind, who made its latest edit and when.
 * A document whose latest editor is not recorded leaves that cell empty,
 * never its owner.
 * Tabs filter by kind with counts; Sort and the search box order and
 * narrow the list within the Space. New makes a doc, a sheet, a deck or a
 * whiteboard in it and opens it (`newSpaceDocs.ts`), or moves one of the person's
 * own documents here (`move-here-dialog.tsx`). A Space with nothing in it
 * offers the same as its next step (A3). The
 * page bar's faces and Members open its Members (A5), and its ⋯ renames,
 * describes or deletes it (`space-dialogs.tsx`), as the person may.
 *
 * Its details come from the Spaces the main process keeps, its documents
 * from the docs list (the sidebar's and ⌘T's too), each from this
 * computer's cache first, so it shows offline. Below 760 pixels of column,
 * and in a window under 1,100 px, where the Docs sidebar folds away and the
 * column is wider again (F31b; `data-narrow`), each row becomes
 * two lines, the faces collapse to one with the count, the access line
 * keeps only the role and Sort folds away. The arrow keys
 * move between the rows, Enter opens one.
 */
export function SpaceHome({
  docs,
  spaceId,
  viewerId,
  notices,
}: {
  docs: DocsController;
  spaceId: string;
  /** The person looking: their own rows say "You". */
  viewerId: string;
  notices: ReactNode;
}) {
  const spaces = docs.spaces.workspace;
  const home = docs.spaces.homeOf(spaceId);
  const space = home?.details ?? docs.spaces.summaryOf(spaceId);
  const name = space?.name ?? "";
  const spaceDocs = docsOfSpace(docs.workspace?.docs ?? [], spaceId);
  const [tab, setTab] = useState<SpaceTab>("all");
  const [sort, setSort] = useState<SpaceSort>("edited");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const counts = tabCounts(spaceDocs);
  const rows = spaceHomeRows(spaceDocs, { tab, sort, query });
  const canCreate = space?.role === "edit";
  const view = spaceHomeViewOf(home, {
    loading:
      docs.workspace === undefined ||
      docs.workspace.status === "idle" ||
      docs.workspace.status === "loading",
    failed: docs.workspace?.status === "error",
    count: spaceDocs.length,
  });
  const loadError =
    view.kind === "loading"
      ? null
      : (home?.error ??
        (view.kind === "failed"
          ? (docs.workspace?.error ?? "Zeke could not load this Space.")
          : null));
  const tryAgain = () => {
    docs.reload();
    docs.spaces.reload();
  };
  // Main holds the homes of the workspace it has selected, and forgets
  // them when another is: shown again (back to this workspace, or the app
  // started on this page), this home is opened afresh.
  const unopened = spaces !== undefined && home === undefined;
  const { openHome } = docs.spaces;
  useEffect(() => {
    if (unopened) {
      openHome(spaceId);
    }
  }, [unopened, spaceId, openHome]);

  const [movingHere, setMovingHere] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const create = async (kind: CreatableDocKind) => {
    setNotice(null);
    setNotice(await docs.createSpaceDoc(spaceId, kind));
  };
  const createFromTemplate = async (
    templateId: Parameters<DocsController["createDocFromTemplate"]>[0],
  ) => {
    setNotice(null);
    setNotice(await docs.createDocFromTemplate(templateId, { spaceId }, { showsOwnError: true }));
  };
  const importToSpace = async () => {
    setNotice(null);
    setNotice(await docs.importFiles({ spaceId }, { showsOwnError: true }));
  };
  const creation = {
    creating: docs.creating,
    onNewDoc: () => void create("doc"),
    onNewFromTemplate: () => setTemplatePickerOpen(true),
    onImportFile: () => void importToSpace(),
    onNewSheet: () => void create("sheets"),
    onNewSlides: () => void create("slides"),
    onNewWhiteboard: () => void create("whiteboard"),
    onMoveHere: () => setMovingHere(true),
  };

  if (view.kind === "gone") {
    return (
      <HomeFrame name={name} docs={docs}>
        {notices}
        <div className="flex flex-col items-start gap-3 py-10">
          <p className="text-sm/5 text-muted-foreground">This Space is not available any more.</p>
          <Button variant="outline" onClick={() => docs.showSpaces({ kind: "overview" })}>
            Back to Spaces
          </Button>
        </div>
      </HomeFrame>
    );
  }

  return (
    <HomeFrame
      name={name}
      docs={docs}
      faces={
        home?.details === null || home?.details === undefined ? null : (
          <div className="flex shrink-0 items-center gap-2.5">
            <button
              type="button"
              aria-label={`Members, ${memberCountLabel(home.details.memberCount)}`}
              onClick={() => docs.showSpaceMembers(spaceId)}
              className="rounded-md focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Faces members={home.details.members} count={home.details.memberCount} />
            </button>
            <Button
              variant="outline"
              className="h-[30px] rounded-md px-3 text-sm/5 font-medium"
              onClick={() => docs.showSpaceMembers(spaceId)}
            >
              Members
            </Button>
            <SpaceMenu
              docs={docs}
              space={{
                id: spaceId,
                name: home.details.name,
                description: home.details.description,
                canEdit: home.details.role === "edit",
                canDelete: home.details.canDelete,
              }}
            />
          </div>
        )
      }
    >
      {notices}
      <header className="flex flex-col gap-2.5 pb-6 @max-[760px]:gap-1.5 group-data-[narrow]/space:gap-1.5 @max-[760px]:pb-[18px] group-data-[narrow]/space:pb-[18px]">
        <span className="flex size-[52px] items-center justify-center rounded-[12px] bg-muted text-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          <SpaceIcon className="size-[26px]" strokeWidth={1.7} />
        </span>
        <h1
          tabIndex={-1}
          className="font-display text-[36px]/[44px] font-bold tracking-[-0.02em] text-foreground outline-hidden @max-[760px]:text-[30px]/[38px] group-data-[narrow]/space:text-[30px]/[38px]"
        >
          {name}
        </h1>
        {space?.description === null || space?.description === undefined ? null : (
          <p className="text-[15px]/[22px] text-muted-foreground @max-[760px]:text-sm/[21px] group-data-[narrow]/space:text-sm/[21px]">
            {space.description}
          </p>
        )}
        {space === undefined ? null : (
          <p className="flex items-center gap-2 pt-0.5 text-[13px]/5 text-muted-foreground">
            <RoleIcon role={space.role} />
            <span>
              {roleLine(space.role)}
              <span className="@max-[760px]:hidden group-data-[narrow]/space:hidden">
                {" · "}
                {accessNote(space.createdBy === viewerId)}
              </span>
            </span>
          </p>
        )}
      </header>
      {notice === null ? null : (
        <p role="alert" className="pb-3 text-[13px]/5 text-destructive">
          {notice}
        </p>
      )}
      {loadError === null ? null : (
        <div className="flex flex-wrap items-center gap-x-2 pb-3 text-[13px]/5">
          <p className="text-muted-foreground">{loadError}</p>
          <Button variant="link" className="h-auto p-0 text-[13px]/5" onClick={tryAgain}>
            Try again
          </Button>
        </div>
      )}
      {view.kind === "loading" ? (
        <p role="status" className="border-t border-border py-6 text-sm/5 text-muted-foreground">
          Loading this Space…
        </p>
      ) : view.kind === "failed" ? null : view.kind === "empty" ? (
        <EmptySpace canCreate={canCreate} {...creation} />
      ) : (
        <>
          <div className="flex items-end justify-between gap-3 border-b border-border">
            <Tabs<SpaceTab>
              value={tab}
              onValueChange={(value) => {
                if (value !== null) setTab(value);
              }}
            >
              <TabsList aria-label="Kinds" className="-mb-px">
                {spaceTabs.map(({ tab: each, label }) => (
                  <TabsTrigger key={each} value={each} className="h-9">
                    {label} {counts[each]}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <div className="flex items-center gap-3.5 pb-1.5">
              {searching ? (
                <SearchInput
                  label="Search this Space"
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
                <SortMenu sort={sort} onSort={setSort} />
              </span>
              {searching ? null : (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Search this Space"
                  className="text-muted-foreground"
                  onClick={() => setSearching(true)}
                >
                  <SearchIcon aria-hidden="true" className="size-4" />
                </Button>
              )}
              {canCreate ? <NewMenu {...creation} /> : null}
            </div>
          </div>
          <DocRows
            rows={rows}
            viewerId={viewerId}
            hereNowOf={docs.spaces.hereNowOf}
            onOpen={(docId) => docs.open(docId)}
            emptyLine={
              query.trim() === ""
                ? "Nothing of this kind here yet."
                : `No documents match “${query.trim()}”.`
            }
          />
        </>
      )}
      <MoveHereDialog
        docs={docs}
        spaceId={spaceId}
        spaceName={name}
        open={movingHere}
        onClose={() => setMovingHere(false)}
      />
      <TemplatePickerDialog
        open={templatePickerOpen}
        title={`New doc from template in ${name || "Space"}`}
        disabled={docs.creating}
        onSelect={(template) => void createFromTemplate(template.id)}
        onClose={() => setTemplatePickerOpen(false)}
      />
    </HomeFrame>
  );
}

/** What a Space's New offers (A2) and its empty state too (A3). */
interface Creation {
  creating: boolean;
  onNewDoc: () => void;
  onNewFromTemplate: () => void;
  onImportFile: () => void;
  onNewSheet: () => void;
  onNewSlides: () => void;
  onNewWhiteboard: () => void;
  onMoveHere: () => void;
}

/**
 * The page bar (the Docs sidebar's toggle in a narrow window, Spaces ›
 * name, the faces and count) and the 960 column under it.
 */
function HomeFrame({
  name,
  docs,
  faces = null,
  children,
}: {
  name: string;
  docs: DocsController;
  faces?: ReactNode;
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
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-sm/5">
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
            className="size-3 shrink-0 text-muted-foreground/70"
          />
          <span aria-current="page" className="truncate font-semibold text-foreground">
            {name}
          </span>
        </nav>
        {faces}
      </div>
      <div className="flex justify-center px-10 pt-7 pb-10 @max-[760px]:px-7 group-data-[narrow]/space:px-7 @max-[760px]:pt-[18px] group-data-[narrow]/space:pt-[18px]">
        <div className="flex w-full max-w-[960px] flex-col">{children}</div>
      </div>
    </main>
  );
}

/** Up to four faces and "N members"; one face and the count in a narrow column or window (F31b). */
function Faces({
  members,
  count,
}: {
  members: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  count: number;
}) {
  const first = members[0];
  return (
    <div aria-hidden="true" className="flex shrink-0 items-center gap-2">
      <span className="flex @max-[760px]:hidden group-data-[narrow]/space:hidden">
        {members.slice(0, 4).map((member, index) => (
          <span
            key={member.userId}
            className={cn("rounded-full border-2 border-background", index > 0 && "-ml-1.5")}
          >
            <InitialAvatar userId={member.userId} name={member.name} size="quote" />
          </span>
        ))}
      </span>
      <span className="text-[13px]/5 text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
        {memberCountLabel(count)}
      </span>
      <span
        data-testid="space-faces-folded"
        className="hidden items-center gap-1 rounded-full bg-muted py-0.5 pr-2 pl-0.5 @max-[760px]:flex group-data-[narrow]/space:flex"
      >
        {first === undefined ? null : (
          <span aria-hidden="true" className="contents">
            <InitialAvatar userId={first.userId} name={first.name} size="xs" />
          </span>
        )}
        <span className="text-xs/4 font-semibold text-muted-foreground">
          {count}
          <span className="sr-only"> {count === 1 ? "member" : "members"}</span>
        </span>
      </span>
    </div>
  );
}

function RoleIcon({ role }: { role: DocRole }) {
  const Icon = role === "edit" ? PencilIcon : role === "comment" ? MessageSquareIcon : EyeIcon;
  return <Icon aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />;
}

/** Sort: Last edited ▾, its menu the orders the list can take. */
function SortMenu({ sort, onSort }: { sort: SpaceSort; onSort: (sort: SpaceSort) => void }) {
  const label = spaceSorts.find((each) => each.sort === sort)?.label ?? "";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="rounded-sm text-sm/5 whitespace-nowrap text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          />
        }
      >
        Sort: {label}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuRadioGroup<SpaceSort>
          value={sort}
          onValueChange={(value) => {
            onSort(value);
          }}
        >
          {spaceSorts.map((each) => (
            <DropdownMenuRadioItem key={each.sort} value={each.sort} closeOnSelect>
              {each.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** New ▾ and its menu (board A2): Doc, Slides, Sheet, Whiteboard, then Move a document here…. */
function NewMenu({
  creating,
  onNewDoc,
  onNewFromTemplate,
  onImportFile,
  onNewSheet,
  onNewSlides,
  onNewWhiteboard,
  onMoveHere,
}: Creation) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            disabled={creating}
            className="gap-1.5 rounded-md py-[5px] pr-2.5 pl-3 text-sm/5 font-semibold"
          />
        }
      >
        New
        <ChevronDownIcon aria-hidden="true" strokeWidth={2.6} className="size-3!" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[260px] p-1.5">
        <DropdownMenuItem label="Doc" onSelect={onNewDoc} className="gap-2.5 p-2">
          <KindTile kind="doc" />
          <span className="flex flex-col">
            <span className="text-sm/5 font-medium text-foreground">Doc</span>
            <span className="text-xs/4 text-muted-foreground">Writing, notes, plans</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem label="Slides" onSelect={onNewSlides} className="gap-2.5 p-2">
          <KindTile kind="slides" />
          <span className="flex flex-col">
            <span className="text-sm/5 font-medium text-foreground">Slides</span>
            <span className="text-xs/4 text-muted-foreground">A deck to present</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem label="Sheet" onSelect={onNewSheet} className="gap-2.5 p-2">
          <KindTile kind="sheets" />
          <span className="flex flex-col">
            <span className="text-sm/5 font-medium text-foreground">Sheet</span>
            <span className="text-xs/4 text-muted-foreground">Numbers, tables, charts</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem label="Whiteboard" onSelect={onNewWhiteboard} className="gap-2.5 p-2">
          <KindTile kind="whiteboard" />
          <span className="flex flex-col">
            <span className="text-sm/5 font-medium text-foreground">Whiteboard</span>
            <span className="text-xs/4 text-muted-foreground">Loose ideas, sketches</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuSeparator className="my-1" />
        <DropdownMenuItem
          label="New from template…"
          onSelect={onNewFromTemplate}
          className="gap-2.5 p-2"
        >
          <span className="flex w-6 shrink-0 justify-center">
            <LayoutTemplateIcon
              aria-hidden="true"
              strokeWidth={2}
              className="size-3.5 text-muted-foreground"
            />
          </span>
          <span className="text-sm/5 font-medium text-foreground">New from template…</span>
        </DropdownMenuItem>
        <DropdownMenuItem label="Import file…" onSelect={onImportFile} className="gap-2.5 p-2">
          <span className="flex w-6 shrink-0 justify-center">
            <FileUpIcon
              aria-hidden="true"
              strokeWidth={2}
              className="size-3.5 text-muted-foreground"
            />
          </span>
          <span className="text-sm/5 font-medium text-foreground">Import file…</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          label="Move a document here…"
          onSelect={onMoveHere}
          className="gap-2.5 p-2"
        >
          <span className="flex w-6 shrink-0 justify-center">
            <ArrowRightIcon
              aria-hidden="true"
              strokeWidth={2.2}
              className="size-3.5 text-muted-foreground"
            />
          </span>
          <span className="text-sm/5 font-medium text-foreground">Move a document here…</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The empty Space's next step (board A3), for who may make one: New doc,
 * New slides, New sheet, New whiteboard, or moving a document they already have here.
 */
function EmptySpace({
  canCreate,
  creating,
  onNewDoc,
  onNewFromTemplate,
  onImportFile,
  onNewSheet,
  onNewSlides,
  onNewWhiteboard,
  onMoveHere,
}: Creation & { canCreate: boolean }) {
  return (
    <div className="flex flex-col gap-4 border-t border-border pt-8">
      <h2 className="text-[15px]/[22px] font-medium text-foreground">
        {canCreate ? "Nothing here yet. Start with one of these." : "Nothing here yet."}
      </h2>
      {canCreate ? (
        <div className="grid grid-cols-4 gap-3 @max-[760px]:grid-cols-1">
          <button
            type="button"
            disabled={creating}
            onClick={onNewDoc}
            className="flex flex-col items-start gap-2.5 rounded-lg border border-border p-4 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <KindTile kind="doc" size="card" />
            <span className="text-sm/5 font-semibold text-foreground">New doc</span>
            <span className="text-[13px]/[19px] text-muted-foreground">
              Write notes or a plan together.
            </span>
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={onNewSlides}
            className="flex flex-col items-start gap-2.5 rounded-lg border border-border p-4 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <KindTile kind="slides" size="card" />
            <span className="text-sm/5 font-semibold text-foreground">New slides</span>
            <span className="text-[13px]/[19px] text-muted-foreground">
              Build a deck to present.
            </span>
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={onNewSheet}
            className="flex flex-col items-start gap-2.5 rounded-lg border border-border p-4 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <KindTile kind="sheets" size="card" />
            <span className="text-sm/5 font-semibold text-foreground">New sheet</span>
            <span className="text-[13px]/[19px] text-muted-foreground">
              Track numbers and make charts.
            </span>
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={onNewWhiteboard}
            className="flex flex-col items-start gap-2.5 rounded-lg border border-border p-4 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <KindTile kind="whiteboard" size="card" />
            <span className="text-sm/5 font-semibold text-foreground">New whiteboard</span>
            <span className="text-[13px]/[19px] text-muted-foreground">
              Think out loud together.
            </span>
          </button>
        </div>
      ) : null}
      {canCreate ? (
        <div className="flex flex-wrap items-center gap-4">
          <button
            type="button"
            disabled={creating}
            onClick={onNewFromTemplate}
            className="flex items-center gap-1.5 rounded-sm text-sm/5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <LayoutTemplateIcon aria-hidden="true" strokeWidth={2} className="size-3.5" />
            New from template…
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={onImportFile}
            className="flex items-center gap-1.5 rounded-sm text-sm/5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <FileUpIcon aria-hidden="true" strokeWidth={2} className="size-3.5" />
            Import file…
          </button>
          <button
            type="button"
            onClick={onMoveHere}
            className="flex items-center gap-1.5 rounded-sm text-sm/5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ArrowRightIcon aria-hidden="true" strokeWidth={2.2} className="size-3.5" />
            Or move a document you already have into this Space
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The list: a header row of columns (wide only), then one row per
 * document, each a button that opens it; the arrow keys move between
 * them, Home and End to the first and last.
 */
function DocRows({
  rows,
  viewerId,
  hereNowOf,
  onOpen,
  emptyLine,
}: {
  rows: ReadonlyArray<DocEncoded>;
  viewerId: string;
  /** How many people have a doc open now ("here now"). */
  hereNowOf: (doc: DocEncoded) => number;
  onOpen: (docId: string) => void;
  emptyLine: string;
}) {
  const list = useRef<HTMLUListElement>(null);
  const now = useNow(60_000);
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-row]") ?? [])];
    const focused = document.activeElement;
    const at = focused instanceof HTMLButtonElement ? buttons.indexOf(focused) : -1;
    const next = nextRowOf(event.key, at, buttons.length);
    if (next !== null && buttons.length > 0) {
      event.preventDefault();
      buttons[next]?.focus();
    }
  };
  return (
    <div className="flex flex-col">
      <div
        aria-hidden="true"
        className="flex h-9 items-center border-b border-border text-[13px]/[18px] text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden"
      >
        <span className="flex-1 pl-2">Name</span>
        <span className="w-[110px] shrink-0">Kind</span>
        <span className="w-[200px] shrink-0">Last edited by</span>
        <span className="w-[110px] shrink-0">Edited</span>
      </div>
      {rows.length === 0 ? (
        <p className="py-6 text-sm/5 text-muted-foreground">{emptyLine}</p>
      ) : (
        <ul ref={list} aria-label="Documents" onKeyDown={onKeyDown} className="flex flex-col">
          {rows.map((doc) => (
            <DocListRow
              key={doc.id}
              doc={doc}
              viewerId={viewerId}
              now={now}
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

function DocListRow({
  doc,
  viewerId,
  now,
  hereNow,
  onOpen,
}: {
  doc: DocEncoded;
  viewerId: string;
  now: number;
  hereNow: number;
  onOpen: () => void;
}) {
  const kind = docKindOf(doc);
  const editor = doc.editedBy ?? null;
  const editorName = editedByName(doc, viewerId);
  const when = editedWhen(doc.editedAt, new Date(now));
  return (
    <li className="border-b border-border">
      <button
        type="button"
        data-row=""
        onClick={onOpen}
        className="flex h-11 w-full items-center text-left hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @max-[760px]:h-14 group-data-[narrow]/space:h-14 @max-[760px]:gap-3 group-data-[narrow]/space:gap-3"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5 pl-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          <KindTile kind={kind} />
          <span className="truncate text-sm/5 font-medium text-foreground">
            {docTitleOf(doc.title)}
          </span>
          <HereNowBadge count={hereNow} size="home" />
        </span>
        <span className="w-[110px] shrink-0 text-sm/5 text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {kindLabel(kind)}
        </span>
        <span className="flex w-[200px] shrink-0 items-center gap-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {editor === null ? null : (
            <>
              <span aria-hidden="true" className="contents">
                <InitialAvatar userId={editor.userId} name={editor.name} size="xs" />
              </span>
              <span className="truncate text-sm/5 text-foreground">{editorName}</span>
            </>
          )}
        </span>
        <span className="w-[110px] shrink-0 text-sm/5 text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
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
              <span className="truncate text-sm/5 font-medium text-foreground">
                {docTitleOf(doc.title)}
              </span>
              <HereNowBadge count={hereNow} size="home" />
            </span>
            <span className="truncate text-xs/4 text-muted-foreground">
              {[kindLabel(kind), editorName, when]
                .filter((part) => part !== null && part !== "")
                .join(" · ")}
            </span>
          </span>
        </span>
      </button>
    </li>
  );
}
