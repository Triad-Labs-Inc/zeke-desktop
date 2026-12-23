import type { WorkspaceRole } from "@zeke/shared";
import { ChevronRightIcon, EllipsisIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { DocEncoded, DocFolderEncoded } from "../../docsIpc.ts";
import { docMenuOf, docTitleOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { docKindOf } from "../lib/spaces.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useSpaceMembers } from "../lib/useSpaceMembers.ts";
import { cn } from "../lib/utils.ts";
import { HereNowBadge } from "./here-now-badge.tsx";
import type { DocDialogRequest } from "./doc-dialogs.tsx";
import { KindIcon } from "./doc-kind-mark.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/**
 * The rows of the Docs sidebar, from the "Docs workspace" boards: 30 high
 * with 1 between them, 14 on 20 at 500, a 12 chevron and a 15 icon 6
 * apart. A doc row starts 26 in, so its icon lines up under a folder's or
 * a channel's. The board's greys map onto the sidebar's tokens; the open
 * doc takes the sidebar's selection colour, as a channel does in Home.
 */
const docRowClass = cn(
  "flex h-[30px] w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 text-left text-sm/5 font-medium text-sidebar-foreground",
  "hover:not-aria-[current=page]:bg-accent group-hover/row:not-aria-[current=page]:bg-accent",
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
  "aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-semibold",
  "[&_svg]:shrink-0 [&_svg]:text-muted-foreground aria-[current=page]:[&_svg]:text-sidebar-foreground",
);

/** The row's ⋯, shown on hover or focus, over the row's right end. */
const rowMenuButtonClass = cn(
  "absolute top-1/2 right-1 size-6 -translate-y-1/2 text-muted-foreground [&_svg]:size-3.5",
  "opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 aria-expanded:opacity-100",
);

/**
 * A row's menu: the ⋯ button (or `icon`) and its items. `children` gets
 * `then`, which runs what an item chose once the menu has closed (a dialog
 * then takes the focus, and gives it back to the button).
 */
export function RowMenu({
  label,
  className,
  icon = <EllipsisIcon aria-hidden="true" />,
  align = "start",
  contentClassName = "w-48",
  children,
}: {
  label: string;
  className?: string;
  icon?: ReactNode;
  align?: "start" | "end";
  /** The menu's own classes; 192 wide by default. */
  contentClassName?: string;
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
            variant="ghost"
            size="icon"
            aria-label={label}
            className={className ?? rowMenuButtonClass}
          />
        }
      >
        {icon}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className={contentClassName}>
        {children(afterMenu.afterClose)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A doc's actions, in its row's menu and the page bar's: Rename, Move to
 * folder (a Private doc: its owner's folders, and out of its own), Move
 * to a Space and Make private (its owner, boards A6a and A6b), and
 * Delete, each only for who may. The page bar's adds Version history,
 * for who may edit the doc. A doc in a Space whose members are not held
 * yet reads them, for the Space's delete rule.
 */
export function DocMenuItems({
  doc,
  folders,
  workspaceRole,
  docs,
  then,
  onRename,
  onHistory = null,
  ask,
}: {
  doc: DocEncoded;
  folders: ReadonlyArray<DocFolderEncoded>;
  workspaceRole: WorkspaceRole;
  docs: DocsController;
  then: (run: () => void) => void;
  /** Rename; `null` where the title can't change here (the open doc only reads). */
  onRename: (() => void) | null;
  /** Opens the doc's History; only the open doc's page bar offers it, to who may edit. */
  onHistory?: (() => void) | null;
  ask: (request: DocDialogRequest) => void;
}) {
  const actions = docMenuOf(doc, workspaceRole, docs.spaces);
  const { canMove } = actions;
  const rename = actions.canRename ? onRename : null;
  const canRename = rename !== null;
  const otherFolders = folders.filter((folder) => folder.id !== doc.folderId);
  const movable = canMove && (otherFolders.length > 0 || doc.folderId !== null);
  return (
    <>
      {rename === null ? null : (
        <DropdownMenuItem onSelect={() => then(rename)}>Rename</DropdownMenuItem>
      )}
      {movable ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Move to folder</DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label="Move to folder" className="w-48">
            {otherFolders.map((folder) => (
              <DropdownMenuItem
                key={folder.id}
                onSelect={() => void docs.moveDoc(doc.id, folder.id)}
              >
                <span className="truncate">{folder.name}</span>
              </DropdownMenuItem>
            ))}
            {doc.folderId === null ? null : (
              <>
                {otherFolders.length > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem onSelect={() => void docs.moveDoc(doc.id, null)}>
                  Remove from folder
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}
      <DocLifecycleItems
        doc={doc}
        workspaceRole={workspaceRole}
        docs={docs}
        then={then}
        ask={ask}
        afterOthers={canRename || movable}
      >
        {onHistory === null ? null : (
          <DropdownMenuItem onSelect={() => then(onHistory)}>Version history</DropdownMenuItem>
        )}
      </DocLifecycleItems>
    </>
  );
}

/**
 * Where a document lives and whether it stays, in any of its menus: Move
 * to a Space (or another), Make private, then `children` (the page bar's
 * Version history), then Delete after a separator, each only for who may
 * (`docMenuOf`). With `separated`, a separator goes above Move and Make
 * private too. A document in a Space whose members are not held yet reads
 * them, for the Space's delete rule.
 */
export function DocLifecycleItems({
  doc,
  workspaceRole,
  docs,
  then,
  ask,
  afterOthers = false,
  separated = false,
  deleteLabel = "Delete",
  children = null,
}: {
  doc: DocEncoded;
  workspaceRole: WorkspaceRole;
  docs: DocsController;
  then: (run: () => void) => void;
  ask: (request: DocDialogRequest) => void;
  /** Whether items come before these: Delete then goes after a separator. */
  afterOthers?: boolean;
  separated?: boolean;
  /** Delete's words: "Delete sheet" in a workbook's header (A7). */
  deleteLabel?: string;
  children?: ReactNode;
}) {
  const spaceId = spaceIdOf(doc);
  useSpaceMembers(docs.spaces, spaceId);
  const { canMoveToSpace, canMakePrivate, canDelete } = docMenuOf(doc, workspaceRole, docs.spaces);
  return (
    <>
      {separated && (canMoveToSpace || canMakePrivate) ? <DropdownMenuSeparator /> : null}
      {canMoveToSpace ? (
        <DropdownMenuItem
          onSelect={() => then(() => ask({ kind: "move-to-space", docId: doc.id }))}
        >
          {spaceId === null ? "Move to a Space…" : "Move to another Space…"}
        </DropdownMenuItem>
      ) : null}
      {canMakePrivate ? (
        <DropdownMenuItem onSelect={() => then(() => ask({ kind: "make-private", docId: doc.id }))}>
          Make private
        </DropdownMenuItem>
      ) : null}
      {children}
      {canDelete ? (
        <>
          {afterOthers || canMoveToSpace || canMakePrivate || children !== null ? (
            <DropdownMenuSeparator />
          ) : null}
          <DropdownMenuItem
            variant="destructive"
            onSelect={() =>
              then(() =>
                ask({ kind: "delete-doc", docId: doc.id, title: doc.title, shared: doc.isShared }),
              )
            }
          >
            {deleteLabel}
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}

/** Whether a doc has any action its menus would offer (Rename only where `renamable`). */
export const hasDocActions = (
  doc: DocEncoded,
  workspaceRole: WorkspaceRole,
  docs: DocsController,
  renamable = true,
) => {
  const { canRename, canMove, canDelete, canMoveToSpace, canMakePrivate } = docMenuOf(
    doc,
    workspaceRole,
    docs.spaces,
  );
  return (canRename && renamable) || canMove || canDelete || canMoveToSpace || canMakePrivate;
};

/**
 * One doc: opens it. A quiet dot says edits made here have not reached
 * the server yet; a Space doc people have open says how many, as its
 * Space's home does (A2). `menu` is its ⋯, if it has any action.
 */
export function DocRow({
  doc,
  current,
  unsent,
  hereNow = 0,
  onOpen,
  menu,
}: {
  doc: DocEncoded;
  current: boolean;
  unsent: boolean;
  /** How many people have it open now ("here now"). */
  hereNow?: number;
  onOpen: () => void;
  menu: ReactNode;
}) {
  const kind = docKindOf(doc);
  return (
    <li className="group/row relative">
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        className={cn(docRowClass, "pl-[26px]", menu !== null && "pr-8")}
      >
        <KindIcon
          kind={kind}
          strokeWidth={1.9}
          // A prose doc's icon keeps the row's colour, as before kinds.
          className={cn("size-[15px]", kind === "doc" && "stroke-current")}
        />
        <span className="min-w-0 flex-1 truncate">{docTitleOf(doc.title)}</span>
        <HereNowBadge count={hereNow} size="sidebar" />
        {unsent ? (
          <>
            <span
              aria-hidden="true"
              data-unsent-dot=""
              title="Not synced yet"
              className={cn(
                "size-1.5 shrink-0 rounded-full bg-muted-foreground/60",
                menu !== null && "group-focus-within/row:opacity-0 group-hover/row:opacity-0",
              )}
            />
            <span className="sr-only">, not synced yet</span>
          </>
        ) : null}
      </button>
      {menu}
    </li>
  );
}

/**
 * A group that opens and closes: a folder, or a channel's docs. Its row is
 * the chevron, the icon and the name; `menu` sits at its right end.
 */
export function GroupRow({
  icon,
  name,
  open,
  onOpenChange,
  menu,
  children,
}: {
  icon: ReactNode;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  menu?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Collapsible render={<li />} open={open} onOpenChange={onOpenChange} className="gap-0">
      <div className="group/row relative">
        <CollapsibleTrigger className={cn(docRowClass, "pl-2", menu !== undefined && "pr-8")}>
          <ChevronRightIcon
            aria-hidden="true"
            strokeWidth={2.6}
            className={cn("size-3 transition-transform", open && "rotate-90")}
          />
          {icon}
          <span className="min-w-0 flex-1 truncate">{name}</span>
        </CollapsibleTrigger>
        {menu}
      </div>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}

/** The quiet "N more" under a long list, 28 high, that shows the rest. */
export function MoreRow({ count, onShow }: { count: number; onShow: () => void }) {
  if (count === 0) {
    return null;
  }
  return (
    <li>
      <button
        type="button"
        onClick={onShow}
        className={cn(
          "flex h-7 w-full items-center rounded-sm pr-2 pl-[26px] text-left text-[13px]/5 text-muted-foreground",
          "hover:bg-accent hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        {count} more
      </button>
    </li>
  );
}

/** A folder's menu: New doc, New from template, Import file, Rename, Delete (its docs stay). */
export function FolderMenu({
  folder,
  onCreateDoc,
  onCreateFromTemplate,
  onImportFiles,
  ask,
}: {
  folder: DocFolderEncoded;
  onCreateDoc: (folderId: string) => void;
  onCreateFromTemplate: (folderId: string) => void;
  onImportFiles: (folderId: string) => void;
  ask: (request: DocDialogRequest) => void;
}) {
  return (
    <RowMenu label={`Options for the folder ${folder.name}`}>
      {(then) => (
        <>
          <DropdownMenuItem onSelect={() => onCreateDoc(folder.id)}>New doc</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => then(() => onCreateFromTemplate(folder.id))}>
            New from template…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => then(() => onImportFiles(folder.id))}>
            Import file…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() =>
              then(() => ask({ kind: "rename-folder", folderId: folder.id, name: folder.name }))
            }
          >
            Rename
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() =>
              then(() => ask({ kind: "delete-folder", folderId: folder.id, name: folder.name }))
            }
          >
            Delete
          </DropdownMenuItem>
        </>
      )}
    </RowMenu>
  );
}
