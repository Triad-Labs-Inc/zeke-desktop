import { EllipsisIcon, HistoryIcon, LayersIcon } from "lucide-react";
import { useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docMenuOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { useNarrowEditor } from "../lib/useNarrowWindow.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { CommentsButton, type CommentsButtonState } from "./comments-button.tsx";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { DocLifecycleItems, RowMenu } from "./docs-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "./ui/dropdown-menu.tsx";

/** An outline button in the header's primary slot, where Share sits (D24, A7). */
const outlineClass = "h-7 gap-1.5 rounded-[7px] px-3 text-sm/5 font-medium";

/**
 * The right of a workbook's header, after its save word and faces (D23,
 * D24, A7):
 *
 * - Outside a Space, first a quiet line that sheets are shared by putting
 *   them in a Space (A7).
 * - History, for who may edit it (`onHistory`; viewers and commenters
 *   never see it). A window under 1,180 px moves it into the ⋯, as a
 *   deck's (F31a).
 * - Comments, with the workbook's open threads, for who may comment on a
 *   Space workbook (`comments`; never a viewer or a private workbook). It
 *   stays in the header in a narrow window.
 * - The primary slot. In a Space: Share, which opens the Space's Members,
 *   for who may edit; a viewer or commenter gets "Take a private copy"
 *   there instead, and no Share (D24). Outside a Space the sheet is its
 *   owner's alone: "Move to a Space", and no sharing anywhere (A7).
 * - The ⋯: Export (XLSX, CSV) for everyone who can open it; Take a private
 *   copy to Studio, once it is open and readable (`onPrivateCopy`); then,
 *   as the person may (`docMenuOf`), Move to another Space (or to a
 *   Space), Make private, and Delete sheet.
 */
export function SheetHeaderActions({
  entry,
  doc,
  docs,
  readOnly,
  historyOpen,
  onHistory,
  comments = null,
  onExport,
  onPrivateCopy,
}: {
  entry: AccountWorkspace;
  /** The sheet as the list has it; `undefined` until the list does. */
  doc: DocEncoded | undefined;
  docs: DocsController;
  /** The person can only view or comment on it. */
  readOnly: boolean;
  historyOpen: boolean;
  /** Opens or closes the History; `null` offers none (who may not edit). */
  onHistory: (() => void) | null;
  /** The Comments button; `null` offers none (a viewer, a private workbook). */
  comments?: CommentsButtonState | null;
  /** Exports a copy of the workbook as it shows now. */
  onExport: (format: "xlsx" | "csv") => void;
  /** Asks to take a private copy into Studio; `null` while one cannot be taken. */
  onPrivateCopy: (() => void) | null;
}) {
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const spaceId = doc === undefined ? null : spaceIdOf(doc);
  const canMoveToSpace =
    doc !== undefined &&
    spaceId === null &&
    docMenuOf(doc, entry.workspace.role, docs.spaces).canMoveToSpace;
  const narrow = useNarrowEditor();
  return (
    <>
      {doc !== undefined && spaceId === null ? (
        <p className="hidden shrink-0 text-xs/4 text-muted-foreground lg:block">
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
      {comments === null ? null : <CommentsButton {...comments} narrow={narrow} />}
      {spaceId !== null && readOnly ? (
        <Button
          variant="outline"
          className={outlineClass}
          aria-haspopup="dialog"
          disabled={onPrivateCopy === null}
          onClick={() => onPrivateCopy?.()}
          aria-label={narrow ? "Take a private copy" : undefined}
        >
          {narrow ? "Private copy" : "Take a private copy"}
        </Button>
      ) : spaceId !== null ? (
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
          className={cn(outlineClass, "[&_svg]:size-3.5")}
          aria-haspopup="dialog"
          onClick={() => setDialog({ kind: "move-to-space", docId: doc.id })}
        >
          <LayersIcon aria-hidden="true" />
          Move to a Space
        </Button>
      ) : null}
      {doc === undefined ? null : (
        <RowMenu
          label="Sheet options"
          align="end"
          icon={<EllipsisIcon aria-hidden="true" />}
          className="size-7 text-muted-foreground [&_svg]:size-4"
          contentClassName="w-[280px]"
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
              onHistory={onHistory}
            />
          )}
        </RowMenu>
      )}
      <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
    </>
  );
}

/** The workbook's ⋯ items, as the top of this file says (A7's order). */
export function SheetMenuItems({
  doc,
  entry,
  docs,
  then,
  ask,
  onExport,
  onPrivateCopy,
  onHistory = null,
}: {
  doc: DocEncoded;
  entry: AccountWorkspace;
  docs: DocsController;
  then: (run: () => void) => void;
  ask: (request: DocDialogRequest) => void;
  onExport: (format: "xlsx" | "csv") => void;
  onPrivateCopy: (() => void) | null;
  /** Opens or closes the History, here in a narrow window only; `null` for who may not edit. */
  onHistory?: (() => void) | null;
}) {
  const narrow = useNarrowEditor();
  return (
    <>
      {narrow && onHistory !== null ? (
        <>
          <DropdownMenuItem onClick={() => then(onHistory)}>History</DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      <DropdownMenuGroup>
        <DropdownMenuLabel className="text-[11px]/4 font-semibold tracking-normal normal-case">
          Export
        </DropdownMenuLabel>
        <DropdownMenuItem aria-label="Export a copy to XLSX" onSelect={() => onExport("xlsx")}>
          XLSX
          <DropdownMenuShortcut>.xlsx</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem aria-label="Export a copy to CSV" onSelect={() => onExport("csv")}>
          CSV
          <DropdownMenuShortcut>.csv</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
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
        deleteLabel="Delete sheet"
      />
    </>
  );
}
