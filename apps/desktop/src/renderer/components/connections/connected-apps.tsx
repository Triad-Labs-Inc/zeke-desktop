import type { ConnectionSummary } from "../../../connectionsIpc.ts";
import { lastUsedWords } from "../../lib/connectedAgentWords.ts";
import { SettingsCard } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import { RowsCard, RowWords } from "./connection-parts.tsx";
import { NothingFound } from "./discover-apps.tsx";

/** The apps the person connected. */
export function ConnectedApps({
  connections,
  now,
  query,
  onDiscover,
  onAddLink,
}: {
  connections: ReadonlyArray<ConnectionSummary>;
  now: number;
  query: string;
  onDiscover: () => void;
  onAddLink: () => void;
}) {
  const wanted = query.trim().toLowerCase();
  if (connections.length === 0) {
    return <NothingConnected onDiscover={onDiscover} />;
  }
  const found = connections.filter((one) => one.name.toLowerCase().includes(wanted));
  if (found.length === 0) {
    return <NothingFound query={query.trim()} onAddLink={onAddLink} />;
  }
  return (
    <RowsCard>
      <ul className="flex flex-col divide-y">
        {found.map((connection) => (
          <li key={connection.connectionId} className="flex items-center gap-3 py-3.5">
            <ConnectionMark appId={connection.appId} />
            <RowWords
              title={connection.name}
              {...(connection.accountLabel === null ? {} : { detail: connection.accountLabel })}
            />
            <span className="shrink-0 text-detail text-muted-foreground">
              {connection.lastUsedAt === null
                ? "Never used"
                : lastUsedWords(connection.lastUsedAt, now)}
            </span>
          </li>
        ))}
      </ul>
    </RowsCard>
  );
}

function NothingConnected({ onDiscover }: { onDiscover: () => void }) {
  return (
    <SettingsCard className="gap-4 p-6">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">Give your agents the apps you work in</h2>
        <p className="text-muted-foreground">
          Sign in once, and every agent in Studio can use it. You decide what they may do.
        </p>
      </div>
      <Button className="self-start" onClick={onDiscover}>
        Find an app
      </Button>
    </SettingsCard>
  );
}
