import { assert, describe, it } from "@effect/vitest";
import type { CustomEmojiView, WorkspacesView } from "@zeke/shared";
import { customEmojiSentences } from "@zeke/shared";
import { Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { defaultReadTimeoutMillis } from "../src/main/pictureMemory/pictureMemory.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { CustomEmoji, customEmojiNotices } from "../src/main/customEmoji/CustomEmoji.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  type CustomEmojiRoutes,
  customEmojiLayer,
  installCustomEmojiRoutes,
  makeCustomEmojiListener,
  waitForCustomEmoji,
} from "./customEmojiFakes.ts";
import { gifOf, pngOf, svgBytes } from "./emojiImages.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

type Services = CustomEmoji | Workspaces | Accounts;

/** Every line logged, to check none names an emoji, an id or a token. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

const signedIn = (world: TestWorld, users: ReadonlyArray<TestUser>) => {
  const tokens = users.map((user) => world.server.addSession(user));
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: users.map((user, index) => ({
      ...user,
      encryptedToken: sealForTest(tokens[index] ?? ""),
    })),
  });
  return tokens;
};

/** Ada, signed in here, with `role` in the Analytical Engine, Grace its owner (or a member). */
const emojiWorld = (role: "owner" | "member" | "guest" = "owner") => {
  const world = makeWorld();
  const routes = installCustomEmojiRoutes(world.server);
  const [adaToken = ""] = signedIn(world, [ada]);
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, role],
    [grace, role === "owner" ? "member" : "owner"],
  ]);
  return { world, routes, adaToken, engine };
};

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const loaded = (view: CustomEmojiView) => view.workspace?.status === "loaded";

const run = <A, E>(
  world: TestWorld,
  use: (customEmoji: CustomEmoji["Service"]) => Effect.Effect<A, E, Services>,
  views = makeCustomEmojiListener(),
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForCustomEmoji(loaded);
    return yield* use(yield* CustomEmoji);
  }).pipe(Effect.provide([customEmojiLayer(world, makeWorkspacesWorld(), views), captureLogs]));

const requestsTo = (world: TestWorld, method: string, pathname: string) =>
  world.server.requests.filter((request) => request.method === method && request.path === pathname);

const addStone = (routes: CustomEmojiRoutes, engine: string, addedByUserId: string | null) =>
  routes.add(engine, {
    name: "stone",
    aliases: ["pebble"],
    animated: false,
    source: addedByUserId === null ? "slack" : "zeke",
    addedByUserId,
    bytes: pngOf(32, 32),
  });

describe("Loading the custom emoji", () => {
  it.effect("loads the selected workspace's list with the account's token, and no import", () =>
    Effect.gen(function* () {
      const { world, routes, adaToken, engine } = emojiWorld();
      addStone(routes, engine, null);
      const views = makeCustomEmojiListener();
      const view = yield* run(world, (customEmoji) => customEmoji.view, views);
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.deepStrictEqual(
        view.workspace?.emoji.map((emoji) => [emoji.name, emoji.aliases]),
        [["stone", ["pebble"]]],
      );
      assert.isTrue(view.workspace?.canAdd);
      assert.isTrue(view.workspace?.canImport);
      const loads = requestsTo(world, "GET", `/api/workspaces/${engine}/emoji`);
      assert.strictEqual(loads.length, 1);
      assert.strictEqual(loads[0]?.headers["authorization"], `Bearer ${adaToken}`);
      // The import is read only while Settings › Emoji is shown.
      assert.strictEqual(
        requestsTo(world, "GET", `/api/workspaces/${engine}/emoji/import`).length,
        0,
      );
      assert.isNull(view.workspace?.slackImport);
      assert.notInclude(JSON.stringify(views), adaToken);
    }),
  );

  it.effect("reads the import once Settings › Emoji is shown", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = emojiWorld();
      routes.readiness.set(engine, "scope-needed");
      const view = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          yield* customEmoji.showSettings(true);
          return yield* customEmoji.view;
        }),
      );
      assert.strictEqual(view.workspace?.slackImport?.readiness, "scope-needed");
    }),
  );
});

describe("Adding an emoji", () => {
  it.effect("checks the name and the image before sending anything", () =>
    Effect.gen(function* () {
      const { world, engine } = emojiWorld();
      const failures = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          const seen: Array<string | null | undefined> = [];
          yield* customEmoji.add(ada.id, engine, "Not OK", {
            name: "image.png",
            size: 10,
            bytes: pngOf(16, 16),
          });
          seen.push((yield* customEmoji.view).workspace?.addFailure);
          yield* customEmoji.add(ada.id, engine, "smile", {
            name: "image.png",
            size: 10,
            bytes: pngOf(16, 16),
          });
          seen.push((yield* customEmoji.view).workspace?.addFailure);
          yield* customEmoji.add(ada.id, engine, "drawing", {
            name: "drawing.svg",
            size: svgBytes.length,
            bytes: svgBytes,
          });
          seen.push((yield* customEmoji.view).workspace?.addFailure);
          yield* customEmoji.add(ada.id, engine, "huge", {
            name: "image.png",
            size: 300_000,
            bytes: null,
          });
          seen.push((yield* customEmoji.view).workspace?.addFailure);
          const big = pngOf(600, 600);
          yield* customEmoji.add(ada.id, engine, "wide", {
            name: "image.png",
            size: big.length,
            bytes: big,
          });
          seen.push((yield* customEmoji.view).workspace?.addFailure);
          return seen;
        }),
      );
      assert.deepStrictEqual(failures, [
        customEmojiNotices.nameShape,
        customEmojiNotices.nameStandard,
        customEmojiSentences.notAnImage,
        customEmojiSentences.tooLarge,
        customEmojiSentences.tooManyPixels,
      ]);
      assert.strictEqual(requestsTo(world, "POST", `/api/workspaces/${engine}/emoji`).length, 0);
    }),
  );

  it.effect("adds a pasted image and a file from the disk, and shows a name taken", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = emojiWorld();
      addStone(routes, engine, null);
      const folder = mkdtempSync(path.join(tmpdir(), "zeke-emoji-"));
      const file = path.join(folder, "party.gif");
      writeFileSync(file, gifOf(32, 32, 2));
      logged.length = 0;
      const views = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          const png = pngOf(32, 32);
          yield* customEmoji.add(ada.id, engine, "engine", {
            name: "image.png",
            size: png.length,
            bytes: png,
          });
          const pasted = yield* customEmoji.view;
          yield* customEmoji.add(ada.id, engine, "party", { path: file });
          const fromDisk = yield* customEmoji.view;
          yield* customEmoji.add(ada.id, engine, "pebble", {
            name: "image.png",
            size: png.length,
            bytes: png,
          });
          const taken = yield* customEmoji.view;
          return { pasted, fromDisk, taken };
        }),
      );
      assert.deepStrictEqual(
        views.pasted.workspace?.emoji.map((emoji) => emoji.name),
        ["engine", "stone"],
      );
      assert.strictEqual(views.pasted.workspace?.addFailure, null);
      const party = views.fromDisk.workspace?.emoji[0];
      assert.strictEqual(party?.name, "party");
      assert.isTrue(party?.animated);
      assert.strictEqual(views.taken.workspace?.addFailure, customEmojiSentences.nameTaken);
      const adds = requestsTo(world, "POST", `/api/workspaces/${engine}/emoji`);
      assert.strictEqual(adds.length, 3);
      assert.strictEqual(adds[0]?.headers["content-type"], "application/octet-stream");
      // Never a name or an id in a log line.
      for (const line of logged) {
        assert.notInclude(line, "pebble");
        assert.notInclude(line, engine);
      }
    }),
  );

  it.effect("refuses a file over the limit on the disk without sending it", () =>
    Effect.gen(function* () {
      const { world, engine } = emojiWorld();
      const folder = mkdtempSync(path.join(tmpdir(), "zeke-emoji-"));
      const file = path.join(folder, "big.png");
      writeFileSync(file, pngOf(32, 32, { size: 300_000 }));
      const failure = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          yield* customEmoji.add(ada.id, engine, "big", { path: file });
          yield* customEmoji.add(ada.id, engine, "relative", { path: "big.png" });
          return (yield* customEmoji.view).workspace?.addFailure;
        }),
      );
      assert.strictEqual(failure, customEmojiNotices.unreadable);
      assert.strictEqual(requestsTo(world, "POST", `/api/workspaces/${engine}/emoji`).length, 0);
    }),
  );
});

describe("Adding twice at once", () => {
  it.effect("sends one add: the second press finds the first under way", () =>
    Effect.gen(function* () {
      const { world, engine } = emojiWorld();
      yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          const png = pngOf(32, 32);
          const image = { name: "a.png", size: png.length, bytes: png };
          yield* Effect.all(
            [
              customEmoji.add(ada.id, engine, "twice", image),
              customEmoji.add(ada.id, engine, "twice", image),
            ],
            { concurrency: "unbounded" },
          );
        }),
      );
      assert.strictEqual(requestsTo(world, "POST", `/api/workspaces/${engine}/emoji`).length, 1);
    }),
  );
});

describe("Removing an emoji", () => {
  it.effect("removes one's own, refuses another's for a member, and takes one gone as done", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = emojiWorld("member");
      const own = addStone(routes, engine, ada.id);
      const others = routes.add(engine, {
        name: "graces",
        aliases: [],
        animated: false,
        source: "zeke",
        addedByUserId: grace.id,
        bytes: pngOf(16, 16),
      });
      const result = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          const before = yield* customEmoji.view;
          yield* customEmoji.remove(ada.id, engine, own);
          const afterOwn = yield* customEmoji.view;
          yield* customEmoji.remove(ada.id, engine, others);
          const afterOthers = yield* customEmoji.view;
          return { before, afterOwn, afterOthers };
        }),
      );
      assert.deepStrictEqual(
        result.before.workspace?.emoji.map((emoji) => [emoji.name, emoji.canRemove]),
        [
          ["graces", false],
          ["stone", true],
        ],
      );
      assert.deepStrictEqual(
        result.afterOwn.workspace?.emoji.map((emoji) => emoji.name),
        ["graces"],
      );
      assert.deepStrictEqual(result.afterOthers.workspace?.removeFailure, {
        emojiId: others,
        sentence: customEmojiNotices.notAllowed,
      });
    }),
  );
});

describe("Importing Slack's emoji", () => {
  it.effect("starts an import, reads it running, and loads the list again", () =>
    Effect.gen(function* () {
      const { world, engine } = emojiWorld();
      const view = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          yield* customEmoji.showSettings(true);
          yield* customEmoji.startImport(ada.id, engine);
          return yield* customEmoji.view;
        }),
      );
      assert.strictEqual(view.workspace?.slackImport?.run?.state, "running");
      assert.strictEqual(view.workspace?.importFailure, null);
      assert.strictEqual(
        requestsTo(world, "POST", `/api/workspaces/${engine}/emoji/import`).length,
        1,
      );
    }),
  );

  it.effect("says to connect one's own Slack account again when Slack has not allowed it", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = emojiWorld();
      routes.importRefusal = {
        status: 409,
        tag: "SlackEmojiScopeMissing",
        fields: { reason: "scope" },
      };
      const scope = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          yield* customEmoji.startImport(ada.id, engine);
          return (yield* customEmoji.view).workspace?.importFailure;
        }),
      );
      assert.deepStrictEqual(scope, { sentence: customEmojiSentences.scope, kind: "scope" });
      routes.importRefusal = {
        status: 409,
        tag: "SlackEmojiScopeMissing",
        fields: { reason: "no-account" },
      };
      const account = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          yield* customEmoji.startImport(ada.id, engine);
          return (yield* customEmoji.view).workspace?.importFailure;
        }),
      );
      assert.deepStrictEqual(account, {
        sentence: customEmojiSentences.noAccount,
        kind: "account",
      });
    }),
  );
});

describe("Serving many images at once", () => {
  it.effect("reads at most six at a time, and one read per emoji however many ask", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = emojiWorld();
      const ids = Array.from({ length: 10 }, (_, index) =>
        routes.add(engine, {
          name: `emoji-${index}`,
          aliases: [],
          animated: false,
          source: "zeke",
          addedByUserId: ada.id,
          bytes: pngOf(16, 16),
        }),
      );
      // Image answers wait until let go, counting how many are out at once.
      let out = 0;
      let mostOut = 0;
      const allIn = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const answering = world.server.answer;
      world.server.answer = async (input, init) => {
        if (!String(input instanceof Request ? input.url : input).endsWith("/image")) {
          return answering(input, init);
        }
        out += 1;
        mostOut = Math.max(mostOut, out);
        if (out === 6) {
          allIn.resolve();
        }
        await gate.promise;
        out -= 1;
        return answering(input, init);
      };
      const answers = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          const asks = [...ids, ids[0] ?? ""].map((emojiId) =>
            customEmoji.serve({ accountId: ada.id, workspaceId: engine, emojiId }),
          );
          const fiber = yield* Effect.forkChild(Effect.all(asks, { concurrency: "unbounded" }));
          yield* Effect.promise(() => allIn.promise);
          gate.resolve();
          return yield* Fiber.join(fiber);
        }),
      );
      assert.strictEqual(mostOut, 6);
      assert.isTrue(answers.every((answer) => answer.status === "ok"));
      assert.strictEqual(routes.imageReads.length, 10);
    }),
  );
});

describe("A read that stalls", () => {
  it.effect(
    "gives its slot back after its time, answers unavailable, and is asked again later",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = emojiWorld();
        const ids = Array.from({ length: 7 }, (_, index) =>
          routes.add(engine, {
            name: `emoji-${index}`,
            aliases: [],
            animated: false,
            source: "zeke",
            addedByUserId: ada.id,
            bytes: pngOf(16, 16),
          }),
        );
        // The first six answer their headers, then send a few bytes and stall.
        const stalled = new Set(ids.slice(0, 6));
        const allStalled = Promise.withResolvers<void>();
        let stalledStarted = 0;
        let cancelled = 0;
        const answering = world.server.answer;
        world.server.answer = async (input, init) => {
          const address = String(input instanceof Request ? input.url : input);
          const id = address.split("/").at(-2) ?? "";
          if (!address.endsWith("/image") || !stalled.has(id)) {
            return answering(input, init);
          }
          routes.imageReads.push(id);
          stalledStarted += 1;
          if (stalledStarted === 6) {
            allStalled.resolve();
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => controller.enqueue(new Uint8Array([0x89, 0x50])),
              cancel: () => {
                cancelled += 1;
              },
            }),
            { status: 200, headers: { "content-type": "image/png" } },
          );
        };
        const result = yield* run(world, (customEmoji) => {
          const ask = (emojiId: string) =>
            customEmoji.serve({ accountId: ada.id, workspaceId: engine, emojiId });
          return Effect.gen(function* () {
            const stalls = yield* Effect.forkChild(
              Effect.all(ids.slice(0, 6).map(ask), { concurrency: "unbounded" }),
            );
            const seventh = yield* Effect.forkChild(ask(ids[6] ?? ""));
            yield* Effect.promise(() => allStalled.promise);
            yield* Effect.yieldNow;
            // Every slot is held: the seventh has not been read yet.
            const readBefore = routes.imageReads.includes(ids[6] ?? "");
            yield* TestClock.adjust(defaultReadTimeoutMillis + 1);
            const stalledAnswers = yield* Fiber.join(stalls);
            const seventhAnswer = yield* Fiber.join(seventh);
            // Not remembered: asked again once the server answers.
            stalled.clear();
            const again = yield* ask(ids[0] ?? "");
            return { readBefore, stalledAnswers, seventhAnswer, again };
          });
        });
        assert.isFalse(result.readBefore);
        assert.isTrue(result.stalledAnswers.every((answer) => answer.status === "unavailable"));
        assert.strictEqual(result.seventhAnswer.status, "ok");
        assert.strictEqual(result.again.status, "ok");
        assert.strictEqual(cancelled, 6);
      }),
  );
});

describe("Serving an emoji's image", () => {
  it.effect("serves only an emoji of the workspace on screen, checked by its bytes", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = emojiWorld();
      const stone = addStone(routes, engine, null);
      const answers = yield* run(world, (customEmoji) =>
        Effect.gen(function* () {
          const shown = yield* customEmoji.serve({
            accountId: ada.id,
            workspaceId: engine,
            emojiId: stone,
          });
          const again = yield* customEmoji.serve({
            accountId: ada.id,
            workspaceId: engine,
            emojiId: stone,
          });
          const unknown = yield* customEmoji.serve({
            accountId: ada.id,
            workspaceId: engine,
            emojiId: "00000000-0000-4000-9000-999999999999",
          });
          const otherAccount = yield* customEmoji.serve({
            accountId: grace.id,
            workspaceId: engine,
            emojiId: stone,
          });
          return { shown, again, unknown, otherAccount };
        }),
      );
      assert.strictEqual(answers.shown.status, "ok");
      assert.strictEqual(answers.again.status, "ok");
      assert.strictEqual(answers.unknown.status, "not-found");
      assert.strictEqual(answers.otherAccount.status, "not-found");
      // Read once, then kept in memory; nothing asked for one not on screen.
      assert.deepStrictEqual(routes.imageReads, [stone]);
    }),
  );
});
