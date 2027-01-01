import type { StudioScope } from "@zeke/shared";
import { Data, Effect } from "effect";
import type { ConnectionActivityEnd } from "../../connectionsIpc.ts";
import type { StudioStoreError, StudioStoreService } from "../studio/store/StudioStore.ts";
import { scopeKeyOf } from "../studio/studioProjection.ts";
import type { ConnectedApps } from "./connectedApps.ts";
import { makeConnectionActivity } from "./connectionActivity.ts";
import type { ConnectionPorts, UpstreamAnswer } from "./connectionPorts.ts";
import { signInOf } from "./connectionSignIns.ts";
import type { Connection, ConnectionStoreService } from "./ConnectionStore.ts";
import type { RemoteToolCall } from "./remote/remoteCalls.ts";

/**
 * The person's connections as Studio's check of a call needs them (`connectionCalls.ts`), and what
 * the open workspaces keep about them.
 */

/** Its database is closed, and to ask would open it. */
export class WorkspaceClosed extends Data.TaggedError("WorkspaceClosed") {}

/** How often an app that stays open for weeks deletes what is older than 30 days. */
const dropsOldEvery = "1 hour";

type Follower = (change: { readonly accountId: string }) => Effect.Effect<void>;

export type StudioConnectionPorts = Effect.Success<ReturnType<typeof makeStudioConnectionPorts>>;

export const makeStudioConnectionPorts = (deps: {
  readonly store: ConnectionStoreService;
  readonly apps: Pick<ConnectedApps, "listTools" | "callTool" | "isTurnedAway" | "statusOf">;
  readonly studio: StudioStoreService;
  /** Whether an unreadable file of the account's was set aside: it may hold connections. */
  readonly hasSetAside: (accountId: string) => Effect.Effect<boolean>;
  readonly activityEnded: (scope: StudioScope, end: ConnectionActivityEnd) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const { store, apps, studio } = deps;
    const serviceScope = yield* Effect.scope;
    const runPromise = Effect.runPromiseWith(yield* Effect.context());
    const open = new Map<string, StudioScope>();
    const followers: Array<Follower> = [];

    const inOpen = <A>(
      scope: StudioScope,
      work: Effect.Effect<A, StudioStoreError>,
    ): Effect.Effect<A, StudioStoreError | WorkspaceClosed> =>
      Effect.suspend((): Effect.Effect<A, StudioStoreError | WorkspaceClosed> =>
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
        const known = yield* inOpen(scope, studio.listKnownConnectionIds(scope));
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

    const send = (call: RemoteToolCall): Effect.Effect<UpstreamAnswer> =>
      apps.callTool(call).pipe(
        Effect.map((response): UpstreamAnswer => {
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
        }),
      );

    const ports: ConnectionPorts = {
      directory: {
        list: (accountId) =>
          store.list(accountId).pipe(
            Effect.flatMap(
              Effect.forEach((connection) =>
                signInIdOf(accountId, connection).pipe(
                  Effect.map((signInId) => ({
                    ...connection,
                    signInId,
                    seenStatus: apps.statusOf(connection),
                    // One that did not answer last time is asked again: nobody else would find out
                    // that it is back. One that turned the sign-in away waits for the person.
                    status:
                      signInId === null || apps.isTurnedAway(connection.connectionId, signInId)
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
        listTools: ({ accountId, connectionId }, signal, use) =>
          runPromise(apps.listTools({ accountId, connectionId }, use), { signal }),
        // The signal goes to the app's client, which knows whether the call had left already.
        callTool: (
          { accountId, connectionId, signInId, tool, arguments: args, mayLeave },
          signal,
        ) =>
          runPromise(
            store.get(accountId, connectionId).pipe(
              Effect.matchEffect({
                onFailure: () =>
                  Effect.succeed<UpstreamAnswer>({ kind: "not_sent", error: "unavailable" }),
                onSuccess: ({ catalog }) =>
                  send({
                    connection: { accountId, connectionId },
                    signInId,
                    tool,
                    group: catalog.find(({ name }) => name === tool)?.group ?? "delete",
                    arguments: args,
                    signal,
                    mayLeave,
                  }),
              }),
            ),
          ),
      },
      activity: activity.port,
      workspaces: {
        opened: (scope) =>
          Effect.suspend(() => {
            open.set(scopeKeyOf(scope), scope);
            // The keychain may take its time, and the workspace need not wait for it.
            return Effect.forkIn(dropGone(scope), serviceScope).pipe(Effect.asVoid);
          }),
        closing: (scope) => Effect.sync(() => void open.delete(scopeKeyOf(scope))),
      },
    };

    return {
      ports,
      readActivity: activity.readPage,
      clearActivity: activity.clear,
      /** Ends what a change takes away from the agents at work, and has them ask again. */
      tellAgents: (accountId: string) =>
        Effect.forEach([...followers], (follower) => follower({ accountId }), { discard: true }),
      projectsOf: ports.directory.getConnectionProjects,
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
