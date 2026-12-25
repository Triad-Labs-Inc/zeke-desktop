import type { WhiteboardLook } from "@zeke/shared/whiteboard";
import { EllipsisIcon, HistoryIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import type { BoardExportFormat } from "../lib/boardExport.ts";
import { docCapabilitiesOf, isEnded } from "../lib/docCapabilities.ts";
import { docMenuOf, spaceIdOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, useDocSessionValue } from "../lib/useDocSession.ts";
import { useNarrowEditor } from "../lib/useNarrowWindow.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { DownloadItems } from "./download-menu.tsx";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { CommentsButton, type CommentsButtonState } from "./comments-button.tsx";
import { RoleChip } from "./doc-page-bar.tsx";
import { DocLifecycleItems, hasDocActions, RowMenu } from "./docs-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";

/**
 * The right of a whiteboard's header, after its faces and save word: who
 * may only read or comment is told so, and gets "Take a private copy" in
 * a Space, as a deck's do; its editors get Share, which opens the
 * Space's Members, and `look`, the Clean / Sketchy switch. Outside a Space
 * a board is its owner's alone, as a deck is: "Move to a Space" in Share's
 * place. History is for who may edit, as a deck's. The ⋯ duplicates,
 * downloads and copies it into Studio for anyone who can read it, and moves, makes private or
 * deletes it, as the person may.
 */
export function WhiteboardHeaderActions({
  entry,
  doc,
  docs,
  store,
  look,
  isHistoryOpen,
  onHistory,
  comments,
  onDuplicate,
  onExport,
  onPrivateCopy,
}: {
  entry: AccountWorkspace;
  /** The board as the list has it; `undefined` until the list does. */
  doc: DocEncoded | undefined;
  docs: DocsController;
  store: DocSessionStore;
  look: ReactNode;
  isHistoryOpen: boolean;
  /** Opens or closes the History; `null` for who may not edit. */
  onHistory: (() => void) | null;
  /** `null` for who may not comment. */
  comments: CommentsButtonState | null;
  /** `null` until the board shows, and while a copy is being made. */
  onDuplicate: (() => void) | null;
  onExport: ((format: BoardExportFormat) => void) | null;
  /** Asks to take a private copy into Studio; `null` while one cannot be taken. */
  onPrivateCopy: (() => void) | null;
}) {
  const isNarrow = useNarrowEditor();
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const roleChip = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, doc?.role).roleChip,
  );
  const hasEnded = useDocSessionValue(store, (snapshot) => isEnded(snapshot.state));
  const spaceId = doc === undefined ? null : spaceIdOf(doc);
  const workspaceRole = entry.workspace.role;
  // Only its unsent edits are left, which the bar under the header offers.
  if (hasEnded) return null;
  const hasLifecycle = doc !== undefined && hasDocActions(doc, workspaceRole, docs, false);
  return (
    <>
      {onHistory === null || isNarrow ? null : (
        <button
          type="button"
          aria-pressed={isHistoryOpen}
          onClick={onHistory}
          className={cn(
            "flex h-7 shrink-0 items-center gap-1.5 rounded-sm px-2 text-detail font-medium text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
            isHistoryOpen && "bg-muted text-foreground",
          )}
        >
          <HistoryIcon aria-hidden="true" className="size-4 shrink-0" strokeWidth={2} />
          History
        </button>
      )}
      {comments === null ? null : <CommentsButton {...comments} narrow={isNarrow} />}
      {roleChip !== null ? (
        <>
          <RoleChip chip={roleChip} commentWords="Can comment" />
          {spaceId === null ? null : (
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              aria-haspopup="dialog"
              disabled={onPrivateCopy === null}
              onClick={() => onPrivateCopy?.()}
              aria-label={isNarrow ? "Take a private copy" : undefined}
            >
              {isNarrow ? "Private copy" : "Take a private copy"}
            </Button>
          )}
        </>
      ) : (
        <>
          {spaceId !== null ? (
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              aria-haspopup="dialog"
              onClick={() => docs.showSpaceMembers(spaceId)}
            >
              Share
            </Button>
          ) : doc !== undefined && docMenuOf(doc, workspaceRole, docs.spaces).canMoveToSpace ? (
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              aria-haspopup="dialog"
              onClick={() => setDialog({ kind: "move-to-space", docId: doc.id })}
            >
              Move to a Space
            </Button>
          ) : null}
          {look}
        </>
      )}
      {doc === undefined ? null : (
        <RowMenu
          label="Whiteboard options"
          align="end"
          icon={<EllipsisIcon aria-hidden="true" />}
          className="size-7 shrink-0 text-muted-foreground [&_svg]:size-4"
          contentClassName="w-[240px]"
        >
          {(then) => (
            <>
              <DownloadItems
                kind="whiteboard"
                disabled={onExport === null}
                onDownload={(format) => {
                  if (onExport !== null) then(() => onExport(format));
                }}
              />
              <DropdownMenuSeparator />
              {onHistory !== null && isNarrow ? (
                <DropdownMenuItem onSelect={() => then(onHistory)}>History</DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                disabled={onDuplicate === null}
                onSelect={() => {
                  if (onDuplicate !== null) then(onDuplicate);
                }}
              >
                Duplicate
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={onPrivateCopy === null}
                onSelect={() => {
                  if (onPrivateCopy !== null) then(onPrivateCopy);
                }}
              >
                Take a private copy to Studio
              </DropdownMenuItem>
              {hasLifecycle ? (
                <>
                  <DropdownMenuSeparator />
                  <DocLifecycleItems
                    doc={doc}
                    workspaceRole={workspaceRole}
                    docs={docs}
                    then={then}
                    ask={setDialog}
                    deleteLabel="Delete whiteboard"
                  />
                </>
              ) : null}
            </>
          )}
        </RowMenu>
      )}
      <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
    </>
  );
}

/** Clean or Sketchy, for everyone on the board; Sketchy in its own hand. */
export function BoardLookSwitch({
  look,
  canChange,
  onChange,
}: {
  look: WhiteboardLook;
  canChange: boolean;
  onChange: (look: WhiteboardLook) => void;
}) {
  return (
    <SegmentedControl<WhiteboardLook>
      aria-label="Look"
      value={look}
      disabled={!canChange}
      onValueChange={(next) => {
        if (next !== null && next !== look) onChange(next);
      }}
      on="page"
      className="shrink-0"
    >
      <SegmentedControlItem value="clean" className="px-2.5 text-sm">
        Clean
      </SegmentedControlItem>
      <SegmentedControlItem
        value="sketchy"
        className="px-2.5 font-[Shantell_Sans_Variable,var(--font-sans)] text-sm"
      >
        Sketchy
      </SegmentedControlItem>
    </SegmentedControl>
  );
}
