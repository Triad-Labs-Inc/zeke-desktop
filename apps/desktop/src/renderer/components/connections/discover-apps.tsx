import { SearchIcon } from "lucide-react";
import { directoryCategories, type DirectoryApp } from "../../../connectionDirectory.ts";
import type { ConnectionSummary, ConnectionsOverview } from "../../../connectionsIpc.ts";
import { connectedWord } from "../../lib/connectionWords.ts";
import { Button } from "../ui/button.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import { ConnectionGroup, FactRow, RowsCard, RowWords } from "./connection-parts.tsx";

/** Two columns where there is room, one where there is not. */
export const appsGridClass = "grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-x-8";

const matches = (app: DirectoryApp, query: string) =>
  `${app.name} ${app.summary}`.toLowerCase().includes(query);

/** The apps Zeke lists (board 1), by what they are for. */
export function DiscoverApps({
  overview: { apps, connections },
  query,
  onOpen,
  onOpenConnection,
  onConnect,
  onAddLink,
}: {
  overview: ConnectionsOverview;
  query: string;
  onOpen: (appId: string) => void;
  /** For an app that is connected already. */
  onOpenConnection: (connectionId: string) => void;
  onConnect: (app: DirectoryApp, opener: HTMLElement) => void;
  onAddLink: () => void;
}) {
  const wanted = query.trim().toLowerCase();
  const found = apps.filter((app) => matches(app, wanted));
  if (found.length === 0 && wanted !== "") {
    return <NothingFound query={query.trim()} onAddLink={onAddLink} />;
  }
  return (
    <div className="flex flex-col gap-6">
      {directoryCategories.map((category) => {
        const inCategory = found.filter((app) => app.category === category);
        return inCategory.length === 0 ? null : (
          <ConnectionGroup key={category} title={category} className="gap-1">
            <ul className={appsGridClass}>
              {inCategory.map((app) => (
                <AppRow
                  key={app.appId}
                  app={app}
                  connection={connections.find((one) => one.appId === app.appId)}
                  onOpen={onOpen}
                  onOpenConnection={onOpenConnection}
                  onConnect={onConnect}
                />
              ))}
            </ul>
          </ConnectionGroup>
        );
      })}
    </div>
  );
}

function AppRow({
  app,
  connection,
  onOpen,
  onOpenConnection,
  onConnect,
}: {
  app: DirectoryApp;
  connection: ConnectionSummary | undefined;
  onOpen: (appId: string) => void;
  onOpenConnection: (connectionId: string) => void;
  onConnect: (app: DirectoryApp, opener: HTMLElement) => void;
}) {
  return (
    <li className="flex min-w-0 items-center gap-3 py-2">
      <button
        type="button"
        data-connections-row={connection?.connectionId ?? app.appId}
        onClick={() =>
          connection === undefined ? onOpen(app.appId) : onOpenConnection(connection.connectionId)
        }
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <ConnectionMark appId={app.appId} />
        <RowWords title={app.name} detail={app.summary} />
      </button>
      {connection === undefined ? (
        <Button
          size="sm"
          variant="outline"
          aria-label={`Connect ${app.name}`}
          onClick={(event) => onConnect(app, event.currentTarget)}
        >
          Connect
        </Button>
      ) : (
        <span className="shrink-0 text-detail text-muted-foreground">
          {connectedWord(connection)}
        </span>
      )}
    </li>
  );
}

export function NothingFound({ query, onAddLink }: { query: string; onAddLink: () => void }) {
  return (
    <RowsCard>
      <FactRow
        icon={SearchIcon}
        title={`No app matches “${query}”`}
        detail="If it has an MCP link, you can add it yourself."
      >
        <Button size="sm" variant="outline" onClick={onAddLink}>
          Add unlisted app
        </Button>
      </FactRow>
    </RowsCard>
  );
}
