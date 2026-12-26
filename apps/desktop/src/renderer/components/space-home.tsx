import type { DocRole, WorkspaceRole } from "@zeke/shared";
import {
  ArrowRightIcon,
  EyeIcon,
  FileUpIcon,
  FolderPlusIcon,
  LayoutTemplateIcon,
  MessageSquareIcon,
  PencilIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { type CreatableDocKind, creatableDocKinds } from "../../desktopDocKinds.ts";
import { type DocPlace, docsTree, isArranged } from "../lib/arrangedPlaces.ts";
import { filesNotAdded, filesOfTab, filesOnTheWayHome } from "../lib/addedFiles.ts";
import {
  accessNote,
  docsListViewOf,
  docsOfSpace,
  docsOfTab,
  editedByName,
  homeItems,
  memberCountLabel,
  roleLine,
  spaceHomeViewOf,
  type SpaceTab,
  spaceTabs,
  tabCounts,
} from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { cn } from "../lib/utils.ts";
import { BringFiles, FilesNotAdded } from "./added-files.tsx";
import { KindTile, SpaceIcon } from "./doc-kind-mark.tsx";
import {
  type HomeColumn,
  HomeFrame,
  HomeHeader,
  HomeLoadError,
  HomeRows,
  HomeTile,
  HomeToolbar,
  NewMenu,
  NewMenuAction,
  NewMenuItems,
  PersonCell,
  useHomeFilters,
} from "./documents-home.tsx";
import { DocsNoticeWhileFolded } from "./docs-sidebar-toggle.tsx";
import { useHomeMenus } from "./home-menus.tsx";
import { MoveHereDialog } from "./move-here-dialog.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SpaceMenu } from "./space-dialogs.tsx";
import { TemplatePickerDialog } from "./doc-template-picker.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A Space's home (boards A2, A3, F31b, F32a): everything in it, its
 * folders among its documents in the order its editors arrange, with a kind tile, name, kind, who made its latest edit and when.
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
 * computer's cache first, so it shows offline. When narrow (see
 * `documents-home.tsx`), the faces collapse to one with the count and the
 * access line keeps only the role.
 */
export function SpaceHome({
  docs,
  spaceId,
  viewerId,
  workspaceRole,
  notices,
}: {
  docs: DocsController;
  spaceId: string;
  workspaceRole: WorkspaceRole;
  /** The person looking: their own rows say "You". */
  viewerId: string;
  notices: ReactNode;
}) {
  const spaces = docs.spaces.workspace;
  const home = docs.spaces.homeOf(spaceId);
  const space = home?.details ?? docs.spaces.summaryOf(spaceId);
  const name = space?.name ?? "";
  const spaceDocs = docsOfSpace(docs.workspace?.docs ?? [], spaceId);
  const listed = docs.spaces.summaryOf(spaceId);
  const items = docsTree(docs.lists).spaces.find((each) => each.space.id === spaceId)?.items ?? [];
  // An older server has neither an order nor folders in Spaces.
  const arranged = listed?.folders !== undefined && isArranged(items);
  const filters = useHomeFilters<SpaceTab>("all", spaceTabs, arranged);
  const [notice, setNotice] = useState<string | null>(null);
  const place: DocPlace = { kind: "space", spaceId, folderId: null };
  const { added } = docs;
  const onTheWay = filesOnTheWayHome(added.files, place);
  const counts = tabCounts([...spaceDocs, ...onTheWay]);
  const rows = homeItems(items, (each) => docsOfTab(each, filters.tab), filters);
  const canCreate = space?.role === "edit";
  const canMakeFolder = canCreate && listed?.folders !== undefined;
  const { menus, dialogs, newFolder } = useHomeMenus({
    docs,
    workspaceRole,
    space: { id: spaceId, name, canEdit: canCreate },
    arrangeable: rows.whole,
  });
  const view = spaceHomeViewOf(home, {
    loading:
      docs.workspace === undefined ||
      docs.workspace.status === "idle" ||
      docs.workspace.status === "loading",
    failed: docsListViewOf(docs.workspace).failed,
    count: spaceDocs.length + onTheWay.length + (listed?.folders?.length ?? 0),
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
  if (view.kind === "gone") {
    return (
      <HomeFrame name={name} docs={docs}>
        {notices}
        <div className="flex flex-col items-start gap-3 py-10">
          <p className="text-sm text-muted-foreground">This Space is not available any more.</p>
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
      actions={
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
            <Button variant="outline" onClick={() => docs.showSpaceMembers(spaceId)}>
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
      <HomeHeader
        mark={
          <HomeTile>
            <SpaceIcon className="size-[26px]" strokeWidth={1.7} />
          </HomeTile>
        }
        name={name}
        description={space?.description ?? null}
        access={
          space === undefined ? null : (
            <>
              <RoleIcon role={space.role} />
              <span>
                {roleLine(space.role)}
                <span className="@max-[760px]:hidden group-data-[narrow]/space:hidden">
                  {" · "}
                  {accessNote(space.createdBy === viewerId)}
                </span>
              </span>
            </>
          )
        }
      />
      <DocsNoticeWhileFolded notice={docs.notice} />
      {notice === null ? null : (
        <p role="alert" className="pb-3 text-detail text-destructive">
          {notice}
        </p>
      )}
      <HomeLoadError error={loadError} onTryAgain={tryAgain} />
      <FilesNotAdded files={filesNotAdded(added.files, place)} added={added} />
      {view.kind === "loading" ? (
        <p role="status" className="border-t border-border py-6 text-sm text-muted-foreground">
          Loading this Space…
        </p>
      ) : view.kind === "failed" ? null : view.kind === "empty" ? (
        <EmptySpace
          canCreate={canCreate}
          creating={docs.creating}
          onNew={(kind) => void create(kind)}
          onNewFromTemplate={() => setTemplatePickerOpen(true)}
          onImportFile={() => void importToSpace()}
          onMoveHere={() => setMovingHere(true)}
          onChooseFiles={() => void added.choose(place)}
        />
      ) : (
        <>
          <HomeToolbar
            tabs={spaceTabs.map((each) => ({ ...each, count: counts[each.tab] }))}
            tabsLabel="Kinds"
            filters={filters}
            searchLabel="Search this Space"
            action={
              canCreate ? (
                <NewMenu creating={docs.creating}>
                  <NewMenuItems
                    onNew={(kind) => void create(kind)}
                    onChooseFiles={() => void added.choose(place)}
                  >
                    <NewMenuAction
                      icon={LayoutTemplateIcon}
                      label="New from template…"
                      onSelect={() => setTemplatePickerOpen(true)}
                    />
                    <NewMenuAction
                      icon={FileUpIcon}
                      label="Import file…"
                      onSelect={() => void importToSpace()}
                    />
                    <NewMenuAction
                      icon={ArrowRightIcon}
                      label="Move a document here…"
                      onSelect={() => setMovingHere(true)}
                    />
                    {canMakeFolder ? (
                      <NewMenuAction
                        icon={FolderPlusIcon}
                        label="New folder"
                        onSelect={newFolder}
                      />
                    ) : null}
                  </NewMenuItems>
                </NewMenu>
              ) : null
            }
          />
          <HomeRows
            items={rows.items}
            place={rows.whole ? place : null}
            added={{
              files: added.files,
              onTheWay: filters.query.trim() === "" ? filesOfTab(onTheWay, filters.tab) : [],
            }}
            menus={menus}
            column={lastEditedByColumn(viewerId)}
            unsentDocIds={docs.workspace?.unsentDocIds ?? []}
            hereNowOf={docs.spaces.hereNowOf}
            onOpen={docs.open}
            query={filters.query}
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
      {dialogs}
    </HomeFrame>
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
      <span className="text-detail text-muted-foreground @max-[760px]:hidden group-data-[narrow]/space:hidden">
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
        <span className="text-xs font-semibold text-muted-foreground">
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

/** Who made each document's latest edit; nobody where none is recorded. */
const lastEditedByColumn = (viewerId: string): HomeColumn => ({
  heading: "Last edited by",
  cell: (doc) => {
    const editor = doc.editedBy ?? null;
    return editor === null ? null : (
      <PersonCell userId={editor.userId} name={editor.name}>
        {editedByName(doc, viewerId)}
      </PersonCell>
    );
  },
  words: (doc) => editedByName(doc, viewerId),
});

const firstSteps: Readonly<
  Record<CreatableDocKind, { readonly title: string; readonly line: string }>
> = {
  doc: { title: "New doc", line: "Write notes or a plan together." },
  slides: { title: "New slides", line: "Build a deck to present." },
  sheets: { title: "New sheet", line: "Track numbers and make charts." },
  whiteboard: { title: "New whiteboard", line: "Think out loud together." },
};

/**
 * The empty Space's next step (board A3), for who may make one: New doc,
 * New slides, New sheet, New whiteboard, or moving a document they already have here.
 */
function EmptySpace({
  canCreate,
  creating,
  onNew,
  onNewFromTemplate,
  onImportFile,
  onMoveHere,
  onChooseFiles,
}: {
  canCreate: boolean;
  creating: boolean;
  onNew: (kind: CreatableDocKind) => void;
  onNewFromTemplate: () => void;
  onImportFile: () => void;
  onMoveHere: () => void;
  onChooseFiles: () => void;
}) {
  return (
    <div className="flex flex-col gap-4 border-t border-border pt-8">
      <h2 className="text-message font-medium text-foreground">
        {canCreate ? "Nothing here yet. Start with one of these." : "Nothing here yet."}
      </h2>
      {canCreate ? (
        <div className="grid grid-cols-4 gap-3 @max-[760px]:grid-cols-1">
          {creatableDocKinds.map((kind) => (
            <button
              key={kind}
              type="button"
              disabled={creating}
              onClick={() => onNew(kind)}
              className="flex flex-col items-start gap-2.5 rounded-lg border border-border bg-card p-4 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
            >
              <KindTile kind={kind} size="card" />
              <span className="text-sm font-semibold text-foreground">
                {firstSteps[kind].title}
              </span>
              <span className="text-detail text-muted-foreground">{firstSteps[kind].line}</span>
            </button>
          ))}
        </div>
      ) : null}
      {canCreate ? <BringFiles onChoose={onChooseFiles} /> : null}
      {canCreate ? (
        <div className="flex flex-wrap items-center gap-4">
          <button
            type="button"
            disabled={creating}
            onClick={onNewFromTemplate}
            className="flex items-center gap-1.5 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <LayoutTemplateIcon aria-hidden="true" strokeWidth={2} className="size-3.5" />
            New from template…
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={onImportFile}
            className="flex items-center gap-1.5 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
          >
            <FileUpIcon aria-hidden="true" strokeWidth={2} className="size-3.5" />
            Import file…
          </button>
          <button
            type="button"
            onClick={onMoveHere}
            className="flex items-center gap-1.5 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ArrowRightIcon aria-hidden="true" strokeWidth={2.2} className="size-3.5" />
            Or move a document you already have into this Space
          </button>
        </div>
      ) : null}
    </div>
  );
}
