import { assert, describe, it } from "@effect/vitest";
import { ConnectionView } from "@zeke/shared";
import { Deferred, Effect, Fiber, Layer, Queue, Schema, Stream } from "effect";
import type {
  ConnectionEncoded,
  ConnectionsAnswer,
  ConnectionSuggestions,
} from "../src/connectionsIpc.ts";
import { summaryOf } from "../src/connectionSummary.ts";
import { IpcChannel } from "../src/ipc.ts";
import type { LocalServerDetails, LocalServerReviewed } from "../src/localServersIpc.ts";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ConnectionsCalls,
  type ConnectionsIpcHandlers,
  connectionsNotices,
} from "../src/main/connections/connectionsIpcHandlers.ts";
import {
  type ConnectionsEvent,
  ConnectionsFailure,
  ConnectionsListener,
  ConnectionsService,
} from "../src/main/connections/ConnectionsService.ts";
import { ConnectionSuggester } from "../src/main/connections/suggestions/ConnectionSuggester.ts";
import { ada, grace, makeWorld, sealForTest, settle, waitForView } from "./accountsFakes.ts";
import { answered, fakeConnection, fingerprintOf, linearApp } from "./fakeConnections.ts";
import { makeWorkspacesWorld, waitForWorkspaces, workspacesLayer } from "./workspacesFakes.ts";

/** The window's calls for connections, as the main process checks and answers them. */

const attemptId = "33333333-3333-4333-8333-333333333333";
const decodeView = Schema.decodeSync(ConnectionView);

const refusedReview: LocalServerReviewed = {
  kind: "refused",
  refusal: { reason: "shell", program: "bash" },
};
const localDetails: LocalServerDetails = {
  draft: { name: "Tokens", commandLine: "node t.mjs", folder: "~/tools", environmentNames: [] },
  values: [],
  isStarting: false,
  hasListed: true,
  trouble: null,
  untrusted: null,
  hasScript: true,
};

interface Answers {
  readonly connection?: ConnectionEncoded;
  /** Why each call that can fail does. */
  readonly failure?: ConnectionsFailure["reason"];
  readonly isEnabled?: boolean;
  /** How a start goes, for one that takes its time or fails alone. */
  readonly start?: (attemptId: string) => Effect.Effect<void, ConnectionsFailure>;
  readonly suggest?: () => Effect.Effect<ConnectionSuggestions | null>;
}

/** Ada with two workspaces, the first selected, and a service that notes what it is asked. */
const setUp = ({
  connection = fakeConnection(),
  failure,
  isEnabled = true,
  start = () => Effect.void,
  suggest = () => Effect.succeed(null),
}: Answers = {}) => {
  const world = makeWorld();
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(world.server.addSession(ada)) }],
  });
  const first = world.server.addWorkspace("Fernhill Labs", [[ada, "owner"]]);
  const second = world.server.addWorkspace("Marlow Studio", [[ada, "member"]]);
  const asked: Array<{ call: string; args: ReadonlyArray<unknown> }> = [];
  const told: Array<ConnectionsEvent> = [];
  const view = decodeView(connection);
  const doing =
    <Value>(call: string, value: Value) =>
    (...args: ReadonlyArray<unknown>) =>
      Effect.suspend(() => {
        asked.push({ call, args });
        return failure === undefined
          ? Effect.succeed(value)
          : Effect.fail(new ConnectionsFailure({ reason: failure }));
      });
  const layer = (events: Stream.Stream<ConnectionsEvent>) =>
    ConnectionsCalls.layer.pipe(
      Layer.provide([
        Layer.succeed(
          ConnectionsService,
          ConnectionsService.of({
            isEnabled: Effect.succeed(isEnabled),
            directory: Effect.succeed([linearApp, { ...linearApp, appId: "new" }]),
            list: doing("list", [view]),
            read: (...args) =>
              Effect.sync(() => {
                asked.push({ call: "read", args });
                return view;
              }),
            startConnecting: (...args) =>
              doing("startConnecting", undefined)(...args).pipe(Effect.andThen(start(args[1]))),
            openConnectingPage: doing("openConnectingPage", undefined),
            cancelConnecting: (...args) =>
              Effect.sync(() => void asked.push({ call: "cancelConnecting", args })),
            addLinkedApp: doing("addLinkedApp", view),
            setRule: doing("setRule", view),
            setWorkspaces: doing("setWorkspaces", view),
            setOnInNewThreads: doing("setOnInNewThreads", view),
            setStillAsksInFullAccess: doing("setStillAsksInFullAccess", view),
            tryAgain: doing("tryAgain", view),
            disconnect: doing("disconnect", undefined),
            storage: () => Effect.succeed("kept"),
            readActivity: doing("readActivity", { entries: [], next: null }),
            clearActivity: doing("clearActivity", undefined),
            projects: doing("projects", [{ projectId: "project", name: "Checkout" }]),
            setProjects: doing("setProjects", view),
            local: {
              chooseFolder: doing("chooseFolder", "~/projects"),
              findValues: doing("findValues", []),
              review: doing("review", refusedReview),
              trust: doing("trust", { kind: "trusted" as const, connection: view }),
              read: doing("readLocal", localDetails),
              stopStart: doing("stopStart", undefined),
              showScript: doing("showScript", undefined),
            },
            imports: {
              review: doing("reviewSetups", { candidates: [], problems: [] }),
              bringIn: doing("bringIn", []),
              ownCopies: doing("ownCopies", []),
              showFile: doing("showFile", undefined),
            },
            events,
          }),
        ),
        Layer.succeed(
          ConnectionSuggester,
          ConnectionSuggester.of({
            suggest: (...args) =>
              Effect.suspend(() => {
                asked.push({ call: "suggest", args });
                return suggest();
              }),
          }),
        ),
        Layer.succeed(
          ConnectionsListener,
          ConnectionsListener.of({ notify: (event) => Effect.sync(() => void told.push(event)) }),
        ),
      ]),
      Layer.provideMerge(workspacesLayer(world, makeWorkspacesWorld())),
    );
  return { world, first, second, asked, told, layer, connection };
};

type Setup = ReturnType<typeof setUp>;

const run = <A, E>(
  { layer }: Setup,
  use: (calls: ConnectionsIpcHandlers) => Effect.Effect<A, E, Accounts | Workspaces>,
  events: Stream.Stream<ConnectionsEvent> = Stream.empty,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    return yield* use(yield* ConnectionsCalls);
  }).pipe(Effect.provide(layer(events)));

const seen = { name: "list_issues", fingerprint: fingerprintOf(1) };

const tokens = {
  name: "Tokens",
  commandLine: "node tokens.mjs",
  folder: "~/tools",
  environmentNames: ["API_KEY"],
  projectIds: ["project"],
};

/** Every call, as the window makes it. */
const everyCall = (named: { accountId: string; workspaceId: string }) => {
  const connectionId = "connection-linear";
  return [
    [IpcChannel.getConnections, named],
    [
      IpcChannel.startConnecting,
      { ...named, attemptId, target: { kind: "app", appId: "linear", access: "all" } },
    ],
    [IpcChannel.openConnectingPage, { ...named, attemptId }],
    [IpcChannel.cancelConnecting, { ...named, attemptId }],
    [
      IpcChannel.addLinkedApp,
      { ...named, attemptId, choice: { name: "Rota", tools: [{ ...seen, rule: "ask" }] } },
    ],
    [
      IpcChannel.setConnectionRule,
      { ...named, connectionId, change: { kind: "tool", tool: seen, rule: "block" } },
    ],
    [IpcChannel.readConnection, { ...named, connectionId }],
    [
      IpcChannel.setConnectionWorkspaces,
      { ...named, connectionId, workspaceIds: [named.workspaceId] },
    ],
    [IpcChannel.setConnectionOnInNewThreads, { ...named, connectionId, isOn: false }],
    [IpcChannel.setConnectionStillAsks, { ...named, connectionId, isOn: true }],
    [IpcChannel.tryConnectionAgain, { ...named, connectionId }],
    [IpcChannel.disconnectConnection, { ...named, connectionId }],
    [IpcChannel.readConnectionActivity, { ...named, connectionId, before: null }],
    [IpcChannel.clearConnectionActivity, { ...named, connectionId }],
    [IpcChannel.getConnectionProjects, named],
    [IpcChannel.setConnectionProjects, { ...named, connectionId, projectIds: ["project"] }],
    [IpcChannel.findLocalValues, { ...named, connectionId: null, names: ["API_KEY"] }],
    [IpcChannel.reviewLocalServer, { ...named, toReview: { ...tokens, kind: "new" } }],
    [IpcChannel.trustLocalServer, { ...named, reviewId: attemptId, values: { API_KEY: "x" } }],
    [IpcChannel.readLocalServer, { ...named, connectionId }],
    [IpcChannel.stopLocalServerStart, { ...named, connectionId }],
    [IpcChannel.showLocalScript, { ...named, connectionId }],
    [IpcChannel.reviewAgentSetups, named],
    [IpcChannel.bringInFromAgents, { ...named, candidateIds: ["found"] }],
    [
      IpcChannel.findOwnCopies,
      { ...named, place: { kind: "thread", provider: "codex", chatId: "chat" } },
    ],
    [IpcChannel.showAgentSetup, { ...named, file: "~/.claude.json" }],
    [IpcChannel.getConnectionSuggestions, named],
  ] as const;
};

const ask = (
  handler: (input: unknown) => Effect.Effect<ConnectionsAnswer<unknown>>,
  input: unknown,
) => handler(input);

const answersTo = (setup: Setup, named: { accountId: string; workspaceId: string }) =>
  run(setup, (calls) =>
    Effect.forEach(everyCall(named), ([channel, input]) => ask(calls[channel], input)),
  );

describe("Connections in the main process", () => {
  it.effect("act for the account and workspace on screen", () =>
    Effect.gen(function* () {
      const setup = setUp();
      const scope = { accountId: ada.id, workspaceId: setup.first };
      const answers = yield* answersTo(setup, scope);
      assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        answers.map(() => "done"),
      );
      assert.deepStrictEqual(
        answers[0],
        answered({
          connections: [summaryOf(setup.connection)],
          apps: [linearApp, { ...linearApp, appId: "new" }],
          storage: "kept",
        }),
      );
      // Suggesting asks for the connections first.
      assert.strictEqual(setup.asked.length, everyCall(scope).length + 1);
      for (const { args } of setup.asked) {
        assert.deepStrictEqual(args[0], scope);
      }
    }),
  );

  it.effect("suggest only apps that are not connected", () =>
    Effect.gen(function* () {
      const setup = setUp();
      const scope = { accountId: ada.id, workspaceId: setup.first };
      yield* run(setup, (calls) => calls[IpcChannel.getConnectionSuggestions](scope));
      assert.deepStrictEqual(setup.asked.at(-1), {
        call: "suggest",
        args: [scope, [{ ...linearApp, appId: "new" }]],
      });
    }),
  );

  it.effect.each(["another workspace", "signed out"])(
    "suggest nothing once the person is elsewhere: %s",
    (where) =>
      Effect.gen(function* () {
        const looking = yield* Deferred.make<void>();
        const found = yield* Deferred.make<ConnectionSuggestions>();
        const setup = setUp({
          suggest: () =>
            Effect.andThen(Deferred.succeed(looking, undefined), Deferred.await(found)),
        });
        const answer = yield* run(setup, (calls) =>
          Effect.gen(function* () {
            const asking = yield* Effect.forkChild(
              calls[IpcChannel.getConnectionSuggestions]({
                accountId: ada.id,
                workspaceId: setup.first,
              }),
            );
            yield* Deferred.await(looking);
            if (where === "signed out") {
              yield* (yield* Accounts).signOut(ada.id);
            } else {
              yield* (yield* Workspaces).select(ada.id, setup.second);
            }
            yield* Deferred.succeed(found, {
              projectId: "project",
              apps: [{ appId: "new", reason: { kind: "package" } }],
            });
            return yield* Fiber.join(asking);
          }),
        );
        assert.deepStrictEqual(answer, {
          status: "error",
          message: connectionsNotices.elsewhere,
        });
      }),
  );

  it.effect("do nothing for another workspace or another account", () =>
    Effect.gen(function* () {
      const setup = setUp();
      for (const named of [
        { accountId: ada.id, workspaceId: setup.second },
        { accountId: grace.id, workspaceId: setup.first },
      ]) {
        const answers = yield* answersTo(setup, named);
        // Ending an attempt is no more than that, wherever the person is; here there is none.
        const [cancelled] = answers.splice(3, 1);
        assert.deepStrictEqual(cancelled, answered(null));
        for (const answer of answers) {
          assert.deepStrictEqual(answer, {
            status: "error",
            message: connectionsNotices.elsewhere,
          });
        }
      }
      assert.deepStrictEqual(setup.asked, []);
    }),
  );

  it.effect("do nothing once the account is signed out", () =>
    Effect.gen(function* () {
      const setup = setUp();
      const answer = yield* run(setup, (calls) =>
        Effect.gen(function* () {
          yield* (yield* Accounts).signOut(ada.id);
          return yield* calls[IpcChannel.getConnections]({
            accountId: ada.id,
            workspaceId: setup.first,
          });
        }),
      );
      assert.strictEqual(answer.status, "error");
      assert.deepStrictEqual(setup.asked, []);
    }),
  );

  it.effect.each(["another workspace", "signed out"])(
    "end the attempt when the window cancels it from elsewhere: %s",
    (where) =>
      Effect.gen(function* () {
        const setup = setUp();
        const scope = { accountId: ada.id, workspaceId: setup.first };
        const target = { kind: "app", appId: "linear", access: "all" };
        const answer = yield* run(setup, (calls) =>
          Effect.gen(function* () {
            yield* calls[IpcChannel.startConnecting]({ ...scope, attemptId, target });
            if (where === "signed out") {
              yield* (yield* Accounts).signOut(ada.id);
            } else {
              yield* (yield* Workspaces).select(ada.id, setup.second);
            }
            return yield* calls[IpcChannel.cancelConnecting]({ ...scope, attemptId });
          }),
        );
        assert.deepStrictEqual(answer, answered(null));
        assert.deepStrictEqual(setup.asked.at(-1), {
          call: "cancelConnecting",
          args: [scope, attemptId],
        });
      }),
  );

  it.effect("end an attempt also while a later one is starting, and after that one failed", () =>
    Effect.gen(function* () {
      const [first, second, third] = ["1", "2", "3"].map((digit) =>
        attemptId.replaceAll("3", digit),
      );
      const secondEnds = yield* Deferred.make<void, ConnectionsFailure>();
      const thirdEnds = yield* Deferred.make<void, ConnectionsFailure>();
      const setup = setUp({
        start: (id) =>
          id === first ? Effect.void : Deferred.await(id === second ? secondEnds : thirdEnds),
      });
      const scope = { accountId: ada.id, workspaceId: setup.first };
      const target = { kind: "app", appId: "linear", access: "all" };
      const cancelled = () =>
        setup.asked.flatMap(({ call, args }) => (call === "cancelConnecting" ? [args[1]] : []));
      yield* run(setup, (calls) => {
        const start = (id: string | undefined) =>
          calls[IpcChannel.startConnecting]({ ...scope, attemptId: id, target });
        const cancel = (id: string | undefined) =>
          calls[IpcChannel.cancelConnecting]({ ...scope, attemptId: id });
        return Effect.gen(function* () {
          yield* start(first);
          const failing = yield* Effect.forkChild(start(second));
          const starting = yield* Effect.forkChild(start(third));
          yield* settle;
          yield* cancel(third);
          yield* cancel(first);
          assert.deepStrictEqual(cancelled(), [third, first]);
          yield* Deferred.fail(secondEnds, new ConnectionsFailure({ reason: "limit" }));
          assert.strictEqual((yield* Fiber.join(failing)).status, "error");
          yield* cancel(first);
          assert.deepStrictEqual(cancelled(), [third, first, first]);
          yield* Deferred.succeed(thirdEnds, undefined);
          yield* Fiber.join(starting);
          // What the first one saved may not have been heard of yet.
          yield* cancel(first);
          yield* cancel(second);
          assert.deepStrictEqual(cancelled(), [third, first, first, first]);
        });
      });
    }),
  );

  it.effect("say that connections are off, and ask nothing, while they are", () =>
    Effect.gen(function* () {
      const setup = setUp({ isEnabled: false });
      for (const answer of yield* answersTo(setup, {
        accountId: ada.id,
        workspaceId: setup.first,
      })) {
        assert.deepStrictEqual(answer, { status: "off" });
      }
      assert.deepStrictEqual(setup.asked, []);
    }),
  );

  it.effect("refuse a request that is not one, and a link that is not https", () =>
    Effect.gen(function* () {
      const setup = setUp();
      const named = { accountId: ada.id, workspaceId: setup.first };
      const statuses = yield* run(setup, (calls) =>
        Effect.all([
          calls[IpcChannel.getConnections](undefined),
          calls[IpcChannel.bringInFromAgents]({ ...named, candidateIds: [] }),
          calls[IpcChannel.findOwnCopies]({
            ...named,
            place: { kind: "new_thread", provider: "another", projectId: null, codebaseId: null },
          }),
          calls[IpcChannel.showAgentSetup]({ ...named, file: 1 }),
          calls[IpcChannel.startConnecting]({ ...named, attemptId: "1", target: {} }),
          calls[IpcChannel.setConnectionRule]({
            ...named,
            connectionId: "connection-linear",
            change: { kind: "tool", tool: seen, rule: "always" },
          }),
          ...["http://rota.fernhill.example", "file:///etc/hosts", "rota"].map((url) =>
            calls[IpcChannel.startConnecting]({
              ...named,
              attemptId,
              target: { kind: "link", url },
            }),
          ),
        ]),
      );
      assert.deepStrictEqual(
        statuses.map((answer) => answer.status),
        statuses.map(() => "error"),
      );
      assert.deepStrictEqual(setup.asked, []);
    }),
  );

  it.effect("take a link, a tool and an app only as the shared contract does", () =>
    Effect.gen(function* () {
      const setup = setUp();
      const named = { accountId: ada.id, workspaceId: setup.first };
      const change = (tool: object) => ({
        ...named,
        connectionId: "connection-linear",
        change: { kind: "tool", tool, rule: "allow" },
      });
      const start = (target: object) => ({ ...named, attemptId, target });
      const refused = yield* run(setup, (calls) =>
        Effect.gen(function* () {
          const answers = [
            yield* calls[IpcChannel.startConnecting](
              start({ kind: "link", url: "https://maya:pass@rota.fernhill.example/mcp" }),
            ),
            yield* calls[IpcChannel.startConnecting](
              start({ kind: "link", url: "https://rota.fernhill.example/mcp#part" }),
            ),
            yield* calls[IpcChannel.startConnecting](
              start({ kind: "app", appId: "", access: "all" }),
            ),
            yield* calls[IpcChannel.setConnectionRule](change({ ...seen, name: "" })),
            yield* calls[IpcChannel.setConnectionRule](change({ ...seen, name: "__proto__" })),
            yield* calls[IpcChannel.setConnectionRule](change({ ...seen, fingerprint: "1" })),
          ];
          assert.deepStrictEqual(setup.asked, []);
          yield* calls[IpcChannel.startConnecting](
            start({ kind: "link", url: "  https://rota.fernhill.example/mcp " }),
          );
          return answers;
        }),
      );
      assert.deepStrictEqual(
        refused.map((answer) => answer.status),
        refused.map(() => "error"),
      );
      assert.deepStrictEqual(setup.asked[0]?.args[2], {
        kind: "link",
        url: "https://rota.fernhill.example/mcp",
      });
    }),
  );

  it.effect("answer a choice made for another version of a tool with how it is now", () =>
    Effect.gen(function* () {
      const setup = setUp({ failure: "changed" });
      const named = { accountId: ada.id, workspaceId: setup.first };
      const [choice, added] = yield* run(setup, (calls) =>
        Effect.all([
          calls[IpcChannel.setConnectionRule]({
            ...named,
            connectionId: "connection-linear",
            change: { kind: "group", group: "read", rule: "allow", seen: [seen] },
          }),
          calls[IpcChannel.addLinkedApp]({
            ...named,
            attemptId,
            choice: { name: "Rota", tools: [] },
          }),
        ]),
      );
      assert.deepStrictEqual(choice, {
        status: "changed",
        message: connectionsNotices.changed,
        connection: setup.connection,
      });
      assert.deepStrictEqual(added, { status: "error", message: connectionsNotices.foundChanged });
    }),
  );

  it.effect("let a connection work only in workspaces that are the account's", () =>
    Effect.gen(function* () {
      const setup = setUp();
      const ofGrace = setup.world.server.addWorkspace("Difference Engine", [[grace, "owner"]]);
      const named = {
        accountId: ada.id,
        workspaceId: setup.first,
        connectionId: "connection-linear",
      };
      const answers = yield* run(setup, (calls) =>
        Effect.forEach([[setup.first, setup.second], [setup.first, ofGrace], []], (workspaceIds) =>
          calls[IpcChannel.setConnectionWorkspaces]({ ...named, workspaceIds }),
        ),
      );
      assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        ["done", "error", "error"],
      );
      assert.deepStrictEqual(
        setup.asked.map(({ args }) => args[2]),
        [[setup.first, setup.second]],
      );
    }),
  );

  it.effect("tell a connection that is gone from an attempt that is over", () =>
    Effect.gen(function* () {
      const setup = setUp({ failure: "gone" });
      const answers = yield* answersTo(setup, { accountId: ada.id, workspaceId: setup.first });
      assert.deepStrictEqual(answers[2], {
        status: "error",
        message: connectionsNotices.attemptOver,
      });
      assert.deepStrictEqual(answers[4], {
        status: "error",
        message: connectionsNotices.attemptOver,
      });
      assert.deepStrictEqual(answers[5], { status: "ended" });
    }),
  );

  it.effect("tell the window only what happens in the workspace on screen", () =>
    Effect.gen(function* () {
      const setup = setUp();
      const events = yield* Queue.unbounded<ConnectionsEvent>();
      const here = { accountId: ada.id, workspaceId: setup.first, kind: "changed" } as const;
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            yield* Queue.offer(events, { ...here, workspaceId: setup.second });
            yield* Queue.offer(events, { ...here, accountId: grace.id });
            yield* Queue.offer(events, here);
            for (let turn = 0; turn < 200 && setup.told.length === 0; turn += 1) {
              yield* settle;
            }
          }),
        Stream.fromQueue(events),
      );
      assert.deepStrictEqual(setup.told, [here]);
    }),
  );
});
