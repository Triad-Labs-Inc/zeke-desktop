import { EllipsisIcon, HistoryIcon } from "lucide-react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docMenuOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { useNarrowEditor } from "../lib/useNarrowWindow.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { CommentBubbleIcon } from "./comment-thread.tsx";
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
 * - Comments, with the deck's open threads, for who may comment on a
 *   Space deck (`comments`; never a viewer or a private deck).
 * - In a Space, Share, which opens the Space's Members, for who may edit;
 *   a viewer or commenter gets "Take a private copy" there instead, and
 *   no Share (C17, C18). Outside a Space the deck is its owner's alone:
 *   "Move to a Space" in Share's place, and no sharing or public link
 *   anywhere (A7).
 * - With `withMenu`, a ⋯ of its own (`DeckMenuItems`), where the editor's
 *   ⋯ is not there to hold them (loading, failed, no slides).
 *
 * The dialogs its items ask for (`ask`) are the page's, one for both ⋯.
 */
export function DeckHeaderActions({
  entry,
  doc,
  docs,
  readOnly,
  historyOpen,
  onHistory,
  onPrivateCopy,
  comments = null,
  ask,
  withMenu,
}: {
  entry: AccountWorkspace;
  /** The deck as the list has it; `undefined` until the list does. */
  doc: DocEncoded | undefined;
  docs: DocsController;
  /** The person can only view or comment on it. */
  readOnly: boolean;
  historyOpen: boolean;
  /** Opens or closes the History; `null` offers none (who may not edit). */
  onHistory: (() => void) | null;
  /** Asks to take a private copy into Studio; `null` while one cannot be taken. */
  onPrivateCopy: (() => void) | null;
  /** The Comments button; `null` offers none (a viewer, a private deck, outside the editor). */
  comments?: DeckCommentsButtonState | null;
  ask: (request: DocDialogRequest) => void;
  withMenu: boolean;
}) {
  const spaceId = doc === undefined ? null : spaceIdOf(doc);
  const isPrivate = doc !== undefined && spaceId === null;
  const canMoveToSpace =
    isPrivate && docMenuOf(doc, entry.workspace.role, docs.spaces).canMoveToSpace;
  // A narrow window moves History into ⋯ (F31a; `DeckMenuItems`) and shortens
  // Take a private copy, which ⋯ also offers, keeping its full name.
  const narrow = useNarrowEditor();
  return (
    <>
      {isPrivate ? (
        <p className="hidden min-w-0 truncate text-xs/4 text-muted-foreground xl:block">
          Decks and sheets are shared by putting them in a Space.
        </p>
      ) : null}
      {onHistory === null || narrow ? null : (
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
      {comments === null ? null : <DeckCommentsButton {...comments} narrow={narrow} />}
      {spaceId !== null && readOnly ? (
        <Button
          variant="outline"
          className="h-7 shrink-0 gap-1.5 rounded-[7px] px-3 text-sm/5 font-medium"
          aria-haspopup="dialog"
          disabled={onPrivateCopy === null}
          onClick={() => onPrivateCopy?.()}
          aria-label={narrow ? "Take a private copy" : undefined}
        >
          {narrow ? "Private copy" : "Take a private copy"}
        </Button>
      ) : spaceId !== null ? (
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
          {(then) => (
            <DeckMenuItems
              doc={doc}
              entry={entry}
              docs={docs}
              then={then}
              ask={ask}
              onPrivateCopy={onPrivateCopy}
              onHistory={onHistory}
            />
          )}
        </RowMenu>
      ) : null}
    </>
  );
}

/** What the header's Comments button shows and does. */
export interface DeckCommentsButtonState {
  readonly open: boolean;
  /** Open threads in the whole deck, those no longer on a slide included. */
  readonly openCount: number;
  readonly onToggle: () => void;
}

/**
 * Opens and closes the deck's comments (B7, B13, C18): a speech bubble
 * and, when there are any, the deck's open threads. In a narrow window it
 * is the header's other 30 px buttons' height, its count kept beside it.
 */
function DeckCommentsButton({
  open,
  openCount,
  onToggle,
  narrow,
}: DeckCommentsButtonState & { readonly narrow: boolean }) {
  return (
    <button
      type="button"
      aria-label={openCount > 0 ? `Comments, ${openCount} open` : "Comments"}
      aria-pressed={open}
      onClick={onToggle}
      className={cn(
        "flex shrink-0 items-center rounded-lg whitespace-nowrap text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
        narrow ? "h-[30px] min-w-[30px] justify-center gap-1 px-1.5" : "h-8 gap-[5px] px-2",
        open && "bg-muted text-foreground",
      )}
    >
      <CommentBubbleIcon strokeWidth={1.9} className="size-[18px] shrink-0" />
      {openCount > 0 ? (
        <span aria-hidden="true" className="text-[13px] leading-[18px]">
          {openCount}
        </span>
      ) : null}
    </button>
  );
}

/**
 * The deck's own ⋯ items, after Export (the editor's): Take a private
 * copy to Studio, once it is open and readable (`onPrivateCopy`); then,
 * as the person may (`docMenuOf`, the doc menus' rules), Move to another
 * Space (or to a Space), Make private, and Delete (its owner, or its
 * Space's creator).
 */
export function DeckMenuItems({
  doc,
  entry,
  docs,
  then,
  ask,
  onPrivateCopy,
  separated = false,
  onHistory = null,
}: {
  doc: DocEncoded;
  entry: AccountWorkspace;
  docs: DocsController;
  then: (run: () => void) => void;
  ask: (request: DocDialogRequest) => void;
  onPrivateCopy: (() => void) | null;
  /** A separator above, after the editor's own items. */
  separated?: boolean;
  /** Opens or closes the History, here in a narrow window only; `null` for who may not edit. */
  onHistory?: (() => void) | null;
}) {
  const narrow = useNarrowEditor();
  return (
    <>
      {separated ? <DropdownMenuSeparator /> : null}
      {narrow && onHistory !== null ? (
        <DropdownMenuItem onSelect={() => then(onHistory)}>History</DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        disabled={onPrivateCopy === null}
        onSelect={() => {
          if (onPrivateCopy !== null) then(onPrivateCopy);
        }}
      >
        Take a private copy to Studio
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
