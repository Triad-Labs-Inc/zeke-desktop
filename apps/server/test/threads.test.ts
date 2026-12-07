import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  channelMessagesPath,
  ChannelNotFound,
  conversationPeoplePath,
  conversationsPath,
  InvalidWorkspaceRequest,
  MessageNotFound,
  MessagePage,
  messagesAfterPath,
  messagesBeforePath,
  MessageSent,
  OpenedConversation,
  ReplyNotAllowed,
  ThreadPage,
  threadRepliesPath,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  WorkspaceNotFound,
  workspacesPath,
  Workspace,
} from "@zeke/shared";
import { Effect } from "effect";
import {
  bearer,
  bodyText,
  expectJson,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";
import { withoutPosition } from "./testRooms.ts";
import type { TestSession } from "./testBetterAuth.ts";

/**
 * Threads through the routes, against the real local Postgres with real
 * Better Auth sessions (see `testRoutes.ts`): sending a reply, the thread
 * page, and the answers that must never tell a message of another channel
 * from no message at all. The team: Ada owns it, Grace is an admin, Linus
 * a member, Mary a guest, and Eve is outside it.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    return (yield* expectJson(response, 200, ChannelList)).channels[0]?.id ?? "";
  });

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

/** `POST` a message with `body` (the client id is added) as `session`: the raw response. */
const sendRaw = (
  team: Team,
  session: TestSession,
  channelId: string,
  body: Record<string, unknown>,
  workspaceId = team.workspaceId,
) =>
  team.fetch(
    channelMessagesPath(workspaceId, channelId),
    jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), ...body }),
  );

const send = (team: Team, session: TestSession, channelId: string, body: Record<string, unknown>) =>
  Effect.flatMap(sendRaw(team, session, channelId, body), (response) =>
    expectJson(response, 200, MessageSent),
  );

const read = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

describe("sending a reply", () => {
  it.live(
    "saves a reply with the channel's next sequence, the parent's summary, and tells the room",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.linus, generalId, { text: "parent" });
          const reply = yield* send(team, team.ada, generalId, {
            text: "reply",
            parentMessageId: parent.message.id,
          });
          const alsoSent = yield* send(team, team.grace, generalId, {
            text: "also sent",
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          assert.deepStrictEqual(
            [reply.message.sequence, alsoSent.message.sequence, alsoSent.latestSequence],
            [2, 3, 3],
          );
          assert.deepStrictEqual(reply.message.reply, {
            parentMessageId: parent.message.id,
            parentSequence: 1,
            parentExcerpt: "parent",
            parentExcerptCut: false,
            alsoInChannel: false,
            thread: {
              replyCount: 1,
              lastReplyAt: reply.message.createdAt,
              lastReplySequence: 2,
              recentRepliers: [{ userId: team.ada.user.id, name: team.ada.user.name }],
              // Ada has seen her own reply.
              following: true,
              lastSeenSequence: 2,
            },
          });
          assert.strictEqual(alsoSent.message.reply?.alsoInChannel, true);
          assert.isNull(reply.message.thread);
          // The room hears the channel's new sequence, as for any message,
          // with who wrote it and whether it is in the main list.
          const told = team.recordedRooms.told.map((entry) => withoutPosition(entry.command));
          assert.deepInclude(told, {
            kind: "ChannelMessage",
            channelId: generalId,
            sequence: 2,
            isPublic: true,
            sent: {
              authorUserId: team.ada.user.id,
              inMainList: false,
              isReply: true,
              mentions: null,
            },
          });
          assert.deepInclude(told, {
            kind: "ChannelMessage",
            channelId: generalId,
            sequence: 3,
            isPublic: true,
            sent: {
              authorUserId: team.grace.user.id,
              inMainList: true,
              isReply: true,
              mentions: null,
            },
          });

          const newest = yield* expectJson(
            yield* read(team, team.grace, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            newest.messages.map((message) => message.sequence),
            [1, 3],
          );
          assert.strictEqual(newest.latestSequence, 3);
          assert.deepStrictEqual(newest.messages[0]?.thread, alsoSent.message.reply?.thread);
          const feed = yield* expectJson(
            yield* read(
              team,
              team.grace,
              messagesAfterPath(team.workspaceId, generalId, { after: 0 }),
            ),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            feed.messages.map((message) => message.reply?.thread.replyCount ?? null),
            [null, 2, 2],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses alsoInChannel without a parent, and still ignores other fields",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          yield* expectJson(
            yield* sendRaw(team, team.linus, generalId, { text: "x", alsoInChannel: true }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* sendRaw(team, team.linus, generalId, { text: "x", parentMessageId: "nope" }),
            400,
            InvalidWorkspaceRequest,
          );
          const sent = yield* send(team, team.linus, generalId, {
            text: "plain",
            alsoInChannel: false,
            kind: "people-added",
            event: { addedUserIds: [], sharedHistory: true },
            sequence: 99,
            thread: { replyCount: 5 },
            reply: { parentMessageId: crypto.randomUUID() },
          });
          assert.deepStrictEqual(
            [sent.message.sequence, sent.message.event, sent.message.thread, sent.message.reply],
            [1, null, null, null],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "answers a retry with the saved message whatever parent or flag it names",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.linus, generalId, { text: "parent" });
          const other = yield* send(team, team.linus, generalId, { text: "other" });
          const clientMessageId = crypto.randomUUID();
          const first = yield* send(team, team.linus, generalId, {
            clientMessageId,
            text: "reply",
            parentMessageId: parent.message.id,
          });
          for (const retry of [
            { parentMessageId: parent.message.id },
            { parentMessageId: other.message.id },
            {},
            { parentMessageId: parent.message.id, alsoInChannel: true },
          ]) {
            const again = yield* send(team, team.linus, generalId, {
              ...retry,
              clientMessageId,
              text: "again",
            });
            assert.deepStrictEqual(again.message, first.message);
            assert.strictEqual(again.latestSequence, 3);
          }
          const thread = yield* expectJson(
            yield* read(
              team,
              team.linus,
              threadRepliesPath(team.workspaceId, generalId, other.message.id),
            ),
            200,
            ThreadPage,
          );
          assert.deepStrictEqual(thread.replies, []);
          assert.isNull(thread.parent.thread);
        }),
      ),
    timeout,
  );

  it.live(
    "answers one 404 body for a parent elsewhere or nowhere, 403 ReplyNotAllowed for a reply or a history line, and join first to a viewer",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const secret = yield* createChannel(team, team.ada, "secret", "private");
          const secretMessage = yield* send(team, team.ada, secret.id, { text: "secret" });
          const news = yield* createChannel(team, team.ada, "news", "public");
          const newsMessage = yield* send(team, team.ada, news.id, { text: "news" });
          // Eve's own workspace and message.
          const evesWorkspace = yield* expectJson(
            yield* team.fetch(
              workspacesPath,
              jsonRequest("POST", team.eve.token, { name: "Eve's" }),
            ),
            200,
            Workspace,
          );
          const evesGeneral =
            (yield* expectJson(
              yield* team.fetch(workspaceChannelsPath(evesWorkspace.id), {
                headers: bearer(team.eve.token),
              }),
              200,
              ChannelList,
            )).channels[0]?.id ?? "";
          const evesMessage = yield* expectJson(
            yield* sendRaw(team, team.eve, evesGeneral, { text: "eve" }, evesWorkspace.id),
            200,
            MessageSent,
          );
          const parent = yield* send(team, team.linus, generalId, { text: "parent" });

          const answers: Array<readonly [number, string]> = [];
          for (const parentMessageId of [
            secretMessage.message.id,
            newsMessage.message.id,
            evesMessage.message.id,
            crypto.randomUUID(),
          ]) {
            const response = yield* sendRaw(team, team.linus, generalId, {
              text: "reply",
              parentMessageId,
            });
            answers.push([response.status, yield* bodyText(response)]);
          }
          const [firstAnswer] = answers;
          assert.strictEqual(firstAnswer?.[0], 404);
          assert.isTrue(
            answers.every((answer) => answer[0] === 404 && answer[1] === firstAnswer?.[1]),
          );
          yield* expectJson(
            yield* sendRaw(team, team.linus, generalId, {
              text: "reply",
              parentMessageId: crypto.randomUUID(),
            }),
            404,
            MessageNotFound,
          );

          // A reply to a reply.
          const reply = yield* send(team, team.linus, generalId, {
            text: "reply",
            parentMessageId: parent.message.id,
          });
          const deeper = yield* expectJson(
            yield* sendRaw(team, team.linus, generalId, {
              text: "deeper",
              parentMessageId: reply.message.id,
            }),
            403,
            ReplyNotAllowed,
          );
          assert.strictEqual(deeper.message, "You cannot reply to this message.");
          // A reply to a history line.
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.grace.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          yield* send(team, team.linus, opened.conversation.id, { text: "hello" });
          yield* expectJson(
            yield* team.fetch(
              conversationPeoplePath(team.workspaceId, opened.conversation.id),
              jsonRequest("POST", team.linus.token, {
                userIds: [team.ada.user.id],
                history: "none",
              }),
            ),
            200,
            OpenedConversation,
          );
          const feed = yield* expectJson(
            yield* read(
              team,
              team.linus,
              messagesAfterPath(team.workspaceId, opened.conversation.id, { after: 1 }),
            ),
            200,
            MessagePage,
          );
          const line = feed.messages[0];
          assert.isNotNull(line?.event);
          yield* expectJson(
            yield* sendRaw(team, team.linus, opened.conversation.id, {
              text: "reply",
              parentMessageId: line?.id ?? "",
            }),
            403,
            ReplyNotAllowed,
          );
          // Linus only views #news: he reads its thread but cannot reply.
          yield* expectJson(
            yield* read(
              team,
              team.linus,
              threadRepliesPath(team.workspaceId, news.id, newsMessage.message.id),
            ),
            200,
            ThreadPage,
          );
          const refused = yield* expectJson(
            yield* sendRaw(team, team.linus, news.id, {
              text: "reply",
              parentMessageId: newsMessage.message.id,
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.include(refused.message, "Join this channel");
          // Joining first is checked before the parent: a viewer replying to
          // a reply is still told to join.
          const newsReply = yield* send(team, team.ada, news.id, {
            text: "reply",
            parentMessageId: newsMessage.message.id,
          });
          const refusedDeeper = yield* expectJson(
            yield* sendRaw(team, team.linus, news.id, {
              text: "deeper",
              parentMessageId: newsReply.message.id,
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.include(refusedDeeper.message, "Join this channel");
        }),
      ),
    timeout,
  );

  it.live(
    "in a conversation never counts as its first entry",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.grace.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          const pair = opened.conversation.id;
          const parent = yield* send(team, team.linus, pair, { text: "first" });
          const notesTold = () =>
            team.recordedRooms.told.filter((entry) => entry.command.kind === "NotesRefreshed")
              .length;
          const afterFirst = notesTold();
          const reply = yield* send(team, team.grace, pair, {
            text: "reply",
            parentMessageId: parent.message.id,
          });
          assert.strictEqual(reply.message.sequence, 2);
          assert.strictEqual(notesTold(), afterFirst);
        }),
      ),
    timeout,
  );
});

describe("the thread route", () => {
  it.live(
    "answers pages of replies with the parent, back to the first reply",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.linus, generalId, { text: "parent" });
          const replies: Array<number> = [];
          for (let index = 0; index < 7; index += 1) {
            const sent = yield* send(team, team.ada, generalId, {
              text: `reply ${index}`,
              parentMessageId: parent.message.id,
            });
            replies.push(sent.message.sequence);
            yield* send(team, team.ada, generalId, { text: "between" });
          }
          const path = (before?: number) =>
            threadRepliesPath(team.workspaceId, generalId, parent.message.id, {
              limit: 3,
              ...(before === undefined ? {} : { before }),
            });
          const newest = yield* expectJson(yield* read(team, team.grace, path()), 200, ThreadPage);
          assert.deepStrictEqual(
            newest.replies.map((message) => message.sequence),
            replies.slice(-3),
          );
          assert.strictEqual(newest.latestSequence, 15);
          assert.isTrue(newest.hasMore);
          assert.strictEqual(newest.parent.id, parent.message.id);
          assert.deepStrictEqual(newest.parent.thread?.replyCount, 7);
          const older = yield* expectJson(
            yield* read(team, team.grace, path(newest.replies[0]?.sequence)),
            200,
            ThreadPage,
          );
          assert.deepStrictEqual(
            older.replies.map((message) => message.sequence),
            replies.slice(1, 4),
          );
          const oldest = yield* expectJson(
            yield* read(team, team.grace, path(older.replies[0]?.sequence)),
            200,
            ThreadPage,
          );
          assert.deepStrictEqual(
            oldest.replies.map((message) => message.sequence),
            replies.slice(0, 1),
          );
          assert.isFalse(oldest.hasMore);
        }),
      ),
    timeout,
  );

  it.live(
    "checks sign-in, membership, the channel, the query, then the message, with one 404 body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.linus, generalId, { text: "parent" });
          const reply = yield* send(team, team.linus, generalId, {
            text: "reply",
            parentMessageId: parent.message.id,
          });
          const secret = yield* createChannel(team, team.ada, "secret", "private");
          const secretMessage = yield* send(team, team.ada, secret.id, { text: "secret" });
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.grace.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          yield* send(team, team.linus, opened.conversation.id, { text: "hello" });
          // Adding Ada writes a history line in the original at sequence 2.
          yield* expectJson(
            yield* team.fetch(
              conversationPeoplePath(team.workspaceId, opened.conversation.id),
              jsonRequest("POST", team.linus.token, {
                userIds: [team.ada.user.id],
                history: "none",
              }),
            ),
            200,
            OpenedConversation,
          );
          const feed = yield* expectJson(
            yield* read(
              team,
              team.linus,
              messagesAfterPath(team.workspaceId, opened.conversation.id, { after: 1 }),
            ),
            200,
            MessagePage,
          );
          const line = feed.messages[0];
          assert.isNotNull(line?.event);

          const notFound: Array<readonly [string, string]> = [
            [generalId, reply.message.id],
            [generalId, secretMessage.message.id],
            [generalId, crypto.randomUUID()],
            [generalId, "not-a-uuid"],
            [opened.conversation.id, line?.id ?? ""],
          ];
          const bodies = new Set<string>();
          for (const [channelId, messageId] of notFound) {
            const response = yield* read(
              team,
              team.linus,
              threadRepliesPath(team.workspaceId, channelId, messageId),
            );
            assert.strictEqual(response.status, 404, messageId);
            bodies.add(yield* bodyText(response));
          }
          assert.strictEqual(bodies.size, 1);
          yield* expectJson(
            yield* read(team, team.linus, threadRepliesPath(team.workspaceId, generalId, "x")),
            404,
            MessageNotFound,
          );

          // The channel check comes first: Linus is not in #secret, Mary not in general.
          for (const [session, channelId] of [
            [team.linus, secret.id],
            [team.mary, generalId],
          ] as const) {
            yield* expectJson(
              yield* read(
                team,
                session,
                `${threadRepliesPath(team.workspaceId, channelId, "not-a-uuid")}?after=1`,
              ),
              404,
              ChannelNotFound,
            );
          }
          yield* expectJson(
            yield* read(
              team,
              team.eve,
              threadRepliesPath(team.workspaceId, generalId, parent.message.id),
            ),
            404,
            WorkspaceNotFound,
          );
          // Then the query, before the message.
          const path = threadRepliesPath(team.workspaceId, generalId, "not-a-uuid");
          const invalid = new Set<string>();
          for (const query of [
            "after=1",
            "limit=0",
            "limit=101",
            "before=0",
            "before=1&before=2",
            "x=1",
          ]) {
            const response = yield* read(team, team.linus, `${path}?${query}`);
            assert.strictEqual(response.status, 400, query);
            invalid.add(yield* bodyText(response));
          }
          assert.strictEqual(invalid.size, 1);
          // Only GET, and nothing deeper.
          const replies = threadRepliesPath(team.workspaceId, generalId, parent.message.id);
          for (const [method, otherPath] of [
            ["POST", replies],
            ["GET", `${replies}/extra`],
            ["GET", `${channelMessagesPath(team.workspaceId, generalId)}/${parent.message.id}`],
            [
              "GET",
              `${channelMessagesPath(team.workspaceId, generalId)}/${parent.message.id}/other`,
            ],
          ] as const) {
            const response = yield* team.fetch(otherPath, {
              method,
              headers: { ...bearer(team.linus.token), "content-type": "application/json" },
              ...(method === "GET" ? {} : { body: "{}" }),
            });
            assert.strictEqual(response.status, 404, `${method} ${otherPath}`);
          }
        }),
      ),
    timeout,
  );
});
