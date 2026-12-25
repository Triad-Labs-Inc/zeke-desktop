import { CloudOffIcon, FileTextIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import {
  type DocsSpaceGroup,
  docsTree,
  docTitleOf,
  isSharedByYou,
  shownRows,
  spaceDocsShownBeforeMore,
  spaceMarkOf,
  unsentMissingDocIds,
} from "../lib/docsSidebar.ts";
import { useDocsSidebarOpenState } from "../lib/docsSidebarPreferences.ts";
import { docsListViewOf, spacesListViewOf } from "../lib/spaces.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { SpacesPage } from "../lib/useSpaces.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import {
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
import { SpaceIcon } from "./doc-kind-mark.tsx";
import { DocsSidebarTopRows } from "./docs-sidebar-top-rows.tsx";
import { newMenuClass, PersonalNewItems } from "./documents-home.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SpaceGroupRow } from "./space-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";

/**
 * The Spaces place's sidebar (board 14): its title, which opens the Spaces
 * overview, with + for a new Space; Search docs, Recents and Shared with me
 * (`docs-sidebar-top-rows.tsx`); then one list of Spaces: Personal first
 * (the person's own docs, then their folders), then the others, each
 * opening onto its documents and its home. What goes where is
 * `docsSidebar.ts`'s to say.
 *
 * Under the list, only while there are any: docs whose Space the list does
 * not have yet, and docs the list lost that still have unsent edits, so
 * both stay reachable. New (a document or folder in Personal, or a Space)
 * is pinned at the foot. Long lists end in a quiet "N more". Whether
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
  const folders = workspace?.folders ?? [];
  const tree = docsTree(workspace?.docs ?? [], folders, spaceList?.spaces ?? []);
  // Spaces start closed; the one shown and those the person opened show their docs.
  const [openSpaces, setOpenSpaces] = useState<ReadonlyArray<string>>([]);
  const openState = useDocsSidebarOpenState(entry.accountId, entry.workspace.id);
  const [expanded, setExpanded] = useState<ReadonlyArray<string>>([]);
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const unplacedHeading = useId();
  const unsentHeading = useId();
  const unsent = new Set(workspace?.unsentDocIds ?? []);
  const unsentMissing = unsentMissingDocIds(workspace?.docs ?? [], workspace?.unsentDocIds ?? []);
  const role = entry.workspace.role;
  const currentId = pages.page === "docs" ? docs.openDocId : null;
  const shownSpacesPage = pages.page === "docs" && docs.openDocId === null ? docs.spacesPage : null;
  const currentSpaceId = shownSpacesPage?.kind === "space" ? shownSpacesPage.spaceId : null;
  // The Space shown opens when it comes to be shown; the person may still close it there.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  if (currentSpaceId !== openedFor) {
    setOpenedFor(currentSpaceId);
    if (currentSpaceId !== null && !openSpaces.includes(currentSpaceId)) {
      setOpenSpaces([...openSpaces, currentSpaceId]);
    }
  }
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
  const show = (page: SpacesPage) => {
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
  const createDoc = (folderId: string | null, kind?: CreatableDocKind) => {
    leaveSearch();
    void docs.createDoc(folderId, kind);
  };
  const createSpace = () => {
    leaveSearch();
    docs.setCreateSpaceOpen(true);
  };
  const newItems = (then: (run: () => void) => void) => (
    <PersonalNewItems
      // After the menu gave the focus back, which the new document's title then takes.
      onNew={(kind) => then(() => createDoc(null, kind))}
      onNewFolder={() => then(() => setDialog({ kind: "new-folder" }))}
      onNewSpace={() => then(createSpace)}
    />
  );

  const docRow = (doc: DocEncoded, indent: RowIndent) => (
    <DocRow
      key={doc.id}
      doc={doc}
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
                folders={folders}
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
  /** A list's rows, then "N more" until it is expanded. */
  const rows = (
    listKey: string,
    docsInList: ReadonlyArray<DocEncoded>,
    { shownBeforeMore, indent = "space" }: { shownBeforeMore?: number; indent?: RowIndent } = {},
  ) => {
    const { shown, more } = shownRows(docsInList, expanded.includes(listKey), shownBeforeMore);
    return (
      <>
        {shown.map((doc) => docRow(doc, indent))}
        <MoreRow
          count={more}
          indent={indent}
          onShow={() => setExpanded((keys) => [...keys, listKey])}
        />
      </>
    );
  };

  const { loading, failed } = docsListViewOf(workspace);
  const nothingRead = failed && workspace?.docs.length === 0;
  const { loading: spacesLoading, failed: spacesFailed } = spacesListViewOf(spaceList);
  const { personal } = tree;
  const personalEmpty = personal.docs.length === 0 && personal.folders.length === 0;
  const personalShown = shownSpacesPage?.kind === "personal";
  const personalGroup = (
    <SpaceGroupRow
      name="Personal"
      icon={
        // 18 across, in the 16 a Space's icon takes.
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
      <ul aria-label="Personal" className="flex flex-col gap-px pt-px">
        {rows("personal", personal.docs)}
        {personal.folders.map(({ folder, docs: inFolder }) => (
          <FolderRow
            key={folder.id}
            name={folder.name}
            open={openState.isFolderOpen(folder.id)}
            onOpenChange={(open) => openState.setFolderOpen(folder.id, open)}
            menu={<FolderMenu folder={folder} onCreateDoc={createDoc} ask={setDialog} />}
          >
            <ul aria-label={folder.name} className="flex flex-col gap-px pt-px">
              {rows(`folder ${folder.id}`, inFolder, { indent: "folder" })}
            </ul>
          </FolderRow>
        ))}
        {personalEmpty && !nothingRead ? (
          <QuietRow status={loading}>
            {loading ? "Loading docs…" : "Only you can see the docs here."}
          </QuietRow>
        ) : null}
      </ul>
    </SpaceGroupRow>
  );
  const spaceGroup = ({ space, docs: inSpace }: DocsSpaceGroup) => {
    const open = openSpaces.includes(space.id);
    const current = space.id === currentSpaceId;
    return (
      <SpaceGroupRow
        key={space.id}
        name={space.name}
        icon={
          <SpaceIcon
            className={cn(
              "size-4",
              current || open ? "text-sidebar-foreground" : "text-muted-foreground",
            )}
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
      >
        <ul aria-label={space.name} className="flex flex-col gap-px pt-px">
          {inSpace.length === 0 ? (
            <QuietRow>No documents yet</QuietRow>
          ) : (
            rows(`space ${space.id}`, inSpace, { shownBeforeMore: spaceDocsShownBeforeMore })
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
            aria-current={shownSpacesPage?.kind === "overview" ? "page" : undefined}
            onClick={() => show({ kind: "overview" })}
            className="-mx-1 min-w-0 truncate rounded-sm px-1 text-heading font-semibold text-sidebar-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
          >
            Spaces
          </button>
        </h2>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="New Space"
          className="shrink-0 text-muted-foreground [&_svg]:size-4"
          onClick={createSpace}
        >
          <PlusIcon aria-hidden="true" strokeWidth={2.2} />
        </Button>
      </div>
      {docs.notice === null ? null : (
        <div className="-mt-2 px-2 text-detail">
          <Notice text={docs.notice} />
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
        <ul aria-label="Spaces" className="flex flex-col gap-px">
          {personalGroup}
          {tree.spaces.map(spaceGroup)}
        </ul>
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
            <FootHeading id={unplacedHeading} icon={<SpaceIcon className="size-3" />}>
              In a Space not loaded yet
            </FootHeading>
            <ul aria-labelledby={unplacedHeading} className="flex flex-col gap-px">
              {rows("unplaced", tree.unplaced)}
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
      <NewButton pending={docs.creating}>{newItems}</NewButton>
      <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
    </>
  );
}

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

/** New, pinned under the list (boards A1 and 9), and its menu; `children` as {@link RowMenu}'s. */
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
          <button
            ref={afterMenu.trigger}
            type="button"
            disabled={pending}
            className={cn(
              "flex h-8 w-full shrink-0 items-center gap-2 rounded-sm px-2.5 text-left text-sm font-normal text-sidebar-foreground",
              "hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-60 aria-expanded:bg-accent",
            )}
          />
        }
      >
        <PlusIcon
          aria-hidden="true"
          strokeWidth={2.2}
          className="size-[15px] text-muted-foreground"
        />
        New
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className={newMenuClass}>
        {children(afterMenu.afterClose)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A line in place of a list's rows. */
function QuietRow({ status = false, children }: { status?: boolean; children: ReactNode }) {
  return (
    <li className="flex min-h-7 items-center py-1 pr-2 pl-7 text-detail text-muted-foreground">
      <span role={status ? "status" : undefined}>{children}</span>
    </li>
  );
}
