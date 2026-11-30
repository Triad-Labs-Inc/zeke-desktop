import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  ChannelNotFound,
  channelMembersPath,
  channelMessagesPath,
  ChannelSequences,
  channelSequencesPath,
  conversationPeoplePath,
  conversationsPath,
  deleteRefusals,
  isDroppedMessage,
  leaveChannelPath,
  MessageChanges,
  MessageDeleted,
  MessageEdited,
  MessageNotFound,
  MessagePage,
  messagePath,
  messagesBeforePath,
  messagesChangedAfterPath,
  MessageSent,
  OpenedConversation,
  ThreadPage,
  threadRepliesPath,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceMemberPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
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
 * Deleting a message through the routes, against the real local Postgres
 * with real Better Auth sessions (see `testRoutes.ts`). The team: Ada owns
 * it, Grace is an admin, Linus a member (the three of them in general),
 * Mary a guest, and Eve is outside it. `@zeke/db`'s own tests cover the
 * tombstone's rows, threads and races in depth.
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

/** `DELETE` the message as `session`, with the JSON content type: the raw response. */
const remove = (team: Team, session: TestSession, channelId: string, messageId: string) =>
  team.fetch(messagePath(team.workspaceId, channelId, messageId), {
    method: "DELETE",
    headers: jsonHeaders(session.token),
  });

const deleted = (team: Team, session: TestSession, channelId: string, messageId: string) =>
  Effect.flatMap(remove(team, session, channelId, messageId), (response) =>
    expectJson(response, 200, MessageDeleted),
  );

const refusedWith = (response: Response, sentence: string) =>
  Effect.map(expectJson(response, 403, WorkspaceActionNotAllowed), (refusal) =>
    assert.strictEqual(refusal.message, sentence),
  );

const read = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

const mainList = (team: Team, session: TestSession, channelId: string) =>
  Effect.flatMap(read(team, session, messagesBeforePath(team.workspaceId, channelId)), (page) =>
    expectJson(page, 200, MessagePage),
  );

const createChannel = (
  team: Team,
  session: TestSession,
  name: string,
  visibility: "public" | "private",
) =>
  Effect.flatMap(
    team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    ),
    (response) => expectJson(response, 200, Channel),
  );

const openConversation = (team: Team, session: TestSession, people: Array<TestSession>) =>
  Effect.flatMap(
    team.fetch(
      conversationsPath(team.workspaceId),
      jsonRequest("POST", session.token, { userIds: people.map((person) => person.user.id) }),
    ),
    (response) => expectJson(response, 200, OpenedConversation),
  );

const countsOf = (team: Team, session: TestSession, channelId: string) =>
  Effect.gen(function* () {
    const answer = yield* expectJson(
      yield* read(team, session, channelSequencesPath(team.workspaceId)),
      200,
      ChannelSequences,
    );
    const entry = answer.channels.find((channel) => channel.channelId === channelId);
    return { unread: entry?.unreadCount, mentions: entry?.mentionCount };
  });

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("deleting a message", () => {
  it.live(
    "refuses an edit retried with its stored id and text after the delete: the one 404, told to nobody",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "first");
          const path = messagePath(team.workspaceId, generalId, sent.message.id);
          const editId = crypto.randomUUID();
          const patch = { text: "edited", editId };
          yield* expectJson(
            yield* team.fetch(path, jsonRequest("PATCH", team.ada.token, patch)),
            200,
            MessageEdited,
          );
          // Before the delete, the same request again is that edit retried:
          // it tells the room the change again.
          takeTold(team);
          yield* expectJson(
            yield* team.fetch(path, jsonRequest("PATCH", team.ada.token, patch)),
            200,
            MessageEdited,
          );
          assert.isNotEmpty(takeTold(team));
          yield* deleted(team, team.ada, generalId, sent.message.id);
          takeTold(team);
          const notFoundBody = yield* bodyText(
            yield* team.fetch(
              channelMessagesPath(team.workspaceId, generalId),
              jsonRequest("POST", team.ada.token, {
                clientMessageId: crypto.randomUUID(),
                text: "reply",
                parentMessageId: crypto.randomUUID(),
              }),
            ),
          );
          const retried = yield* team.fetch(path, jsonRequest("PATCH", team.ada.token, patch));
          assert.strictEqual(retried.status, 404);
          assert.strictEqual(yield* bodyText(retried), notFoundBody);
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers the tombstone, tells the room, hides it from pages and carries it in the changes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          yield* send(team, team.ada, generalId, "kept");
          const doomed = yield* send(
            team,
            team.ada,
            generalId,
            `doomed ${personToken(team.linus.user.id)}`,
          );
          assert.deepStrictEqual(yield* countsOf(team, team.linus, generalId), {
            unread: 2,
            mentions: 1,
          });
          takeTold(team);
          const answer = yield* deleted(team, team.ada, generalId, doomed.message.id);
          assert.strictEqual(answer.change, 1);
          assert.lengthOf(answer.messages, 1);
          const tombstone = answer.messages[0];
          assert.strictEqual(tombstone?.id, doomed.message.id);
          assert.strictEqual(tombstone?.text, "");
          assert.isNull(tombstone?.author);
          assert.isNull(tombstone?.mentions);
          assert.isNotNull(tombstone?.deletedAt);
          assert.isTrue(tombstone !== undefined && isDroppedMessage(tombstone));
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "MessagesChanged",
              channelId: generalId,
              change: 1,
              isPublic: true,
              mentioned: null,
              mentionsRemoved: true,
              countsChanged: true,
              deletedSequence: doomed.message.sequence,
              reacted: null,
            },
          ]);
          // Counts follow; pages leave it out; the changes carry it.
          assert.deepStrictEqual(yield* countsOf(team, team.linus, generalId), {
            unread: 1,
            mentions: 0,
          });
          const page = yield* mainList(team, team.grace, generalId);
          assert.deepStrictEqual(
            page.messages.map((message) => message.text),
            ["kept"],
          );
          assert.strictEqual(page.latestSequence, 2);
          assert.strictEqual(page.latestChange, 1);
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
            changes.messages.map((message) => [message.id, message.text, message.author]),
            [[doomed.message.id, "", null]],
          );
          // A second delete is the one 404, byte for byte as a missing parent.
          const missingParent = yield* team.fetch(
            channelMessagesPath(team.workspaceId, generalId),
            jsonRequest("POST", team.ada.token, {
              clientMessageId: crypto.randomUUID(),
              text: "reply",
              parentMessageId: crypto.randomUUID(),
            }),
          );
          const notFoundBody = yield* bodyText(missingParent);
          const again = yield* remove(team, team.ada, generalId, doomed.message.id);
          assert.strictEqual(again.status, 404);
          assert.strictEqual(yield* bodyText(again), notFoundBody);
          // An edit retried with the very text it held is the same 404, told
          // to nobody: a deleted message is refused before a same text is
          // answered.
          const retriedEdit = yield* team.fetch(
            messagePath(team.workspaceId, generalId, doomed.message.id),
            jsonRequest("PATCH", team.ada.token, { text: doomed.message.text }),
          );
          assert.strictEqual(retriedEdit.status, 404);
          assert.strictEqual(yield* bodyText(retriedEdit), notFoundBody);
          assert.deepStrictEqual(takeTold(team), []);
          // A reply to it is the same 404: its thread is gone.
          const lateReply = yield* team.fetch(
            channelMessagesPath(team.workspaceId, generalId),
            jsonRequest("POST", team.linus.token, {
              clientMessageId: crypto.randomUUID(),
              text: "late",
              parentMessageId: doomed.message.id,
            }),
          );
          assert.strictEqual(lateReply.status, 404);
          assert.strictEqual(yield* bodyText(lateReply), notFoundBody);
          // And so is its thread.
          yield* expectJson(
            yield* read(
              team,
              team.linus,
              threadRepliesPath(team.workspaceId, generalId, doomed.message.id),
            ),
            404,
            MessageNotFound,
          );
          // The next send takes the next sequence.
          const next = yield* send(team, team.linus, generalId, "next");
          assert.strictEqual(next.message.sequence, 3);
          assert.deepStrictEqual(takeTold(team).length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a deleted parent with replies, and moves its thread on when a reply goes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.linus, generalId, "parent");
          const first = yield* send(team, team.ada, generalId, "first", parent.message.id);
          const second = yield* send(team, team.grace, generalId, "second", parent.message.id);
          const parentGone = yield* deleted(team, team.grace, generalId, parent.message.id);
          assert.strictEqual(parentGone.messages[0]?.thread?.replyCount, 2);
          assert.isFalse(isDroppedMessage(parentGone.messages[0] ?? { thread: null }));
          takeTold(team);
          const replyGone = yield* deleted(team, team.grace, generalId, second.message.id);
          assert.deepStrictEqual(
            replyGone.messages.map((message) => [message.id, message.change]),
            [
              [second.message.id, 2],
              [parent.message.id, 3],
            ],
          );
          assert.strictEqual(replyGone.change, 3);
          const summary = replyGone.messages[1]?.thread;
          assert.strictEqual(summary?.replyCount, 1);
          assert.strictEqual(summary?.lastReplySequence, first.message.sequence);
          assert.deepStrictEqual(
            summary?.recentRepliers.map((replier) => replier.userId),
            [team.ada.user.id],
          );
          // A plain reply showed in no main list and mentioned nobody.
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "MessagesChanged",
              channelId: generalId,
              change: 3,
              isPublic: true,
              mentioned: null,
              mentionsRemoved: false,
              countsChanged: false,
              deletedSequence: null,
              reacted: null,
            },
          ]);
          const thread = yield* expectJson(
            yield* read(
              team,
              team.linus,
              threadRepliesPath(team.workspaceId, generalId, parent.message.id),
            ),
            200,
            ThreadPage,
          );
          assert.strictEqual(thread.parent.text, "");
          assert.isNull(thread.parent.author);
          assert.deepStrictEqual(
            thread.replies.map((reply) => [reply.text, reply.reply?.parentExcerpt]),
            [["first", ""]],
          );
          // The last reply goes: the parent is dropped too.
          const lastGone = yield* deleted(team, team.ada, generalId, first.message.id);
          assert.isTrue(lastGone.messages.every((message) => isDroppedMessage(message)));
          assert.deepStrictEqual((yield* mainList(team, team.linus, generalId)).messages, []);
        }),
      ),
    timeout,
  );

  it.live(
    "is for the author, and for owners and admins in a channel only, with the one 404s",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          // A member deleting another's message.
          const graces = yield* send(team, team.grace, generalId, "Grace's");
          yield* refusedWith(
            yield* remove(team, team.linus, generalId, graces.message.id),
            deleteRefusals.notAllowed,
          );
          // The owner deletes an admin's message, an admin a member's.
          yield* deleted(team, team.ada, generalId, graces.message.id);
          const linuss = yield* send(team, team.linus, generalId, "Linus's");
          yield* deleted(team, team.grace, generalId, linuss.message.id);

          // In a conversation, only the author, the owner included.
          const pair = yield* openConversation(team, team.linus, [team.ada]);
          const inPair = yield* send(team, team.linus, pair.conversation.id, "between us");
          yield* refusedWith(
            yield* remove(team, team.ada, pair.conversation.id, inPair.message.id),
            deleteRefusals.notAllowed,
          );
          yield* deleted(team, team.linus, pair.conversation.id, inPair.message.id);
          // A history line.
          const group = yield* openConversation(team, team.ada, [team.linus]);
          const added = yield* expectJson(
            yield* team.fetch(
              conversationPeoplePath(team.workspaceId, group.conversation.id),
              jsonRequest("POST", team.ada.token, {
                userIds: [team.grace.user.id],
                history: "none",
              }),
            ),
            200,
            OpenedConversation,
          );
          const line = (yield* mainList(team, team.ada, added.conversation.id)).messages.find(
            (message) => message.event !== null,
          );
          yield* refusedWith(
            yield* remove(team, team.ada, added.conversation.id, line?.id ?? ""),
            deleteRefusals.notText,
          );

          // The guest deletes their own message in a channel they are in,
          // and nobody else's.
          const room = yield* createChannel(team, team.ada, "room", "private");
          for (const session of [team.mary, team.linus]) {
            yield* team.fetch(
              channelMembersPath(team.workspaceId, room.id),
              jsonRequest("POST", team.ada.token, { userId: session.user.id }),
            );
          }
          const marys = yield* send(team, team.mary, room.id, "Mary's");
          const toMary = yield* send(team, team.linus, room.id, "to Mary");
          yield* refusedWith(
            yield* remove(team, team.mary, room.id, toMary.message.id),
            deleteRefusals.notAllowed,
          );
          yield* deleted(team, team.mary, room.id, marys.message.id);
          // Grace, an admin not in the private channel, gets the channel's
          // 404, whatever the message; so does Mary in general.
          yield* expectJson(
            yield* remove(team, team.grace, room.id, toMary.message.id),
            404,
            ChannelNotFound,
          );
          const kept = yield* send(team, team.linus, generalId, "kept");
          yield* expectJson(
            yield* remove(team, team.mary, generalId, kept.message.id),
            404,
            ChannelNotFound,
          );

          // An admin who only views a public channel deletes in it, and its
          // author out of it still deletes their own.
          const news = yield* createChannel(team, team.linus, "news", "public");
          const inNews = yield* send(team, team.linus, news.id, "news");
          const moreNews = yield* send(team, team.linus, news.id, "more news");
          yield* team.fetch(leaveChannelPath(team.workspaceId, news.id), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          });
          yield* deleted(team, team.grace, news.id, inNews.message.id);
          yield* team.fetch(leaveChannelPath(team.workspaceId, news.id), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
          });
          yield* deleted(team, team.linus, news.id, moreNews.message.id);

          // Another place's message, none, not a uuid: the one 404.
          const elsewhere = yield* send(team, team.ada, room.id, "elsewhere");
          for (const messageId of [elsewhere.message.id, crypto.randomUUID(), "not-a-uuid"]) {
            yield* expectJson(
              yield* remove(team, team.ada, generalId, messageId),
              404,
              MessageNotFound,
            );
          }
          // Without the JSON content type, nothing happens.
          const plain = yield* team.fetch(
            messagePath(team.workspaceId, generalId, kept.message.id),
            { method: "DELETE", headers: bearer(team.linus.token) },
          );
          assert.strictEqual(plain.status, 400);
          // Eve, outside, and Linus once removed get the workspaces' 404.
          yield* expectJson(
            yield* remove(team, team.eve, generalId, kept.message.id),
            404,
            WorkspaceNotFound,
          );
          yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          yield* expectJson(
            yield* remove(team, team.linus, generalId, kept.message.id),
            404,
            WorkspaceNotFound,
          );
          assert.deepStrictEqual(
            (yield* mainList(team, team.ada, generalId)).messages.map((message) => message.text),
            ["kept"],
          );
        }),
      ),
    timeout,
  );
});
