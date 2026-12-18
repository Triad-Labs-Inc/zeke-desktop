import { EllipsisIcon, HistoryIcon } from "lucide-react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docMenuOf, spaceIdOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { DocDialogRequest } from "./doc-dialogs.tsx";
import { DocLifecycleItems, RowMenu } from "./docs-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.tsx";

/**
 * The right of a deck's header, after its faces and save word (B7, B16,
 * A7), as a sheet's (`SheetHeaderActions`):
 *
 * - Outside a Space, a quiet line that decks are shared by putting them
 *   in a Space (A7).
 * - History, for who may edit it (`onHistory`; viewers and commenters
 *   never see it).
 * - In a Space, Share, which opens the Space's Members for everyone in it.
 *   Outside a Space the deck is its owner's alone: "Move to a Space" in
 *   Share's place, and no sharing or public link anywhere (A7).
 * - With `withMenu`, a ⋯ of its own (`DeckMenuItems`), where the editor's
 *   ⋯ is not there to hold them (loading, failed, no slides).
 *
 * The dialogs its items ask for (`ask`) are the page's, one for both ⋯.
 */
export function DeckHeaderActions({
  entry,
  doc,
  docs,
  historyOpen,
  onHistory,
  ask,
  withMenu,
}: {
  entry: AccountWorkspace;
  /** The deck as the list has it; `undefined` until the list does. */
  doc: DocEncoded | undefined;
  docs: DocsController;
  historyOpen: boolean;
  /** Opens or closes the History; `null` offers none (who may not edit). */
  onHistory: (() => void) | null;
  ask: (request: DocDialogRequest) => void;
  withMenu: boolean;
}) {
  const spaceId = doc === undefined ? null : spaceIdOf(doc);
  const isPrivate = doc !== undefined && spaceId === null;
  const canMoveToSpace =
    isPrivate && docMenuOf(doc, entry.workspace.role, docs.spaces).canMoveToSpace;
  return (
    <>
      {isPrivate ? (
        <p className="hidden min-w-0 truncate text-xs/4 text-muted-foreground xl:block">
          Decks and sheets are shared by putting them in a Space.
        </p>
      ) : null}
      {onHistory === null ? null : (
        <button
          type="button"
          aria-pressed={historyOpen}
          onClick={onHistory}
          className={cn(
            "flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[13px]/5 font-medium text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
            historyOpen && "bg-muted text-foreground",
          )}
        >
          <HistoryIcon aria-hidden="true" className="size-4 shrink-0" strokeWidth={2} />
          History
        </button>
      )}
      {spaceId !== null ? (
        <Button
          className="h-7 shrink-0 rounded-[7px] px-3 text-sm/5 font-semibold"
          aria-haspopup="dialog"
          onClick={() => docs.showSpaceMembers(spaceId)}
        >
          Share
        </Button>
      ) : canMoveToSpace && doc !== undefined ? (
        <Button
          variant="outline"
          className="h-7 shrink-0 rounded-[7px] px-3 text-sm/5 font-semibold"
          aria-haspopup="dialog"
          onClick={() => ask({ kind: "move-to-space", docId: doc.id })}
        >
          Move to a Space
        </Button>
      ) : null}
      {withMenu && doc !== undefined ? (
        <RowMenu
          label="Deck options"
          align="end"
          icon={<EllipsisIcon aria-hidden="true" />}
          className="size-7 shrink-0 text-muted-foreground [&_svg]:size-4"
        >
          {(then) => <DeckMenuItems doc={doc} entry={entry} docs={docs} then={then} ask={ask} />}
        </RowMenu>
      ) : null}
    </>
  );
}

/**
 * The deck's own ⋯ items, after Export (the editor's): Take a private
 * copy (#439, not yet); then, as the person may (`docMenuOf`, the doc
 * menus' rules), Move to another Space (or to a Space), Make private,
 * and Delete (its owner, or its Space's creator).
 */
export function DeckMenuItems({
  doc,
  entry,
  docs,
  then,
  ask,
  separated = false,
}: {
  doc: DocEncoded;
  entry: AccountWorkspace;
  docs: DocsController;
  then: (run: () => void) => void;
  ask: (request: DocDialogRequest) => void;
  /** A separator above, after the editor's own items. */
  separated?: boolean;
}) {
  return (
    <>
      {separated ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem disabled description="Coming soon">
        Take a private copy
      </DropdownMenuItem>
      <DocLifecycleItems
        doc={doc}
        workspaceRole={entry.workspace.role}
        docs={docs}
        then={then}
        ask={ask}
        afterOthers
        separated
      />
    </>
  );
}
