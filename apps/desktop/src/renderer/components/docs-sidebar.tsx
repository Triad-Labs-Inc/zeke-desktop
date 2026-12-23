import {
  CloudOffIcon,
  FileTextIcon,
  FileUpIcon,
  FolderIcon,
  HashIcon,
  LayoutTemplateIcon,
  LockIcon,
  PlusIcon,
  UsersIcon,
} from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { isConversation } from "../lib/conversations.ts";
import {
  type DocsChannel,
  type DocsSpaceGroup,
  docSectionOf,
  docsTree,
  docTitleOf,
  shownRows,
  spaceDocsShownBeforeMore,
  unsentMissingDocIds,
} from "../lib/docsSidebar.ts";
import { useDocsSidebarOpenState } from "../lib/docsSidebarPreferences.ts";
import { spacesListViewOf } from "../lib/spaces.ts";
import { type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { TemplatePickerDialog } from "./doc-template-picker.tsx";
import {
  DocMenuItems,
  DocRow,
  FolderMenu,
  GroupRow,
  hasDocActions,
  MoreRow,
  RowMenu,
} from "./docs-sidebar-rows.tsx";
import { SpaceIcon } from "./doc-kind-mark.tsx";
import { DocsSidebarTopRows } from "./docs-sidebar-top-rows.tsx";
import { Notice } from "./notice.tsx";
import { SpaceGroupRow } from "./space-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenuItem } from "./ui/dropdown-menu.tsx";

/**
 * The Docs place's sidebar, from the boards "1 · Private: only you",
 * "3 · Shared: everything the workspace can see" and A1 "Where Spaces
 * live": Search docs and Recents (`docs-sidebar-top-rows.tsx`), Private (its docs, then the person's folders, each opening onto
 * its docs), then Spaces (one group per Space, its documents under it; a
 * Space where the person can only view or comment says so in grey), then
 * Shared in channels (the docs shared with people only, then one group
 * per channel), Not synced (only while a doc the list lost still has
 * unsent edits), and New (a doc) pinned at the foot. The Private and Shared
 * in channels headings open their section's newest doc; the Spaces
 * heading opens the Spaces overview, and + beside it Create a Space; a
 * Space opens its home and its group. Long lists end in a quiet "N more".
 * Which folders and channel groups are closed is remembered on this
 * computer (`docsSidebarPreferences.ts`).
 */
export function DocsSidebar({
  entry,
  channels,
  docs,
  pages,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  docs: DocsController;
  pages: WorkspacePageController;
}) {
  const workspace = docs.workspace;
  const visibleChannels: Array<DocsChannel> = (channelsOf(channels, entry)?.channels ?? [])
    .filter((channel) => !isConversation(channel))
    .map((channel) => ({ id: channel.id, name: channel.name, visibility: channel.visibility }));
  const spaceList = docs.spaces.workspace;
  const tree = docsTree(
    workspace?.docs ?? [],
    workspace?.folders ?? [],
    visibleChannels,
    (spaceList?.spaces ?? []).map((space) => ({
      id: space.id,
      name: space.name,
      role: space.role,
    })),
  );
  // Spaces start closed; the one shown and those the person opened show their docs.
  const [openSpaces, setOpenSpaces] = useState<ReadonlyArray<string>>([]);
  const openState = useDocsSidebarOpenState(entry.accountId, entry.workspace.id);
  const [expanded, setExpanded] = useState<ReadonlyArray<string>>([]);
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const [templateTarget, setTemplateTarget] = useState<{ readonly folderId: string | null } | null>(
    null,
  );
  const privateHeading = useId();
  const sharedHeading = useId();
  const spacesHeading = useId();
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
  const current = workspace?.docs.find((doc) => doc.id === docs.openDocId);
  const folders = workspace?.folders ?? [];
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
  const openSpace = (spaceId: string) => {
    leaveSearch();
    setOpenSpaces((ids) => (ids.includes(spaceId) ? ids : [...ids, spaceId]));
    docs.showSpaces({ kind: "space", spaceId });
  };
  const createDoc = (folderId: string | null) => {
    leaveSearch();
    void docs.createDoc(folderId);
  };

  const docRow = (doc: DocEncoded) => (
    <DocRow
      key={doc.id}
      doc={doc}
      current={doc.id === currentId}
      unsent={unsent.has(doc.id)}
      hereNow={docs.spaces.hereNowOf(doc)}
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
    shownBeforeMore?: number,
  ) => {
    const { shown, more } = shownRows(docsInList, expanded.includes(listKey), shownBeforeMore);
    return (
      <>
        {shown.map(docRow)}
        <MoreRow count={more} onShow={() => setExpanded((keys) => [...keys, listKey])} />
      </>
    );
  };

  const loading =
    workspace === undefined || (workspace.status === "loading" && !workspace.fromCache);
  const failed = workspace?.status === "error" && workspace.docs.length === 0;
  const privateEmpty = tree.privateDocs.length === 0 && tree.folders.length === 0;
  const sharedEmpty = tree.peopleDocs.length === 0 && tree.channelGroups.length === 0;
  const { loading: spacesLoading, failed: spacesFailed } = spacesListViewOf(spaceList);
  const currentSection =
    current === undefined ? undefined : docSectionOf(current, spaceList?.spaces ?? []);
  const spaceGroup = ({ space, docs: inSpace, roleHint }: DocsSpaceGroup) => {
    const open = openSpaces.includes(space.id);
    return (
      <SpaceGroupRow
        key={space.id}
        name={space.name}
        roleHint={roleHint}
        open={open}
        current={space.id === currentSpaceId}
        onOpenChange={(next) =>
          setOpenSpaces((ids) =>
            next ? [...ids, space.id] : ids.filter((each) => each !== space.id),
          )
        }
        onOpenSpace={() => openSpace(space.id)}
      >
        <ul aria-label={space.name} className="flex flex-col gap-px pt-px">
          {inSpace.length === 0 ? (
            <li className="flex h-7 items-center pr-2 pl-[26px] text-[13px]/5 text-muted-foreground">
              No documents yet
            </li>
          ) : (
            rows(`space ${space.id}`, inSpace, spaceDocsShownBeforeMore)
          )}
        </ul>
      </SpaceGroupRow>
    );
  };

  return (
    <>
      <div className="flex items-center gap-1 px-2">
        <h2 className="min-w-0 flex-1 truncate font-display text-[15px]/5 font-bold text-sidebar-foreground">
          Docs
        </h2>
      </div>
      {docs.notice === null ? null : (
        <div className="-mt-2 px-2 text-[13px]/4">
          <Notice text={docs.notice} />
        </div>
      )}
      <nav
        aria-label="Docs"
        className="-mt-2 flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]"
      >
        <DocsSidebarTopRows
          accountId={entry.accountId}
          workspaceId={entry.workspace.id}
          docs={workspace?.docs ?? []}
          onOpenDoc={openDoc}
        />
        {failed ? (
          <div className="flex flex-wrap items-center gap-x-2 px-2 py-1.5 text-[13px]/4">
            <p className="text-muted-foreground">
              {workspace.error ?? "Zeke could not load your docs."}
            </p>
            <Button variant="link" className="h-auto p-0" onClick={docs.reload}>
              Try again
            </Button>
          </div>
        ) : null}
        <section aria-labelledby={privateHeading} className="flex flex-col">
          <SectionHeading
            id={privateHeading}
            icon={<LockIcon aria-hidden="true" className="size-3" strokeWidth={2.2} />}
            label="Private"
            active={currentSection === "private"}
            onOpen={() => {
              if (tree.newestPrivate !== undefined) {
                openDoc(tree.newestPrivate.id);
              }
            }}
            actions={
              <RowMenu
                label="Add to Private"
                icon={<PlusIcon aria-hidden="true" strokeWidth={2.2} />}
                align="end"
                className="size-6 shrink-0 text-muted-foreground [&_svg]:size-3.5"
              >
                {(then) => (
                  <>
                    <DropdownMenuItem onSelect={() => createDoc(null)}>New doc</DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => then(() => setTemplateTarget({ folderId: null }))}
                    >
                      New from template…
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() =>
                        then(() => {
                          leaveSearch();
                          void docs.importFiles({ folderId: null });
                        })
                      }
                    >
                      Import file…
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => then(() => setDialog({ kind: "new-folder" }))}
                    >
                      New folder
                    </DropdownMenuItem>
                  </>
                )}
              </RowMenu>
            }
          />
          <ul aria-labelledby={privateHeading} className="flex flex-col gap-px">
            {rows("private", tree.privateDocs)}
            {tree.folders.map(({ folder, docs: inFolder }) => (
              <GroupRow
                key={folder.id}
                icon={<FolderIcon aria-hidden="true" className="size-[15px]" strokeWidth={1.9} />}
                name={folder.name}
                open={openState.isFolderOpen(folder.id)}
                onOpenChange={(open) => openState.setFolderOpen(folder.id, open)}
                menu={
                  <FolderMenu
                    folder={folder}
                    onCreateDoc={createDoc}
                    onCreateFromTemplate={(folderId) => setTemplateTarget({ folderId })}
                    onImportFiles={(folderId) => {
                      leaveSearch();
                      void docs.importFiles({ folderId });
                    }}
                    ask={setDialog}
                  />
                }
              >
                <ul aria-label={folder.name} className="flex flex-col gap-px pt-px">
                  {rows(`folder ${folder.id}`, inFolder)}
                </ul>
              </GroupRow>
            ))}
          </ul>
          {privateEmpty && !loading ? <QuietLine>Only you can see the docs here.</QuietLine> : null}
          {loading ? <QuietLine status>Loading docs…</QuietLine> : null}
        </section>
        <section aria-labelledby={spacesHeading} className="flex flex-col pt-3">
          <SectionHeading
            id={spacesHeading}
            icon={<SpaceIcon className="size-3" strokeWidth={2.2} />}
            label="Spaces"
            active={shownSpacesPage !== null || currentSection === "space"}
            selected={shownSpacesPage?.kind === "overview"}
            onOpen={() => {
              leaveSearch();
              docs.showSpaces({ kind: "overview" });
            }}
            actions={
              <Button
                variant="ghost"
                size="icon"
                aria-label="Create a Space"
                className="size-6 shrink-0 text-muted-foreground [&_svg]:size-3.5"
                onClick={() => {
                  leaveSearch();
                  docs.setCreateSpaceOpen(true);
                }}
              >
                <PlusIcon aria-hidden="true" strokeWidth={2.2} />
              </Button>
            }
          />
          {spacesFailed ? (
            <div className="flex flex-wrap items-center gap-x-2 py-1.5 pr-2 pl-[26px] text-[13px]/4">
              <p className="text-muted-foreground">{spaceList?.error}</p>
              <Button variant="link" className="h-auto p-0" onClick={docs.spaces.reload}>
                Try again
              </Button>
            </div>
          ) : null}
          <ul aria-labelledby={spacesHeading} className="flex flex-col gap-px">
            {tree.spaceGroups.map(spaceGroup)}
          </ul>
          {tree.spaceGroups.length === 0 && !spacesLoading && !spacesFailed ? (
            <QuietLine>Spaces you are in show here.</QuietLine>
          ) : null}
          {spacesLoading && !loading ? <QuietLine status>Loading Spaces…</QuietLine> : null}
        </section>
        <section aria-labelledby={sharedHeading} className="flex flex-col pt-3">
          <SectionHeading
            id={sharedHeading}
            icon={<UsersIcon aria-hidden="true" className="size-3" strokeWidth={2.2} />}
            label="Shared in channels"
            active={currentSection === "shared"}
            onOpen={() => {
              if (tree.newestShared !== undefined) {
                openDoc(tree.newestShared.id);
              }
            }}
          />
          <ul aria-labelledby={sharedHeading} className="flex flex-col gap-px">
            {rows("shared", tree.peopleDocs)}
            {tree.channelGroups.map(({ channel, docs: inChannel }) => (
              <GroupRow
                key={channel.id}
                icon={
                  channel.visibility === "private" ? (
                    <LockIcon aria-hidden="true" className="size-[15px]" strokeWidth={2} />
                  ) : (
                    <HashIcon aria-hidden="true" className="size-[15px]" strokeWidth={2} />
                  )
                }
                name={channel.name}
                open={openState.isChannelOpen(channel.id)}
                onOpenChange={(open) => openState.setChannelOpen(channel.id, open)}
              >
                <ul aria-label={channel.name} className="flex flex-col gap-px pt-px">
                  {rows(`channel ${channel.id}`, inChannel)}
                </ul>
              </GroupRow>
            ))}
          </ul>
          {sharedEmpty && !loading ? (
            <QuietLine>Docs shared with you or your channels show here.</QuietLine>
          ) : null}
        </section>
        {unsentMissing.length === 0 ? null : (
          <section aria-labelledby={unsentHeading} className="flex flex-col pt-3">
            <h3
              id={unsentHeading}
              className="flex h-7 items-center gap-1.5 px-2.5 text-xs/4 font-semibold text-muted-foreground [&_svg]:shrink-0"
            >
              <CloudOffIcon aria-hidden="true" className="size-3" strokeWidth={2.2} />
              <span className="truncate">Not synced</span>
            </h3>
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
      <NewDocButton
        pending={docs.creating}
        onCreate={() => createDoc(null)}
        onNewFromTemplate={() => setTemplateTarget({ folderId: null })}
        onImportFile={() => {
          leaveSearch();
          void docs.importFiles({ folderId: null });
        }}
      />
      <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
      <TemplatePickerDialog
        open={templateTarget !== null}
        disabled={docs.creating}
        onSelect={(template) => {
          leaveSearch();
          void docs.createDocFromTemplate(template.id, {
            folderId: templateTarget?.folderId ?? null,
          });
        }}
        onClose={() => setTemplateTarget(null)}
      />
    </>
  );
}

/**
 * A section's heading, 28 high: its icon and name, which open the
 * section's newest doc; bold and dark while the open doc is in it.
 */
function SectionHeading({
  id,
  icon,
  label,
  active,
  selected = false,
  onOpen,
  actions,
}: {
  id: string;
  icon: ReactNode;
  label: string;
  active: boolean;
  /** The page the heading opens is on screen (the Spaces overview): it takes the selection. */
  selected?: boolean;
  onOpen: () => void;
  actions?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex h-7 shrink-0 items-center gap-1 rounded-sm pr-1",
        selected && "bg-sidebar-accent",
      )}
    >
      <h3 id={id} className="flex min-w-0 flex-1">
        <button
          type="button"
          onClick={onOpen}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-sm px-2.5 text-left text-xs/4 font-semibold",
            "hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            "[&_svg]:shrink-0",
            active ? "text-sidebar-foreground" : "text-muted-foreground",
          )}
        >
          {icon}
          <span className="truncate">{label}</span>
        </button>
      </h3>
      {actions}
    </div>
  );
}

/**
 * A doc the list no longer has, whose edits were never synced: its page
 * offers to save them as a new private doc or discard them. Its title went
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
          "flex h-[30px] w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 pl-[26px] text-left text-sm/5 font-medium text-sidebar-foreground",
          "hover:not-aria-[current=page]:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          "aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-semibold",
          "[&_svg]:shrink-0 [&_svg]:text-muted-foreground aria-[current=page]:[&_svg]:text-sidebar-foreground",
        )}
      >
        <FileTextIcon aria-hidden="true" className="size-[15px]" strokeWidth={1.9} />
        <span className="min-w-0 flex-1 truncate">Unsent edits</span>
      </button>
    </li>
  );
}

/**
 * Footer creation bar pinned under the lists: New (a blank Private doc,
 * opened with its title focused), New from template, and Import file.
 */
function NewDocButton({
  pending,
  onCreate,
  onNewFromTemplate,
  onImportFile,
}: {
  pending: boolean;
  onCreate: () => void;
  onNewFromTemplate: () => void;
  onImportFile: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1 pt-1">
      <button
        type="button"
        aria-label="New doc"
        disabled={pending}
        onClick={onCreate}
        className={cn(
          "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-sm px-2.5 text-left text-sm/5 font-medium text-sidebar-foreground",
          "hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-60",
        )}
      >
        <PlusIcon
          aria-hidden="true"
          strokeWidth={2.2}
          className="size-[15px] text-muted-foreground"
        />
        New
      </button>
      <button
        type="button"
        aria-label="New from template"
        title="New from template"
        disabled={pending}
        onClick={onNewFromTemplate}
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-sm text-muted-foreground",
          "hover:bg-accent hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-60",
        )}
      >
        <LayoutTemplateIcon aria-hidden="true" strokeWidth={2} className="size-4" />
      </button>
      <button
        type="button"
        aria-label="Import file"
        title="Import file (.md, .html, .txt)"
        disabled={pending}
        onClick={onImportFile}
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-sm text-muted-foreground",
          "hover:bg-accent hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-60",
        )}
      >
        <FileUpIcon aria-hidden="true" strokeWidth={2} className="size-4" />
      </button>
    </div>
  );
}

function QuietLine({ status = false, children }: { status?: boolean; children: ReactNode }) {
  return (
    <p
      role={status ? "status" : undefined}
      className="py-1.5 pr-2 pl-[26px] text-[13px]/5 text-muted-foreground"
    >
      {children}
    </p>
  );
}
