import { asPosition } from "../src/main/cache/messageRuns.ts";
import { assert, describe, it } from "@effect/vitest";
import { maxUnsentPerChannel } from "@zeke/shared/unsentMessages";
import { Effect, Logger } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { firstSendRetryPause, problemSentences } from "../src/main/messages/sendQueue.ts";
import { ada, grace, requestUrl, settle, type TestWorld } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { waitForMessages } from "./messagesFakes.ts";
import {
  loadedFromServer,
  messagesPath,
  openThread,
  sendsTo,
  sequencesOf,
  shownOffline,
  start,
  summaryOf,
  threadLoaded,
  threadsWorld,
} from "./threadsFakes.ts";

/**
 * Replies in `Messages` (see `threadsFakes.ts` for the world): written
 * offline, sent in order with their thread and flag, refused, gone with
 * their channel, kept across a restart, and never logged.
 */

afterEach(removeCacheFolders);

describe("Replies written offline", () => {
  it.effect("wait with their flag, and send in order with the channel's messages", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      const [waiting, sent] = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openThread(engine, question);
          yield* threadLoaded;
          const messages = yield* Messages;
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "Plain reply", {
            parentMessageId: question.id,
            alsoInChannel: false,
          });
          yield* messages.send(ada.id, engine, general.id, "In the channel", null);
          yield* messages.send(ada.id, engine, general.id, "Reply also here", {
            parentMessageId: question.id,
            alsoInChannel: true,
          });
          const queued = yield* waitForMessages(
            (view) => view.channel?.sendQueueStatus === "offline",
          );
          world.server.mode = "up";
          yield* messages.refresh;
          return [
            queued,
            yield* waitForMessages(
              (view) =>
                view.channel?.unsentReplies.length === 0 && view.channel.unsent.length === 0,
            ),
          ] as const;
        }),
      );
      // Waiting: the plain reply in the thread only, the other in both.
      assert.deepStrictEqual(
        waiting.channel?.thread?.unsent.map((row) => [row.text, row.status]),
        [
          ["Plain reply", "waiting"],
          ["Reply also here", "waiting"],
        ],
      );
      assert.deepStrictEqual(
        waiting.channel?.unsent.map((row) => [row.text, row.reply?.parentExcerpt ?? null]),
        [
          ["In the channel", null],
          ["Reply also here", "A question"],
        ],
      );
      assert.deepStrictEqual(waiting.channel?.unsentReplies, [
        { parentMessageId: question.id, waiting: 2, notSent: 0 },
      ]);
      // Sent in the order written, each with its parent and flag (the
      // try while offline went first, and failed).
      assert.deepStrictEqual(
        sendsTo(world, messagesPath(engine, general.id))
          .slice(1)
          .map((body) => [body.text, body.parentMessageId ?? null, body.alsoInChannel ?? false]),
        [
          ["Plain reply", question.id, false],
          ["In the channel", null, false],
          ["Reply also here", question.id, true],
        ],
      );
      assert.deepStrictEqual(
        messageRoutes.repliesOf(question).map((reply) => [reply.text, reply.alsoInChannel]),
        [
          ["Plain reply", false],
          ["Reply also here", true],
        ],
      );
      assert.deepStrictEqual(
        sent.channel?.thread?.replies.map((reply) => reply.text),
        ["Plain reply", "Reply also here"],
      );
    }),
  );

  it.effect("keep their thread and flag across a restart", () =>
    Effect.gen(function* () {
      const { world, engine, general, question } = threadsWorld();
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openThread(engine, question);
          yield* threadLoaded;
          world.server.mode = "down";
          yield* (yield* Messages).send(ada.id, engine, general.id, "Kept", {
            parentMessageId: question.id,
            alsoInChannel: true,
          });
        }),
      );
      const queue = yield* start(
        world,
        Effect.gen(function* () {
          yield* shownOffline;
          return yield* (yield* Cache).unsentMessages(ada.id);
        }),
      );
      assert.deepStrictEqual(
        queue.map((entry) => [entry.text, entry.reply]),
        [
          [
            "Kept",
            {
              parentMessageId: question.id,
              parentExcerpt: "A question",
              parentExcerptCut: false,
              alsoInChannel: true,
            },
          ],
        ],
      );
    }),
  );

  it.effect(
    "are Not sent when the server finds no parent, or refuses, with Try again and Delete",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, question, messageRoutes } = threadsWorld();
        const reply = messageRoutes.reply(question, grace, "A reply");
        const [refused, retried] = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            const messages = yield* Messages;
            // A message the server does not know.
            const unknown = crypto.randomUUID();
            yield* messages.openThread(ada.id, engine, general.id, unknown);
            yield* waitForMessages((view) => view.channel?.thread?.status === "not-found");
            yield* messages.send(ada.id, engine, general.id, "To nothing", {
              parentMessageId: unknown,
              alsoInChannel: false,
            });
            // A reply, which has no thread of its own.
            yield* messages.openThread(ada.id, engine, general.id, reply.id);
            yield* messages.send(ada.id, engine, general.id, "To a reply", {
              parentMessageId: reply.id,
              alsoInChannel: false,
            });
            const both = yield* waitForMessages(
              (view) =>
                view.unsentCounts.find((count) => count.channelId === general.id)?.notSent === 2,
            );
            const toReply = both.channel?.thread?.unsent[0];
            yield* messages.retryUnsent(ada.id, engine, general.id, toReply?.clientMessageId ?? "");
            yield* waitForMessages(
              (view) =>
                sendsTo(world, messagesPath(engine, general.id)).length === 3 &&
                view.channel?.thread?.unsent[0]?.status === "not-sent",
            );
            return [both, yield* messages.view] as const;
          }),
        );
        const queue = refused.unsentCounts.find((count) => count.channelId === general.id);
        assert.deepStrictEqual(queue, {
          accountId: ada.id,
          workspaceId: engine,
          channelId: general.id,
          waiting: 0,
          notSent: 2,
          gone: 0,
        });
        const toReply = refused.channel?.thread?.unsent[0];
        assert.strictEqual(toReply?.text, "To a reply");
        assert.isTrue(toReply?.canDelete);
        assert.strictEqual(toReply?.problem, problemSentences["cannot-reply"]);
        // The channel is not gone for it: no notice. "Messages not sent"
        // lists both, saying why, with Delete only: a thread that cannot
        // be replied to may be nowhere on screen.
        assert.isNull(refused.notice);
        assert.deepStrictEqual(
          refused.goneUnsent.map((row) => [row.text, row.problem, row.canTryAgain]),
          [
            ["To nothing", problemSentences["thread-gone"], false],
            ["To a reply", problemSentences["cannot-reply"], false],
          ],
        );
        // Try again sent the same message with the same id.
        const sends = sendsTo(world, messagesPath(engine, general.id));
        assert.strictEqual(sends[2]?.clientMessageId, sends[1]?.clientMessageId);
        assert.strictEqual(
          retried.channel?.thread?.unsent[0]?.clientMessageId,
          toReply?.clientMessageId,
        );
        // The one to nothing says why, in its own words.
        assert.deepStrictEqual(
          refused.channel?.unsent.filter((row) => row.reply !== null),
          [],
        );
        assert.deepStrictEqual(
          refused.channel?.unsentReplies.map((count) => count.notSent),
          [1, 1],
        );
      }),
  );

  it.effect("give a reply to an unknown message its own reason, and keep the channel", () =>
    Effect.gen(function* () {
      const { world, engine, general } = threadsWorld();
      const unknown = crypto.randomUUID();
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const messages = yield* Messages;
          yield* messages.openThread(ada.id, engine, general.id, unknown);
          yield* messages.send(ada.id, engine, general.id, "To nothing", {
            parentMessageId: unknown,
            alsoInChannel: false,
          });
          return yield* waitForMessages(
            (current) => current.channel?.thread?.unsent[0]?.status === "not-sent",
          );
        }),
      );
      assert.strictEqual(view.channel?.thread?.unsent[0]?.problem, problemSentences["thread-gone"]);
      assert.strictEqual(view.channel?.channelId, general.id);
      assert.isNull(view.notice);
    }),
  );

  it.effect(
    "let Messages not sent delete a reply its thread refused, once its thread is closed",
    () =>
      Effect.gen(function* () {
        const { world, engine, general } = threadsWorld();
        const unknown = crypto.randomUUID();
        const [listed, after] = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            const messages = yield* Messages;
            yield* messages.openThread(ada.id, engine, general.id, unknown);
            yield* messages.send(ada.id, engine, general.id, "To nothing", {
              parentMessageId: unknown,
              alsoInChannel: false,
            });
            const refused = yield* waitForMessages((current) => current.goneUnsent.length === 1);
            // The thread is closed: the dialog is the only place that shows it.
            yield* messages.closeThread(ada.id, engine, general.id);
            yield* messages.deleteGone(ada.id, [refused.goneUnsent[0]?.clientMessageId ?? ""]);
            return [
              refused,
              yield* waitForMessages((current) => current.goneUnsent.length === 0),
            ] as const;
          }),
        );
        assert.deepStrictEqual(
          listed.goneUnsent.map((row) => [row.text, row.problem, row.canTryAgain]),
          [["To nothing", problemSentences["thread-gone"], false]],
        );
        assert.deepStrictEqual(after.unsentCounts, []);
      }),
  );

  it.effect(
    "go with a channel that is gone, show in Messages not sent, and count toward the caps",
    () =>
      Effect.gen(function* () {
        const { world, engine, plans, messageRoutes } = threadsWorld();
        const parent = messageRoutes.post(plans, grace, "A plan");
        const [full, gone] = yield* start(
          world,
          Effect.gen(function* () {
            yield* loadedFromServer;
            yield* (yield* Channels).select(ada.id, engine, plans.id);
            yield* waitForMessages(
              (view) => view.channel?.channelId === plans.id && view.channel.status === "loaded",
            );
            yield* openThread(engine, parent);
            yield* threadLoaded;
            const messages = yield* Messages;
            world.server.mode = "down";
            // The caps count replies: the channel's last place taken by one.
            for (let index = 0; index < maxUnsentPerChannel - 1; index += 1) {
              yield* messages.send(ada.id, engine, plans.id, `Message ${index}`, null);
            }
            yield* messages.send(ada.id, engine, plans.id, "Last, a reply", {
              parentMessageId: parent.id,
              alsoInChannel: false,
            });
            const atCap = yield* waitForMessages(
              (view) => view.channel?.queueFull !== null && view.channel?.queueFull !== undefined,
            );
            // Removed from #plans while offline.
            plans.members.delete(ada.id);
            world.server.mode = "up";
            yield* messages.refresh;
            return [
              atCap,
              yield* waitForMessages((view) => view.goneUnsent.length === maxUnsentPerChannel),
            ] as const;
          }),
        );
        assert.deepStrictEqual(full.channel?.queueFull, {
          scope: "channel",
          count: maxUnsentPerChannel,
        });
        assert.deepStrictEqual(gone.goneUnsent.at(-1)?.reply, {
          parentMessageId: parent.id,
          parentExcerpt: "A plan",
          parentExcerptCut: false,
          alsoInChannel: false,
        });
        assert.strictEqual(gone.goneUnsent.at(-1)?.text, "Last, a reply");
      }),
  );

  it.effect("are never changed by what the same person does on another computer", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      const view = yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          yield* openThread(engine, question);
          yield* threadLoaded;
          const messages = yield* Messages;
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, "From this computer", {
            parentMessageId: question.id,
            alsoInChannel: false,
          });
          yield* waitForMessages((current) => current.channel?.sendQueueStatus === "offline");
          // Meanwhile, on another computer, Ada replies in the same thread,
          // and the channel moves on: a load sees both, and this computer's
          // reply still waits, with its own id.
          world.server.mode = "up";
          const other = messageRoutes.reply(question, ada, "From the other computer");
          yield* messages.channelAdvanced(
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            asPosition(other.position),
          );
          yield* TestClock.adjust(firstSendRetryPause * 2);
          return yield* waitForMessages(
            (current) =>
              current.channel?.thread?.unsent.length === 0 &&
              current.channel.thread.replies.length === 2,
          );
        }),
      );
      assert.deepStrictEqual(
        view.channel?.thread?.replies.map((reply) => reply.text),
        ["From the other computer", "From this computer"],
      );
      assert.strictEqual(messageRoutes.repliesOf(question).length, 2);
    }),
  );
});

/** Fails every load of the messages at `path`, not a send, until `stop` is called. */
const failLoadsOf = (world: TestWorld, path: string) => {
  const answering = world.server.answer;
  let failing = true;
  world.server.answer = async (input, init) => {
    if (failing && (init?.method ?? "GET") === "GET" && requestUrl(input).pathname === path) {
      throw new TypeError("fetch failed");
    }
    return answering(input, init);
  };
  return {
    stop: () => {
      failing = false;
    },
  };
};

describe("A send saved while nothing of its channel is on this computer", () => {
  for (const [what, alsoInChannel] of [
    ["a plain reply", false],
    ["a reply also sent", true],
    ["a message", undefined],
  ] as const) {
    it.effect(`brings the channel's history with ${what}, also after a restart`, () =>
      Effect.gen(function* () {
        const { world, engine, general, question } = threadsWorld();
        const path = messagesPath(engine, general.id);
        const loads = failLoadsOf(world, path);
        const shown = yield* start(
          world,
          Effect.gen(function* () {
            // The first load fails: no history, in the state or the cache.
            yield* waitForMessages((view) => view.channel?.status === "unreachable");
            const messages = yield* Messages;
            if (alsoInChannel !== undefined) {
              yield* openThread(engine, question);
              yield* threadLoaded;
            }
            // Written offline, sent once the server answers again.
            world.server.mode = "down";
            yield* messages.send(
              ada.id,
              engine,
              general.id,
              "Sent",
              alsoInChannel === undefined ? null : { parentMessageId: question.id, alsoInChannel },
            );
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            world.server.mode = "up";
            yield* messages.refresh;
            // Saved, while the channel's loads still fail.
            yield* waitForMessages((view) => view.unsentCounts.length === 0);
            loads.stop();
            yield* messages.refresh;
            return yield* waitForMessages(
              (view) =>
                view.channel?.status === "loaded" && (view.channel.messages.length ?? 0) > 0,
            );
          }),
        );
        const expected = alsoInChannel === false ? [1, 2] : [1, 2, 3];
        assert.deepStrictEqual(sequencesOf(shown), expected);
        assert.isFalse(shown.channel?.hasOlder);
        assert.strictEqual(summaryOf(shown, question), alsoInChannel === undefined ? undefined : 1);
        world.server.mode = "down";
        const offline = yield* start(world, shownOffline);
        assert.deepStrictEqual(sequencesOf(offline), expected);
        assert.isFalse(offline.channel?.hasOlder);
        assert.strictEqual(
          summaryOf(offline, question),
          alsoInChannel === undefined ? undefined : 1,
        );
      }),
    );
  }
});

describe("Logging", () => {
  it.effect("never logs a reply's text, a parent's excerpt or a link", () =>
    Effect.gen(function* () {
      const { world, engine, general, question, messageRoutes } = threadsWorld();
      const secret = "zq-distinctive-thread-text-31337";
      const parent = messageRoutes.post(
        general,
        grace,
        `Parent ${secret} https://example.com/${secret}`,
      );
      messageRoutes.reply(parent, grace, `Reply ${secret}`);
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* start(
        world,
        Effect.gen(function* () {
          yield* loadedFromServer;
          const messages = yield* Messages;
          yield* openThread(engine, parent);
          yield* threadLoaded;
          yield* messages.send(ada.id, engine, general.id, `Sent ${secret}`, {
            parentMessageId: parent.id,
            alsoInChannel: true,
          });
          world.server.mode = "down";
          yield* messages.send(ada.id, engine, general.id, `Offline ${secret}`, {
            parentMessageId: parent.id,
            alsoInChannel: false,
          });
          yield* messages.loadOlderReplies(ada.id, engine, general.id, parent.id);
          yield* messages.openThread(ada.id, engine, general.id, question.id);
          world.server.mode = "up";
          yield* messages.openThread(ada.id, engine, general.id, crypto.randomUUID());
          yield* messages.send(ada.id, engine, general.id, `Refused ${secret}`, {
            parentMessageId: crypto.randomUUID(),
            alsoInChannel: false,
          });
          for (let index = 0; index < 10; index += 1) yield* settle;
        }),
      ).pipe(Effect.provide(Logger.layer([collectLogs])));
      assert.isAbove(logLines.length, 0);
      for (const line of logLines) {
        assert.notInclude(line, secret);
      }
    }),
  );
});
