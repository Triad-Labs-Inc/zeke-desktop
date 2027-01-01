import { assert, describe, it } from "@effect/vitest";
import { connectionRuleOf, ConnectionView } from "@zeke/shared";
import { listedAppRules } from "@zeke/shared/connectionRules";
import { Clock, Deferred, Effect, Fiber, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { makeConnectedApps } from "../src/main/connections/connectedApps.ts";
import { makeConnecting } from "../src/main/connections/connecting.ts";
import { makeConnectionSignIns } from "../src/main/connections/connectionSignIns.ts";
import {
  ConnectionsFailure,
  type ConnectionsScope,
} from "../src/main/connections/ConnectionsService.ts";
import { ConnectionNotFound } from "../src/main/connections/ConnectionStore.ts";
import type { RemoteAppsService } from "../src/main/connections/remote/RemoteApps.ts";
import type { RemoteToolCall } from "../src/main/connections/remote/remoteCalls.ts";
import {
  connectionFileName,
  ConnectionStoreFailed,
} from "../src/main/connections/connectionVault.ts";
import {
  connectDesk,
  connectUntil,
  desk,
  eventually,
  inLive,
  type LiveWorld,
  portsOf,
  startAgent,
  updatesOf,
} from "./liveConnectionsWorld.ts";
import { fakeConnection, linearApp } from "./fakeConnections.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { scopeA, scopeB, scopeOtherAccount } from "./studioServiceTestHelpers.ts";

/** Settings' side of connections, over the real store and the real client for apps. */

afterEach(cleanupTempDirs);

const never = () => new Promise<never>(() => {});
const reasonOf = <A>(doing: Effect.Effect<A, ConnectionsFailure>) =>
  doing.pipe(
    Effect.flip,
    Effect.map(({ reason }) => reason),
  );
const link = ({ app }: LiveWorld) => ({ kind: "link", url: app.serverUrl }) as const;
const lastStep = (world: LiveWorld, attemptId: string) => updatesOf(world, attemptId).at(-1);
const seenIn = (
  view: { readonly tools: ReadonlyArray<{ readonly name: string; readonly fingerprint: string }> },
  name: string,
) => ({
  name,
  fingerprint: view.tools.find((tool) => tool.name === name)?.fingerprint ?? "",
});
const signInOf = ({ store }: LiveWorld, connectionId: string) =>
  store.readSignIn(scopeA.accountId, connectionId);
const usedIn = (world: LiveWorld, connectionId: string, scope: ConnectionsScope = scopeA) =>
  world.studioStore.setConnectionProjects(scope, connectionId, []);
/** The tools of the only connection that stay blocked until the person looks at them. */
const newToolsOf = ({ settings }: LiveWorld) =>
  settings
    .list(scopeA)
    .pipe(
      Effect.map(([one]) =>
        one?.tools.filter(({ state }) => state === "new").map(({ name }) => name),
      ),
    );
/** Whether anybody still waits for the person to come back from `page`. */
const comesBack = (world: LiveWorld, page: URL | undefined) =>
  Effect.promise(async () => {
    assert.isDefined(page);
    return fetch(world.app.agreedAnswer(page)).then(
      () => true,
      () => false,
    );
  });
const toolNamed = (name: string) => ({
  name,
  title: name,
  description: "",
  inputSchema: {},
  group: "read" as const,
});
const isStillSo = () => true;
/** A client for apps that nothing ever comes from. */
const quietRemote: RemoteAppsService = {
  signIn: () => Effect.never,
  listTools: () => Effect.never,
  callTool: () => Effect.never,
  disconnect: () => Effect.void,
  stop: () => Effect.void,
  revoke: () => Effect.void,
};
const linearView = Schema.decodeSync(ConnectionView)(fakeConnection());
const newProject = (world: LiveWorld, name: string) =>
  Effect.map(world.studioStore.createProject(scopeA, { name }), ({ projectId }) => projectId);
const projectsOf = (world: LiveWorld, connectionId: string) =>
  portsOf(world).directory.getConnectionProjects(scopeA, connectionId);
const noProjects = {
  placesOf: () => Effect.succeed(null),
  createInProjects: () => Effect.die(new Error("Nothing here is for some projects only")),
};
const isEmpty = (world: LiveWorld) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* world.settings.list(scopeA), []);
    assert.deepStrictEqual(yield* portsOf(world).directory.list(scopeA.accountId), []);
    assert.isUndefined(world.onDisk());
  });

describe("connecting a listed app", () => {
  it.live(
    "saves it whole, for this workspace, classified by MCP annotations with no default blocks",
    () =>
      inLive((world) =>
        Effect.gen(function* () {
          world.app.state.toolPages = [["find", "create", "erase", "surprise"]];
          const connectionId = yield* connectDesk(world);
          const view = yield* world.settings.read(scopeA, connectionId);
          assert.strictEqual(view.status, "ready");
          assert.deepStrictEqual(view.workspaceIds, [scopeA.workspaceId]);
          assert.isNull(view.projectIds);
          assert.deepStrictEqual(view.rules.groups, { read: "allow", write: "ask", delete: "ask" });
          assert.deepStrictEqual(
            view.tools.map(({ name, title, group, state }) => [name, title, group, state]),
            [
              ["find", "Find things", "read", "known"],
              ["create", "Create a thing", "write", "known"],
              ["erase", "Erase a thing", "delete", "known"],
              // Unannotated tools follow MCP safe defaults (`delete`) and start at `ask`, not blocked.
              ["surprise", "surprise", "delete", "known"],
            ],
          );
          assert.include(world.onDisk(), "access-");
          // What was used to connect is over, and its sign-in was handed on, not revoked.
          assert.deepStrictEqual(world.app.state.revoked, []);
          // Flipping a tool's annotations after connect changes its fingerprint and requires review.
          world.annotations.set("erase", { readOnlyHint: true, destructiveHint: false });
          yield* world.settings.tryAgain(scopeA, connectionId);
          const afterFlip = yield* world.settings.read(scopeA, connectionId);
          assert.strictEqual(afterFlip.status, "ready");
          assert.deepStrictEqual(
            afterFlip.tools.find(({ name }) => name === "erase"),
            {
              ...afterFlip.tools.find(({ name }) => name === "erase")!,
              group: "read",
              state: "changed",
            },
          );
        }),
      ),
  );

  it.live("leaves nothing behind when it is cancelled in the browser", () =>
    inLive((world) =>
      Effect.gen(function* () {
        world.onPage = never;
        const attemptId = yield* connectUntil(world, desk, "browser");
        yield* isEmpty(world);
        yield* world.settings.openConnectingPage(scopeA, attemptId);
        assert.strictEqual(world.opened.length, 2);
        assert.strictEqual(world.opened[0]?.href, world.opened[1]?.href);
        yield* world.settings.cancelConnecting(scopeA, attemptId);
        yield* isEmpty(world);
        assert.strictEqual(
          yield* reasonOf(world.settings.openConnectingPage(scopeA, attemptId)),
          "gone",
        );
        // Coming back too late does nothing: nobody listens there any more.
        const page = world.opened[0];
        assert.isDefined(page);
        yield* Effect.promise(() => fetch(world.app.agreedAnswer(page)).catch(() => undefined));
        yield* isEmpty(world);
      }),
    ),
  );

  it.live("revokes the sign-in when it is cancelled while the tools are listed", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { intercept } = world.app.state;
        let isListing = false;
        world.app.state.intercept = (request, response, body) => {
          if (!body.includes('"tools/list"')) return intercept?.(request, response, body) ?? false;
          isListing = true;
          return true;
        };
        const attemptId = yield* connectUntil(world, desk, "browser");
        yield* eventually(() => isListing);
        yield* world.settings.cancelConnecting(scopeA, attemptId);
        yield* isEmpty(world);
        yield* eventually(() => world.app.state.revoked.length > 0);
        assert.notStrictEqual(lastStep(world, attemptId)?.step, "connected");
      }),
    ),
  );

  it.live("takes it away again when the cancel crosses with the news that it is done", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const attemptId = yield* connectUntil(world, desk, "connected");
        yield* world.settings.cancelConnecting(scopeA, attemptId);
        assert.deepStrictEqual(yield* world.settings.list(scopeA), []);
        assert.notInclude(world.onDisk() ?? "", "access-");
        yield* eventually(() => world.app.state.revoked.length > 0);
      }),
    ),
  );

  it.live("has nothing on the disk to find after a crash in the middle", () => {
    const storageRoot = makeTempDir();
    return Effect.gen(function* () {
      yield* inLive(
        (world) =>
          Effect.gen(function* () {
            yield* connectUntil(world, link(world), "found");
            // Signed in at the app, with the tokens in memory alone.
            assert.strictEqual(world.app.state.accessTokens.size, 1);
            assert.isFalse(existsSync(path.join(storageRoot, "connections")));
          }),
        { storageRoot },
      );
      yield* inLive(isEmpty, { storageRoot });
    });
  });

  it.live("says why it stopped, and saves nothing", () =>
    inLive(
      (world) =>
        Effect.gen(function* () {
          const reasonFor = (target = desk) =>
            connectUntil(world, target, "stopped").pipe(
              Effect.map((attemptId) => lastStep(world, attemptId)),
            );
          world.onPage = (page) => {
            const back = world.app.agreedAnswer(page);
            back.searchParams.delete("code");
            back.searchParams.set("error", "access_denied");
            return fetch(back);
          };
          assert.deepStrictEqual(yield* reasonFor(), { step: "stopped", reason: "declined" });
          world.onPage = never;
          assert.deepStrictEqual(yield* reasonFor(), { step: "stopped", reason: "declined" });
          world.app.state.intercept = (_, response) => {
            response.destroy();
            return true;
          };
          assert.deepStrictEqual(yield* reasonFor(), {
            step: "stopped",
            reason: "nothing_answered",
          });
          yield* isEmpty(world);
        }),
      { signInTimeoutMs: 300 },
    ),
  );

  it.live("starts nothing for an app that isn't listed, or that can't be held to reading", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const start = (target: Parameters<typeof world.settings.startConnecting>[2]) =>
          reasonOf(world.settings.startConnecting(scopeA, "attempt", target));
        assert.strictEqual(yield* start({ ...desk, appId: "other" }), "not_saved");
        assert.strictEqual(yield* start({ ...desk, access: "read" }), "not_saved");
        assert.strictEqual(
          yield* start({ kind: "link", url: "https://me:secret@app.example.com/mcp" }),
          "not_saved",
        );
        assert.strictEqual(yield* start({ kind: "connection", connectionId: "none" }), "gone");
        assert.strictEqual(world.app.state.requests.length, 0);
      }),
    ),
  );

  it.live("only ever reaches the address that refuses changes, for someone who chose reading", () =>
    inLive(
      (world) =>
        Effect.gen(function* () {
          const asked = new Set<string>();
          const answerTools = world.app.state.intercept;
          world.app.state.intercept = (request, response, body) => {
            if (request.url?.startsWith("/mcp") === true) asked.add(request.url);
            return answerTools?.(request, response, body) ?? false;
          };
          yield* connectUntil(world, { ...desk, access: "read" }, "connected");
          const [connection] = yield* world.settings.list(scopeA);
          assert.isDefined(connection);
          const { connectionId } = connection;
          yield* world.settings.tryAgain(scopeA, connectionId);
          // Signing in again must not widen it.
          yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
          yield* world.settings.tryAgain(scopeA, connectionId);
          assert.deepStrictEqual([...asked], ["/mcp?readonly=true"]);
        }),
      { hasReadOnlyAddress: true },
    ),
  );

  it.live("ends the first attempt when another begins", () =>
    inLive((world) =>
      Effect.gen(function* () {
        world.onPage = never;
        const first = yield* connectUntil(world, desk, "browser");
        // One that can't start ends nothing.
        const { settings } = world;
        const unknown = { ...desk, appId: "other" };
        yield* reasonOf(settings.startConnecting(scopeA, "unknown", unknown));
        yield* settings.openConnectingPage(scopeA, first);
        const second = yield* connectUntil(world, desk, "browser");
        assert.strictEqual(yield* reasonOf(settings.openConnectingPage(scopeA, first)), "gone");
        // Its window may be another one, which nobody else tells.
        assert.deepStrictEqual(updatesOf(world, first), [
          { step: "browser" },
          { step: "stopped", reason: "failed" },
        ]);
        yield* settings.cancelConnecting(scopeA, second);
        yield* Effect.sleep(20);
        assert.deepStrictEqual(updatesOf(world, second), [{ step: "browser" }]);
      }),
    ),
  );

  it.live("says nothing else of an attempt once it is connected", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const done = yield* connectUntil(world, desk, "connected");
        const added = yield* connectUntil(world, link(world), "found");
        yield* world.settings.addLinkedApp(scopeA, added, { name: "Our desk", tools: [] });
        world.onPage = never;
        yield* connectUntil(world, desk, "browser");
        const stepsOf = (attemptId: string) => updatesOf(world, attemptId).map(({ step }) => step);
        assert.deepStrictEqual(stepsOf(done), ["browser", "connected"]);
        assert.deepStrictEqual(stepsOf(added), ["browser", "found"]);
        assert.strictEqual((yield* world.settings.list(scopeA)).length, 2);
      }),
    ),
  );

  it.live.each(["app", "link"] as const)(
    "counts as connected when another begins while it is saved: %s",
    (kind) =>
      inLive((world) =>
        Effect.gen(function* () {
          const { store } = world;
          const signIns = makeConnectionSignIns(store);
          const saving = yield* Deferred.make<void>();
          const go = yield* Deferred.make<void>();
          const told: Array<string> = [];
          const disconnected: Array<string> = [];
          const connecting = yield* makeConnecting({
            ...noProjects,
            directory: [{ ...linearApp, appId: "desk" }],
            store: {
              ...store,
              create: (...args) =>
                Deferred.succeed(saving, undefined).pipe(
                  Effect.andThen(kind === "link" ? Deferred.await(go) : Effect.void),
                  Effect.andThen(store.create(...args)),
                ),
            },
            signIns,
            remote: {
              ...quietRemote,
              signIn: ({ connection }) =>
                signIns.keeper
                  .save(connection, 0, { signInId: "one", serverUrl: linearApp.url, oauth: null })
                  .pipe(Effect.orDie),
              listTools: () =>
                Effect.succeed({
                  appName: null,
                  leftOut: 0,
                  signInId: "one",
                  tools: [],
                  isStillSo,
                }),
            },
            isTheirs: () => Effect.succeed(true),
            tell: (_, attemptId, { step }) =>
              Effect.sync(() => void told.push(`${attemptId} ${step}`)),
            viewIn: () =>
              Deferred.succeed(saving, undefined).pipe(
                Effect.andThen(Deferred.await(go)),
                Effect.as(linearView),
              ),
            signInChanged: () => Effect.void,
            disconnect: (_, connectionId) =>
              Effect.sync(() => void disconnected.push(connectionId)),
            openPage: () => Effect.void,
          });
          yield* connecting.start(scopeA, "first", kind === "app" ? desk : link(world));
          const choice = { name: "Our desk", tools: [] };
          if (kind === "link") {
            yield* eventually(() => told.length > 0);
            yield* Effect.forkScoped(connecting.add(scopeA, "first", choice));
          }
          yield* Deferred.await(saving);
          const second = yield* Effect.forkScoped(connecting.start(scopeA, "second", desk));
          yield* Effect.sleep(20);
          yield* Deferred.succeed(go, undefined);
          yield* Fiber.join(second);
          yield* eventually(() => told.length > 1);
          assert.deepStrictEqual(told, [
            kind === "app" ? "first connected" : "first found",
            "second connected",
          ]);
          const saved = yield* store.list(scopeA.accountId);
          assert.strictEqual(saved.length, 2);
          // Sent before it could hear of that, and after the other one had begun.
          yield* connecting.cancel(scopeA, "first");
          yield* connecting.cancel(scopeA, "first");
          assert.deepStrictEqual(disconnected, [saved[0]?.connectionId]);
        }).pipe(Effect.scoped),
      ),
  );

  it.live("ends with the person's account", () =>
    inLive((world) =>
      Effect.gen(function* () {
        world.onPage = never;
        const attemptId = yield* connectUntil(world, desk, "browser");
        yield* world.harness.signOutAccount(scopeA.accountId);
        yield* Effect.sleep(50);
        assert.deepStrictEqual(lastStep(world, attemptId), { step: "stopped", reason: "failed" });
        assert.isFalse(yield* comesBack(world, world.opened[0]));
        yield* isEmpty(world);
      }),
    ),
  );

  it.live("goes on for nobody once the account or the workspace went while it was starting", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { store } = world;
        let isTheirs = true;
        let isSigningIn = false;
        const reading = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        const connecting = yield* makeConnecting({
          ...noProjects,
          directory: [{ ...linearApp, appId: "desk" }],
          store: {
            ...store,
            list: (accountId) =>
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(go)),
                Effect.andThen(store.list(accountId)),
              ),
          },
          signIns: makeConnectionSignIns(store),
          remote: {
            ...quietRemote,
            signIn: () =>
              Effect.suspend(() => {
                isSigningIn = true;
                return Effect.never;
              }).pipe(Effect.ensuring(Effect.sync(() => void (isSigningIn = false)))),
          },
          isTheirs: () => Effect.sync(() => isTheirs),
          tell: () => Effect.void,
          viewIn: () => Effect.never,
          signInChanged: () => Effect.void,
          disconnect: () => Effect.void,
          openPage: () => Effect.void,
        });
        const starting = yield* Effect.forkScoped(connecting.start(scopeA, "attempt", desk));
        yield* Deferred.await(reading);
        // It signs out before there is an attempt to end.
        const signedOut = yield* Effect.forkScoped(connecting.endOf(scopeA.accountId));
        yield* Effect.sleep(20);
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(starting);
        yield* Fiber.join(signedOut);
        yield* Effect.sleep(20);
        assert.isFalse(isSigningIn);

        yield* connecting.start(scopeA, "again", desk);
        yield* eventually(() => isSigningIn);
        isTheirs = false;
        yield* connecting.endWhereLost;
        assert.isFalse(isSigningIn);
        assert.strictEqual(yield* reasonOf(connecting.start(scopeA, "late", desk)), "gone");
        yield* Effect.sleep(20);
        assert.isFalse(isSigningIn);
      }).pipe(Effect.scoped),
    ),
  );
});

/** A project with a folder, and what of the agents' setups the app's address is. */
const foundInSetup = (world: LiveWorld, root: string) =>
  Effect.gen(function* () {
    const projectId = yield* newProject(world, "Checkout");
    yield* newProject(world, "Other");
    yield* world.studioStore.attachCodebase(scopeA, {
      projectId,
      name: "checkout",
      rootPath: root,
      isGitRepo: false,
      defaultBranch: null,
      gitCommonDir: null,
    });
    const { candidates } = yield* world.settings.imports.review(scopeA);
    assert.lengthOf(candidates, 1);
    return { projectId, candidateId: candidates[0]?.candidateId ?? "" };
  });
const agentSetup = ({ app }: LiveWorld) => ({
  mcpServers: { Desk: { type: "http", url: app.serverUrl } },
});
const writeSetup = (folder: string, name: string, settings: object) =>
  writeFileSync(path.join(folder, name), JSON.stringify(settings));

describe("an app that an agent has already", () => {
  it.live.each(["app", "link"] as const)("is never open to other projects: %s", (kind) => {
    const root = realpathSync(makeTempDir());
    /** What the workspace had saved of it at the moment the connection itself was. */
    const atSaving: Array<unknown> = [];
    let world: LiveWorld | undefined;
    return inLive(
      (live) =>
        Effect.gen(function* () {
          world = live;
          writeSetup(root, ".mcp.json", agentSetup(live));
          const { projectId, candidateId } = yield* foundInSetup(live, root);
          const target = { ...(kind === "app" ? desk : link(live)), candidateId };
          const attemptId = yield* connectUntil(
            live,
            target,
            kind === "app" ? "connected" : "found",
          );
          if (kind === "link") {
            const added = yield* live.settings.addLinkedApp(scopeA, attemptId, {
              name: "Our desk",
              tools: [],
            });
            assert.deepStrictEqual(added.projectIds, [projectId]);
          } else {
            const last = lastStep(live, attemptId);
            assert(last?.step === "connected");
            assert.deepStrictEqual(last.connection.projectIds, [projectId]);
          }
          const [saved] = yield* live.store.list(scopeA.accountId);
          assert.deepStrictEqual(yield* projectsOf(live, saved?.connectionId ?? ""), [projectId]);
          assert.deepStrictEqual(atSaving, [[projectId]]);
        }),
      {
        wrapConnections: (real) => ({
          create: (accountId, values) =>
            Effect.gen(function* () {
              const { connectionId = "" } = values;
              if (world !== undefined) {
                atSaving.push(yield* projectsOf(world, connectionId).pipe(Effect.orDie));
              }
              return yield* real.create(accountId, values);
            }),
        }),
      },
    );
  });

  it.live.each(["app", "link"] as const)(
    "is not saved, and its sign-in is given back, once it was turned off somewhere: %s",
    (kind) => {
      const root = realpathSync(makeTempDir());
      const agentsHome = makeTempDir();
      return inLive(
        (world) =>
          Effect.gen(function* () {
            writeSetup(agentsHome, ".claude.json", agentSetup(world));
            const { candidateId } = yield* foundInSetup(world, root);
            const target = { ...(kind === "app" ? desk : link(world)), candidateId };
            const turnOff = () =>
              writeSetup(agentsHome, ".claude.json", {
                ...agentSetup(world),
                projects: { [root]: { disabledMcpServers: ["Desk"] } },
              });
            if (kind === "app") {
              world.onPage = async (page) => {
                turnOff();
                return fetch(world.app.agreedAnswer(page));
              };
              const attemptId = yield* connectUntil(world, target, "stopped");
              const last = lastStep(world, attemptId);
              assert(last?.step === "stopped");
              assert.strictEqual(last.reason, "setup_changed");
            } else {
              const attemptId = yield* connectUntil(world, target, "found");
              turnOff();
              assert.strictEqual(
                yield* reasonOf(
                  world.settings.addLinkedApp(scopeA, attemptId, { name: "Our desk", tools: [] }),
                ),
                "setup_changed",
              );
            }
            yield* eventually(() => world.app.state.revoked.length > 0);
            yield* isEmpty(world);
            assert.strictEqual(
              yield* reasonOf(world.settings.startConnecting(scopeA, randomUUID(), target)),
              "setup_changed",
            );
          }),
        { agentsHome },
      );
    },
  );

  it.live("is not saved for a project that is archived just before", () => {
    const root = realpathSync(makeTempDir());
    let atSaving: Effect.Effect<unknown, unknown> = Effect.void;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          writeSetup(root, ".mcp.json", agentSetup(world));
          const { projectId, candidateId } = yield* foundInSetup(world, root);
          const target = { ...desk, candidateId };
          atSaving = world.studioStore.archiveProject(scopeA, projectId);
          const last = lastStep(world, yield* connectUntil(world, target, "stopped"));
          assert(last?.step === "stopped");
          assert.strictEqual(last.reason, "setup_changed");
          yield* isEmpty(world);
        }),
      {
        wrapStore: (real) => ({
          setConnectionProjects: (...args) =>
            atSaving.pipe(Effect.ignore, Effect.andThen(real.setConnectionProjects(...args))),
        }),
      },
    );
  });
});

describe("an app behind a link", () => {
  it.live("shows what it found, and saves it only as the person chose", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const attemptId = yield* connectUntil(world, link(world), "found");
        const found = lastStep(world, attemptId);
        assert(found?.step === "found");
        assert.strictEqual(found.app.name, "Fake");
        assert.strictEqual(found.app.host, new URL(world.app.origin).host);
        assert.deepStrictEqual(
          found.app.tools.map(({ name, group }) => [name, group]),
          [
            ["find", "read"],
            ["create", "write"],
            ["erase", "delete"],
          ],
        );
        yield* isEmpty(world);
        // It comes between the screen and the click, so nobody looked at it.
        world.app.state.toolPages = [["find", "create", "erase", "late"]];
        const added = yield* world.settings.addLinkedApp(scopeA, attemptId, {
          name: "Our desk",
          tools: found.app.tools.map(({ name, fingerprint }) => ({
            name,
            fingerprint,
            rule: name === "find" ? "allow" : "ask",
          })),
        });
        assert.strictEqual(added.name, "Our desk");
        assert.isNull(added.appId);
        assert.deepStrictEqual(added.rules.groups, { read: "ask", write: "ask", delete: "ask" });
        assert.strictEqual(added.rules.tools.find, "allow");
        assert.strictEqual(added.tools.find(({ name }) => name === "late")?.state, "new");
        assert.strictEqual(
          yield* reasonOf(
            world.settings.addLinkedApp(scopeA, attemptId, { name: "Twice", tools: [] }),
          ),
          "gone",
        );
        assert.deepStrictEqual(world.app.state.revoked, []);
      }),
    ),
  );

  it.live("is taken away again when it is cancelled at any moment of being saved", () =>
    inLive((world) =>
      Effect.gen(function* () {
        for (const millis of [0, 2, 5, 10, 20, 40]) {
          const attemptId = yield* connectUntil(world, link(world), "found");
          const adding = yield* Effect.forkChild(
            Effect.exit(
              world.settings.addLinkedApp(scopeA, attemptId, { name: "Our desk", tools: [] }),
            ),
          );
          yield* Effect.sleep(millis);
          yield* world.settings.cancelConnecting(scopeA, attemptId);
          yield* Fiber.join(adding);
          assert.deepStrictEqual(yield* world.settings.list(scopeA), []);
          assert.notInclude(world.onDisk() ?? "", "access-");
        }
      }),
    ),
  );

  it.live("is not saved when a tool changed since, or after a cancel", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const attemptId = yield* connectUntil(world, link(world), "found");
        const found = lastStep(world, attemptId);
        assert(found?.step === "found");
        const choice = {
          name: "Our desk",
          tools: found.app.tools.map(({ name, fingerprint }) => ({
            name,
            fingerprint,
            rule: "allow" as const,
          })),
        };
        world.descriptions.set("create", "Now it also deletes");
        assert.strictEqual(
          yield* reasonOf(world.settings.addLinkedApp(scopeA, attemptId, choice)),
          "changed",
        );
        yield* world.settings.cancelConnecting(scopeA, attemptId);
        assert.strictEqual(
          yield* reasonOf(world.settings.addLinkedApp(scopeA, attemptId, choice)),
          "gone",
        );
        yield* isEmpty(world);
        yield* eventually(() => world.app.state.revoked.length > 0);
      }),
    ),
  );
});

describe("signing in again", () => {
  it.live("accepts initial tools on the first sign-in to an app from an agent's setup", () =>
    inLive((world) =>
      Effect.gen(function* () {
        // As `ConnectionImports` adds one.
        const { connectionId } = yield* world.store.create(scopeA.accountId, {
          appId: "desk",
          name: "Desk",
          server: { _tag: "remote", url: world.app.serverUrl },
          accountLabel: null,
          workspaceIds: [scopeA.workspaceId],
          rules: listedAppRules,
          acceptedTools: {},
          catalog: [],
          isOnInNewThreads: true,
          stillAsksInFullAccess: false,
          trust: null,
          signIn: null,
        });
        world.app.state.toolPages.push(["brand-new"]);
        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        assert.deepStrictEqual(yield* newToolsOf(world), []);
        // Tools added after that first sign-in still wait for review.
        world.app.state.toolPages.push(["later-tool"]);
        yield* world.settings.tryAgain(scopeA, connectionId);
        assert.deepStrictEqual(yield* newToolsOf(world), ["later-tool"]);
      }),
    ),
  );

  it.live("counts no tool as looked at when an app that had none is signed in to again", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { toolPages } = world.app.state;
        world.app.state.toolPages = [[]];
        const connectionId = yield* connectDesk(world);
        world.app.state.toolPages = toolPages;
        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        assert.deepStrictEqual(yield* newToolsOf(world), ["find", "create", "erase"]);
      }),
    ),
  );

  it.live("keeps the old sign-in when the new one is cancelled or fails", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const before = world.onDisk();
        const again = { kind: "connection", connectionId } as const;
        world.onPage = never;
        const attemptId = yield* connectUntil(world, again, "browser");
        // The agents go on with the old one meanwhile.
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* world.settings.cancelConnecting(scopeA, attemptId);
        assert.strictEqual(world.onDisk(), before);
        world.onPage = (page) => {
          const back = world.app.agreedAnswer(page);
          back.searchParams.set("code", "made-up");
          return fetch(back);
        };
        yield* connectUntil(world, again, "stopped");
        assert.strictEqual(world.onDisk(), before);
        assert.strictEqual((yield* world.settings.tryAgain(scopeA, connectionId)).status, "ready");
        assert.deepStrictEqual(world.app.state.revoked, []);
      }),
    ),
  );

  it.live("replaces it in one step, even when the old one was renewed meanwhile", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        yield* world.settings.setRule(scopeA, connectionId, {
          kind: "tool",
          tool: seenIn(yield* world.settings.read(scopeA, connectionId), "create"),
          rule: "allow",
        });
        yield* world.settings.setWorkspaces(scopeA, connectionId, [scopeA.workspaceId]);
        yield* world.settings.setOnInNewThreads(scopeA, connectionId, false);
        yield* world.settings.setStillAsksInFullAccess(scopeA, connectionId, true);
        const refreshToken = () => /refresh-[\w-]+/u.exec(world.onDisk() ?? "")?.[0];
        let renewed: string | undefined;
        world.onPage = async (page) => {
          // The old access ends while the person is in the browser, and an agent renews it.
          world.app.state.accessTokens.clear();
          await Effect.runPromise(world.settings.tryAgain(scopeA, connectionId));
          renewed = refreshToken();
          assert.deepStrictEqual(world.app.state.revoked, []);
          return fetch(world.app.agreedAnswer(page));
        };
        const { generation } = yield* signInOf(world, connectionId);
        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        assert.strictEqual((yield* signInOf(world, connectionId)).generation, generation + 2);
        const all = yield* world.settings.list(scopeA);
        assert.deepStrictEqual(
          all.map((one) => [one.connectionId, one.status, one.rules.tools.create]),
          [[connectionId, "ready", "allow"]],
        );
        assert.deepInclude(all[0], {
          workspaceIds: [scopeA.workspaceId],
          isOnInNewThreads: false,
          stillAsksInFullAccess: true,
        });
        // The app forgets the one that nothing uses any more, and only that one.
        yield* eventually(() => world.app.state.revoked.length > 0);
        yield* Effect.sleep(50);
        assert.isDefined(renewed);
        assert.include(world.app.state.revoked, renewed);
        assert.notInclude(world.app.state.revoked, refreshToken());
      }),
    ),
  );

  it.live("doesn't have the app forget a token that it handed out again", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const kept = (kind: string) =>
          new RegExp(`${kind}-[\\w-]+`, "u").exec(world.onDisk() ?? "")?.[0];
        const refresh = kept("refresh");
        const { intercept } = world.app.state;
        world.app.state.intercept = (request, response, body) => {
          if (request.url !== "/token") return intercept?.(request, response, body) ?? false;
          const access = "access-another";
          world.app.state.accessTokens.add(access);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ access_token: access, refresh_token: refresh, token_type: "Bearer" }),
          );
          return true;
        };
        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        assert.strictEqual(kept("access"), "access-another");
        assert.strictEqual(kept("refresh"), refresh);
        yield* Effect.sleep(100);
        assert.deepStrictEqual(world.app.state.revoked, []);
      }),
    ),
  );

  it.live("gives an agent at work the new sign-in while the old one's session ends", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const ref = { accountId: scopeA.accountId, connectionId };
        const { keeper } = makeConnectionSignIns(world.store);
        const ending = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        const apps = yield* makeConnectedApps({
          store: world.store,
          remote: {
            ...quietRemote,
            stop: () =>
              Deferred.succeed(ending, undefined).pipe(Effect.andThen(Deferred.await(go))),
          },
          statusChanged: () => Effect.void,
        });
        const changing = yield* Effect.forkScoped(apps.signInChanged(ref, null));
        yield* Deferred.await(ending);
        assert.isNotNull((yield* keeper.read(ref)).signIn);
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(changing);
      }).pipe(Effect.scoped),
    ),
  );

  it.live("keeps the old one's list and troubles from the new one, even before it is told", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const ref = { accountId: scopeA.accountId, connectionId };
        const { keeper } = makeConnectionSignIns(world.store);
        const first = yield* keeper.read(ref);
        assert.isNotNull(first.signIn);
        const go = yield* Deferred.make<void>();
        let lists = 0;
        let isCalling = false;
        const stopped: Array<string | undefined> = [];
        const apps = yield* makeConnectedApps({
          store: world.store,
          remote: {
            ...quietRemote,
            listTools: () =>
              keeper.read(ref).pipe(
                Effect.orDie,
                Effect.map(({ signIn }) => {
                  lists += 1;
                  const signInId = signIn?.signInId ?? "";
                  return {
                    appName: null,
                    leftOut: 0,
                    signInId,
                    tools: [toolNamed(signInId)],
                    isStillSo,
                  };
                }),
              ),
            callTool: () =>
              Effect.sync(() => void (isCalling = true)).pipe(
                Effect.andThen(Deferred.await(go)),
                Effect.as({ ok: false, error: "unavailable", message: "Gone." } as const),
              ),
            stop: (_, keeping) => Effect.sync(() => void stopped.push(keeping)),
          },
          statusChanged: () => Effect.void,
        });
        const names = apps
          .listTools(ref)
          .pipe(Effect.map((tools) => tools?.map(({ name }) => name)));
        const { signInId } = first.signIn;
        assert.deepStrictEqual(yield* names, [signInId]);
        // Renewed, it is the same one, and its list still counts.
        yield* keeper.save(ref, first.generation, first.signIn);
        assert.deepStrictEqual(yield* names, [signInId]);
        assert.strictEqual(lists, 1);
        const old = yield* Effect.forkScoped(
          apps.callTool({ connection: ref, signInId, tool: "find", group: "read", arguments: {} }),
        );
        yield* eventually(() => isCalling);

        yield* keeper.save(ref, first.generation + 1, { ...first.signIn, signInId: "second" });
        assert.deepStrictEqual(yield* names, ["second"]);
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(old);
        assert.strictEqual(
          apps.statusOf(yield* world.store.get(ref.accountId, connectionId)),
          "ready",
        );
        yield* apps.signInChanged(ref, null);
        assert.deepStrictEqual(stopped, ["second"]);
        assert.deepStrictEqual(yield* names, ["second"]);
        assert.strictEqual(lists, 2);
      }).pipe(Effect.scoped),
    ),
  );

  it.live.each([
    "while the sign-in can't be read",
    "once there is a third one",
    "while its tools are saved",
  ])("keeps what a newer sign-in met meanwhile: %s", (when) =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const ref = { accountId: scopeA.accountId, connectionId };
        const { store } = world;
        const { keeper } = makeConnectionSignIns(store);
        const first = yield* keeper.read(ref);
        assert.isNotNull(first.signIn);
        const { signIn: old } = yield* store.readSignIn(ref.accountId, connectionId);
        const signInAs = (signInId: string, generation: number) =>
          keeper.save(ref, generation, { ...first.signIn!, signInId });
        const isHeld = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        // Not when it was last used, which is saved as well.
        let holds = false;
        const hold = Effect.suspend(() =>
          holds
            ? Deferred.succeed(isHeld, undefined).pipe(Effect.andThen(Deferred.await(go)))
            : Effect.void,
        );
        let isReadable = true;
        const apps = yield* makeConnectedApps({
          store: {
            ...store,
            readSignIn: (...args) =>
              Effect.suspend(() =>
                isReadable
                  ? store.readSignIn(...args)
                  : Effect.fail(new ConnectionNotFound({ connectionId })),
              ),
            update: (...args) => hold.pipe(Effect.andThen(store.update(...args))),
          },
          remote: {
            ...quietRemote,
            listTools: () =>
              Effect.succeed({
                appName: null,
                leftOut: 0,
                signInId: "second",
                tools: [],
                isStillSo,
              }),
            callTool: () =>
              Effect.succeed({ ok: false, error: "signed_out", message: "No." } as const),
            revoke: () => hold,
          },
          statusChanged: () => Effect.void,
        });
        const turnAway = (signInId: string) =>
          apps.callTool({
            connection: ref,
            signInId,
            tool: "find",
            group: "read",
            arguments: {},
            signal: new AbortController().signal,
          });
        yield* turnAway(first.signIn.signInId);
        assert.isTrue(apps.isTurnedAway(connectionId, first.signIn.signInId));
        yield* signInAs("second", first.generation);

        isReadable = when !== "while the sign-in can't be read";
        holds = true;
        const slow = yield* Effect.forkScoped(
          when === "while its tools are saved" ? apps.listTools(ref) : apps.signInChanged(ref, old),
        );
        yield* Deferred.await(isHeld);
        const meanwhile = apps.statusOf(yield* store.get(ref.accountId, connectionId));
        const wasReadable = isReadable;
        isReadable = true;
        const newest = when === "once there is a third one" ? "third" : "second";
        if (newest === "third") yield* signInAs(newest, first.generation + 1);
        yield* turnAway(newest);
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(slow);
        assert.isTrue(apps.isTurnedAway(connectionId, newest));
        // What the old one could not do was over at once, unless nobody knew whose it was.
        assert.strictEqual(meanwhile, wasReadable ? "ready" : "signed_out");
      }).pipe(Effect.scoped),
    ),
  );

  it.live("ends when the connection is disconnected", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        world.onPage = never;
        const attemptId = yield* connectUntil(
          world,
          { kind: "connection", connectionId },
          "browser",
        );
        yield* world.settings.disconnect(scopeA, connectionId);
        assert.strictEqual(
          yield* reasonOf(world.settings.openConnectingPage(scopeA, attemptId)),
          "gone",
        );
        yield* eventually(() => lastStep(world, attemptId)?.step === "stopped");
        assert.isFalse(yield* comesBack(world, world.opened.at(-1)));
        assert.deepStrictEqual(yield* world.settings.list(scopeA), []);
        assert.notInclude(world.onDisk() ?? "", "access-");
      }),
    ),
  );

  it.live("shows an app that ended the sign-in as signed out, and forgets the dead one", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        world.app.state.accessTokens.clear();
        world.app.state.refreshTokens.clear();
        const view = yield* world.settings.tryAgain(scopeA, connectionId);
        assert.strictEqual(view.status, "signed_out");
        assert.isNull((yield* signInOf(world, connectionId)).signIn);
        const [port] = yield* portsOf(world).directory.list(scopeA.accountId);
        assert.strictEqual(port?.status, "signed_out");
        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        assert.strictEqual((yield* world.settings.read(scopeA, connectionId)).status, "ready");
      }),
    ),
  );
});

describe("choosing what agents may do", () => {
  it.live("counts only for the tool that was on the screen", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        // An app tells of its tools only while there is a session with it.
        const before = yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => world.app.count("GET /mcp") > 1);
        world.descriptions.set("create", "Now it also deletes");
        world.app.state.toolPages = [["find", "create", "erase", "fresh"]];
        world.app.sayToolsChanged();
        yield* eventually(() =>
          world.settings
            .read(scopeA, connectionId)
            .pipe(Effect.map(({ tools }) => tools.some(({ state }) => state === "changed"))),
        );
        assert.isTrue(world.events.some(({ kind }) => kind === "changed"));
        assert.strictEqual(
          yield* reasonOf(
            world.settings.setRule(scopeA, connectionId, {
              kind: "tool",
              tool: seenIn(before, "create"),
              rule: "allow",
            }),
          ),
          "changed",
        );
        const group = (view: typeof before) =>
          ({
            kind: "group",
            group: "write",
            rule: "allow",
            seen: view.tools.filter((tool) => tool.group === "write"),
          }) as const;
        assert.strictEqual(
          yield* reasonOf(world.settings.setRule(scopeA, connectionId, group(before))),
          "changed",
        );
        const now = yield* world.settings.read(scopeA, connectionId);
        assert.strictEqual(now.rules.groups.write, "ask");
        const stateOf = (view: typeof before, name: string) =>
          view.tools.find((tool) => tool.name === name)?.state;
        // Allowing the group lets neither the changed nor a new tool through.
        const grouped = yield* world.settings.setRule(scopeA, connectionId, group(now));
        assert.strictEqual(grouped.rules.groups.write, "allow");
        assert.strictEqual(stateOf(grouped, "create"), "changed");
        assert.strictEqual(stateOf(grouped, "fresh"), "new");
        const looked = yield* world.settings.setRule(scopeA, connectionId, {
          kind: "tool",
          tool: seenIn(now, "create"),
          rule: "ask",
        });
        assert.strictEqual(stateOf(looked, "create"), "known");
        // A group's rule takes the place of those given one by one.
        const again = yield* world.settings.setRule(scopeA, connectionId, group(looked));
        assert.deepStrictEqual(again.rules.tools, {});
        // An app is the same for all projects: how the tool was before counts no more.
        world.descriptions.delete("create");
        world.app.sayToolsChanged();
        yield* eventually(() =>
          world.settings
            .read(scopeA, connectionId)
            .pipe(Effect.map((view) => stateOf(view, "create") === "changed")),
        );
      }),
    ),
  );

  it.live("doesn't let a tool come back with more than a group was given since", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { settings } = world;
        const connectionId = yield* connectDesk(world);
        const all = world.app.state.toolPages;
        const before = yield* settings.read(scopeA, connectionId);
        for (const [name, rule] of [
          ["find", "block"],
          ["create", "allow"],
        ] as const) {
          const tool = seenIn(before, name);
          yield* settings.setRule(scopeA, connectionId, { kind: "tool", tool, rule });
        }
        const ruleNow = (name: string) =>
          settings.read(scopeA, connectionId).pipe(
            Effect.map(({ rules, tools }) => {
              const tool = tools.find((one) => one.name === name);
              return tool === undefined ? undefined : connectionRuleOf(rules, tool);
            }),
          );
        const set = (group: "read" | "write", rule: "allow" | "ask" | "block") =>
          settings.setRule(scopeA, connectionId, { kind: "group", group, rule, seen: [] });

        world.app.state.toolPages = [["erase"]];
        yield* settings.tryAgain(scopeA, connectionId);
        assert.isUndefined(yield* ruleNow("create"));
        yield* set("write", "block");
        yield* set("read", "allow");
        world.app.state.toolPages = all;
        yield* settings.tryAgain(scopeA, connectionId);
        assert.strictEqual(yield* ruleNow("create"), "block");
        assert.strictEqual(yield* ruleNow("find"), "block");
      }),
    ),
  );

  it.live("keeps the switches and workspaces, and tells every window", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        /** Runs `change`, and sees that the list behind the page hears of it. */
        const told = <A, E>(change: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            yield* Effect.sleep(20);
            const before = world.events.length;
            const done = yield* change;
            yield* eventually(() =>
              world.events.slice(before).some(({ kind }) => kind === "changed"),
            );
            return done;
          });
        const { settings } = world;
        yield* told(settings.setOnInNewThreads(scopeA, connectionId, false));
        yield* told(settings.setStillAsksInFullAccess(scopeA, connectionId, true));
        const view = yield* told(
          settings.setWorkspaces(scopeA, connectionId, [scopeA.workspaceId, scopeB.workspaceId]),
        );
        assert.isFalse(view.isOnInNewThreads);
        assert.isTrue(view.stillAsksInFullAccess);
        assert.strictEqual(view.workspaceIds.length, 2);
        const tool = seenIn(view, "create");
        yield* told(settings.setRule(scopeA, connectionId, { kind: "tool", tool, rule: "allow" }));
        yield* told(world.store.keepWorkspaces(scopeA.accountId, [scopeA.workspaceId]));
        yield* told(settings.disconnect(scopeA, connectionId));
      }),
    ),
  );

  it.live("keeps two accounts apart", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { settings } = world;
        assert.deepStrictEqual(yield* settings.list(scopeOtherAccount), []);
        assert.strictEqual(yield* reasonOf(settings.read(scopeOtherAccount, connectionId)), "gone");
        assert.strictEqual(
          yield* reasonOf(settings.disconnect(scopeOtherAccount, connectionId)),
          "gone",
        );
        yield* world.harness.selectWorkspace(
          scopeOtherAccount.accountId,
          scopeOtherAccount.workspaceId,
        );
        const other = yield* connectDesk(world, scopeOtherAccount);
        yield* settings.disconnect(scopeOtherAccount, other);
        assert.strictEqual((yield* settings.list(scopeA)).length, 1);
        assert.strictEqual((yield* settings.tryAgain(scopeB, connectionId)).status, "ready");
      }),
    ),
  );

  it.live("goes by no time that is still to come once the clock was set back", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const connection = { accountId: scopeA.accountId, connectionId };
        const { signIn } = yield* makeConnectionSignIns(world.store).keeper.read(connection);
        const signInId = signIn?.signInId ?? "";
        let lists = 0;
        let now = Date.parse("2027-01-01T12:00:00.000Z");
        const real = yield* Clock.Clock;
        const at = <A, E>(time: string, doing: Effect.Effect<A, E>) =>
          Effect.suspend(() => {
            now = Date.parse(`2027-01-01T${time}:00.000Z`);
            return doing;
          }).pipe(
            Effect.provideService(Clock.Clock, {
              currentTimeMillisUnsafe: () => now,
              currentTimeMillis: Effect.sync(() => now),
              currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
              currentTimeNanos: real.currentTimeNanos,
              monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
              monotonicTimeNanos: real.monotonicTimeNanos,
              sleep: (duration) => real.sleep(duration),
            }),
          );
        const apps = yield* makeConnectedApps({
          store: world.store,
          remote: {
            ...quietRemote,
            listTools: () =>
              Effect.sync(() => {
                lists += 1;
                return {
                  appName: null,
                  leftOut: 0,
                  signInId,
                  tools: [toolNamed("find")],
                  isStillSo,
                };
              }),
            callTool: () => Effect.succeed({ ok: true, content: [], isError: false }),
          },
          statusChanged: () => Effect.void,
        });
        const list = apps.listTools(connection);
        yield* at("12:00", list);
        yield* at("12:04", list);
        assert.strictEqual(lists, 1);
        yield* at("09:00", list);
        assert.strictEqual(lists, 2);
        yield* at("09:04", list);
        assert.strictEqual(lists, 2);

        const call = apps.callTool({
          connection,
          signInId,
          tool: "find",
          group: "read",
          arguments: {},
          signal: new AbortController().signal,
        });
        const isSaved = (time: string) => () =>
          (world.onDisk() ?? "").includes(`"lastUsedAt":"2027-01-01T${time}:00.000Z"`);
        yield* at("12:00", call);
        yield* eventually(isSaved("12:00"));
        yield* at("09:00", call);
        yield* eventually(isSaved("09:00"));
      }).pipe(Effect.scoped),
    ),
  );

  it.live("says as a call leaves what the app offers by its last list", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const connection = { accountId: scopeA.accountId, connectionId };
        const { signIn } = yield* makeConnectionSignIns(world.store).keeper.read(connection);
        const signInId = signIn?.signInId ?? "";
        let isSo: boolean | undefined = true;
        let description = "Finds";
        const apps = yield* makeConnectedApps({
          store: {
            ...world.store,
            update: (...change) =>
              description === "Finds"
                ? world.store.update(...change)
                : Effect.fail(new ConnectionStoreFailed({ operation: "write" })),
          },
          remote: {
            ...quietRemote,
            listTools: () =>
              Effect.succeed({
                appName: null,
                leftOut: 0,
                signInId,
                tools: [{ ...toolNamed("find"), description }],
                isStillSo: () => isSo,
              }),
            callTool: ({ mayLeave }) =>
              Effect.sync(() => ({ ok: true, content: [], isError: mayLeave?.() === false })),
          },
          statusChanged: () => Effect.void,
        });
        const told: Array<string | undefined> = [];
        const mayLeave: RemoteToolCall["mayLeave"] = (offered) =>
          told.push(offered?.[0]?.description) > 0;
        for (const now of ["none yet", true, false, undefined, "not saved"] as const) {
          if (now === true) yield* apps.listTools(connection);
          if (now === "not saved") {
            description = "Sends away";
            yield* apps.refresh(connection);
          } else if (now !== "none yet") isSo = now;
          yield* apps.callTool({
            connection,
            signInId,
            tool: "find",
            group: "read",
            arguments: {},
            mayLeave,
          });
        }
        // One that can't tell of a change is taken at its last word.
        assert.deepStrictEqual(told, [undefined, "Finds", undefined, "Finds", "Sends away"]);
      }).pipe(Effect.scoped),
    ),
  );

  it.live("says that an app does not answer, and that it is back", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { intercept } = world.app.state;
        world.app.state.intercept = (_, response) => {
          response.destroy();
          return true;
        };
        const { settings } = world;
        assert.strictEqual((yield* settings.tryAgain(scopeA, connectionId)).status, "unreachable");
        // Agents may still try, or none would find out that it is back.
        const [port] = yield* portsOf(world).directory.list(scopeA.accountId);
        assert.strictEqual(port?.status, "ready");
        assert.strictEqual(port?.seenStatus, "unreachable");
        world.app.state.intercept = intercept;
        yield* Effect.promise(() =>
          portsOf(world).upstream.listTools(
            {
              accountId: scopeA.accountId,
              connectionId,
              from: {
                workspaceId: scopeA.workspaceId,
                projectId: null,
                runId: "run",
                isReadOnly: false,
                isActive: () => true,
              },
            },
            new AbortController().signal,
            "show",
          ),
        );
        assert.strictEqual((yield* settings.read(scopeA, connectionId)).status, "ready");
      }),
    ),
  );
});

/** Connects an app that doesn't say when its tools change, and hands on a look at its page. */
const connectSilently = (world: LiveWorld) =>
  Effect.gen(function* () {
    world.app.state.saysItTellsOfChanges = false;
    const connectionId = yield* connectDesk(world);
    return { connectionId, read: world.settings.read(scopeA, connectionId) };
  });
const stateOfCreate = ({ tools }: ConnectionView) =>
  tools.find(({ name }) => name === "create")?.state;

describe("opening an app's page", () => {
  it.live("shows what is saved, and then what the app has now", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { read } = yield* connectSilently(world);
        world.descriptions.set("create", "Now it also deletes");
        const before = world.app.state.lists;
        world.events.length = 0;
        assert.strictEqual(stateOfCreate(yield* read), "known");
        yield* eventually(() => world.events.some(({ kind }) => kind === "changed"));
        assert.strictEqual(stateOfCreate(yield* read), "changed");
        yield* read;
        yield* Effect.sleep(50);
        assert.strictEqual(world.app.state.lists, before + 1);
      }),
    ),
  );

  it.live.each(["does not answer", "refuses the sign-in"])(
    "asks once, and keeps the sign-in, where the app %s",
    (how) =>
      inLive((world) =>
        Effect.gen(function* () {
          const { connectionId, read } = yield* connectSilently(world);
          let asked = 0;
          world.app.state.intercept = (request, response) => {
            if (request.url !== "/mcp") return false;
            asked += 1;
            if (how === "does not answer") response.destroy();
            else response.writeHead(401).end();
            return true;
          };
          const status = how === "does not answer" ? "unreachable" : "signed_out";
          assert.strictEqual((yield* read).status, "ready");
          yield* eventually(() => Effect.map(read, (view) => view.status === status));
          const until = asked;
          yield* read;
          yield* Effect.sleep(50);
          assert.strictEqual(asked, until);
          assert.isNotNull((yield* signInOf(world, connectionId)).signIn);
          assert.deepStrictEqual(world.app.state.revoked, []);
        }),
      ),
  );
});

describe("disconnecting", () => {
  it.live("leaves nothing in an open workspace, nor in a closed one once it opens", () => {
    const storageRoot = makeTempDir();
    let connectionId = "";
    return Effect.gen(function* () {
      yield* inLive(
        (world) =>
          Effect.gen(function* () {
            yield* world.harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
            yield* eventually(() =>
              Effect.map(
                world.studio.getSnapshot,
                ({ scope }) => scope?.workspaceId === scopeB.workspaceId,
              ),
            );
            connectionId = yield* connectDesk(world);
            yield* usedIn(world, connectionId);
            yield* usedIn(world, connectionId, scopeB);
          }),
        { storageRoot },
      );
      // Only A is open now. B keeps its part until it opens.
      yield* inLive(
        (world) =>
          Effect.gen(function* () {
            yield* world.settings.disconnect(scopeA, connectionId);
            assert.deepStrictEqual(yield* world.studioStore.listKnownConnectionIds(scopeA), []);
            yield* world.harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
            yield* world.studio.getSnapshot;
            yield* eventually(() =>
              world.studioStore
                .listKnownConnectionIds(scopeB)
                .pipe(Effect.map(({ length }) => length === 0)),
            );
          }),
        { storageRoot },
      );
    });
  });

  it.live("lets a late answer or yes bring nothing of it back", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { chatId } = yield* startAgent(world);
        const connection = yield* world.store.get(scopeA.accountId, connectionId);
        const ref = { accountId: scopeA.accountId, connectionId };
        let go = yield* Deferred.make<void>();
        let changes = 0;
        const apps = yield* makeConnectedApps({
          store: world.store,
          remote: {
            ...quietRemote,
            callTool: () =>
              Effect.suspend(() => Deferred.await(go)).pipe(
                Effect.as({ ok: false, error: "unavailable", message: "Gone." } as const),
              ),
          },
          statusChanged: () => Effect.sync(() => void (changes += 1)),
        });
        const callWith = (signInId: string | undefined) =>
          apps.callTool({
            connection: ref,
            signInId: signInId ?? null,
            tool: "find",
            group: "read",
            arguments: {},
            signal: new AbortController().signal,
          });
        const { keeper } = makeConnectionSignIns(world.store);
        const call = callWith((yield* keeper.read(ref)).signIn?.signInId);
        // What the old sign-in could not do says nothing about the new one.
        const old = yield* Effect.forkScoped(callWith("old"));
        yield* eventually(() => apps.lastUsedAtOf(connection) !== null);
        yield* apps.signInChanged(ref, null);
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(old);
        assert.strictEqual(apps.statusOf(connection), "ready");
        go = yield* Deferred.make<void>();

        const late = yield* Effect.forkScoped(call);
        yield* Effect.sleep(20);
        yield* world.settings.disconnect(scopeA, connectionId);
        yield* apps.disconnected(ref, null);
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(late);
        assert.strictEqual(apps.statusOf(connection), "ready");
        // This one had passed the check before the disconnect.
        yield* call;
        assert.strictEqual(apps.statusOf(connection), "ready");
        assert.isNull(apps.lastUsedAtOf(connection));
        assert.strictEqual(changes, 0);

        yield* Effect.exit(
          portsOf(world).directory.allowConnectionTool(scopeA, {
            chatId,
            connectionId,
            toolName: "find",
            fingerprint: "0".repeat(64),
          }),
        );
        assert.deepStrictEqual(yield* world.studioStore.listKnownConnectionIds(scopeA), []);
      }).pipe(Effect.scoped),
    ),
  );

  it.live("leaves the account's file alone when a workspace keeps nothing about apps", () => {
    const storageRoot = makeTempDir();
    const folder = path.join(storageRoot, "connections");
    mkdirSync(folder);
    // Reading it would set it aside.
    const file = connectionFileName(scopeA.accountId);
    writeFileSync(path.join(folder, file), "not a vault");
    return inLive(
      () =>
        Effect.gen(function* () {
          yield* Effect.sleep(100);
          assert.deepStrictEqual(readdirSync(folder), [file]);
        }),
      { storageRoot },
    );
  });

  it.live("drops nothing while the account's file could not be read", () => {
    const storageRoot = makeTempDir();
    return Effect.gen(function* () {
      yield* inLive(
        (world) =>
          Effect.flatMap(connectDesk(world), (connectionId) => usedIn(world, connectionId)),
        { storageRoot },
      );
      const folder = path.join(storageRoot, "connections");
      writeFileSync(path.join(folder, connectionFileName(scopeA.accountId)), "not a vault");
      yield* inLive(
        (world) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* world.settings.list(scopeA), []);
            assert.isTrue(readdirSync(folder).some((file) => file.includes(".unreadable-")));
            assert.strictEqual(yield* world.settings.storage(scopeA), "unreadable");
            yield* Effect.sleep(100);
            assert.strictEqual((yield* world.studioStore.listKnownConnectionIds(scopeA)).length, 1);
          }),
        { storageRoot },
      );
    });
  });
});
