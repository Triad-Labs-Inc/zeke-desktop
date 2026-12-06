import { useMemo, useState } from "react";

/**
 * Quiet cards the person closed for good, per account and workspace, in
 * the window's own `localStorage`: nothing the server or another computer
 * needs to know. Storage that is blocked or full only means the card comes
 * back next time, never an error.
 */
export type DismissalName = "general-solo" | "general-slack";

const storageKey = (name: DismissalName, accountId: string, workspaceId: string) =>
  `zeke.dismissed.${name}.${accountId}.${workspaceId}`;

/** In-session fallback when `localStorage` refuses writes, so dismissals survive channel switches. */
const fallbackDismissed = new Set<string>();

function readDismissed(name: DismissalName, accountId: string, workspaceId: string) {
  const key = storageKey(name, accountId, workspaceId);
  if (fallbackDismissed.has(key)) {
    return true;
  }
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function rememberDismissed(name: DismissalName, accountId: string, workspaceId: string) {
  const key = storageKey(name, accountId, workspaceId);
  try {
    window.localStorage.setItem(key, "1");
  } catch {
    // Remembered in memory for this run; comes back after a restart.
    fallbackDismissed.add(key);
  }
}

/** Whether the card was closed here, and how to close it. */
export function useDismissed(
  name: DismissalName,
  accountId: string,
  workspaceId: string,
): [dismissed: boolean, dismiss: () => void] {
  const key = storageKey(name, accountId, workspaceId);
  const stored = useMemo(
    () => readDismissed(name, accountId, workspaceId),
    [name, accountId, workspaceId],
  );
  // Closed in this run, so the card goes even when storage refused it.
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const dismiss = () => {
    rememberDismissed(name, accountId, workspaceId);
    setClosed((before) => new Set(before).add(key));
  };
  return [stored || closed.has(key), dismiss];
}
