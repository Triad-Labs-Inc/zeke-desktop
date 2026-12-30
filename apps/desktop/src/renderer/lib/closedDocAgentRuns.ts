import {
  type ClosedDocAgentRuns,
  closedDocAgentRunsIn,
  withClosedDocAgentRuns,
} from "@zeke/shared/docAgentRunsView";

/**
 * Which lines about agents' changes the person closed in each doc of a
 * workspace, kept in the window's own `localStorage`. Storage that is blocked
 * or full keeps them for this run only.
 */
const keyOf = (accountId: string, workspaceId: string) =>
  `zeke.closedDocAgentRuns.${accountId}.${workspaceId}`;

const inMemory = new Map<string, string>();

const read = (key: string): string | null => {
  const kept = inMemory.get(key);
  if (kept !== undefined) return kept;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const closedDocAgentRunsOf = (
  accountId: string,
  workspaceId: string,
  docId: string,
): ClosedDocAgentRuns => closedDocAgentRunsIn(read(keyOf(accountId, workspaceId)), docId);

export const keepClosedDocAgentRuns = (
  accountId: string,
  workspaceId: string,
  docId: string,
  closed: ClosedDocAgentRuns,
): void => {
  const key = keyOf(accountId, workspaceId);
  const text = withClosedDocAgentRuns(read(key), docId, closed);
  try {
    window.localStorage.setItem(key, text);
    inMemory.delete(key);
  } catch {
    inMemory.set(key, text);
  }
};
