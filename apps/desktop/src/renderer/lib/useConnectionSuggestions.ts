import { useEffect, useState } from "react";
import type { ConnectionSuggestions } from "../../connectionsIpc.ts";
import type { ConnectionsScope } from "./useConnections.ts";

/** The apps wait this long for them, so that nothing moves once it can be clicked. */
const longestWaitMs = 400;

export interface ShownSuggestions extends Pick<ConnectionSuggestions, "apps"> {
  /** `null` for a project the person can't open any more, of which nothing is said then. */
  readonly projectName: string | null;
}

/**
 * Apps for the person's project, asked for when `isShown` first holds: main
 * looks through the project only for somebody who sees the answer. `undefined`
 * until it is known, and then it stays; one that takes too long, or comes when
 * it is no longer shown, is not used.
 */
export function useConnectionSuggestions(
  { accountId, workspaceId }: ConnectionsScope,
  isShown: boolean,
): ShownSuggestions | null | undefined {
  const [suggestions, setSuggestions] = useState<ShownSuggestions | null>();
  useEffect(() => {
    if (!isShown || suggestions !== undefined) {
      return undefined;
    }
    let isOver = false;
    const end = () => {
      isOver = true;
      window.clearTimeout(timer);
    };
    // The first to come settles it.
    const settle = (value: ShownSuggestions | null) => {
      if (!isOver) {
        end();
        setSuggestions(value);
      }
    };
    const timer = window.setTimeout(() => settle(null), longestWaitMs);
    const find = async (): Promise<ShownSuggestions | null> => {
      const answer = await window.zeke.getConnectionSuggestions(accountId, workspaceId);
      if (isOver || answer.status !== "done" || answer.value === null) {
        return null;
      }
      const { projectId, apps } = answer.value;
      const projects = await window.zeke.getConnectionProjects(accountId, workspaceId);
      const project =
        projects.status === "done"
          ? projects.value.find((one) => one.projectId === projectId)
          : undefined;
      return { projectName: project?.name ?? null, apps };
    };
    find()
      .then(settle)
      .catch(() => settle(null));
    return end;
  }, [isShown, suggestions, accountId, workspaceId]);
  return suggestions;
}
