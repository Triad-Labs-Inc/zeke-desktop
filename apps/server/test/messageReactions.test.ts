import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  ChannelNotFound,
  channelMembersPath,
  channelMessagesPath,
  ChannelSequences,
  channelSequencesPath,
  InvalidWorkspaceRequest,
  MessageChanges,
  MessagePage,
  messageReactionPath,
  MessageReactionChanged,
  messagesBeforePath,
  messagesChangedAfterPath,
  messagePath,
  MessageSent,
  OpenedConversation,
  conversationsPath,
  ReactingTooFast,
  reactionToggleLimit,
  ThreadPage,
  threadRepliesPath,
  TooManyReactions,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceMemberPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Reactions through the routes, against the real local Postgres with real
 * Better Auth sessions (see `testRoutes.ts`). The team: Ada owns it, Grace
 * is an admin, Linus a member (the three of them in general), Mary a
 * guest, and Eve is outside it. `@zeke/db`'s own tests cover the rows,
 * the order, the limit's edges and the races in depth.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels[0]?.id ?? "";
  });

const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  text: string,
  parentMessageId?: string,
) =>
  Effect.flatMap(
    team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, {
        clientMessageId: crypto.randomUUID(),
        text,
        ...(parentMessageId === undefined ? {} : { parentMessageId }),
      }),
    ),
    (response) => expectJson(response, 200, MessageSent),
  );

/** `PUT` (`on`) or `DELETE` the reaction as `session`, with the JSON content type: the raw response. */
const reactRaw = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  emoji: string,
  on = true,
) =>
  team.fetch(messageReactionPath(team.workspaceId, channelId, messageId, emoji), {
    method: on ? "PUT" : "DELETE",
    headers: jsonHeaders(session.token),
  });

const react = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  emoji: string,
  on = true,
) =>
  Effect.flatMap(reactRaw(team, session, channelId, messageId, emoji, on), (response) =>
    expectJson(response, 200, MessageReactionChanged),
  );

const read = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

const mainList = (team: Team, session: TestSession, channelId: string) =>
  Effect.flatMap(read(team, session, messagesBeforePath(team.workspaceId, channelId)), (page) =>
    expectJson(page, 200, MessagePage),
  );

const countsOf = (team: Team, session: TestSession, channelId: string) =>
  Effect.gen(function* () {
    const answer = yield* expectJson(
      yield* read(team, session, channelSequencesPath(team.workspaceId)),
      200,
      ChannelSequences,
    );
    const entry = answer.channels.find((channel) => channel.channelId === channelId);
    return {
      unread: entry?.unreadCount,
      mentions: entry?.mentionCount,
      read: entry?.lastReadSequence,
    };
  });

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

/** The one 404 body for a message that is not here, as a reply to a missing parent answers it. */
const notFoundBody = (team: Team, channelId: string) =>
  Effect.flatMap(
    team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", team.ada.token, {
        clientMessageId: crypto.randomUUID(),
        text: "reply",
        parentMessageId: crypto.randomUUID(),
      }),
    ),
    bodyText,
  );

describe("reacting through the routes", () => {
  it.live(
    "adds and takes back a reaction, tells the room only of a change, and moves no count",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "hello");
          const before = yield* countsOf(team, team.ada, generalId);
          const linusBefore = yield* countsOf(team, team.linus, generalId);
          takeTold(team);
          const added = yield* react(team, team.linus, generalId, sent.message.id, "👍");
          assert.strictEqual(added.message.change, 1);
          assert.deepStrictEqual(added.message.reactions, [
            { emoji: "👍", count: 1, reacted: true, people: [] },
          ]);
          // Linus reacted to Ada's message: the same command names Ada, the
          // author, read from the row, for her notification.
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "MessagesChanged",
              channelId: generalId,
              change: 1,
              isPublic: true,
              mentioned: null,
              mentionsRemoved: false,
              countsChanged: false,
              deletedSequence: null,
              reactionOnly: true,
              reacted: {
                authorUserId: team.ada.user.id,
                reactorUserId: team.linus.user.id,
                messageId: sent.message.id,
                sequence: sent.message.sequence,
                inMainList: true,
                emoji: "👍",
              },
            },
          ]);
          // Again: the same answer, no number, nothing told.
          const again = yield* react(team, team.linus, generalId, sent.message.id, "👍");
          assert.strictEqual(again.message.change, 1);
          assert.deepStrictEqual(takeTold(team), []);
          // Others read it, with Linus named.
          const page = yield* mainList(team, team.ada, generalId);
          assert.deepStrictEqual(page.messages[0]?.reactions, [
            {
              emoji: "👍",
              count: 1,
              reacted: false,
              people: [{ userId: team.linus.user.id, name: "Linus" }],
            },
          ]);
          assert.strictEqual(page.latestChange, 1);
          // No count moved for anyone.
          assert.deepStrictEqual(yield* countsOf(team, team.ada, generalId), before);
          assert.deepStrictEqual(yield* countsOf(team, team.linus, generalId), linusBefore);
          // Taken back, then taken back again.
          const removed = yield* react(team, team.linus, generalId, sent.message.id, "👍", false);
          assert.strictEqual(removed.message.change, 2);
          assert.deepStrictEqual(removed.message.reactions, []);
          // Taken back: the change alone, naming nobody.
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "MessagesChanged",
              channelId: generalId,
              change: 2,
              isPublic: true,
              mentioned: null,
              mentionsRemoved: false,
              countsChanged: false,
              deletedSequence: null,
              reactionOnly: true,
            },
          ]);
          yield* react(team, team.linus, generalId, sent.message.id, "👍", false);
          assert.deepStrictEqual(takeTold(team), []);
          // The changes carry the message.
          const changes = yield* expectJson(
            yield* read(
              team,
              team.grace,
              messagesChangedAfterPath(team.workspaceId, generalId, { changedAfter: 0 }),
            ),
            200,
            MessageChanges,
          );
          assert.deepStrictEqual(
            changes.messages.map((message) => [message.id, message.change, message.reactions]),
            [[sent.message.id, 2, []]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "never names the author for their own reaction",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "mine");
          takeTold(team);
          yield* react(team, team.ada, generalId, sent.message.id, "🎉");
          const [told] = takeTold(team);
          assert.strictEqual(told?.kind, "MessagesChanged");
          assert.isFalse(told !== undefined && "reacted" in told);
        }),
      ),
    timeout,
  );

  it.live(
    "stores the fully qualified emoji, so two pickers' hearts are one reaction",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "love");
          yield* react(team, team.linus, generalId, sent.message.id, "❤");
          const both = yield* react(team, team.grace, generalId, sent.message.id, "❤️");
          assert.deepStrictEqual(
            (both.message.reactions ?? []).map((reaction) => [reaction.emoji, reaction.count]),
            [["❤️", 2]],
          );
          // Taking back the other spelling takes back the same reaction.
          const gone = yield* react(team, team.linus, generalId, sent.message.id, "❤️", false);
          assert.strictEqual(gone.message.reactions?.[0]?.count, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses anything but one emoji, and a request without the JSON content type, with a 400",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "target");
          for (const emoji of ["ok", "👍👍", "👍 ", "🇫", "\u200D", "x".repeat(5_000)]) {
            yield* expectJson(
              yield* reactRaw(team, team.linus, generalId, sent.message.id, emoji),
              400,
              InvalidWorkspaceRequest,
            );
          }
          const base = messagePath(team.workspaceId, generalId, sent.message.id);
          // Not valid percent-encoding; a raw segment too long to read.
          for (const segment of ["%E0%A4%A", "%F0%9F%91%8D".repeat(40)]) {
            yield* expectJson(
              yield* team.fetch(`${base}/reactions/${segment}`, {
                method: "PUT",
                headers: jsonHeaders(team.linus.token),
              }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // No JSON content type: refused, nothing stored.
          yield* expectJson(
            yield* team.fetch(
              messageReactionPath(team.workspaceId, generalId, sent.message.id, "👍"),
              {
                method: "PUT",
                headers: bearer(team.linus.token),
              },
            ),
            400,
            InvalidWorkspaceRequest,
          );
          // A ZWJ sequence, a flag, a skin tone and a keycap are each one emoji.
          for (const emoji of ["👨‍👩‍👧", "🇫🇷", "👍🏽", "1️⃣"]) {
            yield* react(team, team.linus, generalId, sent.message.id, emoji);
          }
          const page = yield* mainList(team, team.ada, generalId);
          assert.deepStrictEqual(
            page.messages[0]?.reactions?.map((reaction) => reaction.emoji),
            ["👨‍👩‍👧", "🇫🇷", "👍🏽", "1️⃣"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "answers each place and role as a post would",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "general");
          const missing = yield* notFoundBody(team, generalId);
          // A message that is not here, or not an id: the one 404, byte for byte.
          for (const messageId of [crypto.randomUUID(), "not-an-id"]) {
            const response = yield* reactRaw(team, team.linus, generalId, messageId, "👍");
            assert.strictEqual(response.status, 404);
            assert.strictEqual(yield* bodyText(response), missing);
          }
          // Mary, a guest, is not in general; Eve is outside the workspace.
          yield* expectJson(
            yield* reactRaw(team, team.mary, generalId, sent.message.id, "👍"),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* reactRaw(team, team.eve, generalId, sent.message.id, "👍"),
            404,
            WorkspaceNotFound,
          );
          // A private channel: a guest added reacts; an admin not in it does not see it.
          const room = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "room", visibility: "private" }),
            ),
            200,
            Channel,
          );
          const added = yield* team.fetch(
            channelMembersPath(team.workspaceId, room.id),
            jsonRequest("POST", team.ada.token, { userId: team.mary.user.id }),
          );
          assert.strictEqual(added.status, 200);
          const inRoom = yield* send(team, team.ada, room.id, "room");
          yield* react(team, team.mary, room.id, inRoom.message.id, "👍");
          yield* expectJson(
            yield* reactRaw(team, team.grace, room.id, inRoom.message.id, "👍"),
            404,
            ChannelNotFound,
          );
          // Someone only viewing a public channel joins first.
          const news = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "news", visibility: "public" }),
            ),
            200,
            Channel,
          );
          const inNews = yield* send(team, team.ada, news.id, "news");
          const viewing = yield* expectJson(
            yield* reactRaw(team, team.linus, news.id, inNews.message.id, "👍"),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(viewing.message, "Join this channel before you post in it.");
          // A conversation.
          const pair = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { userIds: [team.linus.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          const inPair = yield* send(team, team.ada, pair.conversation.id, "between us");
          const inPairReacted = yield* react(
            team,
            team.linus,
            pair.conversation.id,
            inPair.message.id,
            "🙌",
          );
          assert.deepStrictEqual(inPairReacted.message.reactions?.[0]?.people, []);
          assert.deepStrictEqual(
            takeTold(team)
              .filter((command) => command.kind === "MessagesChanged")
              .at(-1),
            {
              kind: "MessagesChanged",
              channelId: pair.conversation.id,
              change: 1,
              isPublic: false,
              mentioned: null,
              mentionsRemoved: false,
              countsChanged: false,
              deletedSequence: null,
              reactionOnly: true,
              reacted: {
                authorUserId: team.ada.user.id,
                reactorUserId: team.linus.user.id,
                messageId: inPair.message.id,
                sequence: inPair.message.sequence,
                inMainList: true,
                emoji: "🙌",
              },
            },
          );
          // A reply carries its own, read in its thread.
          const reply = yield* send(team, team.grace, generalId, "reply", sent.message.id);
          takeTold(team);
          yield* react(team, team.linus, generalId, reply.message.id, "👀");
          // A plain reply's author is named too, with its place out of the main list.
          const toldOfReply = takeTold(team).at(-1);
          assert.deepStrictEqual(
            toldOfReply?.kind === "MessagesChanged" ? toldOfReply.reacted : undefined,
            {
              authorUserId: team.grace.user.id,
              reactorUserId: team.linus.user.id,
              messageId: reply.message.id,
              sequence: reply.message.sequence,
              inMainList: false,
              emoji: "👀",
            },
          );
          const thread = yield* expectJson(
            yield* read(
              team,
              team.ada,
              threadRepliesPath(team.workspaceId, generalId, sent.message.id),
            ),
            200,
            ThreadPage,
          );
          assert.strictEqual(thread.replies[0]?.reactions?.[0]?.emoji, "👀");
          // Someone removed from the workspace is told it is gone.
          yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          yield* expectJson(
            yield* reactRaw(team, team.linus, generalId, sent.message.id, "🎉"),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a twenty-first emoji with its own 409, and a deleted message with the one 404",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "many");
          for (const emoji of Array.from("😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚😙")) {
            yield* react(team, team.ada, generalId, sent.message.id, emoji);
          }
          takeTold(team);
          const refused = yield* expectJson(
            yield* reactRaw(team, team.linus, generalId, sent.message.id, "🤔"),
            409,
            TooManyReactions,
          );
          assert.include(refused.message, "20");
          assert.deepStrictEqual(takeTold(team), []);
          yield* react(team, team.linus, generalId, sent.message.id, "😙");
          // Deleted: its reactions go, and it takes none.
          yield* team.fetch(messagePath(team.workspaceId, generalId, sent.message.id), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          const missing = yield* notFoundBody(team, generalId);
          const gone = yield* reactRaw(team, team.linus, generalId, sent.message.id, "😙", false);
          assert.strictEqual(gone.status, 404);
          assert.strictEqual(yield* bodyText(gone), missing);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a member's toggles past the limit with 429 ReactingTooFast, counted by the room before the write",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "toggle");
          team.recordedRooms.reactionAsks.splice(0);
          for (let toggle = 0; toggle < reactionToggleLimit; toggle += 1) {
            yield* react(team, team.linus, generalId, sent.message.id, "👍", toggle % 2 === 0);
          }
          takeTold(team);
          const refused = yield* expectJson(
            yield* reactRaw(team, team.linus, generalId, sent.message.id, "🎉"),
            429,
            ReactingTooFast,
          );
          assert.strictEqual(refused.message, "You are reacting too fast. Try again in a moment.");
          // Nothing was written, and nobody was told.
          assert.deepStrictEqual(takeTold(team), []);
          const [message] = (yield* mainList(team, team.ada, generalId)).messages;
          assert.deepStrictEqual(message?.reactions, []);
          // Someone else in the workspace is not held back.
          yield* react(team, team.ada, generalId, sent.message.id, "🎉");
          assert.deepStrictEqual(
            team.recordedRooms.reactionAsks.map((ask) => ask.workspaceId === team.workspaceId),
            Array.from({ length: reactionToggleLimit + 2 }, () => true),
          );
          // A request refused before the emoji is read is not counted.
          const invalid = yield* reactRaw(team, team.ada, generalId, sent.message.id, "ok");
          assert.strictEqual(invalid.status, 400);
          assert.lengthOf(team.recordedRooms.reactionAsks, reactionToggleLimit + 2);
        }),
      ),
    timeout,
  );
});
