import { GlobeIcon, TriangleAlertIcon } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { DirectoryApp } from "../../../connectionDirectory/directoryApp.ts";
import type { ConnectionSummary } from "../../../connectionsIpc.ts";
import { type FromSetup, listWords } from "../../lib/agentSetupWords.ts";
import { forgetWantedConnectionPage, wantedConnectionPage } from "../../lib/connectionsPlace.ts";
import { useConnectionSuggestions } from "../../lib/useConnectionSuggestions.ts";
import type { ConnectionsController, ConnectionsScope } from "../../lib/useConnections.ts";
import { useOnline } from "../../lib/useOnline.ts";
import type { LateRefusal } from "../../lib/useLateRefusal.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { SearchInput } from "../ui/search-input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { AddApp, type AddStart } from "./add-app.tsx";
import { AppDetails } from "./app-details.tsx";
import { type BroughtIn, BringInTools } from "./bring-in-tools.tsx";
import { ConnectDialog, type ConnectSubject } from "./connect-dialog.tsx";
import { ConnectedApps } from "./connected-apps.tsx";
import { ConnectionPage } from "./connection-page.tsx";
import { FactRow, QuietNotice, RowsCard } from "./connection-parts.tsx";
import type { WorkspaceChoice } from "./connection-workspaces-dialog.tsx";
import { ConnectionsHeading } from "./connections-heading.tsx";
import { DiscoverApps } from "./discover-apps.tsx";
import { FullAccessApps } from "./full-access-apps.tsx";
import { LoadingRows } from "./loading-rows.tsx";

type Tab = "discover" | "connected";

/** What takes the place of the tabs. */
type Page =
  | { readonly kind: "app"; readonly appId: string }
  | { readonly kind: "connection"; readonly connectionId: string }
  | { readonly kind: "bring_in" }
  /** `start` when it was opened from "bring_in". */
  | { readonly kind: "add"; readonly start?: AddStart };

/**
 * Settings' Connections (boards 1, 3 to 6 and 21): the apps to find and the
 * ones connected, with one of either or "Add an app" in their place. Loaded
 * with the section, and keyed by the account and workspace.
 */
export default function ConnectionsSettings({
  controller,
  lateRefusal,
  scope,
  workspaces,
  titleId,
  title,
  onOpenThread,
}: {
  controller: ConnectionsController;
  lateRefusal: LateRefusal;
  scope: ConnectionsScope;
  /** The account's workspaces, where a connection can work. */
  workspaces: ReadonlyArray<WorkspaceChoice>;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  /** Leaves Settings for a thread in Studio. */
  onOpenThread: (chatId: string) => void;
}) {
  const { overview, readAt, error, reload } = controller;
  const { say: sayLate, clear: clearLate } = lateRefusal;
  useEffect(clearLate, [clearLate]);
  const [tab, setTab] = useState<Tab>("discover");
  const [query, setQuery] = useState("");
  // What was searched for on one tab can hide what the other is opened for.
  const showTab = (next: Tab) => {
    setTab(next);
    setQuery("");
  };
  const [page, setPage] = useState<Page | null>(() => {
    const connectionId = wantedConnectionPage(scope);
    return connectionId === null ? null : { kind: "connection", connectionId };
  });
  useEffect(forgetWantedConnectionPage, []);
  const [subject, setSubject] = useState<ConnectSubject | null>(null);
  const [news, setNews] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const bringInButton = useRef<HTMLButtonElement>(null);
  const isOnline = useOnline();

  // A page and the tabs each take the other's place, and the focus with it.
  // The page of something that is not there any more is the tabs again.
  const app =
    page?.kind === "app" ? overview?.apps.find((one) => one.appId === page.appId) : undefined;
  const connection =
    page?.kind === "connection"
      ? overview?.connections.find((one) => one.connectionId === page.connectionId)
      : undefined;
  const shownPage =
    page?.kind === "add" || page?.kind === "bring_in"
      ? page.kind
      : (app?.appId ?? connection?.connectionId ?? null);
  // While there is nothing to pick from, nothing is looked through either.
  const suggestsApps =
    shownPage === null && tab === "discover" && overview !== undefined && overview.apps.length > 0;
  const suggestions = useConnectionSuggestions(scope, suggestsApps);
  const isWaiting = suggestsApps && suggestions === undefined && query.trim() === "";
  const previousPage = useRef(shownPage);
  const isRowLate = useRef(false);
  useEffect(() => {
    const previous = previousPage.current;
    // Until the rows are there the title has the focus. Somebody who left it meanwhile keeps theirs.
    if (shownPage === null && previous !== null && isWaiting) {
      isRowLate.current = true;
      title.current?.focus();
      return;
    }
    previousPage.current = shownPage;
    const hasMovedOn = isRowLate.current && document.activeElement !== title.current;
    isRowLate.current = false;
    if (shownPage === null && hasMovedOn) {
      return;
    }
    if (shownPage !== null) {
      title.current?.focus();
    } else if (previous !== null) {
      const row =
        previous === "add"
          ? addButton.current
          : previous === "bring_in"
            ? bringInButton.current
            : root.current?.querySelector<HTMLElement>(
                `[data-connections-row="${CSS.escape(previous)}"]`,
              );
      (row ?? title.current)?.focus();
    }
  }, [shownPage, isWaiting, title]);
  // Settings opened straight at this section: its title was not here yet to take the focus.
  useEffect(() => {
    if (document.activeElement === document.body) {
      title.current?.focus();
    }
  }, [title]);

  const open = (next: Page) => {
    clearLate();
    setNews(null);
    setPage(next);
  };
  const openConnection = (connectionId: string) => open({ kind: "connection", connectionId });
  const addLink = () => open({ kind: "add" });
  const bringIn = () => open({ kind: "bring_in" });
  const back = () => setPage(null);
  const connect = (
    { name, appId, readOnlyUrl }: DirectoryApp,
    opener: HTMLElement,
    from: FromSetup | null = null,
    isReadOnly = false,
  ) => {
    setNews(null);
    setSubject({
      name,
      appId,
      canLimitToReading: readOnlyUrl !== undefined,
      startsAt: isReadOnly ? "read" : "all",
      connectionId: null,
      from,
      opener,
    });
  };
  const signIn = ({ connectionId, name, appId }: ConnectionSummary, opener: HTMLElement) => {
    setNews(null);
    setSubject({ name, appId, canLimitToReading: false, connectionId, opener });
  };
  /** "Bring in tools" looks again after each, also when the list itself can't be read again. */
  const [connectedCount, setConnectedCount] = useState(0);
  const onConnected = useCallback(() => {
    setConnectedCount((count) => count + 1);
    void reload();
  }, [reload]);
  const onEnded = useCallback(
    (message: string) => {
      setNews(message);
      setPage(null);
      void reload();
    },
    [reload],
  );
  const onScreen = useRef(page);
  useEffect(() => {
    onScreen.current = page;
  }, [page]);
  /**
   * After something came in from `page`: the page of the only one, or `words` over the tabs. The
   * page needs it to be listed. Someone who went elsewhere meanwhile stays there.
   */
  const showAdded = async (connectionId: string | undefined, words: string) => {
    const listed = (await reload())?.connections ?? [];
    if (onScreen.current === page) {
      showTab("connected");
      if (connectionId !== undefined && listed.some((one) => one.connectionId === connectionId)) {
        setPage({ kind: "connection", connectionId });
        return;
      }
      setPage(null);
    }
    setNews(words);
  };
  const onBroughtIn = ({ connectionIds, refused }: BroughtIn) =>
    void showAdded(
      connectionIds.length === 1 && refused.length === 0 ? connectionIds[0] : undefined,
      broughtInWords(connectionIds.length, refused),
    );
  const dialog = (
    <ConnectDialog
      subject={subject}
      scope={scope}
      fallbackFocus={title}
      onConnected={onConnected}
      onRefusedLate={sayLate}
      onClose={() => {
        setSubject(null);
        // What was chosen in its last step shows on the page behind it.
        void reload();
      }}
    />
  );

  if (page?.kind === "bring_in") {
    return (
      <>
        <BringInTools
          scope={scope}
          readAt={readAt + connectedCount}
          titleId={titleId}
          title={title}
          overview={overview}
          overviewError={error}
          onReadOverview={() => void reload()}
          onBroughtIn={onBroughtIn}
          onAdd={(start) => open({ kind: "add", start })}
          onConnectListed={({ appId, isReadOnly }, opener, from) => {
            const listed = overview?.apps.find((one) => one.appId === appId);
            if (listed !== undefined) {
              connect(listed, opener, from, isReadOnly);
            }
          }}
          onOpenConnection={openConnection}
          onBack={back}
        />
        {dialog}
      </>
    );
  }
  if (page?.kind === "add") {
    return (
      <AddApp
        scope={scope}
        {...(page.start === undefined ? {} : { start: page.start })}
        titleId={titleId}
        title={title}
        onLinked={({ name }) => {
          setNews(`${name} is connected.`);
          showTab("connected");
          setPage(null);
          void reload();
        }}
        // Its page, where the person sees it start and what it offers.
        onTrusted={({ connectionId, name }) => void showAdded(connectionId, `${name} was added.`)}
        onBack={page.start === undefined ? back : bringIn}
      />
    );
  }
  if (app !== undefined) {
    return (
      <>
        <AppDetails
          app={app}
          connection={overview?.connections.find((one) => one.appId === app.appId)}
          titleId={titleId}
          title={title}
          onConnect={(opener) => connect(app, opener)}
          onBack={back}
        />
        {dialog}
      </>
    );
  }

  if (connection !== undefined) {
    return (
      <>
        <ConnectionPage
          key={connection.connectionId}
          summary={connection}
          scope={scope}
          workspaces={workspaces}
          onRefusedLate={sayLate}
          readAt={readAt}
          titleId={titleId}
          title={title}
          onSignIn={(opener) => signIn(connection, opener)}
          onBack={back}
          onOpenThread={onOpenThread}
          onEnded={onEnded}
        />
        {dialog}
      </>
    );
  }

  const connected = overview?.connections.length ?? 0;
  return (
    <div ref={root} className="flex flex-col gap-7">
      <ConnectionsHeading titleId={titleId} title={title}>
        <div className="flex shrink-0 gap-2">
          <Button ref={bringInButton} variant="outline" onClick={bringIn}>
            Bring in tools
          </Button>
          <Button ref={addButton} variant="outline" onClick={addLink}>
            Add unlisted app
          </Button>
        </div>
      </ConnectionsHeading>
      <News text={news} />
      <Tabs<Tab>
        value={tab}
        onValueChange={(next) => {
          showTab(next ?? "discover");
        }}
        className="gap-7"
      >
        <div className="flex flex-col gap-4">
          <SearchInput
            label={tab === "discover" ? "Search apps, or what you want done" : "Search your apps"}
            value={query}
            onValueChange={setQuery}
            onClear={() => setQuery("")}
            className="[&_input]:h-10 [&_input]:rounded-md [&_input]:text-sm"
          />
          <TabsList aria-label="Apps" className="border-b">
            <TabsTrigger value="discover" className="-mb-px">
              Discover
            </TabsTrigger>
            <TabsTrigger value="connected" className="-mb-px">
              Connected
              {connected === 0 ? null : (
                <span className="font-normal text-muted-foreground tabular-nums">
                  {` ${connected}`}
                </span>
              )}
            </TabsTrigger>
          </TabsList>
        </div>
        {isOnline ? null : (
          <RowsCard>
            <FactRow
              icon={GlobeIcon}
              title="You’re offline"
              detail="Apps can’t be reached. Tools on this computer still work."
            />
          </RowsCard>
        )}
        {overview?.storage === "unreadable" ? (
          <QuietNotice
            icon={TriangleAlertIcon}
            title="Zeke couldn’t read your saved connections"
            detail="Connect your apps again. Nothing changed in the apps themselves."
          />
        ) : null}
        {error === null ? null : (
          <div className="flex flex-col items-start gap-3">
            <Notice text={error} />
            <Button variant="outline" onClick={reload}>
              Try again
            </Button>
          </div>
        )}
        <TabsContent value="discover">
          {overview === undefined ? (
            <LoadingRows isGoing={error === null} />
          ) : isWaiting ? null : (
            <DiscoverApps
              overview={overview}
              suggestions={suggestions ?? null}
              query={query}
              onOpen={(appId) => open({ kind: "app", appId })}
              onOpenConnection={openConnection}
              onConnect={(one, opener) => connect(one, opener)}
              onAddLink={addLink}
            />
          )}
        </TabsContent>
        <TabsContent value="connected">
          {overview === undefined ? (
            <LoadingRows isGoing={error === null} />
          ) : (
            <ConnectedApps
              fullAccess={
                <FullAccessApps
                  scope={scope}
                  connections={overview.connections}
                  onRefusedLate={sayLate}
                />
              }
              connections={overview.connections}
              endsWithApp={overview.storage === "ends_with_app"}
              apps={overview.apps}
              now={readAt}
              query={query}
              scope={scope}
              onOpen={openConnection}
              onSignIn={signIn}
              onTried={async () => void (await reload())}
              onDiscover={() => showTab("discover")}
              onAddLink={addLink}
              onBringIn={bringIn}
            />
          )}
        </TabsContent>
      </Tabs>
      {dialog}
    </div>
  );
}

/** "Two tools came in. Check each command before agents can use it." */
const broughtInWords = (count: number, refused: ReadonlyArray<string>): string =>
  [
    count === 1
      ? "1 tool came in. Check its command before agents can use it."
      : `${count} tools came in. Check each command before agents can use it.`,
    ...(refused.length === 0 ? [] : [`${listWords(refused)} didn’t come in. Look once more.`]),
  ].join(" ");

/** What just happened. It comes with the page, so its words follow: a region that starts filled is not read out. */
function News({ text }: { text: string | null }) {
  const [canSay, setCanSay] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setCanSay(true), 100);
    return () => window.clearTimeout(timer);
  }, []);
  const said = canSay ? text : null;
  return (
    <span
      role="status"
      className={said === null ? "sr-only" : "wrap-anywhere text-muted-foreground"}
    >
      {said}
    </span>
  );
}
