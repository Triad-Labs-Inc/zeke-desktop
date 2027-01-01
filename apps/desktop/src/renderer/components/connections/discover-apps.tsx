import { PlugIcon, SearchIcon } from "lucide-react";
import { useMemo } from "react";
import {
  type DirectoryApp,
  directoryCategories,
} from "../../../connectionDirectory/directoryApp.ts";
import type { ConnectionsOverview, ConnectionSummary } from "../../../connectionsIpc.ts";
import { isNamed, makeConnectionSearch } from "../../lib/connectionSearch.ts";
import { connectedWord, suggestionWords } from "../../lib/connectionWords.ts";
import type { ShownSuggestions } from "../../lib/useConnectionSuggestions.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import { ConnectionGroup, FactRow, FoundCount, RowsCard, RowWords } from "./connection-parts.tsx";

/** Two columns where there is room, one where there is not. */
export const appsGridClass = "grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-x-8";

interface RowActions {
  readonly onOpen: (appId: string) => void;
  /** For an app that is connected already. */
  readonly onOpenConnection: (connectionId: string) => void;
  readonly onConnect: (app: DirectoryApp, opener: HTMLElement) => void;
}

/** The apps Zeke lists (board 1): those for the person's project, then all by what they are for. */
export function DiscoverApps({
  overview: { apps, connections },
  suggestions,
  query,
  onAddLink,
  ...actions
}: RowActions & {
  overview: ConnectionsOverview;
  suggestions: ShownSuggestions | null;
  query: string;
  onAddLink: () => void;
}) {
  const search = useMemo(() => makeConnectionSearch(apps), [apps]);
  const connectionOf = (app: DirectoryApp) => connections.find((one) => one.appId === app.appId);
  const wanted = query.trim();
  if (wanted !== "") {
    const found = search(wanted);
    // An app that isn't listed is known by its name alone.
    const unlisted = connections.filter(
      (one) => !apps.some((app) => app.appId === one.appId) && isNamed(one.name, wanted),
    );
    const count = found.length + unlisted.length;
    const rows =
      count === 0 ? (
        <NothingFound query={wanted} onAddLink={onAddLink} />
      ) : (
        <RowsCard>
          <ul aria-label="Apps found" className="flex flex-col divide-y">
            {found.map((app) => (
              <AppRow
                key={app.appId}
                app={app}
                connection={connectionOf(app)}
                inCard
                {...actions}
              />
            ))}
            {unlisted.map((connection) => (
              <li key={connection.connectionId} className="flex min-w-0 items-center gap-3 py-3.5">
                <RowButton
                  rowId={connection.connectionId}
                  appId={connection.appId}
                  title={connection.name}
                  onClick={() => actions.onOpenConnection(connection.connectionId)}
                />
                <ConnectedWord connection={connection} />
              </li>
            ))}
          </ul>
        </RowsCard>
      );
    return (
      <>
        <FoundCount count={count} />
        {rows}
      </>
    );
  }
  if (apps.length === 0) {
    return (
      <>
        <FoundCount count={null} />
        <NothingListed onAddLink={onAddLink} />
      </>
    );
  }
  const suggested = (suggestions?.apps ?? []).flatMap(({ appId, reason }) => {
    const app = apps.find((one) => one.appId === appId);
    // Connected since they were worked out, it is among the others.
    return app === undefined || connectionOf(app) !== undefined ? [] : [{ app, reason }];
  });
  return (
    <>
      <FoundCount count={null} />
      <div className="flex flex-col gap-6">
        {suggestions === null || suggested.length === 0 ? null : (
          <ConnectionGroup
            title={`Suggested for ${suggestions.projectName ?? "you"}`}
            className="mb-1"
          >
            <RowsCard>
              <ul className="flex flex-col divide-y">
                {suggested.map(({ app, reason }, index) => (
                  <AppRow
                    key={app.appId}
                    app={app}
                    connection={undefined}
                    reason={suggestionWords(app, reason, suggestions.projectName)}
                    inCard
                    isFirst={index === 0}
                    {...actions}
                  />
                ))}
              </ul>
            </RowsCard>
            <p className="text-detail leading-5 text-muted-foreground">
              Worked out on this computer, from your project and your own messages.
            </p>
          </ConnectionGroup>
        )}
        {directoryCategories.map((category) => {
          const inCategory = apps.filter(
            (app) => app.category === category && !suggested.some((one) => one.app === app),
          );
          return inCategory.length === 0 ? null : (
            <ConnectionGroup key={category} title={category} className="gap-1">
              <ul className={appsGridClass}>
                {inCategory.map((app) => (
                  <AppRow key={app.appId} app={app} connection={connectionOf(app)} {...actions} />
                ))}
              </ul>
            </ConnectionGroup>
          );
        })}
      </div>
    </>
  );
}

function AppRow({
  app,
  connection,
  reason,
  inCard = false,
  isFirst = false,
  onOpen,
  onOpenConnection,
  onConnect,
}: RowActions & {
  app: DirectoryApp;
  connection: ConnectionSummary | undefined;
  /** Why it is suggested, instead of what it is for. */
  reason?: string | null;
  inCard?: boolean;
  /** The one thing to do first. */
  isFirst?: boolean;
}) {
  return (
    <li className={cn("flex min-w-0 items-center gap-3", inCard ? "py-3.5" : "py-2")}>
      <RowButton
        rowId={connection?.connectionId ?? app.appId}
        appId={app.appId}
        title={app.name}
        detail={reason ?? app.summary}
        onClick={() =>
          connection === undefined ? onOpen(app.appId) : onOpenConnection(connection.connectionId)
        }
      />
      {connection === undefined ? (
        <Button
          size={inCard ? "default" : "sm"}
          variant={isFirst ? "default" : "outline"}
          aria-label={`Connect ${app.name}`}
          onClick={(event) => onConnect(app, event.currentTarget)}
        >
          Connect
        </Button>
      ) : (
        <ConnectedWord connection={connection} />
      )}
    </li>
  );
}

function RowButton({
  rowId,
  appId,
  title,
  detail,
  onClick,
}: {
  rowId: string;
  appId: string | null;
  title: string;
  detail?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-connections-row={rowId}
      onClick={onClick}
      className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <ConnectionMark appId={appId} />
      <RowWords title={title} detail={detail} />
    </button>
  );
}

function ConnectedWord({ connection }: { connection: ConnectionSummary }) {
  return (
    <span className="shrink-0 text-detail text-muted-foreground">{connectedWord(connection)}</span>
  );
}

/** While nobody has tried any listed app with Zeke; the rest works by link all the same. */
function NothingListed({ onAddLink }: { onAddLink: () => void }) {
  return (
    <RowsCard>
      <FactRow
        icon={PlugIcon}
        title="No apps to pick from yet"
        detail="Zeke lists an app here once it has been tried. You can add others yourself by their MCP link, and each of their tools asks you first."
      >
        <Button size="sm" variant="outline" onClick={onAddLink}>
          Add unlisted app
        </Button>
      </FactRow>
    </RowsCard>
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
