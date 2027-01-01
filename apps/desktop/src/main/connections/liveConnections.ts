import {
  type ConnectionAccessRule,
  type ConnectionToolGroup,
  connectionToolGroups,
  withGroupRule,
} from "@zeke/shared/connectionRules";
import { Context, Effect, Layer, PubSub, Stream } from "effect";
import { readdir } from "node:fs/promises";
import type { ConnectionRuleChange, SeenTool } from "../../connectionsIpc.ts";
import { Accounts, SystemBrowser } from "../accounts/Accounts.ts";
import { RunnerSupervisor } from "../studio/RunnerSupervisor.ts";
import { StudioStore } from "../studio/store/StudioStore.ts";
import { StudioNotFoundError } from "../studio/store/studioStoreErrors.ts";
import { StudioDirectories, StudioFileShell } from "../studio/StudioDirectories.ts";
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
import type { AgentSetupPlaces } from "./imports/agentSetups.ts";
import { ConnectionImports } from "./imports/ConnectionImports.ts";
import { type LocalApps, makeLocalApps } from "./local/localApps.ts";
import {
  LocalServerAccess,
  type LocalServerPlace,
  LocalServerRunner,
  localServerRunnerOf,
  LocalServers,
} from "./local/LocalServers.ts";
import { makeLocalServerSettings } from "./local/localServerSettings.ts";
import { localServerClients } from "./remote/localMcpClient.ts";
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
  /** Where the person's coding agents keep their settings. */
  readonly agentSetups: AgentSetupPlaces;
}

type Needs =
  | Accounts
  | ConnectionStore
  | RunnerSupervisor
  | StudioDirectories
  | StudioFileShell
  | StudioStore
  | SystemBrowser
  | Workspaces;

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

const placeKeyOf = (...ids: ReadonlyArray<string>) => JSON.stringify(ids);
const isLocal = ({ server }: Connection) => server["_tag"] === "local";
const failure = (reason: ConnectionsFailure["reason"]) => new ConnectionsFailure({ reason });
const failureFrom = (error: unknown) =>
  failure(
    error instanceof ConnectionNotFound
      ? "gone"
      : error instanceof StudioNotFoundError && error.entity === "project"
        ? "changed"
        : "not_saved",
  );

/** A remote app is the same for all: the version before counts no more. */
const lookedAt = (
  { acceptedTools, otherAccepted, acceptedGroups, catalog }: Connection,
  { name, fingerprint }: SeenTool,
) => {
  const group = catalog.find((tool) => tool.name === name)?.group;
  const nextOther =
    otherAccepted !== undefined && Object.hasOwn(otherAccepted, name)
      ? Object.fromEntries(Object.entries(otherAccepted).filter(([toolName]) => toolName !== name))
      : undefined;
  return {
    acceptedTools: { ...acceptedTools, [name]: fingerprint },
    ...(nextOther === undefined ? {} : { otherAccepted: nextOther }),
    ...(group === undefined ? {} : { acceptedGroups: { ...acceptedGroups, [fingerprint]: group } }),
  };
};

/** `undefined` when a tool it is about is not the one that was on the screen any more. */
const withRule = (
  current: Connection,
  change: ConnectionRuleChange,
  /** What it is for the connection that the person looked at this tool. */
  looked: (current: Connection, tool: SeenTool) => ConnectionChange,
  variants?: {
    readonly all: ReadonlyArray<{
      readonly name: string;
      readonly group: ConnectionToolGroup;
    }>;
    readonly unknownVariantNames: ReadonlySet<string>;
  },
): ConnectionChange | undefined => {
  const { rules, catalog } = current;
  if (change.kind === "tool") {
    const { name, fingerprint } = change.tool;
    const found = catalog.find((tool) => tool.name === name);
    if (found?.fingerprint !== fingerprint) return undefined;
    const otherGroups = Array.from(
      new Set(
        (variants?.all ?? catalog)
          .filter((tool) => tool.name === name && tool.group !== found.group)
          .map((tool) => tool.group),
      ),
    );
    const hasScoped =
      otherGroups.length > 0 ||
      variants?.unknownVariantNames.has(name) === true ||
      connectionToolGroups.some(
        (group) =>
          rules.byGroup?.[group] !== undefined && Object.hasOwn(rules.byGroup[group], name),
      );
    if (!hasScoped) {
      return {
        rules: { ...rules, tools: { ...rules.tools, [name]: change.rule } },
        ...looked(current, change.tool),
      };
    }
    const nextByGroup: Partial<Record<ConnectionToolGroup, Record<string, ConnectionAccessRule>>> =
      {};
    for (const group of connectionToolGroups) {
      const existing = rules.byGroup?.[group];
      if (existing !== undefined && Object.keys(existing).length > 0) {
        nextByGroup[group] = { ...existing };
      }
    }
    const priorNameWide = Object.hasOwn(rules.tools, name) ? rules.tools[name] : undefined;
    if (priorNameWide !== undefined) {
      for (const otherGroup of otherGroups) {
        const map = (nextByGroup[otherGroup] ??= {});
        if (!Object.hasOwn(map, name)) map[name] = priorNameWide;
      }
    }
    (nextByGroup[found.group] ??= {})[name] = change.rule;
    const nextTools =
      priorNameWide !== undefined && variants?.unknownVariantNames.has(name) !== true
        ? Object.fromEntries(Object.entries(rules.tools).filter(([toolName]) => toolName !== name))
        : rules.tools;
    return {
      rules: { ...rules, tools: nextTools, byGroup: nextByGroup },
      ...looked(current, change.tool),
    };
  }
  const seen = new Map(change.seen.map((tool) => [tool.name, tool.fingerprint]));
  const inGroup = catalog.filter((tool) => tool.group === change.group);
  const isOutOfDate = inGroup.some((tool) => {
    const shown = seen.get(tool.name);
    // A new one that was not shown stays blocked anyway.
    return shown === undefined ? stateOf(tool, current) === "known" : shown !== tool.fingerprint;
  });
  if (isOutOfDate) return undefined;
  const known = variants?.all ?? catalog.filter((tool) => stateOf(tool, current) === "known");
  return {
    rules: withGroupRule(rules, known, change, variants?.unknownVariantNames),
  };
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

const makeLiveConnections = ({
  directory,
  remote: settings,
  folder,
  agentSetups,
}: ConnectionsOptions) =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore;
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const browser = yield* SystemBrowser;
    const studio = yield* StudioStore;
    const shell = yield* StudioFileShell;
    const directories = yield* StudioDirectories;
    const supervisor = yield* RunnerSupervisor;
    const serviceScope = yield* Effect.scope;
    const events = yield* PubSub.unbounded<ConnectionsEvent>();
    const signIns = makeConnectionSignIns(store);

    const isSignedIn = (accountId: string) =>
      Effect.map(accounts.view, (view) =>
        view.accounts.some(({ id, status }) => id === accountId && status !== "signed-out"),
      );

    const mayRun = (
      { accountId, workspaceId, projectId }: LocalServerPlace,
      connectionId: string,
    ): Effect.Effect<boolean> =>
      Effect.flatMap(isSignedIn(accountId), (isTheirs) =>
        isTheirs
          ? studioSide.isUsedIn({ accountId, workspaceId }, projectId, connectionId)
          : Effect.succeed(false),
      );

    // First, so a change ends what runs by it before anyone else hears of the change.
    const servers = Context.get(
      yield* Layer.build(
        LocalServers.layer.pipe(
          Layer.provide([
            Layer.succeed(ConnectionStore, store),
            Layer.succeed(LocalServerRunner, localServerRunnerOf(supervisor)),
            Layer.succeed(LocalServerAccess, LocalServerAccess.of({ mayRun })),
            localServerClients(settings.version),
          ]),
        ),
      ),
      LocalServers,
    );
    const runFork = Effect.runForkWith(yield* Effect.context());
    /** What it ends takes no more calls from here on. The processes go after. */
    const endServers = (where: Parameters<typeof servers.end>[0]) =>
      Effect.forkIn(servers.end(where), serviceScope, { startImmediately: true }).pipe(
        Effect.asVoid,
      );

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

    const tellAll = (accountId: string) =>
      Effect.suspend(() => studioSide.tellAgents(accountId)).pipe(
        Effect.andThen(tellWindow(accountId)),
      );
    const apps: ConnectedApps = yield* makeConnectedApps({
      store,
      remote,
      statusChanged: tellAll,
    });
    const local: LocalApps = yield* makeLocalApps({
      store,
      servers,
      noteUse: apps.noteUse,
      mayRun,
      changed: tellAll,
      tellWindow,
    });
    const studioSide = yield* makeStudioConnectionPorts({
      store,
      apps,
      local: {
        upstream: {
          listTools: local.listTools,
          callTool: local.callTool,
          runEnded: (runId) => void runFork(servers.endRun(runId)),
        },
        statusOf: local.statusOf,
        acceptedAt: local.acceptedAt,
        catalogAt: local.catalogAt,
        endIn: ({ accountId, workspaceId }, projectId) =>
          endServers({
            accountId,
            workspaceId,
            ...(projectId === undefined ? {} : { projectId }),
          }),
      },
      projectsChanged: ({ accountId }) => tellWindow(accountId),
      studio,
      hasSetAside: (accountId) => Effect.promise(() => hasSetAsideFile(folder, accountId)),
      activityEnded: ({ accountId, workspaceId }, end) =>
        PubSub.publish(events, { kind: "activity_ended", accountId, workspaceId, end }).pipe(
          Effect.asVoid,
        ),
    });

    const viewWith = (
      scope: ConnectionsScope,
      connection: Connection,
      projectIds: ReadonlyArray<string> | null,
    ) =>
      Effect.map(
        isLocal(connection)
          ? local.statusIn(scope, connection)
          : Effect.sync(() => apps.statusOf(connection)),
        (status) =>
          viewOf(connection, {
            status,
            lastUsedAt: apps.lastUsedAtOf(connection),
            projectIds,
            endsWithApp: store.endsWithApp,
            ...(isLocal(connection)
              ? { otherReviewedTools: local.otherReviewedToolsOf(connection) }
              : {}),
          }),
      );
    /** What was last read or saved, for a moment when the workspace can't say. */
    const projectsSeen = new Map<string, ReadonlyArray<string> | null>();
    const noteProjects = (
      { accountId, workspaceId }: ConnectionsScope,
      connectionId: string,
      projectIds: ReadonlyArray<string> | null,
    ) =>
      Effect.sync(
        () => void projectsSeen.set(placeKeyOf(accountId, workspaceId, connectionId), projectIds),
      );
    const projectsOf = (scope: ConnectionsScope, connectionId: string) =>
      studioSide
        .projectsOf(scope, connectionId)
        .pipe(Effect.tap((projectIds) => noteProjects(scope, connectionId, projectIds)));
    const saveProjects = (
      scope: ConnectionsScope,
      connectionId: string,
      projectIds: ReadonlyArray<string> | null,
    ) =>
      studioSide
        .saveProjects(scope, connectionId, projectIds)
        .pipe(Effect.tap(() => noteProjects(scope, connectionId, projectIds)));
    const createInProjects: typeof studioSide.createInProjects = (scope, projectIds, create) =>
      studioSide.createInProjects(scope, projectIds, (connectionId) =>
        create(connectionId).pipe(Effect.tap(() => noteProjects(scope, connectionId, projectIds))),
      );
    const viewIn = (scope: ConnectionsScope, connection: Connection) =>
      projectsOf(scope, connection.connectionId).pipe(
        Effect.flatMap((projectIds) => viewWith(scope, connection, projectIds)),
      );
    /** What was done is done, even where the workspace can't say its projects at that moment. */
    const viewAfter = (scope: ConnectionsScope, connection: Connection) =>
      viewIn(scope, connection).pipe(
        Effect.catch(() => {
          const key = placeKeyOf(scope.accountId, scope.workspaceId, connection.connectionId);
          return viewWith(scope, connection, projectsSeen.get(key) ?? null);
        }),
      );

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
        yield* local.forget(connectionId);
        // The values of a tool on this computer are no sign-in, so no app is told of them.
        yield* apps.disconnected(ref, signIn);
        yield* studioSide.removeFromOpen(accountId, connectionId);
      }).pipe(Effect.uninterruptible);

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

    const imports = Context.get(
      yield* Layer.build(
        ConnectionImports.layer(
          agentSetups,
          { listedApps: directory },
          { ...studioSide, createInProjects, isTheirs },
        ).pipe(
          Layer.provide([
            Layer.succeed(ConnectionStore, store),
            Layer.succeed(StudioDirectories, directories),
          ]),
        ),
      ),
      ConnectionImports,
    );

    const connecting = yield* makeConnecting({
      directory,
      store,
      signIns,
      remote,
      isTheirs,
      placesOf: (scope, candidateId) =>
        imports.placesOf(scope, candidateId).pipe(
          Effect.mapError(failureFrom),
          Effect.flatMap((projectIds) =>
            projectIds === undefined
              ? Effect.fail(failure("setup_changed"))
              : Effect.succeed(projectIds),
          ),
        ),
      createInProjects,
      tell: (scope, attemptId, change) =>
        PubSub.publish(events, { kind: "connecting", ...scope, attemptId, update: change }).pipe(
          Effect.asVoid,
        ),
      viewIn: viewAfter,
      signInChanged: apps.signInChanged,
      disconnect,
      openPage: (url) => openPage(url).pipe(Effect.mapError(() => failure("not_saved"))),
    });

    const projectsIn = (scope: ConnectionsScope) =>
      studioSide.openProjects(scope).pipe(Effect.mapError(failureFrom));
    /** `changed`: one of them was archived since the window listed it. */
    const namesOf = (scope: ConnectionsScope, projectIds: ReadonlyArray<string> | null) =>
      projectIds === null
        ? Effect.succeed(null)
        : projectsIn(scope).pipe(
            Effect.map((projects) => new Map(projects.map((one) => [one.projectId, one.name]))),
            Effect.flatMap((known) =>
              Effect.forEach(projectIds, (id) => {
                const name = known.get(id);
                return name === undefined ? Effect.fail(failure("changed")) : Effect.succeed(name);
              }),
            ),
          );
    const projectIdsIn = (scope: ConnectionsScope) =>
      Effect.map(projectsIn(scope), (projects) => projects.map(({ projectId }) => projectId));

    const localSettings = makeLocalServerSettings({
      store,
      servers,
      apps: local,
      projectsOf,
      createInProjects,
      namesOf,
      viewAfter,
      showInFolder: shell.showItemInFolder,
      pickFolder: shell.pickFolder,
    });

    yield* store.changes((change) =>
      Effect.gen(function* () {
        if ((yield* ChangeMadeBy) === "note") return;
        const { accountId } = change;
        if (change.kind === "account_forgotten") {
          yield* connecting.endOf(accountId);
          yield* apps.stopWhere((ref) => ref.accountId === accountId);
          localSettings.endReviews(accountId);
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
      for (const { id } of known) {
        if (signedIn.has(id)) continue;
        localSettings.endReviews(id);
        yield* endServers({ accountId: id });
      }
    });
    const follow = Effect.forkIn(followPeople, serviceScope).pipe(Effect.asVoid);
    yield* accounts.follow(follow);
    yield* workspaces.follow(follow);

    const service = ConnectionsService.of({
      isEnabled: Effect.succeed(true),
      directory: Effect.succeed(directory),
      list: (scope) =>
        store.list(scope.accountId).pipe(
          Effect.mapError(failureFrom),
          // The list says nothing of projects, and shows while the workspace is still opening.
          Effect.flatMap(Effect.forEach((one) => viewWith(scope, one, null))),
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
          .pipe(Effect.flatMap((connection) => viewAfter(scope, connection))),
      setRule: (scope, connectionId, change) =>
        Effect.suspend(() => {
          let isOutOfDate = false;
          return store
            .update(scope.accountId, connectionId, (current) => {
              const changed = withRule(
                current,
                change,
                isLocal(current) ? local.looked : lookedAt,
                isLocal(current) ? local.toolVariantsOf(current) : undefined,
              );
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
        update(scope, connectionId, (current) => {
          const wanted = [...new Set(workspaceIds)];
          // Its projects there have to be chosen first, which `setProjects` does.
          return {
            workspaceIds: isLocal(current)
              ? wanted.filter((id) => current.workspaceIds.includes(id))
              : wanted,
          };
        }),
      setOnInNewThreads: (scope, connectionId, isOn) =>
        update(scope, connectionId, () => ({ isOnInNewThreads: isOn })),
      setStillAsksInFullAccess: (scope, connectionId, isOn) =>
        update(scope, connectionId, () => ({ stillAsksInFullAccess: isOn })),
      tryAgain: (scope, connectionId) =>
        Effect.gen(function* () {
          const { accountId } = scope;
          const found = store.get(accountId, connectionId).pipe(Effect.mapError(failureFrom));
          const before = yield* found;
          if (isLocal(before)) {
            yield* localSettings.start(scope, connectionId);
            return yield* viewAfter(scope, before);
          }
          const { isSignedIn: canTry } = before;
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
      projects: projectsIn,
      setProjects: (scope, connectionId, projectIds) =>
        Effect.gen(function* () {
          const { accountId, workspaceId } = scope;
          const connection = yield* store
            .get(accountId, connectionId)
            .pipe(Effect.mapError(failureFrom));
          const isGranted = connection.workspaceIds.includes(workspaceId);
          if (!isGranted && !isLocal(connection)) return yield* failure("not_saved");
          yield* namesOf(scope, projectIds);
          yield* saveProjects(scope, connectionId, projectIds).pipe(Effect.mapError(failureFrom));
          // Ended at once, and the processes go after.
          yield* Effect.forkIn(
            servers.keepProjects(scope, connectionId, projectIds),
            serviceScope,
            { startImmediately: true },
          );
          // What a workspace keeps is no change of the store's, so nobody else says it. This is
          // what `Studio.connectionsChanged` does, for a service that Studio is built upon.
          yield* studioSide.tellAgents(accountId);
          if (isGranted) {
            yield* tellWindow(accountId);
            // It can have been changed or removed meanwhile.
            return yield* store.get(accountId, connectionId).pipe(
              Effect.mapError(failureFrom),
              Effect.flatMap((now) => viewAfter(scope, now)),
            );
          }
          let wasGrantedMeanwhile = false;
          const view = yield* update(scope, connectionId, ({ workspaceIds }) => {
            wasGrantedMeanwhile = workspaceIds.includes(workspaceId);
            return wasGrantedMeanwhile ? {} : { workspaceIds: [...workspaceIds, workspaceId] };
          });
          // A grant is a change of the store's, which tells the windows by itself.
          if (wasGrantedMeanwhile) yield* tellWindow(accountId);
          return view;
        }).pipe(Effect.uninterruptible),
      local: localSettings.settings,
      imports: {
        review: (scope) =>
          Effect.flatMap(projectIdsIn(scope), (projectIds) =>
            imports.review(scope, projectIds).pipe(Effect.mapError(failureFrom)),
          ),
        // Each one saved is a change of the store's, which tells the window and the agents.
        bringIn: (scope, candidateIds) =>
          imports.import(scope, candidateIds).pipe(Effect.mapError(failureFrom)),
        ownCopies: (scope, place) =>
          imports.nativeDuplicates(scope, place).pipe(Effect.mapError(failureFrom)),
        showFile: (scope, file) => {
          const found = imports.shownFile(scope, file);
          return found === undefined ? Effect.fail(failure("gone")) : shell.showItemInFolder(found);
        },
      },
      events: Stream.fromPubSub(events),
    });

    return Context.make(ConnectionsService, service).pipe(
      Context.add(StudioConnections, StudioConnections.of({ ports: studioSide.ports })),
    );
  });
