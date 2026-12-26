import {
  ChevronDownIcon,
  CloudOffIcon,
  FileTextIcon,
  FileUpIcon,
  LayoutTemplateIcon,
  PlusIcon,
  ShapesIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import {
  type DocPlace,
  type DocsSpaceGroup,
  docsTree,
  isArranged,
  itemsOfDocs,
  type PlaceItem,
  refOf,
  samePlace,
  shownItems,
} from "../lib/arrangedPlaces.ts";
import { filesNotAddedElsewhere, filesOnTheWay, withFilesOnTheWay } from "../lib/addedFiles.ts";
import type { DropRow } from "../lib/dropRules.ts";
import {
  docsShownBeforeMore,
  docTitleOf,
  isSharedByYou,
  spaceDocsShownBeforeMore,
  spaceMarkOf,
  unsentMissingDocIds,
} from "../lib/docsSidebar.ts";
import { useDocsSidebarOpenState } from "../lib/docsSidebarPreferences.ts";
import { docsListViewOf, placeOfSpacesPage, spacesListViewOf } from "../lib/spaces.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { SpacesPage } from "../lib/useSpaces.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { canStep, dropRowClass, StepMenuItems, useDropTarget } from "./arranging.tsx";
import { useArrangingState } from "./arranging-context.ts";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { FilesNotAdded } from "./added-files.tsx";
import { TemplatePickerDialog } from "./doc-template-picker.tsx";
import {
  AddedFileRow,
  DocMenuItems,
  DocRow,
  FolderMenu,
  FolderRow,
  hasDocActions,
  MoreRow,
  type RowIndent,
  RowMenu,
  rowMenuButtonClass,
} from "./docs-sidebar-rows.tsx";
import { DocsSidebarTopRows } from "./docs-sidebar-top-rows.tsx";
import { NewMenuAction, newMenuClass, PersonalNewItems } from "./documents-home.tsx";
import { createInFolder } from "./home-menus.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SpaceGroupRow } from "./space-sidebar-rows.tsx";
import { SpaceTile } from "./space-tile.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/**
 * The Spaces place's sidebar (board 14): its title, which opens the Spaces
 * page, with New (a document or folder in Personal, or a Space); Search
 * docs, Recents and Shared with me (`docs-sidebar-top-rows.tsx`); then one
 * list of Spaces: Personal first (the person's own docs and folders), then
 * the others in the person's own order, each opening onto its documents and
 * folders and its home, and New Space. What goes where, and in which order,
 * is `arrangedPlaces.ts`'s to say; `arranging.tsx` drags it.
 *
 * Under the list, only while there are any: docs whose Space the list does
 * not have yet, and docs the list lost that still have unsent edits, so
 * both stay reachable. Long lists end in a quiet "N more". Whether
 * Personal and its folders are closed is remembered on this computer
 * (`docsSidebarPreferences.ts`).
 */
export function DocsSidebar({
  entry,
  viewerName,
  docs,
  pages,
}: {
  entry: AccountWorkspace;
  /** The person's name, for Personal's face. */
  viewerName: string;
  docs: DocsController;
  pages: WorkspacePageController;
}) {
  const workspace = docs.workspace;
  const spaceList = docs.spaces.workspace;
  const tree = docsTree(docs.lists);
  const arranging = useArrangingState();
  const lastMoved = arranging?.lastMoved ?? null;
  // Spaces start closed; the one shown and those the person opened show their docs.
  const [openSpaces, setOpenSpaces] = useState<ReadonlyArray<string>>([]);
  const openState = useDocsSidebarOpenState(entry.accountId, entry.workspace.id);
  const [expanded, setExpanded] = useState<ReadonlyArray<string>>([]);
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const [templateTarget, setTemplateTarget] = useState<{
    readonly folderId: string | null;
    readonly spaceId?: string | null;
  } | null>(null);
  const unplacedHeading = useId();
  const unsentHeading = useId();
  const unsent = new Set(workspace?.unsentDocIds ?? []);
  const unsentMissing = unsentMissingDocIds(workspace?.docs ?? [], workspace?.unsentDocIds ?? []);
  const role = entry.workspace.role;
  const currentId = pages.page === "docs" ? docs.openDocId : null;
  const pageShown = pages.page === "docs" && docs.openDocId === null;
  const shownSpacesPage = pageShown ? docs.spacesPage : null;
  const currentSpaceId = shownSpacesPage?.kind === "space" ? shownSpacesPage.spaceId : null;
  // The Space shown opens when it comes to be shown; the person may still close it there.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  if (currentSpaceId !== openedFor) {
    setOpenedFor(currentSpaceId);
    if (currentSpaceId !== null && !openSpaces.includes(currentSpaceId)) {
      setOpenSpaces([...openSpaces, currentSpaceId]);
    }
  }
  // Files dropped on a closed place open it, so they show up at once.
  const [openedForFiles, setOpenedForFiles] = useState<ReadonlyArray<string>>([]);
  const newlyAdded = docs.added.files.filter(
    ({ id, status }) => status === "adding" && !openedForFiles.includes(id),
  );
  if (newlyAdded.length > 0) {
    setOpenedForFiles([...openedForFiles, ...newlyAdded.map(({ id }) => id)]);
    const spaceIds = newlyAdded.flatMap(({ place }) =>
      place.kind === "space" ? place.spaceId : [],
    );
    setOpenSpaces([...new Set([...openSpaces, ...spaceIds])]);
  }
  const openPlaceOf = useRef((_fileId: string) => {});
  useLayoutEffect(() => {
    openPlaceOf.current = (fileId) => {
      const place = docs.added.files.find(({ id }) => id === fileId)?.place;
      if (place !== undefined) openState.openPlace(place);
    };
  });
  // Those dropped together have one place: the last one's.
  const lastAdded = openedForFiles.at(-1);
  useEffect(() => {
    if (lastAdded !== undefined) openPlaceOf.current(lastAdded);
  }, [lastAdded]);
  // Search results cover the main column: opening or creating a doc leaves them.
  const leaveSearch = () => {
    if (pages.search !== null) {
      pages.closeSearch();
    }
  };
  const openDoc = (docId: string) => {
    leaveSearch();
    docs.open(docId);
  };
  const show = (page: SpacesPage | null) => {
    leaveSearch();
    docs.showSpaces(page);
  };
  const openSpace = (spaceId: string) => {
    setOpenSpaces((ids) => (ids.includes(spaceId) ? ids : [...ids, spaceId]));
    show({ kind: "space", spaceId });
  };
  const openPersonal = () => {
    openState.setPersonalOpen(true);
    show({ kind: "personal" });
  };
  const createDoc = (kind: CreatableDocKind) => {
    leaveSearch();
    void docs.createDoc(null, kind);
  };
  const createSpace = () => {
    leaveSearch();
    docs.setCreateSpaceOpen(true);
  };
  const newItems = (then: (run: () => void) => void) => (
    <PersonalNewItems
      // After the menu gave the focus back, which the new document's title then takes.
      onNew={(kind) => then(() => createDoc(kind))}
      onChooseFiles={() => then(() => void docs.added.choose(personalTop))}
      onNewFolder={() => then(() => setDialog({ kind: "new-folder" }))}
      onNewSpace={() => then(createSpace)}
    >
      <NewMenuAction
        icon={LayoutTemplateIcon}
        label="New from template…"
        onSelect={() => then(() => setTemplateTarget({ folderId: null }))}
      />
      <NewMenuAction
        icon={FileUpIcon}
        label="Import file…"
        onSelect={() =>
          then(() => {
            leaveSearch();
            void docs.importFiles({ folderId: null });
          })
        }
      />
    </PersonalNewItems>
  );

  const docRow = (doc: DocEncoded, indent: RowIndent, row: DropRow | null) => (
    <DocRow
      key={doc.id}
      doc={doc}
      row={row}
      current={doc.id === currentId}
      unsent={unsent.has(doc.id)}
      shared={isSharedByYou(doc)}
      hereNow={docs.spaces.hereNowOf(doc)}
      indent={indent}
      onOpen={() => openDoc(doc.id)}
      menu={
        hasDocActions(doc, role, docs) ? (
          <RowMenu label={`Options for ${docTitleOf(doc.title)}`}>
            {(then) => (
              <DocMenuItems
                doc={doc}
                arrangeable
                workspaceRole={role}
                docs={docs}
                then={then}
                ask={setDialog}
                onRename={() => setDialog({ kind: "rename-doc", docId: doc.id, title: doc.title })}
              />
            )}
          </RowMenu>
        ) : null
      }
    />
  );
  const folderRow = (
    item: Extract<PlaceItem, { readonly kind: "folder" }>,
    row: DropRow,
    last: boolean,
  ) => {
    const { folder } = item;
    const { place } = row;
    const inside: DocPlace = { ...place, folderId: folder.id };
    const space = place.kind === "space" ? docs.spaces.summaryOf(place.spaceId) : undefined;
    return (
      <FolderRow
        key={folder.id}
        row={row}
        last={last}
        name={folder.name}
        open={openState.isFolderOpen(folder.id)}
        onOpenChange={(open) => openState.setFolderOpen(folder.id, open)}
        menu={
          space !== undefined && space.role !== "edit" ? null : (
            <FolderMenu
              folder={folder}
              {...(space === undefined ? {} : { space })}
              onCreate={(kind) => {
                leaveSearch();
                void createInFolder(docs, folder.id, kind, space?.id);
              }}
              onChooseFiles={() => void docs.added.choose(inside)}
              onCreateFromTemplate={() =>
                setTemplateTarget({
                  folderId: folder.id,
                  ...(space === undefined ? {} : { spaceId: space.id }),
                })
              }
              onImportFiles={() => {
                leaveSearch();
                void docs.importFiles({
                  folderId: folder.id,
                  ...(space === undefined ? {} : { spaceId: space.id }),
                });
              }}
              ask={setDialog}
            />
          )
        }
      >
        <ul data-drop-list="" aria-label={folder.name} className="flex flex-col gap-px pt-px">
          {rows(inside, itemsOfDocs(item.docs), {
            indent: "folder",
            folder: row,
            ...(space === undefined ? {} : { docsBeforeMore: spaceDocsShownBeforeMore }),
          })}
        </ul>
      </FolderRow>
    );
  };
  /**
   * A list's rows, then "N more" until it is expanded, or something was put
   * past its first few. `place` is `null` for a list nobody arranges.
   */
  const rows = (
    place: DocPlace | null,
    items: ReadonlyArray<PlaceItem>,
    {
      docsBeforeMore = docsShownBeforeMore,
      indent = "space",
      folder,
    }: { docsBeforeMore?: number; indent?: RowIndent; folder?: DropRow } = {},
  ) => {
    const listKey = JSON.stringify(place);
    const folded = shownItems(items, false, docsBeforeMore);
    const movedPast =
      lastMoved !== null &&
      place !== null &&
      lastMoved.to !== null &&
      samePlace(lastMoved.to, place) &&
      items.some((item) => item.id === lastMoved.item.id) &&
      !folded.shown.some((item) => item.id === lastMoved.item.id);
    if (movedPast && !expanded.includes(listKey)) {
      setExpanded([...expanded, listKey]);
    }
    const { shown, more } =
      movedPast || expanded.includes(listKey) ? shownItems(items, true, docsBeforeMore) : folded;
    const ordered = place !== null && isArranged(items);
    const rowOf = (item: PlaceItem, at: DocPlace): DropRow => {
      const before = items[items.indexOf(item) - 1];
      return {
        place: at,
        item: refOf(item),
        previous: before === undefined ? null : refOf(before),
        open: item.kind === "folder" && openState.isFolderOpen(item.id),
        ...(folder === undefined ? {} : { folder }),
      };
    };
    const last = shown.at(-1);
    const onTheWay = place === null ? [] : filesOnTheWay(docs.added.files, place);
    return (
      <>
        {withFilesOnTheWay(shown, onTheWay).map((each) => {
          if ("file" in each) {
            return <AddedFileRow key={each.file.id} file={each.file} indent={indent} />;
          }
          const item = each.row;
          return item.kind === "doc" || place === null
            ? item.kind === "doc"
              ? docRow(item.doc, indent, ordered ? rowOf(item, place) : null)
              : null
            : folderRow(item, rowOf(item, place), ordered && more === 0 && item === last);
        })}
        <MoreRow
          count={more}
          indent={indent}
          last={ordered && last !== undefined ? rowOf(last, place) : null}
          onShow={() => setExpanded((keys) => [...keys, listKey])}
        />
      </>
    );
  };

  const isAddingTo = (place: DocPlace) => filesOnTheWay(docs.added.files, place).length > 0;
  // What was not added to the home on screen is said there.
  const shownHome = shownSpacesPage === null ? null : placeOfSpacesPage(shownSpacesPage);
  const notAdded = filesNotAddedElsewhere(docs.added.files, shownHome);

  const { loading, failed } = docsListViewOf(workspace);
  const nothingRead = failed && workspace?.docs.length === 0;
  const { loading: spacesLoading, failed: spacesFailed } = spacesListViewOf(spaceList);
  const { personal } = tree;
  const personalShown = shownSpacesPage?.kind === "personal";
  const personalGroup = (
    <SpaceGroupRow
      place={personalTop}
      previous={null}
      name="Personal"
      icon={
        // 18 across, in the 16 an icon takes.
        <span className="-mx-px flex">
          <InitialAvatar userId={entry.accountId} name={viewerName} size="2xs" />
        </span>
      }
      mark={null}
      open={openState.personalOpen}
      current={personalShown}
      onOpenChange={openState.setPersonalOpen}
      onOpenSpace={openPersonal}
      menu={
        <RowMenu
          label="Add to Personal"
          icon={<PlusIcon aria-hidden="true" strokeWidth={2.2} />}
          align="end"
          className={cn(rowMenuButtonClass, "[&_svg]:size-3.5")}
          contentClassName={newMenuClass}
        >
          {newItems}
        </RowMenu>
      }
    >
      <ul data-drop-list="" aria-label="Personal" className="flex flex-col gap-px pt-px">
        {rows(personalTop, personal)}
        {personal.length === 0 && !nothingRead && !isAddingTo(personalTop) ? (
          <QuietRow status={loading} place={personalTop}>
            {loading ? "Loading docs…" : "Only you can see the docs here."}
          </QuietRow>
        ) : null}
      </ul>
    </SpaceGroupRow>
  );
  const spaceGroup = ({ space, items }: DocsSpaceGroup, index: number) => {
    const place: DocPlace = { kind: "space", spaceId: space.id, folderId: null };
    const canEdit = space.role === "edit" && space.folders !== undefined;
    const open = openSpaces.includes(space.id);
    const current = space.id === currentSpaceId;
    return (
      <SpaceGroupRow
        key={space.id}
        place={place}
        previous={tree.spaces[index - 1]?.space.id ?? null}
        name={space.name}
        icon={
          // 18 across, in the 16 an icon takes, as Personal's face.
          <SpaceTile
            name={space.name}
            className={cn("-mx-px", (current || open) && "text-sidebar-foreground")}
          />
        }
        mark={spaceMarkOf(space)}
        open={open}
        current={current}
        onOpenChange={(next) =>
          setOpenSpaces((ids) =>
            next ? [...ids, space.id] : ids.filter((each) => each !== space.id),
          )
        }
        onOpenSpace={() => openSpace(space.id)}
        menu={
          canEdit || canStep(arranging, { kind: "space", id: space.id }) ? (
            <RowMenu label={`Options for ${space.name}`} align="end">
              {(then) => (
                <>
                  {canEdit ? (
                    <DropdownMenuItem
                      onSelect={() =>
                        then(() =>
                          setDialog({
                            kind: "new-folder",
                            space: { id: space.id, name: space.name },
                          }),
                        )
                      }
                    >
                      New folder
                    </DropdownMenuItem>
                  ) : null}
                  <StepMenuItems item={{ kind: "space", id: space.id }} then={then} />
                </>
              )}
            </RowMenu>
          ) : null
        }
      >
        <ul data-drop-list="" aria-label={space.name} className="flex flex-col gap-px pt-px">
          {items.length === 0 && !isAddingTo(place) ? (
            <QuietRow place={place}>No documents yet</QuietRow>
          ) : (
            rows(place, items, { docsBeforeMore: spaceDocsShownBeforeMore })
          )}
        </ul>
      </SpaceGroupRow>
    );
  };

  return (
    <>
      <div className="flex items-center gap-1 pr-1 pl-2">
        <h2 className="flex min-w-0 flex-1">
          <button
            type="button"
            aria-current={pageShown && docs.spacesPage === null ? "page" : undefined}
            onClick={() => show(null)}
            className="-mx-1 min-w-0 truncate rounded-sm px-1 text-heading font-semibold text-sidebar-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
          >
            Spaces
          </button>
        </h2>
        <NewButton pending={docs.creating}>{newItems}</NewButton>
      </div>
      {docs.notice === null ? null : (
        <div className="-mt-2 px-2 text-detail">
          <Notice text={docs.notice} />
        </div>
      )}
      {notAdded.length === 0 ? null : (
        <div className="-mt-2 shrink-0">
          <FilesNotAdded files={notAdded} added={docs.added} size="sidebar" />
        </div>
      )}
      <nav
        aria-label="Spaces"
        className="-mt-2 flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]"
      >
        <DocsSidebarTopRows
          accountId={entry.accountId}
          workspaceId={entry.workspace.id}
          docs={workspace?.docs ?? []}
          onOpenDoc={openDoc}
          sharedWithMeShown={shownSpacesPage?.kind === "shared-with-me"}
          onOpenSharedWithMe={() => show({ kind: "shared-with-me" })}
        />
        {nothingRead ? (
          <LoadFailed
            text={workspace?.error ?? "Zeke could not load your docs."}
            onTryAgain={docs.reload}
          />
        ) : null}
        <ul data-drop-list="" aria-label="Spaces" className="flex flex-col gap-px">
          {personalGroup}
          {tree.spaces.map(spaceGroup)}
        </ul>
        <button
          type="button"
          onClick={createSpace}
          // Its + stands under the Spaces' own squares.
          className="mt-px flex h-[30px] shrink-0 items-center gap-1.5 rounded-sm pr-2 pl-[26px] text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <PlusIcon aria-hidden="true" strokeWidth={2} className="size-[15px] shrink-0" />
          New Space
        </button>
        {spacesFailed ? (
          <LoadFailed
            text={spaceList?.error ?? "Zeke could not load your Spaces."}
            onTryAgain={docs.spaces.reload}
          />
        ) : null}
        {spacesLoading && !loading ? (
          <p role="status" className="px-2 py-1.5 text-detail text-muted-foreground">
            Loading Spaces…
          </p>
        ) : null}
        {tree.unplaced.length === 0 ? null : (
          <section aria-labelledby={unplacedHeading} className="flex flex-col pt-3">
            <FootHeading
              id={unplacedHeading}
              icon={<ShapesIcon aria-hidden="true" className="size-3" />}
            >
              In a Space not loaded yet
            </FootHeading>
            <ul aria-labelledby={unplacedHeading} className="flex flex-col gap-px">
              {rows(null, itemsOfDocs(tree.unplaced))}
            </ul>
          </section>
        )}
        {unsentMissing.length === 0 ? null : (
          <section aria-labelledby={unsentHeading} className="flex flex-col pt-3">
            <FootHeading
              id={unsentHeading}
              icon={<CloudOffIcon aria-hidden="true" className="size-3" strokeWidth={2.2} />}
            >
              Not synced
            </FootHeading>
            <ul aria-labelledby={unsentHeading} className="flex flex-col gap-px">
              {unsentMissing.map((docId) => (
                <UnsentRow
                  key={docId}
                  current={docId === currentId}
                  onOpen={() => openDoc(docId)}
                />
              ))}
            </ul>
          </section>
        )}
      </nav>
      {/* Outside the column, which a wider or narrower window can hide with a dialog open. */}
      {createPortal(
        <>
          <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
          <TemplatePickerDialog
            open={templateTarget !== null}
            disabled={docs.creating}
            onSelect={(template) => {
              leaveSearch();
              void docs.createDocFromTemplate(template.id, {
                folderId: templateTarget?.folderId ?? null,
                ...(templateTarget?.spaceId === undefined
                  ? {}
                  : { spaceId: templateTarget.spaceId }),
              });
            }}
            onClose={() => setTemplateTarget(null)}
          />
        </>,
        document.body,
      )}
    </>
  );
}

const personalTop: DocPlace = { kind: "personal", folderId: null };

/** Why a list could not be read, with Try again. */
function LoadFailed({ text, onTryAgain }: { text: string; onTryAgain: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 px-2 py-1.5 text-detail">
      <p className="text-muted-foreground">{text}</p>
      <Button variant="link" size="inline" onClick={onTryAgain}>
        Try again
      </Button>
    </div>
  );
}

/** The quiet heading of a group under the list of Spaces. */
function FootHeading({ id, icon, children }: { id: string; icon: ReactNode; children: ReactNode }) {
  return (
    <h3
      id={id}
      className="flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium text-muted-foreground [&_svg]:shrink-0"
    >
      {icon}
      <span className="truncate">{children}</span>
    </h3>
  );
}

/**
 * A doc the list no longer has, whose edits were never synced: its page
 * offers to save them as a new doc in Personal or discard them. Its title went
 * with the list, so the row names what is left.
 */
function UnsentRow({ current, onOpen }: { current: boolean; onOpen: () => void }) {
  return (
    <li>
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        className={cn(
          "flex h-[30px] w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 pl-7 text-left text-sm font-normal text-sidebar-foreground",
          "hover:not-aria-[current=page]:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          "aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium",
          "[&_svg]:shrink-0 [&_svg]:text-muted-foreground aria-[current=page]:[&_svg]:text-sidebar-foreground",
        )}
      >
        <FileTextIcon aria-hidden="true" className="size-[15px]" strokeWidth={1.9} />
        <span className="min-w-0 flex-1 truncate">Unsent edits</span>
      </button>
    </li>
  );
}

/** New beside the title, and its menu; `children` as {@link RowMenu}'s. */
function NewButton({
  pending,
  children,
}: {
  pending: boolean;
  children: (then: (run: () => void) => void) => ReactNode;
}) {
  const afterMenu = useAfterMenuClose();
  return (
    <DropdownMenu
      onOpenChange={afterMenu.onOpenChange}
      onOpenChangeComplete={afterMenu.onOpenChangeComplete}
    >
      <DropdownMenuTrigger
        render={
          <Button
            ref={afterMenu.trigger}
            variant="outline"
            size="sm"
            disabled={pending}
            className="shrink-0"
          />
        }
      >
        New
        <ChevronDownIcon aria-hidden="true" strokeWidth={2.4} className="size-3!" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={newMenuClass}>
        {children(afterMenu.afterClose)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A line in place of a list's rows; what is dropped on it goes in `place`. */
function QuietRow({
  status = false,
  place,
  children,
}: {
  status?: boolean;
  place: DocPlace;
  children: ReactNode;
}) {
  const { mark, drop } = useDropTarget((dragged) =>
    dragged.kind === "space" ? null : { spot: { kind: "into", place }, zone: "on" },
  );
  return (
    <li
      {...drop}
      className={cn(
        "flex min-h-7 items-center rounded-sm py-1 pr-2 pl-7 text-detail text-muted-foreground",
        dropRowClass(mark, false),
      )}
    >
      <span role={status ? "status" : undefined}>{children}</span>
    </li>
  );
}
