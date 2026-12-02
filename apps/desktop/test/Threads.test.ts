import { asPosition } from "../src/main/cache/messageRuns.ts";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { afterEach } from "vitest";
import { catchUpPageSize, maxCatchUpPages } from "../src/main/messages/messageLists.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { ada, grace, holdRequests, requestUrl, settle, type TestWorld } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { waitForMessages } from "./messagesFakes.ts";
import {
  loadedFromServer,
  messagesPath,
  openThread,
  queriesTo,
  repliesPath,
  replySequencesOf,
  sequencesOf,
  shownOffline,
  start,
  summaryOf,
  threadLoaded,
  threadsWorld,
} from "./threadsFakes.ts";

/** More messages than the catch-up pages in a row bring before the newest page instead. */
const farBehind = catchUpPageSize * maxCatchUpPages;

/**
 * Threads in `Messages`, read (see `threadsFakes.ts` for the world): the
 * main list of a channel whose newest rows are replies, catching up the
 * replies missed offline, and opening a thread from the server and from
 * the cache, and paging a long thread. Replies written are in
 * `ThreadReplies.test.ts`.
 */

afterEach(removeCacheFolders);

describe("A channel whose newest messages are replies", () => {
  it.effect(
    "opens on its newest main-list messages, pages back in full pages, and never loops",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = threadsWorld();
        messageRoutes.postMany(general, grace, 118);
        const parent = messageRoutes.messagesOf(general.id).at(-1);
        if (parent === undefined) throw new Error("No parent");
        // Several hundred plain replies after the last written message.
        messageRoutes.replyMany(parent, grace, 400);
        const path = messagesPath(engine, general.id);
        const [opened, older, oldest] = yield* start(
          world,
          Effect.gen(function* () {
            const view = yield* loadedFromServer;
            const messages = yield* Messages;
            // Asked again, as the window does when it gets focus, and as
            // the live connection does: nothing is missing.
            yield* messages.refresh;
            yield* messages.channelAdvanced(
              { accountId: ada.id, workspaceId: engine, channelId: general.id },
              asPosition(5200),
            );
            yield* messages.loadOlder(ada.id, engine, general.id);
            const afterOne = yield* messages.view;
            yield* messages.loadOlder(ada.id, engine, general.id);
            yield* messages.loadOlder(ada.id, engine, general.id);
            return [view, afterOne, yield* messages.view] as const;
          }),
        );
        assert.deepStrictEqual(
          sequencesOf(opened),
          Array.from({ length: 50 }, (_, index) => 71 + index),
        );
        assert.isTrue(opened.channel?.hasOlder);
        assert.strictEqual(summaryOf(opened, parent), 400);
        assert.strictEqual(older.channel?.messages.length, 100);
        assert.deepStrictEqual(sequencesOf(oldest)?.slice(0, 3), [1, 2, 3]);
        assert.isFalse(oldest.channel?.hasOlder);
        // One newest page, one look after the run's end, and three older
        // pages: never the newest page again, and never a loop.
        assert.deepStrictEqual(queriesTo(world, path), [
          "limit=50",
          "afterPosition=5200&limit=100",
          "beforePosition=710&limit=50",
          "beforePosition=210&limit=50",
        ]);
        // The next start opens from the cache and asks only what came after.
        const before = world.server.requests.length;
        const reopened = yield* start(world, loadedFromServer);
        assert.deepStrictEqual(sequencesOf(reopened)?.at(-1), 120);
        assert.deepStrictEqual(
          world.server.requests
            .slice(before)
            .filter((request) => request.path.split("?")[0] === path)
            .map((request) => request.path.split("?")[1]),
          ["positions=1&afterPosition=5200&limit=100"],
        );
      }),
  );
});

describe("Catching up a thread missed offline", () => {
  it.effect("brings its replies and count through feed pages, also after a restart", () =>
    Effect.gen(function* () {
      const { world, question, messageRoutes } = threadsWorld();
      yield* start(world, loadedFromServer);
      // While the app was closed, Grace replied three times.
      for (const text of ["One", "Two", "Three"]) {
        messageRoutes.reply(question, grace, text);
      }
      const caughtUp = yield* start(
        world,
        waitForMessages((view) => summaryOf(view, question) === 3),
      );
      assert.deepStrictEqual(sequencesOf(caughtUp), [1, 2]);
      world.server.mode = "down";
      const offline = yield* start(world, shownOffline);
      assert.strictEqual(summaryOf(offline, question), 3);
    }),
  );

  it.effect(
    `brings the count through the newest page when more than ${farBehind} are missing`,
    () =>
      Effect.gen(function* () {
        const { world, engine, general, question, messageRoutes } = threadsWorld();
        yield* start(world, loadedFromServer);
        messageRoutes.replyMany(question, grace, farBehind + 400);
        const caughtUp = yield* start(
          world,
          waitForMessages((view) => summaryOf(view, question) === farBehind + 400),
        );
        assert.deepStrictEqual(sequencesOf(caughtUp), [1, 2]);
        assert.include(queriesTo(world, messagesPath(engine, general.id)), "limit=50");
        world.server.mode = "down";
        const offline = yield* start(world, shownOffline);
        assert.strictEqual(summaryOf(offline, question), farBehind + 400);
      }),
  );
});

/**
 * Holds the fake server's answers to the requests to `path`, each worked
 * out when its request came, until `releaseAll`: answers that come late.
 */
const delayAnswersTo = (world: TestWorld, path: string) => {
  const answering = world.server.answer;
  const waiting: Array<() => void> = [];
  let holding = true;
  world.server.answer = async (input, init) => {
    const response = await answering(input, init);
    if (holding && requestUrl(input).pathname === path) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    return response;
  };
  return {
    held: () => waiting.length,
    releaseAll: () => {
      for (const release of waiting.splice(0)) release();
    },
    stop: () => {
      holding = false;
    },
  };
};

describe("Opening a thread", () => {
  it.effect("takes its page in a busy channel, however far other messages moved it on", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      messageRoutes.reply(question, grace, "First");
      const path = repliesPath(engine, general.id, question.id);
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const answers = delayAnswersTo(world, path);
          const messages = yield* Messages;
          const opening = yield* Effect.forkChild(openThread(engine, question));
          for (let round = 0; round < 5; round += 1) {
            // A page of the thread on its way, worked out already (if one was asked).
            for (let wait = 0; wait < 20 && answers.held() === 0; wait += 1) yield* settle;
            // Meanwhile a message that is no reply of it moves the channel on.
            const busy = messageRoutes.post(general, grace, `Busy ${round}`);
            yield* messages.channelAdvanced(key, asPosition(busy.position));
            answers.releaseAll();
          }
          answers.stop();
          answers.releaseAll();
          yield* Fiber.join(opening);
          return yield* waitForMessages(
            (current) =>
              current.channel?.thread?.status === "loaded" &&
              current.channel.thread.replies.length === 1,
          );
        }),
      );
      assert.deepStrictEqual(
        view.channel?.thread?.replies.map((reply) => reply.text),
        ["First"],
      );
      assert.deepStrictEqual(sequencesOf(view), [1, 2, 4, 5, 6, 7, 8]);
      // Its first page was taken: never asked again.
      assert.deepStrictEqual(queriesTo(world, path), ["limit=50"]);
    }),
  );

  it.effect(
    "shows the parent and the replies, then opens from the cache offline with no hole",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, question, messageRoutes } = threadsWorld();
        messageRoutes.reply(question, grace, "First");
        messageRoutes.post(general, grace, "Meanwhile");
        messageRoutes.reply(question, grace, "Second", { alsoInChannel: true });
        const online = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            yield* openThread(engine, question);
            return yield* threadLoaded;
          }),
        );
        assert.strictEqual(online.channel?.thread?.parent?.text, "A question");
        assert.strictEqual(online.channel?.thread?.parent?.thread?.replyCount, 2);
        assert.deepStrictEqual(
          online.channel?.thread?.replies.map((reply) => [reply.text, reply.reply?.alsoInChannel]),
          [
            ["First", false],
            ["Second", true],
          ],
        );
        assert.isFalse(online.channel?.thread?.hasOlder);
        // The main list: the plain reply is not in it, the one sent also is.
        assert.deepStrictEqual(
          online.channel?.messages.map((message) => [
            message.text,
            message.reply?.parentExcerpt ?? null,
          ]),
          [
            ["Hello", null],
            ["A question", null],
            ["Meanwhile", null],
            ["Second", "A question"],
          ],
        );
        world.server.mode = "down";
        const offline = yield* start(
          world,
          Effect.gen(function* () {
            yield* shownOffline;
            yield* openThread(engine, question);
            return yield* waitForMessages((view) => view.channel?.thread?.status === "unreachable");
          }),
        );
        assert.strictEqual(offline.channel?.thread?.parent?.text, "A question");
        assert.deepStrictEqual(replySequencesOf(offline), [3, 5]);
        assert.isFalse(offline.channel?.thread?.hasOlder);
      }),
  );

  it.effect("opens from the cache a thread never opened whose replies came with the channel", () =>
    Effect.gen(function* () {
      const { world, engine, question, messageRoutes } = threadsWorld();
      yield* start(world, loadedFromServer);
      messageRoutes.reply(question, grace, "One");
      messageRoutes.reply(question, grace, "Two");
      yield* start(
        world,
        waitForMessages((view) => summaryOf(view, question) === 2),
      );
      world.server.mode = "down";
      const offline = yield* start(
        world,
        Effect.gen(function* () {
          yield* shownOffline;
          yield* openThread(engine, question);
          return yield* waitForMessages((view) => view.channel?.thread?.status === "unreachable");
        }),
      );
      assert.deepStrictEqual(
        offline.channel?.thread?.replies.map((reply) => reply.text),
        ["One", "Two"],
      );
      // The feed after 2 holds every reply from 3, the parent's next.
      assert.isFalse(offline.channel?.thread?.hasOlder);
    }),
  );

  it.effect("says a thread whose parent is not on this computer is not here, offline", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      messageRoutes.postMany(general, grace, 80);
      messageRoutes.reply(question, grace, "Late, also here", { alsoInChannel: true });
      const online = yield* start(world, loadedFromServer);
      // The parent is older than the newest page: only the reply's mark names it.
      assert.isUndefined(online.channel?.messages.find((message) => message.id === question.id));
      assert.strictEqual(online.channel?.messages.at(-1)?.reply?.parentMessageId, question.id);
      world.server.mode = "down";
      const offline = yield* start(
        world,
        Effect.gen(function* () {
          yield* shownOffline;
          yield* openThread(engine, question);
          return yield* waitForMessages((view) => view.channel?.thread?.status === "unreachable");
        }),
      );
      assert.isNull(offline.channel?.thread?.parent);
      assert.deepStrictEqual(offline.channel?.thread?.replies, []);
    }),
  );

  it.effect("opens offline, after a restart, a thread whose old parent was opened online", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      messageRoutes.postMany(general, grace, 80);
      messageRoutes.reply(question, grace, "Late, also here", { alsoInChannel: true });
      // Reached from the reply's mark: the parent is older than the run.
      const online = yield* start(
        world,
        Effect.gen(function* () {
          const view = yield* loadedFromServer;
          yield* openThread(engine, question);
          yield* threadLoaded;
          return view;
        }),
      );
      assert.isUndefined(online.channel?.messages.find((message) => message.id === question.id));
      world.server.mode = "down";
      const offline = yield* start(
        world,
        Effect.gen(function* () {
          yield* shownOffline;
          yield* openThread(engine, question);
          return yield* waitForMessages((view) => view.channel?.thread?.status === "unreachable");
        }),
      );
      assert.strictEqual(offline.channel?.thread?.parent?.text, "A question");
      assert.deepStrictEqual(
        offline.channel?.thread?.replies.map((reply) => reply.text),
        ["Late, also here"],
      );
      assert.isFalse(offline.channel?.thread?.hasOlder);
      // The parent kept for its thread is not in the main list.
      assert.deepStrictEqual(sequencesOf(offline), sequencesOf(online));
      assert.strictEqual(offline.channel?.hasOlder, online.channel?.hasOlder);
    }),
  );

  it.effect("catches the channel up when a thread's page knows more than the run", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          // A reply whose live notice was lost: the run still ends at 2.
          messageRoutes.reply(question, grace, "Unheard");
          yield* openThread(engine, question);
          return yield* waitForMessages((current) => current.channel?.thread?.replies.length === 1);
        }),
      );
      assert.deepStrictEqual(
        view.channel?.thread?.replies.map((reply) => reply.text),
        ["Unheard"],
      );
      assert.strictEqual(summaryOf(view, question), 1);
      assert.include(
        queriesTo(world, messagesPath(engine, general.id)),
        "afterPosition=20&limit=100",
      );
    }),
  );

  it.effect("loads a thread that failed again once the live connection is back", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes, token } = threadsWorld();
      messageRoutes.reply(question, grace, "First");
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          world.server.mode = "down";
          yield* openThread(engine, question);
          yield* waitForMessages((current) => current.channel?.thread?.status === "unreachable");
          world.server.mode = "up";
          // The live connection opened, or passed a check.
          yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
          return yield* threadLoaded;
        }),
      );
      assert.deepStrictEqual(
        view.channel?.thread?.replies.map((reply) => reply.text),
        ["First"],
      );
      assert.strictEqual(queriesTo(world, repliesPath(engine, general.id, question.id)).length, 2);
    }),
  );

  it.effect("asks for the open thread again when a newest page replaces the run", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      messageRoutes.reply(question, grace, "First");
      const path = repliesPath(engine, general.id, question.id);
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openThread(engine, question);
          yield* threadLoaded;
          // Far behind: the catch-up loads the newest page, which replaces the run.
          messageRoutes.postMany(general, grace, farBehind + 10);
          const latest = messageRoutes.reply(question, grace, "After the gap");
          yield* (yield* Messages).channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(latest.position),
          );
          return yield* waitForMessages(
            (current) =>
              queriesTo(world, path).length === 2 && current.channel?.thread?.status === "loaded",
          );
        }),
      );
      assert.include(queriesTo(world, messagesPath(engine, general.id)), "limit=50");
      assert.deepStrictEqual(queriesTo(world, path), ["limit=50", "limit=50"]);
      assert.deepStrictEqual(
        view.channel?.thread?.replies.map((reply) => reply.text),
        ["First", "After the gap"],
      );
    }),
  );

  it.effect(
    "tries a thread again whose request failed with a 503 just after the run was replaced (#37)",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, question, messageRoutes } = threadsWorld();
        messageRoutes.reply(question, grace, "First");
        const path = repliesPath(engine, general.id, question.id);
        const view = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            const held = holdRequests(world, path, { count: 1 });
            const opening = yield* Effect.forkChild(openThread(engine, question));
            yield* waitForMessages(() => held.held() === 1);
            // While the thread's request is out, the newest page replaces the run.
            messageRoutes.postMany(general, grace, farBehind + 10);
            const latest = messageRoutes.reply(question, grace, "After the gap");
            const messages = yield* Messages;
            yield* messages.channelAdvanced(
              { accountId: ada.id, workspaceId: engine, channelId: general.id },
              asPosition(latest.position),
            );
            yield* waitForMessages(() =>
              queriesTo(world, messagesPath(engine, general.id)).includes("limit=50"),
            );
            // Then the thread's request is answered 503.
            world.server.mode = "unavailable";
            held.release();
            yield* Fiber.join(opening);
            yield* waitForMessages((current) => current.channel?.thread?.status === "unreachable");
            world.server.mode = "up";
            // The window's focus tries it again.
            yield* messages.refresh;
            return yield* threadLoaded;
          }),
        );
        assert.deepStrictEqual(
          view.channel?.thread?.replies.map((reply) => reply.text),
          ["First", "After the gap"],
        );
        // The failed request, then the one the focus started: no loop.
        assert.strictEqual(queriesTo(world, path).length, 2);
      }),
  );

  it.effect("pages a long thread's older replies, never in one request", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      messageRoutes.replyMany(question, grace, 120);
      const [first, second, third] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openThread(engine, question);
          const opened = yield* threadLoaded;
          const messages = yield* Messages;
          yield* messages.loadOlderReplies(ada.id, engine, general.id, question.id);
          const once = yield* messages.view;
          yield* messages.loadOlderReplies(ada.id, engine, general.id, question.id);
          return [opened, once, yield* messages.view] as const;
        }),
      );
      assert.strictEqual(first.channel?.thread?.replies.length, 50);
      assert.isTrue(first.channel?.thread?.hasOlder);
      assert.strictEqual(second.channel?.thread?.replies.length, 100);
      assert.deepStrictEqual(
        replySequencesOf(third),
        Array.from({ length: 120 }, (_, i) => 3 + i),
      );
      assert.isFalse(third.channel?.thread?.hasOlder);
      // A thread's cursor stays a sequence: before the first reply held.
      assert.deepStrictEqual(queriesTo(world, repliesPath(engine, general.id, question.id)), [
        "limit=50",
        "before=73&limit=50",
        "before=23&limit=50",
      ]);
    }),
  );

  it.effect("brings a reply that arrives while the thread is open into it, and its count", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      messageRoutes.reply(question, grace, "First");
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openThread(engine, question);
          yield* threadLoaded;
          const reply = messageRoutes.reply(question, grace, "Live");
          yield* (yield* Messages).channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(reply.position),
          );
          return yield* waitForMessages((current) => current.channel?.thread?.replies.length === 2);
        }),
      );
      assert.deepStrictEqual(
        view.channel?.thread?.replies.map((reply) => reply.text),
        ["First", "Live"],
      );
      assert.strictEqual(view.channel?.thread?.parent?.thread?.replyCount, 2);
      assert.strictEqual(summaryOf(view, question), 2);
    }),
  );

  it.effect("closes with the channel, and a thread the server does not find says so", () =>
    Effect.gen(function* () {
      const { world, engine, general, plans, question } = threadsWorld();
      const [notFound, closed] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const messages = yield* Messages;
          yield* messages.openThread(ada.id, engine, general.id, crypto.randomUUID());
          const missing = yield* waitForMessages(
            (view) => view.channel?.thread?.status === "not-found",
          );
          yield* openThread(engine, question);
          yield* threadLoaded;
          yield* messages.closeThread(ada.id, engine, plans.id);
          // Closing in another channel does nothing to this one.
          const stillOpen = (yield* messages.view).channel?.thread?.parentMessageId;
          assert.strictEqual(stillOpen, question.id);
          yield* messages.closeThread(ada.id, engine, general.id);
          return [missing, yield* messages.view] as const;
        }),
      );
      assert.isNull(notFound.channel?.thread?.parent);
      assert.isNull(closed.channel?.thread);
      assert.isNull(notFound.notice);
    }),
  );

  it.effect(
    "never asks again for a thread the server does not find on a focus, only when opened again (#39)",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = threadsWorld();
        const missingId = crypto.randomUUID();
        const path = repliesPath(engine, general.id, missingId);
        const asked = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            const messages = yield* Messages;
            yield* messages.openThread(ada.id, engine, general.id, missingId);
            yield* waitForMessages((view) => view.channel?.thread?.status === "not-found");
            const once = queriesTo(world, path).length;
            // The window gets focus again and again, and the live connection passes a check.
            yield* messages.refresh;
            yield* messages.refresh;
            yield* settle;
            const afterFocus = queriesTo(world, path).length;
            // The person opens it again: that asks once more.
            yield* messages.openThread(ada.id, engine, general.id, missingId);
            yield* settle;
            return [once, afterFocus, queriesTo(world, path).length] as const;
          }),
        );
        assert.deepStrictEqual(asked, [1, 1, 2]);
      }),
  );
});
