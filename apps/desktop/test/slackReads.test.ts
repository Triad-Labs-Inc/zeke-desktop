import { assert, describe, it } from "@effect/vitest";
import {
  NotSignedIn,
  type SlackReadsChecked,
  type UnreadView,
  WorkspaceNotFound,
} from "@zeke/shared";
import {
  slackReadsFocusSpacingSeconds,
  slackReadsIntervalMinutes,
} from "@zeke/shared/slackReadMarks";
import { Deferred, Effect, Ref } from "effect";
import { TestClock } from "effect/testing";
import {
  RouteMissing,
  ServerApi,
  ServerUnreachable,
  type WorkspaceCallFailure,
} from "../src/main/ServerApi.ts";
import { makeSlackReads, slackReadsTargets } from "../src/main/unread/slackReads.ts";
import { workspaceKey } from "../src/main/unread/unreadLists.ts";
import { scheme, serverAddress, settle } from "./accountsFakes.ts";

/**
 * Reads from Slack in the main process (`src/main/unread/slackReads.ts`):
 * which workspaces it asks the server about, and when, with a fake server
 * call and the test clock. The server's side is
 * `apps/server/test/slackReadsFromSlack.test.ts`.
 */

const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 10; index += 1) yield* settle;
});

/** A view in which `unread` lists the workspaces (`account:workspace`) with an unread channel. */
const viewOf = (all: ReadonlyArray<string>, unread: ReadonlyArray<string>): UnreadView => ({
  _tag: "UnreadView",
  workspaces: all.map((key) => {
    const [accountId = "", workspaceId = ""] = key.split(":");
    return {
      accountId,
      workspaceId,
      channels: unread.includes(key)
        ? [{ channelId: `${workspaceId}-channel`, unreadCount: 1, mentionCount: 0 }]
        : [],
      notifySettings: [],
    };
  }),
  newLine: null,
});

const checked = (moved: number): SlackReadsChecked => ({
  _tag: "SlackReadsChecked",
  checked: 1,
  moved,
});

/** The server's answer until a test says otherwise: checked, nothing moved. */
const answerNothing = () => Effect.succeed(checked(0));

/** A world of fakes for {@link makeSlackReads}: the view, tokens, the server's answers. */
const makeWorld = Effect.gen(function* () {
  const view = yield* Ref.make(viewOf(["ada:engine", "ada:compilers"], ["ada:engine"]));
  const asks: Array<string> = [];
  const reloads: Array<string> = [];
  let checks = 0;
  let answer: () => Effect.Effect<SlackReadsChecked, WorkspaceCallFailure | RouteMissing> =
    answerNothing;
  const tokens = new Map([["ada", "ada-token"]]);
  const reads = yield* makeSlackReads({
    view: Ref.get(view),
    tokenOf: (accountId) => Effect.succeed(tokens.get(accountId)),
    ask: (token, workspaceId) =>
      Effect.suspend(() => {
        asks.push(`${token}:${workspaceId}`);
        return answer();
      }),
    reload: (accountId, workspaceId) =>
      Effect.sync(() => void reloads.push(`${accountId}:${workspaceId}`)),
    checkAccounts: Effect.sync(() => void (checks += 1)),
  });
  return {
    reads,
    view,
    asks,
    reloads,
    tokens,
    checks: () => checks,
    answerWith: (
      next: () => Effect.Effect<SlackReadsChecked, WorkspaceCallFailure | RouteMissing>,
    ) => void (answer = next),
  };
});

describe("reads from Slack: which workspaces", () => {
  it("asks only about workspaces with something unread, once at first, then a minute apart", () => {
    const view = viewOf(["a:one", "a:two", "b:three"], ["a:one", "b:three"]);
    assert.deepStrictEqual(slackReadsTargets(view, new Map(), 0, "first"), [
      { accountId: "a", workspaceId: "one" },
      { accountId: "b", workspaceId: "three" },
    ]);
    const asked = new Map([[workspaceKey("a", "one"), 0]]);
    const spacing = slackReadsFocusSpacingSeconds * 1000;
    assert.deepStrictEqual(slackReadsTargets(view, asked, spacing * 10, "first"), [
      { accountId: "b", workspaceId: "three" },
    ]);
    assert.lengthOf(slackReadsTargets(view, asked, spacing - 1, "focus"), 1);
    assert.lengthOf(slackReadsTargets(view, asked, spacing, "focus"), 2);
    assert.lengthOf(slackReadsTargets(view, asked, spacing, "interval"), 2);
  });
});

describe("reads from Slack: when it asks", () => {
  it.effect("at first only for workspaces with unread, on focus at most once a minute", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.reads.trigger("first");
      yield* settleALot;
      assert.deepStrictEqual(world.asks, ["ada-token:engine"]);
      // Again at first: nothing new.
      yield* world.reads.trigger("first");
      yield* settleALot;
      assert.lengthOf(world.asks, 1);
      // Focus right after: within the spacing, nothing.
      yield* world.reads.windowFocusChanged(true);
      yield* settleALot;
      assert.lengthOf(world.asks, 1);
      // A minute on, focus asks again; losing focus never does.
      yield* TestClock.adjust(slackReadsFocusSpacingSeconds * 1000);
      yield* world.reads.windowFocusChanged(false);
      yield* settleALot;
      assert.lengthOf(world.asks, 1);
      yield* world.reads.windowFocusChanged(true);
      yield* settleALot;
      assert.deepStrictEqual(world.asks, ["ada-token:engine", "ada-token:engine"]);
      // A workspace that gets unread is asked about at first sight.
      yield* Ref.set(world.view, viewOf(["ada:engine", "ada:compilers"], ["ada:compilers"]));
      yield* world.reads.trigger("first");
      yield* settleALot;
      assert.strictEqual(world.asks.at(-1), "ada-token:compilers");
    }).pipe(Effect.scoped),
  );

  it.effect("every few minutes while the app runs, only with unread and a signed-in token", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.reads.startInterval;
      yield* settleALot;
      assert.lengthOf(world.asks, 0);
      yield* TestClock.adjust(slackReadsIntervalMinutes * 60 * 1000);
      yield* settleALot;
      assert.deepStrictEqual(world.asks, ["ada-token:engine"]);
      yield* TestClock.adjust(slackReadsIntervalMinutes * 60 * 1000);
      yield* settleALot;
      assert.lengthOf(world.asks, 2);
      // Nothing unread: nothing asked.
      yield* Ref.set(world.view, viewOf(["ada:engine"], []));
      yield* TestClock.adjust(slackReadsIntervalMinutes * 60 * 1000);
      yield* settleALot;
      assert.lengthOf(world.asks, 2);
      // No signed-in token: nothing asked.
      yield* Ref.set(world.view, viewOf(["ada:engine"], ["ada:engine"]));
      world.tokens.delete("ada");
      yield* TestClock.adjust(slackReadsIntervalMinutes * 60 * 1000);
      yield* settleALot;
      assert.lengthOf(world.asks, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("one request per workspace at a time, however often it is asked", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const gate = yield* Deferred.make<void>();
      world.answerWith(() => Deferred.await(gate).pipe(Effect.as(checked(0))));
      yield* world.reads.trigger("first");
      for (let index = 0; index < 5; index += 1) {
        yield* TestClock.adjust(slackReadsFocusSpacingSeconds * 1000);
        yield* world.reads.windowFocusChanged(true);
      }
      yield* settleALot;
      assert.lengthOf(world.asks, 1);
      yield* Deferred.succeed(gate, undefined);
      yield* settleALot;
      // The asks while one was out make one more, no more.
      assert.lengthOf(world.asks, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("a move reloads the workspace's counts; none does not", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.reads.trigger("first");
      yield* settleALot;
      assert.lengthOf(world.reloads, 0);
      world.answerWith(() => Effect.succeed(checked(1)));
      yield* TestClock.adjust(slackReadsFocusSpacingSeconds * 1000);
      yield* world.reads.windowFocusChanged(true);
      yield* settleALot;
      assert.deepStrictEqual(world.reloads, ["ada:engine"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a 401 asks Accounts to check; only a server without the route stops the asks", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.answerWith(() => Effect.fail(new NotSignedIn({ message: "Sign in to continue." })));
      yield* world.reads.trigger("first");
      yield* settleALot;
      assert.strictEqual(world.checks(), 1);
      // Out of reach: quiet, and it asks again later.
      world.answerWith(() => Effect.fail(new ServerUnreachable({ reason: "network" })));
      yield* TestClock.adjust(slackReadsFocusSpacingSeconds * 1000);
      yield* world.reads.windowFocusChanged(true);
      yield* settleALot;
      assert.lengthOf(world.asks, 2);
      // Another answer that is not our server's: quiet, and it asks again later.
      world.answerWith(() => Effect.fail(new ServerUnreachable({ reason: "unexpected-answer" })));
      yield* TestClock.adjust(slackReadsFocusSpacingSeconds * 1000);
      yield* world.reads.windowFocusChanged(true);
      yield* settleALot;
      assert.lengthOf(world.asks, 3);
      // A server without the route: nothing more is asked this run.
      world.answerWith(() => Effect.fail(new RouteMissing()));
      yield* TestClock.adjust(slackReadsFocusSpacingSeconds * 1000);
      yield* world.reads.windowFocusChanged(true);
      yield* settleALot;
      assert.lengthOf(world.asks, 4);
      yield* TestClock.adjust(slackReadsIntervalMinutes * 60 * 1000);
      yield* world.reads.windowFocusChanged(true);
      yield* world.reads.trigger("interval");
      yield* settleALot;
      assert.lengthOf(world.asks, 4);
    }).pipe(Effect.scoped),
  );
});

/** A `ServerApi` whose every request answers `status` with `body`, and the requests it saw. */
const withAnswer = (status: number, body: unknown) => {
  const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: input instanceof Request ? input.url : input.toString(), init });
    return Promise.resolve(
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
    );
  };
  return {
    requests,
    call: Effect.gen(function* () {
      const api = yield* ServerApi;
      return yield* api.readFromSlack("ada-token", "11111111-1111-4111-8111-111111111111");
    }).pipe(Effect.provide(ServerApi.layer({ serverAddress, scheme, fetch }))),
  };
};

describe("ServerApi.readFromSlack", () => {
  it.effect("posts with the JSON content type and the bearer token, and reads the answer", () =>
    Effect.gen(function* () {
      const server = withAnswer(200, { _tag: "SlackReadsChecked", checked: 3, moved: 1 });
      const answer = yield* server.call;
      assert.deepStrictEqual(answer, { _tag: "SlackReadsChecked", checked: 3, moved: 1 });
      const [request] = server.requests;
      assert.match(request?.url ?? "", /\/slack\/account\/reads$/);
      assert.strictEqual(request?.init?.method, "POST");
      const headers = new Headers(request?.init?.headers);
      assert.strictEqual(headers.get("content-type"), "application/json");
      assert.strictEqual(headers.get("authorization"), "Bearer ada-token");
    }),
  );

  it.effect(
    "a 404 with no tag of ours is a missing route; with our tag, or another status, it is not",
    () =>
      Effect.gen(function* () {
        const missing = yield* withAnswer(404, "Not found").call.pipe(Effect.flip);
        assert.instanceOf(missing, RouteMissing);
        const gone = yield* withAnswer(404, {
          _tag: "WorkspaceNotFound",
          message: "This workspace does not exist, or you are not a member.",
        }).call.pipe(Effect.flip);
        assert.instanceOf(gone, WorkspaceNotFound);
        const broken = yield* withAnswer(500, "Internal error").call.pipe(Effect.flip);
        assert.instanceOf(broken, ServerUnreachable);
        assert.strictEqual(
          broken instanceof ServerUnreachable ? broken.reason : "",
          "unexpected-answer",
        );
      }),
  );
});
