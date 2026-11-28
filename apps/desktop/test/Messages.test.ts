import { assert, describe, it } from "@effect/vitest";
import { type MessagesViewEncoded, SendMessageRequest, type WorkspacesView } from "@zeke/shared";
import { Effect, Fiber, Logger, Schema } from "effect";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Channels, notices as channelNotices } from "../src/main/channels/Channels.ts";
import type { Members } from "../src/main/members/Members.ts";
import { maxCatchUpDistance } from "../src/main/messages/messageLists.ts";
import { Messages, notices } from "../src/main/messages/Messages.ts";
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
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  installMessageRoutes,
  makeMessagesWorld,
  type MessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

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
const adaWorld = () => {
  const world = makeWorld();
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
      assert.isNull(first.channel?.unsent);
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
        (request) => request.path.includes("before="),
      );
      assert.deepStrictEqual(
        olderRequests.map((request) => request.path.split("?")[1]),
        ["before=71&limit=50", "before=71&limit=50", "before=21&limit=50"],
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
        "after=2&limit=100",
        "after=102&limit=100",
      ]);
    }),
  );

  it.effect("replaces the loaded messages with the newest page when far behind", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.postMany(general, grace, maxCatchUpDistance + 160);
          yield* messages.refresh;
          return yield* messages.view;
        }),
      );
      // The first page after 2 shows how far behind the channel is; the
      // newest page then does not reach back to the loaded messages.
      const latest = maxCatchUpDistance + 162;
      assert.deepStrictEqual(
        sequencesOf(view),
        Array.from({ length: 50 }, (_, index) => latest - 49 + index),
      );
      assert.isTrue(view.channel?.hasOlder);
      assert.deepStrictEqual(afterQueries(world, engine, general.id), ["after=2&limit=100"]);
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

describe("Sending a message", () => {
  it.effect("sends with a new id, then loads the newest page, and clears the unsent text", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const messagesWorld = makeMessagesWorld();
      const view = yield* run(
        world,
        (messages) =>
          Effect.gen(function* () {
            // Grace posts meanwhile; Ada's message comes after hers.
            messageRoutes.post(general, grace, "Are you there?");
            yield* messages.send(ada.id, engine, general.id, "Yes, *here*");
            return yield* messages.view;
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
      assert.isNull(view.channel?.unsent);
      const path = messagesPath(engine, general.id);
      const afterSend = world.server.requests.filter(
        (request) => request.path.split("?")[0] === path,
      );
      assert.deepStrictEqual(
        afterSend.slice(-2).map((request) => request.method),
        ["POST", "GET"],
      );
      const [clientMessageId] = clientIdsSentTo(world, path);
      assert.match(clientMessageId ?? "", /^[0-9a-f-]{36}$/);
      // The window saw the text box sending, and the message arrive with
      // the text box cleared in the same view.
      assert.isTrue(
        messagesWorld.messagesViews.some(
          (current) => current.channel?.unsent?.status === "sending",
        ),
      );
      const firstWithMessage = messagesWorld.messagesViews.find((current) =>
        textsOf(current)?.includes("Yes, *here*"),
      );
      assert.isNull(firstWithMessage?.channel?.unsent);
    }),
  );

  it.effect(
    "shows a message that continues the list at once, and loads the newest page after",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = adaWorld();
        const path = messagesPath(engine, general.id);
        const [shown, after] = yield* run(world, (messages) =>
          Effect.gen(function* () {
            // The reload after the send does not answer until released, so
            // the send can finish only if it does not wait for it.
            const held = holdGets(world, path);
            yield* messages.send(ada.id, engine, general.id, "Right after");
            const view = yield* messages.view;
            yield* waitForMessages(() => held.held() === 1);
            held.release();
            yield* waitForMessages(() => world.server.requests.at(-1)?.method === "GET");
            yield* settle;
            return [view, yield* messages.view] as const;
          }),
        );
        assert.deepStrictEqual(sequencesOf(shown), [1, 2, 3]);
        assert.isNull(shown.channel?.unsent);
        assert.deepStrictEqual(sequencesOf(after), [1, 2, 3]);
        assert.strictEqual(after.channel?.status, "loaded");
      }),
  );

  it.effect("loads the newest page first when others posted, and clears the text if it fails", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const path = messagesPath(engine, general.id);
      const [during, after] = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.post(general, grace, "Meanwhile");
          const held = holdGets(world, path);
          const sending = yield* Effect.forkChild(
            messages.send(ada.id, engine, general.id, "After a gap"),
          );
          yield* waitForMessages(() => held.held() === 1);
          const view = yield* messages.view;
          held.release("fail");
          yield* Fiber.join(sending);
          return [view, yield* messages.view] as const;
        }),
      );
      // While the reload is out, the message is not shown alone, in place of the list.
      assert.deepStrictEqual(sequencesOf(during), [1, 2]);
      assert.strictEqual(during.channel?.unsent?.status, "sending");
      // The reload failed, but the message is saved: no longer unsent, and
      // the list follows the rule for a gap (only the new message, with
      // older ones to load).
      assert.isNull(after.channel?.unsent);
      assert.deepStrictEqual(sequencesOf(after), [4]);
      assert.isTrue(after.channel?.hasOlder);
    }),
  );

  it.effect("keeps a failed message's text, and sends the same text again with a new id", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const [failed, sent] = yield* run(world, (messages) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "Try me");
          const afterFailure = yield* messages.view;
          world.server.mode = "up";
          yield* messages.send(ada.id, engine, general.id, "Try me");
          return [afterFailure, yield* messages.view] as const;
        }),
      );
      assert.deepStrictEqual(failed.channel?.unsent, {
        text: "Try me",
        status: "failed",
        problem: notices.unreachable,
      });
      assert.isNull(sent.channel?.unsent);
      // Only Try again (`retryUnsent`) reuses the failed message's id.
      const [first, second] = clientIdsSentTo(world, messagesPath(engine, general.id));
      assert.isDefined(first);
      assert.isDefined(second);
      assert.notStrictEqual(second, first);
      assert.strictEqual(messageRoutes.messagesOf(general.id).length, 3);
    }),
  );

  it.effect("posts a message once when its answer was lost and it is retried", () =>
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
          yield* messages.send(ada.id, engine, general.id, "Only once");
          assert.strictEqual((yield* messages.view).channel?.unsent?.status, "failed");
          yield* messages.retryUnsent(ada.id, engine, general.id);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello from Grace", "Hello from Ada", "Only once"],
      );
      assert.deepStrictEqual(textsOf(view)?.slice(-1), ["Only once"]);
      assert.isNull(view.channel?.unsent);
    }),
  );

  it.effect("tries a failed message again with its own text and id", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "Again, please");
          world.server.mode = "up";
          yield* messages.retryUnsent(ada.id, engine, general.id);
          return yield* messages.view;
        }),
      );
      const [first, retry] = clientIdsSentTo(world, messagesPath(engine, general.id));
      assert.isDefined(first);
      assert.strictEqual(retry, first);
      assert.strictEqual(messageRoutes.messagesOf(general.id).at(-1)?.text, "Again, please");
      assert.isNull(view.channel?.unsent);
    }),
  );

  it.effect("sends nothing for a retry that arrives after a load showed the message saved", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const path = messagesPath(engine, general.id);
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          // The server saves the send, but its answer never arrives.
          const answering = world.server.answer;
          world.server.answer = async (input, init) => {
            const response = await answering(input, init);
            if (init?.method === "POST" && requestUrl(input).pathname === path) {
              throw new TypeError("fetch failed");
            }
            return response;
          };
          yield* messages.send(ada.id, engine, general.id, "hi");
          assert.strictEqual((yield* messages.view).channel?.unsent?.status, "failed");
          // The window gets focus: the reload finds "hi" saved, before the
          // window has drawn that, and the person presses Try again.
          yield* messages.refresh;
          yield* messages.retryUnsent(ada.id, engine, general.id);
          return yield* messages.view;
        }),
      );
      assert.strictEqual(requestsTo(world, "POST", path).length, 1);
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello from Grace", "Hello from Ada", "hi"],
      );
      assert.isNull(view.channel?.unsent);
    }),
  );

  it.effect("clears a failed message once a load shows it was saved after all", () =>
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
          yield* messages.send(ada.id, engine, general.id, "Saved anyway");
          yield* messages.refresh;
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(textsOf(view)?.slice(-1), ["Saved anyway"]);
      assert.isNull(view.channel?.unsent);
    }),
  );

  it.effect("sends a changed text as a new message with a new id, which Try again then sends", () =>
    Effect.gen(function* () {
      const { world, engine, general } = adaWorld();
      yield* run(world, (messages) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "First draft");
          yield* messages.send(ada.id, engine, general.id, "Second draft");
          world.server.mode = "up";
          yield* messages.retryUnsent(ada.id, engine, general.id);
        }),
      );
      const [first, second, retry] = clientIdsSentTo(world, messagesPath(engine, general.id));
      assert.notStrictEqual(second, first);
      assert.strictEqual(retry, second);
    }),
  );

  it.effect("does nothing for a second send while one is out", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const path = messagesPath(engine, general.id);
      const during = yield* run(world, (messages) =>
        Effect.gen(function* () {
          const held = holdRequests(world, path, { count: 1 });
          const sending = yield* Effect.forkChild(
            messages.send(ada.id, engine, general.id, "First"),
          );
          yield* waitForMessages(() => held.held() === 1);
          yield* messages.send(ada.id, engine, general.id, "Second");
          const view = yield* messages.view;
          held.release();
          yield* Fiber.join(sending);
          return view;
        }),
      );
      assert.deepStrictEqual(during.channel?.unsent, {
        text: "First",
        status: "sending",
        problem: null,
      });
      assert.strictEqual(clientIdsSentTo(world, path).length, 1);
      assert.strictEqual(messageRoutes.messagesOf(general.id).at(-1)?.text, "First");
    }),
  );

  it.effect("keeps a channel's unsent text while another channel is on screen", () =>
    Effect.gen(function* () {
      const { world, engine, general, design } = adaWorld();
      const [onDesign, back] = yield* run(world, (messages, channels) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "Unsent in general");
          world.server.mode = "up";
          yield* channels.select(ada.id, engine, design.id);
          const designView = yield* loadedIn(design.id);
          yield* channels.select(ada.id, engine, general.id);
          return [designView, yield* loadedIn(general.id)] as const;
        }),
      );
      assert.isNull(onDesign.channel?.unsent);
      assert.strictEqual(back.channel?.unsent?.text, "Unsent in general");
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
          yield* messages.send(ada.id, engine, lounge.id, "Can I post?");
          assert.isAbove(
            requestsTo(world, "GET", `/api/workspaces/${engine}/channels`).length,
            loadsBefore,
          );
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(view.channel?.unsent, {
        text: "Can I post?",
        status: "failed",
        problem: notices.joinToPost,
      });
    }),
  );

  it.effect("takes a channel away, with its unsent text, when the server says it is gone", () =>
    Effect.gen(function* () {
      const { world, engine, plans } = adaWorld();
      const [messagesView, channelsView] = yield* run(world, (messages, channels) =>
        Effect.gen(function* () {
          yield* channels.select(ada.id, engine, plans.id);
          yield* loadedIn(plans.id);
          // Grace removes Ada from the private #plans elsewhere.
          plans.members.delete(ada.id);
          yield* messages.send(ada.id, engine, plans.id, "Still here?");
          return [yield* messages.view, yield* channels.view] as const;
        }),
      );
      assert.strictEqual(channelsView.notice, channelNotices.channelGone("plans"));
      assert.notStrictEqual(channelsView.workspace?.selectedChannelId, plans.id);
      assert.notStrictEqual(messagesView.channel?.channelId, plans.id);
    }),
  );

  it.effect("keeps the text of a send refused for a token from before a new sign-in", () =>
    Effect.gen(function* () {
      const { world, engine, plans, messageRoutes } = adaWorld();
      const path = messagesPath(engine, plans.id);
      const [failed, channelsView, retried] = yield* run(world, (messages, channels) =>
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
          const sending = yield* Effect.forkChild(
            messages.send(ada.id, engine, plans.id, "Still here?"),
          );
          yield* waitForMessages(() => held === 1);
          plans.members.add(ada.id);
          const accounts = yield* Accounts;
          yield* accounts.startSignIn;
          yield* accounts.completeSignIn(
            contentsOf(world.server.issueCode(world.browser.opened.at(-1) ?? "", ada)),
          );
          yield* waitForChannels((view) => view.workspace?.status === "loaded");
          gate.resolve();
          yield* Fiber.join(sending);
          const afterRefusal = yield* messages.view;
          const channelsAfter = yield* channels.view;
          // Try again sends it with the new session.
          yield* messages.retryUnsent(ada.id, engine, plans.id);
          return [afterRefusal, channelsAfter, yield* messages.view] as const;
        }),
      );
      assert.strictEqual(failed.channel?.channelId, plans.id);
      assert.deepStrictEqual(failed.channel?.unsent, {
        text: "Still here?",
        status: "failed",
        problem: notices.notDone,
      });
      assert.notStrictEqual(channelsView.notice, channelNotices.channelGone("plans"));
      assert.strictEqual(channelsView.workspace?.selectedChannelId, plans.id);
      assert.isNull(retried.channel?.unsent);
      // Both sends carried the same id; the second was saved.
      const [first, second] = clientIdsSentTo(world, path);
      assert.strictEqual(second, first);
      assert.deepStrictEqual(
        messageRoutes.messagesOf(plans.id).map((message) => message.text),
        ["Still here?"],
      );
    }),
  );

  it.effect("asks the accounts to be checked again on a 401, once", () =>
    Effect.gen(function* () {
      const { world, engine, general } = adaWorld();
      const path = messagesPath(engine, general.id);
      const [view, checks] = yield* run(world, (messages) =>
        Effect.gen(function* () {
          const checksBefore = requestsTo(world, "GET", "/api/me").length;
          const answering = world.server.answer;
          world.server.answer = async (input, init) =>
            requestUrl(input).pathname === path
              ? new Response("{}", { status: 401 })
              : answering(input, init);
          yield* messages.send(ada.id, engine, general.id, "Hello?");
          yield* waitForView(() => requestsTo(world, "GET", "/api/me").length > checksBefore);
          for (let index = 0; index < 20; index += 1) yield* settle;
          return [
            yield* messages.view,
            requestsTo(world, "GET", "/api/me").length - checksBefore,
          ] as const;
        }),
      );
      assert.deepStrictEqual(view.channel?.unsent, {
        text: "Hello?",
        status: "failed",
        problem: notices.signInAgain,
      });
      // `/api/me` still answers for Ada, so nothing is dropped and nothing loops.
      assert.strictEqual(checks, 1);
    }),
  );

  it.effect("does nothing when the window names a channel that is not on screen", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      yield* run(world, (messages) =>
        Effect.gen(function* () {
          yield* messages.send(ada.id, engine, design.id, "Wrong channel");
          yield* messages.loadOlder(ada.id, engine, design.id);
        }),
      );
      assert.deepStrictEqual(requestsTo(world, "POST", messagesPath(engine, design.id)), []);
      assert.deepStrictEqual(requestsTo(world, "GET", messagesPath(engine, design.id)), []);
    }),
  );
});

/** The `after` requests to a channel's messages, as their query. */
const afterQueries = (world: TestWorld, engine: string, channelId: string) =>
  requestsTo(world, "GET", messagesPath(engine, channelId))
    .map((request) => request.path.split("?")[1] ?? "")
    .filter((query) => query.startsWith("after="));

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
            4,
          );
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2, 3, 4]);
      assert.deepStrictEqual(textsOf(view)?.slice(2), ["Third", "Fourth"]);
      assert.deepStrictEqual(afterQueries(world, engine, general.id), ["after=2&limit=100"]);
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
          const first = yield* Effect.forkChild(messages.channelAdvanced(key, 3));
          yield* waitForMessages(() => held.held() === 1);
          messageRoutes.post(general, grace, "Fourth");
          // Out while the first is held: it only notes the number.
          yield* messages.channelAdvanced(key, 4);
          assert.strictEqual(held.held(), 1);
          held.release();
          yield* Fiber.join(first);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2, 3, 4]);
      // The held answer was worked out after "Fourth", so one fetch brought both.
      assert.deepStrictEqual(afterQueries(world, engine, general.id), ["after=2&limit=100"]);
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
            12,
          );
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(
        sequencesOf(view),
        Array.from({ length: 182 }, (_, index) => index + 1),
      );
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "after=2&limit=100",
        "after=102&limit=100",
      ]);
    }),
  );

  it.effect(`loads the newest page instead when more than ${maxCatchUpDistance} are missing`, () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const latest = maxCatchUpDistance + 3;
      const view = yield* run(world, (messages) =>
        Effect.gen(function* () {
          messageRoutes.postMany(general, grace, maxCatchUpDistance + 1);
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            latest,
          );
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(
        sequencesOf(view),
        Array.from({ length: 50 }, (_, index) => latest - 49 + index),
      );
      assert.isTrue(view.channel?.hasOlder);
      assert.deepStrictEqual(afterQueries(world, engine, general.id), []);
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
            2,
          );
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            1,
          );
          messageRoutes.post(design, grace, "Elsewhere");
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: design.id },
            1,
          );
          // Another account's view of the same channel is another channel.
          yield* messages.channelAdvanced(
            { accountId: grace.id, workspaceId: engine, channelId: general.id },
            9,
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
          yield* messages.channelAdvanced(key, 3);
          const afterFailure = yield* messages.view;
          world.server.mode = "up";
          yield* messages.channelAdvanced(key, 3);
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
          .channelAdvanced({ accountId: ada.id, workspaceId: engine, channelId: general.id }, 9)
          .pipe(Effect.andThen(messages.view)),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2]);
      assert.deepStrictEqual(afterQueries(world, engine, general.id), ["after=2&limit=100"]);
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
          yield* messages.channelAdvanced(key, 3);
          held.release();
          yield* Fiber.join(refreshing);
          return yield* messages.view;
        }),
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2, 3]);
      // The refresh looked after 2 and found nothing yet; the notice it
      // heard meanwhile is caught up after its answer.
      assert.deepStrictEqual(afterQueries(world, engine, general.id), [
        "after=2&limit=100",
        "after=2&limit=100",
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
          yield* messages.send(ada.id, engine, general.id, `Ada wrote ${secret}`);
          messageRoutes.post(general, grace, `Caught up ${secret}`);
          const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
          yield* messages.channelAdvanced(key, 5);
          world.server.mode = "down";
          messageRoutes.post(general, grace, `Not caught up ${secret}`);
          yield* messages.channelAdvanced(key, 6);
          yield* messages.send(ada.id, engine, general.id, `Unsent ${secret}`);
          yield* messages.refresh;
          world.server.mode = "unavailable";
          yield* messages.send(ada.id, engine, general.id, `Unsent ${secret}`);
          yield* messages.openLink(`javascript:${secret}`);
          // Not on screen, refused before anything is sent.
          yield* messages.send(ada.id, engine, "20000000-0000-4000-8000-0000000000ff", secret);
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
