import { assert, describe, it } from "@effect/vitest";
import {
  type ConnectionToolResponse,
  type LocalServerCommand,
  type LocalServerEvent,
  MainToRunnerEnvelope,
  type StudioScope,
} from "@zeke/shared";
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { realpathSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import {
  ConnectionStore,
  type ConnectionStoreChange,
} from "../src/main/connections/ConnectionStore.ts";
import { ConnectionFiles, ConnectionStoreFailed } from "../src/main/connections/connectionVault.ts";
import { environmentOf } from "../src/main/connections/local/localServerEnvironment.ts";
import {
  LocalServerAccess,
  type LocalServerCaller,
  LocalServerClients,
  LocalServerRunner,
  localServerRunnerOf,
  LocalServers,
} from "../src/main/connections/local/LocalServers.ts";
import { makeLocalServerWire } from "../src/main/connections/local/localServerTransport.ts";
import { makeTestCipher } from "./accountsFakes.ts";
import {
  connectSmallClient,
  isAlive,
  localServer,
  quickServer,
  writeFixtureServer,
  writeProgram,
} from "./localServerTestHelpers.ts";
import {
  cleanupTempDirs,
  makePairedRunnerFactory,
  makeTempDir,
  waitFor,
  withReadySupervisor,
} from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const accountId = "account";
const workspaceId = "workspace";
const scope: StudioScope = { accountId, workspaceId };

const makeFolder = () => {
  const folder = realpathSync(makeTempDir());
  writeFixtureServer(folder);
  writeProgram(path.join(folder, "tool"), "binary");
  return folder;
};

const caller = (runId: string, more: Partial<LocalServerCaller> = {}): LocalServerCaller => ({
  ...scope,
  projectId: "project",
  runId,
  isReadOnly: false,
  isActive: () => true,
  ...more,
});

const storeWith = (write: Effect.Effect<void, ConnectionStoreFailed>) =>
  ConnectionStore.layer.pipe(
    Layer.provide([
      Layer.succeed(
        ConnectionFiles,
        ConnectionFiles.of({
          read: () => Effect.succeed(undefined),
          write: () => write,
          setAside: () => Effect.void,
          remove: () => Effect.void,
        }),
      ),
      makeTestCipher().layer,
    ]),
  );
const store = storeWith(Effect.void);

/** Told of every change before `LocalServers` is. */
const storeFollowedBy = (follower: () => Effect.Effect<unknown>) =>
  Layer.effect(
    ConnectionStore,
    Effect.tap(ConnectionStore, (real) => real.changes(() => Effect.asVoid(follower()))),
  ).pipe(Layer.provide(store));

/** `meanwhile` comes right after the next read of a connection, before whoever reads goes on. */
const makeInterruptedReads = () => {
  const reads: { meanwhile: Effect.Effect<unknown, unknown> } = { meanwhile: Effect.void };
  const layer = Layer.effect(
    ConnectionStore,
    Effect.map(ConnectionStore, (real) =>
      ConnectionStore.of({
        ...real,
        get: (...of) =>
          real.get(...of).pipe(
            Effect.tap(() => {
              const now = reads.meanwhile;
              reads.meanwhile = Effect.void;
              return Effect.ignore(now);
            }),
          ),
      }),
    ),
  ).pipe(Layer.provide(store));
  return Object.assign(reads, { layer });
};

type Behavior = "answers" | "fails" | "silent";

const ignore = () => {};
const throws = () => {
  throw new Error("client");
};
const decodeAsked = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Int),
      method: Schema.String,
      params: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
    }),
  ),
);

/** A runner that starts nothing and plays what a server would do. */
const makeFakeRunner = () => {
  const sent: Array<LocalServerCommand> = [];
  const state: {
    behavior: Behavior;
    stops: boolean;
    beforeLooking: () => void;
    mayRun: boolean;
  } = {
    mayRun: true,
    behavior: "answers",
    stops: true,
    beforeLooking: ignore,
  };
  let handler: (event: LocalServerEvent | { readonly _tag: "runner_gone" }) => void = ignore;
  const tell = (event: Parameters<typeof handler>[0]) => queueMicrotask(() => handler(event));
  const answer = (serverId: string, text: string) => {
    const message = decodeAsked(text);
    if (message.id === undefined || message.params?.name === "wait") return;
    const tools = [{ name: "echo", description: "", inputSchema: { type: "object" } }];
    const result =
      message.method === "tools/list" ? { tools } : { content: [{ type: "text", text: serverId }] };
    tell({
      _tag: "local_server_received",
      serverId,
      message: JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
    });
  };
  const access = Layer.succeed(
    LocalServerAccess,
    LocalServerAccess.of({ mayRun: () => Effect.sync(() => state.mayRun) }),
  );
  const ofRunner = Layer.succeed(
    LocalServerRunner,
    LocalServerRunner.of({
      // The last thing asked before the files are looked at.
      isReady: Effect.sync(() => {
        state.beforeLooking();
        return true;
      }),
      follow: (next) => {
        handler = next;
      },
      send: (command) => {
        sent.push(command);
        const { serverId } = command;
        if (command["_tag"] === "local_server_start" && state.behavior === "answers") {
          tell({ _tag: "local_server_started", serverId });
        }
        if (command["_tag"] === "local_server_start" && state.behavior === "fails") {
          tell({ _tag: "local_server_ended", serverId, reason: "exited", detail: "Error: no" });
        }
        if (command["_tag"] === "local_server_stop" && state.stops) {
          tell({ _tag: "local_server_ended", serverId, reason: "stopped", detail: null });
        }
        if (command["_tag"] === "local_server_send") answer(serverId, command.message);
        return true;
      },
    }),
  );
  const tagged = <Tag extends LocalServerCommand["_tag"]>(tag: Tag) =>
    sent.filter(
      (command): command is Extract<LocalServerCommand, { readonly _tag: Tag }> =>
        command["_tag"] === tag,
    );
  return {
    layer: Layer.merge(ofRunner, access),
    state,
    tell: (event: Parameters<typeof handler>[0]) => handler(event),
    starts: () => tagged("local_server_start"),
    /** The methods servers were asked for. */
    asked: () => tagged("local_server_send").map(({ message }) => decodeAsked(message).method),
    stops: () => tagged("local_server_stop").map(({ serverId }) => serverId),
  };
};

const clients = Layer.succeed(
  LocalServerClients,
  LocalServerClients.of({ connect: connectSmallClient }),
);

const decodeMainEnvelope = Schema.decodeUnknownSync(MainToRunnerEnvelope);

const { signal } = new AbortController();

/** Adds a server the way Settings will, and answers its id. */
const add = (folder: string, more: Parameters<typeof localServer>[1] = {}) =>
  Effect.gen(function* () {
    const servers = yield* LocalServers;
    const server = localServer(folder, { command: "./tool", args: [], ...more });
    const { fingerprint } = yield* servers.review(server);
    const connection = yield* servers.add(
      { ...scope, projectId: "project", name: "Tool", server, fingerprint },
      () => Effect.void,
    );
    return connection.connectionId;
  });

/** The person's yes to the command it has, as Settings gives it. */
const trustAgain = (connectionId: string) =>
  Effect.gen(function* () {
    const servers = yield* LocalServers;
    const { server } = yield* (yield* ConnectionStore).get(accountId, connectionId);
    if (server["_tag"] !== "local") return yield* Effect.die(new Error("not a local one"));
    const { fingerprint } = yield* servers.review(server);
    return yield* servers.trust(accountId, connectionId, fingerprint);
  });

const callEcho = (from: LocalServerCaller, connectionId: string) =>
  Effect.flatMap(LocalServers, (servers) =>
    Effect.promise(() => servers.portFor(from, connectionId).callTool("echo", {}, signal)),
  );
const errorOf = (response: ConnectionToolResponse) => (response.ok ? null : response.error);
const textOf = (response: ConnectionToolResponse): string => {
  const text = response.ok ? response.content[0]?.text : undefined;
  return typeof text === "string" ? text : "";
};

const withFake = <A, E>(
  body: (
    runner: ReturnType<typeof makeFakeRunner>,
  ) => Effect.Effect<A, E, LocalServers | ConnectionStore | Scope.Scope>,
  connections = store,
) =>
  Effect.suspend(() => {
    const runner = makeFakeRunner();
    return Effect.scoped(body(runner)).pipe(
      Effect.provide(
        LocalServers.layer.pipe(
          Layer.provideMerge(connections),
          Layer.provide([runner.layer, clients]),
        ),
      ),
    );
  });

describe("adding one", () => {
  it.effect("belongs to its project, asks for every tool, and starts nothing", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const connections = yield* ConnectionStore;
        const server = localServer(makeFolder(), { command: "./tool", args: [] });
        const { fingerprint } = yield* servers.review(server);
        const saved: Array<unknown> = [];
        const added = yield* servers.add(
          { ...scope, projectId: "project", name: "Tool", server, fingerprint },
          (connectionId, projectIds) =>
            Effect.gen(function* () {
              const [now] = yield* connections.list(accountId);
              saved.push(connectionId, projectIds, now?.workspaceIds);
            }),
        );
        // No workspace had it before its projects were saved.
        assert.deepStrictEqual(saved, [added.connectionId, ["project"], []]);
        assert.deepStrictEqual(added.workspaceIds, [workspaceId]);
        assert.deepStrictEqual(added.rules.groups, { read: "ask", write: "ask", delete: "ask" });
        assert.deepStrictEqual(yield* servers.status(accountId, added.connectionId), {
          status: "ready",
          refusal: null,
        });
        yield* connections.list(accountId);
        assert.deepStrictEqual(runner.starts(), []);
      }),
    ),
  );

  it.effect("is refused for another command than was looked at, and leaves none half added", () =>
    withFake(() =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const folder = makeFolder();
        const server = localServer(folder, { command: "./tool", args: [] });
        const { fingerprint } = yield* servers.review(server);
        const entry = { ...scope, projectId: "project", name: "Tool", server, fingerprint };
        const failed = yield* Effect.exit(servers.add(entry, () => Effect.fail("disk")));
        assert.isTrue(Exit.isFailure(failed));
        writeProgram(path.join(folder, "tool"), "swapped");
        const swapped = yield* Effect.flip(servers.add(entry, () => Effect.void));
        assert.propertyVal(swapped, "reason", "needs_trust");
        assert.deepStrictEqual(yield* (yield* ConnectionStore).list(accountId), []);
      }),
    ),
  );

  it.effect("leaves none behind when the window goes in the middle of it", () =>
    withFake(() =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const server = localServer(makeFolder(), { command: "./tool", args: [] });
        const { fingerprint } = yield* servers.review(server);
        const entry = { ...scope, projectId: "project", name: "Tool", server, fingerprint };
        const saving = yield* Deferred.make<void>();
        const adding = yield* Effect.forkChild(
          servers.add(entry, () =>
            Deferred.succeed(saving, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        );
        yield* Deferred.await(saving);
        yield* Fiber.interrupt(adding);
        assert.deepStrictEqual(yield* (yield* ConnectionStore).list(accountId), []);
      }),
    ),
  );
});

describe("a process", () => {
  it.effect("is shared by the runs of a project and never by two projects", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const id = yield* add(makeFolder());
        const [first, second] = yield* Effect.all(
          [callEcho(caller("run-1"), id), callEcho(caller("run-2"), id)],
          { concurrency: "unbounded" },
        );
        const other = yield* callEcho(caller("run-3", { projectId: "other" }), id);
        const none = yield* callEcho(caller("run-4", { projectId: null }), id);
        assert.strictEqual(textOf(first), textOf(second));
        assert.strictEqual(new Set([first, other, none].map(textOf)).size, 3);
        assert.lengthOf(runner.starts(), 3);
      }),
    ),
  );

  it.effect("goes some time after its last run, unless another comes", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const id = yield* add(makeFolder());
        yield* callEcho(caller("run-1"), id);
        yield* callEcho(caller("run-2"), id);
        yield* servers.endRun("run-1");
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(runner.stops(), []);
        yield* servers.endRun("run-2");
        yield* TestClock.adjust("1 minute");
        yield* callEcho(caller("run-3"), id);
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(runner.stops(), []);
        yield* servers.endRun("run-3");
        yield* TestClock.adjust("2 minutes");
        assert.lengthOf(runner.stops(), 1);
        yield* callEcho(caller("run-4"), id);
        assert.lengthOf(runner.starts(), 2);
      }),
    ),
  );

  it.effect("is started for no thread that may only read, no other workspace, no ended run", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const id = yield* add(makeFolder());
        const refused = yield* Effect.forEach(
          [{ isReadOnly: true }, { workspaceId: "other" }, { isActive: () => false }],
          (more) => callEcho(caller("run-1", more), id),
        );
        assert.deepStrictEqual(refused.map(errorOf), ["not_allowed", "not_allowed", "unavailable"]);
        assert.strictEqual(errorOf(yield* callEcho(caller("run-1"), "missing")), "not_found");
        assert.deepStrictEqual(runner.starts(), []);
      }),
    ),
  );

  it.live("is asked for nothing by a run that ended, or was stopped, while it started", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        runner.state.behavior = "silent";
        const id = yield* add(makeFolder());
        const stop = new AbortController();
        let isActive = true;
        const ended = servers.portFor(caller("run-1", { isActive: () => isActive }), id);
        const stopped = servers.portFor(caller("run-2"), id);
        const call = ended.callTool("echo", {}, signal);
        const list = ended.listTools(signal).catch((error: unknown) => error);
        const left = stopped.callTool("echo", {}, stop.signal).catch((error: unknown) => error);
        yield* Effect.promise(() => waitFor(() => runner.starts().length > 0));
        const [started] = runner.starts();
        assert.isDefined(started);
        isActive = false;
        yield* servers.endRun("run-1");
        stop.abort("stopped");
        runner.tell({ _tag: "local_server_started", serverId: started.serverId });
        assert.strictEqual(errorOf(yield* Effect.promise(() => call)), "unavailable");
        assert.propertyVal(yield* Effect.promise(() => list), "reason", "ended");
        assert.strictEqual(yield* Effect.promise(() => left), "stopped");
        assert.deepStrictEqual(runner.asked(), ["initialize", "notifications/initialized"]);
      }),
    ),
  );

  it.effect("goes at once with whatever it was allowed by", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const connections = yield* ConnectionStore;
        const place = { accountId, workspaceId };
        const ways: ReadonlyArray<(id: string) => Effect.Effect<unknown, unknown>> = [
          (id) => servers.keepProjects(place, id, ["other"]),
          () => servers.end(place),
          (id) => connections.update(accountId, id, () => ({ trust: null })),
          (id) => connections.update(accountId, id, () => ({ server: localServer("/other") })),
          (id) => connections.update(accountId, id, () => ({ workspaceIds: [] })),
          (id) => connections.remove(accountId, id),
          () => connections.keepWorkspaces(accountId, []),
          () => connections.forgetAccount(accountId),
        ];
        for (const [index, end] of ways.entries()) {
          const id = yield* add(makeFolder());
          yield* callEcho(caller("run-1"), id);
          assert.lengthOf(runner.stops(), index);
          yield* connections.update(accountId, id, () => ({ name: "Renamed" }));
          yield* servers.keepProjects(place, id, ["project", "other"]);
          assert.lengthOf(runner.stops(), index);
          yield* end(id);
          assert.lengthOf(runner.stops(), index + 1);
        }
      }),
    ),
  );

  it.effect(
    "is joined by no call that read the connection before the newer one it runs for",
    () => {
      const reads = makeInterruptedReads();
      return withFake(
        (runner) =>
          Effect.gen(function* () {
            const servers = yield* LocalServers;
            const context = yield* Effect.context<LocalServers | ConnectionStore>();
            const ways: ReadonlyArray<
              (id: string) => Effect.Effect<unknown, unknown, LocalServers | ConnectionStore>
            > = [trustAgain];
            for (const way of ways) {
              const id = yield* add(makeFolder());
              reads.meanwhile = way(id).pipe(
                Effect.andThen(callEcho(caller("newer"), id)),
                Effect.provide(context),
              );
              const late = yield* Effect.exit(
                Effect.tryPromise(() => servers.portFor(caller("late"), id).listTools(signal)),
              );
              assert.isTrue(Exit.isFailure(late));
              assert.isTrue((yield* callEcho(caller("newer"), id)).ok);
              // And it is no reason to keep the newer one.
              const serverId = runner.starts().at(-1)?.serverId;
              yield* servers.endRun("newer");
              yield* TestClock.adjust("3 minutes");
              assert.strictEqual(runner.stops().at(-1), serverId);
            }
            assert.lengthOf(runner.starts(), ways.length);
          }),
        reads.layer,
      );
    },
  );

  it.effect("is not started when that was taken away while the call was being looked at", () => {
    const reads = makeInterruptedReads();
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const servers = yield* LocalServers;
          const connections = yield* ConnectionStore;
          const place = { accountId, workspaceId };
          const taken = Effect.sync(() => {
            runner.state.mayRun = false;
          });
          const ways: ReadonlyArray<(id: string) => Effect.Effect<unknown, unknown>> = [
            // A workspace that closed or an account that went, and a project that is no longer one.
            () => taken.pipe(Effect.andThen(servers.end(place))),
            (id) => taken.pipe(Effect.andThen(servers.keepProjects(place, id, ["other"]))),
            (id) => connections.update(accountId, id, () => ({ trust: null })),
            (id) => connections.update(accountId, id, () => ({ workspaceIds: [] })),
            (id) => connections.remove(accountId, id),
            () => connections.forgetAccount(accountId),
          ];
          for (const way of ways) {
            for (const isCheck of [true, false]) {
              yield* connections.allowAccount(accountId);
              runner.state.mayRun = true;
              const id = yield* add(makeFolder());
              reads.meanwhile = way(id);
              if (isCheck)
                yield* Effect.flip(servers.check({ ...scope, projectId: "project" }, id));
              else assert.isFalse((yield* callEcho(caller("run-1"), id)).ok);
              assert.lengthOf(runner.starts(), 0);
            }
          }
        }),
      reads.layer,
    );
  });

  it.effect("goes with Zeke", () =>
    Effect.gen(function* () {
      const runner = makeFakeRunner();
      const life = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        LocalServers.layer.pipe(Layer.provideMerge(store), Layer.provide([runner.layer, clients])),
        life,
      );
      yield* Effect.gen(function* () {
        yield* callEcho(caller("run-1"), yield* add(makeFolder()));
      }).pipe(Effect.provide(context));
      yield* Scope.close(life, Exit.void);
      assert.lengthOf(runner.stops(), 1);
    }),
  );

  it.effect("is not started again and again when it keeps ending, until the person checks it", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const id = yield* add(makeFolder());
        runner.state.behavior = "fails";
        for (let turn = 0; turn < 5; turn += 1) {
          assert.strictEqual(errorOf(yield* callEcho(caller("run-1"), id)), "unavailable");
        }
        assert.lengthOf(runner.starts(), 3);
        const checked = yield* Effect.flip(servers.check({ ...scope, projectId: "project" }, id));
        assert.deepInclude(checked, { reason: "not_started", detail: "Error: no" });
        assert.lengthOf(runner.starts(), 4);
        yield* callEcho(caller("run-1"), id);
        yield* callEcho(caller("run-1"), id);
        yield* callEcho(caller("run-1"), id);
        assert.lengthOf(runner.starts(), 6);
        yield* TestClock.adjust("5 minutes");
        runner.state.behavior = "answers";
        assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
      }),
    ),
  );

  it.effect("has no failures left once its connection or account is gone", () => {
    const followers: Array<(change: ConnectionStoreChange) => Effect.Effect<void>> = [];
    const tell = (change: ConnectionStoreChange) =>
      Effect.forEach(followers, (follower) => follower(change), { discard: true });
    /** Says what the test says, so the same connection is there to ask after it was removed. */
    const told = Layer.effect(
      ConnectionStore,
      Effect.map(ConnectionStore, (real) =>
        ConnectionStore.of({
          ...real,
          changes: (follower) =>
            Effect.sync(() => {
              followers.push(follower);
            }),
        }),
      ),
    ).pipe(Layer.provide(store));
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const id = yield* add(makeFolder());
          runner.state.behavior = "fails";
          const callOften = Effect.forEach([1, 2, 3, 4, 5], () => callEcho(caller("run-1"), id));
          yield* callOften;
          assert.lengthOf(runner.starts(), 3);
          yield* tell({ kind: "removed", accountId, connectionId: "another" });
          yield* callOften;
          assert.lengthOf(runner.starts(), 3);
          yield* tell({ kind: "removed", accountId, connectionId: id });
          yield* callOften;
          assert.lengthOf(runner.starts(), 6);
          yield* tell({ kind: "account_forgotten", accountId });
          yield* callOften;
          assert.lengthOf(runner.starts(), 9);
        }),
      told,
    );
  });

  it.effect("that was stopped did not crash", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const id = yield* add(makeFolder());
        for (let turn = 0; turn < 5; turn += 1) {
          assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
          const serverId = runner.starts().at(-1)?.serverId ?? "";
          runner.tell({ _tag: "local_server_ended", serverId, reason: "stopped", detail: null });
        }
        assert.lengthOf(runner.starts(), 5);
      }),
    ),
  );

  it.live("answers what it can't know, stops waiting when told, and is told so", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const id = yield* add(makeFolder());
        const port = servers.portFor(caller("run-1"), id);
        const leaving = new AbortController();
        const left = port.callTool("wait", {}, leaving.signal).then(
          () => "answered",
          (error: unknown) => error,
        );
        yield* callEcho(caller("run-1"), id);
        leaving.abort("left");
        assert.strictEqual(yield* Effect.promise(() => left), "left");
        const lost = port.callTool("wait", {}, signal);
        yield* callEcho(caller("run-1"), id);
        const serverId = runner.starts()[0]?.serverId ?? "";
        // A damaged line: nothing after it can be trusted.
        runner.tell({ _tag: "local_server_received", serverId, message: '{"id":' });
        assert.strictEqual(errorOf(yield* Effect.promise(() => lost)), "outcome_unknown");
        assert.deepStrictEqual(runner.stops(), [serverId]);
      }),
    ),
  );

  it.effect("that never answers is given up on", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const id = yield* add(makeFolder());
        runner.state.behavior = "silent";
        const call = yield* Effect.forkChild(callEcho(caller("run-1"), id));
        yield* Effect.promise(() => waitFor(() => runner.starts().length === 1));
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(errorOf(yield* Fiber.join(call)), "unavailable");
        assert.lengthOf(runner.stops(), 1);
      }),
    ),
  );
});

describe("what comes from a server", () => {
  it("can't throw past its own wire", () => {
    const wire = makeLocalServerWire({ send: () => true, close: ignore });
    Object.assign(wire.transport, { onmessage: throws, onclose: throws });
    assert.isFalse(wire.received('{"jsonrpc":"2.0","method":"note"}'));
    assert.doesNotThrow(wire.closed);
  });

  it.live("is taken from the runner's queue before anyone reads it", () => {
    const seen: Array<{ readonly seq: number; readonly acked: number }> = [];
    const acked = { upTo: 0 };
    let lastSeq = 0;
    const runner = makePairedRunnerFactory({
      onRunnerFrame: ({ seq }) => {
        lastSeq = seq;
      },
    });
    return withReadySupervisor(
      makeTempDir(),
      {
        spawnRunner: () => {
          const handle = runner.factory();
          return {
            ...handle,
            send: (message) => {
              const { payload } = decodeMainEnvelope(message);
              if (payload["_tag"] === "Ack") acked.upTo = payload.ackedSeq;
              handle.send(message);
            },
          };
        },
        pgidKillGraceMillis: 100,
      },
      ({ supervisor }) =>
        Effect.gen(function* () {
          const local = localServerRunnerOf(supervisor);
          local.follow(() => seen.push({ seq: lastSeq, acked: acked.upTo }));
          const server = localServer("/", { command: "sh", args: ["-c", "ls"] });
          local.send({
            _tag: "local_server_start",
            serverId: "one",
            server,
            searchPath: "",
            fingerprint: "0".repeat(64),
            environment: {},
          });
          yield* Effect.promise(() => waitFor(() => seen.length > 0));
          assert.isAtLeast(seen[0]?.acked ?? 0, seen[0]?.seq ?? 1);
        }),
    );
  });
});

describe("trust", () => {
  it.effect("ends for good with a swapped file, also while the old one still runs", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const folder = makeFolder();
        const id = yield* add(folder);
        const tool = path.join(folder, "tool");
        yield* callEcho(caller("run-1"), id);
        // The same contents, written anew, are still what was trusted.
        writeProgram(tool, "binary");
        assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
        writeProgram(tool, "swapped");
        assert.strictEqual(errorOf(yield* callEcho(caller("run-1"), id)), "not_allowed");
        assert.lengthOf(runner.stops(), 1);
        writeProgram(tool, "binary");
        const now = yield* servers.status(accountId, id);
        assert.strictEqual(now.status, "needs_trust");
        assert.strictEqual(errorOf(yield* callEcho(caller("run-1"), id)), "not_allowed");
        assert.lengthOf(runner.starts(), 1);

        const stale = yield* Effect.flip(servers.trust(accountId, id, "0".repeat(64)));
        assert.propertyVal(stale, "reason", "needs_trust");
        const connection = yield* (yield* ConnectionStore).get(accountId, id);
        if (connection.server["_tag"] !== "local") return;
        const { fingerprint } = yield* servers.review(connection.server);
        yield* servers.trust(accountId, id, fingerprint);
        assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
      }),
    ),
  );

  it.effect("ends too when the runner finds another file than main did", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const id = yield* add(makeFolder());
        runner.state.behavior = "silent";
        const call = yield* Effect.forkChild(callEcho(caller("run-1"), id));
        yield* Effect.promise(() => waitFor(() => runner.starts().length === 1));
        const serverId = runner.starts()[0]?.serverId ?? "";
        runner.tell({ _tag: "local_server_ended", serverId, reason: "changed", detail: null });
        assert.strictEqual(errorOf(yield* Fiber.join(call)), "not_allowed");
        const connections = yield* ConnectionStore;
        assert.isNull((yield* connections.get(accountId, id)).trust);
      }),
    ),
  );

  it.effect("is saved as over before anyone who waits goes on", () => {
    const disk = { write: Effect.void };
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const id = yield* add(makeFolder());
          runner.state.behavior = "silent";
          const first = yield* Effect.forkChild(callEcho(caller("run-1"), id));
          yield* Effect.promise(() => waitFor(() => runner.starts().length === 1));
          const isWritten = yield* Deferred.make<void>();
          disk.write = Deferred.await(isWritten);
          const serverId = runner.starts()[0]?.serverId ?? "";
          runner.tell({ _tag: "local_server_ended", serverId, reason: "changed", detail: null });
          const second = yield* Effect.forkChild(callEcho(caller("run-2"), id));
          yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
          assert.isUndefined(first.pollUnsafe());
          yield* Deferred.succeed(isWritten, undefined);
          assert.strictEqual(errorOf(yield* Fiber.join(first)), "not_allowed");
          assert.strictEqual(errorOf(yield* Fiber.join(second)), "not_allowed");
          assert.lengthOf(runner.starts(), 1);
        }),
      storeWith(Effect.suspend(() => disk.write)),
    );
  });

  it.effect("stops a start that is looking at the files, before that is saved", () => {
    const disk = { write: Effect.void };
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const id = yield* add(makeFolder());
          yield* callEcho(caller("run-1"), id);
          const isWritten = yield* Deferred.make<void>();
          const serverId = runner.starts()[0]?.serverId ?? "";
          let told = 0;
          runner.state.beforeLooking = () => {
            // Looking takes many turns of the event loop, so this comes in the middle of it.
            setImmediate(() => {
              told += 1;
              disk.write = Deferred.await(isWritten);
              runner.tell({
                _tag: "local_server_ended",
                serverId,
                reason: "changed",
                detail: null,
              });
            });
          };
          const other = yield* callEcho(caller("run-2", { projectId: "other" }), id);
          assert.strictEqual(told, 1);
          assert.strictEqual(errorOf(other), "not_allowed");
          assert.lengthOf(runner.starts(), 1);
          yield* Deferred.succeed(isWritten, undefined);
        }),
      storeWith(Effect.suspend(() => disk.write)),
    );
  });

  it.effect("stays over when that can't be saved, until the person says yes again", () => {
    const disk: { write: Effect.Effect<void, ConnectionStoreFailed> } = { write: Effect.void };
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const servers = yield* LocalServers;
          const id = yield* add(makeFolder());
          yield* callEcho(caller("run-1"), id);
          disk.write = Effect.fail(new ConnectionStoreFailed({ operation: "write" }));
          const serverId = runner.starts()[0]?.serverId ?? "";
          runner.tell({ _tag: "local_server_ended", serverId, reason: "changed", detail: null });
          assert.strictEqual(errorOf(yield* callEcho(caller("run-1"), id)), "not_allowed");
          assert.strictEqual((yield* servers.status(accountId, id)).status, "needs_trust");
          assert.lengthOf(runner.starts(), 1);
          disk.write = Effect.void;
          const { trust } = yield* (yield* ConnectionStore).get(accountId, id);
          yield* servers.trust(accountId, id, trust?.fingerprint ?? "");
          assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
        }),
      storeWith(Effect.suspend(() => disk.write)),
    );
  });

  it.effect("doesn't come back for one removed while a call is on its way", () => {
    return Effect.forEach(["removed", "account_forgotten"] as const, (kind) => {
      const reads = makeInterruptedReads();
      return withFake(
        (runner) =>
          Effect.gen(function* () {
            const connections = yield* ConnectionStore;
            const id = yield* add(makeFolder());
            yield* callEcho(caller("run-1"), id);
            const serverId = runner.starts()[0]?.serverId ?? "";
            reads.meanwhile = Effect.sync(() =>
              runner.tell({
                _tag: "local_server_ended",
                serverId,
                reason: "changed",
                detail: null,
              }),
            ).pipe(
              Effect.andThen(
                kind === "removed"
                  ? connections.remove(accountId, id)
                  : connections.forgetAccount(accountId),
              ),
            );
            assert.isFalse((yield* callEcho(caller("run-2"), id)).ok);
            assert.lengthOf(runner.starts(), 1);
          }),
        reads.layer,
      );
    });
  });

  it.effect("is the new yes for whoever looks as soon as that is saved", () => {
    let look: Effect.Effect<unknown> | undefined;
    return withFake(
      () =>
        Effect.gen(function* () {
          // All in one millisecond, and a real one.
          yield* TestClock.setTime(Date.UTC(2027, 0, 1));
          const servers = yield* LocalServers;
          const context = yield* Effect.context<LocalServers>();
          const ready = (id: string) =>
            Effect.map(servers.status(accountId, id), ({ status }) => status === "ready");
          const looks: ReadonlyArray<typeof ready> = [
            ready,
            (id) =>
              callEcho(caller("run-1"), id).pipe(
                Effect.map(({ ok }) => ok),
                Effect.provide(context),
              ),
          ];
          for (const isGood of looks) {
            const folder = makeFolder();
            const id = yield* add(folder);
            writeProgram(path.join(folder, "tool"), "swapped");
            assert.isFalse(yield* ready(id).pipe(Effect.orDie));
            writeProgram(path.join(folder, "tool"), "binary");
            const seen: Array<boolean> = [];
            look = isGood(id).pipe(
              Effect.orDie,
              Effect.map((now) => seen.push(now)),
            );
            yield* trustAgain(id);
            assert.deepStrictEqual(seen, [true]);
            assert.isTrue(yield* ready(id).pipe(Effect.orDie));
          }
        }),
      storeFollowedBy(() => {
        const now = look ?? Effect.void;
        look = undefined;
        return now;
      }),
    );
  });

  it.effect("stays when what ended the yes before it is saved only after it", () => {
    const disk = { write: Effect.void };
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const servers = yield* LocalServers;
          const connections = yield* ConnectionStore;
          const id = yield* add(makeFolder());
          yield* callEcho(caller("run-1"), id);
          const isWriting = yield* Deferred.make<void>();
          const isWritten = yield* Deferred.make<void>();
          disk.write = Deferred.succeed(isWriting, undefined).pipe(
            Effect.andThen(Deferred.await(isWritten)),
          );
          yield* TestClock.adjust("1 second");
          const again = yield* Effect.forkChild(trustAgain(id));
          yield* Deferred.await(isWriting);
          const serverId = runner.starts()[0]?.serverId ?? "";
          runner.tell({ _tag: "local_server_ended", serverId, reason: "changed", detail: null });
          const turn = Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
          yield* turn;
          yield* Deferred.succeed(isWritten, undefined);
          const { trust } = yield* Fiber.join(again);
          yield* turn;
          assert.isNotNull(trust);
          assert.deepStrictEqual((yield* connections.get(accountId, id)).trust, trust);
          assert.strictEqual((yield* servers.status(accountId, id)).status, "ready");
          assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
          assert.lengthOf(runner.starts(), 2);
        }),
      storeWith(Effect.suspend(() => disk.write)),
    );
  });

  it.effect("is saved as over at the next look when that failed before", () => {
    const disk: { write: Effect.Effect<void, ConnectionStoreFailed> } = { write: Effect.void };
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const servers = yield* LocalServers;
          const looks: ReadonlyArray<
            (id: string) => Effect.Effect<unknown, unknown, LocalServers | ConnectionStore>
          > = [(id) => servers.status(accountId, id), (id) => callEcho(caller("run-1"), id)];
          for (const look of looks) {
            const id = yield* add(makeFolder());
            yield* callEcho(caller("run-1"), id);
            disk.write = Effect.fail(new ConnectionStoreFailed({ operation: "write" }));
            const serverId = runner.starts().at(-1)?.serverId ?? "";
            runner.tell({ _tag: "local_server_ended", serverId, reason: "changed", detail: null });
            const connections = yield* ConnectionStore;
            assert.isNotNull((yield* connections.get(accountId, id)).trust);
            disk.write = Effect.void;
            yield* look(id);
            assert.isNull((yield* connections.get(accountId, id)).trust);
          }
          assert.lengthOf(runner.starts(), looks.length);
        }),
      storeWith(Effect.suspend(() => disk.write)),
    );
  });

  it.effect("is saved as over before Zeke quits", () => {
    const disk = { write: Effect.void, writes: 0 };
    return Effect.gen(function* () {
      const isWritten = yield* Deferred.make<void>();
      yield* withFake(
        (runner) =>
          Effect.gen(function* () {
            const id = yield* add(makeFolder());
            yield* callEcho(caller("run-1"), id);
            disk.write = Deferred.await(isWritten).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  disk.writes += 1;
                }),
              ),
            );
            const serverId = runner.starts()[0]?.serverId ?? "";
            runner.tell({ _tag: "local_server_ended", serverId, reason: "changed", detail: null });
            setImmediate(() => Deferred.doneUnsafe(isWritten, Effect.void));
          }),
        storeWith(Effect.suspend(() => disk.write)),
      );
      assert.strictEqual(disk.writes, 1);
    });
  });
});

describe("the values of variables", () => {
  const names = ["FERNHILL_KEY"];

  it("come from what was typed, then from Zeke's own, and else are missing", () => {
    const server = localServer("/", { environmentNames: ["A", "B", "C"] });
    const kept = Redacted.make({ version: 1, data: { environment: { A: "typed", D: "old" } } });
    const { values, missing } = environmentOf(server, kept, { A: "own", B: "own", E: "own" });
    assert.deepStrictEqual(Redacted.value(values), { A: "typed", B: "own" });
    assert.deepStrictEqual(missing, ["C"]);
    assert.notInclude(JSON.stringify(values), "typed");
  });

  it("are never what every object has", () => {
    const inherited = ["toString", "constructor"];
    const { values, missing } = environmentOf(
      localServer("/", { environmentNames: inherited }),
      null,
      {},
    );
    assert.deepStrictEqual(Redacted.value(values), {});
    assert.deepStrictEqual(missing, inherited);
  });

  it.effect("go to the runner alone, and new ones end what runs with the old", () =>
    withFake((runner) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const id = yield* add(makeFolder(), { environmentNames: names });
        const place = { ...scope, projectId: "project" };
        const missing = yield* Effect.flip(servers.check(place, id));
        assert.deepInclude(missing, { reason: "missing_environment", names });
        assert.deepStrictEqual(runner.starts(), []);
        yield* servers.saveEnvironment(accountId, id, Redacted.make({ FERNHILL_KEY: "secret" }));
        yield* callEcho(caller("run-1"), id);
        assert.deepStrictEqual(runner.starts()[0]?.environment, { FERNHILL_KEY: "secret" });
        const shown = yield* (yield* ConnectionStore).get(accountId, id);
        assert.notInclude(JSON.stringify(shown), "secret");
        yield* servers.saveEnvironment(accountId, id, Redacted.make({ FERNHILL_KEY: "newer" }));
        assert.lengthOf(runner.stops(), 1);
        const other = Redacted.make({ FERNHILL_KEY: "secret", OTHER: "secret" });
        const refused = yield* Effect.flip(servers.saveEnvironment(accountId, id, other));
        assert.deepInclude(refused, { reason: "environment_not_kept", names: ["OTHER"] });
        assert.notInclude(JSON.stringify(refused), "secret");
      }),
    ),
  );

  it.effect("are the new ones from when they are saved, before that is told", () => {
    const isTold = Deferred.makeUnsafe<void>();
    let follower: Effect.Effect<void> = Effect.void;
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const connections = yield* ConnectionStore;
          const id = yield* add(makeFolder());
          const before = textOf(yield* callEcho(caller("run-1"), id));
          follower = Deferred.await(isTold);
          const saving = yield* Effect.forkChild(connections.clearSignIn(accountId, id, 0));
          while ((yield* connections.get(accountId, id)).signInGeneration === 0) {
            yield* Effect.yieldNow;
          }
          const after = textOf(yield* callEcho(caller("run-2"), id));
          assert.notStrictEqual(after, before);
          assert.deepStrictEqual(runner.stops(), [before]);
          yield* Deferred.succeed(isTold, undefined);
          yield* Fiber.join(saving);
          // That it is told now doesn't end the one that has them.
          assert.strictEqual(textOf(yield* callEcho(caller("run-1"), id)), after);
        }).pipe(Effect.ensuring(Deferred.succeed(isTold, undefined))),
      storeFollowedBy(() => follower),
    );
  });

  it.effect("start nothing with the old once the new are saved, before that is told", () => {
    const isTold = Deferred.makeUnsafe<void>();
    let follower: Effect.Effect<void> = Effect.void;
    return withFake(
      (runner) =>
        Effect.gen(function* () {
          const connections = yield* ConnectionStore;
          const id = yield* add(makeFolder());
          runner.state.beforeLooking = () => {
            follower = Deferred.await(isTold);
            Effect.runFork(connections.clearSignIn(accountId, id, 0));
          };
          const call = yield* callEcho(caller("run-1"), id);
          yield* Deferred.succeed(isTold, undefined);
          assert.isFalse(call.ok);
          assert.lengthOf(runner.starts(), 0);
        }),
      storeFollowedBy(() => follower),
    );
  });
});

const withReal = <A, E>(
  body: (world: {
    readonly crash: () => void;
    readonly shutdown: Effect.Effect<void>;
    readonly pids: Array<number>;
  }) => Effect.Effect<A, E, LocalServers | ConnectionStore>,
) =>
  Effect.suspend(() => {
    const pids: Array<number> = [];
    const runner = makePairedRunnerFactory({
      onRunnerFrame: ({ payload }) => {
        if (payload["_tag"] === "ChildRegistered") pids.push(payload.pid);
      },
    });
    return withReadySupervisor(
      makeTempDir(),
      { spawnRunner: runner.factory, pgidKillGraceMillis: 100, baseBackoffMillis: 1 },
      ({ supervisor }) =>
        body({
          crash: runner.crashCurrent,
          shutdown: supervisor.shutdown(500),
          pids,
        }).pipe(
          Effect.provide(
            LocalServers.layer.pipe(
              Layer.provideMerge(store),
              Layer.provide([
                Layer.succeed(LocalServerRunner, localServerRunnerOf(supervisor)),
                Layer.succeed(
                  LocalServerAccess,
                  LocalServerAccess.of({ mayRun: () => Effect.succeed(true) }),
                ),
                clients,
              ]),
            ),
          ),
        ),
    );
  });
const addReal = (mode = "") =>
  Effect.suspend(() => {
    const folder = makeFolder();
    return add(folder, quickServer(folder, mode));
  });
const allGone = (pids: ReadonlyArray<number>) =>
  Effect.promise(() => waitFor(() => !pids.some(isAlive)));

describe("with a real runner and real processes", () => {
  it.live("checks one and leaves nothing behind", () =>
    withReal(({ pids }) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const id = yield* addReal();
        const tools = yield* servers.check({ ...scope, projectId: "project" }, id);
        assert.deepStrictEqual(
          tools.map(({ name }) => name),
          ["echo"],
        );
        assert.lengthOf(pids, 1);
        yield* allGone(pids);
      }),
    ),
  );

  it.live("ends the group of a stubborn one on a disconnect", () =>
    withReal(({ pids }) =>
      Effect.gen(function* () {
        const id = yield* addReal("stubborn");
        assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
        yield* (yield* ConnectionStore).remove(accountId, id);
        yield* allGone(pids);
      }),
    ),
  );

  it.live("outlives neither a runner that crashed nor the app, and starts again after", () =>
    withReal(({ crash, shutdown, pids }) =>
      Effect.gen(function* () {
        const servers = yield* LocalServers;
        const id = yield* addReal("stubborn");
        yield* callEcho(caller("run-1"), id);
        const lost = servers.portFor(caller("run-1"), id).callTool("wait", {}, signal);
        yield* callEcho(caller("run-1"), id);
        crash();
        assert.strictEqual(errorOf(yield* Effect.promise(() => lost)), "outcome_unknown");
        yield* allGone(pids);
        assert.isTrue((yield* callEcho(caller("run-1"), id)).ok);
        assert.lengthOf(pids, 2);
        yield* shutdown;
        assert.isFalse(pids.some(isAlive));
      }),
    ),
  );
});
