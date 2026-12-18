import type { StudioScope } from "@zeke/shared";
import { memo, useEffect, useState } from "react";
import type { StudioCopiedFrom, StudioPrivateCopyZekeApi } from "../../../studioPrivateCopyIpc.ts";
import { publishedWhen } from "../../lib/studioPublish.ts";

/**
 * Above a Studio document that is a private copy of a Space document:
 * where it came from and when, from this computer's own record, and that
 * the two are separate. Nothing for a file that is not a copy.
 */
export const StudioCopiedFromNote = memo(function StudioCopiedFromNote({
  fileId,
  scope,
  api = window.zeke,
}: {
  readonly fileId: string;
  readonly scope: StudioScope | null;
  readonly api?: Pick<StudioPrivateCopyZekeApi, "getStudioCopiedFrom">;
}) {
  const [from, setFrom] = useState<StudioCopiedFrom | null>(null);
  const accountId = scope?.accountId;
  const workspaceId = scope?.workspaceId;
  useEffect(() => {
    let active = true;
    if (accountId === undefined || workspaceId === undefined) {
      setFrom(null);
    } else {
      api.getStudioCopiedFrom({ fileId, expectedScope: { accountId, workspaceId } }).then(
        (answer) => {
          if (active) setFrom(answer);
        },
        () => {
          if (active) setFrom(null);
        },
      );
    }
    return () => {
      active = false;
    };
  }, [api, fileId, accountId, workspaceId]);

  if (from === null) {
    return null;
  }
  const where = from.spaceName === "" ? "" : ` in ${from.spaceName}`;
  const when = publishedWhen(from.copiedAt);
  return (
    <p
      role="status"
      data-testid="studio-copied-from-note"
      className="shrink-0 truncate border-b border-border px-3 py-1.5 text-[12px]/4 text-muted-foreground"
    >
      {`A private copy of ${from.title === "" ? "a document" : `"${from.title}"`}${where}${when === "" ? "" : `, taken ${when}`}. Changes here stay in Studio.`}
    </p>
  );
});
