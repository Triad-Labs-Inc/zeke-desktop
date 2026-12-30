import {
  type DocAgentRuns,
  type DocAgentRunsView,
  makeDocAgentRuns,
  noDocAgentRuns,
} from "@zeke/shared/docAgentRunsView";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { closedDocAgentRunsOf, keepClosedDocAgentRuns } from "./closedDocAgentRuns.ts";

const noListener = () => () => undefined;
const noView = () => noDocAgentRuns;

interface OpenDoc {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  /** Only those who may edit get the earlier wording, so another role asks anew. */
  readonly canEdit: boolean;
}

const runsOf = ({ accountId, workspaceId, docId }: OpenDoc): DocAgentRuns =>
  makeDocAgentRuns({
    list: () => window.zeke.listDocAgentRuns(accountId, workspaceId, docId),
    read: (runId) => window.zeke.getDocAgentRun(accountId, workspaceId, docId, runId),
    undo: (runId) => window.zeke.undoDocAgentRun(accountId, workspaceId, docId, runId),
    closed: closedDocAgentRunsOf(accountId, workspaceId, docId),
    saveClosed: (closed) => keepClosedDocAgentRuns(accountId, workspaceId, docId, closed),
  });

/** What agents changed in the open doc of a Space; `runs` is `null` where there is nothing to ask. */
export function useDocAgentRuns({
  accountId,
  workspaceId,
  docId,
  canEdit,
  isInSpace,
}: OpenDoc & { readonly isInSpace: boolean }): {
  readonly view: DocAgentRunsView;
  readonly runs: DocAgentRuns | null;
} {
  const runs = useMemo(
    () => (isInSpace ? runsOf({ accountId, workspaceId, docId, canEdit }) : null),
    [accountId, workspaceId, docId, canEdit, isInSpace],
  );
  useEffect(() => {
    if (runs === null) return undefined;
    void runs.start();
    const unsubscribe = window.zeke.onDocAgentRunsChanged((event) => {
      if (
        event.accountId === accountId &&
        event.workspaceId === workspaceId &&
        (event.docId === null || event.docId === docId)
      ) {
        void runs.refresh();
      }
    });
    return () => {
      unsubscribe();
      runs.stop();
    };
  }, [runs, accountId, workspaceId, docId]);
  return { runs, view: useSyncExternalStore(runs?.subscribe ?? noListener, runs?.get ?? noView) };
}
