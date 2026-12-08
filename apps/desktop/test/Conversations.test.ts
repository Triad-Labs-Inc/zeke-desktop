import { assert, describe, it } from "@effect/vitest";
import {
  type ChannelsView,
  type ChannelView,
  conversationTitle,
  type MessagesViewEncoded,
  type WorkspacesView,
} from "@zeke/shared";
import { Effect, Fiber, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels, notices } from "../src/main/channels/Channels.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { firstSendRetryPause, goneNotice } from "../src/main/messages/sendQueue.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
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
import {
  conversationSentences,
  installChannelRoutes,
  makeChannelsWorld,
  waitForChannels,
} from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  installMessageRoutes,
  makeMessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Conversations (direct messages) in the main process, with the fake
 * server's conversation routes: the list, starting one, adding people,
 * hiding, and their messages, sent and queued as a channel's are.
 */

const alan: TestUser = {
  id: "alanUserId000000000000000000000t",
  name: "Alan",
  email: "alan@test.invalid",
};

const linus: TestUser = {
  id: "linusUserId0000000000000000000l",
  name: "Linus",
  email: "linus@test.invalid",
};

type Services = Messages | Channels | Members | Workspaces | Accounts | Cache;

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace and Alan as
 * members and Linus as a guest in no channel. Grace started a one-to-one
 * with Ada and wrote in it; the group of Ada, Grace and Alan was started
 * by Alan and has a message. The cache is `cache`, none by default.
 */
const adaWorld = (cache: Layer.Layer<Cache> = Cache.disabled) => {
  const world = makeWorld({ cache });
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
    [alan, "member"],
    [linus, "guest"],
  ]);
  const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const design = routes.addChannel(engine, "design", "public", [ada, grace], grace);
  messageRoutes.post(general, grace, "Hello from Grace");
  const withGrace = routes.addConversation(engine, [grace, ada], grace).conversation;
  messageRoutes.post(withGrace, grace, "Hi Ada");
  const group = routes.addConversation(engine, [alan, ada, grace], alan).conversation;
  messageRoutes.post(group, alan, "Hello, both");
  return { world, routes, messageRoutes, engine, workspace, general, design, withGrace, group };
};

/**
 * No cache, as by default, but a Delete's `deleteUnsent` waits, once
 * `hold` was called, until `release` is: a Delete caught between its
 * check and its deletion.
 */
const cacheWithHeldDelete = () => {
  const gate = Promise.withResolvers<void>();
  const held = { armed: false, waiting: false };
  const layer = Layer.effect(
    Cache,
    Effect.gen(function* () {
      const inner = yield* Cache;
      return Cache.of({
        ...inner,
        deleteUnsent: (accountId, clientMessageIds) =>
          Effect.gen(function* () {
            if (held.armed) {
              held.waiting = true;
              yield* Effect.promise(() => gate.promise);
            }
            yield* inner.deleteUnsent(accountId, clientMessageIds);
          }),
      });
    }),
  ).pipe(Layer.provide(Cache.disabled));
  return {
    layer,
    hold: () => {
      held.armed = true;
    },
    waiting: () => held.waiting,
    release: () => gate.resolve(),
  };
};

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

/** Runs `use` with the services over `world`, once start-up has settled. */
const run = <A, E>(world: TestWorld, use: Effect.Effect<A, E, Services>) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForChannels((view) => view.workspace?.status !== "loading");
    return yield* use;
  }).pipe(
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

/** The conversations of the list, as their titles for Ada. */
const titlesOf = (view: ChannelsView) =>
  conversationsOf(view).map((channel) =>
    conversationTitle(channel.conversation?.people ?? [], ada.id),
  );

const conversationsOf = (view: ChannelsView): ReadonlyArray<ChannelView> =>
  view.workspace?.channels.filter((channel) => channel.conversation !== null) ?? [];

const selectedOf = (view: ChannelsView) =>
  view.workspace?.channels.find((channel) => channel.id === view.workspace?.selectedChannelId);

const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter(
    (request) => request.method === method && request.path.split("?")[0] === path,
  );

const textsOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.text);

/** Waits until the fake server holds `text` as the newest message of `channelId`. */
const waitUntilSent = (
  messageRoutes: ReturnType<typeof adaWorld>["messageRoutes"],
  channelId: string,
  text: string,
) =>
  Effect.gen(function* () {
    for (
      let tries = 0;
      tries < 200 && messageRoutes.messagesOf(channelId).at(-1)?.text !== text;
      tries += 1
    ) {
      yield* settle;
    }
    assert.strictEqual(
      messageRoutes.messagesOf(channelId).at(-1)?.text,
      text,
      "The message was never sent.",
    );
  });

/** Selects `channelId` and waits until its messages loaded. */
const open = (engine: string, channelId: string) =>
  Effect.gen(function* () {
    yield* (yield* Channels).select(ada.id, engine, channelId);
    return yield* waitForMessages(
      (view) => view.channel?.channelId === channelId && view.channel.status === "loaded",
    );
  });

describe("Conversations in the list", () => {
  it.effect("lists them after the channels: notes first, then the newest entry first", () =>
    Effect.gen(function* () {
      const { world, group } = adaWorld();
      const view = yield* run(
        world,
        Effect.flatMap(Channels, (channels) => channels.view),
      );
      assert.deepStrictEqual(
        view.workspace?.channels.map((channel) => channel.conversation === null),
        [true, true, false, false, false],
      );
      assert.deepStrictEqual(titlesOf(view), ["Ada (you)", "Alan, Grace", "Grace"]);
      const listed = conversationsOf(view)[1];
      assert.strictEqual(listed?.id, group.id);
      assert.strictEqual(listed?.name, "");
      assert.strictEqual(listed?.visibility, "private");
      assert.strictEqual(listed?.memberCount, 3);
      assert.isTrue(listed?.isInChannel);
      assert.deepStrictEqual(listed?.conversation?.people, [
        { userId: alan.id, name: "Alan", isYou: false, isInWorkspace: true },
        { userId: ada.id, name: "Ada", isYou: true, isInWorkspace: true },
        { userId: grace.id, name: "Grace", isYou: false, isInWorkspace: true },
      ]);
      assert.isTrue(conversationsOf(view)[0]?.conversation?.isNotes);
      assert.isFalse(listed?.conversation?.isNotes);
    }),
  );

  it.effect("shows when a person of a conversation left the workspace, at the next load", () =>
    Effect.gen(function* () {
      const { world, workspace } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          workspace.roles.delete(grace.id);
          yield* channels.refresh;
          return yield* channels.view;
        }),
      );
      const withGrace = conversationsOf(view).find(
        (channel) => conversationTitle(channel.conversation?.people ?? [], ada.id) === "Grace",
      );
      assert.isFalse(
        withGrace?.conversation?.people.find((person) => person.userId === grace.id)?.isInWorkspace,
      );
    }),
  );

  it.effect(
    "loads the list once more when the person's own message moved a conversation while a load was out",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, messageRoutes } = adaWorld();
        const listPath = `/api/workspaces/${engine}/channels`;
        const [loadsBefore, view] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            const messages = yield* Messages;
            yield* open(engine, withGrace.id);
            yield* settle;
            const before = requestsTo(world, "GET", listPath).length;
            const held = holdRequests(world, listPath, { count: 1 });
            const refreshing = yield* Effect.forkChild(channels.refresh);
            yield* waitForChannels(() => held.held() === 1);
            // Ada writes while the load is out: its answer may be older.
            yield* messages.send(ada.id, engine, withGrace.id, "Newest", null);
            yield* waitUntilSent(messageRoutes, withGrace.id, "Newest");
            held.release();
            yield* Fiber.join(refreshing);
            return [before, yield* channels.view] as const;
          }),
        );
        // The held load, then the one that follows it.
        assert.strictEqual(requestsTo(world, "GET", listPath).length, loadsBefore + 2);
        assert.deepStrictEqual(titlesOf(view), ["Ada (you)", "Grace", "Alan, Grace"]);
      }),
  );

  it.effect(
    "shows the person's own message as the conversation's preview at once, with no load",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, messageRoutes } = adaWorld();
        const listPath = `/api/workspaces/${engine}/channels`;
        const previewOf = (current: ChannelsView) =>
          conversationsOf(current).find((channel) => channel.id === withGrace.id)?.conversation
            ?.lastEntryPreview;
        const [listed, loadsBefore, sent] = yield* run(
          world,
          Effect.gen(function* () {
            const messages = yield* Messages;
            const first = yield* waitForChannels(
              (current) => previewOf(current)?.text === "Hi Ada",
            );
            yield* open(engine, withGrace.id);
            yield* settle;
            const before = requestsTo(world, "GET", listPath).length;
            yield* messages.send(ada.id, engine, withGrace.id, "On   my\nway", null);
            yield* waitUntilSent(messageRoutes, withGrace.id, "On   my\nway");
            return [
              first,
              before,
              yield* waitForChannels((current) => previewOf(current)?.text === "On my way"),
            ] as const;
          }),
        );
        assert.strictEqual(previewOf(listed)?.text, "Hi Ada");
        assert.deepStrictEqual(previewOf(sent), {
          kind: "message",
          text: "On my way",
          authorName: ada.name,
          isSelf: true,
        });
        assert.strictEqual(requestsTo(world, "GET", listPath).length, loadsBefore);
      }),
  );

  it.effect(
    "leaves the load after a live notice's move to its caller, so a move during a load asks for no second one",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, messageRoutes } = adaWorld();
        const listPath = `/api/workspaces/${engine}/channels`;
        const [loadsBefore, moved, again] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            const before = requestsTo(world, "GET", listPath).length;
            const held = holdRequests(world, listPath, { count: 1 });
            const refreshing = yield* Effect.forkChild(channels.refresh);
            yield* waitForChannels(() => held.held() === 1);
            messageRoutes.post(withGrace, grace, "Newest");
            const key = { accountId: ada.id, workspaceId: engine, channelId: withGrace.id };
            // The live notice of Grace's message: it carries no words.
            const answer = yield* channels.bumpConversation(key, 2);
            // A notice heard already moves nothing and asks for nothing.
            const heard = yield* channels.bumpConversation(key, 2);
            held.release();
            yield* Fiber.join(refreshing);
            return [before, answer, heard] as const;
          }),
        );
        assert.isTrue(moved);
        assert.isFalse(again);
        // Only the held load: `Live` sends the one for the preview.
        assert.strictEqual(requestsTo(world, "GET", listPath).length, loadsBefore + 1);
      }),
  );

  it.effect("sends none of the channel actions for a conversation", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace } = adaWorld();
      const sent = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          const sentBefore = world.server.requests.length;
          yield* channels.rename(ada.id, engine, withGrace.id, "renamed");
          yield* channels.join(ada.id, engine, withGrace.id);
          yield* channels.leave(ada.id, engine, withGrace.id);
          yield* channels.addPerson(ada.id, engine, withGrace.id, alan.id);
          yield* channels.removePerson(ada.id, engine, withGrace.id, grace.id);
          return world.server.requests.slice(sentBefore);
        }),
      );
      assert.deepStrictEqual(
        sent.filter((request) => request.path.includes(withGrace.id)),
        [],
      );
    }),
  );
});

describe("Starting a conversation", () => {
  it.effect("starts a new one, selects it and remembers it", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const channelsWorld = makeChannelsWorld();
      const view = yield* Effect.gen(function* () {
        yield* waitForView((current) =>
          current.accounts.every((account) => account.status !== "checking"),
        );
        yield* waitForChannels((current) => current.workspace?.status === "loaded");
        const channels = yield* Channels;
        yield* channels.startConversation(ada.id, engine, [alan.id]);
        return yield* channels.view;
      }).pipe(
        Effect.provide(
          messagesLayer(
            world,
            makeWorkspacesWorld(),
            makeMembersWorld(),
            channelsWorld,
            makeMessagesWorld(),
          ),
        ),
      );
      assert.isNull(view.notice);
      const selected = selectedOf(view);
      assert.deepStrictEqual(
        conversationTitle(selected?.conversation?.people ?? [], ada.id),
        "Alan",
      );
      assert.strictEqual(
        requestsTo(world, "POST", `/api/workspaces/${engine}/conversations`).length,
        1,
      );
      assert.include(channelsWorld.selection.contents ?? "", selected?.id ?? "-");
      // An empty one shows right after the notes, for whoever opened it.
      assert.deepStrictEqual(titlesOf(view), ["Ada (you)", "Alan", "Alan, Grace", "Grace"]);
    }),
  );

  it.effect("opens one the people have, back in the list after it was hidden", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.hideConversation(ada.id, engine, withGrace.id);
          assert.notInclude(titlesOf(yield* channels.view), "Grace");
          yield* channels.startConversation(ada.id, engine, [grace.id]);
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.workspace?.selectedChannelId, withGrace.id);
      assert.include(titlesOf(view), "Grace");
    }),
  );

  it.effect("opens the person's notes with no one else", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.startConversation(ada.id, engine, []);
          return yield* channels.view;
        }),
      );
      assert.isTrue(selectedOf(view)?.conversation?.isNotes);
      assert.strictEqual(conversationsOf(view).filter((c) => c.conversation?.isNotes).length, 1);
    }),
  );

  it.effect("shows the server's sentence when the rules refuse it, and changes nothing", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const [before, after] = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          const first = yield* channels.view;
          // Linus is a guest in no channel Ada is in.
          yield* channels.startConversation(ada.id, engine, [linus.id]);
          return [first, yield* channels.view] as const;
        }),
      );
      assert.strictEqual(after.notice, conversationSentences.notAllowed);
      assert.deepStrictEqual(titlesOf(after), titlesOf(before));
      assert.strictEqual(after.workspace?.selectedChannelId, before.workspace?.selectedChannelId);
    }),
  );

  it.effect(
    "says the person left, not that the server is unreachable, and loads the people again",
    () =>
      Effect.gen(function* () {
        const { world, engine, workspace, withGrace } = adaWorld();
        const candidatesPath = `/api/workspaces/${engine}/conversation-candidates`;
        const [started, added, before, after] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            yield* channels.loadConversationCandidates(ada.id, engine);
            const loadsBefore = requestsTo(world, "GET", candidatesPath).length;
            // Alan and Linus left after the picker was loaded.
            workspace.roles.delete(alan.id);
            workspace.roles.delete(linus.id);
            yield* channels.startConversation(ada.id, engine, [alan.id]);
            const afterStart = yield* channels.view;
            const outcome = yield* channels.addConversationPeople(
              ada.id,
              engine,
              withGrace.id,
              [linus.id],
              null,
            );
            return [
              afterStart,
              [outcome, (yield* channels.view).notice] as const,
              loadsBefore,
              requestsTo(world, "GET", candidatesPath).length,
            ] as const;
          }),
        );
        assert.strictEqual(started.notice, notices.personGone);
        assert.notInclude(titlesOf(started), "Alan");
        assert.deepStrictEqual(added, ["refused", notices.personGone]);
        assert.isAtLeast(after - before, 2);
        assert.notInclude(
          (started.workspace?.candidates?.people ?? []).map((person) => person.userId),
          alan.id,
        );
      }),
  );

  it.effect("says plainly that it needs a connection, offline, and keeps nothing for later", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          world.server.mode = "down";
          yield* channels.startConversation(ada.id, engine, [alan.id]);
          const offline = yield* channels.view;
          world.server.mode = "up";
          yield* channels.refresh;
          assert.notInclude(titlesOf(yield* channels.view), "Alan");
          return offline;
        }),
      );
      assert.strictEqual(view.notice, notices.startNeedsConnection);
      assert.strictEqual(
        notices.startNeedsConnection,
        "Starting a conversation needs a connection. Try again when you are back online.",
      );
    }),
  );

  it.effect("says the same when the account could not be confirmed again", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* (yield* Accounts).checkAccounts;
          yield* waitForView((current) => current.accounts[0]?.status === "unreachable");
          const channels = yield* Channels;
          yield* channels.startConversation(ada.id, engine, [alan.id]);
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.startNeedsConnection);
      assert.strictEqual(
        requestsTo(world, "POST", `/api/workspaces/${engine}/conversations`).length,
        0,
      );
    }),
  );
});

describe("Adding people to a conversation", () => {
  it.effect(
    "opens the conversation of the larger set when it exists, back in a list that hid it",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, group } = adaWorld();
        const [outcome, view] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            yield* channels.hideConversation(ada.id, engine, group.id);
            yield* channels.select(ada.id, engine, withGrace.id);
            const asked = yield* channels.addConversationPeople(
              ada.id,
              engine,
              withGrace.id,
              [alan.id],
              null,
            );
            return [asked, yield* channels.view] as const;
          }),
        );
        assert.strictEqual(outcome, "opened");
        assert.strictEqual(view.workspace?.selectedChannelId, group.id);
        assert.strictEqual(
          conversationTitle(selectedOf(view)?.conversation?.people ?? [], ada.id),
          "Alan, Grace",
        );
        // Found, then opened through the start route; nothing was added.
        const conversations = `/api/workspaces/${engine}/conversations`;
        assert.strictEqual(requestsTo(world, "POST", `${conversations}/find`).length, 1);
        assert.strictEqual(requestsTo(world, "POST", conversations).length, 1);
        assert.strictEqual(
          requestsTo(world, "POST", `${conversations}/${withGrace.id}/people`).length,
          0,
        );
      }),
  );

  it.effect("answers needs-history-choice and changes nothing for a new set of people", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, workspace, routes } = adaWorld();
      // Linus shares a channel with both now, so the rules allow him.
      const shared = routes.addChannel(engine, "shared", "private", [ada, grace, linus], ada);
      const [outcome, view] = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, withGrace.id);
          const asked = yield* channels.addConversationPeople(
            ada.id,
            engine,
            withGrace.id,
            [linus.id],
            null,
          );
          return [asked, yield* channels.view] as const;
        }),
      );
      assert.strictEqual(outcome, "needs-history-choice");
      assert.strictEqual(view.workspace?.selectedChannelId, withGrace.id);
      assert.strictEqual(
        requestsTo(world, "POST", `/api/workspaces/${engine}/conversations/${withGrace.id}/people`)
          .length,
        0,
      );
      assert.isTrue(shared.members.has(linus.id));
      assert.isTrue(workspace.roles.has(linus.id));
    }),
  );

  it.effect("shares the history when asked, and opens the new conversation", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, routes } = adaWorld();
      routes.addChannel(engine, "shared", "private", [ada, grace, linus], ada);
      const [outcome, view, messagesView] = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* open(engine, withGrace.id);
          const added = yield* channels.addConversationPeople(
            ada.id,
            engine,
            withGrace.id,
            [linus.id],
            "shared",
          );
          const channelsView = yield* channels.view;
          const shown = yield* waitForMessages(
            (current) =>
              current.channel?.channelId === channelsView.workspace?.selectedChannelId &&
              current.channel?.status === "loaded",
          );
          return [added, channelsView, shown] as const;
        }),
      );
      assert.strictEqual(outcome, "opened");
      assert.strictEqual(
        conversationTitle(selectedOf(view)?.conversation?.people ?? [], ada.id),
        "Grace, Linus",
      );
      assert.deepStrictEqual(
        messagesView.channel?.messages.map((message) => [message.text, message.event]),
        [
          ["Hi Ada", null],
          ["", { people: [{ userId: linus.id, name: "Linus" }], sharedHistory: true }],
        ],
      );
      // The history line is Ada's own entry.
      assert.isTrue(messagesView.channel?.messages[1]?.isOwn);
    }),
  );

  it.effect("starts without the history when asked, with only the history line", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, routes } = adaWorld();
      routes.addChannel(engine, "shared", "private", [ada, grace, linus], ada);
      const messagesView = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* open(engine, withGrace.id);
          const added = yield* channels.addConversationPeople(
            ada.id,
            engine,
            withGrace.id,
            [linus.id],
            "none",
          );
          assert.strictEqual(added, "opened");
          const selected = (yield* channels.view).workspace?.selectedChannelId;
          return yield* waitForMessages(
            (current) =>
              current.channel?.channelId === selected && current.channel?.status === "loaded",
          );
        }),
      );
      assert.deepStrictEqual(
        messagesView.channel?.messages.map((message) =>
          message.event !== null && "sharedHistory" in message.event
            ? message.event.sharedHistory
            : undefined,
        ),
        [false],
      );
    }),
  );

  it.effect("answers refused with the server's sentence for people who may not converse", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace } = adaWorld();
      const [outcome, view] = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, withGrace.id);
          const added = yield* channels.addConversationPeople(
            ada.id,
            engine,
            withGrace.id,
            [linus.id],
            null,
          );
          return [added, yield* channels.view] as const;
        }),
      );
      assert.strictEqual(outcome, "refused");
      assert.strictEqual(view.notice, conversationSentences.notAllowed);
      assert.strictEqual(view.workspace?.selectedChannelId, withGrace.id);
    }),
  );

  it.effect("does nothing for the notes, a channel, or a conversation not on screen", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const outcomes = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          const notes = conversationsOf(yield* channels.view)[0]?.id ?? "";
          return [
            yield* channels.addConversationPeople(ada.id, engine, notes, [grace.id], null),
            yield* channels.addConversationPeople(ada.id, engine, design.id, [alan.id], null),
            yield* channels.addConversationPeople(ada.id, "other", design.id, [alan.id], null),
          ];
        }),
      );
      assert.deepStrictEqual(outcomes, ["not-on-screen", "not-on-screen", "not-on-screen"]);
      assert.deepStrictEqual(
        world.server.requests.filter((request) => request.path.includes("/conversations")),
        [],
      );
    }),
  );
});

/**
 * Hides Ada's one-to-one with Grace while she has it on screen, with the
 * hide saved on the server at once but its answer held until `meanwhile`
 * ran (Grace writes, then `meanwhile` brings that news here). Returns
 * whether the conversation stayed in the list and on screen at every
 * change from the hide's start on, and the view at the end.
 */
const hideWhileNewsArrives = (
  meanwhile: (graceKey: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly channelId: string;
  }) => Effect.Effect<void, never, Services>,
) =>
  Effect.gen(function* () {
    const { world, engine, withGrace, messageRoutes } = adaWorld();
    const hidePath = `/api/workspaces/${engine}/conversations/${withGrace.id}/hide`;
    const graceKey = { accountId: ada.id, workspaceId: engine, channelId: withGrace.id };
    return yield* run(
      world,
      Effect.gen(function* () {
        const channels = yield* Channels;
        yield* open(engine, withGrace.id);
        const answering = world.server.answer;
        const held = Promise.withResolvers<void>();
        const hideSaved = Promise.withResolvers<void>();
        world.server.answer = async (input, init) => {
          const answer = await answering(input, init);
          if (init?.method === "POST" && requestUrl(input).pathname === hidePath) {
            hideSaved.resolve();
            await held.promise;
          }
          return answer;
        };
        const hiding = yield* Effect.forkChild(
          channels.hideConversation(ada.id, engine, withGrace.id),
        );
        yield* Effect.promise(() => hideSaved.promise);
        // Optimistic hide removed it from the list before the server answered.
        const hiddenWhileInFlight = !conversationsOf(yield* channels.view).some(
          (channel) => channel.id === withGrace.id,
        );
        messageRoutes.post(withGrace, grace, "Still here?");
        yield* meanwhile(graceKey);
        const restoredByNews = conversationsOf(yield* channels.view).some(
          (channel) => channel.id === withGrace.id,
        );
        held.resolve();
        yield* Fiber.join(hiding);
        world.server.answer = answering;
        yield* waitForChannels((current) => current.workspace?.status === "loaded");
        return {
          hiddenWhileInFlight,
          restoredByNews,
          view: yield* channels.view,
        };
      }),
    );
  });

describe("Hiding a conversation", () => {
  it.effect("takes it out of the list and moves the selection on, with no notice", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, general } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, withGrace.id);
          yield* channels.hideConversation(ada.id, engine, withGrace.id);
          return yield* channels.view;
        }),
      );
      assert.isNull(view.notice);
      assert.deepStrictEqual(titlesOf(view), ["Ada (you)", "Alan, Grace"]);
      assert.strictEqual(view.workspace?.selectedChannelId, general.id);
      assert.strictEqual(
        requestsTo(world, "POST", `/api/workspaces/${engine}/conversations/${withGrace.id}/hide`)
          .length,
        1,
      );
    }),
  );

  it.effect("follows a hide on another computer, and its next message brings it back", () =>
    Effect.gen(function* () {
      const { world, withGrace, messageRoutes } = adaWorld();
      const [hidden, back] = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          // Hidden on Ada's other computer: the room says `ChannelsChanged`,
          // which `Live` turns into a refresh.
          withGrace.hiddenAfter.set(ada.id, 1);
          yield* channels.refresh;
          const first = yield* channels.view;
          messageRoutes.post(withGrace, grace, "Still there?");
          yield* channels.refresh;
          return [first, yield* channels.view] as const;
        }),
      );
      assert.notInclude(titlesOf(hidden), "Grace");
      // Now the newest entry of all.
      assert.deepStrictEqual(titlesOf(back), ["Ada (you)", "Grace", "Alan, Grace"]);
    }),
  );

  it.effect(
    "hides one that holds unsent messages, which send by themselves and bring it back",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, messageRoutes } = adaWorld();
        const [hidden, queued, back] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            const messages = yield* Messages;
            const cache = yield* Cache;
            yield* open(engine, withGrace.id);
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, withGrace.id, "Waiting here", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            world.server.mode = "up";
            yield* channels.hideConversation(ada.id, engine, withGrace.id);
            const afterHide = yield* channels.view;
            const waiting = (yield* cache.unsentMessages(ada.id)).map((entry) => entry.status);
            yield* TestClock.adjust(firstSendRetryPause);
            yield* waitUntilSent(messageRoutes, withGrace.id, "Waiting here");
            // The live notice of the message, for a channel the list lacks.
            yield* channels.refresh;
            return [afterHide, waiting, yield* channels.view] as const;
          }),
        );
        assert.isNull(hidden.notice);
        assert.notInclude(titlesOf(hidden), "Grace");
        assert.deepStrictEqual(queued, ["waiting"]);
        assert.include(titlesOf(back), "Grace");
      }),
  );

  it.effect(
    "keeps the unsent messages of a hidden one waiting with a server that names hidden ones only by id",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine, withGrace } = adaWorld();
        routes.settings.omitHiddenConversations = true;
        const [hidden, queued] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            const messages = yield* Messages;
            const cache = yield* Cache;
            yield* open(engine, withGrace.id);
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, withGrace.id, "Waiting here", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            world.server.mode = "up";
            yield* channels.hideConversation(ada.id, engine, withGrace.id);
            // The list saved again, with no `hiddenConversations` in it.
            yield* channels.refresh;
            const statuses = (yield* cache.unsentMessages(ada.id)).map((entry) => entry.status);
            return [yield* channels.view, statuses] as const;
          }),
        );
        assert.notInclude(titlesOf(hidden), "Grace");
        assert.deepStrictEqual(hidden.workspace?.hiddenConversations ?? [], []);
        assert.deepStrictEqual(queued, ["waiting"]);
      }),
  );

  it.effect(
    "opens a hidden one from the DMs list without bringing it back, until its next message",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, general, messageRoutes } = adaWorld();
        const [afterHide, viewing, back] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            messageRoutes.post(withGrace, grace, "Before hiding");
            yield* channels.refresh;
            yield* channels.select(ada.id, engine, general.id);
            yield* channels.hideConversation(ada.id, engine, withGrace.id);
            const hidden = yield* channels.view;
            yield* channels.select(ada.id, engine, withGrace.id);
            const opened = yield* channels.view;
            messageRoutes.post(withGrace, grace, "Still there?");
            // The live notice of a message in a channel the list lacks.
            yield* channels.refresh;
            return [hidden, opened, yield* channels.view] as const;
          }),
        );
        assert.deepStrictEqual(
          afterHide.workspace?.hiddenConversations?.map((entry) => entry.id),
          [withGrace.id],
        );
        // On screen, still out of the list Home shows, and not remembered.
        assert.strictEqual(viewing.workspace?.selectedChannelId, withGrace.id);
        assert.strictEqual(viewing.workspace?.viewedChannel?.id, withGrace.id);
        assert.notInclude(titlesOf(viewing), "Grace");
        // Its next message brings it back to the list, still on screen.
        assert.include(titlesOf(back), "Grace");
        assert.isNull(back.workspace?.viewedChannel ?? null);
        assert.strictEqual(back.workspace?.selectedChannelId, withGrace.id);
        assert.deepStrictEqual(back.workspace?.hiddenConversations, []);
      }),
  );

  it.effect("ignores a late hide answer: the list loaded after it decides", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, messageRoutes } = adaWorld();
      const hidePath = `/api/workspaces/${engine}/conversations/${withGrace.id}/hide`;
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          const answering = world.server.answer;
          world.server.answer = async (input, init) => {
            const answer = await answering(input, init);
            if (init?.method === "POST" && requestUrl(input).pathname === hidePath) {
              // Grace writes before the hide's answer arrives: the answer's
              // list, without the conversation, is older than the next one.
              messageRoutes.post(withGrace, grace, "Before your answer");
            }
            return answer;
          };
          yield* channels.hideConversation(ada.id, engine, withGrace.id);
          world.server.answer = answering;
          return yield* channels.view;
        }),
      );
      assert.isNull(view.notice);
      assert.include(titlesOf(view), "Grace");
    }),
  );

  it.effect("keeps it when a newer entry moved it while the hide was out", () =>
    Effect.gen(function* () {
      const result = yield* hideWhileNewsArrives((graceKey) =>
        Effect.gen(function* () {
          const channels = yield* Channels;
          // The live notice of Grace's message, the conversation's second entry.
          yield* channels.bumpConversation(graceKey, 2);
        }),
      );
      assert.isTrue(result.hiddenWhileInFlight);
      assert.isTrue(result.restoredByNews);
      assert.include(titlesOf(result.view), "Grace");
      assert.isNull(result.view.notice);
    }),
  );

  it.effect("keeps it when a list loaded while the hide was out", () =>
    Effect.gen(function* () {
      const result = yield* hideWhileNewsArrives(() =>
        Effect.gen(function* () {
          yield* (yield* Channels).refresh;
        }),
      );
      assert.isTrue(result.hiddenWhileInFlight);
      assert.isTrue(result.restoredByNews);
      assert.include(titlesOf(result.view), "Grace");
      assert.isNull(result.view.notice);
    }),
  );

  it.effect("never hides the notes", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          const notes = conversationsOf(yield* channels.view)[0]?.id ?? "";
          yield* channels.hideConversation(ada.id, engine, notes);
          return yield* channels.view;
        }),
      );
      assert.include(titlesOf(view), "Ada (you)");
      assert.deepStrictEqual(
        world.server.requests.filter((request) => request.path.endsWith("/hide")),
        [],
      );
    }),
  );
});

describe("The people to message", () => {
  it.effect("loads them into the view, by name, without the person", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      routes.addChannel(engine, "shared", "private", [ada, linus], ada);
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          assert.isNull((yield* channels.view).workspace?.candidates);
          yield* channels.loadConversationCandidates(ada.id, engine);
          return yield* channels.view;
        }),
      );
      assert.deepStrictEqual(view.workspace?.candidates, {
        status: "loaded",
        people: [
          { userId: alan.id, name: "Alan", email: alan.email, role: "member" },
          { userId: grace.id, name: "Grace", email: grace.email, role: "member" },
          { userId: linus.id, name: "Linus", email: linus.email, role: "guest" },
        ],
      });
    }),
  );
});

describe("Messages in a conversation", () => {
  it.effect("sends one written offline once the connection returns, as in a channel", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, messageRoutes } = adaWorld();
      const [waiting, sent] = yield* run(
        world,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* open(engine, withGrace.id);
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, withGrace.id, "Written offline", null);
          const offline = yield* waitForMessages(
            (view) => view.channel?.sendQueueStatus === "offline",
          );
          world.server.mode = "up";
          yield* TestClock.adjust(firstSendRetryPause);
          return [
            offline,
            yield* waitForMessages((view) => view.channel?.unsent.length === 0),
          ] as const;
        }),
      );
      assert.deepStrictEqual(
        waiting.channel?.unsent.map((row) => [row.text, row.status]),
        [["Written offline", "waiting"]],
      );
      assert.deepStrictEqual(textsOf(sent), ["Hi Ada", "Written offline"]);
      assert.strictEqual(messageRoutes.messagesOf(withGrace.id).at(-1)?.author?.id, ada.id);
    }),
  );

  it.effect("keeps a message Not sent, with the server's reason, when the other person left", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, workspace } = adaWorld();
      const view = yield* run(
        world,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* open(engine, withGrace.id);
          workspace.roles.delete(grace.id);
          yield* messages.send(ada.id, engine, withGrace.id, "Are you there?", null);
          return yield* waitForMessages(
            (current) => current.channel?.unsent[0]?.status === "not-sent",
          );
        }),
      );
      assert.deepStrictEqual(
        view.channel?.unsent.map((row) => [row.text, row.problem, row.canDelete]),
        [["Are you there?", conversationSentences.personLeft, true]],
      );
    }),
  );

  it.effect(
    "shows a Not sent message of a conversation hidden elsewhere in Messages not sent, to delete or try again",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, workspace, messageRoutes } = adaWorld();
        const [listed, afterDelete, afterRetry, back] = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            const messages = yield* Messages;
            yield* open(engine, withGrace.id);
            workspace.roles.delete(grace.id);
            yield* messages.send(ada.id, engine, withGrace.id, "Are you there?", null);
            yield* messages.send(ada.id, engine, withGrace.id, "Hello?", null);
            yield* waitForMessages(
              (current) =>
                current.channel?.unsent.filter((row) => row.status === "not-sent").length === 2,
            );
            // Hidden on Ada's other computer: out of the list here, still reachable.
            withGrace.hiddenAfter.set(ada.id, 1);
            yield* channels.refresh;
            const shown = yield* waitForMessages((current) => current.goneUnsent.length === 2);
            const [first, second] = shown.goneUnsent;
            yield* messages.deleteGone(ada.id, [first?.clientMessageId ?? ""]);
            const deleted = yield* waitForMessages((current) => current.goneUnsent.length === 1);
            // Grace is back: Try again sends the other one, which brings the conversation back.
            workspace.roles.set(grace.id, "member");
            yield* messages.retryUnsent(
              ada.id,
              engine,
              withGrace.id,
              second?.clientMessageId ?? "",
            );
            yield* waitUntilSent(messageRoutes, withGrace.id, "Hello?");
            const retried = yield* waitForMessages((current) => current.goneUnsent.length === 0);
            yield* channels.refresh;
            return [shown, deleted, retried, yield* channels.view] as const;
          }),
        );
        assert.deepStrictEqual(
          listed.goneUnsent.map((row) => [row.text, row.problem, row.canTryAgain]),
          [
            ["Are you there?", conversationSentences.personLeft, true],
            ["Hello?", conversationSentences.personLeft, true],
          ],
        );
        assert.deepStrictEqual(
          afterDelete.goneUnsent.map((row) => row.text),
          ["Hello?"],
        );
        assert.deepStrictEqual(afterRetry.unsentCounts, []);
        assert.include(titlesOf(back), "Grace");
      }),
  );

  it.effect(
    "never sends a message deleted in Messages not sent while Try again starts sending it",
    () =>
      Effect.gen(function* () {
        const heldDelete = cacheWithHeldDelete();
        const { world, engine, withGrace, workspace, messageRoutes } = adaWorld(heldDelete.layer);
        const queue = yield* run(
          world,
          Effect.gen(function* () {
            const channels = yield* Channels;
            const messages = yield* Messages;
            yield* open(engine, withGrace.id);
            workspace.roles.delete(grace.id);
            yield* messages.send(ada.id, engine, withGrace.id, "Hello?", null);
            yield* waitForMessages((current) => current.channel?.unsent[0]?.status === "not-sent");
            withGrace.hiddenAfter.set(ada.id, 1);
            yield* channels.refresh;
            const shown = yield* waitForMessages((current) => current.goneUnsent.length === 1);
            const clientMessageId = shown.goneUnsent[0]?.clientMessageId ?? "";
            workspace.roles.set(grace.id, "member");
            // Delete has checked the message and is about to delete it…
            heldDelete.hold();
            const deleting = yield* Effect.forkChild(
              messages.deleteGone(ada.id, [clientMessageId]),
            );
            for (let tries = 0; tries < 200 && !heldDelete.waiting(); tries += 1) {
              yield* settle;
            }
            assert.isTrue(heldDelete.waiting(), "Delete never reached its deletion.");
            // …when Try again sends it on: its send must not start.
            yield* messages.retryUnsent(ada.id, engine, withGrace.id, clientMessageId);
            for (let round = 0; round < 20; round += 1) {
              yield* settle;
            }
            heldDelete.release();
            yield* Fiber.join(deleting);
            for (let round = 0; round < 20; round += 1) {
              yield* settle;
            }
            return yield* (yield* Cache).unsentMessages(ada.id);
          }),
        );
        assert.deepStrictEqual(queue, []);
        assert.notInclude(
          messageRoutes.messagesOf(withGrace.id).map((message) => message.text),
          "Hello?",
        );
      }),
  );

  it.effect(
    "keeps it as gone, named by its title, when the conversation is gone for the person",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, general } = adaWorld();
        const [messagesView, channelsView] = yield* run(
          world,
          Effect.gen(function* () {
            const messages = yield* Messages;
            yield* open(engine, withGrace.id);
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, withGrace.id, "Lost one", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            withGrace.members.delete(ada.id);
            world.server.mode = "up";
            yield* TestClock.adjust(firstSendRetryPause);
            const gone = yield* waitForMessages((view) => view.goneUnsent.length === 1);
            return [gone, yield* (yield* Channels).view] as const;
          }),
        );
        assert.strictEqual(messagesView.notice, goneNotice(1, "channel", "@Grace"));
        assert.strictEqual(
          messagesView.notice,
          "1 message you wrote in the conversation with Grace was not sent.",
        );
        assert.deepStrictEqual(
          messagesView.goneUnsent.map((row) => [row.text, row.channelName]),
          [["Lost one", "@Grace"]],
        );
        assert.strictEqual(channelsView.workspace?.selectedChannelId, general.id);
      }),
  );

  it.effect(
    "keeps its unsent messages waiting when it is hidden on another computer, sends them, and it comes back",
    () =>
      Effect.gen(function* () {
        const { world, engine, withGrace, messageRoutes } = adaWorld();
        const [listedWithout, waiting, back] = yield* run(
          world,
          Effect.gen(function* () {
            const messages = yield* Messages;
            const channels = yield* Channels;
            const cache = yield* Cache;
            yield* open(engine, withGrace.id);
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, withGrace.id, "Kept for later", null);
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            world.server.mode = "up";
            // Hidden on another computer meanwhile, after this message was
            // queued; sends keep waiting (the server says it is busy), so
            // only the list decides.
            withGrace.hiddenAfter.set(ada.id, 1);
            const answering = world.server.answer;
            world.server.answer = async (input, init) =>
              init?.method === "POST"
                ? new Response(null, { status: 503 })
                : answering(input, init);
            yield* channels.refresh;
            const without = yield* channels.view;
            const statuses = (yield* cache.unsentMessages(ada.id)).map((entry) => [
              entry.status,
              entry.problem,
            ]);
            // Back online: it sends by itself, which brings the
            // conversation back for the list's next load.
            world.server.answer = answering;
            yield* TestClock.adjust(firstSendRetryPause * 2);
            yield* waitUntilSent(messageRoutes, withGrace.id, "Kept for later");
            yield* channels.refresh;
            return [without, statuses, yield* channels.view] as const;
          }),
        );
        assert.notInclude(titlesOf(listedWithout), "Grace");
        assert.deepStrictEqual(waiting, [["waiting", null]]);
        assert.include(titlesOf(back), "Grace");
      }),
  );

  it.effect("never logs a message's text or a person's name", () =>
    Effect.gen(function* () {
      const { world, engine, withGrace, routes } = adaWorld();
      routes.addChannel(engine, "shared", "private", [ada, grace, linus], ada);
      const secret = "zq-distinctive-conversation-text-55121";
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* run(
        world,
        Effect.gen(function* () {
          const channels = yield* Channels;
          const messages = yield* Messages;
          yield* open(engine, withGrace.id);
          yield* messages.send(ada.id, engine, withGrace.id, `Ada wrote ${secret}`, null);
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, withGrace.id, `Offline ${secret}`, null);
          yield* channels.startConversation(ada.id, engine, [alan.id]);
          world.server.mode = "up";
          yield* channels.startConversation(ada.id, engine, [linus.id]);
          yield* channels.addConversationPeople(ada.id, engine, withGrace.id, [linus.id], null);
          yield* channels.hideConversation(ada.id, engine, withGrace.id);
          yield* channels.rename(ada.id, engine, withGrace.id, "nope");
          for (let index = 0; index < 10; index += 1) yield* settle;
        }),
      ).pipe(Effect.provide(Logger.layer([collectLogs])));
      assert.isAbove(logLines.length, 0);
      for (const line of logLines) {
        assert.notInclude(line, secret);
        for (const name of ["Grace", "Linus", "Alan"]) {
          assert.notInclude(line, name);
        }
      }
    }),
  );
});
