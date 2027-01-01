import {
  type ConnectionToolResponse,
  isConnectionInProject,
  type LocalConnectionServer,
  type LocalServerCommand,
  type LocalServerEvent,
  unlistedAppRules,
} from "@zeke/shared";
import { type LocalServerFacts } from "@zeke/shared/localServerRules";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import { Clock, Context, Deferred, Effect, Fiber, Layer, Redacted, Result } from "effect";
import { randomUUID } from "node:crypto";
import {
  inspectLocalServer,
  type LocalServerInspection,
} from "../../../runner/connections/local/localServerInspection.ts";
import { resolveFinderSafePathAsync } from "../../../runner/pathResolver.ts";
import type { RunnerSupervisorService } from "../../studio/runnerSupervisorTypes.ts";
import {
  type Connection,
  ConnectionStore,
  type ConnectionStoreChange,
} from "../ConnectionStore.ts";
import type { ToolListUse, UpstreamPort } from "../connectionPorts.ts";
import type { OfferedTool } from "../connectionTools.ts";
import { isGoodFor, type KeptTools, nextMoment } from "../keptTools.ts";
import { makeSharedWork } from "../remote/sharedWork.ts";
import type { ConnectionRef } from "../remote/SignInKeeper.ts";
import {
  environmentOf,
  type EnvironmentValues,
  mergedEnvironment,
  signInWithEnvironment,
  valueSourcesOf,
} from "./localServerEnvironment.ts";
import { LocalServerFailed, localServerFailed, refusedCall } from "./localServerFailure.ts";
import {
  type LocalServerTransport,
  type LocalServerWire,
  makeLocalServerWire,
} from "./localServerTransport.ts";

/**
 * MCP servers on the person's own computer, and the trust that comes before each start.
 *
 * One process serves the runs of one connection in one project, and goes some time after the
 * last of them ended. One per run would start a package anew for every message, and lose what
 * a server holds between them, such as an open browser page. Between projects nothing is ever
 * shared, as a server may keep what it saw.
 *
 * Only `listTools` and `callTool` of a run that may use apps, and the person's own `check`,
 * start anything. Main keeps the trust, and the runner compares it again before it spawns.
 */

/** Where a server is used. Main takes it from its own record of a run, never from a message. */
export interface LocalServerPlace {
  readonly accountId: string;
  readonly workspaceId: string;
  /** `null` for threads without a project, which share one of their own. */
  readonly projectId: string | null;
}

export interface LocalServerCaller extends LocalServerPlace {
  readonly runId: string;
  readonly isReadOnly: boolean;
  /** Whether the run is still at work, as in `VerifiedRunCaller`. */
  readonly isActive: () => boolean;
}

/** What the gateway's calls go to, for a local server as for a remote app. */
export interface LocalServerPort {
  /** Rejects with `LocalServerFailed`, or with the signal's reason. */
  listTools(signal: AbortSignal, use: ToolListUse): Promise<KeptTools<OfferedTool>>;
  /**
   * Goes only to a process that was started with the values of `signInId`, and only if `mayLeave`
   * says so once that process is there. Rejects only with the signal's reason.
   */
  callTool(
    call: Pick<
      Parameters<UpstreamPort["callTool"]>[0],
      "tool" | "arguments" | "signInId" | "mayLeave"
    >,
    signal: AbortSignal,
  ): Promise<ConnectionToolResponse>;
}

/** An MCP client that has shaken hands. What it waits for must reject when its line closes. */
export interface LocalServerClient {
  /** Asks the server each time. */
  listTools(signal: AbortSignal): Promise<ReadonlyArray<OfferedTool>>;
  /** Another one once the server told of a change, and `undefined` for one that doesn't tell. */
  toolsMark(): number | undefined;
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<ConnectionToolResponse>;
}

/** Makes an MCP client on a line. `connections/remote` has the SDK; tests bring their own. */
export class LocalServerClients extends Context.Service<
  LocalServerClients,
  {
    readonly connect: (
      transport: LocalServerTransport,
      signal: AbortSignal,
      /** The server says that its tools are others now. */
      onToolsChanged: () => void,
    ) => Promise<LocalServerClient>;
  }
>()("@zeke/desktop/LocalServerClients") {}

/** The runner, as far as local servers need it. */
export class LocalServerRunner extends Context.Service<
  LocalServerRunner,
  {
    /** Starts the runner when it isn't there. */
    readonly isReady: Effect.Effect<boolean>;
    readonly send: (command: LocalServerCommand) => boolean;
    readonly follow: (
      handler: (event: LocalServerEvent | { readonly _tag: "runner_gone" }) => void,
    ) => void;
  }
>()("@zeke/desktop/LocalServerRunner") {}

/** What the store doesn't know about a place: its account, its workspace and its projects. */
export class LocalServerAccess extends Context.Service<
  LocalServerAccess,
  {
    /** The account is signed in, the workspace open, and the connection used in that project. */
    readonly mayRun: (place: LocalServerPlace, connectionId: string) => Effect.Effect<boolean>;
  }
>()("@zeke/desktop/LocalServerAccess") {}

export const localServerRunnerOf = (
  supervisor: Pick<
    RunnerSupervisorService,
    "waitUntilReady" | "sendToLocalServers" | "setLocalServerHandler"
  >,
) =>
  LocalServerRunner.of({
    isReady: Effect.suspend(() => supervisor.waitUntilReady()),
    send: (command) => supervisor.sendToLocalServers?.(command) ?? false,
    follow: (handler) => supervisor.setLocalServerHandler?.(handler),
  });

/** What the person looks at. `fingerprint` goes back with their yes. */
export interface LocalServerReview {
  readonly facts: LocalServerFacts;
  readonly fingerprint: string;
}

export interface NewLocalServer {
  readonly accountId: string;
  readonly workspaceId: string;
  /** `null` is every project, and threads without one. */
  readonly projectIds: ReadonlyArray<string> | null;
  readonly name: string;
  readonly server: LocalConnectionServer;
  /** The review the person said yes to. */
  readonly fingerprint: string;
  readonly environment?: EnvironmentValues;
}

export interface ChangedLocalServer extends Pick<
  NewLocalServer,
  "name" | "server" | "fingerprint" | "environment"
> {
  readonly accountId: string;
  readonly connectionId: string;
  /** What it was when the person began to look (`seenOf`). Another by now, and they look again. */
  readonly seen: string;
}

/**
 * What a yes to another command, name or values would put an end to. Its use, its tools and its
 * projects are no part of it. Nor is the end of a trust, which the person may be looking at: only
 * another yes is.
 */
export const seenOf = ({ server, name, trust, lastTrusted, signInGeneration }: Connection) =>
  canonicalJsonStringify([
    server,
    name,
    (trust ?? lastTrusted)?.trustedAt ?? null,
    signInGeneration,
  ]);

export const localServerTimings = {
  /** How long one stays after the last run that used it. */
  idleMillis: 2 * 60_000,
  /** A package may have to be downloaded first. */
  startMillis: 2 * 60_000,
  /** For the old process to go before a new one takes its place. */
  goneMillis: 5_000,
  /** This many ends nobody asked for, within this time, and it is not started again. */
  maxFailures: 3,
  failureWindowMillis: 5 * 60_000,
  maxProcesses: 24,
} as const;

/** What the person said yes to, and when: a later yes to the very same is another one. */
type Yes = NonNullable<Connection["trust"]>;

interface ServerPlace extends LocalServerPlace {
  readonly connectionId: string;
}

interface Held extends ServerPlace {
  readonly key: string;
  readonly serverId: string;
  readonly yes: Yes;
  /** Of the values it is started with. */
  readonly signInGeneration: number;
  readonly users: Set<string>;
  readonly ready: Deferred.Deferred<LocalServerClient, LocalServerFailed>;
  /** The runner says the process runs. */
  readonly started: Deferred.Deferred<void>;
  /** Nothing of it is left. */
  readonly gone: Deferred.Deferred<void>;
  /** Told once it ends, whoever ended it. */
  readonly whenOver: Set<(failure: LocalServerFailed) => void>;
  isOver: boolean;
  isWithRunner: boolean;
  inspection: LocalServerInspection | undefined;
  wire: LocalServerWire | undefined;
  /** What it offered last, and the client's mark from before it was asked. */
  list: { readonly mark: number | undefined; readonly kept: KeptTools<OfferedTool> } | undefined;
  idle: Fiber.Fiber<void> | undefined;
}

const inspect = (server: LocalConnectionServer) =>
  Effect.promise(async () => {
    const searchPath = await resolveFinderSafePathAsync();
    return { searchPath, inspected: await inspectLocalServer(server, searchPath) };
  });

const localServerOf = (connection: Connection): LocalConnectionServer | undefined =>
  connection.server["_tag"] === "local" ? connection.server : undefined;

const review = (
  server: LocalConnectionServer,
): Effect.Effect<LocalServerReview, LocalServerFailed> =>
  Effect.flatMap(inspect(server), ({ inspected }) =>
    inspected.ok
      ? Effect.succeed({
          facts: inspected.inspection.facts,
          fingerprint: inspected.inspection.fingerprint,
        })
      : Effect.fail(localServerFailed("needs_trust", { refusal: inspected.refusal })),
  );

/** Only for exactly what was on the screen: anything else has to be looked at first. */
const reviewed = (server: LocalConnectionServer, fingerprint: string) =>
  review(server).pipe(
    Effect.flatMap((now) =>
      now.fingerprint === fingerprint
        ? Effect.map(Clock.currentTimeMillis, (at) => {
            const trustedAt = new Date(at).toISOString();
            return {
              trust: { fingerprint, trustedAt },
              lastTrusted: { facts: now.facts, trustedAt, endedAt: null },
            };
          })
        : Effect.fail(localServerFailed("needs_trust")),
    ),
  );

const isSameYes = (one: Yes | null, other: Yes) =>
  one?.fingerprint === other.fingerprint && one.trustedAt === other.trustedAt;

const lostKey = (accountId: string, connectionId: string, yes: Yes) =>
  JSON.stringify([accountId, connectionId, yes.fingerprint, yes.trustedAt]);

const make = Effect.gen(function* () {
  const store = yield* ConnectionStore;
  const runner = yield* LocalServerRunner;
  const access = yield* LocalServerAccess;
  const clients = yield* LocalServerClients;
  const clock = yield* Clock.Clock;
  const scope = yield* Effect.scope;
  const context = yield* Effect.context();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);

  const heldByKey = new Map<string, Held>();
  /** Those that are ending too. */
  const heldByServer = new Map<string, Held>();
  const failuresByKey = new Map<
    string,
    { readonly place: ServerPlace; readonly at: ReadonlyArray<number> }
  >();
  const changeFollowers: Array<(server: ConnectionRef) => Effect.Effect<void>> = [];

  /**
   * Trust that ended, from the moment that is known. Kept as well as saved: saving takes a
   * moment, and may fail, and nothing may start by it meanwhile.
   */
  const lostTrust = new Map<string, LocalServerFailed>();
  const savingLostTrust = new Set<Fiber.Fiber<void>>();

  /** Of those said again or ended since Zeke started: one that ended is not in the store. */
  let latestYesAt = 0;
  /**
   * Later than any yes before it, also within a millisecond or with the clock set back. What ends
   * an older one then never ends this one.
   */
  const asNewYes = (yes: Yes, before: Yes | null): Yes => {
    const earlier = before === null ? 0 : Date.parse(before.trustedAt);
    latestYesAt = Math.max(Date.parse(yes.trustedAt), latestYesAt + 1, earlier + 1);
    return { ...yes, trustedAt: new Date(latestYesAt).toISOString() };
  };

  const tellFollowers = (server: ConnectionRef) => {
    for (const follower of changeFollowers) runFork(follower(server));
  };

  const recentFailures = (key: string) => {
    const since = clock.currentTimeMillisUnsafe() - localServerTimings.failureWindowMillis;
    return (failuresByKey.get(key)?.at ?? []).filter((at) => at > since);
  };

  const isGone = (held: Held) => {
    heldByServer.delete(held.serverId);
    Deferred.doneUnsafe(held.gone, Effect.void);
  };

  /** All at once, so nothing gets to a server that was ended. The process goes after. */
  const end = (held: Held, failure: LocalServerFailed) => {
    if (held.isOver) return;
    held.isOver = true;
    if (heldByKey.get(held.key) === held) heldByKey.delete(held.key);
    Deferred.doneUnsafe(held.ready, Effect.fail(failure));
    for (const tell of held.whenOver) tell(failure);
    held.wire?.closed();
    if (held.idle !== undefined) runFork(Fiber.interrupt(held.idle));
    const isStopping =
      held.isWithRunner && runner.send({ _tag: "local_server_stop", serverId: held.serverId });
    if (!isStopping) isGone(held);
  };

  /** Nobody asked for this end. */
  const failed = (held: Held, failure: LocalServerFailed) => {
    if (held.isOver) return;
    const at = [...recentFailures(held.key), clock.currentTimeMillisUnsafe()];
    const { accountId, workspaceId, projectId, connectionId } = held;
    failuresByKey.set(held.key, {
      place: { accountId, workspaceId, projectId, connectionId },
      at,
    });
    end(held, failure);
  };

  const stopped = localServerFailed("ended");

  runner.follow((event) => {
    if (event["_tag"] === "runner_gone") {
      for (const held of Array.from(heldByServer.values()).filter((one) => one.isWithRunner)) {
        held.isWithRunner = false;
        end(held, stopped);
        isGone(held);
      }
      return;
    }
    const held = heldByServer.get(event.serverId);
    if (held === undefined) return;
    switch (event["_tag"]) {
      case "local_server_started":
        Deferred.doneUnsafe(held.started, Effect.void);
        return;
      case "local_server_received":
        if (held.wire?.received(event.message) === false) failed(held, stopped);
        return;
      case "local_server_ended": {
        held.isWithRunner = false;
        if (event.reason === "changed") {
          // It is over once that is saved, so whoever waits for it hears of it after.
          runFork(
            endTrust(held.accountId, held.connectionId, held.yes).pipe(
              Effect.andThen(Effect.sync(() => isGone(held))),
            ),
          );
          return;
        }
        if (event.reason === "stopped") {
          end(held, stopped);
        } else {
          const { detail } = event;
          const hasWorked = Deferred.isDoneUnsafe(held.ready);
          failed(held, hasWorked ? stopped : localServerFailed("not_started", { detail }));
        }
        isGone(held);
        return;
      }
      default: {
        const exhaustive: never = event;
        void exhaustive;
      }
    }
  });

  const isMatch = (held: ServerPlace, where: Partial<ServerPlace>) =>
    (where.accountId === undefined || held.accountId === where.accountId) &&
    (where.workspaceId === undefined || held.workspaceId === where.workspaceId) &&
    (where.projectId === undefined || held.projectId === where.projectId) &&
    (where.connectionId === undefined || held.connectionId === where.connectionId);

  /**
   * What is known of a removed connection, or of all of a forgotten account. Only once the store
   * has it no more: nothing starts without reading it there again, so no lost trust comes back.
   */
  const forget = (where: { readonly accountId: string; readonly connectionId?: string }) => {
    for (const [key, { place }] of failuresByKey) {
      if (isMatch(place, where)) failuresByKey.delete(key);
    }
    const { accountId, connectionId } = where;
    const ids = connectionId === undefined ? [accountId] : [accountId, connectionId];
    const start = `${JSON.stringify(ids).slice(0, -1)},`;
    for (const key of lostTrust.keys()) {
      if (key.startsWith(start)) lostTrust.delete(key);
    }
  };

  /** Waits for the processes, but not for ever: one the system can't end holds nobody up. */
  const endAll = (which: (held: Held) => boolean, failure = stopped) =>
    Effect.suspend(() => {
      const ending = Array.from(heldByServer.values()).filter(which);
      for (const held of ending) end(held, failure);
      return Effect.forEach(ending, (held) => Deferred.await(held.gone), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(
        Effect.timeoutOrElse({
          duration: localServerTimings.goneMillis,
          orElse: () => Effect.void,
        }),
      );
    });

  /**
   * For good: the old files put back are not trusted either. It is saved before anyone who
   * waits for the server goes on, and goes on being saved when the caller leaves.
   */
  const endTrust = (
    accountId: string,
    connectionId: string,
    yes: Yes,
    failure = localServerFailed("needs_trust"),
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const key = lostKey(accountId, connectionId, yes);
      const isNew = !lostTrust.has(key);
      lostTrust.set(key, failure);
      latestYesAt = Math.max(latestYesAt, Date.parse(yes.trustedAt));
      const endedAt = new Date(clock.currentTimeMillisUnsafe()).toISOString();
      const saving = runFork(
        store
          .update(accountId, connectionId, ({ trust, lastTrusted }) =>
            !isSameYes(trust, yes)
              ? {}
              : {
                  trust: null,
                  ...(lastTrusted === undefined
                    ? {}
                    : { lastTrusted: { ...lastTrusted, endedAt } }),
                },
          )
          .pipe(
            Effect.asVoid,
            Effect.catchTag("ConnectionNotFound", () =>
              Effect.sync(() => forget({ accountId, connectionId })),
            ),
            Effect.catch(() =>
              Effect.logWarning("A local tool's trust could not be taken back.").pipe(
                // The store has nothing to tell. Once, as whoever hears of it looks, and a look
                // tries to save it again.
                Effect.andThen(
                  Effect.sync(() => {
                    if (isNew) tellFollowers({ accountId, connectionId });
                  }),
                ),
              ),
            ),
            Effect.andThen(
              Effect.sync(() => {
                for (const held of Array.from(heldByServer.values())) {
                  if (isMatch(held, { accountId, connectionId }) && isSameYes(held.yes, yes)) {
                    end(held, failure);
                  }
                }
              }),
            ),
          ),
      );
      savingLostTrust.add(saving);
      saving.addObserver(() => savingLostTrust.delete(saving));
      return Effect.asVoid(Fiber.await(saving));
    });

  /**
   * Fails when the trust is lost already. Whoever gets here read it from the store, so saving that
   * it ended had failed, and is tried again: else it would be back with the next start of Zeke.
   */
  const refuseLost = (accountId: string, connectionId: string, yes: Yes) =>
    Effect.suspend(() => {
      const lost = lostTrust.get(lostKey(accountId, connectionId, yes));
      return lost === undefined
        ? Effect.void
        : endTrust(accountId, connectionId, yes, lost).pipe(Effect.andThen(Effect.fail(lost)));
    });

  const find = (accountId: string, connectionId: string) =>
    store.get(accountId, connectionId).pipe(
      Effect.mapError(() => localServerFailed("not_found")),
      Effect.flatMap((connection) => {
        const server = localServerOf(connection);
        return server === undefined
          ? Effect.fail(localServerFailed("not_found"))
          : Effect.succeed({ connection, server });
      }),
    );

  /** The files as they are now, if they are what the person said yes to. Else the trust ends. */
  const inspectTrusted = (
    accountId: string,
    connectionId: string,
    server: LocalConnectionServer,
    yes: Yes,
  ) =>
    Effect.gen(function* () {
      yield* refuseLost(accountId, connectionId, yes);
      const { inspected, searchPath } = yield* inspect(server);
      // Lost meanwhile by another process of the same server, and maybe not saved yet.
      const lostSince = lostTrust.get(lostKey(accountId, connectionId, yes));
      if (lostSince !== undefined) return yield* Effect.fail(lostSince);
      if (inspected.ok && inspected.inspection.fingerprint === yes.fingerprint) {
        return { inspection: inspected.inspection, searchPath };
      }
      const failure = localServerFailed(
        "needs_trust",
        inspected.ok ? {} : { refusal: inspected.refusal },
      );
      yield* endTrust(accountId, connectionId, yes, failure);
      return yield* Effect.fail(failure);
    }).pipe(
      // A caller that leaves must not take along what was just found out.
      Effect.uninterruptible,
    );

  /**
   * Whether it may run there at this moment. Asked for one that is held by now: what was taken
   * away before that ended nothing, and shows here; what is taken away from then on ends it.
   */
  const mayStillRun = (held: Held) =>
    store.get(held.accountId, held.connectionId).pipe(
      Effect.map(
        ({ trust, workspaceIds, signInGeneration }) =>
          isSameYes(trust, held.yes) &&
          signInGeneration === held.signInGeneration &&
          workspaceIds.includes(held.workspaceId),
      ),
      Effect.orElseSucceed(() => false),
      Effect.flatMap((isGranted) =>
        isGranted ? access.mayRun(held, held.connectionId) : Effect.succeed(false),
      ),
    );

  const start = (held: Held, server: LocalConnectionServer) =>
    Effect.gen(function* () {
      const before = Array.from(heldByServer.values()).filter(
        (one) => one !== held && one.key === held.key,
      );
      yield* Effect.forEach(before, (one) => Deferred.await(one.gone), { discard: true }).pipe(
        Effect.timeoutOrElse({
          duration: localServerTimings.goneMillis,
          orElse: () => Effect.fail(localServerFailed("not_started")),
        }),
      );
      const { signIn, generation } = yield* store
        .readSignIn(held.accountId, held.connectionId)
        .pipe(Effect.mapError(() => localServerFailed("not_found")));
      if (generation !== held.signInGeneration) return yield* Effect.fail(stopped);
      const { values, missing } = environmentOf(server, signIn, process.env);
      if (missing.length > 0) {
        return yield* Effect.fail(localServerFailed("missing_environment", { names: missing }));
      }
      if (!(yield* runner.isReady)) return yield* Effect.fail(localServerFailed("not_started"));
      const { inspection, searchPath } = yield* inspectTrusted(
        held.accountId,
        held.connectionId,
        server,
        held.yes,
      );
      if (!(yield* mayStillRun(held))) return yield* Effect.fail(stopped);
      // Whatever took the trust, the grant or the account away meanwhile has ended this one.
      if (held.isOver) return yield* Effect.fail(stopped);
      const lost = lostTrust.get(lostKey(held.accountId, held.connectionId, held.yes));
      if (lost !== undefined) return yield* Effect.fail(lost);
      held.inspection = inspection;
      const wire = makeLocalServerWire({
        send: (message) =>
          runner.send({ _tag: "local_server_send", serverId: held.serverId, message }),
        close: () => end(held, stopped),
      });
      held.wire = wire;
      held.isWithRunner = runner.send({
        _tag: "local_server_start",
        serverId: held.serverId,
        server,
        searchPath,
        fingerprint: held.yes.fingerprint,
        environment: Redacted.value(values),
      });
      if (!held.isWithRunner) return yield* Effect.fail(localServerFailed("not_started"));
      yield* Deferred.await(held.started);
      const client = yield* Effect.tryPromise({
        try: (signal) =>
          clients.connect(wire.transport, signal, () => {
            if (held.isOver) return;
            const { accountId, connectionId } = held;
            tellFollowers({ accountId, connectionId });
          }),
        catch: () => localServerFailed("not_started"),
      });
      Deferred.doneUnsafe(held.ready, Effect.succeed(client));
      return undefined;
    }).pipe(
      // Settled by whatever ends it too, such as a disconnect in the middle of this.
      Effect.raceFirst(Effect.asVoid(Deferred.await(held.ready))),
      Effect.timeoutOrElse({
        duration: localServerTimings.startMillis,
        orElse: () => Effect.fail(localServerFailed("not_started")),
      }),
      Effect.catch((failure) =>
        Effect.sync(() => {
          // Only a process that ran and came to nothing says something about the server.
          if (held.isWithRunner) failed(held, failure);
          else end(held, failure);
        }),
      ),
    );

  const hold = (
    { runId, ...place }: LocalServerPlace & { readonly runId: string },
    connection: Connection,
    server: LocalConnectionServer,
    yes: Yes,
  ): Effect.Effect<Held, LocalServerFailed> =>
    Effect.suspend(() => {
      const { accountId, workspaceId, projectId } = place;
      const { connectionId, signInGeneration } = connection;
      const key = JSON.stringify([accountId, workspaceId, projectId, connectionId]);
      const known = heldByKey.get(key);
      if (
        known !== undefined &&
        isSameYes(known.yes, yes) &&
        known.signInGeneration === signInGeneration
      ) {
        known.users.add(runId);
        const { idle } = known;
        known.idle = undefined;
        return (idle === undefined ? Effect.void : Fiber.interrupt(idle)).pipe(Effect.as(known));
      }
      if (known !== undefined) {
        // The caller read the connection before another yes or other values came, and the one
        // with those runs already.
        const isCallerLate =
          Date.parse(yes.trustedAt) < Date.parse(known.yes.trustedAt) ||
          signInGeneration < known.signInGeneration;
        if (isCallerLate) return Effect.fail(stopped);
        // `follow` ends the older one only a moment after the new can be read.
        end(known, stopped);
      }
      if (recentFailures(key).length >= localServerTimings.maxFailures) {
        return Effect.fail(localServerFailed("keeps_failing"));
      }
      if (heldByServer.size >= localServerTimings.maxProcesses) {
        return Effect.fail(localServerFailed("too_many"));
      }
      const held: Held = {
        accountId,
        workspaceId,
        projectId,
        key,
        connectionId,
        serverId: randomUUID(),
        yes,
        signInGeneration,
        users: new Set([runId]),
        ready: Deferred.makeUnsafe(),
        started: Deferred.makeUnsafe(),
        gone: Deferred.makeUnsafe(),
        whenOver: new Set(),
        isOver: false,
        isWithRunner: false,
        inspection: undefined,
        wire: undefined,
        list: undefined,
        idle: undefined,
      };
      heldByKey.set(key, held);
      heldByServer.set(held.serverId, held);
      // Apart from the call that needs it, which others may join and it may leave.
      return Effect.forkIn(start(held, server), scope).pipe(Effect.as(held));
    });

  /** Lazy in all it does: `check` makes this before there is anything to give back. */
  const release = (runId: string, idleMillis: number = localServerTimings.idleMillis) =>
    Effect.suspend(() => {
      const left = Array.from(heldByServer.values()).filter(
        (held) => held.users.delete(runId) && held.users.size === 0 && !held.isOver,
      );
      return Effect.forEach(
        left,
        (held) =>
          idleMillis <= 0
            ? Effect.sync(() => end(held, stopped))
            : Effect.sleep(idleMillis).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    held.idle = undefined;
                    if (held.users.size === 0) end(held, stopped);
                  }),
                ),
                Effect.forkIn(scope),
                Effect.map((fiber) => {
                  held.idle = fiber;
                }),
              ),
        { discard: true },
      );
    });

  const clientFor = (caller: LocalServerCaller, connectionId: string, signInId?: string | null) =>
    Effect.gen(function* () {
      if (caller.isReadOnly) return yield* Effect.fail(localServerFailed("read_only"));
      const { connection, server } = yield* find(caller.accountId, connectionId);
      if (!connection.workspaceIds.includes(caller.workspaceId)) {
        return yield* Effect.fail(localServerFailed("not_granted"));
      }
      if (connection.trust === null) return yield* Effect.fail(localServerFailed("needs_trust"));
      const yes = connection.trust;
      yield* refuseLost(caller.accountId, connectionId, yes);
      // Before it starts anything, and again below, as new values may come while it is taken.
      if (signInId !== undefined && signInId !== String(connection.signInGeneration)) {
        return yield* Effect.fail(stopped);
      }
      const held = yield* Effect.suspend(() =>
        // In one step with taking it: `endRun` comes after the run's end, and gives back only
        // what was taken before.
        caller.isActive() ? hold(caller, connection, server, yes) : Effect.fail(stopped),
      );
      if (signInId !== undefined && signInId !== String(held.signInGeneration)) {
        return yield* Effect.fail(stopped);
      }
      if (held.inspection?.isStillTrue() === false) {
        const looked = yield* inspectTrusted(caller.accountId, connectionId, server, yes);
        held.inspection = looked.inspection;
      }
      const client = yield* Deferred.await(held.ready);
      return { client, held };
    });

  /** A call ends with its server, even if its client should fail to notice. */
  const withServer = <A>(held: Held, work: () => Promise<A>): Promise<A> =>
    new Promise<A>((resolve, reject) => {
      if (held.isOver) {
        reject(stopped);
        return;
      }
      held.whenOver.add(reject);
      work()
        .then(resolve, reject)
        .finally(() => held.whenOver.delete(reject));
    });

  const sharedListing = makeSharedWork<KeptTools<OfferedTool>, LocalServerFailed>(scope);

  const listOf = (held: Held, client: LocalServerClient, use: ToolListUse) =>
    Effect.suspend(() => {
      const mark = client.toolsMark();
      const { list } = held;
      if (
        list !== undefined &&
        list.mark === mark &&
        isGoodFor(use, list.kept, clock.currentTimeMillisUnsafe())
      ) {
        return Effect.succeed(list.kept);
      }
      const askedAt = nextMoment();
      return sharedListing(
        `${held.serverId} ${mark}`,
        Effect.tryPromise({
          try: (signal) => client.listTools(signal),
          catch: () => stopped,
        }).pipe(
          Effect.map((tools) => {
            const kept = {
              tools,
              askedAt,
              at: clock.currentTimeMillisUnsafe(),
              isStillSo: () => (mark === undefined ? undefined : client.toolsMark() === mark),
            };
            // One that took longer than the next must not take its place.
            if (client.toolsMark() === mark) held.list = { mark, kept };
            return kept;
          }),
        ),
      );
    });

  const portFor = (caller: LocalServerCaller, connectionId: string): LocalServerPort => {
    const used = (signal: AbortSignal, signInId?: string | null) =>
      runPromise(Effect.result(clientFor(caller, connectionId, signInId)), { signal }).catch(
        (error: unknown) => {
          throw signal.aborted ? signal.reason : error;
        },
      );
    /** Asked in the step in which something leaves: reaching the server can take a while. */
    const hasEnded = (held: Held) => held.isOver || !caller.isActive();
    return {
      listTools: async (signal, use) => {
        const result = await used(signal);
        if (Result.isFailure(result)) throw result.failure;
        const { client, held } = result.success;
        signal.throwIfAborted();
        if (hasEnded(held)) throw stopped;
        return withServer(held, () => runPromise(listOf(held, client, use), { signal })).catch(
          (error: unknown) => {
            if (signal.aborted) throw signal.reason;
            throw error instanceof LocalServerFailed ? error : stopped;
          },
        );
      },
      callTool: async (call, signal) => {
        const result = await used(signal, call.signInId);
        if (Result.isFailure(result)) return refusedCall(result.failure);
        const { client, held } = result.success;
        signal.throwIfAborted();
        const kept = held.list?.kept;
        const offered = kept === undefined || kept.isStillSo() === false ? null : kept.tools;
        if (hasEnded(held) || !call.mayLeave(offered)) return refusedCall(stopped);
        return withServer(held, () => client.callTool(call.tool, call.arguments, signal)).catch(
          () => {
            if (signal.aborted) throw signal.reason;
            return {
              ok: false as const,
              error: "outcome_unknown" as const,
              message: "This local tool gave no answer. It may or may not have been done.",
            };
          },
        );
      },
    };
  };

  /** Without waiting for the process: this holds up the change itself. */
  const endThese = (which: (held: Held) => boolean) =>
    Effect.sync(() => {
      for (const held of Array.from(heldByServer.values()).filter(which)) {
        const { accountId, connectionId, yes } = held;
        end(held, lostTrust.get(lostKey(accountId, connectionId, yes)) ?? stopped);
      }
    });

  const follow = (change: ConnectionStoreChange): Effect.Effect<void> => {
    if (change.kind === "account_forgotten") {
      return endThese((held) => held.accountId === change.accountId).pipe(
        Effect.andThen(Effect.sync(() => forget({ accountId: change.accountId }))),
      );
    }
    const { accountId, connectionId } = change;
    const isOfIt = (held: Held) => isMatch(held, { accountId, connectionId });
    if (change.kind === "removed") {
      return endThese(isOfIt).pipe(
        Effect.andThen(Effect.sync(() => forget({ accountId, connectionId }))),
      );
    }
    return store.get(accountId, connectionId).pipe(
      Effect.flatMap(({ trust, workspaceIds, signInGeneration }) =>
        endThese(
          (held) =>
            isOfIt(held) &&
            (!isSameYes(trust, held.yes) ||
              held.signInGeneration < signInGeneration ||
              !workspaceIds.includes(held.workspaceId)),
        ),
      ),
      Effect.catch(() => endThese(isOfIt)),
    );
  };

  yield* store.changes(follow);
  yield* Effect.addFinalizer(() =>
    endAll(() => true).pipe(
      Effect.andThen(Effect.suspend(() => Fiber.awaitAll(Array.from(savingLostTrust)))),
    ),
  );

  return {
    /** Looks at the files and starts nothing. */
    review,

    /**
     * A new local server for one workspace, where every tool of it asks. It is there with its
     * workspace and its projects or not at all: `createInProjects` has saved those by the time it
     * makes one, as none saved means all of them.
     */
    add: <E>(
      {
        accountId,
        workspaceId,
        projectIds,
        name,
        server,
        fingerprint,
        environment,
      }: NewLocalServer,
      createInProjects: <A, F>(
        projectIds: ReadonlyArray<string> | null,
        create: (connectionId: string) => Effect.Effect<A, F>,
      ) => Effect.Effect<A, E | F>,
    ) =>
      Effect.gen(function* () {
        const said = yield* reviewed(server, fingerprint);
        const kept =
          environment === undefined ? undefined : signInWithEnvironment(server, environment);
        if (kept?.ok === false) {
          return yield* Effect.fail(
            localServerFailed("environment_not_kept", { names: kept.names }),
          );
        }
        return yield* createInProjects(projectIds, (connectionId) =>
          store.create(accountId, {
            connectionId,
            appId: null,
            name,
            server,
            accountLabel: null,
            workspaceIds: [workspaceId],
            rules: unlistedAppRules,
            acceptedTools: {},
            catalog: [],
            isOnInNewThreads: true,
            stillAsksInFullAccess: false,
            ...said,
            signIn: kept?.signIn ?? null,
          }),
        );
      }),

    /**
     * Another command, name or values for one that is there, with the yes to it in the same
     * write. The values the person typed before stay with the variables that still have a place:
     * they were given to this tool, and its names were on the screen with the rest.
     */
    replace: ({
      accountId,
      connectionId,
      name,
      server,
      fingerprint,
      environment,
      seen,
    }: ChangedLocalServer) =>
      Effect.gen(function* () {
        yield* find(accountId, connectionId);
        const said = yield* reviewed(server, fingerprint);
        return yield* store.updateWithSignIn(accountId, connectionId, (current, before) => {
          // Also when it became this very command meanwhile: its name and values are another's.
          if (seenOf(current) !== seen) return Effect.fail(localServerFailed("needs_trust"));
          const isSame = canonicalJsonStringify(server) === canonicalJsonStringify(current.server);
          const trust = asNewYes(said.trust, current.trust);
          const lastTrusted = { ...said.lastTrusted, trustedAt: trust.trustedAt };
          // What another command, or another script of it, offers is not known before it lists that.
          const isOther = current.trust?.fingerprint !== fingerprint;
          const change = {
            name,
            server,
            trust,
            lastTrusted,
            ...(isOther
              ? {
                  catalog: [],
                  otherAccepted: {},
                  retainedAccepted: Array.from(new Set(Object.values(current.acceptedTools))),
                }
              : {}),
          };
          if (environment === undefined && (isSame || before === null)) {
            return Effect.succeed(change);
          }
          const kept = signInWithEnvironment(
            server,
            mergedEnvironment(server, before, environment),
          );
          return kept.ok
            ? Effect.succeed({ ...change, signIn: kept.signIn })
            : Effect.fail(localServerFailed("environment_not_kept", { names: kept.names }));
        });
      }).pipe(Effect.uninterruptible),

    /** `ready` or `needs_trust`, and what is in the way. Looks at the files, starts nothing. */
    status: (accountId: string, connectionId: string) =>
      Effect.gen(function* () {
        const { connection, server } = yield* find(accountId, connectionId);
        if (connection.trust === null) {
          return { status: "needs_trust" as const, refusal: null };
        }
        return yield* inspectTrusted(accountId, connectionId, server, connection.trust).pipe(
          Effect.match({
            onFailure: ({ refusal }) => ({ status: "needs_trust" as const, refusal }),
            onSuccess: () => ({ status: "ready" as const, refusal: null }),
          }),
        );
      }),

    /** Which of the named variables have a value, and whether the person typed it. */
    values: (accountId: string, connectionId: string | null, names: ReadonlyArray<string>) =>
      connectionId === null
        ? Effect.succeed(valueSourcesOf(names, null, process.env))
        : store.readSignIn(accountId, connectionId).pipe(
            Effect.mapError(() => localServerFailed("not_found")),
            Effect.map(({ signIn }) => valueSourcesOf(names, signIn, process.env)),
          ),

    /**
     * Whether it has the person's yes, as far as is known without a look at the files. The store
     * alone may not know that the yes is over: saving that can fail.
     */
    isTrusted: (accountId: string, { connectionId, trust }: Connection) =>
      trust !== null && !lostTrust.has(lostKey(accountId, connectionId, trust)),

    /**
     * Runs `follower` for what the store doesn't tell: a server at work says that it offers other
     * tools now, or the trust of one ended and that could not be saved.
     */
    changes: (follower: (server: ConnectionRef) => Effect.Effect<void>) =>
      Effect.sync(() => void changeFollowers.push(follower)),

    /** For a run. Starts nothing until a tool is listed or called. */
    portFor,

    /** The person asked, in Settings, to try it. It goes right after unless a run needs it. */
    check: (place: LocalServerPlace, connectionId: string) =>
      Effect.suspend(() => {
        const runId = `check-${randomUUID()}`;
        const { accountId, workspaceId } = place;
        for (const [key, { place: failedIn }] of failuresByKey) {
          if (isMatch(failedIn, { accountId, workspaceId, connectionId }))
            failuresByKey.delete(key);
        }
        const caller = { ...place, runId, isReadOnly: false, isActive: () => true };
        return clientFor(caller, connectionId).pipe(
          Effect.flatMap(({ client, held }) =>
            Effect.tryPromise({
              try: (signal) =>
                withServer(held, () => runPromise(listOf(held, client, "show"), { signal })),
              catch: () => localServerFailed("not_started"),
            }),
          ),
          Effect.timeoutOrElse({
            duration: localServerTimings.startMillis,
            orElse: () => Effect.fail(localServerFailed("not_started")),
          }),
          Effect.ensuring(release(runId, 0)),
        );
      }),

    /** The run is over. Call it once the run no longer counts as active. */
    endRun: (runId: string) => release(runId),

    /** Ends what matches, for a closed workspace or a deleted project, and waits for it. */
    end: (where: Partial<LocalServerPlace & { readonly connectionId: string }>) =>
      endAll((held) => isMatch(held, where)),

    /** The person changed the projects a connection is used in; `null` is all of them. */
    keepProjects: (
      { accountId, workspaceId }: Pick<LocalServerPlace, "accountId" | "workspaceId">,
      connectionId: string,
      projectIds: ReadonlyArray<string> | null,
    ) =>
      endAll(
        (held) =>
          isMatch(held, { accountId, workspaceId, connectionId }) &&
          !isConnectionInProject(projectIds, held.projectId),
      ),
  };
});

export class LocalServers extends Context.Service<LocalServers, Effect.Success<typeof make>>()(
  "@zeke/desktop/LocalServers",
) {
  static readonly layer = Layer.effect(LocalServers, make);
}
