import type { DocAgentChangeMark } from "@zeke/shared/docAgentRunsView";
import type { ReactNode } from "react";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { isEditableTarget } from "../lib/editableTarget.ts";
import { useDocAgentRuns } from "../lib/useDocAgentRuns.ts";
import { useDocSessionValue } from "../lib/useDocSession.ts";
import { DocAgentBar } from "./doc-agent-bar.tsx";
import type { DocumentFrameState } from "./document-frame.tsx";

interface OpenDocument {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  readonly frame: DocumentFrameState;
}

/** What agents changed in the open whiteboard, deck or workbook, and whether this person may undo it. */
export function useDocumentAgentRuns({
  accountId,
  workspaceId,
  docId,
  frame: { store, doc, gone },
}: OpenDocument) {
  const canUndo = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).bodyMode === "edit",
  );
  const canSeeHistory = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, doc?.role).canSeeHistory,
  );
  const { runs, view } = useDocAgentRuns({
    accountId,
    workspaceId,
    docId,
    isInSpace: gone === null && typeof doc?.spaceId === "string",
    // By the listed role until the session says, as on a doc's page.
    canEdit: canSeeHistory,
  });
  return { canUndo, runs, view };
}

const noResize = () => undefined;

/**
 * What is being typed in a slide or a cell goes into the doc as its box loses
 * the focus. Pressing Undo takes the focus, but not for everyone: a screen
 * reader can press it from where the person types.
 */
const endTyping = () => {
  const { activeElement } = document;
  if (activeElement instanceof HTMLElement && isEditableTarget(activeElement)) activeElement.blur();
};

/** The bar of agents' changes under the header of a deck or a workbook, and what it marks there. */
export function useEditorAgentBar({
  onShow,
  onLeave,
  ...open
}: OpenDocument & {
  /** Goes to what is marked. Keep both the same. */
  readonly onShow: () => void;
  readonly onLeave: () => void;
}): { readonly bar: ReactNode; readonly marks: ReadonlyArray<DocAgentChangeMark> } {
  const { canUndo, runs, view } = useDocumentAgentRuns(open);
  return {
    marks: view.marks,
    bar:
      runs === null ? null : (
        <DocAgentBar
          place="editor"
          viewerId={open.accountId}
          view={view}
          runs={runs}
          canUndo={canUndo}
          beforeUndo={endTyping}
          onResize={noResize}
          onScrollToChange={onShow}
          onLeave={onLeave}
        />
      ),
  };
}
