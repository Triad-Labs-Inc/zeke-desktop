import { ExternalLinkIcon } from "lucide-react";
import { useMemo } from "react";
import type { NativeConnectionDuplicate } from "../../../connectionImportsIpc.ts";
import { listWords } from "../../lib/agentSetupWords.ts";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useOwnCopies, useShowSetupFile } from "../../lib/useOwnCopies.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { ConnectionGroup, FactRow, RowsCard } from "./connection-parts.tsx";

/** What agents have of this app by themselves (board b10O). Nothing while there is none. */
export function OwnCopies({
  scope,
  connectionId,
  name,
  worksHere,
  readAt,
}: {
  scope: ConnectionsScope;
  connectionId: string;
  name: string;
  /** Main looks only for connections of this workspace. */
  worksHere: boolean;
  /** It looks again whenever this is another. */
  readAt: number;
}) {
  const place = useMemo(
    () => (worksHere ? { kind: "connection" as const, connectionId } : null),
    [worksHere, connectionId],
  );
  const copies = useOwnCopies(scope, place, readAt);
  const { notice, showFile } = useShowSetupFile(scope);
  return copies.length === 0 ? null : (
    <ConnectionGroup title="Also set up outside Zeke">
      <RowsCard>
        <ul className="flex flex-col divide-y">
          {copies.map(({ source: { provider, file, name: nameThere } }) => {
            const agent = studioProviderLabels[provider];
            return (
              <li key={`${provider} ${file} ${nameThere}`}>
                <FactRow
                  icon={ExternalLinkIcon}
                  title={`${agent} has its own ${name}`}
                  detail={`Found in ${file}`}
                  wrapsTitle
                >
                  <Button
                    variant="outline"
                    aria-label={`Show me where ${agent} has ${name}, in ${file}`}
                    onClick={() => void showFile(file)}
                  >
                    Show me where
                  </Button>
                </FactRow>
              </li>
            );
          })}
        </ul>
      </RowsCard>
      <Notice text={notice} />
      <p className="text-detail leading-5 text-muted-foreground">
        Blocking a tool here doesn’t block it there. Zeke never changes or removes these. Remove
        them there if you want only Zeke’s rules to count.
      </p>
    </ConnectionGroup>
  );
}

/** The same in a thread's list of apps, in one quiet line for all of them. */
export function OwnCopiesInThread({
  scope,
  copies,
  nameOf,
}: {
  scope: ConnectionsScope;
  /** Of one agent, all for apps in the list. */
  copies: ReadonlyArray<NativeConnectionDuplicate>;
  nameOf: (connectionId: string) => string | undefined;
}) {
  const { notice, showFile } = useShowSetupFile(scope);
  const [first, ...others] = copies;
  if (first === undefined) {
    return null;
  }
  const names = [...new Set(copies.flatMap(({ connectionId }) => nameOf(connectionId) ?? []))];
  return (
    <div className="border-t">
      <FactRow
        icon={ExternalLinkIcon}
        title={`${studioProviderLabels[first.source.provider]} also has its own ${listWords(names)}`}
        detail="Zeke’s rules don’t count there."
        wrapsTitle
      >
        {others.length === 0 ? (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Show ${first.source.file} in its folder`}
            onClick={() => void showFile(first.source.file)}
          >
            Show file
          </Button>
        ) : null}
      </FactRow>
      <Notice text={notice} />
    </div>
  );
}
