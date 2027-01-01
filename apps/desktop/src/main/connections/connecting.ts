import { ConnectionServer } from "@zeke/shared";
import { connectionLimits, listedAppRules, unlistedAppRules } from "@zeke/shared/connectionRules";
import { Context, Deferred, Effect, Fiber, Schema, Semaphore } from "effect";
import type {
  ConnectingStop,
  ConnectingTarget,
  ConnectingUpdate,
  LinkedAppChoice,
} from "../../connectionsIpc.ts";
import {
  acceptedToolsOf,
  catalogOf,
  type DesktopConnectionView,
  type Directory,
  encodeConnectionView,
  toolViewOf,
} from "./connectionCatalog.ts";
import { type ConnectionSignIns, sharesTokens } from "./connectionSignIns.ts";
import { ConnectionsFailure, type ConnectionsScope } from "./ConnectionsService.ts";
import {
  type Connection,
  type ConnectionSecrets,
  ConnectionSignInReplaced,
  type ConnectionStoreService,
  type NewConnection,
} from "./ConnectionStore.ts";
import type { RemoteAppsService, RemoteSignInFailed } from "./remote/RemoteApps.ts";
import type { RemoteTool } from "./remote/remoteCalls.ts";
import type { RemoteAppFailed } from "./remote/remoteTokens.ts";
import { type ConnectionRef, SignInReplaced } from "./remote/SignInKeeper.ts";
import type { StudioConnectionPorts } from "./studioConnectionPorts.ts";

/**
 * A person connecting an app, or signing in to one again: one attempt at a time, as there is one
 * dialog for it, so a window that went away leaves nothing going on for long.
 *
 * An attempt is a fiber. However it ends, its sign-in is revoked unless it was passed on to a
 * connection, which is the last thing that happens, and in one step (see `connectionSignIns.ts`).
 */

/** Hears the address of the sign-in page that `RemoteApps` opens for the attempt it runs in. */
export const SignInPage = Context.Reference<(url: string) => Effect.Effect<void>>(
  "@zeke/desktop/ConnectionSignInPage",
  { defaultValue: () => () => Effect.void },
);

/** For how long an app that a link led to waits to be added. */
const foundLasts = "30 minutes";
/** Far more than can still be waiting for news. */
const maxMadeKept = 20;

interface Attempt {
  readonly attemptId: string;
  readonly scope: ConnectionsScope;
  readonly ref: ConnectionRef;
  /** The connection that signs in again. */
  readonly connectionId: string | null;
  /** What of the agents' setups the new connection comes from. */
  readonly candidateId: string | null;
  readonly added: Deferred.Deferred<void>;
  fiber: Fiber.Fiber<void> | undefined;
  page: string | undefined;
  /** Set once the app of a link was found, so it can be added. */
  foundUrl: string | undefined;
  /** Its window knows how it ended, and must hear nothing else. */
  hasEnded: boolean;
}

type Target =
  | { readonly kind: "app"; readonly appId: string; readonly name: string; readonly url: string }
  | { readonly kind: "link"; readonly url: string }
  | { readonly kind: "connection"; readonly connectionId: string; readonly url: string };

const stopOf = (failed: RemoteSignInFailed | RemoteAppFailed): ConnectingStop => {
  switch (failed.reason) {
    case "declined":
    case "timed_out":
      return "declined";
    case "unreachable":
      return "nothing_answered";
    case "not_an_app":
      return "not_an_app";
    case "not_supported":
      return "needs_key";
    default:
      return "failed";
  }
};

const isServer = Schema.is(ConnectionServer);

/** What a link's app is called when it gives no name itself. */
const nameOfLink = (url: string): string =>
  new URL(url).hostname.replace(/^(?:mcp|www)\.(?=.*\.)/u, "").slice(0, 100);

const failure = (reason: ConnectionsFailure["reason"]) => new ConnectionsFailure({ reason });

export const makeConnecting = (deps: {
  /** For which projects it is, `null` for everywhere. Fails once the setups changed. */
  readonly placesOf: (
    scope: ConnectionsScope,
    candidateId: string,
  ) => Effect.Effect<ReadonlyArray<string> | null, ConnectionsFailure>;
  readonly createInProjects: StudioConnectionPorts["createInProjects"];
  readonly directory: Directory;
  readonly store: ConnectionStoreService;
  readonly signIns: ConnectionSignIns;
  readonly remote: RemoteAppsService;
  /** Whether the account is signed in and still has the workspace. */
  readonly isTheirs: (scope: ConnectionsScope) => Effect.Effect<boolean>;
  readonly tell: (
    scope: ConnectionsScope,
    attemptId: string,
    update: ConnectingUpdate,
  ) => Effect.Effect<void>;
  readonly viewIn: (
    scope: ConnectionsScope,
    connection: Connection,
  ) => Effect.Effect<DesktopConnectionView>;
  /** After another sign-in took the place of a connection's `old` one, which nothing uses any more. */
  readonly signInChanged: (
    ref: ConnectionRef,
    old: ConnectionSecrets | null,
  ) => Effect.Effect<void>;
  readonly disconnect: (
    scope: ConnectionsScope,
    connectionId: string,
  ) => Effect.Effect<void, ConnectionsFailure>;
  readonly openPage: (url: string) => Effect.Effect<void, ConnectionsFailure>;
}) =>
  Effect.gen(function* () {
    const { directory, store, signIns, remote } = deps;
    const serviceScope = yield* Effect.scope;
    /** Starting and cancelling, one at a time. */
    const turn = Semaphore.makeUnsafe(1);
    let current: Attempt | undefined;
    /**
     * What the last attempts made, by their ids and oldest first, for a cancel that crosses with
     * the news of it. Another attempt may begin in between, so that one forgets nothing here.
     */
    const made = new Map<string, { readonly accountId: string; readonly connectionId: string }>();
    const noteMade = ({ attemptId, scope: { accountId } }: Attempt, connectionId: string) => {
      made.set(attemptId, { accountId, connectionId });
      for (const oldest of made.keys()) {
        if (made.size <= maxMadeKept) return;
        made.delete(oldest);
      }
    };

    const isIn = (scope: ConnectionsScope, attemptId: string) => (attempt: Attempt | undefined) =>
      attempt?.attemptId === attemptId &&
      attempt.scope.accountId === scope.accountId &&
      attempt.scope.workspaceId === scope.workspaceId;

    const tellEnd = (
      attempt: Attempt,
      update: Extract<ConnectingUpdate, { readonly step: "connected" | "stopped" }>,
    ) =>
      Effect.suspend(() => {
        if (attempt.hasEnded) return Effect.void;
        attempt.hasEnded = true;
        return deps.tell(attempt.scope, attempt.attemptId, update);
      }).pipe(Effect.uninterruptible);

    const placesNow = (scope: ConnectionsScope, candidateId: string | null) =>
      candidateId === null ? Effect.succeed(null) : deps.placesOf(scope, candidateId);

    /**
     * Saves the connection and its sign-in in one write. `then` comes with it: an attempt that is
     * ended right after the write has to be told as what it is.
     */
    const create = (
      attempt: Attempt,
      connection: Omit<NewConnection, "signIn">,
      then: (made: Connection) => Effect.Effect<void> = () => Effect.void,
    ) =>
      Effect.gen(function* () {
        // It can take minutes to get here.
        const { scope } = attempt;
        if (!(yield* deps.isTheirs(scope))) return yield* failure("gone");
        const projectIds = yield* placesNow(scope, attempt.candidateId);
        const save = (values: NewConnection) =>
          projectIds === null
            ? store.create(scope.accountId, values)
            : deps.createInProjects(scope, projectIds, (connectionId) =>
                store.create(scope.accountId, { ...values, connectionId }),
              );
        return yield* signIns
          .passOn(attempt.ref, (signIn) =>
            save({ ...connection, signIn }).pipe(
              Effect.map((value) => {
                const { connectionId, signInGeneration: generation } = value;
                noteMade(attempt, connectionId);
                // Whoever added it hears so from the answer.
                if (attempt.foundUrl !== undefined) attempt.hasEnded = true;
                return { value, connectionId, generation };
              }),
            ),
          )
          .pipe(
            Effect.mapError((error) => {
              switch (error["_tag"]) {
                case "SignInReplaced":
                case "ConnectionAccountGone":
                case "WorkspaceClosed":
                  return failure("gone");
                case "ConnectionLimitReached":
                  return failure("limit");
                // A project was archived since it was looked up.
                case "StudioNotFoundError":
                  return failure("setup_changed");
                default:
                  return failure("not_saved");
              }
            }),
            Effect.tap(then),
            Effect.uninterruptible,
          );
      });

    /** The old sign-in is in use until this very write, however often it was renewed meanwhile. */
    const replaceSignIn = (
      attempt: Attempt,
      connectionId: string,
      tools: ReadonlyArray<RemoteTool>,
    ) => {
      const { accountId } = attempt.scope;
      return Effect.gen(function* () {
        if (!(yield* deps.isTheirs(attempt.scope))) return yield* failure("gone");
        return yield* signIns
          .passOn(attempt.ref, (signIn) =>
            store.readSignIn(accountId, connectionId).pipe(
              Effect.flatMap(({ generation: before, signIn: old }) =>
                store.saveSignIn(accountId, connectionId, before, signIn).pipe(
                  Effect.map((generation) => ({
                    value: {
                      replaced: sharesTokens(old, signIn) ? null : old,
                      isFirst: before === 0 && old === null,
                    },
                    connectionId,
                    generation,
                  })),
                ),
              ),
              Effect.retry({
                times: 5,
                while: (error) => error instanceof ConnectionSignInReplaced,
              }),
            ),
          )
          .pipe(
            // The old session could go on answering for the old account.
            Effect.tap(({ replaced }) => deps.signInChanged({ accountId, connectionId }, replaced)),
            Effect.flatMap(({ isFirst }) =>
              store
                .update(accountId, connectionId, ({ acceptedTools, catalog: before }) => {
                  const catalog = catalogOf(tools);
                  // An app brought over from an agent's setup is connected only now. Later,
                  // tools added or changed after first connect still wait for review.
                  const isConnectedNow =
                    isFirst && before.length === 0 && Object.keys(acceptedTools).length === 0;
                  return isConnectedNow
                    ? {
                        catalog,
                        acceptedTools: acceptedToolsOf(catalog),
                        acceptedGroups: Object.fromEntries(
                          catalog.map(({ fingerprint, group }) => [fingerprint, group]),
                        ),
                      }
                    : { catalog };
                })
                // The sign-in counts. The tools are listed, and saved, again with the next use.
                .pipe(Effect.catch(() => store.get(accountId, connectionId))),
            ),
            Effect.tap((connection) => connected(attempt, connection)),
            Effect.uninterruptible,
            Effect.mapError((error) =>
              error instanceof SignInReplaced || error["_tag"] === "ConnectionNotFound"
                ? failure("gone")
                : failure("not_saved"),
            ),
          );
      });
    };

    const connected = (attempt: Attempt, connection: Connection) =>
      deps
        .viewIn(attempt.scope, connection)
        .pipe(
          Effect.flatMap((view) =>
            tellEnd(attempt, { step: "connected", connection: encodeConnectionView(view) }),
          ),
        );

    const work = (attempt: Attempt, target: Target) =>
      Effect.gen(function* () {
        const { ref, scope, attemptId } = attempt;
        const tell = (update: ConnectingUpdate) => deps.tell(scope, attemptId, update);
        yield* remote.signIn({ connection: ref, serverUrl: target.url }).pipe(
          Effect.provideService(SignInPage, (url) =>
            Effect.suspend(() => {
              attempt.page = url;
              return tell({ step: "browser" });
            }),
          ),
        );
        attempt.page = undefined;
        const { appName, tools } = yield* remote.listTools(ref);
        switch (target.kind) {
          case "app": {
            const catalog = catalogOf(tools);
            yield* create(
              attempt,
              {
                appId: target.appId,
                name: target.name,
                server: { _tag: "remote", url: target.url },
                accountLabel: null,
                workspaceIds: [scope.workspaceId],
                rules: listedAppRules,
                acceptedTools: acceptedToolsOf(catalog),
                acceptedGroups: Object.fromEntries(
                  catalog.map(({ fingerprint, group }) => [fingerprint, group]),
                ),
                catalog,
                isOnInNewThreads: true,
                stillAsksInFullAccess: false,
                trust: null,
              },
              (connection) => connected(attempt, connection),
            );
            break;
          }
          case "connection":
            yield* replaceSignIn(attempt, target.connectionId, tools);
            break;
          case "link": {
            attempt.foundUrl = target.url;
            yield* tell({
              step: "found",
              app: {
                // Any app can claim any name, so the window shows the host beside it.
                name: appName ?? nameOfLink(target.url),
                host: new URL(target.url).host,
                accountLabel: null,
                tools: catalogOf(tools).map((tool) => toolViewOf(tool, { acceptedTools: {} })),
              },
            });
            // Then `addLinkedApp` finds nothing, and says that it took too long.
            yield* Effect.raceFirst(Deferred.await(attempt.added), Effect.sleep(foundLasts));
          }
        }
      });

    const run = (attempt: Attempt, target: Target): Effect.Effect<void> =>
      work(attempt, target).pipe(
        Effect.onExit(() =>
          signIns.end(attempt.ref, remote.disconnect(attempt.ref)).pipe(
            Effect.ignore,
            Effect.andThen(
              Effect.sync(() => {
                if (current === attempt) current = undefined;
              }),
            ),
          ),
        ),
        Effect.catch((error) =>
          tellEnd(attempt, {
            step: "stopped",
            reason: !(error instanceof ConnectionsFailure)
              ? stopOf(error)
              : error.reason === "setup_changed"
                ? "setup_changed"
                : "failed",
          }),
        ),
      );

    const endCurrent = (isOne: (attempt: Attempt) => boolean = () => true) =>
      Effect.suspend(() =>
        current?.fiber === undefined || !isOne(current)
          ? Effect.void
          : Fiber.interrupt(current.fiber),
      );

    /** Not for a cancel: whoever waits for this one didn't ask for its end, and has to hear of it. */
    const stopCurrent = (isOne?: (attempt: Attempt) => boolean) =>
      Effect.suspend(() => {
        const attempt = current;
        return attempt === undefined || isOne?.(attempt) === false
          ? Effect.void
          : endCurrent().pipe(
              Effect.andThen(tellEnd(attempt, { step: "stopped", reason: "failed" })),
            );
      });

    const resolve = (
      scope: ConnectionsScope,
      target: ConnectingTarget,
    ): Effect.Effect<Target, ConnectionsFailure> =>
      Effect.gen(function* () {
        if (target.kind === "connection") {
          const { connectionId } = target;
          const connection = yield* store
            .get(scope.accountId, connectionId)
            .pipe(
              Effect.mapError((error) =>
                failure(error["_tag"] === "ConnectionNotFound" ? "gone" : "not_saved"),
              ),
            );
          return connection.server["_tag"] === "remote"
            ? { kind: "connection", connectionId, url: connection.server.url }
            : yield* failure("gone");
        }
        const count = yield* store.list(scope.accountId).pipe(
          Effect.map(({ length }) => length),
          Effect.mapError(() => failure("not_saved")),
        );
        if (count >= connectionLimits.maxConnections) return yield* failure("limit");
        if (target.kind === "link") {
          return isServer({ _tag: "remote", url: target.url })
            ? { kind: "link", url: target.url }
            : yield* failure("not_saved");
        }
        const app = directory.find(({ appId }) => appId === target.appId);
        // Without an address where the app itself refuses changes, it would get more than was chosen.
        const url = target.access === "read" ? app?.readOnlyUrl : app?.url;
        return app === undefined || url === undefined
          ? yield* failure("not_saved")
          : { kind: "app", appId: app.appId, name: app.name, url };
      });

    return {
      start: (scope: ConnectionsScope, attemptId: string, asked: ConnectingTarget) =>
        Effect.gen(function* () {
          const target = yield* resolve(scope, asked);
          const candidateId = asked.kind === "connection" ? null : (asked.candidateId ?? null);
          // Better now than after the person signed in.
          yield* placesNow(scope, candidateId);
          yield* stopCurrent();
          // Whoever loses it from here on waits for this turn, and then finds the attempt.
          yield* deps.isTheirs(scope).pipe(
            Effect.filterOrFail(
              (isTheirs) => isTheirs,
              () => failure("gone"),
            ),
          );
          const attempt: Attempt = {
            attemptId,
            scope,
            ref: signIns.hold(scope.accountId),
            connectionId: target.kind === "connection" ? target.connectionId : null,
            candidateId,
            added: Deferred.makeUnsafe(),
            fiber: undefined,
            page: undefined,
            foundUrl: undefined,
            hasEnded: false,
          };
          current = attempt;
          attempt.fiber = yield* Effect.forkIn(
            Effect.interruptible(run(attempt, target)),
            serviceScope,
          );
        }).pipe(Effect.uninterruptible, Semaphore.withPermit(turn)),

      openPage: (scope: ConnectionsScope, attemptId: string) =>
        Effect.suspend(() => {
          const page = isIn(scope, attemptId)(current) ? current?.page : undefined;
          return page === undefined ? Effect.fail(failure("gone")) : deps.openPage(page);
        }),

      cancel: (scope: ConnectionsScope, attemptId: string): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* endCurrent(isIn(scope, attemptId));
          // The person pressed Cancel before they could hear that it was done.
          const saved = made.get(attemptId);
          if (saved?.accountId === scope.accountId) {
            made.delete(attemptId);
            yield* deps.disconnect(scope, saved.connectionId).pipe(Effect.ignore);
          }
        }).pipe(Semaphore.withPermit(turn)),

      add: (scope: ConnectionsScope, attemptId: string, choice: LinkedAppChoice) =>
        Effect.gen(function* () {
          const attempt = current;
          const url = attempt?.foundUrl;
          if (attempt === undefined || url === undefined || !isIn(scope, attemptId)(attempt)) {
            return yield* failure("gone");
          }
          const { tools } = yield* remote
            .listTools(attempt.ref)
            .pipe(
              Effect.mapError(({ reason }) =>
                failure(
                  current !== attempt
                    ? "gone"
                    : reason === "signed_out"
                      ? "signed_out"
                      : "unreachable",
                ),
              ),
            );
          const catalog = catalogOf(tools);
          const chosen = new Map(choice.tools.map((tool) => [tool.name, tool]));
          const seen = catalog.flatMap((tool) => {
            const choiceOf = chosen.get(tool.name);
            return choiceOf === undefined ? [] : [{ tool, choice: choiceOf }];
          });
          if (seen.some((one) => one.choice.fingerprint !== one.tool.fingerprint)) {
            return yield* failure("changed");
          }
          // A tool that came meanwhile was not on the screen, so it stays new and blocked.
          const connection = yield* create(attempt, {
            appId: null,
            name: choice.name,
            server: { _tag: "remote", url },
            accountLabel: null,
            workspaceIds: [scope.workspaceId],
            rules: {
              ...unlistedAppRules,
              tools: Object.fromEntries(seen.map((one) => [one.tool.name, one.choice.rule])),
            },
            acceptedTools: Object.fromEntries(
              seen.map(({ tool }) => [tool.name, tool.fingerprint]),
            ),
            acceptedGroups: Object.fromEntries(
              seen.map(({ tool }) => [tool.fingerprint, tool.group]),
            ),
            catalog,
            isOnInNewThreads: true,
            stillAsksInFullAccess: false,
            trust: null,
          }).pipe(
            Effect.tapError(({ reason }) => {
              if (reason !== "setup_changed") return Effect.void;
              // Trying again can't help, so its sign-in is given back now. The answer says why.
              attempt.hasEnded = true;
              return Deferred.succeed(attempt.added, undefined);
            }),
          );
          yield* Deferred.succeed(attempt.added, undefined);
          return connection;
        }),

      /** Ends an attempt whose account signed out, or whose workspace is lost. */
      endWhereLost: Effect.suspend(() => {
        const attempt = current;
        return attempt === undefined
          ? Effect.void
          : deps
              .isTheirs(attempt.scope)
              .pipe(
                Effect.flatMap((isTheirs) =>
                  isTheirs ? Effect.void : stopCurrent((one) => one === attempt),
                ),
              );
      }).pipe(Semaphore.withPermit(turn)),
      endOf: (accountId: string) =>
        stopCurrent(({ scope }) => scope.accountId === accountId).pipe(
          Effect.andThen(
            Effect.sync(() => {
              for (const [attemptId, one] of made) {
                if (one.accountId === accountId) made.delete(attemptId);
              }
            }),
          ),
          Semaphore.withPermit(turn),
        ),
      /** Ends signing in again to a connection that is gone, in whichever window. */
      endFor: ({ accountId, connectionId }: ConnectionRef) =>
        stopCurrent(
          (attempt) =>
            attempt.connectionId === connectionId && attempt.scope.accountId === accountId,
        ).pipe(Semaphore.withPermit(turn)),
    };
  });
