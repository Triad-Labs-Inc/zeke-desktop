import type { WorkspaceRole } from "@zeke/shared";
import {
  EllipsisIcon,
  FileUpIcon,
  FolderIcon,
  FolderOpenIcon,
  LayoutTemplateIcon,
  UsersIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";
import type { AddedFile } from "../../addedFilesIpc.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import { type AnyFolder, type DocPlace, foldersOf, placeOfDoc } from "../lib/arrangedPlaces.ts";
import { canArrange, type DropRow, spotBelow } from "../lib/dropRules.ts";
import { docMenuOf, docTitleOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { docKindOf } from "../lib/spaces.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useSpaceMembers } from "../lib/useSpaceMembers.ts";
import { cn } from "../lib/utils.ts";
import {
  BelowFolderTarget,
  canStep,
  DropLine,
  dropRowClass,
  StepMenuItems,
  useDragItem,
  useDropRow,
  useDropTarget,
  useLandsBelow,
  useRefuses,
} from "./arranging.tsx";
import { useArrangingState } from "./arranging-context.ts";
import { NewMenuAction, newMenuClass, NewMenuItems } from "./documents-home.tsx";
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
import { UnsentMark } from "./unsent-mark.tsx";

/**
 * The rows of the Spaces sidebar (board 14): 30 high with 1 between them,
 * 14 on 20. Under a Space, a doc's or a folder's icon starts 28 in; a doc in
 * a folder 21 further, under the folder's name. The board's greys map onto
 * the sidebar's tokens; the open doc takes the sidebar's selection colour,
 * as a channel does in Home.
 */
const docRowClass = cn(
  "flex h-[30px] w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 text-left text-sm font-normal text-sidebar-foreground",
  "hover:not-aria-[current=page]:bg-accent group-hover/row:not-aria-[current=page]:bg-accent",
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
  "aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium",
  "[&_svg]:shrink-0 [&_svg]:text-muted-foreground aria-[current=page]:[&_svg]:text-sidebar-foreground",
);

/** A row's icon under a Space, and one level further in a folder. */
const rowIndentClass = { space: "pl-7", folder: "pl-[49px]" } as const;

/** Where the line of a drop starts, a little before the icon of a row beside it (board 6). */
const lineIndentClass = { space: "left-5", folder: "left-[41px]" } as const;

/** How deep a row sits: right under its Space, or in one of its folders. */
export type RowIndent = keyof typeof rowIndentClass;

/** The row's ⋯, shown on hover or focus, over the row's right end. */
export const rowMenuButtonClass = cn(
  "absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground",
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
            size="icon-xs"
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
 * A doc's actions, in its row's menu and the page bar's: Rename, Move up
 * and Move down (its row's only, `arrangeable`), Move to folder (the
 * folders of its home, and out of its own: its owner in Personal, the
 * Space's editors in a Space), Move to a Space and Move to Personal (its
 * owner, boards A6a and A6b), and Delete, each only for who may. The page
 * bar's adds Version history, for who may edit the doc. A doc in a Space whose members are not held
 * yet reads them, for the Space's delete rule.
 */
export function DocMenuItems({
  doc,
  workspaceRole,
  docs,
  then,
  onRename,
  onHistory = null,
  arrangeable = false,
  ask,
}: {
  doc: DocEncoded;
  workspaceRole: WorkspaceRole;
  docs: DocsController;
  then: (run: () => void) => void;
  /** Rename; `null` where the title can't change here (the open doc only reads). */
  onRename: (() => void) | null;
  /** Opens the doc's History; only the open doc's page bar offers it, to who may edit. */
  onHistory?: (() => void) | null;
  /** Its row in a list people arrange: offers Move up and Move down. */
  arrangeable?: boolean;
  ask: (request: DocDialogRequest) => void;
}) {
  const actions = docMenuOf(doc, workspaceRole, docs.spaces);
  const rename = actions.canRename ? onRename : null;
  const canRename = rename !== null;
  const { place, folders } = foldersForMove(doc, docs);
  const otherFolders = folders.filter((folder) => folder.id !== place?.folderId);
  const movable = place !== null && folders.length > 0;
  const arranging = useArrangingState();
  const steps = arrangeable && canStep(arranging, { kind: "doc", id: doc.id });
  const moveInto = (folderId: string | null) => {
    if (place !== null) {
      arranging?.move({ kind: "doc", id: doc.id }, { kind: "into", place: { ...place, folderId } });
    }
  };
  return (
    <>
      {rename === null ? null : (
        <DropdownMenuItem onSelect={() => then(rename)}>Rename</DropdownMenuItem>
      )}
      {steps ? <StepMenuItems item={{ kind: "doc", id: doc.id }} then={then} /> : null}
      {movable ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Move to folder</DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label="Move to folder" className="w-48">
            {otherFolders.map((folder) => (
              <DropdownMenuItem key={folder.id} onSelect={() => moveInto(folder.id)}>
                <span className="truncate">{folder.name}</span>
              </DropdownMenuItem>
            ))}
            {place.folderId === null ? null : (
              <>
                {otherFolders.length > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem onSelect={() => moveInto(null)}>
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
        afterOthers={canRename || steps || movable}
      >
        {onHistory === null ? null : (
          <DropdownMenuItem onSelect={() => then(onHistory)}>Version history</DropdownMenuItem>
        )}
      </DocLifecycleItems>
    </>
  );
}

/** Where a doc is and the folders beside it, for who may put it in one; no place for who may not. */
function foldersForMove(
  doc: DocEncoded,
  docs: DocsController,
): { readonly place: DocPlace | null; readonly folders: ReadonlyArray<AnyFolder> } {
  const place = placeOfDoc(docs.lists, doc);
  return place === null || !canArrange(docs.lists, place)
    ? { place: null, folders: [] }
    : { place, folders: foldersOf(docs.lists, place) };
}

/**
 * Where a document lives and whether it stays, in any of its menus: Move
 * to a Space (or another), Move to Personal, then `children` (the page bar's
 * Version history), then Delete after a separator, each only for who may
 * (`docMenuOf`). With `separated`, a separator goes above the moves
 * too. A document in a Space whose members are not held yet reads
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
          Move to Personal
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
  const { canRename, canDelete, canMoveToSpace, canMakePrivate } = docMenuOf(
    doc,
    workspaceRole,
    docs.spaces,
  );
  return (
    (canRename && renamable) ||
    canDelete ||
    canMoveToSpace ||
    canMakePrivate ||
    foldersForMove(doc, docs).folders.length > 0
  );
};

/**
 * One doc: opens it. At its end, a people mark says the person shared it
 * from Personal (board 18), and a quiet dot that edits made here have not
 * reached the server yet; the ⋯ takes their place on hover. A Space doc
 * people have open says how many, as its Space's home does (A2). `menu` is
 * its ⋯, if it has any action. `row` is where it is in a list people
 * arrange, to drop beside it; `null` in one they do not.
 */
export function DocRow({
  doc,
  current,
  unsent,
  shared = false,
  hereNow = 0,
  indent = "space",
  row = null,
  onOpen,
  menu,
}: {
  doc: DocEncoded;
  row?: DropRow | null;
  current: boolean;
  unsent: boolean;
  /** The person shared it from Personal. */
  shared?: boolean;
  /** How many people have it open now ("here now"). */
  hereNow?: number;
  indent?: RowIndent;
  onOpen: () => void;
  menu: ReactNode;
}) {
  const kind = docKindOf(doc);
  const { dragging, drag, keys } = useDragItem({ kind: "doc", id: doc.id });
  const { mark, drop } = useDropRow(row);
  return (
    <li className="group/row relative" {...drag} {...drop}>
      <DropLine mark={mark} inset={lineIndentClass[indent]} />
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        {...keys}
        className={cn(
          docRowClass,
          rowIndentClass[indent],
          menu !== null && "pr-8",
          dropRowClass(mark, dragging),
        )}
      >
        <KindIcon
          kind={kind}
          strokeWidth={1.9}
          // A prose doc's icon keeps the row's colour, as before kinds.
          className={cn("size-[15px]", kind === "doc" && "stroke-current")}
        />
        <span className="min-w-0 flex-1 truncate">{docTitleOf(doc.title)}</span>
        <HereNowBadge count={hereNow} size="sidebar" />
        {shared || unsent ? (
          <span
            className={cn(
              "flex shrink-0 items-center gap-1.5",
              // Over the room kept for the ⋯, which takes its place.
              menu !== null &&
                "-mr-6 group-focus-within/row:opacity-0 group-hover/row:opacity-0 group-has-aria-expanded/row:opacity-0",
            )}
          >
            {shared ? (
              <>
                <UsersIcon aria-hidden="true" strokeWidth={2} className="size-[13px]" />
                <span className="sr-only">, shared</span>
              </>
            ) : null}
            {unsent ? <UnsentMark /> : null}
          </span>
        ) : null}
      </button>
      {menu}
    </li>
  );
}

/** A file being made into a document, in its place from the moment it was dropped (board 13). */
export function AddedFileRow({ file, indent }: { file: AddedFile; indent: RowIndent }) {
  return (
    <li
      aria-busy="true"
      // `ph-no-capture`: a file's name never reaches session replay.
      className={cn("ph-no-capture", docRowClass, rowIndentClass[indent], "hover:bg-transparent!")}
    >
      <KindIcon
        kind={file.kind}
        strokeWidth={1.9}
        className={cn("size-[15px]", file.kind === "doc" && "stroke-current")}
      />
      <span className="min-w-0 flex-1 truncate">{docTitleOf(file.title)}</span>
      <span className="sr-only">, adding</span>
    </li>
  );
}

/** A folder in Personal or in a Space: its row opens and closes it, and takes docs dropped on it. */
export function FolderRow({
  row,
  last = false,
  name,
  open,
  onOpenChange,
  menu,
  children,
}: {
  row: DropRow;
  /** Nothing comes after it in its list: open, its foot takes a doc below it. */
  last?: boolean;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  menu: ReactNode;
  children: ReactNode;
}) {
  const Icon = open ? FolderOpenIcon : FolderIcon;
  const { dragging, drag, keys } = useDragItem(row.item);
  const { mark, drop, inFolder } = useDropRow(row, {
    closed: !open,
    onOpen: () => onOpenChange(true),
  });
  const refuses = useRefuses({ ...row.place, folderId: row.item.id });
  const below = useLandsBelow(row);
  return (
    <Collapsible render={<li />} open={open} onOpenChange={onOpenChange} className="relative gap-0">
      {below ? <DropLine mark="after" inset={lineIndentClass.space} /> : null}
      <div className="group/row relative" {...drag} {...drop}>
        <DropLine mark={mark} inset={lineIndentClass[inFolder ? "folder" : "space"]} />
        <CollapsibleTrigger
          {...keys}
          className={cn(
            docRowClass,
            rowIndentClass.space,
            "pr-8",
            dropRowClass(mark, dragging || refuses),
          )}
        >
          <Icon aria-hidden="true" className="size-[15px]" strokeWidth={1.9} />
          <span className="min-w-0 flex-1 truncate">{name}</span>
        </CollapsibleTrigger>
        {menu}
      </div>
      <CollapsiblePanel>{children}</CollapsiblePanel>
      {last && open ? <BelowFolderTarget row={row} /> : null}
    </Collapsible>
  );
}

/** The quiet "N more" under a long list, 28 high, that shows the rest. */
export function MoreRow({
  count,
  indent = "space",
  last = null,
  onShow,
}: {
  count: number;
  indent?: RowIndent;
  /** The row above it, which a drop here goes after; `null` in a list nobody arranges. */
  last?: DropRow | null;
  onShow: () => void;
}) {
  const { mark, drop } = useDropTarget((dragged) => {
    if (last === null || dragged.kind === "space") return null;
    return dragged.kind === "folder" && last.folder !== undefined
      ? { spot: spotBelow(last.folder), zone: "below" }
      : { spot: spotBelow(last), zone: "before" };
  });
  if (count === 0) {
    return null;
  }
  return (
    <li className="relative" {...drop}>
      <DropLine mark={mark} inset={lineIndentClass[indent]} />
      <button
        type="button"
        onClick={onShow}
        className={cn(
          "flex h-7 w-full items-center rounded-sm pr-2 text-left text-detail text-muted-foreground",
          rowIndentClass[indent],
          "hover:bg-accent hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        {count} more
      </button>
    </li>
  );
}

/**
 * A folder's menu: New in it, Rename, Move up and Move down, Delete (its
 * docs stay). In a Space it is the Space's own (`space`), for its editors.
 */
export function FolderMenu({
  folder,
  space,
  align,
  onCreate,
  onChooseFiles,
  onCreateFromTemplate,
  onImportFiles,
  ask,
}: {
  folder: AnyFolder;
  align?: "start" | "end";
  space?: { readonly id: string; readonly name: string };
  onCreate: (kind: CreatableDocKind) => void;
  /** Files of the computer added to the folder. */
  onChooseFiles: () => void;
  onCreateFromTemplate?: () => void;
  onImportFiles?: () => void;
  ask: (request: DocDialogRequest) => void;
}) {
  const named = {
    folderId: folder.id,
    name: folder.name,
    ...(space === undefined ? {} : { space: { id: space.id, name: space.name } }),
  };
  return (
    <RowMenu
      label={`Options for the folder ${folder.name}`}
      {...(align === undefined ? {} : { align })}
    >
      {(then) => (
        <>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>New</DropdownMenuSubTrigger>
            <DropdownMenuSubContent aria-label="New" className={newMenuClass}>
              {/* After the menu gave the focus back, which the new document's title then takes. */}
              <NewMenuItems
                onNew={(kind) => then(() => onCreate(kind))}
                onChooseFiles={() => then(onChooseFiles)}
              >
                {onCreateFromTemplate === undefined ? null : (
                  <NewMenuAction
                    icon={LayoutTemplateIcon}
                    label="New from template…"
                    onSelect={() => then(onCreateFromTemplate)}
                  />
                )}
                {onImportFiles === undefined ? null : (
                  <NewMenuAction
                    icon={FileUpIcon}
                    label="Import file…"
                    onSelect={() => then(onImportFiles)}
                  />
                )}
              </NewMenuItems>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onSelect={() => then(() => ask({ kind: "rename-folder", ...named }))}>
            Rename
          </DropdownMenuItem>
          <StepMenuItems item={{ kind: "folder", id: folder.id }} then={then} />
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => then(() => ask({ kind: "delete-folder", ...named }))}
          >
            Delete
          </DropdownMenuItem>
        </>
      )}
    </RowMenu>
  );
}
