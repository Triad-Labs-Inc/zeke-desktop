import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  ChannelNotFound,
  channelMessagesPath,
  ChannelSequences,
  channelSequencesPath,
  conversationPeoplePath,
  conversationsPath,
  editRefusals,
  InvalidWorkspaceRequest,
  joinChannelPath,
  leaveChannelPath,
  MessageChanges,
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
  Workspace,
  workspaceMemberPath,
  WorkspaceNotFound,
  workspacesPath,
} from "@zeke/shared";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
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
 * Editing a message through the routes, against the real local Postgres
 * with real Better Auth sessions (see `testRoutes.ts`). The team: Ada owns
 * it, Grace is an admin, Linus a member (the three of them in general),
 * Mary a guest, and Eve is outside it.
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

/** `PATCH` the message with `body` as `session`: the raw response. */
const patch = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  body: unknown,
) =>
  team.fetch(
    messagePath(team.workspaceId, channelId, messageId),
    jsonRequest("PATCH", session.token, body),
  );

const edit = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  text: string,
  /** The edit request's id, the same for its retries; none when left out. */
  editId?: string,
) =>
  Effect.flatMap(
    patch(team, session, channelId, messageId, editId === undefined ? { text } : { text, editId }),
    (response) => expectJson(response, 200, MessageEdited),
  );

const read = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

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

const sequencesOf = (team: Team, session: TestSession, channelId: string) =>
  Effect.gen(function* () {
    const answer = yield* expectJson(
      yield* read(team, session, channelSequencesPath(team.workspaceId)),
      200,
      ChannelSequences,
    );
    return answer.channels.find((channel) => channel.channelId === channelId);
  });

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("editing a message", () => {
  it.live(
    "saves exactly the text sent, answers the message, tells the room, and catches up by change",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.linus, generalId, "helo");
          const second = yield* send(team, team.linus, generalId, "second");
          takeTold(team);
          const text = "  **hello**, again \n";
          const editId = crypto.randomUUID();
          const edited = yield* edit(team, team.linus, generalId, sent.message.id, text, editId);
          assert.strictEqual(edited.message.text, text);
          assert.strictEqual(edited.message.change, 1);
          assert.isNotNull(edited.message.editedAt);
          assert.deepStrictEqual(
            { ...edited.message, text: "", editedAt: null, change: null },
            { ...sent.message, text: "", editedAt: null, change: null },
          );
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
              reacted: null,
            },
          ]);
          // The same text with no id, or another id, changes nothing and
          // tells nothing: a request repeated at will costs the apps nothing.
          for (const other of [undefined, crypto.randomUUID()]) {
            const repeated = yield* edit(team, team.linus, generalId, sent.message.id, text, other);
            assert.strictEqual(repeated.message.change, 1);
            assert.deepStrictEqual(takeTold(team), []);
          }
          // The same request again (a retry after a lost answer) changes
          // nothing, and tells the same change again, in case its notice was
          // lost too.
          const same = yield* edit(team, team.linus, generalId, sent.message.id, text, editId);
          assert.strictEqual(same.message.change, 1);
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
              reacted: null,
            },
          ]);
          // A message never edited, sent its own text, tells nothing.
          yield* edit(team, team.linus, generalId, second.message.id, "second");
          assert.deepStrictEqual(takeTold(team), []);
          yield* edit(team, team.linus, generalId, second.message.id, "2nd");

          // Every read carries it, and the pages the latest change.
          const page = yield* expectJson(
            yield* read(team, team.grace, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            page.messages.map((message) => [message.sequence, message.text, message.change]),
            [
              [1, text, 1],
              [2, "2nd", 2],
            ],
          );
          assert.strictEqual(page.latestSequence, 2);
          assert.strictEqual(page.latestChange, 2);
          assert.strictEqual((yield* sequencesOf(team, team.linus, generalId))?.latestChange, 2);
          const changesPath = (changedAfter: number, limit?: number) =>
            messagesChangedAfterPath(team.workspaceId, generalId, {
              changedAfter,
              ...(limit === undefined ? {} : { limit }),
            });
          const changes = yield* expectJson(
            yield* read(team, team.grace, changesPath(0)),
            200,
            MessageChanges,
          );
          assert.deepStrictEqual(
            changes.messages.map((message) => message.change),
            [1, 2],
          );
          assert.strictEqual(changes.latestChange, 2);
          assert.isFalse(changes.hasMore);
          const first = yield* expectJson(
            yield* read(team, team.grace, changesPath(0, 1)),
            200,
            MessageChanges,
          );
          assert.deepStrictEqual(
            [first.messages.map((message) => message.change), first.hasMore],
            [[1], true],
          );
          // A reply can be edited, and its thread's page carries the change.
          const reply = yield* send(team, team.grace, generalId, "reply", sent.message.id);
          yield* edit(team, team.grace, generalId, reply.message.id, "a reply");
          const thread = yield* expectJson(
            yield* read(
              team,
              team.linus,
              threadRepliesPath(team.workspaceId, generalId, sent.message.id),
            ),
            200,
            ThreadPage,
          );
          assert.strictEqual(thread.replies[0]?.text, "a reply");
          assert.strictEqual(thread.replies[0]?.change, 3);
          assert.strictEqual(thread.latestChange, 3);
          assert.strictEqual(thread.parent.thread?.replyCount, 1);

          // A bad catch-up query is refused.
          for (const query of [
            "changedAfter=-1",
            "changedAfter=1&after=1",
            "changedAfter=1&before=2",
            "changedAfter=1&limit=101",
            "changedAfter=1&limit=0",
            "changedAfter=01",
            "changedAfter=1&changedAfter=2",
          ]) {
            yield* expectJson(
              yield* read(
                team,
                team.linus,
                `${channelMessagesPath(team.workspaceId, generalId)}?${query}`,
              ),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* read(
              team,
              team.linus,
              `${threadRepliesPath(team.workspaceId, generalId, sent.message.id)}?changedAfter=0`,
            ),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is refused to everyone but the author, with one 404 for a message not of this channel",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, "Ada's");
          takeTold(team);
          // Not the author, whatever the role.
          for (const session of [team.linus, team.grace]) {
            const refused = yield* expectJson(
              yield* patch(team, session, generalId, sent.message.id, { text: "mine now" }),
              403,
              WorkspaceActionNotAllowed,
            );
            assert.strictEqual(refused.message, editRefusals.notAuthor);
          }
          const linusMessage = yield* send(team, team.linus, generalId, "Linus's");
          const ownerRefused = yield* expectJson(
            yield* patch(team, team.ada, generalId, linusMessage.message.id, { text: "owned" }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(ownerRefused.message, editRefusals.notAuthor);

          // A message not of this channel: one body, byte for byte, the
          // same as a reply's missing parent.
          const news = yield* createChannel(team, team.ada, "news", "public");
          const inNews = yield* send(team, team.ada, news.id, "news");
          const missingParent = yield* team.fetch(
            channelMessagesPath(team.workspaceId, generalId),
            jsonRequest("POST", team.ada.token, {
              clientMessageId: crypto.randomUUID(),
              text: "reply",
              parentMessageId: crypto.randomUUID(),
            }),
          );
          const notFoundBody = yield* bodyText(missingParent.clone());
          yield* expectJson(missingParent, 404, MessageNotFound);
          // Eve's own workspace and message.
          const eves = yield* expectJson(
            yield* team.fetch(
              workspacesPath,
              jsonRequest("POST", team.eve.token, { name: "Eve's" }),
            ),
            200,
            Workspace,
          );
          const evesGeneral = yield* expectJson(
            yield* read(team, team.eve, workspaceChannelsPath(eves.id)),
            200,
            ChannelList,
          );
          const evesMessage = yield* expectJson(
            yield* team.fetch(
              channelMessagesPath(eves.id, evesGeneral.channels[0]?.id ?? ""),
              jsonRequest("POST", team.eve.token, {
                clientMessageId: crypto.randomUUID(),
                text: "far",
              }),
            ),
            200,
            MessageSent,
          );
          for (const messageId of [
            inNews.message.id,
            evesMessage.message.id,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            const response = yield* patch(team, team.ada, generalId, messageId, { text: "x" });
            assert.strictEqual(response.status, 404, messageId);
            assert.strictEqual(yield* bodyText(response), notFoundBody, messageId);
          }

          // Out of the public channel: the author joins first; someone
          // who only views it is not the author.
          yield* team.fetch(leaveChannelPath(team.workspaceId, news.id), {
            method: "POST",
            headers: jsonHeaders(team.ada.token),
          });
          const joinFirst = yield* expectJson(
            yield* patch(team, team.ada, news.id, inNews.message.id, { text: "x" }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(joinFirst.message, "Join this channel before you post in it.");
          const viewer = yield* expectJson(
            yield* patch(team, team.linus, news.id, inNews.message.id, { text: "x" }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(viewer.message, editRefusals.notAuthor);

          // Mary, a guest not in general, gets the channel's 404, even with a bad body.
          for (const body of [{ text: "x" }, { text: "" }, {}]) {
            yield* expectJson(
              yield* patch(team, team.mary, generalId, sent.message.id, body),
              404,
              ChannelNotFound,
            );
          }
          // Eve, a guest whose access ended, and a member removed since get
          // the workspaces' 404.
          const expired = yield* team.signIn("Expired");
          yield* team.add(expired, "guest", new Date(Date.now() - 60_000));
          for (const session of [team.eve, expired]) {
            yield* expectJson(
              yield* patch(team, session, generalId, sent.message.id, { text: "x" }),
              404,
              WorkspaceNotFound,
            );
          }
          yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          yield* expectJson(
            yield* patch(team, team.linus, generalId, linusMessage.message.id, { text: "x" }),
            404,
            WorkspaceNotFound,
          );

          // The text is checked as a send's.
          for (const body of [
            { text: "" },
            { text: "   \n" },
            { text: "a".repeat(10_001) },
            { text: "a\u0000" },
            { message: "hi" },
          ]) {
            yield* expectJson(
              yield* patch(team, team.ada, generalId, sent.message.id, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // Without the JSON content type.
          const plain = yield* team.fetch(
            messagePath(team.workspaceId, generalId, sent.message.id),
            {
              method: "PATCH",
              headers: bearer(team.ada.token),
              body: JSON.stringify({ text: "x" }),
            },
          );
          assert.notStrictEqual(plain.status, 200);

          // Nothing was written by any of it, and the room heard nothing.
          const page = yield* expectJson(
            yield* read(team, team.ada, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            page.messages.map((message) => [message.text, message.change ?? null]),
            [
              ["Ada's", null],
              ["Linus's", null],
            ],
          );
          assert.strictEqual(page.latestChange, 0);
          assert.deepStrictEqual(
            takeTold(team).filter((command) => command.kind === "MessagesChanged"),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a conversation's history line",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { userIds: [team.linus.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          const added = yield* expectJson(
            yield* team.fetch(
              conversationPeoplePath(team.workspaceId, opened.conversation.id),
              jsonRequest("POST", team.ada.token, {
                userIds: [team.grace.user.id],
                history: "none",
              }),
            ),
            200,
            OpenedConversation,
          );
          const page = yield* expectJson(
            yield* read(
              team,
              team.ada,
              messagesBeforePath(team.workspaceId, added.conversation.id),
            ),
            200,
            MessagePage,
          );
          const line = page.messages.find((message) => message.event !== null);
          assert.isDefined(line);
          const refused = yield* expectJson(
            yield* patch(team, team.ada, added.conversation.id, line?.id ?? "", { text: "x" }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(refused.message, editRefusals.notText);
        }),
      ),
    timeout,
  );
});

describe("the mentions of an edit", () => {
  it.live(
    "tells the room who it newly mentions and whether it took a mention away, and counts it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* send(team, team.ada, generalId, personToken(team.linus.user.id));
          takeTold(team);
          assert.strictEqual((yield* sequencesOf(team, team.grace, generalId))?.mentionCount, 0);
          const added = yield* edit(
            team,
            team.ada,
            generalId,
            sent.message.id,
            `${personToken(team.linus.user.id)} ${personToken(team.grace.user.id)}`,
          );
          assert.deepStrictEqual(
            added.message.mentions?.people.map((person) => person.name),
            ["Linus", "Grace"],
          );
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "MessagesChanged",
              channelId: generalId,
              change: 1,
              isPublic: true,
              mentioned: {
                messageId: sent.message.id,
                sequence: 1,
                authorUserId: team.ada.user.id,
                inMainList: true,
                mentions: { userIds: [team.grace.user.id], channel: false, here: false },
              },
              mentionsRemoved: false,
              countsChanged: false,
              deletedSequence: null,
              reacted: null,
            },
          ]);
          assert.strictEqual((yield* sequencesOf(team, team.grace, generalId))?.mentionCount, 1);
          // Taken away.
          yield* edit(team, team.ada, generalId, sent.message.id, personToken(team.grace.user.id));
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "MessagesChanged",
              channelId: generalId,
              change: 2,
              isPublic: true,
              mentioned: null,
              mentionsRemoved: true,
              countsChanged: false,
              deletedSequence: null,
              reacted: null,
            },
          ]);
          assert.strictEqual((yield* sequencesOf(team, team.linus, generalId))?.mentionCount, 0);
          assert.strictEqual((yield* sequencesOf(team, team.grace, generalId))?.mentionCount, 1);

          // <!here> asks the room who is online, as a send does; Grace keeps her row.
          team.recordedRooms.online.push(team.linus.user.id, team.grace.user.id);
          yield* edit(
            team,
            team.ada,
            generalId,
            sent.message.id,
            `${personToken(team.grace.user.id)} ${hereToken}`,
          );
          assert.deepStrictEqual(team.recordedRooms.onlineAsks, [team.workspaceId]);
          const [told] = takeTold(team);
          assert.deepStrictEqual(
            told?.kind === "MessagesChanged" ? told.mentioned?.mentions : null,
            {
              userIds: [],
              channel: false,
              here: true,
            },
          );
          assert.strictEqual((yield* sequencesOf(team, team.linus, generalId))?.mentionCount, 1);
          // A read says which edit added the reader's row: Linus's this one (3), Grace's the first (1).
          const mentionChangeFor = (session: TestSession) =>
            Effect.map(
              Effect.flatMap(
                read(team, session, messagesBeforePath(team.workspaceId, generalId)),
                (response) => expectJson(response, 200, MessagePage),
              ),
              (page) => page.messages.find((message) => message.id === sent.message.id),
            );
          const linusRead = yield* mentionChangeFor(team.linus);
          assert.isTrue(linusRead?.mentionsReader);
          assert.strictEqual(linusRead?.mentionChange, 3);
          assert.strictEqual((yield* mentionChangeFor(team.grace))?.mentionChange, 1);
          assert.isNull((yield* mentionChangeFor(team.ada))?.mentionChange);
          // @channel without <!here> asks nobody.
          yield* edit(team, team.ada, generalId, sent.message.id, channelToken);
          assert.deepStrictEqual(team.recordedRooms.onlineAsks, [team.workspaceId]);
        }),
      ),
    timeout,
  );

  it.live(
    "tells a retried edit's mention again, with the facts of its first telling, even after the author left",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const news = yield* createChannel(team, team.ada, "news", "public");
          for (const session of [team.linus, team.grace]) {
            yield* team.fetch(joinChannelPath(team.workspaceId, news.id), {
              method: "POST",
              headers: jsonHeaders(session.token),
            });
          }
          /** The edits' notices the routes told since the last call (joins and leaves tell too). */
          const takeChanged = () =>
            takeTold(team).filter((command) => command.kind === "MessagesChanged");
          const sent = yield* send(team, team.ada, news.id, "hello");
          const text = `hello ${personToken(team.grace.user.id)}`;
          const editId = crypto.randomUUID();
          yield* edit(team, team.ada, news.id, sent.message.id, text, editId);
          const [first] = takeChanged();
          assert.strictEqual(first?.kind, "MessagesChanged");
          assert.deepStrictEqual(
            first?.kind === "MessagesChanged" ? first.mentioned?.mentions : null,
            { userIds: [team.grace.user.id], channel: false, here: false },
          );
          // The answer and the notice were lost; Ada left before her app tried again.
          yield* team.fetch(leaveChannelPath(team.workspaceId, news.id), {
            method: "POST",
            headers: jsonHeaders(team.ada.token),
          });
          const retried = yield* edit(team, team.ada, news.id, sent.message.id, text, editId);
          assert.strictEqual(retried.message.change, 1);
          assert.deepStrictEqual(takeChanged(), [first]);
          // A new text is a new edit, which she may no longer make.
          const refused = yield* patch(team, team.ada, news.id, sent.message.id, { text: "new" });
          assert.strictEqual(refused.status, 403);
          assert.deepStrictEqual(takeChanged(), []);
        }),
      ),
    timeout,
  );
});
