import { useId, useState } from "react";
import type { ConnectionSummary } from "../../../connectionsIpc.ts";
import { fullAccessReachOf, fullAccessWords } from "../../lib/fullAccessApps.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { ConfirmDialog } from "../confirm-dialog.tsx";
import { Notice } from "../notice.tsx";
import { Switch } from "../ui/switch.tsx";
import { RowsCard, RowWords } from "./connection-parts.tsx";
import { FullAccessReachWords } from "./full-access-reach-words.tsx";

/**
 * Whether Full access covers the person's apps in this workspace: the same setting as the question
 * in a thread. Off counts at once; on first says what that question says.
 */
export function FullAccessApps({
  scope,
  connections,
  onRefusedLate,
}: {
  scope: ConnectionsScope;
  connections: ReadonlyArray<ConnectionSummary>;
  /** It could not be taken back, and the person has left the page by then. */
  onRefusedLate: (setting: string, message: string) => void;
}) {
  // Studio's settings are the open workspace's, which can be a moment behind the page's.
  const isThere = useStudioStore(
    (s) =>
      s.enabled &&
      s.snapshotLoaded &&
      s.scope?.accountId === scope.accountId &&
      s.scope.workspaceId === scope.workspaceId,
  );
  const mayUseApps = useStudioStore((s) => s.studioSettings.fullAccessMayUseApps === true);
  const save = useStudioStore((s) => s.actions.letFullAccessUseApps);
  const [isAsking, setIsAsking] = useState(false);
  const [isTakingBack, setIsTakingBack] = useState(false);
  const mounted = useMounted();
  const [notice, setNotice] = useState<string | null>(null);
  const titleId = useId();
  const detailId = useId();
  const reach = fullAccessReachOf(
    connections.map((one) => ({
      ...one,
      isOutsideWorkspace: !one.workspaceIds.includes(scope.workspaceId),
    })),
  );
  if (!isThere || reach === null) return null;

  const takeBack = async () => {
    setIsTakingBack(true);
    await save(false, (message) =>
      mounted.current ? setNotice(message) : onRefusedLate("Full access", message),
    );
    setIsTakingBack(false);
  };
  return (
    <div className="flex flex-col gap-2">
      <RowsCard>
        {/* Relative for the switch's hidden input, which would else make the window itself scroll. */}
        <div className="relative flex items-center gap-3 py-3.5">
          <RowWords
            title="Full access can use apps without asking"
            titleId={titleId}
            detail="Counts for this workspace. When off, agents ask wherever you chose Ask. Blocked tools stay blocked."
            detailId={detailId}
            wraps
          />
          <Switch
            aria-labelledby={titleId}
            aria-describedby={detailId}
            checked={mayUseApps && !isTakingBack}
            unavailable={isTakingBack}
            onCheckedChange={(isOn) => {
              setNotice(null);
              if (isOn) setIsAsking(true);
              else void takeBack();
            }}
          />
        </div>
      </RowsCard>
      <Notice text={notice} />
      <ConfirmDialog
        confirmation={
          isAsking
            ? {
                title: fullAccessWords.title,
                description: (
                  <>
                    <FullAccessReachWords reach={reach} />{" "}
                    <span className="mt-2 block">{fullAccessWords.where}</span>
                  </>
                ),
                confirmLabel: fullAccessWords.yes,
                destructive: false,
                onConfirm: async () => {
                  let failure: string | null = null;
                  await save(true, (message) => {
                    failure = message;
                  });
                  return failure;
                },
              }
            : null
        }
        onClose={() => setIsAsking(false)}
      />
    </div>
  );
}
