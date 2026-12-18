import { EllipsisIcon, HistoryIcon } from "lucide-react";
import { useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docMenuOf, spaceIdOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useSpaceMembers } from "../lib/useSpaceMembers.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { RowMenu } from "./docs-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.tsx";

/**
 * The right of a workbook's header, after its save word and faces (D23,
 * D25, A7):
 *
 * - History, for who may edit it (`onHistory`; viewers and commenters
 *   never see it).
 * - In a Space, Share, which opens the Space's Members for everyone in it,
 *   as a Space doc's does: a Space gives one role for all of its documents.
 *   Outside a Space the sheet is its owner's alone: "Move to a Space" in
 *   Share's place, and no sharing or public link anywhere (A7).
 * - The ⋯: Export a copy to XLSX or CSV for everyone who can open it;
 *   Take a private copy (#439, not yet); then, as the person may
 *   (`docMenuOf`, the doc menus' rules), Move to another Space (or to a
 *   Space), Make private, and Delete (its owner, or its Space's creator).
 */
export function SheetHeaderActions({
  entry,
  doc,
  docs,
  historyOpen,
  onHistory,
  onExport,
}: {
  entry: AccountWorkspace;
  /** The sheet as the list has it; `undefined` until the list does. */
  doc: DocEncoded | undefined;
  docs: DocsController;
  historyOpen: boolean;
  /** Opens or closes the History; `null` offers none (who may not edit). */
  onHistory: (() => void) | null;
  /** Exports a copy of the workbook as it shows now. */
  onExport: (format: "xlsx" | "csv") => void;
}) {
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const spaceId = doc === undefined ? null : spaceIdOf(doc);
  const canMoveToSpace =
    doc !== undefined &&
    spaceId === null &&
    docMenuOf(doc, entry.workspace.role, docs.spaces).canMoveToSpace;
  return (
    <>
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
          className="h-7 rounded-[7px] px-3 text-sm/5 font-semibold"
          aria-haspopup="dialog"
          onClick={() => docs.showSpaceMembers(spaceId)}
        >
          Share
        </Button>
      ) : canMoveToSpace && doc !== undefined ? (
        <Button
          variant="outline"
          className="h-7 rounded-[7px] px-3 text-sm/5 font-semibold"
          aria-haspopup="dialog"
          onClick={() => setDialog({ kind: "move-to-space", docId: doc.id })}
        >
          Move to a Space
        </Button>
      ) : null}
      {doc === undefined ? null : (
        <RowMenu
          label="Sheet options"
          align="end"
          icon={<EllipsisIcon aria-hidden="true" />}
          className="size-7 text-muted-foreground [&_svg]:size-4"
        >
          {(then) => (
            <SheetMenuItems
              doc={doc}
              entry={entry}
              docs={docs}
              then={then}
              ask={setDialog}
              onExport={onExport}
            />
          )}
        </RowMenu>
      )}
      <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
    </>
  );
}

/** The workbook's ⋯ items, as the top of this file says. */
export function SheetMenuItems({
  doc,
  entry,
  docs,
  then,
  ask,
  onExport,
}: {
  doc: DocEncoded;
  entry: AccountWorkspace;
  docs: DocsController;
  then: (run: () => void) => void;
  ask: (request: DocDialogRequest) => void;
  onExport: (format: "xlsx" | "csv") => void;
}) {
  const spaceId = spaceIdOf(doc);
  // Read for the Space's delete rule.
  useSpaceMembers(docs.spaces, spaceId);
  const { canMoveToSpace, canMakePrivate, canDelete } = docMenuOf(
    doc,
    entry.workspace.role,
    docs.spaces,
  );
  return (
    <>
      <DropdownMenuItem onSelect={() => onExport("xlsx")}>Export a copy to XLSX</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onExport("csv")}>Export a copy to CSV</DropdownMenuItem>
      <DropdownMenuItem disabled description="Coming soon">
        Take a private copy
      </DropdownMenuItem>
      {canMoveToSpace || canMakePrivate ? <DropdownMenuSeparator /> : null}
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
      {canDelete ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() =>
              then(() =>
                ask({ kind: "delete-doc", docId: doc.id, title: doc.title, shared: doc.isShared }),
              )
            }
          >
            Delete
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}
