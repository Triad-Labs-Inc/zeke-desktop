import { asPosition } from "../src/main/cache/messageRuns.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  type ChannelsView,
  type MessagesViewEncoded,
  SendMessageRequest,
  type WorkspacesView,
} from "@zeke/shared";
import { Effect, Fiber, Logger, Random, Schema } from "effect";
import { TestClock } from "effect/testing";
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheFileName, queueFileName, renameCacheFile } from "../src/main/cache/cacheFiles.ts";
import { writeQueueFile } from "../src/main/cache/queueFiles.ts";
import { noCarriedDocs } from "../src/main/cache/cacheDocs.ts";
import { firstRecheckPause } from "../src/main/accounts/accountChecks.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import { catchUpPageSize, maxCatchUpPages } from "../src/main/messages/messageLists.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  contentsOf,
  grace,
  holdRequests,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
  watchPauses,
} from "./accountsFakes.ts";
import {
  cachedMessages,
  countCachedRows,
  makeCacheFolder,
  removeCacheFolders,
} from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  answerSendsWith,
  installMessageRoutes,
  makeMessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";
import { withoutPositions } from "./threadsFakes.ts";

/** More messages than the catch-up pages in a row bring before the newest page instead. */
const farBehind = catchUpPageSize * maxCatchUpPages;

/**
 * The local cache behind `Workspaces`, `Channels` and `Messages`, on real
 * SQLite files, with the fake server: what shows before and without the
 * server, what is asked for after, and what is deleted when.
 */

afterEach(removeCacheFolders);

/**
 * Ada, signed in here, in the Analytical Engine (with general, design and
 * a private #plans) and in Grace's Compilers. "general" holds two
 * messages. The cache lives in `folder`; every run of the services over
 * this world shares the saved accounts and the cache, as app starts do.
 */
const cachedWorld = () => {
  const folder = makeCacheFolder();
  const world = makeWorld({ cache: Cache.layer({ folder }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  const engineWorkspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (engineWorkspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(engineWorkspace);
  const design = routes.addChannel(engine, "design", "public", [ada, grace], grace);
  messageRoutes.post(general, grace, "Hello from Grace");
  messageRoutes.post(general, ada, "Hello from Ada");
  return { folder, world, routes, messageRoutes, token, engine, compilers, general, design };
};

type Services = Messages | Channels | Workspaces | Accounts | Cache;

/** One start of the app's services over `world`, running `use`. */
const start = <A, E>(world: TestWorld, use: Effect.Effect<A, E, Services>) =>
  use.pipe(
    Effect.provide(
      messagesLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
      ),
    ),
  );

/** Waits until everything on screen has loaded from the server. */
const loadedFromServer = Effect.gen(function* () {
  yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
  yield* waitForChannels((view) => view.workspace?.status === "loaded");
  return yield* waitForMessages((view) => view.channel?.status === "loaded");
});

const textsOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.text);

const sequencesOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.sequence);

/** The names of the person's channels, leaving out their conversations. */
const channelNamesOf = (view: ChannelsView) =>
  view.workspace?.channels
    .filter((channel) => channel.conversation === null)
    .map((channel) => channel.name);

const workspaceNamesOf = (view: WorkspacesView) =>
  view.accounts.flatMap((list) => list.workspaces.map((workspace) => workspace.name));

/** The queries of the `GET`s to `requestPath`, in orderOf. */
/** The queries of the `GET`s to `requestPath`, in orderOf, without `positions=1` (`withoutPositions`). */
const queriesTo = (world: TestWorld, requestPath: string) =>
  world.server.requests
    .filter((request) => request.method === "GET" && request.path.split("?")[0] === requestPath)
    .map((request) => withoutPositions(request.path.split("?")[1] ?? ""));

const messagesPath = (workspaceId: string, channelId: string) =>
  `/api/workspaces/${workspaceId}/channels/${channelId}/messages`;

const cacheFileOf = (folder: string) => path.join(folder, cacheFileName(ada.id));

/** Waits until `read`, a look at the cache, satisfies `done`, letting background work run. */
const waitForCache = <A>(read: Effect.Effect<A, never, Cache>, done: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const value = yield* read;
      if (done(value)) {
        return value;
      }
      yield* settle;
    }
    return assert.fail("The cache never reached the expected state.");
  });

const cachedChannelNames = (workspaceId: string) =>
  Effect.gen(function* () {
    const cache = yield* Cache;
    return (yield* cache.channels(ada.id, workspaceId))
      .filter((channel) => channel.conversation === null)
      .map((channel) => channel.name);
  });

/**
 * Opens `channelId` of `workspaceId`, selecting the workspace first, and
 * waits until its messages loaded from the server.
 */
const openChannel = (workspaceId: string, channelId: string) =>
  Effect.gen(function* () {
    yield* (yield* Workspaces).select(ada.id, workspaceId);
    yield* waitForChannels(
      (view) => view.workspace?.workspaceId === workspaceId && view.workspace.status === "loaded",
    );
    yield* (yield* Channels).select(ada.id, workspaceId, channelId);
    return yield* waitForMessages(
      (view) => view.channel?.channelId === channelId && view.channel.status === "loaded",
    );
  });

/**
 * Answers the first `GET` to `requestPath` at once, as the server is now,
 * but hands the answer to the app only when `release` is called: an
 * answer that arrives late, older than what happened meanwhile.
 */
const delayAnswer = (world: TestWorld, requestPath: string) => {
  const answering = world.server.answer;
  const gate = Promise.withResolvers<void>();
  let answered = false;
  let used = false;
  world.server.answer = async (input, init) => {
    if (used || requestUrl(input).pathname !== requestPath || (init?.method ?? "GET") !== "GET") {
      return answering(input, init);
    }
    used = true;
    const response = await answering(input, init);
    answered = true;
    await gate.promise;
    return response;
  };
  return { release: () => gate.resolve(), answered: () => answered };
};

/** Lets background work run for a while, for checks that something did not happen. */
const settleMany = Effect.gen(function* () {
  for (let round = 0; round < 20; round += 1) {
    yield* settle;
  }
});

describe("Opening from the cache", () => {
  it.effect("shows the rail, the channels and the messages before the server answers", () =>
    Effect.gen(function* () {
      const { folder, world } = cachedWorld();
      yield* start(world, loadedFromServer);
      assert.isTrue(existsSync(cacheFileOf(folder)));

      // The next start: the check of the account is held, so the server has
      // confirmed nothing yet.
      const held = holdRequests(world, "/api/me");
      const before = world.server.requests.length;
      const [workspacesView, channelsView, messagesView, sentMeanwhile] = yield* start(
        world,
        Effect.gen(function* () {
          const shown = yield* waitForMessages((view) => (view.channel?.messages.length ?? 0) > 0);
          const result = [
            yield* (yield* Workspaces).view,
            yield* (yield* Channels).view,
            shown,
            world.server.requests.slice(before),
          ] as const;
          held.release();
          return result;
        }),
      );
      assert.deepStrictEqual(workspaceNamesOf(workspacesView), ["Analytical Engine", "Compilers"]);
      assert.isNotNull(workspacesView.selected);
      assert.deepStrictEqual(channelNamesOf(channelsView), ["general", "design"]);
      // Being checked: no "could not load" yet, only the history.
      assert.strictEqual(channelsView.workspace?.status, "loading");
      assert.strictEqual(messagesView.channel?.status, "loading");
      assert.deepStrictEqual(textsOf(messagesView), ["Hello from Grace", "Hello from Ada"]);
      // Nothing went to the server meanwhile but the check, which was held.
      assert.deepStrictEqual(sentMeanwhile, []);
    }),
  );

  it.effect("shows the history with a quiet out-of-date status when the server is down", () =>
    Effect.gen(function* () {
      const { world, engine, general } = cachedWorld();
      yield* start(world, loadedFromServer);
      world.server.mode = "down";
      const [workspacesView, channelsView, messagesView] = yield* start(
        world,
        Effect.gen(function* () {
          yield* waitForView((view) =>
            view.accounts.every((account) => account.status === "unreachable"),
          );
          return [
            yield* waitForWorkspaces((view) => view.selected !== null),
            yield* waitForChannels((view) => view.workspace?.status === "unreachable"),
            yield* waitForMessages((view) => view.channel?.status === "unreachable"),
          ] as const;
        }),
      );
      assert.strictEqual(workspacesView.accounts[0]?.status, "unconfirmed");
      assert.deepStrictEqual(workspacesView.selected, { accountId: ada.id, workspaceId: engine });
      assert.deepStrictEqual(channelNamesOf(channelsView), ["general", "design"]);
      assert.strictEqual(messagesView.channel?.channelId, general.id);
      assert.deepStrictEqual(textsOf(messagesView), ["Hello from Grace", "Hello from Ada"]);
    }),
  );

  it.effect("comes back by itself when the server returns, with no click from the window", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = cachedWorld();
      const liveWorld = makeLiveWorld(world);
      const pauses = watchPauses();
      yield* start(world, loadedFromServer);
      world.server.mode = "down";
      const [messagesView, workspacesView] = yield* Effect.gen(function* () {
        yield* waitForChannels((view) => view.workspace?.status === "unreachable");
        yield* waitForMessages((view) => view.channel?.status === "unreachable");
        assert.lengthOf(liveWorld.room.sockets, 0);
        messageRoutes.post(general, grace, "While offline");
        world.server.mode = "up";
        yield* pauses.began(firstRecheckPause);
        yield* TestClock.adjust(firstRecheckPause);
        // As after Try again: the lists load, the live connections open,
        // and the channel on screen catches up.
        yield* waitForView((view) => view.accounts[0]?.status === "signed-in");
        yield* waitForChannels((view) => view.workspace?.status === "loaded");
        yield* waitUntil("both connections open", () => liveWorld.room.openSockets().length === 2);
        yield* waitForLive((view) => view.workspace?.connection === "connected");
        return [
          yield* waitForMessages((view) => textsOf(view)?.at(-1) === "While offline"),
          yield* waitForWorkspaces((view) =>
            view.accounts.every((account) => account.status === "loaded"),
          ),
        ] as const;
      }).pipe(
        Effect.provide(
          liveLayer(
            world,
            makeWorkspacesWorld(),
            makeMembersWorld(),
            makeChannelsWorld(),
            makeMessagesWorld(),
            liveWorld,
          ),
        ),
        // No randomness: the first pause is exactly `firstRecheckPause`.
        Effect.provideService(Random.Random, {
          nextDoubleUnsafe: () => 0.5,
          nextIntUnsafe: () => 0,
        }),
        pauses.watch,
      );
      assert.strictEqual(messagesView.channel?.status, "loaded");
      assert.deepStrictEqual(workspaceNamesOf(workspacesView), ["Analytical Engine", "Compilers"]);
      assert.deepStrictEqual(workspacesView.selected, { accountId: ada.id, workspaceId: engine });
    }),
  );

  it.effect("loads older messages from the cache while the server cannot be asked", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = cachedWorld();
      messageRoutes.postMany(general, grace, 120);
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          // Scroll all the way back once, so the cache holds the whole channel.
          for (let page = 0; page < 3; page += 1) {
            yield* (yield* Messages).loadOlder(ada.id, engine, general.id);
          }
        }),
      );
      world.server.mode = "down";
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* waitForMessages((current) => current.channel?.status === "unreachable");
          yield* (yield* Messages).loadOlder(ada.id, engine, general.id);
          return yield* (yield* Messages).view;
        }),
      );
      assert.deepStrictEqual(
        sequencesOf(view),
        Array.from({ length: 100 }, (_, index) => index + 23),
      );
      assert.strictEqual(view.channel?.olderStatus, "idle");
      assert.isTrue(view.channel?.hasOlder);
    }),
  );
});

describe("Catching up from the cache", () => {
  it.effect("opens a channel from the cache, then asks only for what came after", () =>
    Effect.gen(function* () {
      const { world, engine, general, design, messageRoutes } = cachedWorld();
      messageRoutes.post(design, grace, "Design 1");
      const [cachedFirst, caughtUp] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, design.id);
          yield* waitForMessages(
            (view) => view.channel?.channelId === design.id && view.channel.status === "loaded",
          );
          yield* channels.select(ada.id, engine, general.id);
          yield* waitForMessages(
            (view) => view.channel?.channelId === general.id && view.channel.status === "loaded",
          );
          messageRoutes.post(design, grace, "Design 2");
          const held = holdRequests(world, messagesPath(engine, design.id));
          yield* channels.select(ada.id, engine, design.id);
          const first = yield* waitForMessages((view) => view.channel?.channelId === design.id);
          held.release();
          return [
            first,
            yield* waitForMessages((view) => view.channel?.messages.length === 2),
          ] as const;
        }),
      );
      // At once, from the cache, while the server is asked.
      assert.deepStrictEqual(textsOf(cachedFirst), ["Design 1"]);
      assert.deepStrictEqual(textsOf(caughtUp), ["Design 1", "Design 2"]);
      // The first visit loaded the newest page; the second asked after the cache.
      assert.deepStrictEqual(queriesTo(world, messagesPath(engine, design.id)), [
        "limit=50",
        "afterPosition=10&limit=100",
      ]);
    }),
  );

  it.effect("far behind: the newest page, older ones on scrolling up, and never a gap", () =>
    Effect.gen(function* () {
      const { folder, world, engine, general, messageRoutes } = cachedWorld();
      yield* start(world, loadedFromServer);
      // So far behind that five pages after the cache's newest each say
      // more follow (`maxCatchUpPages`).
      messageRoutes.postMany(general, grace, farBehind + 200);
      const latest = farBehind + 202;
      const [opened, scrolled] = yield* start(
        world,
        Effect.gen(function* () {
          const caughtUp = yield* waitForMessages(
            (view) => view.channel?.messages.at(-1)?.sequence === latest,
          );
          yield* (yield* Messages).loadOlder(ada.id, engine, general.id);
          return [caughtUp, yield* (yield* Messages).view] as const;
        }),
      );
      assert.deepStrictEqual(
        sequencesOf(opened),
        Array.from({ length: 50 }, (_, index) => latest - 49 + index),
      );
      assert.isTrue(opened.channel?.hasOlder);
      assert.deepStrictEqual(
        sequencesOf(scrolled),
        Array.from({ length: 100 }, (_, index) => latest - 99 + index),
      );
      assert.deepStrictEqual(queriesTo(world, messagesPath(engine, general.id)).slice(1), [
        ...Array.from(
          { length: maxCatchUpPages },
          (_, page) => `afterPosition=${20 + page * 1000}&limit=100`,
        ),
        "limit=50",
        `beforePosition=${10 * (latest - 49)}&limit=50`,
      ]);
      // The cache holds one run, from the oldest loaded to the newest.
      const database = new DatabaseSync(cacheFileOf(folder));
      const cached = database
        .prepare(
          `SELECT m.sequence FROM messages m JOIN channels c ON c.run_id = m.run_id
           WHERE c.channel_id = ? ORDER BY m.sequence`,
        )
        .all(general.id)
        .map((row) => Number(row["sequence"]));
      database.close();
      assert.deepStrictEqual(
        cached,
        Array.from({ length: 100 }, (_, index) => latest - 99 + index),
      );
    }),
  );

  it.effect("after a reconnect, one request per workspace, and only the channel on screen", () =>
    Effect.gen(function* () {
      const { world, token, engine, compilers, general, design, messageRoutes } = cachedWorld();
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          messageRoutes.post(general, grace, "While away");
          messageRoutes.post(design, grace, "Elsewhere");
          const messages = yield* Messages;
          yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
          yield* messages.catchUpWorkspace({ accountId: ada.id, token }, compilers);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(textsOf(view)?.at(-1), "While away");
      assert.deepStrictEqual(queriesTo(world, `/api/workspaces/${engine}/channel-sequences`), [""]);
      assert.deepStrictEqual(queriesTo(world, `/api/workspaces/${compilers}/channel-sequences`), [
        "",
      ]);
      // What came while away arrives by the feed page; then the newest
      // page is read again for its threads' summaries alone.
      assert.deepStrictEqual(queriesTo(world, messagesPath(engine, general.id)), [
        "limit=50",
        "afterPosition=20&limit=100",
        "limit=50",
      ]);
      // #design is behind too, and is caught up when it is opened.
      assert.deepStrictEqual(queriesTo(world, messagesPath(engine, design.id)), []);
    }),
  );
});

/** The main list as text, the line of a Slack link as `linked #name`. */
const orderOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) =>
    message.event !== null && "slackChannelName" in message.event
      ? `linked #${message.event.slackChannelName}`
      : message.text,
  );

describe("Messages by time", () => {
  it.effect(
    "keeps the cache and fails the load against an older server, never mixing the numberings",
    () =>
      Effect.gen(function* () {
        const { folder, world, engine, general, messageRoutes } = cachedWorld();
        yield* start(world, loadedFromServer);
        const savedBefore = countCachedRows(folder, ada.id, "messages");
        // The server is rolled back below positions: its pages answer none.
        messageRoutes.hooks.byPositionDown = true;
        messageRoutes.post(general, grace, "Unseen by position");
        const reopened = yield* start(
          world,
          waitForMessages(
            (view) => view.channel?.status === "unreachable" && view.channel.messages.length > 0,
          ),
        );
        // The cached messages show; the page by sequence never entered.
        assert.deepStrictEqual(textsOf(reopened), ["Hello from Grace", "Hello from Ada"]);
        assert.strictEqual(countCachedRows(folder, ada.id, "messages"), savedBefore);
        assert.include(
          queriesTo(world, messagesPath(engine, general.id)),
          "afterPosition=20&limit=100",
        );
        // Deployed again: the next start catches up from the cached run.
        messageRoutes.hooks.byPositionDown = false;
        const caughtUp = yield* start(
          world,
          waitForMessages((view) => view.channel?.messages.length === 3),
        );
        assert.deepStrictEqual(textsOf(caughtUp)?.at(-1), "Unseen by position");
      }),
  );

  it.effect(
    "shows Slack's history copied into a channel that had messages among them by time, above the link's line, also offline",
    () =>
      Effect.gen(function* () {
        const { world, general, messageRoutes } = cachedWorld();
        // Linked: the band's top row is the line, at the next position (30).
        const top = messageRoutes.reserveBand(general, 100, "general");
        // Copied, newest first, each between the channel's own by time.
        messageRoutes.copyIntoBand(general, top - 1, "Said in Slack after Ada", 25);
        messageRoutes.copyIntoBand(general, top - 2, "Said in Slack before Grace", 5);
        messageRoutes.post(general, grace, "After the link");
        const expected = [
          "Said in Slack before Grace",
          "Hello from Grace",
          "Hello from Ada",
          "Said in Slack after Ada",
          "linked #general",
          "After the link",
        ];
        const loaded = yield* start(world, loadedFromServer);
        assert.deepStrictEqual(orderOf(loaded), expected);
        // Copied history is never unread, nor the line.
        assert.isTrue(loaded.channel?.messages[0]?.copiedFromSlack);
        world.server.mode = "down";
        const offline = yield* start(
          world,
          waitForMessages((view) => view.channel?.status === "unreachable"),
        );
        assert.deepStrictEqual(orderOf(offline), expected);
      }),
  );
});

describe("Cleaning up the cache", () => {
  it.effect("keeps the cache of a newer sign-in when an old token answers for someone else", () =>
    Effect.gen(function* () {
      const { folder, world, token } = cachedWorld();
      yield* start(world, loadedFromServer);
      const check = holdRequests(world, "/api/me", { count: 1, token });
      const workspaces = yield* start(
        world,
        Effect.gen(function* () {
          const accounts = yield* Accounts;
          yield* waitForView(() => check.held() === 1);
          // Ada signs in again meanwhile, and the old token is now Grace's.
          yield* accounts.startSignIn;
          const opened = world.browser.opened.at(-1) ?? "";
          yield* accounts.completeSignIn(contentsOf(world.server.issueCode(opened, ada)));
          world.server.sessions.set(token, grace);
          check.release();
          yield* waitForView(() =>
            world.server.requests.some(
              (request) =>
                request.path === "/api/me" &&
                request.headers["authorization"] === `Bearer ${token}`,
            ),
          );
          yield* settle;
          yield* waitForView((view) => view.accounts[0]?.status === "signed-in");
          return yield* (yield* Cache).workspaces(ada.id);
        }),
      );
      assert.isTrue(existsSync(cacheFileOf(folder)));
      assert.deepStrictEqual(
        workspaces.map((workspace) => workspace.name),
        ["Analytical Engine", "Compilers"],
      );
    }),
  );

  it.effect("never builds the file again after a sign-out, until the next sign-in", () =>
    Effect.gen(function* () {
      const { folder, world, engine } = cachedWorld();
      const [afterSignOut, afterSignIn] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const accounts = yield* Accounts;
          const cache = yield* Cache;
          yield* accounts.signOut(ada.id);
          // The answer of a load sent before the sign-out, saved late.
          yield* cache.saveWorkspaces(ada.id, [
            { id: engine, name: "Analytical Engine", role: "owner" },
          ]);
          const signedOut = existsSync(cacheFileOf(folder));
          yield* accounts.startSignIn;
          const opened = world.browser.opened.at(-1) ?? "";
          yield* accounts.completeSignIn(contentsOf(world.server.issueCode(opened, ada)));
          yield* waitForWorkspaces((view) => view.selected !== null);
          yield* waitForCache(cache.workspaces(ada.id), (list) => list.length === 2);
          return [signedOut, existsSync(cacheFileOf(folder))] as const;
        }),
      );
      assert.isFalse(afterSignOut);
      assert.isTrue(afterSignIn);
    }),
  );

  it.effect("deletes the account's file when it signs out", () =>
    Effect.gen(function* () {
      const { folder, world } = cachedWorld();
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          assert.isTrue(existsSync(cacheFileOf(folder)));
          yield* (yield* Accounts).signOut(ada.id);
        }),
      );
      assert.isFalse(existsSync(cacheFileOf(folder)));
    }),
  );

  it.effect("deletes, at start-up, the file of an account not saved with a token", () =>
    Effect.gen(function* () {
      const { folder, world } = cachedWorld();
      yield* start(world, loadedFromServer);
      assert.isTrue(existsSync(cacheFileOf(folder)));
      // Saved signed out, as a token that could not be decrypted leaves it;
      // and a computer that keeps sign-ins for one run saves no account at all.
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [{ ...ada, encryptedToken: null }],
      });
      yield* start(
        world,
        waitForView((view) => view.accounts[0]?.status === "signed-out"),
      );
      assert.isFalse(existsSync(cacheFileOf(folder)));
    }),
  );

  it.effect("deletes the account's file with a token the server rejects", () =>
    Effect.gen(function* () {
      const { folder, world, token } = cachedWorld();
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          world.server.sessions.delete(token);
          yield* (yield* Accounts).checkAccounts;
          yield* waitForView((view) => view.accounts[0]?.status === "signed-out");
        }),
      );
      assert.isFalse(existsSync(cacheFileOf(folder)));
    }),
  );

  it.effect("takes the cache off the screen, and deletes it, for a token of someone else", () =>
    Effect.gen(function* () {
      const { folder, world, token } = cachedWorld();
      yield* start(world, loadedFromServer);
      // The saved token now answers for Grace.
      world.server.sessions.set(token, grace);
      const workspacesView = yield* start(
        world,
        Effect.gen(function* () {
          yield* waitForView((view) => view.accounts[0]?.status === "signed-out");
          return yield* waitForWorkspaces((view) => view.accounts.length === 0);
        }),
      );
      assert.deepStrictEqual(workspacesView.accounts, []);
      assert.isFalse(existsSync(cacheFileOf(folder)));
      // Nothing of it comes back at the next start either.
      const again = yield* start(
        world,
        Effect.gen(function* () {
          const cache = yield* Cache;
          return yield* cache.workspaces(ada.id);
        }),
      );
      assert.deepStrictEqual(again, []);
    }),
  );

  it.effect("drops a channel the person was removed from, or left, and keeps the rest", () =>
    Effect.gen(function* () {
      const { world, routes, engine, general, design, messageRoutes } = cachedWorld();
      const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
      messageRoutes.post(plans, grace, "Plans 1");
      messageRoutes.post(design, grace, "Design 1");
      const keyOf = (channelId: string) => ({ accountId: ada.id, workspaceId: engine, channelId });
      const [afterRemoval, afterLeave] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const channels = yield* Channels;
          const cache = yield* Cache;
          for (const channel of [plans, design]) {
            yield* channels.select(ada.id, engine, channel.id);
            yield* waitForMessages(
              (view) =>
                view.channel?.channelId === channel.id && view.channel.messages.length === 1,
            );
          }
          yield* channels.select(ada.id, engine, plans.id);
          yield* waitForMessages((view) => view.channel?.channelId === plans.id);
          // Removed from the private #plans while it is on screen.
          plans.members.delete(ada.id);
          yield* (yield* Messages).refresh;
          yield* waitForChannels((view) => view.workspace?.selectedChannelId === general.id);
          const removed = {
            plans: cachedMessages(yield* cache.newestMessages(keyOf(plans.id), 50)),
            design: cachedMessages(yield* cache.newestMessages(keyOf(design.id), 50)),
            general: cachedMessages(yield* cache.newestMessages(keyOf(general.id), 50)),
          };
          yield* channels.leave(ada.id, engine, design.id);
          return [
            removed,
            cachedMessages(yield* cache.newestMessages(keyOf(design.id), 50)),
          ] as const;
        }),
      );
      assert.deepStrictEqual(afterRemoval.plans, []);
      assert.strictEqual(afterRemoval.design.length, 1);
      assert.strictEqual(afterRemoval.general.length, 2);
      assert.deepStrictEqual(afterLeave, []);
    }),
  );

  it.effect("drops a workspace the person was removed from", () =>
    Effect.gen(function* () {
      const { world, engine, general } = cachedWorld();
      const cached = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          world.server.workspaces
            .find((workspace) => workspace.id === engine)
            ?.roles.delete(ada.id);
          yield* (yield* Messages).refresh;
          yield* waitForWorkspaces((view) => view.selected?.workspaceId !== engine);
          const cache = yield* Cache;
          return {
            workspaces: (yield* cache.workspaces(ada.id)).map((workspace) => workspace.name),
            channels: yield* cache.channels(ada.id, engine),
            messages: cachedMessages(
              yield* cache.newestMessages(
                { accountId: ada.id, workspaceId: engine, channelId: general.id },
                50,
              ),
            ),
          };
        }),
      );
      assert.notInclude(cached.workspaces, "Analytical Engine");
      assert.deepStrictEqual(cached.channels, []);
      assert.deepStrictEqual(cached.messages, []);
    }),
  );

  it.effect("drops a workspace a rename was refused for, even when the reload fails", () =>
    Effect.gen(function* () {
      const { world, engine, general } = cachedWorld();
      const [rail, cached, messages] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          world.server.workspaces
            .find((workspace) => workspace.id === engine)
            ?.roles.delete(ada.id);
          // The connection drops right after the rename's answer: every
          // load of the workspace list fails from here on.
          const answering = world.server.answer;
          world.server.answer = (input, init) =>
            requestUrl(input).pathname === "/api/workspaces" && (init?.method ?? "GET") === "GET"
              ? Promise.resolve(new Response("{}", { status: 503 }))
              : answering(input, init);
          const workspaces = yield* Workspaces;
          yield* workspaces.rename(ada.id, engine, "Difference Engine");
          yield* settleMany;
          const cache = yield* Cache;
          return [
            yield* workspaces.view,
            (yield* cache.workspaces(ada.id)).map((workspace) => workspace.id),
            cachedMessages(
              yield* cache.newestMessages(
                { accountId: ada.id, workspaceId: engine, channelId: general.id },
                50,
              ),
            ),
          ] as const;
        }),
      );
      assert.notInclude(workspaceNamesOf(rail), "Analytical Engine");
      assert.include(workspaceNamesOf(rail), "Compilers");
      assert.notInclude(cached, engine);
      assert.deepStrictEqual(messages, []);
    }),
  );
});

describe("Answers that say something is gone", () => {
  it.effect("the latest sequences drop a channel removed in a workspace not on screen", () =>
    Effect.gen(function* () {
      const { world, routes, token, engine, compilers, general, messageRoutes } = cachedWorld();
      const secret = routes.addChannel(compilers, "secret", "private", [ada, grace], grace);
      messageRoutes.post(secret, grace, "Secret 1");
      const secretKey = { accountId: ada.id, workspaceId: compilers, channelId: secret.id };
      const [before, after, messages] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openChannel(compilers, secret.id);
          yield* openChannel(engine, general.id);
          const listed = yield* cachedChannelNames(compilers);
          // Removed while the Analytical Engine is on screen: nothing
          // loads Compilers' channel list.
          secret.members.delete(ada.id);
          yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, compilers);
          return [
            listed,
            yield* cachedChannelNames(compilers),
            cachedMessages(yield* (yield* Cache).newestMessages(secretKey, 50)),
          ] as const;
        }),
      );
      assert.include(before, "secret");
      assert.notInclude(after, "secret");
      assert.include(after, "general");
      assert.deepStrictEqual(messages, []);
    }),
  );

  it.effect("a refusal that comes back after switching away still cleans the cache", () =>
    Effect.gen(function* () {
      for (const removal of ["channel", "workspace"] as const) {
        const { world, routes, engine, compilers, general, messageRoutes } = cachedWorld();
        const compilersWorkspace = world.server.workspaces.find(
          (candidate) => candidate.id === compilers,
        );
        if (compilersWorkspace === undefined) throw new Error("No workspace");
        const compilersGeneral = routes.generalOf(compilersWorkspace);
        const secret = routes.addChannel(compilers, "secret", "private", [ada, grace], grace);
        messageRoutes.post(secret, grace, "Secret 1");
        const cached = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            yield* openChannel(compilers, secret.id);
            yield* openChannel(compilers, compilersGeneral.id);
            // #secret opens again from the cache, and asks the server for
            // what is newer; that request is held.
            const held = holdRequests(world, messagesPath(compilers, secret.id));
            yield* (yield* Channels).select(ada.id, compilers, secret.id);
            yield* waitForMessages(() => held.held() === 1);
            // The person switches to the other workspace, then is removed.
            yield* openChannel(engine, general.id);
            if (removal === "channel") {
              secret.members.delete(ada.id);
            } else {
              compilersWorkspace.roles.delete(ada.id);
            }
            held.release();
            const cache = yield* Cache;
            return removal === "channel"
              ? yield* waitForCache(
                  cachedChannelNames(compilers),
                  (names) => !names.includes("secret"),
                )
              : yield* waitForCache(
                  cache
                    .workspaces(ada.id)
                    .pipe(Effect.map((workspaces) => workspaces.map((workspace) => workspace.id))),
                  (ids) => !ids.includes(compilers),
                );
          }),
        );
        assert.notInclude(cached, removal === "channel" ? "secret" : compilers, removal);
      }
    }),
  );

  it.effect("a channel action refused after switching away still cleans the cache", () =>
    Effect.gen(function* () {
      for (const removal of ["channel", "workspace"] as const) {
        const { world, routes, engine, compilers, general } = cachedWorld();
        const compilersWorkspace = world.server.workspaces.find(
          (candidate) => candidate.id === compilers,
        );
        if (compilersWorkspace === undefined) throw new Error("No workspace");
        const secret = routes.addChannel(compilers, "secret", "private", [ada, grace], grace);
        const [view, cachedChannels, cachedWorkspaces] = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            yield* openChannel(compilers, secret.id);
            // A rename of #secret is sent, and held until the person has
            // switched to the other workspace and lost #secret, or Compilers.
            const held = holdRequests(world, `/api/workspaces/${compilers}/channels/${secret.id}`);
            const channels = yield* Channels;
            const renaming = yield* Effect.forkChild(
              channels.rename(ada.id, compilers, secret.id, "hidden"),
            );
            yield* waitForChannels(() => held.held() === 1);
            yield* openChannel(engine, general.id);
            if (removal === "channel") {
              secret.members.delete(ada.id);
            } else {
              compilersWorkspace.roles.delete(ada.id);
            }
            held.release();
            yield* Fiber.join(renaming);
            yield* settleMany;
            return [
              yield* channels.view,
              yield* cachedChannelNames(compilers),
              (yield* (yield* Cache).workspaces(ada.id)).map((workspace) => workspace.id),
            ] as const;
          }),
        );
        if (removal === "channel") {
          assert.notInclude(cachedChannels, "secret");
          assert.include(cachedChannels, "general");
        } else {
          assert.notInclude(cachedWorkspaces, compilers);
        }
        // The notice is only for what is on screen.
        assert.strictEqual(view.workspace?.workspaceId, engine, removal);
        assert.isNull(view.notice, removal);
      }
    }),
  );

  it.effect("a channel list answered before a channel was refused does not bring it back", () =>
    Effect.gen(function* () {
      const { world, routes, token, engine, compilers, general, messageRoutes } = cachedWorld();
      const compilersWorkspace = world.server.workspaces.find(
        (candidate) => candidate.id === compilers,
      );
      if (compilersWorkspace === undefined) throw new Error("No workspace");
      const compilersGeneral = routes.generalOf(compilersWorkspace);
      const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
      messageRoutes.post(plans, grace, "Plans 1");
      const [shown, cached] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openChannel(engine, plans.id);
          yield* openChannel(engine, general.id);
          yield* openChannel(compilers, compilersGeneral.id);
          // Back to the Analytical Engine: it opens from the cache with its
          // channel list loading. That list is answered with #plans just
          // before Ada loses it, and arrives late.
          const list = delayAnswer(world, `/api/workspaces/${engine}/channels`);
          yield* (yield* Workspaces).select(ada.id, engine);
          yield* waitForChannels(() => list.answered());
          const channels = yield* Channels;
          assert.strictEqual((yield* channels.view).workspace?.status, "loading");
          // A call on #plans (a catch-up, say) is refused meanwhile.
          plans.members.delete(ada.id);
          yield* channels.channelGone({ accountId: ada.id, token }, engine, plans.id);
          yield* waitForChannels(
            (view) => view.workspace?.channels.every((channel) => channel.id !== plans.id) ?? false,
          );
          list.release();
          yield* settleMany;
          return [
            yield* waitForChannels((view) => view.workspace?.status === "loaded"),
            yield* cachedChannelNames(engine),
          ] as const;
        }),
      );
      assert.notInclude(channelNamesOf(shown) ?? [], "plans");
      assert.notInclude(cached, "plans");
      assert.include(cached, "general");
    }),
  );

  it.effect("a refusal sent with a token from before a new sign-in changes nothing", () =>
    Effect.gen(function* () {
      const { world, token, engine, general } = cachedWorld();
      const [rail, channelNames, cachedWorkspaces, cachedChannels] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          // Ada signs in again: the old token is no longer hers here.
          const accounts = yield* Accounts;
          yield* accounts.startSignIn;
          const opened = world.browser.opened.at(-1) ?? "";
          yield* accounts.completeSignIn(contentsOf(world.server.issueCode(opened, ada)));
          yield* waitForChannels((view) => view.workspace?.status === "loaded");
          // Late refusals of calls sent with the old token.
          const oldSession = { accountId: ada.id, token };
          const channels = yield* Channels;
          yield* channels.channelGone(oldSession, engine, general.id);
          yield* channels.workspaceGone(oldSession, engine);
          yield* (yield* Workspaces).workspaceGone(oldSession, engine);
          yield* settleMany;
          return [
            yield* (yield* Workspaces).view,
            channelNamesOf(yield* channels.view),
            yield* (yield* Cache).workspaces(ada.id),
            yield* cachedChannelNames(engine),
          ] as const;
        }),
      );
      assert.include(workspaceNamesOf(rail), "Analytical Engine");
      assert.include(channelNames ?? [], "general");
      assert.include(
        cachedWorkspaces.map((workspace) => workspace.id),
        engine,
      );
      assert.include(cachedChannels, "general");
    }),
  );

  it.effect(
    "a refusal sent with the account's token counts while that token is checked again",
    () =>
      Effect.gen(function* () {
        const { world, token, engine, compilers, design } = cachedWorld();
        const [rail, channelNames, cachedWorkspaces, cachedChannels] = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            assert.include(yield* cachedChannelNames(engine), "design");
            // The accounts are checked again, and the check is held: the
            // token is `checking`, but it is still Ada's.
            const held = holdRequests(world, "/api/me");
            const accounts = yield* Accounts;
            const checking = yield* Effect.forkChild(accounts.checkAccounts);
            yield* waitForView((view) =>
              view.accounts.every((account) => account.status === "checking"),
            );
            // Refusals of calls sent with that token: #design is gone, and
            // Ada left Compilers.
            const session = { accountId: ada.id, token };
            const channels = yield* Channels;
            const workspaces = yield* Workspaces;
            yield* channels.channelGone(session, engine, design.id);
            yield* workspaces.workspaceGone(session, compilers);
            const result = [
              yield* workspaces.view,
              channelNamesOf(yield* channels.view),
              yield* (yield* Cache).workspaces(ada.id),
              yield* cachedChannelNames(engine),
            ] as const;
            held.release();
            yield* Fiber.join(checking);
            return result;
          }),
        );
        assert.notInclude(workspaceNamesOf(rail), "Compilers");
        assert.include(workspaceNamesOf(rail), "Analytical Engine");
        assert.notInclude(channelNames ?? [], "design");
        assert.notInclude(
          cachedWorkspaces.map((workspace) => workspace.id),
          compilers,
        );
        assert.notInclude(cachedChannels, "design");
        assert.include(cachedChannels, "general");
      }),
  );

  it.effect("a late channel refusal gives way to a channel list saved since it was sent", () =>
    Effect.gen(function* () {
      const { world, routes, engine, general, messageRoutes } = cachedWorld();
      const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
      messageRoutes.post(plans, grace, "Plans 1");
      const [shown, cached] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openChannel(engine, plans.id);
          yield* openChannel(engine, general.id);
          // #plans opens again; its request is refused (Ada was removed for
          // a moment), and the refusal arrives late.
          plans.members.delete(ada.id);
          const refusal = delayAnswer(world, messagesPath(engine, plans.id));
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, plans.id);
          yield* waitForMessages(() => refusal.answered());
          // Added back, and a channel list with #plans is saved meanwhile.
          plans.members.add(ada.id);
          yield* channels.select(ada.id, engine, general.id);
          yield* waitForChannels(
            (view) =>
              view.workspace?.status === "loaded" &&
              view.workspace.selectedChannelId === general.id,
          );
          refusal.release();
          yield* settleMany;
          return [channelNamesOf(yield* channels.view), yield* cachedChannelNames(engine)] as const;
        }),
      );
      assert.include(shown ?? [], "plans");
      assert.include(cached, "plans");
    }),
  );

  it.effect("a send's answer after switching away never replaces the cached history", () =>
    Effect.gen(function* () {
      const { world, engine, general, design, messageRoutes } = cachedWorld();
      const generalKey = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      const cached = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const messages = yield* Messages;
          const held = holdRequests(world, messagesPath(engine, general.id));
          const sending = yield* Effect.forkChild(
            messages.send(ada.id, engine, general.id, "Sent while switching", null),
          );
          yield* waitForMessages(() => held.held() === 1);
          yield* (yield* Channels).select(ada.id, engine, design.id);
          yield* waitForMessages((view) => view.channel?.channelId === design.id);
          // Grace posts before the send reaches the server.
          messageRoutes.post(general, grace, "Meanwhile");
          held.release();
          yield* Fiber.join(sending);
          return cachedMessages(yield* (yield* Cache).newestMessages(generalKey, 50));
        }),
      );
      // The answer alone (sequence 4) would have left a gap after 2.
      assert.deepStrictEqual(
        cached.map((message) => message.text),
        ["Hello from Grace", "Hello from Ada"],
      );
    }),
  );
});

const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SendMessageRequest));

/** The `clientMessageId`s sent to `requestPath`, in orderOf. */
/** Whether Ada's cache file holds unsent messages and no server copy. */
const holdsOnlyItsQueue = (folder: string) =>
  existsSync(cacheFileOf(folder)) &&
  countCachedRows(folder, ada.id, "unsent_messages") > 0 &&
  ["workspaces", "channels", "messages", "authors"].every(
    (table) => countCachedRows(folder, ada.id, table) === 0,
  );

const sentIds = (world: TestWorld, requestPath: string) =>
  world.server.requests
    .filter((request) => request.method === "POST" && request.path.split("?")[0] === requestPath)
    .map((request) => decodeSent(request.body).clientMessageId);

describe("Offline sending with the cache", () => {
  it.effect("keeps what was written offline across a restart, and sends it in orderOf", () =>
    Effect.gen(function* () {
      const { folder, world, engine, general, messageRoutes } = cachedWorld();
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          world.server.mode = "down";
          const messages = yield* Messages;
          const key = (yield* messages.view).channel;
          yield* messages.send(ada.id, key?.workspaceId ?? "", general.id, "Written offline", null);
          yield* messages.send(ada.id, key?.workspaceId ?? "", general.id, "And this too", null);
          yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
        }),
      );
      assert.isTrue(existsSync(cacheFileOf(folder)));
      // The app quit; the server is back when it starts again. It answers
      // once the queue was seen, which is gone as soon as it does.
      world.server.mode = "up";
      const held = holdRequests(world, messagesPath(engine, general.id));
      const [first, after] = yield* start(
        world,
        Effect.gen(function* () {
          const shown = yield* waitForMessages((view) => view.unsentCounts.length > 0);
          held.release();
          return [shown, yield* waitForMessages((view) => view.unsentCounts.length === 0)] as const;
        }),
      );
      assert.deepStrictEqual(
        first.unsentCounts.map((count) => count.waiting),
        [2],
      );
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello from Grace", "Hello from Ada", "Written offline", "And this too"],
      );
      assert.deepStrictEqual(textsOf(after)?.slice(-2), ["Written offline", "And this too"]);
    }),
  );

  it.effect(
    "sends a queue an earlier run left by itself once an account that started offline is reachable",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = cachedWorld();
        yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            world.server.mode = "down";
            yield* (yield* Messages).send(ada.id, engine, general.id, "Written offline", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
          }),
        );
        // Zeke starts again with no connection; the window does nothing.
        const pauses = watchPauses();
        const view = yield* start(
          world,
          Effect.gen(function* () {
            yield* waitForView((current) => current.accounts[0]?.status === "unreachable");
            yield* waitForMessages((current) => current.unsentCounts[0]?.waiting === 1);
            world.server.mode = "up";
            // `Accounts` checks an unreachable account again by itself.
            yield* pauses.began(firstRecheckPause);
            yield* TestClock.adjust(firstRecheckPause);
            yield* waitForView((current) => current.accounts[0]?.status === "signed-in");
            return yield* waitForMessages((current) => current.unsentCounts.length === 0);
          }),
        ).pipe(
          // No randomness: the first pause is exactly `firstRecheckPause`.
          Effect.provideService(Random.Random, {
            nextDoubleUnsafe: () => 0.5,
            nextIntUnsafe: () => 0,
          }),
          pauses.watch,
        );
        assert.deepStrictEqual(view.unsentCounts, []);
        assert.deepStrictEqual(
          messageRoutes.messagesOf(general.id).map((message) => message.text),
          ["Hello from Grace", "Hello from Ada", "Written offline"],
        );
      }),
  );

  it.effect(
    "sends nothing while the file holding older unsent messages cannot be read, then sends in orderOf",
    () =>
      Effect.gen(function* () {
        const { folder, world, engine, general, messageRoutes } = cachedWorld();
        // An earlier run left one unsent message in Ada's file.
        const fileName = cacheFileName(ada.id);
        writeQueueFile(
          folder,
          fileName,
          [
            {
              accountId: ada.id,
              workspaceId: engine,
              channelId: general.id,
              clientMessageId: crypto.randomUUID(),
              text: "Older",
              status: "waiting",
              problem: null,
              workspaceName: "Analytical Engine",
              channelName: "general",
              reply: null,
            },
          ],
          undefined,
          noCarriedDocs,
        );
        renameCacheFile(folder, queueFileName(fileName), fileName);
        // Another program holds the file as Zeke starts.
        const raw = new DatabaseSync(cacheFileOf(folder));
        // An exclusive lock keeps even readers out, in WAL mode too.
        raw.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
        raw.exec("UPDATE unsent_messages SET status = status");
        const [unchecked, sentWhileBusy] = yield* start(
          world,
          Effect.gen(function* () {
            yield* waitForView((view) => view.accounts[0]?.status === "signed-in");
            yield* waitForChannels((view) => view.workspace?.status === "loaded");
            yield* waitForMessages((view) => view.channel?.channelId === general.id);
            yield* (yield* Messages).send(ada.id, engine, general.id, "Newer", null);
            const busyView = yield* waitForMessages((view) => view.uncheckedAccounts.length > 0);
            yield* settleMany;
            const sent = messageRoutes.messagesOf(general.id).length;
            raw.exec("COMMIT");
            raw.close();
            // The file is read again after the pause, and both go.
            yield* TestClock.adjust("2 seconds");
            yield* waitForMessages(
              (view) => view.unsentCounts.length === 0 && view.uncheckedAccounts.length === 0,
            );
            return [busyView.uncheckedAccounts, sent] as const;
          }),
        );
        assert.deepStrictEqual(unchecked, [ada.id]);
        // Only the two messages there were before.
        assert.strictEqual(sentWhileBusy, 2);
        assert.deepStrictEqual(
          messageRoutes.messagesOf(general.id).map((message) => message.text),
          ["Hello from Grace", "Hello from Ada", "Older", "Newer"],
        );
      }),
  );

  it.effect("sends nothing twice when the app quit between the server saving and the answer", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = cachedWorld();
      const requestPath = messagesPath(engine, general.id);
      const answering = world.server.answer;
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          // The server saves the send, but its answer never arrives.
          world.server.answer = async (input, init) => {
            const response = await answering(input, init);
            if (init?.method === "POST" && requestUrl(input).pathname === requestPath) {
              throw new TypeError("fetch failed");
            }
            return response;
          };
          yield* (yield* Messages).send(ada.id, engine, general.id, "Saved, unheard", null);
          yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
        }),
      );
      world.server.answer = answering;
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* waitForMessages((current) => current.unsentCounts.length === 0);
          return yield* waitForMessages((current) =>
            (textsOf(current) ?? []).includes("Saved, unheard"),
          );
        }),
      );
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello from Grace", "Hello from Ada", "Saved, unheard"],
      );
      assert.deepStrictEqual(
        textsOf(view)?.filter((text) => text === "Saved, unheard"),
        ["Saved, unheard"],
      );
      // Any send again carried the same id.
      assert.strictEqual(new Set(sentIds(world, requestPath)).size, 1);
    }),
  );

  it.effect(
    "keeps unsent messages on the disk, and nothing else, when the server ends the session, across a restart, until a new sign-in sends them",
    () =>
      Effect.gen(function* () {
        const { folder, world, token, engine, general, messageRoutes } = cachedWorld();
        const whileSignedOut = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            world.server.mode = "down";
            const messages = yield* Messages;
            yield* messages.send(ada.id, engine, general.id, "Before the 401", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            // The session ended on the server meanwhile.
            world.server.sessions.delete(token);
            world.server.mode = "up";
            const accounts = yield* Accounts;
            yield* accounts.checkAccounts;
            yield* waitForView((view) => view.accounts[0]?.status === "signed-out");
            yield* waitForMessages(() => holdsOnlyItsQueue(folder));
            return yield* waitForMessages((current) => current.channel === null);
          }),
        );
        assert.deepStrictEqual(
          whileSignedOut.unsentCounts.map((count) => count.waiting),
          [1],
        );
        // The server copies left the disk; the unsent message did not.
        assert.strictEqual(countCachedRows(folder, ada.id, "unsent_messages"), 1);
        for (const table of ["workspaces", "channels", "messages", "authors"]) {
          assert.strictEqual(countCachedRows(folder, ada.id, table), 0, table);
        }
        // Zeke quits and starts again, the account still signed out: the
        // message waits, counted for the account, and is not sent.
        const requestPath = messagesPath(engine, general.id);
        const sendsBefore = sentIds(world, requestPath).length;
        yield* start(
          world,
          Effect.gen(function* () {
            const view = yield* waitForMessages((current) => current.unsentCounts.length === 1);
            assert.strictEqual(view.channel, null);
            assert.strictEqual(sentIds(world, requestPath).length, sendsBefore);
            const accounts = yield* Accounts;
            yield* accounts.startSignIn;
            yield* accounts.completeSignIn(
              contentsOf(world.server.issueCode(world.browser.opened.at(-1) ?? "", ada)),
            );
            yield* waitForMessages((current) => current.unsentCounts.length === 0);
          }),
        );
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-1),
          ["Before the 401"],
        );
      }),
  );

  it.effect(
    "keeps unsent messages at a start where sign-ins are not remembered, and sends them after a new sign-in",
    () =>
      Effect.gen(function* () {
        const { folder, world, engine, general, messageRoutes } = cachedWorld();
        yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            world.server.mode = "down";
            yield* (yield* Messages).send(ada.id, engine, general.id, "Written on Linux", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
          }),
        );
        // The next run remembers no account (Linux, or an accounts file
        // that cannot be read): the sweep keeps only the unsent message.
        world.server.mode = "up";
        world.file.contents = undefined;
        yield* start(
          world,
          Effect.gen(function* () {
            yield* waitForView((view) => view.accounts.length === 0);
            assert.isTrue(holdsOnlyItsQueue(folder));
            assert.strictEqual(countCachedRows(folder, ada.id, "unsent_messages"), 1);
            assert.strictEqual(countCachedRows(folder, ada.id, "messages"), 0);
            const accounts = yield* Accounts;
            yield* accounts.startSignIn;
            yield* accounts.completeSignIn(
              contentsOf(world.server.issueCode(world.browser.opened.at(-1) ?? "", ada)),
            );
            yield* waitForMessages(
              (current) =>
                current.unsentCounts.length === 0 &&
                messageRoutes.messagesOf(general.id).some((m) => m.text === "Written on Linux"),
            );
          }),
        );
      }),
  );

  it.effect("deletes a channel's unsent messages when the person leaves it", () =>
    Effect.gen(function* () {
      const { world, engine, design } = cachedWorld();
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openChannel(engine, design.id);
          answerSendsWith(world.server, 403);
          yield* (yield* Messages).send(ada.id, engine, design.id, "Refused", null);
          yield* waitForMessages((current) => current.unsentCounts[0]?.notSent === 1);
          yield* (yield* Channels).leave(ada.id, engine, design.id);
          return yield* waitForMessages((current) => current.unsentCounts.length === 0);
        }),
      );
      assert.deepStrictEqual(view.unsentCounts, []);
      const cache = yield* start(
        world,
        Effect.flatMap(Cache, (found) => found.allUnsent),
      );
      assert.deepStrictEqual(cache, []);
    }),
  );
});

/** An unsent message an earlier run left for Ada in general. */
const older = (engine: string, generalId: string) => ({
  accountId: ada.id,
  workspaceId: engine,
  channelId: generalId,
  clientMessageId: crypto.randomUUID(),
  text: "Older",
  status: "waiting" as const,
  problem: null,
  workspaceName: "Analytical Engine",
  channelName: "general",
  reply: null,
});

/**
 * One start with the cache folder at `mode`, in which Ada sends "Newer":
 * what the server holds, the folder's names and the messages view once
 * the timers had time to send.
 */
const sendWithFolderAt = (
  { folder, world, engine, general, messageRoutes }: ReturnType<typeof cachedWorld>,
  mode: number,
) =>
  Effect.gen(function* () {
    const before = readdirSync(folder).toSorted();
    chmodSync(folder, mode);
    const view = yield* start(
      world,
      Effect.gen(function* () {
        yield* loadedFromServer;
        yield* (yield* Messages).send(ada.id, engine, general.id, "Newer", null);
        yield* settleMany;
        yield* TestClock.adjust("2 minutes");
        yield* settleMany;
        return yield* waitForMessages((current) => current.unsentCounts.length > 0);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => chmodSync(folder, 0o700))));
    return {
      before,
      after: readdirSync(folder).toSorted(),
      view,
      sent: messageRoutes.messagesOf(general.id).map((message) => message.text),
    };
  });

describe("A cache folder Zeke cannot list or search, or that is a file", () => {
  it.effect("starts, loads from the server and sends, with a file where the folder should be", () =>
    Effect.gen(function* () {
      const { folder, world, engine, general, messageRoutes } = cachedWorld();
      writeFileSync(folder, "not a folder");
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* (yield* Messages).send(ada.id, engine, general.id, "Sent without a cache", null);
          yield* waitForMessages((view) => view.unsentCounts.length === 0);
        }),
      );
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello from Grace", "Hello from Ada", "Sent without a cache"],
      );
      assert.strictEqual(readFileSync(folder, "utf8"), "not a folder");
    }),
  );

  // Root reads any folder, whatever its mode.
  const isRoot = process.getuid?.() === 0;

  it.effect.skipIf(isRoot)(
    "sends nothing while a folder it cannot list may hold the queue an earlier run left",
    () =>
      Effect.gen(function* () {
        const world = cachedWorld();
        const fileName = cacheFileName(ada.id);
        writeQueueFile(
          world.folder,
          fileName,
          [older(world.engine, world.general.id)],
          undefined,
          noCarriedDocs,
        );
        renameCacheFile(world.folder, queueFileName(fileName), fileName);
        const seen = yield* sendWithFolderAt(world, 0o000);
        // "Older" may be in the file: "Newer" waits rather than go first.
        assert.deepStrictEqual(seen.sent, ["Hello from Grace", "Hello from Ada"]);
        assert.deepStrictEqual(seen.view.uncheckedAccounts, [ada.id]);
        assert.deepStrictEqual(seen.after, seen.before);
      }),
  );

  for (const [what, mode] of [
    ["list", 0o000],
    ["search", 0o600],
  ] as const) {
    it.effect.skipIf(isRoot)(
      `leaves a queue-only file in a folder it cannot ${what} alone, and sends nothing after it`,
      () =>
        Effect.gen(function* () {
          const world = cachedWorld();
          // A reduction to the queue stopped before installing it.
          writeQueueFile(
            world.folder,
            cacheFileName(ada.id),
            [older(world.engine, world.general.id)],
            undefined,
            noCarriedDocs,
          );
          const seen = yield* sendWithFolderAt(world, mode);
          assert.deepStrictEqual(seen.sent, ["Hello from Grace", "Hello from Ada"]);
          assert.deepStrictEqual(seen.view.uncheckedAccounts, [ada.id]);
          // No new file beside it, and the queue-only file untouched.
          assert.deepStrictEqual(seen.after, seen.before);
          assert.deepStrictEqual(seen.before, [queueFileName(cacheFileName(ada.id))]);
        }),
    );
  }
});

describe("Logging with the cache", () => {
  it.effect("never logs a message's text, even when the cache fails", () =>
    Effect.gen(function* () {
      const { folder, world, engine, general, messageRoutes } = cachedWorld();
      const secret = "zq-distinctive-message-text-31337";
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          // Someone breaks the file under the running app.
          const database = new DatabaseSync(cacheFileOf(folder));
          database.exec("DROP TABLE messages");
          database.close();
          messageRoutes.post(general, grace, `Grace wrote ${secret}`);
          const messages = yield* Messages;
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(30),
          );
          yield* messages.send(ada.id, engine, general.id, `Ada wrote ${secret}`, null);
          return yield* waitForMessages((view) => view.channel?.messages.length === 4);
        }),
      ).pipe(Effect.provide(Logger.layer([collectLogs])));
      assert.isTrue(logLines.some((line) => line.includes("The local cache failed")));
      for (const line of logLines) {
        assert.notInclude(line, secret);
      }
    }),
  );
});

describe("Conversations in the cache", () => {
  it.effect("opens a conversation offline from the cache, with its people and history line", () =>
    Effect.gen(function* () {
      const { world, engine, routes, messageRoutes } = cachedWorld();
      const withGrace = routes.addConversation(engine, [grace, ada], grace).conversation;
      messageRoutes.post(withGrace, grace, "Hi Ada");
      messageRoutes.post(withGrace, grace, "", crypto.randomUUID(), {
        people: [ada],
        sharedHistory: false,
      });
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* (yield* Channels).select(ada.id, engine, withGrace.id);
          yield* waitForMessages(
            (view) => view.channel?.channelId === withGrace.id && view.channel.status === "loaded",
          );
        }),
      );
      world.server.mode = "down";
      const [channelsView, messagesView] = yield* start(
        world,
        Effect.gen(function* () {
          yield* waitForView((view) =>
            view.accounts.every((account) => account.status === "unreachable"),
          );
          yield* waitForChannels((view) => view.workspace?.status === "unreachable");
          // Selecting needs no server: the list came from the cache.
          yield* (yield* Channels).select(ada.id, engine, withGrace.id);
          return [
            yield* (yield* Channels).view,
            yield* waitForMessages(
              (view) =>
                view.channel?.channelId === withGrace.id && view.channel.status === "unreachable",
            ),
          ] as const;
        }),
      );
      const listed = channelsView.workspace?.channels.find(
        (channel) => channel.id === withGrace.id,
      );
      assert.deepStrictEqual(
        listed?.conversation?.people.map((person) => [person.name, person.isYou]),
        [
          ["Grace", false],
          ["Ada", true],
        ],
      );
      assert.strictEqual(channelsView.workspace?.selectedChannelId, withGrace.id);
      assert.deepStrictEqual(
        messagesView.channel?.messages.map((message) => [message.text, message.event]),
        [
          ["Hi Ada", null],
          ["", { people: [{ userId: ada.id, name: ada.name }], sharedHistory: false }],
        ],
      );
    }),
  );

  it.effect("takes a conversation hidden elsewhere out of the cache, with its messages", () =>
    Effect.gen(function* () {
      const { world, engine, routes, messageRoutes } = cachedWorld();
      const withGrace = routes.addConversation(engine, [grace, ada], grace).conversation;
      messageRoutes.post(withGrace, grace, "Hi Ada");
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* (yield* Channels).select(ada.id, engine, withGrace.id);
          yield* waitForMessages(
            (view) => view.channel?.channelId === withGrace.id && view.channel.status === "loaded",
          );
        }),
      );
      // Hidden on another computer.
      withGrace.hiddenAfter.set(ada.id, 1);
      const [ids, rows] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const cache = yield* Cache;
          const kept = yield* waitForCache(
            cache.channels(ada.id, engine),
            (channels) => !channels.some((channel) => channel.id === withGrace.id),
          );
          return [
            kept.map((channel) => channel.id),
            cachedMessages(
              yield* cache.newestMessages(
                { accountId: ada.id, workspaceId: engine, channelId: withGrace.id },
                10,
              ),
            ),
          ] as const;
        }),
      );
      assert.notInclude(ids, withGrace.id);
      assert.deepStrictEqual(rows, []);
    }),
  );

  it.effect(
    "shows a refused message of a hidden conversation in Messages not sent after a restart offline, with Delete",
    () =>
      Effect.gen(function* () {
        const { world, engine, routes, messageRoutes } = cachedWorld();
        const withGrace = routes.addConversation(engine, [grace, ada], grace).conversation;
        messageRoutes.post(withGrace, grace, "Hi Ada");
        const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
        if (workspace === undefined) throw new Error("No workspace");
        yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            const channels = yield* Channels;
            yield* channels.select(ada.id, engine, withGrace.id);
            yield* waitForMessages(
              (view) =>
                view.channel?.channelId === withGrace.id && view.channel.status === "loaded",
            );
            // Grace left: the server refuses the message.
            workspace.roles.delete(grace.id);
            yield* (yield* Messages).send(ada.id, engine, withGrace.id, "Are you there?", null);
            yield* waitForMessages((view) => view.channel?.unsent[0]?.status === "not-sent");
            yield* channels.hideConversation(ada.id, engine, withGrace.id);
            yield* waitForCache(
              (yield* Cache).channels(ada.id, engine),
              (cached) => !cached.some((channel) => channel.id === withGrace.id),
            );
          }),
        );
        // The app quit; it starts again with the server out of reach.
        world.server.mode = "down";
        const [shown, afterDelete, queue] = yield* start(
          world,
          Effect.gen(function* () {
            yield* waitForChannels((view) => view.workspace?.status === "unreachable");
            const messages = yield* Messages;
            const view = yield* waitForMessages((current) => current.goneUnsent.length === 1);
            yield* messages.deleteGone(ada.id, [view.goneUnsent[0]?.clientMessageId ?? ""]);
            return [
              view,
              yield* waitForMessages((current) => current.goneUnsent.length === 0),
              yield* (yield* Cache).unsentMessages(ada.id),
            ] as const;
          }),
        );
        assert.deepStrictEqual(
          shown.goneUnsent.map((row) => [row.text, row.channelName, row.canTryAgain]),
          [["Are you there?", "@Grace", true]],
        );
        assert.deepStrictEqual(afterDelete.unsentCounts, []);
        assert.deepStrictEqual(queue, []);
      }),
  );

  it.effect(
    "purges cached workspace, channels, messages, and unsent drafts on delete while keeping sibling workspaces",
    () =>
      Effect.gen(function* () {
        const { world, engine, compilers, general, routes, messageRoutes } = cachedWorld();
        const compilersWorkspace = world.server.workspaces.find((w) => w.id === compilers);
        if (compilersWorkspace === undefined) throw new Error("No compilers workspace");
        const compilersGeneral = routes.generalOf(compilersWorkspace);
        messageRoutes.post(compilersGeneral, grace, "Compilers note");

        const result = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            const workspaces = yield* Workspaces;
            const messages = yield* Messages;
            const cache = yield* Cache;

            // Visit Compilers so its channels and messages are cached too.
            yield* workspaces.select(ada.id, compilers);
            yield* waitForMessages(
              (view) =>
                view.channel?.channelId === compilersGeneral.id && view.channel.status === "loaded",
            );

            // Switch back to Analytical Engine and create an unsent draft (offline).
            yield* workspaces.select(ada.id, engine);
            yield* waitForMessages(
              (view) => view.channel?.channelId === general.id && view.channel.status === "loaded",
            );
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, general.id, "Unsent before delete", null);
            yield* waitForCache(cache.unsentMessages(ada.id), (rows) => rows.length === 1);
            world.server.mode = "up";

            // Delete Analytical Engine.
            yield* workspaces.delete(ada.id, engine);
            yield* waitForWorkspaces(
              (view) =>
                !view.accounts.some((account) =>
                  account.workspaces.some((workspace) => workspace.id === engine),
                ),
            );

            return {
              engineChannels: yield* cache.channels(ada.id, engine),
              engineMessages: cachedMessages(
                yield* cache.newestMessages(
                  { accountId: ada.id, workspaceId: engine, channelId: general.id },
                  10,
                ),
              ),
              unsent: yield* cache.unsentMessages(ada.id),
              compilersChannels: yield* cache.channels(ada.id, compilers),
              compilersMessages: cachedMessages(
                yield* cache.newestMessages(
                  { accountId: ada.id, workspaceId: compilers, channelId: compilersGeneral.id },
                  10,
                ),
              ),
            };
          }),
        );

        assert.deepStrictEqual(result.engineChannels, []);
        assert.deepStrictEqual(result.engineMessages, []);
        assert.deepStrictEqual(result.unsent, []);
        assert.isAbove(result.compilersChannels.length, 0);
        assert.deepStrictEqual(
          result.compilersMessages.map((row) => row.text),
          ["Compilers note"],
        );
      }),
  );
});
