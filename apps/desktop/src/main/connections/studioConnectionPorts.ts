import type { ConnectionStatus, ConnectionToolResponse, StudioScope } from "@zeke/shared";
import { isConnectionInProject } from "@zeke/shared/connectionRules";
import { Data, Effect } from "effect";
import { randomUUID } from "node:crypto";
import type { ConnectionActivityEnd } from "../../connectionsIpc.ts";
import type { StudioStoreError, StudioStoreService } from "../studio/store/StudioStore.ts";
import { scopeKeyOf } from "../studio/studioProjection.ts";
import type { ConnectedApps } from "./connectedApps.ts";
import { makeConnectionActivity } from "./connectionActivity.ts";
import { acceptedVersions, stateOf } from "./connectionCatalog.ts";
import type {
  ConnectionPorts,
  UpstreamAnswer,
  UpstreamCaller,
  UpstreamPort,
} from "./connectionPorts.ts";
import { signInOf } from "./connectionSignIns.ts";
import type { Connection, ConnectionStoreService } from "./ConnectionStore.ts";

/**
 * The person's connections as Studio's check of a call needs them (`connectionCalls.ts`), and what
 * the open workspaces keep about them.
 */

/** Its database is closed, and to ask would open it. */
export class WorkspaceClosed extends Data.TaggedError("WorkspaceClosed") {}

/** How often an app that stays open for weeks deletes what is older than 30 days. */
const dropsOldEvery = "1 hour";

/** What an app or a local server answered, as the check of the call goes on with it. */
export const upstreamAnswerOf = (response: ConnectionToolResponse): UpstreamAnswer => {
  if (response.ok) {
    const { content, structuredContent, isError } = response;
    return {
      kind: "answered",
      content,
      isError,
      ...(structuredContent === undefined ? {} : { structuredContent }),
    };
  }
  switch (response.error) {
    case "outcome_unknown":
      return { kind: "lost" };
    case "signed_out":
      return { kind: "not_sent", error: "signed_out" };
    case "unavailable":
    case "expired":
      return { kind: "not_sent", error: "unavailable" };
    default:
      // The app turned the call away, or answered a look-up with too much. The words say
      // which, and that is what an agent has to hear.
      return {
        kind: "answered",
        content: [{ type: "text", text: response.message }],
        isError: true,
      };
  }
};

type Follower = (change: { readonly accountId: string }) => Effect.Effect<void>;

export type StudioConnectionPorts = Effect.Success<ReturnType<typeof makeStudioConnectionPorts>>;

/** Resolves each catalog tool's accepted fingerprint, including rollback-safe migrated entries in `otherAccepted`. */
const remoteAcceptedOf = (connection: Connection): Connection["acceptedTools"] => {
  if (connection.otherAccepted === undefined) return connection.acceptedTools;
  const resolved = { ...connection.acceptedTools };
  for (const tool of connection.catalog) {
    if (
      stateOf(tool, connection) === "known" &&
      acceptedVersions(connection, tool.name).includes(tool.fingerprint)
    ) {
      resolved[tool.name] = tool.fingerprint;
    }
  }
  return resolved;
};

export const makeStudioConnectionPorts = (deps: {
  readonly store: ConnectionStoreService;
  readonly apps: Pick<ConnectedApps, "listTools" | "callTool" | "isTurnedAway" | "statusOf">;
  /** What runs on this computer, beside the apps on the web. */
  readonly local: {
    readonly upstream: UpstreamPort;
    readonly statusOf: (
      accountId: string,
      connection: Connection,
      place: Pick<UpstreamCaller, "workspaceId" | "projectId"> | undefined,
    ) => ConnectionStatus;
    readonly acceptedAt: (
      connection: Connection,
      place: Pick<UpstreamCaller, "workspaceId" | "projectId"> | undefined,
    ) => Connection["acceptedTools"];
    readonly catalogAt: (
      connection: Connection,
      place: Pick<UpstreamCaller, "workspaceId" | "projectId"> | undefined,
    ) => Connection["catalog"];
    /** Without waiting for the processes: neither a workspace that closes nor a change may. */
    readonly endIn: (scope: StudioScope, projectId?: string) => Effect.Effect<void>;
  };
  /** A project was archived, which the window did not ask of the connections. */
  readonly projectsChanged: (scope: StudioScope) => Effect.Effect<void>;
  readonly studio: StudioStoreService;
  /** Whether an unreadable file of the account's was set aside: it may hold connections. */
  readonly hasSetAside: (accountId: string) => Effect.Effect<boolean>;
  readonly activityEnded: (scope: StudioScope, end: ConnectionActivityEnd) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const { store, apps, local, studio } = deps;
    const serviceScope = yield* Effect.scope;
    const runPromise = Effect.runPromiseWith(yield* Effect.context());
    const open = new Map<string, StudioScope>();
    const followers: Array<Follower> = [];
    /** Connections whose projects are saved and they themselves maybe not yet. */
    const beingMade = new Set<string>();

    const inOpen = <A, E>(
      scope: StudioScope,
      work: Effect.Effect<A, E>,
    ): Effect.Effect<A, E | WorkspaceClosed> =>
      Effect.suspend((): Effect.Effect<A, E | WorkspaceClosed> =>
        open.has(scopeKeyOf(scope)) ? work : Effect.fail(new WorkspaceClosed()),
      );

    /**
     * Only once the account's connections could really be read. Without a safe place for sign-ins
     * the store starts empty each time, and so it does after a file it can't read, and then a
     * workspace would lose what belongs to connections that may still come back.
     */
    const dropGone = (scope: StudioScope) =>
      Effect.gen(function* () {
        if (store.endsWithApp) return;
        // First: a connection made meanwhile is then in the store's list, not taken for a gone one.
        // One being made may not be there yet, and without its projects it would be open to all.
        const known = yield* inOpen(scope, studio.listKnownConnectionIds(scope)).pipe(
          Effect.map((ids) => ids.filter((id) => !beingMade.has(id))),
        );
        if (known.length === 0) return;
        const existing = yield* store.list(scope.accountId);
        if (yield* deps.hasSetAside(scope.accountId)) return;
        const ids = new Set(existing.map(({ connectionId }) => connectionId));
        yield* Effect.forEach(
          known.filter((id) => !ids.has(id)),
          (id) => inOpen(scope, studio.removeConnection(scope, id)),
          { discard: true },
        );
      }).pipe(
        Effect.catchTag("WorkspaceClosed", () => Effect.void),
        Effect.catch((error) =>
          Effect.logWarning(
            `What a workspace kept about old app connections stays: ${error["_tag"]}`,
          ),
        ),
      );

    /** `null` is signed out, and nothing else is. */
    const signInIdOf = (accountId: string, connection: Connection) => {
      if (connection.server["_tag"] === "local") {
        // Only the person gives one of these, and nothing renews it. Most need none.
        return Effect.succeed(String(connection.signInGeneration));
      }
      return !connection.isSignedIn
        ? Effect.succeed(null)
        : store.readSignIn(accountId, connection.connectionId).pipe(
            Effect.map(({ signIn }) => signInOf(signIn)?.signInId ?? null),
            Effect.catchTag("ConnectionNotFound", () => Effect.succeed(null)),
          );
    };

    const activity = makeConnectionActivity({
      store,
      studio,
      inOpen,
      openScopes: () => [...open.values()],
      ended: deps.activityEnded,
    });
    yield* Effect.sleep(dropsOldEvery).pipe(
      Effect.andThen(activity.dropOld),
      Effect.forever,
      Effect.forkIn(serviceScope),
    );

    const tellAgents = (accountId: string) =>
      Effect.forEach([...followers], (follower) => follower({ accountId }), { discard: true });

    const ports: ConnectionPorts = {
      directory: {
        list: (accountId, place) =>
          store.list(accountId).pipe(
            Effect.flatMap(
              Effect.forEach((connection) =>
                signInIdOf(accountId, connection).pipe(
                  Effect.map((signInId) => ({
                    ...connection,
                    acceptedTools:
                      connection.server["_tag"] === "local"
                        ? local.acceptedAt(connection, place)
                        : remoteAcceptedOf(connection),
                    catalog:
                      connection.server["_tag"] === "local"
                        ? local.catalogAt(connection, place)
                        : connection.catalog,
                    signInId,
                    seenStatus:
                      connection.server["_tag"] === "local"
                        ? local.statusOf(accountId, connection, place)
                        : apps.statusOf(connection),
                    // One that did not answer last time is asked again: nobody else would find out
                    // that it is back. One that turned the sign-in away waits for the person. A tool
                    // on this computer is only ever signed in by the values typed for it.
                    status:
                      connection.server["_tag"] === "local"
                        ? connection.trust === null
                          ? ("needs_trust" as const)
                          : ("ready" as const)
                        : signInId === null || apps.isTurnedAway(connection.connectionId, signInId)
                          ? ("signed_out" as const)
                          : ("ready" as const),
                  })),
                ),
              ),
            ),
          ),
        changes: (follower) => Effect.sync(() => void followers.push(follower)),
        getConnectionProjects: (scope, connectionId) =>
          inOpen(scope, studio.getConnectionProjects(scope, connectionId)),
        listConnectionChoices: (scope, chatId) =>
          inOpen(scope, studio.listConnectionChoices(scope, chatId)),
        listConnectionAllowances: (scope, chatId) =>
          inOpen(scope, studio.listConnectionAllowances(scope, chatId)),
        allowConnectionTool: (scope, input) =>
          // Fails for one disconnected meanwhile, whose allowances are already cleared.
          store
            .get(scope.accountId, input.connectionId)
            .pipe(Effect.andThen(inOpen(scope, studio.allowConnectionTool(scope, input)))),
        fullAccessMayUseApps: (scope) =>
          inOpen(scope, studio.getSettings(scope)).pipe(
            Effect.map((settings) => settings.fullAccessMayUseApps ?? false),
          ),
      },
      upstream: {
        listTools: async (target, signal, use) => {
          const { accountId, connectionId } = target;
          const { server } = await runPromise(store.get(accountId, connectionId), { signal });
          return server["_tag"] === "local"
            ? local.upstream.listTools(target, signal, use)
            : runPromise(apps.listTools({ accountId, connectionId }, use), { signal });
        },
        // The signal goes to the app's client, which knows whether the call had left already.
        callTool: (call, signal) =>
          runPromise(
            store.get(call.accountId, call.connectionId).pipe(
              Effect.matchEffect({
                onFailure: () =>
                  Effect.succeed<UpstreamAnswer>({ kind: "not_sent", error: "unavailable" }),
                onSuccess: ({ catalog, server }) =>
                  server["_tag"] === "local"
                    ? Effect.promise(() => local.upstream.callTool(call, signal))
                    : apps
                        .callTool({
                          connection: {
                            accountId: call.accountId,
                            connectionId: call.connectionId,
                          },
                          signInId: call.signInId,
                          tool: call.tool,
                          group: catalog.find(({ name }) => name === call.tool)?.group ?? "delete",
                          arguments: call.arguments,
                          mayLeave: call.mayLeave,
                          signal,
                        })
                        .pipe(Effect.map(upstreamAnswerOf)),
              }),
            ),
          ),
        runEnded: (runId) => local.upstream.runEnded?.(runId),
      },
      activity: activity.port,
      workspaces: {
        opened: (scope) =>
          Effect.suspend(() => {
            open.set(scopeKeyOf(scope), scope);
            // The keychain may take its time, and the workspace need not wait for it.
            return Effect.forkIn(dropGone(scope), serviceScope).pipe(Effect.asVoid);
          }),
        closing: (scope) =>
          Effect.sync(() => void open.delete(scopeKeyOf(scope))).pipe(
            Effect.andThen(local.endIn(scope)),
          ),
        inOpen,
        projectGone: (scope, projectId) =>
          // Studio's lock is held here, and the keychain may take its time to answer the rest.
          local
            .endIn(scope, projectId)
            .pipe(
              Effect.andThen(
                tellAgents(scope.accountId).pipe(
                  Effect.andThen(deps.projectsChanged(scope)),
                  Effect.forkIn(serviceScope, { startImmediately: true }),
                ),
              ),
              Effect.asVoid,
            ),
      },
    };

    return {
      ports,
      readActivity: activity.readPage,
      clearActivity: activity.clear,
      /** Ends what a change takes away from the agents at work, and has them ask again. */
      tellAgents,
      /** Those that are not archived. Fails while the workspace is closed. */
      openProjects: (scope: StudioScope) =>
        inOpen(scope, studio.listProjects(scope)).pipe(
          Effect.map((projects) => projects.map(({ projectId, name }) => ({ projectId, name }))),
        ),
      saveProjects: (
        scope: StudioScope,
        connectionId: string,
        projectIds: ReadonlyArray<string> | null,
      ) => inOpen(scope, studio.setConnectionProjects(scope, connectionId, projectIds)),
      projectsOf: ports.directory.getConnectionProjects,
      /** `null` for those linked to Personal. */
      codebasesOf: (scope: StudioScope, projectId: string | null) =>
        inOpen(scope, studio.listCodebases(scope, { projectId })),
      chatOf: (scope: StudioScope, chatId: string) => inOpen(scope, studio.getChat(scope, chatId)),
      /**
       * Makes a connection for these projects only, or for all with `null`. They are saved first,
       * so that whatever goes wrong it is never open to more of them; a crash in between leaves
       * what `dropGone` drops.
       */
      createInProjects: <A, E>(
        scope: StudioScope,
        projectIds: ReadonlyArray<string> | null,
        create: (connectionId: string) => Effect.Effect<A, E>,
      ): Effect.Effect<A, E | StudioStoreError | WorkspaceClosed> =>
        Effect.suspend(() => {
          const connectionId = randomUUID();
          beingMade.add(connectionId);
          return inOpen(scope, studio.setConnectionProjects(scope, connectionId, projectIds)).pipe(
            Effect.andThen(create(connectionId)),
            Effect.onError(() =>
              inOpen(scope, studio.setConnectionProjects(scope, connectionId, null)).pipe(
                Effect.ignore,
              ),
            ),
            Effect.ensuring(Effect.sync(() => void beingMade.delete(connectionId))),
          );
        }).pipe(Effect.uninterruptible),
      /** Whether the workspace is open and uses the connection there. `false` if it can't say. */
      isUsedIn: (scope: StudioScope, projectId: string | null, connectionId: string) =>
        // Each by itself: the workspace may close in between, and a read opens its store again.
        Effect.all([
          inOpen(scope, studio.getConnectionProjects(scope, connectionId)),
          projectId === null ? Effect.succeed([]) : inOpen(scope, studio.listProjects(scope)),
        ]).pipe(
          Effect.map(
            ([projectIds, projects]) =>
              isConnectionInProject(projectIds, projectId) &&
              // An archived one is not among them.
              (projectId === null || projects.some((project) => project.projectId === projectId)),
          ),
          Effect.orElseSucceed(() => false),
        ),
      /** A workspace that is closed now drops it when it opens (`dropGone`). */
      removeFromOpen: (accountId: string, connectionId: string) =>
        Effect.suspend(() =>
          Effect.forEach(
            [...open.values()].filter((scope) => scope.accountId === accountId),
            (scope) =>
              inOpen(scope, studio.removeConnection(scope, connectionId)).pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    `What a workspace kept about an app was not deleted: ${error["_tag"]}`,
                  ),
                ),
              ),
            { discard: true },
          ),
        ),
    };
  });
