import type { WhiteboardLook } from "@zeke/shared/whiteboard";
import { EllipsisIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docCapabilitiesOf, isEnded } from "../lib/docCapabilities.ts";
import { docMenuOf, spaceIdOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, useDocSessionValue } from "../lib/useDocSession.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { RoleChip } from "./doc-page-bar.tsx";
import { DocLifecycleItems, hasDocActions, RowMenu } from "./docs-sidebar-rows.tsx";
import { Button } from "./ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";

const outlineClass = "h-[30px] shrink-0 rounded-md px-3 text-sm/5 font-medium";

/**
 * The right of a whiteboard's header, after its faces and save word: who
 * may only read it is told so; its editors get Share, which opens the
 * Space's Members, and `look`, the Clean / Sketchy switch. Outside a Space
 * a board is its owner's alone, as a deck is: "Move to a Space" in Share's
 * place. The ⋯ moves, makes private or deletes it, as the person may.
 */
export function WhiteboardHeaderActions({
  entry,
  doc,
  docs,
  store,
  look,
}: {
  entry: AccountWorkspace;
  /** The board as the list has it; `undefined` until the list does. */
  doc: DocEncoded | undefined;
  docs: DocsController;
  store: DocSessionStore;
  look: ReactNode;
}) {
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const isReadOnly = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, doc?.role).readOnly,
  );
  const hasEnded = useDocSessionValue(store, (snapshot) => isEnded(snapshot.state));
  const spaceId = doc === undefined ? null : spaceIdOf(doc);
  const workspaceRole = entry.workspace.role;
  // Only its unsent edits are left, which the bar under the header offers.
  if (hasEnded) return null;
  return (
    <>
      {isReadOnly ? (
        // Someone who may comment only reads a board too: it shows no comments.
        <RoleChip chip="view" />
      ) : (
        <>
          {spaceId !== null ? (
            <Button
              variant="outline"
              className={outlineClass}
              aria-haspopup="dialog"
              onClick={() => docs.showSpaceMembers(spaceId)}
            >
              Share
            </Button>
          ) : doc !== undefined && docMenuOf(doc, workspaceRole, docs.spaces).canMoveToSpace ? (
            <Button
              variant="outline"
              className={outlineClass}
              aria-haspopup="dialog"
              onClick={() => setDialog({ kind: "move-to-space", docId: doc.id })}
            >
              Move to a Space
            </Button>
          ) : null}
          {look}
        </>
      )}
      {doc === undefined || !hasDocActions(doc, workspaceRole, docs, false) ? null : (
        <RowMenu
          label="Whiteboard options"
          align="end"
          icon={<EllipsisIcon aria-hidden="true" />}
          className="size-7 shrink-0 text-muted-foreground [&_svg]:size-4"
          contentClassName="w-[240px]"
        >
          {(then) => (
            <DocLifecycleItems
              doc={doc}
              workspaceRole={workspaceRole}
              docs={docs}
              then={then}
              ask={setDialog}
              deleteLabel="Delete whiteboard"
            />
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
      className="shrink-0"
    >
      <SegmentedControlItem value="clean" className="px-2.5 text-sm/5">
        Clean
      </SegmentedControlItem>
      <SegmentedControlItem
        value="sketchy"
        className="px-2.5 font-[Shantell_Sans_Variable,var(--font-sans)] text-sm/5"
      >
        Sketchy
      </SegmentedControlItem>
    </SegmentedControl>
  );
}
