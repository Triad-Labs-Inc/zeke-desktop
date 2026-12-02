import { asPosition } from "../src/main/cache/messageRuns.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  type MessagesViewEncoded,
  SendMessageRequest,
  workspaceChannelsPath,
  type WorkspacesView,
} from "@zeke/shared";
import { Effect, Fiber, Layer, Logger, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels, notices as channelNotices } from "../src/main/channels/Channels.ts";
import type { Members } from "../src/main/members/Members.ts";
import { catchUpPageSize, maxCatchUpPages } from "../src/main/messages/messageLists.ts";
import { Messages, notices } from "../src/main/messages/Messages.ts";
import {
  firstSendRetryPause,
  goneNotice,
  longestSendRetryPause,
  maxUnexpectedAnswers,
  problemSentences,
  recentSuccessWindow,
} from "../src/main/messages/sendQueue.ts";
import {
  firstPausedProbePause,
  longestPausedProbePause,
  pausedProbePause,
} from "../src/main/messages/sendPauses.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  contentsOf,
  grace,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  answerSendsWith,
  installMessageRoutes,
  makeMessagesWorld,
  type MessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";
import { waitUntil } from "./liveFakes.ts";
import { withoutPositions } from "./threadsFakes.ts";

/** More messages than the catch-up pages in a row bring before the newest page instead. */
const farBehind = catchUpPageSize * maxCatchUpPages;

type Services = Messages | Channels | Members | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

/** Signs `users` in on this computer, each with a session the fake server knows. */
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

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member.
 * Besides "general" it has #design, public, with both, #lounge, public,
 * with Grace only, and #plans, private, with both. "general" holds two
 * messages: one by Grace, then one by Ada.
 */
const adaWorld = (options: Parameters<typeof makeWorld>[0] = {}) => {
  const world = makeWorld(options);
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const [adaToken = ""] = signedIn(world, [ada]);
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const design = routes.addChannel(engine, "design", "public", [ada, grace], grace);
  const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  messageRoutes.post(general, grace, "Hello from Grace");
  messageRoutes.post(general, ada, "Hello from Ada");
  return {
    world,
    routes,
    messageRoutes,
    adaToken,
    engine,
    compilers,
    general,
    design,
    lounge,
    plans,
  };
};

/**
 * The cache every test uses (`Cache.disabled`), except that whether an
 * account's file may hold unsent messages not read yet (`queueUnread`) is
 * `unread.value`.
 */
const cacheWithUnreadQueue = (unread: { value: boolean }) =>
  Layer.effect(
    Cache,
    Effect.gen(function* () {
      const inner = yield* Cache;
      return Cache.of({ ...inner, queueUnread: () => Effect.sync(() => unread.value) });
    }),
  ).pipe(Layer.provide(Cache.disabled));

/** Runs `use` with the services over the worlds, once start-up has settled. */
const run = <A, E>(
  world: TestWorld,
  use: (
    messages: Messages["Service"],
    channels: Channels["Service"],
    workspaces: Workspaces["Service"],
  ) => Effect.Effect<A, E, Services>,
  messagesWorld: MessagesWorld = makeMessagesWorld(),
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    return yield* use(yield* Messages, yield* Channels, yield* Workspaces);
  }).pipe(
    Effect.provide(
      messagesLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        messagesWorld,
      ),
    ),
  );

/** The requests sent to `path`, whatever their query, with `method`. */
const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter(
    (request) => request.method === method && request.path.split("?")[0] === path,
  );

const messagesPath = (workspaceId: string, channelId: string) =>
  `/api/workspaces/${workspaceId}/channels/${channelId}/messages`;

const textsOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.text);

const sequencesOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.sequence);

const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SendMessageRequest));

/** The `clientMessageId` of each message sent to `path`. */
const clientIdsSentTo = (world: TestWorld, path: string) =>
  requestsTo(world, "POST", path).map((request) => decodeSent(request.body).clientMessageId);

/** Waits until the channel on screen is `channelId` and its messages loaded. */
const loadedIn = (channelId: string) =>
  waitForMessages(
    (view) => view.channel?.channelId === channelId && view.channel.status === "loaded",
  );

/**
 * Holds the first answer to `path`, worked out when the request arrives,
 * until released: an answer that is already old when it lands.
 */
const holdAnswer = (world: TestWorld, path: string) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<void>();
  let held = 0;
  world.server.answer = async (input, init) => {
    if (requestUrl(input).pathname !== path || held >= 1) {
      return answering(input, init);
    }
    held += 1;
    const response = await answering(input, init);
    await release.promise;
    return response;
  };
  return { release: () => release.resolve(), held: () => held };
};

/**
 * Holds the `GET` requests to `path` until released; `release("fail")`
 * then fails them like a network error. Sends go through.
 */
const holdGets = (world: TestWorld, path: string) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<"answer" | "fail">();
  let held = 0;
  world.server.answer = async (input, init) => {
    if ((init?.method ?? "GET") !== "GET" || requestUrl(input).pathname !== path) {
      return answering(input, init);
    }
    held += 1;
    if ((await release.promise) === "fail") {
      throw new TypeError("fetch failed");
    }
    return answering(input, init);
  };
  return {
    release: (how: "answer" | "fail" = "answer") => release.resolve(how),
    held: () => held,
    /** How the server answered before this held anything, to put back. */
    answering,
  };
};

describe("Loading the messages", () => {
  it.effect("loads the channel on screen with the account's token, and follows it", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine, general, design, messageRoutes } = adaWorld();
      messageRoutes.post(design, grace, "Design talk");
      const messagesWorld = makeMessagesWorld();
      const [first, second] = yield* run(
        world,
        (messages, channels) =>
          Effect.gen(function* () {
            const onGeneral = yield* messages.view;
            yield* channels.select(ada.id, engine, design.id);
            return [onGeneral, yield* loadedIn(design.id)] as const;
          }),
        messagesWorld,
      );
      assert.strictEqual(first.channel?.channelId, general.id);
      assert.deepStrictEqual(textsOf(first), ["Hello from Grace", "Hello from Ada"]);
      assert.deepStrictEqual(
        first.channel?.messages.map((message) => [message.author?.name, message.isOwn]),
        [
          ["Grace", false],
          ["Ada", true],
        ],
      );
      assert.isFalse(first.channel?.hasOlder);
      assert.deepStrictEqual(first.channel?.unsent, []);
      assert.deepStrictEqual(textsOf(second), ["Design talk"]);
      for (const request of requestsTo(world, "GET", messagesPath(engine, general.id))) {
        assert.strictEqual(request.headers["authorization"], `Bearer ${adaToken}`);
      }
      // The window was told, and was never sent a token.
      assert.deepStrictEqual(messagesWorld.messagesViews.at(-1), second);
      assert.notInclude(JSON.stringify(messagesWorld.messagesViews), adaToken);
    }),
  );

  it.effect("drops a late answer for a channel no longer on screen", () =>
    Effect.gen(function* () {
      const { world, engine, general, design } = adaWorld();
      const view = yield* run(world, (messages, channels) =>
        Effect.gen(function* () {
          const held = holdAnswer(world, messagesPath(engine, general.id));
          const refreshing = yield* Effect.forkChild(messages.refresh);
          yield* waitForMessages(() => held.held() === 1);
          yield* channels.select(ada.id, engine, design.id);
          yield* loadedIn(design.id);
          held.release();
          yield* Fiber.join(refreshing);
          return yield* messages.view;
        }),
      );
      assert.strictEqual(view.channel?.channelId, design.id);
      assert.deepStrictEqual(textsOf(view), []);
    }),
  );

  it.effect("keeps the messages it had, as unreachable, when a load fails", () =>
    Effect.gen(function* () {
      const { world } = adaWorld();
      const [unavailable, down] = yield* run(world, (messages) =>
        Effect.gen(function* () {
          world.server.mode = "unavailable";
          yield* messages.refresh;
          const first = yield* messages.view;
          world.server.mode = "down";
          yield* messages.refresh;
          return [first, yield* messages.view] as const;
        }),
      );
      for (const view of [unavailable, down]) {
        assert.strictEqual(view.channel?.status, "unreachable");
        assert.deepStrictEqual(textsOf(view), ["Hello from Grace", "Hello from Ada"]);
        // A refresh shows no notice: the window calls it whenever it gets focus.
        assert.isNull(view.notice);
      }
    }),
  );

  it.effect("loads older pages, one at a time, and keeps everything when one fails", () =>
    Effect.gen(function* () {
      const { world, engine, design, messageRoutes } = adaWorld();
      messageRoutes.postMany(design, grace, 120);
      const [first, failed, second, third] = yield* run(world, (messages, channels) =>
        Effect.gen(function* () {
          yield* channels.select(ada.id, engine, design.id);
          const newest = yield* loadedIn(design.id);
          world.server.mode = "down";
          yield* messages.loadOlder(ada.id, engine, design.id);
          const afterFailure = yield* messages.view;
          world.server.mode = "up";
          yield* messages.loadOlder(ada.id, engine, design.id);
          const older = yield* messages.view;
          yield* messages.loadOlder(ada.id, engine, design.id);
          return [newest, afterFailure, older, yield* messages.view] as const;
        }),
      );
      assert.strictEqual(first.channel?.messages.length, 50);
      assert.strictEqual(first.channel?.messages[0]?.sequence, 71);
      assert.isTrue(first.channel?.hasOlder);
      assert.strictEqual(failed.channel?.olderStatus, "failed");
      assert.deepStrictEqual(sequencesOf(failed), sequencesOf(first));
      assert.strictEqual(second.channel?.olderStatus, "idle");
      assert.strictEqual(second.channel?.messages[0]?.sequence, 21);
      assert.isTrue(second.channel?.hasOlder);
      assert.deepStrictEqual(
        sequencesOf(third),
        Array.from({ length: 120 }, (_, index) => index + 1),
      );
      assert.isFalse(third.channel?.hasOlder);
      const olderRequests = requestsTo(world, "GET", messagesPath(engine, design.id)).filter(
        (request) => request.path.includes("beforePosition="),
      );
      assert.deepStrictEqual(
        olderRequests.map((request) => request.path.split("?")[1]),
        [
          "positions=1&beforePosition=710&limit=50",
          "positions=1&beforePosition=710&limit=50",
          "positions=1&beforePosition=210&limit=50",
        ],
      );
    }),
  );

  it.effect("keeps the loaded messages and pages forward when more than a page arrived", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.postMany(general, grace, 160);
          yield* messages.refresh;
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(
        sequencesOf(view),
        Array.from({ length: 162 }, (_, index) => index + 1),
      );
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "afterPosition=20&limit=100",
        "afterPosition=1020&limit=100",
      ]);
    }),
  );

  it.effect("replaces the loaded messages with the newest page when far behind", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.postMany(general, grace, farBehind + 160);
          yield* messages.refresh;
          return yield* messages.view;
        }),
      );
      // Five pages after the run each said more follow (positions are
      // times, so how far behind says nothing of how many are missing);
      // the newest page then does not reach back to the loaded messages.
      const latest = farBehind + 162;
      assert.deepStrictEqual(
        sequencesOf(view),
        Array.from({ length: 50 }, (_, index) => latest - 49 + index),
      );
      assert.isTrue(view.channel?.hasOlder);
      assert.deepStrictEqual(
        afterQueries(world, engine, general.id),
        Array.from(
          { length: maxCatchUpPages },
          (_, page) => `afterPosition=${20 + page * 1000}&limit=100`,
        ),
      );
    }),
  );

  it.effect("loads a public channel the person views without joining it", () =>
    Effect.gen(function* () {
      const { world, engine, lounge, messageRoutes } = adaWorld();
      messageRoutes.post(lounge, grace, "Welcome to the lounge");
      const view = yield* run(world, (_messages, channels) =>
        Effect.gen(function* () {
          yield* channels.browse(ada.id, engine);
          yield* channels.viewChannel(ada.id, engine, lounge.id);
          return yield* loadedIn(lounge.id);
        }),
      );
      assert.deepStrictEqual(textsOf(view), ["Welcome to the lounge"]);
    }),
  );

  it.effect("takes the workspace away when the server says the person is not in it", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const [channelsView, workspacesView] = yield* run(world, (messages, channels, workspaces) =>
        Effect.gen(function* () {
          world.server.workspaces
            .find((workspace) => workspace.id === engine)
            ?.roles.delete(ada.id);
          yield* messages.refresh;
          yield* waitForWorkspaces((view) => view.selected?.workspaceId !== engine);
          return [yield* channels.view, yield* workspaces.view] as const;
        }),
      );
      assert.strictEqual(channelsView.notice, channelNotices.noLongerIn("Analytical Engine"));
      assert.notInclude(
        workspacesView.accounts.flatMap((list) => list.workspaces.map((workspace) => workspace.id)),
        engine,
      );
    }),
  );
});

/** The texts and statuses of the channel on screen's unsent messages, in order. */
const unsentOf = (view: MessagesViewEncoded) =>
  view.channel?.unsent.map((row) => [row.text, row.status] as const);

/** Waits until no account has anything queued. */
const nothingQueued = waitForMessages((view) => view.unsentCounts.length === 0);

/**
 * Counts the sends to `path` that are out at the same time, and keeps the
 * most there ever were.
 */
const trackSends = (world: TestWorld, path: string) => {
  const answering = world.server.answer;
  let out = 0;
  let most = 0;
  world.server.answer = async (input, init) => {
    if (init?.method !== "POST" || requestUrl(input).pathname !== path) {
      return answering(input, init);
    }
    out += 1;
    most = Math.max(most, out);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return await answering(input, init);
    } finally {
      out -= 1;
    }
  };
  return { most: () => most };
};

/** Makes the server answer the first `count` sends to `path` with `status`, saving nothing. */
const refuseSends = (world: TestWorld, path: string, status: number, count = 1) =>
  answerSendsWith(world.server, status, { count, path });

/**
 * Answers each send with the status `decide` gives for it (its path and
 * text), saving nothing, or as the server would when it gives `undefined`.
 */
const answerSendsBy = (
  world: TestWorld,
  decide: (send: { readonly path: string; readonly text: string }) => number | undefined,
) => {
  const answering = world.server.answer;
  world.server.answer = async (input, init) => {
    const path = requestUrl(input).pathname;
    const body = typeof init?.body === "string" ? init.body : undefined;
    const status =
      init?.method === "POST" && path.endsWith("/messages") && body !== undefined
        ? decide({ path, text: decodeSent(body).text })
        : undefined;
    if (status === undefined) {
      return answering(input, init);
    }
    world.server.requests.push({
      method: "POST",
      path,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body,
    });
    return new Response(JSON.stringify({ _tag: "Refused", message: "No." }), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
};

/**
 * Makes a load of the channel on screen succeed: Grace posts in `channel`,
 * and the live connection says so. The server answers the account's
 * calls, so an unexpected answer to a send counts against the message.
 */
const loadSucceeds = (
  messages: Messages["Service"],
  messageRoutes: ReturnType<typeof adaWorld>["messageRoutes"],
  engine: string,
  channel: ReturnType<typeof adaWorld>["general"],
) =>
  Effect.gen(function* () {
    const posted = messageRoutes.post(channel, grace, "Meanwhile");
    yield* messages.channelAdvanced(
      { accountId: ada.id, workspaceId: engine, channelId: channel.id },
      asPosition(posted.position),
    );
  });

describe("Sending a message", () => {
  it.effect("queues it, shows it waiting, then sends it, after what others wrote meanwhile", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const messagesWorld = makeMessagesWorld();
      const view = yield* run(
        world,
        (messages) =>
          Effect.gen(function* () {
            // Grace posts meanwhile; Ada's message comes after hers.
            messageRoutes.post(general, grace, "Are you there?");
            yield* messages.send(ada.id, engine, general.id, "Yes, *here*", null);
            const queued = yield* messages.view;
            assert.deepStrictEqual(
              unsentOf(queued)?.map(([text]) => text),
              ["Yes, *here*"],
            );
            yield* nothingQueued;
            return yield* waitForMessages((current) =>
              (textsOf(current) ?? []).includes("Yes, *here*"),
            );
          }),
        messagesWorld,
      );
      assert.deepStrictEqual(textsOf(view), [
        "Hello from Grace",
        "Hello from Ada",
        "Are you there?",
        "Yes, *here*",
      ]);
      assert.isTrue(view.channel?.messages.at(-1)?.isOwn);
      assert.deepStrictEqual(view.channel?.unsent, []);
      const [clientMessageId] = clientIdsSentTo(world, messagesPath(engine, general.id));
      assert.match(clientMessageId ?? "", /^[0-9a-f-]{36}$/);
      // The window saw it being sent, and never saw it twice: in the list
      // and in the queue at once.
      assert.isTrue(
        messagesWorld.messagesViews.some((current) =>
          current.channel?.unsent.some((row) => row.status === "sending"),
        ),
      );
      for (const current of messagesWorld.messagesViews) {
        const shown = (textsOf(current) ?? []).filter((text) => text === "Yes, *here*").length;
        const queued = (current.channel?.unsent ?? []).filter(
          (row) => row.text === "Yes, *here*",
        ).length;
        assert.isAtMost(shown + queued, 1);
      }
    }),
  );

  it.effect(
    "keeps messages written offline waiting, in order, and sends them when the connection returns",
    () =>
      Effect.gen(function* () {
        const { world, adaToken, engine, general, design, messageRoutes } = adaWorld();
        const generalPath = messagesPath(engine, general.id);
        const [offline, designOffline, after] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, general.id, "One", null);
            yield* messages.send(ada.id, engine, general.id, "Two", null);
            const offlineView = yield* waitForMessages(
              (view) => view.channel?.sendQueueStatus === "offline",
            );
            yield* channels.select(ada.id, engine, design.id);
            yield* waitForMessages((view) => view.channel?.channelId === design.id);
            yield* messages.send(ada.id, engine, design.id, "Three", null);
            const designView = yield* waitForMessages(
              (view) =>
                view.channel?.unsent.length === 1 && view.channel.sendQueueStatus === "offline",
            );
            // Grace writes while Ada is offline.
            messageRoutes.post(general, grace, "Meanwhile");
            world.server.mode = "up";
            const tracked = trackSends(world, generalPath);
            // The live connection opens again.
            yield* messages.catchUpWorkspace({ accountId: ada.id, token: adaToken }, engine);
            yield* nothingQueued;
            assert.strictEqual(tracked.most(), 1);
            yield* channels.select(ada.id, engine, general.id);
            return [
              offlineView,
              designView,
              yield* waitForMessages((view) => (textsOf(view) ?? []).includes("Two")),
            ] as const;
          }),
        );
        assert.deepStrictEqual(unsentOf(offline), [
          ["One", "waiting"],
          ["Two", "waiting"],
        ]);
        assert.deepStrictEqual(
          offline.unsentCounts.map((count) => [count.channelId, count.waiting, count.notSent]),
          [[general.id, 2, 0]],
        );
        assert.deepStrictEqual(unsentOf(designOffline), [["Three", "waiting"]]);
        assert.deepStrictEqual(
          messageRoutes.messagesOf(general.id).map((message) => message.text),
          ["Hello from Grace", "Hello from Ada", "Meanwhile", "One", "Two"],
        );
        assert.deepStrictEqual(
          messageRoutes.messagesOf(design.id).map((message) => message.text),
          ["Three"],
        );
        assert.deepStrictEqual(textsOf(after)?.slice(-3), ["Meanwhile", "One", "Two"]);
        assert.deepStrictEqual(after.channel?.unsent, []);
      }),
  );

  it.effect(
    "tries again after growing pauses while the server cannot be reached, one channel at a time, in turn",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design } = adaWorld();
        const generalPath = messagesPath(engine, general.id);
        const designPath = messagesPath(engine, design.id);
        /** The channel of each send, in order. */
        const sent = () =>
          world.server.requests
            .filter((request) => request.method === "POST")
            .flatMap((request) =>
              request.path.split("?")[0] === generalPath
                ? ["general"]
                : request.path.split("?")[0] === designPath
                  ? ["design"]
                  : [],
            );
        const [order, view] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            world.server.mode = "unavailable";
            yield* messages.send(ada.id, engine, general.id, "First", null);
            yield* waitForMessages((current) => current.channel?.sendQueueStatus === "offline");
            yield* channels.select(ada.id, engine, design.id);
            yield* waitForMessages((current) => current.channel?.channelId === design.id);
            yield* messages.send(ada.id, engine, design.id, "Second", null);
            yield* waitForMessages(() => sent().length === 2);
            // 2 s, then 4 s, then 8 s, then 16 s: each try sends one
            // message, not one per channel, and not always the same
            // channel's, so one that keeps failing cannot hold up the rest.
            for (const pause of [2_000, 4_000, 8_000, 16_000]) {
              const before = sent().length;
              yield* TestClock.adjust(pause - 1);
              yield* settle;
              assert.strictEqual(sent().length, before, `nothing before ${pause} ms`);
              yield* TestClock.adjust(1);
              yield* waitForMessages(() => sent().length === before + 1);
            }
            return [sent(), yield* messages.view] as const;
          }),
        );
        // One send per channel when written (the first failed, then the
        // second channel's own), then one per try, the channels in turn.
        assert.deepStrictEqual(order, [
          "general",
          "design",
          "general",
          "design",
          "general",
          "design",
        ]);
        // A server that says to come back later never makes a message "Not sent".
        assert.deepStrictEqual(unsentOf(view), [["Second", "waiting"]]);
      }),
  );

  it.effect(
    "pauses sending after a few unexpected answers while other calls succeed, with every message still waiting, then a try sends them all",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        const messagesWorld = makeMessagesWorld();
        const [paused, view] = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              // A 500, three times: not a refusal, but not something to wait
              // for forever either, while the server answers other calls.
              answerSendsWith(world.server, 500, { count: maxUnexpectedAnswers, path });
              yield* messages.send(ada.id, engine, general.id, "Unlucky", null);
              yield* messages.send(ada.id, engine, general.id, "Next", null);
              yield* waitForMessages(() => requestsTo(world, "POST", path).length === 1);
              const meanwhile = yield* messages.view;
              // The server answered: the app is not offline.
              assert.strictEqual(meanwhile.channel?.sendQueueStatus, "idle");
              assert.deepStrictEqual(unsentOf(meanwhile), [
                ["Unlucky", "waiting"],
                ["Next", "waiting"],
              ]);
              for (const pause of [firstSendRetryPause, firstSendRetryPause * 2]) {
                yield* loadSucceeds(messages, messageRoutes, engine, general);
                const before = requestsTo(world, "POST", path).length;
                yield* TestClock.adjust(pause);
                yield* waitForMessages(() => requestsTo(world, "POST", path).length > before);
              }
              const pausedView = yield* waitForMessages(
                (current) => current.channel?.sendingPaused === true,
              );
              // Paused: nothing more is sent before the first try is due,
              // whatever succeeds meanwhile.
              yield* loadSucceeds(messages, messageRoutes, engine, general);
              yield* TestClock.adjust(firstPausedProbePause - 1);
              for (let index = 0; index < 5; index += 1) yield* settle;
              assert.strictEqual(requestsTo(world, "POST", path).length, maxUnexpectedAnswers);
              // The try: the server takes it now, so the pause ends and the
              // next one goes too.
              yield* TestClock.adjust(1);
              return [pausedView, yield* nothingQueued] as const;
            }),
          messagesWorld,
        );
        // Every message still waiting, none marked Not sent, and the server
        // answers, so not offline either.
        assert.deepStrictEqual(unsentOf(paused), [
          ["Unlucky", "waiting"],
          ["Next", "waiting"],
        ]);
        assert.strictEqual(paused.channel?.sendQueueStatus, "idle");
        for (const current of messagesWorld.messagesViews) {
          assert.isFalse(current.channel?.unsent.some((row) => row.status === "not-sent") ?? false);
        }
        assert.isUndefined(view.channel?.sendingPaused);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-2),
          ["Unlucky", "Next"],
        );
        // Each try carried the same id, the pause's try too.
        assert.strictEqual(new Set(clientIdsSentTo(world, path).slice(0, 4)).size, 1);
        assert.strictEqual(requestsTo(world, "POST", path).length, maxUnexpectedAnswers + 2);
      }),
  );

  it.effect(
    "marks a message refused for a Slack account not sent, in its own words, and reloads no channel",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = adaWorld();
        const path = messagesPath(engine, general.id);
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            const channelLoadsBefore = requestsTo(
              world,
              "GET",
              workspaceChannelsPath(engine),
            ).length;
            answerSendsWith(world.server, 403, {
              path,
              body: JSON.stringify({
                _tag: "SlackAccountNeeded",
                message: "Connect your Slack to write in this channel",
              }),
            });
            yield* messages.send(ada.id, engine, general.id, "Needs Slack", null);
            const done = yield* waitForMessages(
              (current) => current.channel?.unsent[0]?.status === "not-sent",
            );
            for (let index = 0; index < 5; index += 1) yield* settle;
            assert.strictEqual(
              requestsTo(world, "GET", workspaceChannelsPath(engine)).length,
              channelLoadsBefore,
            );
            return done;
          }),
        );
        assert.deepStrictEqual(
          view.channel?.unsent.map((row) => [row.text, row.status, row.problem]),
          [["Needs Slack", "not-sent", problemSentences["slack-account"]]],
        );
      }),
  );

  it.effect(
    "keeps a message waiting through a 403 that is not our server's, and sends it once it gets through",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            // A firewall in front of the server blocks the first try with its own page.
            answerSendsWith(world.server, 403, {
              path,
              body: "<html><body>Access denied</body></html>",
            });
            yield* messages.send(ada.id, engine, general.id, "Through", null);
            yield* waitForMessages(() => requestsTo(world, "POST", path).length === 1);
            assert.deepStrictEqual(unsentOf(yield* messages.view), [["Through", "waiting"]]);
            yield* loadSucceeds(messages, messageRoutes, engine, general);
            yield* TestClock.adjust(firstSendRetryPause);
            return yield* waitForMessages((current) =>
              (textsOf(current) ?? []).includes("Through"),
            );
          }),
        );
        assert.deepStrictEqual(view.channel?.unsent, []);
        assert.strictEqual(requestsTo(world, "POST", path).length, 2);
      }),
  );

  it.effect(
    "keeps every message waiting through an outage of unexpected answers, and sends them all once the server recovers",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design, messageRoutes } = adaWorld();
        // While failing, the server answers every call with a 500.
        let failing = false;
        const answering = world.server.answer;
        world.server.answer = async (input, init) => {
          if (!failing) {
            return answering(input, init);
          }
          world.server.requests.push({
            method: init?.method ?? "GET",
            path: requestUrl(input).pathname,
            headers: Object.fromEntries(new Headers(init?.headers).entries()),
            body: typeof init?.body === "string" ? init.body : undefined,
          });
          return new Response(JSON.stringify({ _tag: "Failed" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        };
        const sends = () => world.server.requests.filter((request) => request.method === "POST");
        const [during, after] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            // The outage starts a while after the last call that succeeded
            // (the start-up's loads and sign-in check).
            failing = true;
            yield* TestClock.adjust(recentSuccessWindow + 1);
            yield* messages.send(ada.id, engine, general.id, "First", null);
            yield* messages.send(ada.id, engine, general.id, "Second", null);
            yield* channels.select(ada.id, engine, design.id);
            yield* waitForMessages((current) => current.channel?.channelId === design.id);
            yield* messages.send(ada.id, engine, design.id, "Elsewhere", null);
            // Every send gets a 500, for many tries.
            for (let pause = 0; pause < 10; pause += 1) {
              yield* TestClock.adjust(longestSendRetryPause);
              for (let index = 0; index < 5; index += 1) yield* settle;
            }
            const outage = yield* messages.view;
            failing = false;
            yield* TestClock.adjust(longestSendRetryPause);
            return [outage, yield* nothingQueued] as const;
          }),
        );
        // Each message was tried more often than it may get unexpected answers.
        assert.isAbove(sends().length, 3 * maxUnexpectedAnswers);
        assert.deepStrictEqual(
          during.unsentCounts.map((count) => [count.waiting, count.notSent]),
          [
            [2, 0],
            [1, 0],
          ],
        );
        assert.strictEqual(during.channel?.sendQueueStatus, "offline");
        assert.deepStrictEqual(after.unsentCounts, []);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-2),
          ["First", "Second"],
        );
        assert.deepStrictEqual(
          messageRoutes.messagesOf(design.id).map((message) => message.text),
          ["Elsewhere"],
        );
      }),
  );

  it.effect(
    "counts unexpected answers while the account was just confirmed, without saying it is offline, and pauses sending",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        // #general's first message gets a 500 whatever happens; nothing
        // else is loaded meanwhile: the app is idle, and connected.
        answerSendsWith(world.server, 500, { count: maxUnexpectedAnswers, path });
        const messagesWorld = makeMessagesWorld();
        const view = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              yield* messages.send(ada.id, engine, general.id, "Unlucky", null);
              yield* messages.send(ada.id, engine, general.id, "Next", null);
              for (const pause of [firstSendRetryPause, firstSendRetryPause * 2]) {
                const before = requestsTo(world, "POST", path).length;
                yield* TestClock.adjust(pause);
                yield* waitForMessages(() => requestsTo(world, "POST", path).length > before);
              }
              return yield* waitForMessages((current) => current.channel?.sendingPaused === true);
            }),
          messagesWorld,
        );
        // The sign-in check and the loads at start-up succeeded moments
        // before: the server answers, so it never said offline.
        for (const current of messagesWorld.messagesViews) {
          assert.notStrictEqual(current.channel?.sendQueueStatus, "offline");
        }
        assert.strictEqual(requestsTo(world, "POST", path).length, maxUnexpectedAnswers);
        assert.deepStrictEqual(unsentOf(view), [
          ["Unlucky", "waiting"],
          ["Next", "waiting"],
        ]);
        // While it waited after a failed try, it offered Delete.
        assert.isTrue(
          messagesWorld.messagesViews.some((current) =>
            current.channel?.unsent.some(
              (row) => row.text === "Unlucky" && row.status === "waiting" && row.canDelete,
            ),
          ),
        );
        assert.notInclude(
          messageRoutes.messagesOf(general.id).map((message) => message.text),
          "Next",
        );
      }),
  );

  it.effect(
    "counts the answer to the person's Try again, whatever else succeeded, and says Not sent at once",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = adaWorld();
        const path = messagesPath(engine, general.id);
        refuseSends(world, path, 403);
        const posts = () => requestsTo(world, "POST", path).length;
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            yield* messages.send(ada.id, engine, general.id, "Again", null);
            const refused = yield* waitForMessages(
              (current) => current.channel?.unsent[0]?.status === "not-sent",
            );
            // Long after anything succeeded, the server answers a 500.
            yield* TestClock.adjust(recentSuccessWindow + 1);
            answerSendsWith(world.server, 500, { path });
            yield* messages.retryUnsent(
              ada.id,
              engine,
              general.id,
              refused.channel?.unsent[0]?.clientMessageId ?? "",
            );
            yield* waitForMessages(() => posts() === 2);
            return yield* waitForMessages(
              (current) => current.channel?.unsent[0]?.status === "not-sent",
            );
          }),
        );
        assert.deepStrictEqual(unsentOf(view), [["Again", "not-sent"]]);
        assert.strictEqual(view.channel?.sendQueueStatus, "idle");
        assert.strictEqual(posts(), 2);
      }),
  );

  it.effect(
    "deletes a waiting message that failed a try, so the next goes, but never while it is being sent",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        answerSendsWith(world.server, 500, { path });
        // The first send's answer (the 500) is held until released.
        const answering = world.server.answer;
        const release = Promise.withResolvers<void>();
        let held = 0;
        world.server.answer = async (input, init) => {
          if (init?.method !== "POST" || held >= 1) {
            return answering(input, init);
          }
          held += 1;
          const response = await answering(input, init);
          await release.promise;
          return response;
        };
        const hold = { held: () => held, release: () => release.resolve() };
        const [whileSending, view] = yield* run(world, (messages) =>
          Effect.gen(function* () {
            yield* messages.send(ada.id, engine, general.id, "Stuck", null);
            yield* messages.send(ada.id, engine, general.id, "Next", null);
            const sending = yield* waitForMessages(
              (current) => hold.held() === 1 && current.channel?.unsent[0]?.status === "sending",
            );
            const stuck = sending.channel?.unsent[0]?.clientMessageId ?? "";
            // Being sent: the server may save it all the same.
            yield* messages.deleteUnsent(ada.id, engine, general.id, stuck);
            const afterRefusal = yield* messages.view;
            hold.release();
            yield* waitForMessages(
              (current) =>
                current.channel?.unsent[0]?.status === "waiting" &&
                current.channel.unsent[0].canDelete,
            );
            yield* messages.deleteUnsent(ada.id, engine, general.id, stuck);
            return [afterRefusal, yield* nothingQueued] as const;
          }),
        );
        assert.deepStrictEqual(unsentOf(whileSending), [
          ["Stuck", "sending"],
          ["Next", "waiting"],
        ]);
        assert.isFalse(whileSending.channel?.unsent[0]?.canDelete);
        assert.deepStrictEqual(view.unsentCounts, []);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-1),
          ["Next"],
        );
        assert.notInclude(
          messageRoutes.messagesOf(general.id).map((message) => message.text),
          "Stuck",
        );
      }),
  );

  it.effect(
    "waits while the unsent messages on this computer are being read, without lengthening the pause after a failed send",
    () =>
      Effect.gen(function* () {
        const unread = { value: false };
        const { world, adaToken, engine, general, messageRoutes } = adaWorld({
          cache: cacheWithUnreadQueue(unread),
        });
        const path = messagesPath(engine, general.id);
        const posts = () => requestsTo(world, "POST", path).length;
        const reading = yield* run(world, (messages) =>
          Effect.gen(function* () {
            // The account's file was busy: older messages may be in it.
            unread.value = true;
            yield* messages.send(ada.id, engine, general.id, "In order", null);
            const readingView = yield* waitForMessages(
              (current) => current.channel?.sendQueueStatus === "reading",
            );
            for (let pass = 0; pass < 6; pass += 1) {
              yield* TestClock.adjust(longestSendRetryPause);
              for (let index = 0; index < 5; index += 1) yield* settle;
            }
            // Half a pause on, so the next look at the file is far off.
            yield* TestClock.adjust(longestSendRetryPause / 2);
            for (let index = 0; index < 5; index += 1) yield* settle;
            assert.strictEqual(posts(), 0);
            // Read at last; the live connection opens, and the first send
            // finds the server busy.
            unread.value = false;
            answerSendsWith(world.server, 503, { path });
            yield* messages.catchUpWorkspace({ accountId: ada.id, token: adaToken }, engine);
            yield* waitForMessages(() => posts() === 1);
            // The first pause after a failed send, not the longest.
            yield* TestClock.adjust(firstSendRetryPause);
            yield* waitForMessages(() => posts() === 2);
            yield* nothingQueued;
            return readingView;
          }),
        );
        assert.deepStrictEqual(unsentOf(reading), [["In order", "waiting"]]);
        assert.strictEqual(posts(), 2);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-1),
          ["In order"],
        );
      }),
  );

  it.effect(
    "starts counting a message's unexpected answers again after a failure to reach the server",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        // Three 500s with other calls succeeding between, but a 503 among them.
        const statuses: Array<number> = [500, 500, 503, 500];
        answerSendsBy(world, (send) => (send.path === path ? statuses.shift() : undefined));
        const posts = () => requestsTo(world, "POST", path).length;
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            yield* messages.send(ada.id, engine, general.id, "Steady", null);
            yield* waitForMessages(() => posts() === 1);
            yield* loadSucceeds(messages, messageRoutes, engine, general);
            yield* TestClock.adjust(firstSendRetryPause);
            yield* waitForMessages(() => posts() === 2);
            yield* TestClock.adjust(firstSendRetryPause * 2);
            yield* waitForMessages(() => posts() === 3);
            // A load that succeeds after the 503 sends it again at once.
            yield* loadSucceeds(messages, messageRoutes, engine, general);
            yield* waitForMessages(() => posts() === 4);
            const afterThird = yield* messages.view;
            assert.deepStrictEqual(unsentOf(afterThird), [["Steady", "waiting"]]);
            yield* TestClock.adjust(firstSendRetryPause);
            return yield* nothingQueued;
          }),
        );
        assert.deepStrictEqual(view.unsentCounts, []);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-1),
          ["Steady"],
        );
      }),
  );

  it.effect("marks a refused message Not sent, and the ones after it still go", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const path = messagesPath(engine, general.id);
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          refuseSends(world, path, 400);
          yield* messages.send(ada.id, engine, general.id, "Refused", null);
          yield* messages.send(ada.id, engine, general.id, "Goes", null);
          return yield* waitForMessages(
            (current) =>
              current.channel?.unsent.length === 1 && (textsOf(current) ?? []).includes("Goes"),
          );
        }),
      );
      assert.deepStrictEqual(
        view.channel?.unsent.map((row) => [row.text, row.status, row.problem]),
        [["Refused", "not-sent", problemSentences.invalid]],
      );
      assert.deepStrictEqual(
        messageRoutes
          .messagesOf(general.id)
          .map((message) => message.text)
          .slice(-1),
        ["Goes"],
      );
    }),
  );

  it.effect("Try again sends a refused message again with its own id; Delete takes it away", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const path = messagesPath(engine, general.id);
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          refuseSends(world, path, 403, 2);
          yield* messages.send(ada.id, engine, general.id, "Retry me", null);
          yield* messages.send(ada.id, engine, general.id, "Delete me", null);
          const refused = yield* waitForMessages(
            (current) =>
              current.channel?.unsent.filter((row) => row.status === "not-sent").length === 2,
          );
          const [retried, deleted] = refused.channel?.unsent ?? [];
          // A message that is not queued in that channel, or not refused, is left alone.
          yield* messages.deleteUnsent(ada.id, engine, general.id, crypto.randomUUID());
          yield* messages.retryUnsent(ada.id, engine, general.id, retried?.clientMessageId ?? "");
          yield* messages.deleteUnsent(ada.id, engine, general.id, deleted?.clientMessageId ?? "");
          return yield* nothingQueued;
        }),
      );
      const [first, , retry] = clientIdsSentTo(world, path);
      assert.strictEqual(retry, first);
      assert.strictEqual(clientIdsSentTo(world, path).length, 3);
      assert.deepStrictEqual(
        messageRoutes
          .messagesOf(general.id)
          .map((message) => message.text)
          .slice(-1),
        ["Retry me"],
      );
      assert.deepStrictEqual(view.unsentCounts, []);
    }),
  );

  it.effect("posts a message once when its answer was lost", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const path = messagesPath(engine, general.id);
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          // The server saves the first send, but its answer never arrives.
          const answering = world.server.answer;
          let lost = 0;
          world.server.answer = async (input, init) => {
            const response = await answering(input, init);
            if (init?.method === "POST" && requestUrl(input).pathname === path && lost === 0) {
              lost += 1;
              throw new TypeError("fetch failed");
            }
            return response;
          };
          yield* messages.send(ada.id, engine, general.id, "Only once", null);
          yield* waitForMessages((current) => current.channel?.sendQueueStatus === "offline");
          // The next try sends it again with the same id.
          yield* TestClock.adjust(firstSendRetryPause);
          return yield* waitForMessages(
            (current) =>
              current.unsentCounts.length === 0 && (textsOf(current) ?? []).includes("Only once"),
          );
        }),
      );
      const [first, second] = clientIdsSentTo(world, path);
      assert.strictEqual(second, first);
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello from Grace", "Hello from Ada", "Only once"],
      );
      assert.deepStrictEqual(
        textsOf(view)?.filter((text) => text === "Only once"),
        ["Only once"],
      );
    }),
  );

  it.effect("takes a waiting message out of the queue once a load shows it was saved", () =>
    Effect.gen(function* () {
      const { world, engine, general } = adaWorld();
      const path = messagesPath(engine, general.id);
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          const answering = world.server.answer;
          world.server.answer = async (input, init) => {
            const response = await answering(input, init);
            if (init?.method === "POST" && requestUrl(input).pathname === path) {
              throw new TypeError("fetch failed");
            }
            return response;
          };
          yield* messages.send(ada.id, engine, general.id, "Saved anyway", null);
          yield* waitForMessages((current) => current.channel?.sendQueueStatus === "offline");
          world.server.answer = answering;
          // A notice from the live connection: the load finds it saved.
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(30),
          );
          return yield* nothingQueued;
        }),
      );
      assert.deepStrictEqual(textsOf(view)?.slice(-1), ["Saved anyway"]);
      assert.strictEqual(requestsTo(world, "POST", path).length, 1);
    }),
  );

  it.effect("asks the person to join a channel they only view, and loads the channels again", () =>
    Effect.gen(function* () {
      const { world, engine, lounge } = adaWorld();
      const view = yield* run(world, (messages, channels) =>
        Effect.gen(function* () {
          yield* channels.browse(ada.id, engine);
          yield* channels.viewChannel(ada.id, engine, lounge.id);
          yield* loadedIn(lounge.id);
          const loadsBefore = requestsTo(world, "GET", `/api/workspaces/${engine}/channels`).length;
          yield* messages.send(ada.id, engine, lounge.id, "Can I post?", null);
          const refused = yield* waitForMessages(
            (current) => current.channel?.unsent[0]?.status === "not-sent",
          );
          yield* waitForMessages(
            () =>
              requestsTo(world, "GET", `/api/workspaces/${engine}/channels`).length > loadsBefore,
          );
          return refused;
        }),
      );
      assert.deepStrictEqual(
        view.channel?.unsent.map((row) => [row.text, row.problem]),
        [["Can I post?", problemSentences["not-in-channel"]]],
      );
    }),
  );

  it.effect(
    "keeps messages as Not sent, with one notice, when the server says their channel is gone, and lists them to delete",
    () =>
      Effect.gen(function* () {
        const { world, engine, plans, design } = adaWorld();
        const [messagesView, channelsView, afterDelete] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            yield* channels.select(ada.id, engine, plans.id);
            yield* loadedIn(plans.id);
            // Grace removes Ada from the private #plans elsewhere, while
            // Ada is offline.
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, plans.id, "Still here?", null);
            yield* messages.send(ada.id, engine, plans.id, "Hello?", null);
            yield* waitForMessages((current) => current.channel?.sendQueueStatus === "offline");
            plans.members.delete(ada.id);
            world.server.mode = "up";
            // The next try finds the channel gone.
            yield* TestClock.adjust(firstSendRetryPause);
            const view = yield* waitForMessages(
              (current) => current.unsentCounts[0]?.notSent === 2,
            );
            const channelsNow = yield* channels.view;
            // Messages refused there do not count toward the caps.
            yield* channels.select(ada.id, engine, design.id);
            yield* loadedIn(design.id);
            // Only those, of an account that is shown, can be deleted here.
            yield* messages.deleteGone(ada.id, [view.goneUnsent[0]?.clientMessageId ?? ""]);
            return [view, channelsNow, yield* messages.view] as const;
          }),
        );
        // One notice says it all; the channels' own stays quiet.
        assert.isNull(channelsView.notice);
        assert.notStrictEqual(channelsView.workspace?.selectedChannelId, plans.id);
        assert.notStrictEqual(messagesView.channel?.channelId, plans.id);
        assert.strictEqual(messagesView.notice, goneNotice(2, "channel", "plans"));
        assert.strictEqual(messagesView.notice, "2 messages you wrote in #plans were not sent.");
        assert.deepStrictEqual(
          messagesView.unsentCounts.map((count) => [
            count.channelId,
            count.waiting,
            count.notSent,
            count.gone,
          ]),
          [[plans.id, 0, 2, 2]],
        );
        assert.deepStrictEqual(
          messagesView.goneUnsent.map((row) => [row.workspaceName, row.channelName, row.text]),
          [
            ["Analytical Engine", "plans", "Still here?"],
            ["Analytical Engine", "plans", "Hello?"],
          ],
        );
        assert.deepStrictEqual(
          afterDelete.goneUnsent.map((row) => row.text),
          ["Hello?"],
        );
      }),
  );

  it.effect(
    "marks every message of a channel gone once a list shows it is gone, and brings them back with the channel",
    () =>
      Effect.gen(function* () {
        const { world, engine, plans, design } = adaWorld();
        const path = messagesPath(engine, plans.id);
        const [goneView, backView] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            yield* channels.select(ada.id, engine, plans.id);
            yield* loadedIn(plans.id);
            // Not sent for another reason first: the server refuses its text.
            refuseSends(world, path, 400);
            yield* messages.send(ada.id, engine, plans.id, "Refused text", null);
            yield* waitForMessages((current) => current.channel?.unsent[0]?.status === "not-sent");
            // Grace removes Ada from the private #plans; the next list leaves it out.
            plans.members.delete(ada.id);
            yield* channels.refresh;
            const gone = yield* waitForMessages((current) => current.goneUnsent.length === 1);
            // Ada is added back; the next list names #plans again.
            plans.members.add(ada.id);
            yield* channels.select(ada.id, engine, design.id);
            yield* loadedIn(design.id);
            yield* channels.refresh;
            yield* waitForMessages((current) => current.goneUnsent.length === 0);
            yield* channels.select(ada.id, engine, plans.id);
            return [gone, yield* loadedIn(plans.id)] as const;
          }),
        );
        // In "Messages not sent", the one place it can still be seen.
        assert.deepStrictEqual(
          goneView.goneUnsent.map((row) => row.text),
          ["Refused text"],
        );
        assert.deepStrictEqual(
          goneView.unsentCounts.map((count) => [count.channelId, count.notSent, count.gone]),
          [[plans.id, 1, 1]],
        );
        // Back in its channel, an ordinary "Not sent" message with Try again.
        assert.deepStrictEqual(
          backView.channel?.unsent.map((row) => [row.text, row.status, row.problem]),
          [["Refused text", "not-sent", problemSentences["was-gone"]]],
        );
        assert.deepStrictEqual(
          backView.unsentCounts.map((count) => [count.channelId, count.notSent, count.gone]),
          [[plans.id, 1, 0]],
        );
      }),
  );

  it.effect(
    "takes turns while offline, so a channel whose message keeps getting unexpected answers does not hold up the others",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design, messageRoutes } = adaWorld();
        const generalPath = messagesPath(engine, general.id);
        // #general's message gets a 500 whatever happens.
        answerSendsBy(world, (send) => (send.path === generalPath ? 500 : undefined));
        const view = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            yield* messages.send(ada.id, engine, general.id, "Unlucky", null);
            yield* waitForMessages(() => requestsTo(world, "POST", generalPath).length === 1);
            // The connection drops, and a message waits in #design too.
            world.server.mode = "down";
            yield* channels.select(ada.id, engine, design.id);
            yield* waitForMessages((current) => current.channel?.channelId === design.id);
            yield* messages.send(ada.id, engine, design.id, "Waiting", null);
            yield* waitForMessages((current) => current.channel?.sendQueueStatus === "offline");
            // The connection is back. Nothing else succeeds, so #general's
            // 500 says the server is failing: the tries take turns, and
            // #design's goes.
            world.server.mode = "up";
            for (let pause = 1; pause <= 4; pause += 1) {
              yield* TestClock.adjust(longestSendRetryPause);
              for (let index = 0; index < 5; index += 1) yield* settle;
            }
            return yield* waitForMessages(() =>
              messageRoutes.messagesOf(design.id).some((message) => message.text === "Waiting"),
            );
          }),
        );
        // #general's is still on this computer (waiting, or Not sent once
        // the server answered other calls between its 500s).
        assert.deepStrictEqual(
          view.unsentCounts.map((count) => count.channelId),
          [general.id],
        );
      }),
  );

  it.effect(
    "keeps the refused sign-ins of two accounts apart: each goes on by itself once, then waits",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = adaWorld();
        const [adaToken = "", graceToken = ""] = signedIn(world, [ada, grace]);
        const path = messagesPath(engine, general.id);
        const sendsWith = (token: string) =>
          requestsTo(world, "POST", path).filter(
            (request) => request.headers["authorization"] === `Bearer ${token}`,
          ).length;
        const [graceView, adaView] = yield* run(world, (messages, _channels, workspaces) =>
          Effect.gen(function* () {
            // The server refuses every send, and confirms every session.
            answerSendsWith(world.server, 401, { count: Number.POSITIVE_INFINITY, path });
            // Both first answers land together: both tokens are refused at once.
            const refusing = world.server.answer;
            const gate = Promise.withResolvers<void>();
            let held = 0;
            world.server.answer = async (input, init) => {
              if (init?.method !== "POST" || requestUrl(input).pathname !== path || held >= 2) {
                return refusing(input, init);
              }
              held += 1;
              const response = await refusing(input, init);
              await gate.promise;
              return response;
            };
            yield* messages.send(ada.id, engine, general.id, "From Ada", null);
            yield* waitForMessages(() => held === 1);
            yield* workspaces.select(grace.id, engine);
            yield* waitForMessages(
              (current) =>
                current.channel?.accountId === grace.id && current.channel.status === "loaded",
            );
            yield* messages.send(grace.id, engine, general.id, "From Grace", null);
            yield* waitForMessages(() => held === 2);
            gate.resolve();
            yield* waitForMessages(() => sendsWith(graceToken) >= 2 && sendsWith(adaToken) >= 2);
            // Then nothing more happens by itself: give it every chance.
            for (let index = 0; index < 30; index += 1) yield* settle;
            const graceNow = yield* messages.view;
            yield* workspaces.select(ada.id, engine);
            // Its channel does not load by itself with a refused token either.
            const adaNow = yield* waitForMessages(
              (current) => current.channel?.accountId === ada.id,
            );
            return [graceNow, adaNow] as const;
          }),
        );
        // Each: the person's send, and one by itself once its sign-in was
        // confirmed; refused again, each waits for its person.
        assert.strictEqual(sendsWith(adaToken), 2);
        assert.strictEqual(sendsWith(graceToken), 2);
        assert.strictEqual(graceView.channel?.sendQueueStatus, "unconfirmed");
        assert.strictEqual(adaView.channel?.sendQueueStatus, "unconfirmed");
      }),
  );

  it.effect(
    "sends again with the new session a message refused for a token from before a new sign-in",
    () =>
      Effect.gen(function* () {
        const { world, engine, plans, messageRoutes } = adaWorld();
        const path = messagesPath(engine, plans.id);
        const [channelsView, sent] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            yield* channels.select(ada.id, engine, plans.id);
            yield* loadedIn(plans.id);
            // Ada is out of #plans for a moment: the send is refused, and
            // its answer arrives only after she has signed in again.
            plans.members.delete(ada.id);
            const answering = world.server.answer;
            const gate = Promise.withResolvers<void>();
            let held = 0;
            world.server.answer = async (input, init) => {
              if (init?.method !== "POST" || requestUrl(input).pathname !== path || held > 0) {
                return answering(input, init);
              }
              held += 1;
              const response = await answering(input, init);
              await gate.promise;
              return response;
            };
            yield* messages.send(ada.id, engine, plans.id, "Still here?", null);
            yield* waitForMessages(() => held === 1);
            plans.members.add(ada.id);
            const accounts = yield* Accounts;
            yield* accounts.startSignIn;
            yield* accounts.completeSignIn(
              contentsOf(world.server.issueCode(world.browser.opened.at(-1) ?? "", ada)),
            );
            yield* waitForChannels((view) => view.workspace?.status === "loaded");
            gate.resolve();
            const view = yield* nothingQueued;
            return [yield* channels.view, view] as const;
          }),
        );
        assert.notStrictEqual(
          channelsView.notice,
          channelNotices.channelGone({ kind: "channel", name: "#plans" }),
        );
        assert.strictEqual(channelsView.workspace?.selectedChannelId, plans.id);
        assert.deepStrictEqual(sent.unsentCounts, []);
        // Both sends carried the same id; the second was saved.
        const [first, second] = clientIdsSentTo(world, path);
        assert.strictEqual(second, first);
        assert.deepStrictEqual(
          messageRoutes.messagesOf(plans.id).map((message) => message.text),
          ["Still here?"],
        );
      }),
  );

  it.effect(
    "keeps the message waiting on a 401, says the sign-in is checked, and sends by itself once Accounts confirms it",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        const [checking, sent] = yield* run(world, (messages) =>
          Effect.gen(function* () {
            const checksBefore = requestsTo(world, "GET", "/api/me").length;
            // The server refuses one send, then confirms the session.
            answerSendsWith(world.server, 401, { count: 1, path });
            const gate = holdAnswer(world, "/api/me");
            yield* messages.send(ada.id, engine, general.id, "Hello?", null);
            yield* waitForMessages(() => gate.held() === 1);
            const whileChecked = yield* waitForMessages(
              (view) => view.channel?.sendQueueStatus === "unconfirmed",
            );
            assert.strictEqual(requestsTo(world, "GET", "/api/me").length - checksBefore, 1);
            gate.release();
            return [whileChecked, yield* nothingQueued] as const;
          }),
        );
        assert.deepStrictEqual(unsentOf(checking), [["Hello?", "waiting"]]);
        assert.deepStrictEqual(sent.channel?.sendQueueStatus, "idle");
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-1),
          ["Hello?"],
        );
      }),
  );

  it.effect(
    "does not loop when the server refuses sends and confirms the session again and again",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = adaWorld();
        const path = messagesPath(engine, general.id);
        const [view, checks, sends] = yield* run(world, (messages) =>
          Effect.gen(function* () {
            const checksBefore = requestsTo(world, "GET", "/api/me").length;
            answerSendsWith(world.server, 401, { count: Number.POSITIVE_INFINITY, path });
            yield* messages.send(ada.id, engine, general.id, "Hello?", null);
            yield* waitForMessages(() => requestsTo(world, "POST", path).length === 2);
            // Then nothing more happens by itself: give it every chance.
            for (let index = 0; index < 20; index += 1) yield* settle;
            return [
              yield* messages.view,
              requestsTo(world, "GET", "/api/me").length - checksBefore,
              requestsTo(world, "POST", path).length,
            ] as const;
          }),
        );
        assert.deepStrictEqual(unsentOf(view), [["Hello?", "waiting"]]);
        assert.strictEqual(view.channel?.sendQueueStatus, "unconfirmed");
        // The person's send, one check, one send by itself once confirmed:
        // refused again, it waits for the person.
        assert.strictEqual(checks, 1);
        assert.strictEqual(sends, 2);
      }),
  );

  it.effect(
    "sends by itself again, and stops saying the sign-in is checked, once a send with a doubted token succeeds",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        let refusing = true;
        answerSendsBy(world, (send) => (send.path === path && refusing ? 401 : undefined));
        const [afterSend, later] = yield* run(world, (messages) =>
          Effect.gen(function* () {
            yield* messages.send(ada.id, engine, general.id, "Hello?", null);
            // Refused, confirmed, refused again: the token is doubted.
            yield* waitForMessages(() => requestsTo(world, "POST", path).length === 2);
            for (let index = 0; index < 20; index += 1) yield* settle;
            // The server takes it again; the person tries again.
            refusing = false;
            yield* messages.refresh;
            const sent = yield* waitForMessages(
              (view) => view.unsentCounts.length === 0 && view.channel?.sendQueueStatus === "idle",
            );
            // A message written offline goes by itself when the server returns.
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, general.id, "Later", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            world.server.mode = "up";
            yield* TestClock.adjust(firstSendRetryPause);
            return [sent, yield* nothingQueued] as const;
          }),
        );
        assert.strictEqual(afterSend.channel?.sendQueueStatus, "idle");
        assert.strictEqual(later.channel?.sendQueueStatus, "idle");
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-2),
          ["Hello?", "Later"],
        );
      }),
  );

  it.effect("never sends with a token that answers for someone else", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine, general } = adaWorld();
      const path = messagesPath(engine, general.id);
      const [view, sends] = yield* run(world, (messages) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "Mine", null);
          yield* waitForMessages((current) => current.channel?.sendQueueStatus === "offline");
          const sendsBefore = requestsTo(world, "POST", path).length;
          // The saved token now answers for Grace.
          world.server.sessions.set(adaToken, grace);
          world.server.mode = "up";
          const accounts = yield* Accounts;
          yield* accounts.checkAccounts;
          yield* waitForView((current) =>
            current.accounts.some((account) => account.status === "signed-out"),
          );
          yield* messages.refresh;
          yield* TestClock.adjust(longestSendRetryPause);
          for (let index = 0; index < 20; index += 1) yield* settle;
          return [
            yield* messages.view,
            requestsTo(world, "POST", path).length - sendsBefore,
          ] as const;
        }),
      );
      assert.strictEqual(sends, 0);
      // Kept for a new sign-in as Ada (in memory here; on the disk with a real cache).
      assert.deepStrictEqual(
        view.unsentCounts.map((count) => [count.channelId, count.waiting]),
        [[general.id, 1]],
      );
    }),
  );

  it.effect("deletes the unsent messages when the account signs out", () =>
    Effect.gen(function* () {
      const { world, engine, general } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "Never sent", null);
          yield* waitForMessages((current) => current.unsentCounts.length === 1);
          const accounts = yield* Accounts;
          yield* accounts.signOut(ada.id);
          return yield* nothingQueued;
        }),
      );
      assert.deepStrictEqual(view.unsentCounts, []);
    }),
  );

  it.effect("does nothing when the window names a channel that is not on screen", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          yield* messages.send(ada.id, engine, design.id, "Wrong channel", null);
          yield* messages.loadOlder(ada.id, engine, design.id);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(view.unsentCounts, []);
      assert.deepStrictEqual(requestsTo(world, "POST", messagesPath(engine, design.id)), []);
      assert.deepStrictEqual(requestsTo(world, "GET", messagesPath(engine, design.id)), []);
    }),
  );
});

/** The `after` requests to a channel's messages, as their query. */
/** The catch-up's pages after a position, each without its `positions=1`. */
const afterQueries = (world: TestWorld, engine: string, channelId: string) =>
  requestsTo(world, "GET", messagesPath(engine, channelId))
    .map((request) => withoutPositions(request.path.split("?")[1] ?? ""))
    .filter((query) => query.startsWith("afterPosition="));

describe("Catching up with the live connection", () => {
  it.effect("fetches what is new after the newest loaded message", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.post(general, grace, "Third");
          messageRoutes.post(general, grace, "Fourth");
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(40),
          );
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2, 3, 4]);
      assert.deepStrictEqual(textsOf(view)?.slice(2), ["Third", "Fourth"]);
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "afterPosition=20&limit=100",
      ]);
    }),
  );

  it.effect(
    "checks for newer messages on a notice with no position, from an older Worker, only for the channel on screen",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design, messageRoutes } = adaWorld();
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            messageRoutes.post(general, grace, "Third");
            yield* messages.channelAdvanced(
              { accountId: ada.id, workspaceId: engine, channelId: general.id },
              undefined,
            );
            messageRoutes.post(design, grace, "Elsewhere");
            const before = world.server.requests.length;
            yield* messages.channelAdvanced(
              { accountId: ada.id, workspaceId: engine, channelId: design.id },
              undefined,
            );
            // Another channel looks for itself when it is opened.
            assert.strictEqual(world.server.requests.length, before);
            return yield* messages.view;
          }),
        );
        assert.deepStrictEqual(textsOf(view)?.at(-1), "Third");
        assert.deepStrictEqual(afterQueries(world, engine, general.id), [
          "afterPosition=20&limit=100",
        ]);
      }),
  );

  it.effect("runs one fetch at a time, and a notice meanwhile sends nothing more", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.post(general, grace, "Third");
          const held = holdGets(world, messagesPath(engine, general.id));
          const first = yield* Effect.forkChild(messages.channelAdvanced(key, asPosition(30)));
          yield* waitForMessages(() => held.held() === 1);
          messageRoutes.post(general, grace, "Fourth");
          // Out while the first is held: it only notes the number.
          yield* messages.channelAdvanced(key, asPosition(40));
          assert.strictEqual(held.held(), 1);
          held.release();
          yield* Fiber.join(first);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2, 3, 4]);
      // The held answer was worked out after "Fourth", so one fetch brought both.
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "afterPosition=20&limit=100",
      ]);
    }),
  );

  it.effect("asks again while the page says more come after it", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.postMany(general, grace, 180);
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(120),
          );
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(
        sequencesOf(view),
        Array.from({ length: 182 }, (_, index) => index + 1),
      );
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "afterPosition=20&limit=100",
        "afterPosition=1020&limit=100",
      ]);
    }),
  );

  it.effect(
    `loads the newest page instead once ${maxCatchUpPages} pages in a row said more follow`,
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const latest = farBehind + 3;
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            messageRoutes.postMany(general, grace, farBehind + 1);
            yield* messages.channelAdvanced(
              { accountId: ada.id, workspaceId: engine, channelId: general.id },
              asPosition(10 * latest),
            );
            return yield* messages.view;
          }),
        );
        assert.deepStrictEqual(
          sequencesOf(view),
          Array.from({ length: 50 }, (_, index) => latest - 49 + index),
        );
        assert.isTrue(view.channel?.hasOlder);
        // Five full pages, then the newest page in place of the sixth.
        assert.strictEqual(afterQueries(world, engine, general.id).length, maxCatchUpPages);
      }),
  );

  it.effect("ignores a notice that is late, repeated, or for a channel not on screen", () =>
    Effect.gen(function* () {
      const { world, engine, general, design, messageRoutes } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          const before = world.server.requests.length;
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(20),
          );
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(10),
          );
          messageRoutes.post(design, grace, "Elsewhere");
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: design.id },
            asPosition(10),
          );
          // Another account's view of the same channel is another channel.
          yield* messages.channelAdvanced(
            { accountId: grace.id, workspaceId: engine, channelId: general.id },
            asPosition(90),
          );
          assert.strictEqual(world.server.requests.length, before);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2]);
    }),
  );

  it.effect("keeps the messages when catching up fails, and tries again at the next notice", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      const [failed, recovered] = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.post(general, grace, "Third");
          world.server.mode = "down";
          yield* messages.channelAdvanced(key, asPosition(30));
          const afterFailure = yield* messages.view;
          world.server.mode = "up";
          yield* messages.channelAdvanced(key, asPosition(30));
          return [afterFailure, yield* messages.view] as const;
        }),
      );
      assert.strictEqual(failed.channel?.status, "unreachable");
      assert.deepStrictEqual(sequencesOf(failed), [1, 2]);
      assert.strictEqual(recovered.channel?.status, "loaded");
      assert.deepStrictEqual(sequencesOf(recovered), [1, 2, 3]);
    }),
  );

  it.effect("asks once, not again and again, for a notice ahead of what the server shows", () =>
    Effect.gen(function* () {
      const { world, engine, general } = adaWorld();
      const view = yield* run(world, (messages) =>
        messages
          .channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(90),
          )
          .pipe(Effect.andThen(messages.view)),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2]);
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "afterPosition=20&limit=100",
      ]);
    }),
  );

  it.effect("catches up after a reload that was out when the notice came", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          // The refresh's answer is worked out before "Third" is saved.
          const held = holdAnswer(world, messagesPath(engine, general.id));
          const refreshing = yield* Effect.forkChild(messages.refresh);
          yield* waitForMessages(() => held.held() === 1);
          messageRoutes.post(general, grace, "Third");
          yield* messages.channelAdvanced(key, asPosition(30));
          held.release();
          yield* Fiber.join(refreshing);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2, 3]);
      // The refresh looked after 2 and found nothing yet; the notice it
      // heard meanwhile is caught up after its answer.
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "afterPosition=20&limit=100",
        "afterPosition=20&limit=100",
      ]);
    }),
  );
});

describe("Opening links", () => {
  it.effect("opens http, https and mailto links once each, and nothing else", () =>
    Effect.gen(function* () {
      const { world } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          for (const url of [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "zeke-desktop://invite#code=abc",
            "https://google.com@evil.example",
            "java\tscript:alert(1)",
            "https://example.com/page",
            "mailto:ada@test.invalid",
          ]) {
            yield* messages.openLink(url);
          }
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(world.browser.opened, [
        "https://example.com/page",
        "mailto:ada@test.invalid",
      ]);
      assert.isNull(view.notice);
    }),
  );

  it.effect("says so when the browser cannot open a link", () =>
    Effect.gen(function* () {
      const { world } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          world.browser.fail = true;
          yield* messages.openLink("https://example.com/");
          return yield* messages.view;
        }),
      );
      assert.strictEqual(view.notice, notices.linkNotOpened);
    }),
  );
});

describe("Logging", () => {
  it.effect("never logs a message's text or a link", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const secret = "zq-distinctive-message-text-81723";
      messageRoutes.post(general, grace, `Grace wrote ${secret}`);
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* run(world, (messages) =>
        Effect.gen(function* () {
          yield* messages.send(ada.id, engine, general.id, `Ada wrote ${secret}`, null);
          messageRoutes.post(general, grace, `Caught up ${secret}`);
          const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
          yield* messages.channelAdvanced(key, asPosition(50));
          world.server.mode = "down";
          messageRoutes.post(general, grace, `Not caught up ${secret}`);
          yield* messages.channelAdvanced(key, asPosition(60));
          yield* messages.send(ada.id, engine, general.id, `Unsent ${secret}`, null);
          yield* messages.refresh;
          world.server.mode = "unavailable";
          yield* messages.send(ada.id, engine, general.id, `Unsent ${secret}`, null);
          yield* messages.openLink(`javascript:${secret}`);
          // Not on screen, refused before anything is sent.
          yield* messages.send(
            ada.id,
            engine,
            "20000000-0000-4000-8000-0000000000ff",
            secret,
            null,
          );
          // Refused by the server, sent again, deleted, and a 401.
          world.server.mode = "up";
          yield* messages.refresh;
          yield* waitForMessages((view) => view.unsentCounts.length === 0);
          answerSendsWith(world.server, 400, { count: 2 });
          yield* messages.send(ada.id, engine, general.id, `Refused ${secret}`, null);
          const refused = yield* waitForMessages(
            (view) => view.channel?.unsent[0]?.status === "not-sent",
          );
          const id = refused.channel?.unsent[0]?.clientMessageId ?? "";
          yield* messages.retryUnsent(ada.id, engine, general.id, id);
          yield* waitForMessages((view) => view.channel?.unsent[0]?.status === "not-sent");
          yield* messages.deleteUnsent(ada.id, engine, general.id, id);
          answerSendsWith(world.server, 401);
          yield* messages.send(ada.id, engine, general.id, `Unauthorized ${secret}`, null);
          for (let index = 0; index < 10; index += 1) yield* settle;
        }),
      ).pipe(Effect.provide(Logger.layer([collectLogs])));
      // Something was logged, so the logger was listening.
      assert.isAbove(logLines.length, 0);
      for (const line of logLines) {
        assert.notInclude(line, secret);
      }
    }),
  );
});

/** Saves the first send to `path` at once, and holds its answer until released. */
const holdSendAnswer = (world: TestWorld, path: string) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<void>();
  let held = 0;
  world.server.answer = async (input, init) => {
    if (init?.method !== "POST" || requestUrl(input).pathname !== path || held >= 1) {
      return answering(input, init);
    }
    held += 1;
    const response = await answering(input, init);
    await release.promise;
    return response;
  };
  return { release: () => release.resolve(), held: () => held };
};

/**
 * Whether `text` showed once, without a gap: in every view published
 * after the first that has it, as an unsent row or a message, and never
 * as both, nor twice.
 */
const shownWithoutGap = (views: ReadonlyArray<MessagesViewEncoded>, text: string) => {
  const times = (view: MessagesViewEncoded) =>
    [
      ...(view.channel?.unsent ?? []),
      ...(view.channel?.messages ?? []),
      ...(view.channel?.thread?.replies ?? []),
      ...(view.channel?.thread?.unsent ?? []),
    ].filter((entry) => entry.text === text).length;
  const first = views.findIndex((view) => times(view) > 0);
  return first !== -1 && views.slice(first).every((view) => times(view) === 1);
};

describe("Sending by position", () => {
  it.effect(
    "shows a send that took the next sequence saved from its answer, before its notice",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const path = messagesPath(engine, general.id);
        const answered = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              const readsBefore = afterQueries(world, engine, general.id).length;
              yield* messages.send(ada.id, engine, general.id, "Right after", null);
              const view = yield* waitForMessages(
                (current) =>
                  current.channel?.messages.some((message) => message.text === "Right after") ??
                  false,
              );
              return { view, readsBefore };
            }),
          messagesWorld,
        );
        // Shown saved from the answer itself: no page brought it.
        assert.deepStrictEqual(textsOf(answered.view)?.at(-1), "Right after");
        assert.deepStrictEqual(unsentOf(answered.view), []);
        assert.strictEqual(requestsTo(world, "POST", path).length, 1);
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "Right after"));
      }),
  );

  it.effect(
    "keeps a send shown when its own notice's catch-up is out as its answer comes, after someone else's post",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const path = messagesPath(engine, general.id);
        const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
        const view = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              // Grace posted while nobody heard: Ada's send takes no next sequence.
              messageRoutes.post(general, grace, "Between");
              const answer = holdSendAnswer(world, path);
              yield* messages.send(ada.id, engine, general.id, "Mine", null);
              yield* waitUntil("the send saved", () => answer.held() === 1);
              const mine = messageRoutes.messagesOf(general.id).at(-1);
              // Its own notice comes first: the catch-up is out (held).
              const gets = holdGets(world, path);
              const notice = yield* Effect.forkChild(
                messages.channelAdvanced(key, asPosition(mine?.position ?? 0)),
              );
              yield* waitUntil("the catch-up out", () => gets.held() === 1);
              answer.release();
              yield* settle;
              // Answered, and still shown as being sent while the catch-up is out.
              assert.deepStrictEqual(unsentOf(yield* messages.view), [["Mine", "sending"]]);
              gets.release();
              yield* Fiber.join(notice);
              return yield* waitForMessages((current) => current.channel?.unsent.length === 0);
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(textsOf(view)?.slice(-2), ["Between", "Mine"]);
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "Mine"));
      }),
  );

  it.effect(
    "sends five quick messages one after the other, each shown from its answer, never vanishing",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const path = messagesPath(engine, general.id);
        const texts = ["One", "Two", "Three", "Four", "Five"];
        const view = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              for (const text of texts) {
                yield* messages.send(ada.id, engine, general.id, text, null);
              }
              return yield* waitForMessages(
                (current) =>
                  current.channel?.unsent.length === 0 &&
                  (current.channel?.messages.length ?? 0) === 2 + texts.length,
              );
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(textsOf(view)?.slice(2), texts);
        // One send per message; each answer showed its message, so none
        // waited for a page before the next went.
        assert.strictEqual(requestsTo(world, "POST", path).length, texts.length);
        for (const text of texts) {
          assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, text), text);
        }
      }),
  );

  it.effect(
    "falls back to the page after the run when someone posted between, and shows both",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const view = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              messageRoutes.post(general, grace, "Unheard");
              yield* messages.send(ada.id, engine, general.id, "After Grace", null);
              return yield* waitForMessages(
                (current) =>
                  current.channel?.unsent.length === 0 &&
                  (current.channel?.messages.length ?? 0) === 4,
              );
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(textsOf(view)?.slice(2), ["Unheard", "After Grace"]);
        // The page after the run's end brought both.
        assert.include(afterQueries(world, engine, general.id), "afterPosition=20&limit=100");
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "After Grace"));
      }),
  );

  it.effect("shows a plain reply in its open thread from its answer", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const messagesWorld = makeMessagesWorld();
      const parent = messageRoutes.messagesOf(general.id)[0];
      if (parent === undefined) throw new Error("No parent");
      const view = yield* run(
        world,
        (messages) =>
          Effect.gen(function* () {
            yield* messages.openThread(ada.id, engine, general.id, parent.id);
            yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
            yield* messages.send(ada.id, engine, general.id, "In the thread", {
              parentMessageId: parent.id,
              alsoInChannel: false,
            });
            return yield* waitForMessages(
              (current) =>
                current.channel?.thread?.replies.some((reply) => reply.text === "In the thread") ??
                false,
            );
          }),
        messagesWorld,
      );
      assert.deepStrictEqual(view.channel?.thread?.unsent, []);
      assert.strictEqual(view.channel?.messages[0]?.thread?.replyCount, 1);
      assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "In the thread"));
    }),
  );

  it.effect(
    "sends the next message while a left-out send's page is held, and counts the saved one nowhere as unsent",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const path = messagesPath(engine, general.id);
        const [meanwhile, view] = yield* run(
          world,
          (messages, channels) =>
            Effect.gen(function* () {
              messageRoutes.post(general, grace, "Unheard");
              const gets = holdGets(world, path);
              yield* messages.send(ada.id, engine, general.id, "First", null);
              yield* waitUntil("the page after the run asked", () => gets.held() === 1);
              // The page that brings "First" is out: the queue goes on.
              yield* messages.send(ada.id, engine, general.id, "Second", null);
              yield* waitUntil("both sent", () => requestsTo(world, "POST", path).length === 2);
              yield* settle;
              const held = yield* messages.view;
              gets.release();
              void channels;
              return [
                held,
                yield* waitForMessages(
                  (current) =>
                    current.channel?.unsent.length === 0 &&
                    (current.channel?.messages.length ?? 0) === 5,
                ),
              ] as const;
            }),
          messagesWorld,
        );
        // Saved and waiting for its page: shown as being sent, never unsent.
        assert.deepStrictEqual(
          meanwhile.channel?.unsent.map((row) => row.text),
          ["First", "Second"],
        );
        assert.deepStrictEqual(meanwhile.unsentCounts, []);
        assert.deepStrictEqual(textsOf(view)?.slice(2), ["Unheard", "First", "Second"]);
        for (const text of ["First", "Second"]) {
          assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, text), text);
        }
      }),
  );

  it.effect(
    "keeps a left-out send shown as being sent when the page that would bring it fails, until a load shows it",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const path = messagesPath(engine, general.id);
        const [failed, shown] = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              messageRoutes.post(general, grace, "Unheard");
              const answering = world.server.answer;
              const gets = holdGets(world, path);
              yield* messages.send(ada.id, engine, general.id, "Saved", null);
              yield* waitUntil("the page after the run asked", () => gets.held() === 1);
              gets.release("fail");
              const afterFailure = yield* waitForMessages(
                (current) => current.channel?.status === "unreachable",
              );
              world.server.answer = answering;
              // Saved: the next load that works brings it, and it was never sent again.
              yield* messages.refresh;
              return [
                afterFailure,
                yield* waitForMessages(
                  (current) =>
                    current.channel?.unsent.length === 0 &&
                    (current.channel?.messages.length ?? 0) === 4,
                ),
              ] as const;
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(unsentOf(failed), [["Saved", "sending"]]);
        assert.deepStrictEqual(failed.unsentCounts, []);
        assert.deepStrictEqual(textsOf(shown)?.slice(2), ["Unheard", "Saved"]);
        assert.strictEqual(requestsTo(world, "POST", path).length, 1);
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "Saved"));
      }),
  );

  it.effect(
    "brings a plain reply that fell back into its open thread with the page after the run",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const parent = messageRoutes.messagesOf(general.id)[0];
        if (parent === undefined) throw new Error("No parent");
        const view = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              yield* messages.openThread(ada.id, engine, general.id, parent.id);
              yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
              messageRoutes.post(general, grace, "Unheard");
              yield* messages.send(ada.id, engine, general.id, "Fell back", {
                parentMessageId: parent.id,
                alsoInChannel: false,
              });
              return yield* waitForMessages(
                (current) =>
                  (current.channel?.thread?.replies.some((reply) => reply.text === "Fell back") ??
                    false) &&
                  current.channel?.thread?.unsent.length === 0,
              );
            }),
          messagesWorld,
        );
        assert.strictEqual(view.channel?.messages[0]?.thread?.replyCount, 1);
        assert.include(afterQueries(world, engine, general.id), "afterPosition=20&limit=100");
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "Fell back"));
      }),
  );

  it.effect(
    "keeps a plain reply in its open thread when a newest page reaches it before the thread holds it",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const parent = messageRoutes.messagesOf(general.id)[0];
        if (parent === undefined) throw new Error("No parent");
        const repliesPath = `${messagesPath(engine, general.id)}/${parent.id}/replies`;
        const [waiting, view] = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              yield* messages.openThread(ada.id, engine, general.id, parent.id);
              yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
              // Far behind: the catch-up ends in a newest page, which carries
              // no plain replies, reaches the reply and replaces the run.
              messageRoutes.postMany(general, grace, farBehind + 10);
              const threadGets = holdGets(world, repliesPath);
              yield* messages.send(ada.id, engine, general.id, "Through the gap", {
                parentMessageId: parent.id,
                alsoInChannel: false,
              });
              yield* waitUntil("the thread asked again", () => threadGets.held() === 1);
              yield* settle;
              const held = yield* messages.view;
              threadGets.release();
              return [
                held,
                yield* waitForMessages(
                  (current) =>
                    (current.channel?.thread?.replies.some(
                      (reply) => reply.text === "Through the gap",
                    ) ??
                      false) &&
                    current.channel?.thread?.unsent.length === 0,
                ),
              ] as const;
            }),
          messagesWorld,
        );
        // The newest page reached the reply while the thread loaded again:
        // the reply still shows in the thread, as being sent.
        assert.strictEqual(afterQueries(world, engine, general.id).length, maxCatchUpPages);
        assert.deepStrictEqual(
          waiting.channel?.thread?.unsent.map((row) => [row.text, row.status]),
          [["Through the gap", "sending"]],
        );
        assert.deepStrictEqual(
          view.channel?.thread?.replies.map((reply) => reply.text),
          ["Through the gap"],
        );
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "Through the gap"));
      }),
  );

  it.effect(
    "lets a left-out send leave the queue when its channel leaves the screen, and shows it when opened again",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        const [away, back] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            messageRoutes.post(general, grace, "Unheard");
            const gets = holdGets(world, path);
            yield* messages.send(ada.id, engine, general.id, "Before leaving", null);
            yield* waitUntil("the page after the run asked", () => gets.held() === 1);
            yield* channels.select(ada.id, engine, design.id);
            const elsewhere = yield* waitForMessages(
              (current) =>
                current.channel?.channelId === design.id && current.unsentCounts.length === 0,
            );
            gets.release();
            yield* channels.select(ada.id, engine, general.id);
            return [
              elsewhere,
              yield* waitForMessages(
                (current) =>
                  current.channel?.channelId === general.id &&
                  (current.channel.messages.length ?? 0) === 4,
              ),
            ] as const;
          }),
        );
        assert.deepStrictEqual(away.unsentCounts, []);
        assert.deepStrictEqual(textsOf(back)?.slice(2), ["Unheard", "Before leaving"]);
        assert.deepStrictEqual(unsentOf(back), []);
      }),
  );
});

/**
 * Makes every send in `workspaceId` get a 500 while `failing.value`,
 * saving nothing (`answerSendsBy`); the other calls go through.
 */
const failSendsWhile = (world: TestWorld, workspaceId: string, failing: { value: boolean }) =>
  answerSendsBy(world, (send) =>
    failing.value && send.path.startsWith(`/api/workspaces/${workspaceId}/`) ? 500 : undefined,
  );

/** How far `pauseWith` moves the clock at a time. */
const pauseStep = 250;

/** How many steps of `pauseStep` `pauseWith` waits for the pause, at most. */
const pauseStepsAtMost = 200;

/**
 * How many rounds of `settle` let a send's whole chain (the request, its
 * answer, the queue's write, the view) run: a few, with room to spare.
 */
const settleRounds = 8;

/** Lets every timer and fiber due by now run. */
const settled = Effect.gen(function* () {
  for (let index = 0; index < settleRounds; index += 1) yield* settle;
});

/**
 * Sends `texts` in `channel` of `engine` while every send there gets a
 * 500 and loads succeed, and waits until sending is paused there.
 */
const pauseWith = (
  messages: Messages["Service"],
  messageRoutes: ReturnType<typeof adaWorld>["messageRoutes"],
  engine: string,
  channel: ReturnType<typeof adaWorld>["general"],
  texts: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    yield* loadSucceeds(messages, messageRoutes, engine, channel);
    for (const text of texts) {
      yield* messages.send(ada.id, engine, channel.id, text, null);
    }
    // A step at a time, so the pause starts at most one step before this
    // returns, and its first try is still far off.
    for (let step = 0; step < pauseStepsAtMost; step += 1) {
      yield* settled;
      const current = yield* messages.view;
      if (current.channel?.sendingPaused === true) {
        return current;
      }
      yield* TestClock.adjust(pauseStep);
    }
    throw new Error("Sending never paused");
  });

/** The texts of the sends to `path`, in the order sent. */
const textsSentTo = (world: TestWorld, path: string) =>
  requestsTo(world, "POST", path).map((request) => decodeSent(request.body).text);

describe("Pausing sending when the server keeps failing to take messages", () => {
  it.effect(
    "marks only a message the server keeps failing Not sent while other sends of its workspace succeed, and pauses nothing",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design, messageRoutes } = adaWorld();
        const generalPath = messagesPath(engine, general.id);
        // The server always fails this one message (its text, say), and
        // takes every other.
        answerSendsBy(world, (send) => (send.text === "Poison" ? 500 : undefined));
        const messagesWorld = makeMessagesWorld();
        const view = yield* run(
          world,
          (messages, channels) =>
            Effect.gen(function* () {
              yield* messages.send(ada.id, engine, general.id, "Poison", null);
              yield* messages.send(ada.id, engine, general.id, "After it", null);
              yield* waitForMessages(() => requestsTo(world, "POST", generalPath).length === 1);
              // Sends work in the workspace meanwhile: #design's goes.
              yield* channels.select(ada.id, engine, design.id);
              yield* loadedIn(design.id);
              yield* messages.send(ada.id, engine, design.id, "Elsewhere", null);
              yield* waitForMessages(() =>
                messageRoutes.messagesOf(design.id).some((message) => message.text === "Elsewhere"),
              );
              yield* channels.select(ada.id, engine, general.id);
              yield* loadedIn(general.id);
              // Its retries, a growing pause apart.
              for (let pass = 0; pass < maxUnexpectedAnswers; pass += 1) {
                yield* TestClock.adjust(longestSendRetryPause);
                yield* settled;
              }
              return yield* waitForMessages(
                (current) =>
                  current.channel?.unsent.length === 1 &&
                  (textsOf(current) ?? []).includes("After it"),
              );
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(
          view.channel?.unsent.map((row) => [row.text, row.status, row.problem]),
          [["Poison", "not-sent", problemSentences["not-done"]]],
        );
        for (const current of messagesWorld.messagesViews) {
          assert.isUndefined(current.channel?.sendingPaused);
        }
        assert.deepStrictEqual(textsSentTo(world, generalPath), [
          "Poison",
          "Poison",
          "Poison",
          "After it",
        ]);
      }),
  );

  it.effect(
    "tries one message at a time, with a pause that grows, not one per message, until Retry all",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design, messageRoutes } = adaWorld();
        const failing = { value: true };
        failSendsWhile(world, engine, failing);
        const sendsIn = () =>
          world.server.requests.filter(
            (request) =>
              request.method === "POST" &&
              request.path.startsWith(`/api/workspaces/${engine}/`) &&
              request.path.endsWith("/messages"),
          );
        const [paused, tries, view] = yield* run(world, (messages, channels) =>
          Effect.gen(function* () {
            // Two waiting in #design, then three in #general.
            yield* channels.select(ada.id, engine, design.id);
            yield* loadedIn(design.id);
            yield* messages.send(ada.id, engine, design.id, "Design one", null);
            yield* messages.send(ada.id, engine, design.id, "Design two", null);
            yield* channels.select(ada.id, engine, general.id);
            yield* loadedIn(general.id);
            const pausedView = yield* pauseWith(messages, messageRoutes, engine, general, [
              "One",
              "Two",
              "Three",
            ]);
            // Each try is one send, of one channel's first message, the
            // channels taking turns; nothing between tries.
            const perTry: Array<ReadonlyArray<string>> = [];
            for (let probe = 1; probe <= 5; probe += 1) {
              const before = sendsIn().length;
              yield* loadSucceeds(messages, messageRoutes, engine, general);
              yield* TestClock.adjust(pausedProbePause(probe) - pauseStep - 1);
              yield* settled;
              assert.strictEqual(sendsIn().length, before);
              yield* TestClock.adjust(pauseStep + 1);
              yield* waitForMessages(() => sendsIn().length > before);
              yield* settled;
              perTry.push(
                sendsIn()
                  .slice(before)
                  .map((request) => request.path),
              );
            }
            const stillPaused = yield* messages.view;
            assert.isTrue(stillPaused.channel?.sendingPaused);
            // Retry all, the server taking messages again: everything goes.
            failing.value = false;
            yield* messages.retryAllUnsent(ada.id, engine, general.id);
            return [pausedView, perTry, yield* nothingQueued] as const;
          }),
        );
        assert.deepStrictEqual(unsentOf(paused), [
          ["One", "waiting"],
          ["Two", "waiting"],
          ["Three", "waiting"],
        ]);
        assert.deepStrictEqual(
          tries.map((paths) => paths.length),
          [1, 1, 1, 1, 1],
        );
        assert.strictEqual(new Set(tries.map((paths) => paths[0])).size, 2);
        assert.strictEqual(pausedProbePause(5), longestPausedProbePause);
        assert.isUndefined(view.channel?.sendingPaused);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-3),
          ["One", "Two", "Three"],
        );
        assert.deepStrictEqual(
          messageRoutes.messagesOf(design.id).map((message) => message.text),
          ["Design one", "Design two"],
        );
      }),
  );

  it.effect(
    "on Retry all with the route still broken, marks the first message Not sent at once, then pauses again with the longer pause",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        failSendsWhile(world, engine, { value: true });
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            yield* pauseWith(messages, messageRoutes, engine, general, ["One", "Two"]);
            const before = requestsTo(world, "POST", path).length;
            yield* messages.retryAllUnsent(ada.id, engine, general.id);
            // "One" counts as asked by the person: Not sent at once. "Two"
            // goes next, and gets its own few tries.
            yield* waitForMessages((current) => current.channel?.unsent[0]?.status === "not-sent");
            const again = yield* pauseWith(messages, messageRoutes, engine, general, []);
            const paused = requestsTo(world, "POST", path).length;
            assert.deepStrictEqual(textsSentTo(world, path).slice(before), [
              "One",
              "Two",
              "Two",
              "Two",
            ]);
            // The next try comes after the second pause, not the first again.
            yield* TestClock.adjust(pausedProbePause(2) - pauseStep - 1);
            yield* settled;
            assert.strictEqual(requestsTo(world, "POST", path).length, paused);
            yield* TestClock.adjust(pauseStep + 1);
            yield* waitForMessages(() => requestsTo(world, "POST", path).length === paused + 1);
            return again;
          }),
        );
        assert.deepStrictEqual(unsentOf(view), [
          ["One", "not-sent"],
          ["Two", "waiting"],
        ]);
      }),
  );

  it.effect(
    "on Retry all in one channel whose first message the server always fails, marks that one Not sent and sends the rest",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        answerSendsBy(world, (send) => (send.text === "Poison" ? 500 : undefined));
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            // Nothing else is sent in the workspace: nothing tells the
            // message from the route, so it pauses.
            yield* pauseWith(messages, messageRoutes, engine, general, ["Poison", "Behind"]);
            yield* messages.retryAllUnsent(ada.id, engine, general.id);
            return yield* waitForMessages(
              (current) =>
                current.channel?.unsent.length === 1 && (textsOf(current) ?? []).includes("Behind"),
            );
          }),
        );
        assert.deepStrictEqual(
          view.channel?.unsent.map((row) => [row.text, row.status, row.problem]),
          [["Poison", "not-sent", problemSentences["not-done"]]],
        );
        assert.isUndefined(view.channel?.sendingPaused);
        assert.deepStrictEqual(textsSentTo(world, path).slice(-2), ["Poison", "Behind"]);
      }),
  );

  it.effect(
    "ends a pause when a try in another channel succeeds, then marks the message the server keeps failing Not sent",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, design, messageRoutes } = adaWorld();
        const generalPath = messagesPath(engine, general.id);
        const designPath = messagesPath(engine, design.id);
        answerSendsBy(world, (send) => (send.text === "Poison" ? 500 : undefined));
        const messagesWorld = makeMessagesWorld();
        const view = yield* run(
          world,
          (messages, channels) =>
            Effect.gen(function* () {
              yield* pauseWith(messages, messageRoutes, engine, general, ["Poison", "Behind"]);
              // Written while paused: it waits.
              yield* channels.select(ada.id, engine, design.id);
              yield* loadedIn(design.id);
              yield* messages.send(ada.id, engine, design.id, "Fine", null);
              yield* settled;
              assert.strictEqual(requestsTo(world, "POST", designPath).length, 0);
              yield* channels.select(ada.id, engine, general.id);
              yield* loadedIn(general.id);
              // The first try is #general's "Poison" again; the second,
              // #design's "Fine", succeeds and ends the pause.
              yield* TestClock.adjust(pausedProbePause(1));
              yield* settled;
              assert.strictEqual(requestsTo(world, "POST", designPath).length, 0);
              yield* TestClock.adjust(pausedProbePause(2));
              return yield* waitForMessages(
                (current) =>
                  current.channel?.unsent.length === 1 &&
                  (textsOf(current) ?? []).includes("Behind"),
              );
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(
          view.channel?.unsent.map((row) => [row.text, row.status]),
          [["Poison", "not-sent"]],
        );
        assert.isUndefined(view.channel?.sendingPaused);
        assert.deepStrictEqual(textsSentTo(world, designPath), ["Fine"]);
        assert.deepStrictEqual(textsSentTo(world, generalPath).slice(-2), ["Poison", "Behind"]);
      }),
  );

  it.effect("ends the pause once the person deletes every waiting message, and tries no more", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const path = messagesPath(engine, general.id);
      failSendsWhile(world, engine, { value: true });
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          const paused = yield* pauseWith(messages, messageRoutes, engine, general, ["Held"]);
          const before = requestsTo(world, "POST", path).length;
          yield* messages.deleteUnsent(
            ada.id,
            engine,
            general.id,
            paused.channel?.unsent[0]?.clientMessageId ?? "",
          );
          const ended = yield* waitForMessages(
            (current) => current.channel?.sendingPaused === undefined,
          );
          yield* TestClock.adjust(longestPausedProbePause * 2);
          yield* settled;
          assert.strictEqual(requestsTo(world, "POST", path).length, before);
          return ended;
        }),
      );
      assert.deepStrictEqual(view.unsentCounts, []);
    }),
  );

  it.effect(
    "on Retry all that cannot start a channel, leaves its first message unmarked, so its later try counts as usual",
    () =>
      Effect.gen(function* () {
        const unread = { value: false };
        const { world, engine, general, messageRoutes } = adaWorld({
          cache: cacheWithUnreadQueue(unread),
        });
        const path = messagesPath(engine, general.id);
        failSendsWhile(world, engine, { value: true });
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            yield* pauseWith(messages, messageRoutes, engine, general, ["Held"]);
            // The unsent messages on this computer cannot be read just now:
            // Retry all starts nothing.
            unread.value = true;
            const before = requestsTo(world, "POST", path).length;
            yield* messages.retryAllUnsent(ada.id, engine, general.id);
            yield* settled;
            assert.strictEqual(requestsTo(world, "POST", path).length, before);
            // Read again: its automatic try gets a 500, which is not the
            // person's answer, so it is not Not sent at once; with no send
            // succeeding there, sending pauses again.
            unread.value = false;
            yield* loadSucceeds(messages, messageRoutes, engine, general);
            yield* TestClock.adjust(longestSendRetryPause);
            yield* waitForMessages(() => requestsTo(world, "POST", path).length === before + 1);
            return yield* waitForMessages((current) => current.channel?.sendingPaused === true);
          }),
        );
        assert.deepStrictEqual(unsentOf(view), [["Held", "waiting"]]);
      }),
  );

  it.effect(
    "on Try again of a newer message while paused, sends an older one waiting ahead of it in its channel first",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        const failing = { value: false };
        failSendsWhile(world, engine, failing);
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            // Both refused with our server's tag: Not sent.
            refuseSends(world, path, 400, 2);
            yield* messages.send(ada.id, engine, general.id, "Older", null);
            yield* messages.send(ada.id, engine, general.id, "Newer", null);
            const refused = yield* waitForMessages(
              (current) =>
                current.channel?.unsent.filter((row) => row.status === "not-sent").length === 2,
            );
            const [older, newer] = refused.channel?.unsent ?? [];
            // The older one's Try again finds the server busy: it waits.
            answerSendsWith(world.server, 503, { path });
            yield* messages.retryUnsent(ada.id, engine, general.id, older?.clientMessageId ?? "");
            yield* waitForMessages((current) => current.channel?.unsent[0]?.status === "waiting");
            // Then every send fails while loads work: paused, the older
            // one waiting ahead of the newer one, not sent.
            failing.value = true;
            const paused = yield* pauseWith(messages, messageRoutes, engine, general, []);
            assert.deepStrictEqual(unsentOf(paused), [
              ["Older", "waiting"],
              ["Newer", "not-sent"],
            ]);
            // Working again: Try again on the newer one sends the older
            // one first, in the channel's order.
            failing.value = false;
            const before = requestsTo(world, "POST", path).length;
            yield* messages.retryUnsent(ada.id, engine, general.id, newer?.clientMessageId ?? "");
            const done = yield* nothingQueued;
            assert.deepStrictEqual(textsSentTo(world, path).slice(before), ["Older", "Newer"]);
            return done;
          }),
        );
        assert.isUndefined(view.channel?.sendingPaused);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-2),
          ["Older", "Newer"],
        );
      }),
  );

  it.effect("forgets a pause when the account signs out, and tries no more", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      failSendsWhile(world, engine, { value: true });
      const sends = () =>
        world.server.requests.filter(
          (request) => request.method === "POST" && request.path.endsWith("/messages"),
        ).length;
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          yield* pauseWith(messages, messageRoutes, engine, general, ["Held"]);
          const before = sends();
          const accounts = yield* Accounts;
          yield* accounts.signOut(ada.id);
          const signedOut = yield* nothingQueued;
          yield* TestClock.adjust(longestPausedProbePause * 2);
          yield* settled;
          assert.strictEqual(sends(), before);
          return signedOut;
        }),
      );
      assert.isNull(view.channel);
    }),
  );

  it.effect("stays paused when a send in another workspace of the account succeeds", () =>
    Effect.gen(function* () {
      const { world, routes, engine, compilers, general, messageRoutes } = adaWorld();
      const compilersWorkspace = world.server.workspaces.find(
        (candidate) => candidate.id === compilers,
      );
      if (compilersWorkspace === undefined) throw new Error("No workspace");
      const compilersGeneral = routes.generalOf(compilersWorkspace);
      const path = messagesPath(engine, general.id);
      failSendsWhile(world, engine, { value: true });
      const view = yield* run(world, (messages, channels, workspaces) =>
        Effect.gen(function* () {
          yield* pauseWith(messages, messageRoutes, engine, general, ["Held"]);
          const before = requestsTo(world, "POST", path).length;
          yield* workspaces.select(ada.id, compilers);
          yield* waitForChannels((current) => current.workspace?.workspaceId === compilers);
          yield* channels.select(ada.id, compilers, compilersGeneral.id);
          yield* loadedIn(compilersGeneral.id);
          yield* messages.send(ada.id, compilers, compilersGeneral.id, "Elsewhere", null);
          yield* waitForMessages((current) => (textsOf(current) ?? []).includes("Elsewhere"));
          yield* settled;
          // Nothing more went in the Analytical Engine.
          assert.strictEqual(requestsTo(world, "POST", path).length, before);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(
        view.unsentCounts.map((count) => [count.workspaceId, count.waiting]),
        [[engine, 1]],
      );
    }),
  );

  it.effect(
    "tries one message when the live connection opens, and goes on only if it succeeds",
    () =>
      Effect.gen(function* () {
        const { world, adaToken, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        const failing = { value: true };
        failSendsWhile(world, engine, failing);
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            yield* pauseWith(messages, messageRoutes, engine, general, ["Held", "Also"]);
            // Still failing: one try, and still paused.
            const before = requestsTo(world, "POST", path).length;
            yield* messages.catchUpWorkspace({ accountId: ada.id, token: adaToken }, engine);
            yield* waitForMessages(() => requestsTo(world, "POST", path).length === before + 1);
            yield* settled;
            assert.strictEqual(requestsTo(world, "POST", path).length, before + 1);
            assert.isTrue((yield* messages.view).channel?.sendingPaused);
            // Working again: the try succeeds, and the rest go.
            failing.value = false;
            yield* messages.catchUpWorkspace({ accountId: ada.id, token: adaToken }, engine);
            return yield* nothingQueued;
          }),
        );
        assert.isUndefined(view.channel?.sendingPaused);
        assert.deepStrictEqual(
          messageRoutes
            .messagesOf(general.id)
            .map((message) => message.text)
            .slice(-2),
          ["Held", "Also"],
        );
      }),
  );

  it.effect(
    "sends the person's Try again alone while paused, ending the pause only when it succeeds",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const path = messagesPath(engine, general.id);
        const view = yield* run(world, (messages) =>
          Effect.gen(function* () {
            // Our server refuses the first message with its tag: Not sent,
            // as ever.
            refuseSends(world, path, 400);
            yield* messages.send(ada.id, engine, general.id, "Refused", null);
            const refused = yield* waitForMessages(
              (current) => current.channel?.unsent[0]?.status === "not-sent",
            );
            const refusedId = refused.channel?.unsent[0]?.clientMessageId ?? "";
            const failing = { value: true };
            failSendsWhile(world, engine, failing);
            const pausedView = yield* pauseWith(messages, messageRoutes, engine, general, ["Held"]);
            assert.deepStrictEqual(unsentOf(pausedView), [
              ["Refused", "not-sent"],
              ["Held", "waiting"],
            ]);
            // Still failing: only that message goes, it is Not sent again
            // at once, and the pause stays.
            const before = requestsTo(world, "POST", path).length;
            yield* messages.retryUnsent(ada.id, engine, general.id, refusedId);
            yield* waitForMessages(
              (current) =>
                requestsTo(world, "POST", path).length === before + 1 &&
                current.channel?.unsent[0]?.status === "not-sent",
            );
            yield* settled;
            assert.deepStrictEqual(textsSentTo(world, path).slice(before), ["Refused"]);
            assert.isTrue((yield* messages.view).channel?.sendingPaused);
            // Working again, with no clock moving: the Try again's success
            // ends the pause, and the message held after it goes.
            failing.value = false;
            yield* messages.retryUnsent(ada.id, engine, general.id, refusedId);
            const done = yield* nothingQueued;
            assert.deepStrictEqual(textsSentTo(world, path).slice(before + 1), ["Refused", "Held"]);
            return done;
          }),
        );
        assert.isUndefined(view.channel?.sendingPaused);
      }),
  );
});

/**
 * Fails every `GET` of `path` while `failing.value`: with a 503, or like
 * a dropped connection (`"drop"`). Sends go through.
 */
const failGets = (
  world: TestWorld,
  path: string,
  how: "503" | "drop",
  failing: { value: boolean },
) => {
  const answering = world.server.answer;
  world.server.answer = async (input, init) => {
    if (
      !failing.value ||
      (init?.method ?? "GET") !== "GET" ||
      requestUrl(input).pathname !== path
    ) {
      return answering(input, init);
    }
    world.server.requests.push({
      method: "GET",
      path,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: undefined,
    });
    if (how === "drop") {
      throw new TypeError("fetch failed");
    }
    return new Response("Service Unavailable", { status: 503 });
  };
};

describe("A saved send the list cannot take yet", () => {
  for (const how of ["503", "drop"] as const) {
    it.effect(
      `stays shown as being sent in a channel with no messages loaded when the load after it fails (${how === "503" ? "a 503" : "a dropped connection"}), until a load shows it`,
      () =>
        Effect.gen(function* () {
          const { world, engine, design } = adaWorld();
          const messagesWorld = makeMessagesWorld();
          const path = messagesPath(engine, design.id);
          const failing = { value: true };
          failGets(world, path, how, failing);
          const gets = () => requestsTo(world, "GET", path).length;
          const [failed, shown] = yield* run(
            world,
            (messages, channels) =>
              Effect.gen(function* () {
                // The channel's first load fails: no run of messages.
                yield* channels.select(ada.id, engine, design.id);
                yield* waitForMessages(
                  (current) =>
                    current.channel?.channelId === design.id &&
                    current.channel.status === "unreachable",
                );
                const loadsBefore = gets();
                yield* messages.send(ada.id, engine, design.id, "Saved", null);
                // Saved; the newest page that would show it fails too.
                yield* waitUntil(
                  "the send saved and the load after it failed",
                  () => requestsTo(world, "POST", path).length === 1 && gets() > loadsBefore,
                );
                yield* settle;
                const afterFailure = yield* messages.view;
                failing.value = false;
                yield* messages.refresh;
                return [
                  afterFailure,
                  yield* waitForMessages(
                    (current) =>
                      current.channel?.unsent.length === 0 &&
                      (textsOf(current) ?? []).includes("Saved"),
                  ),
                ] as const;
              }),
            messagesWorld,
          );
          assert.strictEqual(failed.channel?.status, "unreachable");
          // No run of messages: the send's answer could join none.
          assert.deepStrictEqual(textsOf(failed), []);
          assert.deepStrictEqual(unsentOf(failed), [["Saved", "sending"]]);
          assert.deepStrictEqual(failed.unsentCounts, []);
          assert.deepStrictEqual(textsOf(shown), ["Saved"]);
          // Saved once, never sent again, and never off the screen.
          assert.strictEqual(requestsTo(world, "POST", path).length, 1);
          assert.isTrue(
            shownWithoutGap(
              messagesWorld.messagesViews.filter((view) => view.channel?.channelId === design.id),
              "Saved",
            ),
          );
        }),
    );
  }

  for (const outcome of ["answer", "fail"] as const) {
    it.effect(
      `stays shown when its answer comes while the channel's first load is out, and that load ${outcome === "answer" ? "lands" : "fails"}`,
      () =>
        Effect.gen(function* () {
          const { world, engine, design } = adaWorld();
          const messagesWorld = makeMessagesWorld();
          const path = messagesPath(engine, design.id);
          const [whileOut, shown] = yield* run(
            world,
            (messages, channels) =>
              Effect.gen(function* () {
                const gets = holdGets(world, path);
                yield* channels.select(ada.id, engine, design.id);
                yield* waitUntil("the first load out", () => gets.held() === 1);
                yield* messages.send(ada.id, engine, design.id, "Saved", null);
                yield* waitUntil(
                  "the send saved",
                  () => requestsTo(world, "POST", path).length === 1,
                );
                yield* settle;
                const held = yield* messages.view;
                gets.release(outcome);
                if (outcome === "fail") {
                  const failedView = yield* waitForMessages(
                    (current) =>
                      current.channel?.channelId === design.id &&
                      current.channel.status === "unreachable",
                  );
                  assert.deepStrictEqual(unsentOf(failedView), [["Saved", "sending"]]);
                  // Every load from now on answers.
                  world.server.answer = gets.answering;
                  yield* messages.refresh;
                }
                return [
                  held,
                  yield* waitForMessages(
                    (current) =>
                      current.channel?.unsent.length === 0 &&
                      (textsOf(current) ?? []).includes("Saved"),
                  ),
                ] as const;
              }),
            messagesWorld,
          );
          // Answered while the load was out: still shown, as being sent.
          assert.deepStrictEqual(unsentOf(whileOut), [["Saved", "sending"]]);
          assert.deepStrictEqual(whileOut.unsentCounts, []);
          assert.deepStrictEqual(textsOf(shown), ["Saved"]);
          assert.strictEqual(requestsTo(world, "POST", path).length, 1);
          assert.isTrue(
            shownWithoutGap(
              messagesWorld.messagesViews.filter((view) => view.channel?.channelId === design.id),
              "Saved",
            ),
          );
        }),
    );
  }

  it.effect(
    "stays shown when its answer comes while a load is out after someone else's post, and that load fails",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const path = messagesPath(engine, general.id);
        const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
        const [failed, shown] = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              messageRoutes.post(general, grace, "Between");
              const answer = holdSendAnswer(world, path);
              yield* messages.send(ada.id, engine, general.id, "Mine", null);
              yield* waitUntil("the send saved", () => answer.held() === 1);
              const mine = messageRoutes.messagesOf(general.id).at(-1);
              // Its own notice comes first: the catch-up is out (held).
              const gets = holdGets(world, path);
              const notice = yield* Effect.forkChild(
                messages.channelAdvanced(key, asPosition(mine?.position ?? 0)),
              );
              yield* waitUntil("the catch-up out", () => gets.held() === 1);
              answer.release();
              yield* settle;
              gets.release("fail");
              yield* Fiber.join(notice);
              yield* settle;
              const afterFailure = yield* messages.view;
              world.server.answer = gets.answering;
              yield* messages.refresh;
              return [
                afterFailure,
                yield* waitForMessages((current) => current.channel?.unsent.length === 0),
              ] as const;
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(unsentOf(failed), [["Mine", "sending"]]);
        assert.deepStrictEqual(failed.unsentCounts, []);
        assert.deepStrictEqual(textsOf(shown)?.slice(-2), ["Between", "Mine"]);
        assert.strictEqual(requestsTo(world, "POST", path).length, 1);
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "Mine"));
      }),
  );

  it.effect(
    "keeps a plain reply in its open thread when the thread's load after a newest page fails, until the channel's next answer loads the thread (#118)",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const parent = messageRoutes.messagesOf(general.id)[0];
        if (parent === undefined) throw new Error("No parent");
        const path = messagesPath(engine, general.id);
        const repliesPath = `${path}/${parent.id}/replies`;
        const [failed, view] = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              yield* messages.openThread(ada.id, engine, general.id, parent.id);
              yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
              // Far behind: the catch-up ends in a newest page, which carries
              // no plain replies, reaches the reply and replaces the run.
              messageRoutes.postMany(general, grace, farBehind + 10);
              const threadGets = holdGets(world, repliesPath);
              yield* messages.send(ada.id, engine, general.id, "Through the gap", {
                parentMessageId: parent.id,
                alsoInChannel: false,
              });
              yield* waitUntil("the thread asked again", () => threadGets.held() === 1);
              yield* settle;
              // The thread's load fails.
              threadGets.release("fail");
              const afterFailure = yield* waitForMessages(
                (current) => current.channel?.thread?.status === "unreachable",
              );
              world.server.answer = threadGets.answering;
              // Someone posts: the channel's next answer loads the thread again.
              const later = messageRoutes.post(general, grace, "Later");
              yield* messages.channelAdvanced(
                { accountId: ada.id, workspaceId: engine, channelId: general.id },
                asPosition(later.position),
              );
              return [
                afterFailure,
                yield* waitForMessages(
                  (current) =>
                    (current.channel?.thread?.replies.some(
                      (reply) => reply.text === "Through the gap",
                    ) ??
                      false) &&
                    current.channel?.thread?.unsent.length === 0,
                ),
              ] as const;
            }),
          messagesWorld,
        );
        // Saved, so shown in its thread as being sent, and unsent nowhere.
        assert.deepStrictEqual(
          failed.channel?.thread?.unsent.map((row) => [row.text, row.status]),
          [["Through the gap", "sending"]],
        );
        assert.deepStrictEqual(failed.unsentCounts, []);
        assert.strictEqual(view.channel?.thread?.status, "loaded");
        assert.deepStrictEqual(
          view.channel?.thread?.replies.map((reply) => reply.text),
          ["Through the gap"],
        );
        // Sent once, and never off the screen.
        assert.strictEqual(requestsTo(world, "POST", path).length, 1);
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "Through the gap"));
      }),
  );

  it.effect(
    "keeps a plain reply in its open thread when its answer comes while the thread's first load is out and that load fails, until the window's focus loads the thread (#118)",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const messagesWorld = makeMessagesWorld();
        const parent = messageRoutes.messagesOf(general.id)[0];
        if (parent === undefined) throw new Error("No parent");
        const path = messagesPath(engine, general.id);
        const repliesPath = `${path}/${parent.id}/replies`;
        const [failed, view] = yield* run(
          world,
          (messages) =>
            Effect.gen(function* () {
              yield* waitForMessages((current) => current.channel?.status === "loaded");
              // The thread's first load is out (held) when the reply is saved.
              const threadGets = holdGets(world, repliesPath);
              const opening = yield* Effect.forkChild(
                messages.openThread(ada.id, engine, general.id, parent.id),
              );
              yield* waitUntil("the thread asked", () => threadGets.held() === 1);
              const newestReads = () =>
                requestsTo(world, "GET", path).filter(
                  (request) => withoutPositions(request.path.split("?")[1] ?? "") === "limit=50",
                ).length;
              const newestBefore = newestReads();
              messageRoutes.postMany(general, grace, farBehind + 10);
              yield* messages.send(ada.id, engine, general.id, "While loading", {
                parentMessageId: parent.id,
                alsoInChannel: false,
              });
              // The newest page reaches the reply and replaces the run.
              yield* waitUntil("the newest page asked", () => newestReads() > newestBefore);
              yield* settle;
              threadGets.release("fail");
              yield* Fiber.join(opening);
              const afterFailure = yield* waitForMessages(
                (current) => current.channel?.thread?.status === "unreachable",
              );
              world.server.answer = threadGets.answering;
              yield* messages.refresh;
              return [
                afterFailure,
                yield* waitForMessages(
                  (current) =>
                    (current.channel?.thread?.replies.some(
                      (reply) => reply.text === "While loading",
                    ) ??
                      false) &&
                    current.channel?.thread?.unsent.length === 0,
                ),
              ] as const;
            }),
          messagesWorld,
        );
        assert.deepStrictEqual(
          failed.channel?.thread?.unsent.map((row) => [row.text, row.status]),
          [["While loading", "sending"]],
        );
        assert.deepStrictEqual(failed.unsentCounts, []);
        assert.deepStrictEqual(
          view.channel?.thread?.replies.map((reply) => reply.text),
          ["While loading"],
        );
        assert.strictEqual(requestsTo(world, "POST", path).length, 1);
        assert.isTrue(shownWithoutGap(messagesWorld.messagesViews, "While loading"));
      }),
  );
});
