import { useEffect, useState } from "react";
import type { SeenBy } from "./fileDrops.ts";
import { membersNow } from "./onlyYouAcross.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/**
 * Who is in the Space `spaceId` now, asked of the server each time it is
 * named anew, never told from the list on screen; `null` until it answers,
 * when it does not, and with no Space.
 */
export function useSeenBy(entry: AccountWorkspace, spaceId: string | null): SeenBy {
  const [read, setRead] = useState<{ readonly spaceId: string; readonly members: number } | null>(
    null,
  );
  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  useEffect(() => {
    if (spaceId === null) return undefined;
    let current = true;
    void membersNow(accountId, workspaceId, spaceId).then((members) => {
      if (current) setRead(members === null ? null : { spaceId, members });
    });
    return () => {
      current = false;
    };
  }, [accountId, workspaceId, spaceId]);
  if (spaceId === null || read?.spaceId !== spaceId) return null;
  return read.members <= 1 ? "only-you" : { members: read.members };
}
