import { EllipsisIcon, HistoryIcon } from "lucide-react";
import { useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docMenuOf, spaceIdOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { DocLifecycleItems, RowMenu } from "./docs-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenuItem } from "./ui/dropdown-menu.tsx";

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
 *   Take a private copy into Studio, for everyone who can open it, once
 *   it is open and readable (`onPrivateCopy`); then, as the person may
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
  onPrivateCopy,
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
  /** Saves a private copy into Studio; `null` while one cannot be taken. */
  onPrivateCopy: (() => void) | null;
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
              onPrivateCopy={onPrivateCopy}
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
  onPrivateCopy,
}: {
  doc: DocEncoded;
  entry: AccountWorkspace;
  docs: DocsController;
  then: (run: () => void) => void;
  ask: (request: DocDialogRequest) => void;
  onExport: (format: "xlsx" | "csv") => void;
  onPrivateCopy: (() => void) | null;
}) {
  return (
    <>
      <DropdownMenuItem onSelect={() => onExport("xlsx")}>Export a copy to XLSX</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onExport("csv")}>Export a copy to CSV</DropdownMenuItem>
      <DropdownMenuItem
        disabled={onPrivateCopy === null}
        onSelect={() => {
          if (onPrivateCopy !== null) then(onPrivateCopy);
        }}
      >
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
