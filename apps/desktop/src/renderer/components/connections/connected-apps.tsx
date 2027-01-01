import { ChevronRightIcon, ShieldIcon } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import type { DirectoryApp } from "../../../connectionDirectory/directoryApp.ts";
import type { ConnectionSummary } from "../../../connectionsIpc.ts";
import { lastUsedWords } from "../../lib/connectedAgentWords.ts";
import { isNamed, makeConnectionSearch } from "../../lib/connectionSearch.ts";
import { connectionLine, needsYouWords, placeOf } from "../../lib/connectionWords.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useLocalServerDetails } from "../../lib/useLocalServerDetails.ts";
import { useTryAgain } from "../../lib/useTryAgain.ts";
import { Notice } from "../notice.tsx";
import { SettingsCard } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import {
  ConnectionGroup,
  FoundCount,
  QuietNotice,
  RowsCard,
  RowWords,
} from "./connection-parts.tsx";
import { appsGridClass, NothingFound } from "./discover-apps.tsx";

/** With more than this many at work, each gets one line and half the width. */
const mostInFull = 6;

const wordsOfUse = ({ lastUsedAt }: ConnectionSummary, now: number) =>
  lastUsedAt === null ? "Never used" : lastUsedWords(lastUsedAt, now);

/** The apps the person connected (boards 6 and 20): those that wait for them, then those at work. */
export function ConnectedApps({
  fullAccess,
  connections,
  endsWithApp,
  apps,
  now,
  query,
  scope,
  onOpen,
  onSignIn,
  onTried,
  onDiscover,
  onAddLink,
  onBringIn,
}: {
  /** The switch for all of them, under them while there are any. */
  fullAccess: ReactNode;
  connections: ReadonlyArray<ConnectionSummary>;
  /** This computer has no safe place for sign-ins. */
  endsWithApp: boolean;
  /** The listed ones, which say what a connected app is for. */
  apps: ReadonlyArray<DirectoryApp>;
  now: number;
  query: string;
  scope: ConnectionsScope;
  onOpen: (connectionId: string) => void;
  onSignIn: (connection: ConnectionSummary, opener: HTMLElement) => void;
  /** Main tried to reach an app again. */
  onTried: () => Promise<void>;
  onDiscover: () => void;
  onAddLink: () => void;
  onBringIn: () => void;
}) {
  const wanted = query.trim();
  // Only these, or one the person hasn't connected would fit better and leave theirs out.
  const search = useMemo(
    () =>
      makeConnectionSearch(
        apps.filter((app) => connections.some((one) => one.appId === app.appId)),
      ),
    [apps, connections],
  );
  const signInAgain = endsWithApp ? (
    <QuietNotice
      icon={ShieldIcon}
      title="You’ll sign in again after you quit Zeke"
      detail="Secure storage isn’t available here, so Zeke keeps sign-ins only while it’s open."
    />
  ) : null;
  if (connections.length === 0) {
    return (
      <div className="flex flex-col gap-7">
        {signInAgain}
        <NothingConnected onDiscover={onDiscover} onBringIn={onBringIn} />
      </div>
    );
  }
  const matching = wanted === "" ? [] : search(wanted);
  const found = connections.filter(
    (one) =>
      wanted === "" || isNamed(one.name, wanted) || matching.some((app) => app.appId === one.appId),
  );
  if (found.length === 0) {
    return (
      <>
        <FoundCount count={0} />
        <NothingFound query={wanted} onAddLink={onAddLink} />
      </>
    );
  }
  const waiting = found.filter((one) => needsYouWords(one) !== null);
  const working = found
    .filter((one) => needsYouWords(one) === null)
    .toSorted((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""));
  const isCompact = working.length > mostInFull;
  return (
    <>
      <FoundCount count={wanted === "" ? null : found.length} />
      <div className="flex flex-col gap-7">
        {signInAgain}
        {waiting.length === 0 ? null : (
          <ConnectionGroup title="Needs you">
            <RowsCard>
              <ul className="flex flex-col divide-y">
                {waiting.map((connection) => (
                  <WaitingRow
                    key={connection.connectionId}
                    connection={connection}
                    now={now}
                    scope={scope}
                    onOpen={onOpen}
                    onSignIn={onSignIn}
                    onTried={onTried}
                  />
                ))}
              </ul>
            </RowsCard>
          </ConnectionGroup>
        )}
        {working.length === 0 ? null : (
          <ConnectionGroup title="Working" {...(isCompact ? { aside: "Last used first" } : {})}>
            {isCompact ? (
              <ul className={appsGridClass}>
                {working.map((connection) => {
                  const place = placeOf(connection);
                  return (
                    <li key={connection.connectionId} className="flex min-w-0 py-2">
                      <OpenButton connection={connection} onOpen={onOpen}>
                        <RowWords
                          title={connection.name}
                          {...(place === null ? {} : { detail: place })}
                        />
                        <span className="shrink-0 text-detail text-muted-foreground">
                          {wordsOfUse(connection, now)}
                        </span>
                        <Chevron />
                      </OpenButton>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <RowsCard>
                <ul className="flex flex-col divide-y">
                  {working.map((connection) => (
                    <li key={connection.connectionId} className="flex py-3.5">
                      <OpenButton connection={connection} onOpen={onOpen}>
                        <RowWords title={connection.name} detail={connectionLine(connection)} />
                        <span className="w-24 shrink-0 text-right text-detail text-muted-foreground">
                          {wordsOfUse(connection, now)}
                        </span>
                        <Chevron />
                      </OpenButton>
                    </li>
                  ))}
                </ul>
              </RowsCard>
            )}
          </ConnectionGroup>
        )}
        {fullAccess}
        <p className="text-detail leading-5 text-muted-foreground">
          GitHub isn’t here on purpose. Studio uses the gh sign-in already on this computer. Slack
          is under Workspace settings.
        </p>
      </div>
    </>
  );
}

function Chevron() {
  return <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
}

/** The row's words as the button that opens the connection. */
function OpenButton({
  connection: { connectionId, appId },
  onOpen,
  children,
}: {
  connection: ConnectionSummary;
  onOpen: (connectionId: string) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-connections-row={connectionId}
      onClick={() => onOpen(connectionId)}
      className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <ConnectionMark appId={appId} />
      {children}
    </button>
  );
}

function WaitingRow({
  connection,
  now,
  scope,
  onOpen,
  onSignIn,
  onTried,
}: {
  connection: ConnectionSummary;
  /** When main last said how the connections are. */
  now: number;
  scope: ConnectionsScope;
  onOpen: (connectionId: string) => void;
  onSignIn: (connection: ConnectionSummary, opener: HTMLElement) => void;
  onTried: () => Promise<void>;
}) {
  const { connectionId, name, status, isLocal } = connection;
  // A tool on this computer goes on starting after main has answered, and until that is over its
  // status is the old one. Main says when it is, and then this is read again.
  const { details, reload } = useLocalServerDetails(
    scope,
    isLocal && status === "unreachable" ? connectionId : null,
    now,
  );
  const isStarting = details?.isStarting === true;
  const { isTrying, notice, tryAgain } = useTryAgain({
    scope,
    connection,
    onTried: async () => {
      await onTried();
      await reload();
    },
  });
  return (
    <li className="flex flex-col gap-2 py-3.5">
      <div className="flex items-center gap-3">
        <OpenButton connection={connection} onOpen={onOpen}>
          <RowWords
            title={name}
            detail={[
              placeOf(connection),
              isStarting
                ? "Starting. The first start can take a minute."
                : needsYouWords(connection),
            ]
              .filter((words) => words !== null)
              .join(" · ")}
            wraps
          />
        </OpenButton>
        {status === "signed_out" ? (
          <Button
            aria-label={`Sign in to ${name}`}
            onClick={(event) => onSignIn(connection, event.currentTarget)}
          >
            Sign in
          </Button>
        ) : status === "unreachable" ? (
          <Button
            variant="outline"
            aria-label={`Try ${name} again`}
            disabled={isTrying || isStarting}
            onClick={() => void tryAgain()}
          >
            Try again
          </Button>
        ) : status === "ready" || status === "needs_trust" ? (
          <Button
            variant="outline"
            aria-label={`Review ${name}`}
            onClick={() => onOpen(connectionId)}
          >
            Review
          </Button>
        ) : null}
      </div>
      <span role="status" className="sr-only">
        {isStarting ? `Starting ${name}` : ""}
      </span>
      <Notice text={status === "unreachable" && !isStarting ? notice : null} />
    </li>
  );
}

function NothingConnected({
  onDiscover,
  onBringIn,
}: {
  onDiscover: () => void;
  onBringIn: () => void;
}) {
  return (
    <SettingsCard className="gap-4 p-6">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">Give your agents the apps you work in</h2>
        <p className="text-muted-foreground">
          Sign in once, and every agent in Studio can use it. You decide what they may do.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onDiscover}>Find an app</Button>
        <Button variant="outline" onClick={onBringIn}>
          Bring in tools you already use
        </Button>
      </div>
    </SettingsCard>
  );
}
