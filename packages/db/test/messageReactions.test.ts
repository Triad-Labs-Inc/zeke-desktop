import { assert, describe, it } from "@effect/vitest";
import { personToken } from "@zeke/shared/mentionTokens";
import { maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { eq, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber, Result } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  addConversationPeople,
  ConversationPersonGone,
  createChannel,
  createWorkspace,
  Database,
  deleteMessage,
  editMessage,
  findChannelAccess,
  findWorkspaceMember,
  leaveChannel,
  listChannelSequences,
  listChannelsOf,
  listMessagesBefore,
  listMessagesChangedAfter,
  listThreadReplies,
  markChannelRead,
  MessageNotReactable,
  NoChannelAccess,
  NotAWorkspaceMember,
  ReactedMessageNotFound,
  ReactionLimitReached,
  removeWorkspaceMember,
  sendMessage,
  setReaction,
  startConversation,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { pageQuery } from "../src/messageRows.ts";
import { mainListPageFilter } from "../src/messages.ts";
import { messageReactions, messages, type WorkspaceRole } from "../src/schema.ts";
import { threadPageFilter } from "../src/threads.ts";
import {
  addWorkspaceMemberForTests,
  deletedForTests,
  insertMessagesForTests,
} from "../src/testing.ts";
import {
  atLocalDatabase,
  analyzePlanDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Reactions against the real local Postgres: who may react where, the
 * toggle's idempotence, counts and people, the emoji limit, order of first
 * use, a delete and an edit racing a reaction, counts that never move, and
 * the plans of the pages that read reactions.
 */

/** A workspace with an owner, an admin, two members and a guest, and helpers. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const admin = yield* add("Admin", "admin");
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const guest = yield* add("Guest", "guest");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const send = (
    userId: string,
    channelId: string,
    text: string,
    reply: { readonly parentMessageId: string; readonly alsoInChannel: boolean } | null = null,
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply }),
    );
  const react = (userId: string, channelId: string, messageId: string, emoji: string, on = true) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      setReaction(access, { messageId, emoji, on }),
    );
  const mainList = (userId: string, channelId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listMessagesBefore(access, { before: undefined, limit: 50 }),
    );
  const countsOf = (userId: string, channelId: string) =>
    Effect.gen(function* () {
      const list = yield* listChannelSequences(yield* memberOf(userId));
      const entry = list.find((item) => item.channelId === channelId);
      return {
        unread: entry?.unreadCount,
        mentions: entry?.mentionCount,
        read: entry?.lastReadSequence,
        latest: entry?.latestSequence,
      };
    });
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    ada,
    linus,
    guest,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    react,
    mainList,
    countsOf,
  };
});

/** Every node of an `explain (format json)` result, depth first. */
const nodesOf = (value: unknown): Array<Record<string, unknown>> => {
  if (Array.isArray(value)) {
    return value.flatMap(nodesOf);
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  return [...("Node Type" in record ? [record] : []), ...Object.values(record).flatMap(nodesOf)];
};

/** Total `Actual Loops` across all plan nodes scanning `relation`. */
const loopsOf = (nodes: ReadonlyArray<Record<string, unknown>>, relation: string) =>
  nodes
    .filter((node) => node["Relation Name"] === relation)
    .reduce((sum, node) => sum + Number(node["Actual Loops"] ?? 0), 0);

/** The reaction rows stored for `messageId`. */
const storedReactions = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({ emoji: messageReactions.emoji, userId: messageReactions.userId })
      .from(messageReactions)
      .where(eq(messageReactions.messageId, messageId));
  });

const changeOf = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ change: messages.change, editedAt: messages.editedAt, text: messages.text })
      .from(messages)
      .where(eq(messages.id, messageId));
    return row;
  });

describe("reacting to a message", () => {
  it.live(
    "adds and takes back a reaction, idempotently, numbering only real changes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "hello");
          const added = yield* team.react(team.linus, team.generalId, sent.message.id, "👍");
          assert.isTrue(added.changed);
          assert.strictEqual(added.message.change, 1);
          assert.deepStrictEqual(added.message.reactions, [
            { emoji: "👍", count: 1, reacted: true, people: [] },
          ]);
          // Nothing else of the message changed.
          const row = yield* changeOf(sent.message.id);
          assert.strictEqual(row?.text, "hello");
          assert.isNull(row?.editedAt);
          assert.isNull(added.message.editedAt);
          // Again: nothing changes, no number.
          const again = yield* team.react(team.linus, team.generalId, sent.message.id, "👍");
          assert.isFalse(again.changed);
          assert.strictEqual(again.message.change, 1);
          assert.lengthOf(yield* storedReactions(sent.message.id), 1);
          // Others see it with the reactor named.
          const seen = (yield* team.mainList(team.ada, team.generalId)).messages[0];
          assert.deepStrictEqual(seen?.reactions, [
            {
              emoji: "👍",
              count: 1,
              reacted: false,
              people: [{ userId: team.linus, name: "Linus" }],
            },
          ]);
          // Taken back; taken back again changes nothing.
          const removed = yield* team.react(
            team.linus,
            team.generalId,
            sent.message.id,
            "👍",
            false,
          );
          assert.isTrue(removed.changed);
          assert.strictEqual(removed.message.change, 2);
          assert.deepStrictEqual(removed.message.reactions, []);
          const removedAgain = yield* team.react(
            team.linus,
            team.generalId,
            sent.message.id,
            "👍",
            false,
          );
          assert.isFalse(removedAgain.changed);
          assert.strictEqual(removedAgain.message.change, 2);
          // Taking back one never added changes nothing either.
          const never = yield* team.react(team.ada, team.generalId, sent.message.id, "🎉", false);
          assert.isFalse(never.changed);
          // The changes carry the message with its reactions.
          yield* team.react(team.ada, team.generalId, sent.message.id, "🎉");
          const changes = yield* listMessagesChangedAfter(
            yield* team.accessOf(team.linus, team.generalId),
            { changedAfter: 2, limit: 50 },
          );
          assert.deepStrictEqual(
            changes.messages.map((message) => [message.id, message.change, message.reactions]),
            [
              [
                sent.message.id,
                3,
                [
                  {
                    emoji: "🎉",
                    count: 1,
                    reacted: false,
                    people: [{ userId: team.ada, name: "Ada" }],
                  },
                ],
              ],
            ],
          );
          assert.strictEqual(changes.latestChange, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "counts people exactly, names up to ten others in the order they reacted, never the reader",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "vote");
          const people: Array<string> = [];
          for (let index = 0; index < 12; index += 1) {
            people.push(yield* team.add(`Person ${String(index).padStart(2, "0")}`));
          }
          // The reader reacts fifth.
          for (const [index, userId] of people.entries()) {
            yield* team.react(userId, team.generalId, sent.message.id, "✅");
            if (index === 3) {
              yield* team.react(team.ada, team.generalId, sent.message.id, "✅");
            }
          }
          const page = yield* team.mainList(team.ada, team.generalId);
          const reaction = page.messages[0]?.reactions[0];
          assert.strictEqual(reaction?.count, 13);
          assert.isTrue(reaction?.reacted);
          assert.deepStrictEqual(
            reaction?.people.map((person) => person.userId),
            people.slice(0, 10),
          );
          assert.strictEqual(reaction?.people[0]?.name, "Person 00");
          // Someone else is not reacted and sees the reader among the named.
          const linusView = (yield* team.mainList(team.linus, team.generalId)).messages[0]
            ?.reactions[0];
          assert.isFalse(linusView?.reacted);
          assert.deepStrictEqual(
            linusView?.people.map((person) => person.userId),
            [...people.slice(0, 4), team.ada, ...people.slice(4, 9)],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "orders emoji by first use, by the earliest reaction still there",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "order");
          const id = sent.message.id;
          yield* team.react(team.ada, team.generalId, id, "🎉");
          yield* team.react(team.linus, team.generalId, id, "👍");
          yield* team.react(team.owner, team.generalId, id, "🎉");
          yield* team.react(team.admin, team.generalId, id, "❤️");
          const emojiOf = Effect.map(team.mainList(team.owner, team.generalId), (page) =>
            page.messages[0]?.reactions.map((reaction) => reaction.emoji),
          );
          assert.deepStrictEqual(yield* emojiOf, ["🎉", "👍", "❤️"]);
          // Ada, the first to use 🎉, takes hers back: the owner's 🎉 came
          // after Linus's 👍, so 🎉 now goes after it.
          yield* team.react(team.ada, team.generalId, id, "🎉", false);
          assert.deepStrictEqual(yield* emojiOf, ["👍", "🎉", "❤️"]);
          // The last 👍 taken back takes the pill away.
          yield* team.react(team.linus, team.generalId, id, "👍", false);
          assert.deepStrictEqual(yield* emojiOf, ["🎉", "❤️"]);
        }),
      ),
    timeout,
  );

  it.live(
    "allows twenty different emoji, refuses a twenty-first, and still adds one of the twenty",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "many");
          const id = sent.message.id;
          const emoji = Array.from("😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚😙");
          assert.lengthOf(emoji, maxReactionsPerMessage);
          for (const each of emoji) {
            yield* team.react(team.ada, team.generalId, id, each);
          }
          const latest = (yield* changeOf(id))?.change;
          assert.instanceOf(
            yield* Effect.flip(team.react(team.linus, team.generalId, id, "🤔")),
            ReactionLimitReached,
          );
          assert.instanceOf(
            yield* Effect.flip(team.react(team.ada, team.generalId, id, "🤔")),
            ReactionLimitReached,
          );
          assert.strictEqual((yield* changeOf(id))?.change, latest);
          const more = yield* team.react(team.linus, team.generalId, id, "😙");
          assert.isTrue(more.changed);
          assert.lengthOf(more.message.reactions, maxReactionsPerMessage);
          assert.strictEqual(more.message.reactions.at(-1)?.count, 2);
          // One taken back makes room again.
          yield* team.react(team.ada, team.generalId, id, "😀", false);
          const room = yield* team.react(team.linus, team.generalId, id, "🤔");
          assert.strictEqual(room.message.reactions.at(-1)?.emoji, "🤔");
        }),
      ),
    timeout,
  );

  it.live(
    "lets whoever may post react, and refuses everyone else as a post would",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const inGeneral = yield* team.send(team.ada, team.generalId, "general");
          // A guest is not in general: they cannot see it.
          assert.instanceOf(
            yield* Effect.flip(team.react(team.guest, team.generalId, inGeneral.message.id, "👍")),
            NoChannelAccess,
          );
          // A guest added to a private channel reacts there.
          const room = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "room",
            visibility: "private",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, room.id), team.guest);
          const inRoom = yield* team.send(team.owner, room.id, "room");
          yield* team.react(team.guest, room.id, inRoom.message.id, "👍");
          // Someone not in a private channel cannot see it, owners and admins included.
          assert.instanceOf(
            yield* Effect.flip(team.react(team.admin, room.id, inRoom.message.id, "👍")),
            NoChannelAccess,
          );
          // Someone only viewing a public channel joins first; so does someone who left.
          const news = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "news",
            visibility: "public",
          });
          const inNews = yield* team.send(team.ada, news.id, "news");
          assert.instanceOf(
            yield* Effect.flip(team.react(team.linus, news.id, inNews.message.id, "👍")),
            WorkspaceRoleNotAllowed,
          );
          yield* team.react(team.ada, news.id, inNews.message.id, "👍");
          yield* leaveChannel(yield* team.accessOf(team.ada, news.id));
          assert.instanceOf(
            yield* Effect.flip(team.react(team.ada, news.id, inNews.message.id, "👍", false)),
            WorkspaceRoleNotAllowed,
          );
          // Conversations: anyone in it, notes included.
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const inPair = yield* team.send(team.ada, pair.conversation.id, "between us");
          yield* team.react(team.linus, pair.conversation.id, inPair.message.id, "👍");
          const notes = yield* startConversation(yield* team.memberOf(team.ada), []);
          const note = yield* team.send(team.ada, notes.conversation.id, "note");
          yield* team.react(team.ada, notes.conversation.id, note.message.id, "👍");
          // A one-to-one whose other person left refuses as a send does.
          const leaving = yield* team.add("Leaving");
          const lonely = yield* startConversation(yield* team.memberOf(team.ada), [leaving]);
          const toLeaving = yield* team.send(team.ada, lonely.conversation.id, "bye");
          const lonelyAccess = yield* team.accessOf(team.ada, lonely.conversation.id);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), leaving);
          assert.instanceOf(
            yield* Effect.flip(
              setReaction(lonelyAccess, { messageId: toLeaving.message.id, emoji: "👍", on: true }),
            ),
            ConversationPersonGone,
          );
          // Someone removed from the workspace since their access was read.
          const linusAccess = yield* team.accessOf(team.linus, team.generalId);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.linus);
          assert.instanceOf(
            yield* Effect.flip(
              setReaction(linusAccess, { messageId: inGeneral.message.id, emoji: "👍", on: true }),
            ),
            NotAWorkspaceMember,
          );
          // A history line takes none.
          const group = yield* startConversation(yield* team.memberOf(team.owner), [team.ada]);
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.owner, group.conversation.id),
            [team.admin],
            "none",
          );
          const line = (yield* team.mainList(team.owner, added.conversation.id)).messages.find(
            (message) => message.event !== null,
          );
          assert.instanceOf(
            yield* Effect.flip(team.react(team.owner, added.conversation.id, line?.id ?? "", "👍")),
            MessageNotReactable,
          );
          // Not a message of this channel, or not an id at all.
          for (const messageId of [inRoom.message.id, crypto.randomUUID(), "nope"]) {
            assert.instanceOf(
              yield* Effect.flip(team.react(team.owner, team.generalId, messageId, "👍")),
              ReactedMessageNotFound,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "keeps the reaction of someone who left the workspace, with their name, and drops a deleted account's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "stay");
          yield* team.react(team.linus, team.generalId, sent.message.id, "👍");
          const doomed = yield* team.add("Doomed");
          yield* team.react(doomed, team.generalId, sent.message.id, "👍");
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.linus);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(sql`delete from "users" where id = ${doomed}`);
          const reaction = (yield* team.mainList(team.ada, team.generalId)).messages[0]
            ?.reactions[0];
          assert.deepStrictEqual(reaction, {
            emoji: "👍",
            count: 1,
            reacted: false,
            people: [{ userId: team.linus, name: "Linus" }],
          });
        }),
      ),
    timeout,
  );

  it.live(
    "on a reply stamps the reply alone, and shows in the thread",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          const reply = yield* team.send(team.linus, team.generalId, "reply", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          const reacted = yield* team.react(team.ada, team.generalId, reply.message.id, "🙏");
          assert.strictEqual(reacted.message.change, 1);
          assert.isNull((yield* changeOf(parent.message.id))?.change);
          const thread = yield* listThreadReplies(
            yield* team.accessOf(team.owner, team.generalId),
            { parentMessageId: parent.message.id, before: undefined, limit: 50 },
          );
          assert.deepStrictEqual(thread.replies[0]?.reactions, [
            { emoji: "🙏", count: 1, reacted: false, people: [{ userId: team.ada, name: "Ada" }] },
          ]);
          // The parent can carry its own.
          yield* team.react(team.linus, team.generalId, parent.message.id, "👀");
          const again = yield* listThreadReplies(yield* team.accessOf(team.owner, team.generalId), {
            parentMessageId: parent.message.id,
            before: undefined,
            limit: 50,
          });
          assert.strictEqual(again.parent.reactions[0]?.emoji, "👀");
        }),
      ),
    timeout,
  );

  it.live(
    "never makes a channel unread, never counts as a mention, never moves a read position",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const mine = yield* team.send(team.ada, team.generalId, `mine ${personToken(team.ada)}`);
          yield* markChannelRead(yield* team.accessOf(team.ada, team.generalId), 1);
          yield* markChannelRead(yield* team.accessOf(team.linus, team.generalId), 1);
          const before = {
            ada: yield* team.countsOf(team.ada, team.generalId),
            linus: yield* team.countsOf(team.linus, team.generalId),
          };
          yield* team.react(team.linus, team.generalId, mine.message.id, "👍");
          yield* team.react(team.ada, team.generalId, mine.message.id, "👍");
          yield* team.react(team.owner, team.generalId, mine.message.id, "🎉");
          assert.deepStrictEqual(
            {
              ada: yield* team.countsOf(team.ada, team.generalId),
              linus: yield* team.countsOf(team.linus, team.generalId),
            },
            before,
          );
          assert.deepStrictEqual(before.ada, { unread: 0, mentions: 0, read: 1, latest: 1 });
        }),
      ),
    timeout,
  );
});

describe("a reaction racing", () => {
  it.live(
    "a delete of its message lands before it and goes with it, or is not found: never a row on a tombstone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const linus = yield* team.accessOf(team.linus, team.generalId);
          for (let round = 0; round < 6; round += 1) {
            const sent = yield* team.send(team.ada, team.generalId, `round ${round}`);
            yield* setReaction(access, { messageId: sent.message.id, emoji: "👀", on: true });
            const [reaction, removed] = yield* Effect.all(
              [
                Effect.result(
                  setReaction(linus, { messageId: sent.message.id, emoji: "👍", on: true }),
                ),
                deleteMessage(access, { messageId: sent.message.id }).pipe(
                  Effect.flatMap(deletedForTests),
                ),
              ],
              { concurrency: "unbounded" },
            );
            if (Result.isFailure(reaction)) {
              assert.instanceOf(reaction.failure, ReactedMessageNotFound);
            } else {
              assert.isBelow(reaction.success.change ?? 0, removed.change);
            }
            assert.deepStrictEqual(yield* storedReactions(sent.message.id), []);
            assert.deepStrictEqual(removed.messages[0]?.reactions, []);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "an edit of its message takes turns: both land, each with its own change",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const linus = yield* team.accessOf(team.linus, team.generalId);
          for (let round = 0; round < 4; round += 1) {
            const sent = yield* team.send(team.ada, team.generalId, `round ${round}`);
            const [reaction, edit] = yield* Effect.all(
              [
                setReaction(linus, { messageId: sent.message.id, emoji: "👍", on: true }),
                editMessage(access, { messageId: sent.message.id, text: `edited ${round}` }),
              ],
              { concurrency: "unbounded" },
            );
            assert.notStrictEqual(reaction.change, edit.message.change);
            // The reaction's answer is read after its commit, so it holds
            // at least its own change; the edit's, read under the lock,
            // holds the reaction when the reaction went first.
            assert.isAtLeast(reaction.message.change ?? 0, reaction.change ?? 0);
            assert.strictEqual(reaction.message.reactions[0]?.count, 1);
            if ((reaction.change ?? 0) < (edit.message.change ?? 0)) {
              assert.strictEqual(edit.message.reactions[0]?.count, 1);
            }
            const stored = (yield* team.mainList(team.ada, team.generalId)).messages.find(
              (message) => message.id === sent.message.id,
            );
            assert.strictEqual(stored?.text, `edited ${round}`);
            assert.strictEqual(stored?.reactions[0]?.count, 1);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "two people adding the same new emoji at once count two",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "together");
          const [first, second] = yield* Effect.all(
            [
              team.react(team.linus, team.generalId, sent.message.id, "🎉"),
              team.react(team.owner, team.generalId, sent.message.id, "🎉"),
            ],
            { concurrency: "unbounded" },
          );
          assert.isTrue(first.changed && second.changed);
          const reaction = (yield* team.mainList(team.ada, team.generalId)).messages[0]
            ?.reactions[0];
          assert.strictEqual(reaction?.count, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "a reaction is timed when it takes the lock, not when its transaction starts",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "timed");
          const access = yield* team.accessOf(team.linus, team.generalId);
          const drizzle = drizzleOf(yield* Database);
          const locked = yield* Deferred.make<void>();
          // Another write holds the channel's lock while the reaction's
          // transaction starts and waits for it.
          const holder = yield* Effect.forkChild(
            inTransaction(drizzle, (tx) =>
              Effect.gen(function* () {
                yield* tx.execute(
                  sql`select id from channels where id = ${team.generalId}::uuid for update`,
                );
                yield* Deferred.succeed(locked, undefined);
                yield* Effect.sleep("300 millis");
                const result = yield* tx.execute<{ readonly at: string }>(
                  sql`select clock_timestamp()::text as at`,
                );
                return result.rows[0]?.at ?? "";
              }),
            ),
          );
          yield* Deferred.await(locked);
          const reacted = yield* setReaction(access, {
            messageId: sent.message.id,
            emoji: "👍",
            on: true,
          });
          assert.isTrue(reacted.changed);
          const released = yield* Fiber.join(holder);
          const [row] = yield* drizzle
            .execute<{ readonly after: boolean }>(
              sql`select created_at >= ${released}::timestamptz as after
              from message_reactions where message_id = ${sent.message.id}::uuid`,
            )
            .pipe(Effect.map((result) => result.rows));
          assert.isTrue(row?.after);
        }),
      ),
    timeout,
  );

  it.live(
    "the 20th and 21st new emoji at once: exactly one lands, the other is refused",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const emoji = Array.from("😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚");
          assert.lengthOf(emoji, maxReactionsPerMessage - 1);
          const sent = yield* team.send(team.ada, team.generalId, "race");
          // At once, as only the race matters here: nineteen reactions, each a
          // transaction of its own, were most of this test's time.
          yield* drizzleOf(yield* Database)
            .insert(messageReactions)
            .values(
              emoji.map((each) => ({
                workspaceId: team.workspaceId,
                channelId: team.generalId,
                messageId: sent.message.id,
                emoji: each,
                userId: team.ada,
              })),
            );
          for (let round = 0; round < 4; round += 1) {
            const [first, second] = yield* Effect.all(
              [
                Effect.result(team.react(team.linus, team.generalId, sent.message.id, "🤔")),
                Effect.result(team.react(team.owner, team.generalId, sent.message.id, "🙏")),
              ],
              { concurrency: "unbounded" },
            );
            const landed = [first, second].filter(Result.isSuccess);
            const refused = [first, second].filter(Result.isFailure);
            assert.lengthOf(landed, 1);
            assert.lengthOf(refused, 1);
            assert.instanceOf(refused[0]?.failure, ReactionLimitReached);
            const stored = new Set(
              (yield* storedReactions(sent.message.id)).map((row) => row.emoji),
            );
            assert.strictEqual(stored.size, maxReactionsPerMessage);
            // Taken back, the message has nineteen again for the next round.
            yield* Result.isSuccess(first)
              ? team.react(team.linus, team.generalId, sent.message.id, "🤔", false)
              : team.react(team.owner, team.generalId, sent.message.id, "🙏", false);
          }
        }),
      ),
    timeout,
  );
});

describe("deleting a reacted message", () => {
  it.live(
    "deletes its reactions, also when its thread keeps it shown, and refuses new ones",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          yield* team.send(team.linus, team.generalId, "reply", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          yield* team.react(team.linus, team.generalId, parent.message.id, "👍");
          yield* team.react(team.owner, team.generalId, parent.message.id, "🎉");
          const removed = yield* deleteMessage(yield* team.accessOf(team.ada, team.generalId), {
            messageId: parent.message.id,
          }).pipe(Effect.flatMap(deletedForTests));
          assert.deepStrictEqual(removed.messages[0]?.reactions, []);
          assert.deepStrictEqual(yield* storedReactions(parent.message.id), []);
          const shown = (yield* team.mainList(team.owner, team.generalId)).messages[0];
          assert.strictEqual(shown?.id, parent.message.id);
          assert.deepStrictEqual(shown?.reactions, []);
          assert.instanceOf(
            yield* Effect.flip(team.react(team.owner, team.generalId, parent.message.id, "👍")),
            ReactedMessageNotFound,
          );
          assert.instanceOf(
            yield* Effect.flip(
              team.react(team.linus, team.generalId, parent.message.id, "👍", false),
            ),
            ReactedMessageNotFound,
          );
        }),
      ),
    timeout,
  );
});

describe("the pages that read reactions", () => {
  it.live(
    "read each page row's reactions through the primary key, after the page's limit",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 1_000,
            parentMessageId: parent.message.id,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 2_000,
          });
          const drizzle = drizzleOf(yield* Database);
          // Reactions on many of them, from a few people. Real reaction writes
          // always stamp `messages.change`, which `selectMessages` gates on.
          yield* drizzle.execute(
            sql`update messages set change = sequence
              where channel_id = ${team.generalId}::uuid and sequence % 3 = 0`,
          );
          for (const userId of [team.ada, team.linus, team.owner]) {
            yield* drizzle.execute(
              sql`insert into message_reactions (workspace_id, channel_id, message_id, emoji, user_id)
                select workspace_id, channel_id, id, '👍', ${userId}
                from messages where channel_id = ${team.generalId}::uuid and sequence % 3 = 0`,
            );
          }
          yield* analyzePlanDatabase;
          const access = yield* team.accessOf(team.linus, team.generalId);
          const latestSequence = 3_001;
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const plan = (query: { getSQL: () => ReturnType<typeof sql> }) =>
                Effect.map(tx.execute(sql`explain (format json) ${query.getSQL()}`), (result) =>
                  JSON.stringify(result.rows),
                );
              return {
                main: yield* plan(
                  pageQuery(tx, access, {
                    filter: mainListPageFilter({ before: 2_000, latestSequence }),
                    order: "descending",
                    limit: 50,
                  }),
                ),
                thread: yield* plan(
                  pageQuery(tx, access, {
                    filter: threadPageFilter({
                      parentMessageId: parent.message.id,
                      before: undefined,
                      latestSequence,
                    }),
                    order: "descending",
                    limit: 50,
                    threadParentId: parent.message.id,
                  }),
                ),
              };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          for (const plan of [plans.main, plans.thread]) {
            const scans = nodesOf(JSON.parse(plan)).filter(
              (node) => node["Relation Name"] === "message_reactions",
            );
            // The grouped emoji, each emoji's named people, and the check that
            // names a member with this emoji in both tables once (one primary
            // key lookup per Slack reaction row).
            assert.lengthOf(scans, 3);
            for (const scan of scans) {
              assert.strictEqual(scan["Index Name"], "message_reactions_pkey");
              assert.include(String(scan["Index Cond"]), "message_id = messages.id");
            }
          }
          // The page's own rows are still chosen through its index, limited
          // before anything is joined.
          assert.include(plans.main, `"Index Name":"messages_main_list_idx"`);
          assert.include(plans.thread, `"Index Name":"messages_thread_idx"`);
          assert.match(
            plans.main,
            /"Node Type":"Limit"[^\]]*"Index Name":"messages_main_list_idx"/,
          );
          // And the page reads them right.
          const page = yield* listMessagesBefore(access, { before: 2_000, limit: 50 });
          assert.lengthOf(page.messages, 50);
          for (const message of page.messages) {
            assert.deepStrictEqual(
              message.reactions.map((reaction) => [reaction.count, reaction.reacted]),
              message.sequence % 3 === 0 ? [[3, true]] : [],
            );
          }
        }),
      ),
    planTestTimeout,
  );

  it.live(
    "look up the names of ten people per emoji, however many reacted",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "Popular");
          const drizzle = drizzleOf(yield* Database);
          const prefix = `test-many-${crypto.randomUUID()}-`;
          const reactors = 3_000;
          const plan = yield* Effect.gen(function* () {
            yield* drizzle.execute(
              sql`insert into users (id, name, email)
                select ${prefix} || g, 'Person ' || g, ${prefix} || g || '@test.invalid'
                from generate_series(1, ${reactors}) as g`,
            );
            // Person 1 reacted first, then 2, and so on; Linus last.
            yield* drizzle.execute(
              sql`insert into message_reactions
                  (workspace_id, channel_id, message_id, emoji, user_id, created_at)
                select ${team.workspaceId}::uuid, ${team.generalId}::uuid,
                  ${parent.message.id}::uuid, '👍', ${prefix} || g,
                  now() - interval '1 hour' + g * interval '1 millisecond'
                from generate_series(1, ${reactors}) as g`,
            );
            yield* team.react(team.linus, team.generalId, parent.message.id, "👍");
            yield* analyzePlanDatabase;
            const access = yield* team.accessOf(team.linus, team.generalId);
            const latestSequence = parent.message.sequence;
            const explained = yield* drizzle.execute(
              sql`explain (analyze, format json) ${pageQuery(drizzle, access, {
                filter: mainListPageFilter({ before: undefined, latestSequence }),
                order: "descending",
                limit: 50,
              }).getSQL()}`,
            );
            const page = yield* listMessagesBefore(access, { before: undefined, limit: 50 });
            return { nodes: nodesOf(explained.rows), page };
          }).pipe(
            Effect.ensuring(
              drizzle
                .execute(sql`delete from users where id like ${prefix} || '%'`)
                .pipe(Effect.orDie),
            ),
          );
          // Every look-up of a reactor's name: ten, never three thousand.
          const nameLookups = plan.nodes
            .filter((node) => node["Relation Name"] === "users" && node["Alias"] === "person")
            .map((node) => Number(node["Actual Rows"]) * Number(node["Actual Loops"]));
          assert.deepStrictEqual(nameLookups, [10]);
          const [reaction] = plan.page.messages[0]?.reactions ?? [];
          assert.strictEqual(reaction?.count, reactors + 1);
          assert.isTrue(reaction?.reacted);
          assert.deepStrictEqual(
            reaction?.people.map((person) => person.name),
            Array.from({ length: 10 }, (_, index) => `Person ${index + 1}`),
          );
        }),
      ),
    planTestTimeout,
  );

  it.live(
    "skip reaction subqueries on untouched messages and slack_reactions on unlinked channels",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 100,
          });
          const drizzle = drizzleOf(yield* Database);
          const access = yield* team.accessOf(team.linus, team.generalId);

          // Page with zero changed/reacted messages: neither reaction table is probed.
          yield* analyzePlanDatabase;
          const emptyExplain = yield* drizzle.execute(
            sql`explain (analyze, format json) ${pageQuery(drizzle, access, {
              filter: mainListPageFilter({ before: undefined, latestSequence: 100 }),
              order: "descending",
              limit: 50,
            }).getSQL()}`,
          );
          const emptyNodes = nodesOf(emptyExplain.rows);
          assert.strictEqual(loopsOf(emptyNodes, "message_reactions"), 0);
          assert.strictEqual(loopsOf(emptyNodes, "slack_reactions"), 0);

          // React to one message on the page: only that one row probes
          // `message_reactions` (grouped + people = 2 loops), and an unlinked
          // channel still probes `slack_reactions` zero times.
          const latestPage = yield* listMessagesBefore(access, { before: undefined, limit: 1 });
          const target = latestPage.messages[0];
          assert.isDefined(target);
          yield* team.react(team.ada, team.generalId, target.id, "👍");
          const oneExplain = yield* drizzle.execute(
            sql`explain (analyze, format json) ${pageQuery(drizzle, access, {
              filter: mainListPageFilter({ before: undefined, latestSequence: 100 }),
              order: "descending",
              limit: 50,
            }).getSQL()}`,
          );
          const oneNodes = nodesOf(oneExplain.rows);
          assert.strictEqual(loopsOf(oneNodes, "message_reactions"), 2);
          assert.strictEqual(loopsOf(oneNodes, "slack_reactions"), 0);
          const pageWithOne = yield* listMessagesBefore(access, {
            before: undefined,
            limit: 50,
          });
          assert.deepStrictEqual(
            pageWithOne.messages.find((message) => message.id === target.id)?.reactions,
            [
              {
                emoji: "👍",
                count: 1,
                reacted: false,
                people: [{ userId: team.ada, name: "Ada" }],
              },
            ],
          );

          // Deleting the reacted message leaves a tombstone with `change` set
          // and `deleted_at` set: its row still skips reaction probes.
          yield* team.send(team.ada, team.generalId, "reply", {
            parentMessageId: target.id,
            alsoInChannel: false,
          });
          yield* deleteMessage(yield* team.accessOf(team.ada, team.generalId), {
            messageId: target.id,
          });
          const deletedExplain = yield* drizzle.execute(
            sql`explain (analyze, format json) ${pageQuery(drizzle, access, {
              filter: mainListPageFilter({ before: undefined, latestSequence: 101 }),
              order: "descending",
              limit: 50,
            }).getSQL()}`,
          );
          const deletedNodes = nodesOf(deletedExplain.rows);
          assert.strictEqual(loopsOf(deletedNodes, "message_reactions"), 0);
          assert.strictEqual(loopsOf(deletedNodes, "slack_reactions"), 0);
        }),
      ),
    planTestTimeout,
  );
});
