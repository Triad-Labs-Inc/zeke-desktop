import { withGroupRule } from "@zeke/shared/connectionRules";
import { Context, Effect, Layer, PubSub, Stream } from "effect";
import { readdir } from "node:fs/promises";
import type { ConnectionRuleChange } from "../../connectionsIpc.ts";
import { Accounts, SystemBrowser } from "../accounts/Accounts.ts";
import { StudioStore } from "../studio/store/StudioStore.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { type ConnectedApps, makeConnectedApps } from "./connectedApps.ts";
import { makeConnecting, SignInPage } from "./connecting.ts";
import { type Directory, stateOf, viewOf } from "./connectionCatalog.ts";
import { StudioConnections } from "./connectionPorts.ts";
import { makeConnectionSignIns } from "./connectionSignIns.ts";
import {
  type ConnectionsEvent,
  ConnectionsFailure,
  type ConnectionsScope,
  ConnectionsService,
} from "./ConnectionsService.ts";
import {
  ChangeMadeBy,
  type Connection,
  type ConnectionChange,
  ConnectionNotFound,
  ConnectionStore,
} from "./ConnectionStore.ts";
import { connectionFileName } from "./connectionVault.ts";
import {
  RemoteApps,
  RemoteAppsListener,
  type RemoteAppsService,
  type RemoteAppsSettings,
} from "./remote/RemoteApps.ts";
import { SignInKeeper } from "./remote/SignInKeeper.ts";
import { makeStudioConnectionPorts } from "./studioConnectionPorts.ts";

/**
 * Connections as they work: Settings and Studio over one store, one client for the apps, and one
 * place that hears of every change.
 */

export interface ConnectionsOptions {
  readonly isEnabled: boolean;
  readonly directory: Directory;
  readonly remote: RemoteAppsSettings;
  /** Where `ConnectionStore` keeps its files. */
  readonly folder: string;
}

type Needs = Accounts | ConnectionStore | StudioStore | SystemBrowser | Workspaces;

/** Settings' side and Studio's. Switched off, neither makes, reads or listens to anything. */
export const connectionsLayer = (
  options: ConnectionsOptions,
): Layer.Layer<ConnectionsService | StudioConnections, never, Needs> =>
  options.isEnabled
    ? Layer.effectContext(makeLiveConnections(options))
    : Layer.merge(
        ConnectionsService.off,
        Layer.succeed(StudioConnections, StudioConnections.of({ ports: undefined })),
      );

const failure = (reason: ConnectionsFailure["reason"]) => new ConnectionsFailure({ reason });
const failureFrom = (error: unknown) =>
  failure(error instanceof ConnectionNotFound ? "gone" : "not_saved");

/** `undefined` when a tool it is about is not the one that was on the screen any more. */
const withRule = (
  { rules, acceptedTools, catalog }: Connection,
  change: ConnectionRuleChange,
): ConnectionChange | undefined => {
  if (change.kind === "tool") {
    const { name, fingerprint } = change.tool;
    return catalog.find((tool) => tool.name === name)?.fingerprint === fingerprint
      ? {
          rules: { ...rules, tools: { ...rules.tools, [name]: change.rule } },
          acceptedTools: { ...acceptedTools, [name]: fingerprint },
        }
      : undefined;
  }
  const seen = new Map(change.seen.map((tool) => [tool.name, tool.fingerprint]));
  const inGroup = catalog.filter((tool) => tool.group === change.group);
  const isOutOfDate = inGroup.some((tool) => {
    const shown = seen.get(tool.name);
    // A new one that was not shown stays blocked anyway.
    return shown === undefined
      ? stateOf(tool, acceptedTools) === "known"
      : shown !== tool.fingerprint;
  });
  if (isOutOfDate) return undefined;
  return { rules: withGroupRule(rules, catalog, change) };
};

/** Whether a file of the account's could not be read once, by what `ConnectionFiles` renamed it to. */
const hasSetAsideFile = async (folder: string, accountId: string): Promise<boolean> => {
  try {
    const files = await readdir(folder);
    return files.some((file) => file.startsWith(`${connectionFileName(accountId)}.unreadable-`));
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ENOENT");
  }
};

const makeLiveConnections = ({ directory, remote: settings, folder }: ConnectionsOptions) =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore;
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const browser = yield* SystemBrowser;
    const studio = yield* StudioStore;
    const serviceScope = yield* Effect.scope;
    const events = yield* PubSub.unbounded<ConnectionsEvent>();
    const signIns = makeConnectionSignIns(store);

    const openPage = (url: string) => browser.open(url);
    const remote: RemoteAppsService = Context.get(
      yield* Layer.build(
        RemoteApps.layer(settings).pipe(
          Layer.provide([
            Layer.succeed(SignInKeeper, signIns.keeper),
            Layer.succeed(
              SystemBrowser,
              SystemBrowser.of({
                open: (url) =>
                  openPage(url).pipe(
                    Effect.tap(() => Effect.flatMap(SignInPage, (opened) => opened(url))),
                  ),
              }),
            ),
            Layer.succeed(
              RemoteAppsListener,
              RemoteAppsListener.of({
                toolsChanged: (ref) =>
                  signIns.isHeld(ref) ? Effect.void : apps.refresh(ref).pipe(Effect.ignore),
              }),
            ),
          ]),
        ),
      ),
      RemoteApps,
    );

    /** The window shows one workspace at a time, and reads again when it shows another. */
    const tellWindow = (accountId: string) =>
      Effect.gen(function* () {
        const { selected } = yield* workspaces.view;
        if (selected?.accountId === accountId) {
          yield* PubSub.publish(events, { kind: "changed", ...selected });
        }
      });

    const apps: ConnectedApps = yield* makeConnectedApps({
      directory,
      store,
      remote,
      statusChanged: (accountId) =>
        Effect.suspend(() => studioSide.tellAgents(accountId)).pipe(
          Effect.andThen(tellWindow(accountId)),
        ),
    });
    const studioSide = yield* makeStudioConnectionPorts({
      store,
      apps,
      studio,
      hasSetAside: (accountId) => Effect.promise(() => hasSetAsideFile(folder, accountId)),
      activityEnded: ({ accountId, workspaceId }, end) =>
        PubSub.publish(events, { kind: "activity_ended", accountId, workspaceId, end }).pipe(
          Effect.asVoid,
        ),
    });

    const viewWith = (connection: Connection, projectIds: ReadonlyArray<string> | null) =>
      viewOf(connection, {
        status: apps.statusOf(connection),
        lastUsedAt: apps.lastUsedAtOf(connection),
        projectIds,
        endsWithApp: store.endsWithApp,
      });
    const viewIn = (scope: ConnectionsScope, connection: Connection) =>
      studioSide
        .projectsOf(scope, connection.connectionId)
        .pipe(Effect.map((projectIds) => viewWith(connection, projectIds)));
    /** What was done is done, even where the workspace can't say its projects at that moment. */
    const viewAfter = (scope: ConnectionsScope, connection: Connection) =>
      viewIn(scope, connection).pipe(Effect.orElseSucceed(() => viewWith(connection, null)));

    const update = (
      scope: ConnectionsScope,
      connectionId: string,
      change: (current: Connection) => ConnectionChange,
    ) =>
      store.update(scope.accountId, connectionId, change).pipe(
        Effect.mapError(failureFrom),
        Effect.flatMap((connection) => viewAfter(scope, connection)),
      );

    const disconnect = ({ accountId }: ConnectionsScope, connectionId: string) =>
      Effect.gen(function* () {
        const ref = { accountId, connectionId };
        // First, and in one write: from here on no agent has it, whatever goes wrong below.
        const removed = yield* store
          .remove(accountId, connectionId)
          .pipe(Effect.mapError(failureFrom));
        const { signIn } = removed ?? (yield* failure("gone"));
        yield* apps.disconnected(ref, signIn);
        yield* studioSide.removeFromOpen(accountId, connectionId);
      }).pipe(Effect.uninterruptible);

    const isSignedIn = (accountId: string) =>
      Effect.map(accounts.view, (view) =>
        view.accounts.some(({ id, status }) => id === accountId && status !== "signed-out"),
      );
    const isTheirs = ({ accountId, workspaceId }: ConnectionsScope) =>
      Effect.gen(function* () {
        if (!(yield* isSignedIn(accountId))) return false;
        const lists = yield* workspaces.listsOfAllAccounts;
        const list = lists.find((one) => one.accountId === accountId);
        // Any other list may be an old or an empty one, which says nothing about what was lost.
        return (
          list !== undefined &&
          (list.status !== "loaded" || list.workspaces.some(({ id }) => id === workspaceId))
        );
      });

    const connecting = yield* makeConnecting({
      directory,
      store,
      signIns,
      remote,
      isTheirs,
      tell: (scope, attemptId, change) =>
        PubSub.publish(events, { kind: "connecting", ...scope, attemptId, update: change }).pipe(
          Effect.asVoid,
        ),
      viewIn: viewAfter,
      signInChanged: apps.signInChanged,
      disconnect,
      openPage: (url) => openPage(url).pipe(Effect.mapError(() => failure("not_saved"))),
    });

    yield* store.changes((change) =>
      Effect.gen(function* () {
        if ((yield* ChangeMadeBy) === "note") return;
        const { accountId } = change;
        if (change.kind === "account_forgotten") {
          yield* connecting.endOf(accountId);
          yield* apps.stopWhere((ref) => ref.accountId === accountId);
        }
        yield* studioSide.tellAgents(accountId);
        yield* tellWindow(accountId);
      }),
    );

    // A session of Zeke's that ended by itself keeps the connections, but nothing may use them.
    const followPeople = Effect.gen(function* () {
      yield* connecting.endWhereLost;
      const { accounts: known } = yield* accounts.view;
      const signedIn = new Set(
        known.filter(({ status }) => status !== "signed-out").map(({ id }) => id),
      );
      yield* apps.stopWhere(({ accountId }) => !signedIn.has(accountId));
    });
    const follow = Effect.forkIn(followPeople, serviceScope).pipe(Effect.asVoid);
    yield* accounts.follow(follow);
    yield* workspaces.follow(follow);

    const service = ConnectionsService.of({
      isEnabled: Effect.succeed(true),
      directory: Effect.succeed(directory),
      list: ({ accountId }) =>
        store.list(accountId).pipe(
          Effect.mapError(failureFrom),
          // The list says nothing of projects, and shows while the workspace is still opening.
          Effect.map((connections) => connections.map((one) => viewWith(one, null))),
        ),
      read: (scope, connectionId) =>
        store.get(scope.accountId, connectionId).pipe(
          Effect.mapError(failureFrom),
          // Failing is better than "all projects", which is what no answer would look like.
          Effect.flatMap((connection) =>
            viewIn(scope, connection).pipe(
              Effect.mapError(() => failure("not_saved")),
              // What is saved shows at once, and what the app has now comes as a change of it. To
              // look at a tool on this computer must not start it.
              Effect.tap(() =>
                connection.server["_tag"] === "remote"
                  ? apps.lookAgain(scope.accountId, connection)
                  : Effect.void,
              ),
            ),
          ),
        ),
      startConnecting: connecting.start,
      openConnectingPage: connecting.openPage,
      cancelConnecting: connecting.cancel,
      addLinkedApp: (scope, attemptId, choice) =>
        connecting
          .add(scope, attemptId, choice)
          .pipe(Effect.map((connection) => viewWith(connection, null))),
      setRule: (scope, connectionId, change) =>
        Effect.suspend(() => {
          let isOutOfDate = false;
          return store
            .update(scope.accountId, connectionId, (current) => {
              const changed = withRule(current, change);
              isOutOfDate = changed === undefined;
              return changed ?? {};
            })
            .pipe(
              Effect.mapError(failureFrom),
              Effect.flatMap((connection) =>
                isOutOfDate ? Effect.fail(failure("changed")) : viewAfter(scope, connection),
              ),
            );
        }),
      setWorkspaces: (scope, connectionId, workspaceIds) =>
        update(scope, connectionId, () => ({ workspaceIds: [...new Set(workspaceIds)] })),
      setOnInNewThreads: (scope, connectionId, isOn) =>
        update(scope, connectionId, () => ({ isOnInNewThreads: isOn })),
      setStillAsksInFullAccess: (scope, connectionId, isOn) =>
        update(scope, connectionId, () => ({ stillAsksInFullAccess: isOn })),
      tryAgain: (scope, connectionId) =>
        Effect.gen(function* () {
          const { accountId } = scope;
          const found = store.get(accountId, connectionId).pipe(Effect.mapError(failureFrom));
          const { isSignedIn: canTry } = yield* found;
          // How it went is the connection's status by then.
          if (canTry) yield* apps.refresh({ accountId, connectionId }).pipe(Effect.ignore);
          return yield* viewAfter(scope, yield* found);
        }),
      disconnect: (scope, connectionId) =>
        disconnect(scope, connectionId).pipe(
          Effect.andThen(connecting.endFor({ accountId: scope.accountId, connectionId })),
        ),
      storage: ({ accountId }) =>
        store.endsWithApp
          ? Effect.succeed("ends_with_app")
          : store.list(accountId).pipe(
              Effect.mapError(failureFrom),
              Effect.flatMap((connections) =>
                connections.length > 0
                  ? Effect.succeed(false)
                  : Effect.promise(() => hasSetAsideFile(folder, accountId)),
              ),
              Effect.map((isUnreadable) => (isUnreadable ? "unreadable" : "kept")),
            ),
      readActivity: (scope, connectionId, before) =>
        store
          .get(scope.accountId, connectionId)
          .pipe(
            Effect.andThen(studioSide.readActivity(scope, connectionId, before)),
            Effect.mapError(failureFrom),
          ),
      clearActivity: (scope, connectionId) =>
        store
          .get(scope.accountId, connectionId)
          .pipe(
            Effect.andThen(studioSide.clearActivity(scope, connectionId)),
            Effect.mapError(failureFrom),
          ),
      events: Stream.fromPubSub(events),
    });

    return Context.make(ConnectionsService, service).pipe(
      Context.add(StudioConnections, StudioConnections.of({ ports: studioSide.ports })),
    );
  });
