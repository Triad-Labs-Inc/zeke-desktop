import { assert, describe, it } from "@effect/vitest";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addConversationPeople,
  createChannel,
  createWorkspace,
  Database,
  EditedMessageNotFound,
  editMessage,
  findChannelAccess,
  findWorkspaceMember,
  leaveChannel,
  listChannelSequences,
  listChannelsOf,
  listMessagesAfter,
  listMessagesBefore,
  listMessagesChangedAfter,
  listThreadReplies,
  markChannelRead,
  MessageNotEditable,
  sendMessage,
  startConversation,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { changedAfterQuery, channelSequencesQuery } from "../src/messages.ts";
import { messageMentions, threadReads, type WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  analyzeMessagesForTests,
  insertMessagesForTests,
} from "../src/testing.ts";
import {
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Editing a message against the real local Postgres: who may, what the
 * edit writes and keeps, the change numbers and what reads carry of them,
 * the rows changed after a number with their plan, and the mention rows an
 * edit adds and takes away.
 */

/** Who has a `message_mentions` row for `messageId`, sorted. */
const rowsOf = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ userId: messageMentions.userId })
      .from(messageMentions)
      .where(eq(messageMentions.messageId, messageId));
    return rows.map((row) => row.userId).toSorted();
  });

/** Each `message_mentions` row of `messageId` with the change that added it, by person. */
const changesOf = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ userId: messageMentions.userId, change: messageMentions.change })
      .from(messageMentions)
      .where(eq(messageMentions.messageId, messageId));
    return new Map(rows.map((row) => [row.userId, row.change]));
  });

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
      sendMessage(access, {
        clientMessageId: crypto.randomUUID(),
        text,
        reply,
        onlineUserIds: [],
      }),
    );
  const edit = (
    userId: string,
    channelId: string,
    messageId: string,
    text: string,
    onlineUserIds: ReadonlyArray<string> = [],
    editId?: string,
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      editMessage(access, { messageId, text, onlineUserIds, editId }),
    );
  const mentionCountOf = (userId: string, channelId: string) =>
    Effect.gen(function* () {
      const list = yield* listChannelSequences(yield* memberOf(userId));
      return list.find((entry) => entry.channelId === channelId)?.mentionCount;
    });
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    ada,
    linus,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    edit,
    mentionCountOf,
  };
});

describe("editing a message", () => {
  it.live(
    "replaces the text and keeps the rest, numbering each change in its channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.send(team.ada, team.generalId, "frist");
          const second = yield* team.send(team.ada, team.generalId, "second");
          const edited = yield* team.edit(team.ada, team.generalId, first.message.id, "first");
          assert.isTrue(edited.changed);
          assert.strictEqual(edited.message.text, "first");
          assert.strictEqual(edited.message.change, 1);
          assert.instanceOf(edited.message.editedAt, Date);
          assert.deepStrictEqual(
            { ...edited.message, text: "", editedAt: null, change: null },
            { ...first.message, text: "" },
          );
          // The same text again changes nothing, and takes no number.
          const same = yield* team.edit(team.ada, team.generalId, first.message.id, "first");
          assert.isFalse(same.changed);
          assert.strictEqual(same.message.change, 1);
          // Each change takes the next number; the same message again too.
          const other = yield* team.edit(team.ada, team.generalId, second.message.id, "2nd");
          const again = yield* team.edit(team.ada, team.generalId, first.message.id, "1st");
          assert.deepStrictEqual([other.message.change, again.message.change], [2, 3]);
          // Another channel counts from 1.
          const quiet = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "quiet",
            visibility: "private",
          });
          const there = yield* team.send(team.ada, quiet.id, "there");
          const thereEdited = yield* team.edit(team.ada, quiet.id, there.message.id, "here");
          assert.strictEqual(thereEdited.message.change, 1);
          // A sequence never moves, and an edit sends nothing new.
          const page = yield* listMessagesBefore(yield* team.accessOf(team.owner, team.generalId), {
            before: undefined,
            limit: 10,
          });
          assert.deepStrictEqual(
            page.messages.map((message) => [message.sequence, message.text, message.change]),
            [
              [1, "1st", 3],
              [2, "2nd", 2],
            ],
          );
          assert.strictEqual(page.latestSequence, 2);
          assert.strictEqual(page.latestChange, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "is only for the author while in the channel, and only for a written message here",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "mine");
          for (const userId of [team.linus, team.admin, team.owner]) {
            assert.instanceOf(
              yield* Effect.flip(team.edit(userId, team.generalId, sent.message.id, "theirs")),
              MessageNotEditable,
            );
          }
          // Another channel's message, another workspace's, none, not a uuid.
          const news = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "news",
            visibility: "public",
          });
          const inNews = yield* team.send(team.ada, news.id, "news");
          const otherTeam = yield* makeTeam;
          const far = yield* otherTeam.send(otherTeam.owner, otherTeam.generalId, "far");
          for (const messageId of [
            inNews.message.id,
            far.message.id,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            assert.instanceOf(
              yield* Effect.flip(team.edit(team.ada, team.generalId, messageId, "x")),
              EditedMessageNotFound,
              messageId,
            );
          }
          // Out of the public channel, the author views it and joins first.
          yield* leaveChannel(yield* team.accessOf(team.ada, news.id));
          assert.instanceOf(
            yield* Effect.flip(team.edit(team.ada, news.id, inNews.message.id, "x")),
            WorkspaceRoleNotAllowed,
          );
          // Someone who only views it is refused as not the author.
          assert.instanceOf(
            yield* Effect.flip(team.edit(team.linus, news.id, inNews.message.id, "x")),
            MessageNotEditable,
          );
          // A history line.
          const owners = yield* team.memberOf(team.owner);
          const pair = yield* startConversation(owners, [team.ada]);
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.owner, pair.conversation.id),
            [team.linus],
            "none",
          );
          const line = (yield* listMessagesBefore(
            yield* team.accessOf(team.owner, added.conversation.id),
            { before: undefined, limit: 10 },
          )).messages.find((message) => message.event !== null);
          assert.isDefined(line);
          assert.instanceOf(
            yield* Effect.flip(team.edit(team.owner, added.conversation.id, line?.id ?? "", "x")),
            MessageNotEditable,
          );
          // Nothing was written by any of it.
          const read = yield* listMessagesBefore(yield* team.accessOf(team.ada, team.generalId), {
            before: undefined,
            limit: 10,
          });
          assert.deepStrictEqual(
            read.messages.map((message) => [message.text, message.change]),
            [["mine", null]],
          );
          assert.strictEqual(read.latestChange, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "edits a reply without touching its thread's summary",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const reply = yield* team.send(team.ada, team.generalId, "reply", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          const access = yield* team.accessOf(team.owner, team.generalId);
          const before = yield* listThreadReplies(access, {
            parentMessageId: parent.message.id,
            before: undefined,
            limit: 10,
          });
          const edited = yield* team.edit(team.ada, team.generalId, reply.message.id, "replied");
          assert.strictEqual(edited.message.reply?.parentMessageId, parent.message.id);
          const after = yield* listThreadReplies(access, {
            parentMessageId: parent.message.id,
            before: undefined,
            limit: 10,
          });
          assert.deepStrictEqual(after.parent.thread, before.parent.thread);
          assert.strictEqual(after.replies[0]?.text, "replied");
          assert.strictEqual(before.latestChange, 0);
          assert.strictEqual(after.latestChange, 1);
          // The parent can be edited too, and keeps its summary.
          const parentEdited = yield* team.edit(
            team.owner,
            team.generalId,
            parent.message.id,
            "the parent",
          );
          assert.deepStrictEqual(parentEdited.message.thread, before.parent.thread);
        }),
      ),
    timeout,
  );

  it.live(
    "takes distinct, increasing numbers for edits racing, and keeps the later text",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "start");
          const results = yield* Effect.all(
            Array.from({ length: 6 }, (_, index) =>
              team.edit(team.ada, team.generalId, sent.message.id, `edit ${index}`),
            ),
            { concurrency: "unbounded" },
          );
          const changes = results
            .map((result) => result.message.change ?? 0)
            .toSorted((left, right) => left - right);
          assert.deepStrictEqual(changes, [1, 2, 3, 4, 5, 6]);
          const last = results.find((result) => result.message.change === 6);
          const page = yield* listMessagesBefore(yield* team.accessOf(team.ada, team.generalId), {
            before: undefined,
            limit: 1,
          });
          assert.strictEqual(page.messages[0]?.text, last?.message.text);
          assert.strictEqual(page.messages[0]?.change, 6);
        }),
      ),
    timeout,
  );
});

describe("a retried edit", () => {
  it.live(
    "is answered for the author even after they left, and refused for anyone else as before",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "news",
            visibility: "public",
          });
          const sent = yield* team.send(team.ada, news.id, "frist");
          const edited = yield* team.edit(team.ada, news.id, sent.message.id, "first");
          // The answer was lost, and Ada left before her app tried again.
          yield* leaveChannel(yield* team.accessOf(team.ada, news.id));
          const retried = yield* team.edit(team.ada, news.id, sent.message.id, "first");
          assert.isFalse(retried.changed);
          assert.strictEqual(retried.message.change, edited.message.change);
          assert.strictEqual(retried.message.text, "first");
          // Another text is a new edit: she may no longer make one.
          assert.instanceOf(
            yield* Effect.flip(team.edit(team.ada, news.id, sent.message.id, "1st")),
            WorkspaceRoleNotAllowed,
          );
          // Someone else sending the very text learns nothing more: not the author.
          assert.instanceOf(
            yield* Effect.flip(team.edit(team.linus, news.id, sent.message.id, "first")),
            MessageNotEditable,
          );
          assert.instanceOf(
            yield* Effect.flip(team.edit(team.ada, news.id, crypto.randomUUID(), "first")),
            EditedMessageNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "tells a same text again only for the edit that last changed it, recognised by its id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.owner, team.generalId, "hello");
          const text = `hello ${personToken(team.ada)}`;
          const editId = crypto.randomUUID();
          const edited = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            text,
            [],
            editId,
          );
          assert.isTrue(edited.changed);
          assert.isTrue(edited.tellsRoom);
          // The same request again: answered, and told again.
          const retried = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            text,
            [],
            editId,
          );
          assert.isFalse(retried.changed);
          assert.isTrue(retried.tellsRoom);
          assert.deepStrictEqual(retried.mentionRows?.userIds, [team.ada]);
          // The same text with no id, or another id: answered, told nothing.
          for (const other of [undefined, crypto.randomUUID()]) {
            const repeated = yield* team.edit(
              team.owner,
              team.generalId,
              sent.message.id,
              text,
              [],
              other,
            );
            assert.isFalse(repeated.changed);
            assert.isFalse(repeated.tellsRoom);
            assert.isNull(repeated.mentionRows);
            assert.strictEqual(repeated.message.change, edited.message.change);
            assert.strictEqual(repeated.message.text, text);
          }
          // An edit with no id keeps none: no same text is told again.
          const noId = yield* team.edit(team.owner, team.generalId, sent.message.id, "plain");
          assert.isTrue(noId.tellsRoom);
          const noIdAgain = yield* team.edit(team.owner, team.generalId, sent.message.id, "plain");
          assert.isFalse(noIdAgain.tellsRoom);
          // The old id no longer names the edit that last changed the text.
          const backToOld = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            "plain",
            [],
            editId,
          );
          assert.isFalse(backToOld.tellsRoom);
        }),
      ),
    timeout,
  );

  it.live(
    "carries who the message's latest change newly mentioned, read back from its rows",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.owner, team.generalId, personToken(team.ada));
          // Never edited: a same text has no change to tell.
          const unedited = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            personToken(team.ada),
          );
          assert.isNull(unedited.message.change);
          assert.isNull(unedited.mentionRows);
          // Linus newly named, with @channel new to the text: what the first telling said.
          const text = `${personToken(team.ada)} ${personToken(team.linus)} ${channelToken}`;
          const firstId = crypto.randomUUID();
          const edit = (messageId: string, newText: string, editId: string) =>
            team.edit(team.owner, team.generalId, messageId, newText, [], editId);
          const first = yield* edit(sent.message.id, text, firstId);
          assert.isTrue(first.tellsRoom);
          assert.deepStrictEqual(first.mentionRows, {
            userIds: [team.linus],
            channel: true,
            here: false,
          });
          const retried = yield* edit(sent.message.id, text, firstId);
          assert.isFalse(retried.changed);
          assert.isTrue(retried.tellsRoom);
          assert.deepStrictEqual(retried.mentionRows, first.mentionRows);
          assert.isFalse(retried.mentionsRemoved);
          // Edited away and back: the latest change, which reached nobody new.
          yield* edit(sent.message.id, "nobody", crypto.randomUUID());
          const backId = crypto.randomUUID();
          const back = yield* edit(sent.message.id, text, backId);
          const backAgain = yield* edit(sent.message.id, text, backId);
          assert.deepStrictEqual(backAgain.message.change, back.message.change);
          assert.deepStrictEqual(backAgain.mentionRows, back.mentionRows);
          // A change that newly mentioned nobody tells no one again.
          const plain = yield* team.send(team.owner, team.generalId, "plain");
          const plainId = crypto.randomUUID();
          yield* edit(plain.message.id, "plainer", plainId);
          const plainAgain = yield* edit(plain.message.id, "plainer", plainId);
          assert.isTrue(plainAgain.tellsRoom);
          assert.isNull(plainAgain.mentionRows);
          assert.isNotNull(plainAgain.message.change);
        }),
      ),
    timeout,
  );
});

describe("the mentions of an edited message", () => {
  it.live(
    "adds a row only for someone newly named and takes away the row of someone no longer named",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const grace = yield* team.add("Grace");
          const sent = yield* team.send(team.owner, team.generalId, personToken(team.ada));
          assert.deepStrictEqual(yield* rowsOf(sent.message.id), [team.ada]);
          // Ada stays named, Linus is new: only Linus is told.
          const added = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            `${personToken(team.ada)} ${personToken(team.linus)}`,
          );
          assert.deepStrictEqual(added.mentionRows, {
            userIds: [team.linus],
            channel: false,
            here: false,
          });
          assert.isFalse(added.mentionsRemoved);
          assert.deepStrictEqual(yield* rowsOf(sent.message.id), [team.ada, team.linus].toSorted());
          assert.deepStrictEqual(
            added.message.mentions?.people.map((person) => person.userId),
            [team.ada, team.linus],
          );
          // Ada is taken out, Grace put in: Ada's count drops.
          assert.strictEqual(yield* team.mentionCountOf(team.ada, team.generalId), 1);
          const swapped = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            `${personToken(team.linus)} ${personToken(grace)}`,
          );
          assert.deepStrictEqual(swapped.mentionRows?.userIds, [grace]);
          assert.isTrue(swapped.mentionsRemoved);
          assert.deepStrictEqual(yield* rowsOf(sent.message.id), [team.linus, grace].toSorted());
          assert.strictEqual(yield* team.mentionCountOf(team.ada, team.generalId), 0);
          // Kept: nothing added, nothing removed.
          const kept = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            `hi ${personToken(team.linus)} ${personToken(grace)}`,
          );
          assert.isNull(kept.mentionRows);
          assert.isFalse(kept.mentionsRemoved);
          // All gone.
          const none = yield* team.edit(team.owner, team.generalId, sent.message.id, "nobody");
          assert.isNull(none.message.mentions);
          assert.isTrue(none.mentionsRemoved);
          assert.deepStrictEqual(yield* rowsOf(sent.message.id), []);
          // The author never gets a row.
          const self = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            personToken(team.owner),
          );
          assert.isNull(self.mentionRows);
          assert.deepStrictEqual(yield* rowsOf(sent.message.id), []);
        }),
      ),
    timeout,
  );

  it.live(
    "counts a broadcast new to the text for those without a row, and a kept one for nobody new",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.owner, team.generalId, personToken(team.ada));
          // @channel added: everyone but Ada (who has a row) and the author.
          const channel = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            `${personToken(team.ada)} ${channelToken}`,
          );
          assert.deepStrictEqual(channel.mentionRows, { userIds: [], channel: true, here: false });
          assert.deepStrictEqual(
            yield* rowsOf(sent.message.id),
            [team.admin, team.ada, team.linus].toSorted(),
          );
          // Ada's name taken out while @channel stays: she keeps her row.
          const kept = yield* team.edit(team.owner, team.generalId, sent.message.id, channelToken);
          assert.isNull(kept.mentionRows);
          assert.isFalse(kept.mentionsRemoved);
          assert.strictEqual((yield* rowsOf(sent.message.id)).length, 3);
          // @channel becomes @here: only those online now keep theirs.
          const here = yield* team.edit(team.owner, team.generalId, sent.message.id, hereToken, [
            team.linus,
          ]);
          assert.isNull(here.mentionRows);
          assert.isTrue(here.mentionsRemoved);
          assert.deepStrictEqual(yield* rowsOf(sent.message.id), [team.linus]);
          // @here kept, with someone else online now: nobody new.
          const hereKept = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            `${hereToken} again`,
            [team.ada],
          );
          assert.isNull(hereKept.mentionRows);
          assert.deepStrictEqual(yield* rowsOf(sent.message.id), [team.linus]);
          // @here new to a text counts for those online now.
          const plain = yield* team.send(team.owner, team.generalId, "plain");
          const hereNew = yield* team.edit(
            team.owner,
            team.generalId,
            plain.message.id,
            hereToken,
            [team.ada, team.owner],
          );
          assert.deepStrictEqual(hereNew.mentionRows, { userIds: [], channel: false, here: true });
          assert.deepStrictEqual(yield* rowsOf(plain.message.id), [team.ada]);
          // With nobody known online, @here counts for nobody.
          const quiet = yield* team.send(team.owner, team.generalId, "quiet");
          const hereNobody = yield* team.edit(
            team.owner,
            team.generalId,
            quiet.message.id,
            hereToken,
          );
          assert.isNull(hereNobody.mentionRows);
          // A conversation never counts broadcasts.
          const pair = yield* startConversation(yield* team.memberOf(team.owner), [team.ada]);
          const inPair = yield* team.send(team.owner, pair.conversation.id, "hi");
          const pairEdited = yield* team.edit(
            team.owner,
            pair.conversation.id,
            inPair.message.id,
            channelToken,
          );
          assert.isNull(pairEdited.mentionRows);
          assert.isNull(pairEdited.message.mentions);
        }),
      ),
    timeout,
  );

  it.live(
    "stamps each row an edit adds with its change, and keeps the change of a row kept",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const readAs = (userId: string, messageId: string) =>
            Effect.gen(function* () {
              const page = yield* listMessagesAfter(yield* team.accessOf(userId, team.generalId), {
                after: 0,
                limit: 50,
              });
              return page.messages.find((message) => message.id === messageId);
            });
          // Ada named at the send: her row has no change.
          const sent = yield* team.send(team.owner, team.generalId, personToken(team.ada));
          assert.isNull((yield* changesOf(sent.message.id)).get(team.ada));
          assert.isNull((yield* readAs(team.ada, sent.message.id))?.mentionChange);
          // @channel added: Ada keeps her row and its null; the others get the edit's change.
          const channel = yield* team.edit(
            team.owner,
            team.generalId,
            sent.message.id,
            `${personToken(team.ada)} ${channelToken}`,
          );
          const change = channel.message.change;
          assert.isNotNull(change);
          const rows = yield* changesOf(sent.message.id);
          assert.isNull(rows.get(team.ada));
          assert.strictEqual(rows.get(team.linus), change);
          assert.strictEqual(rows.get(team.admin), change);
          const adaRead = yield* readAs(team.ada, sent.message.id);
          assert.isTrue(adaRead?.mentionsReader);
          assert.isNull(adaRead?.mentionChange);
          const linusRead = yield* readAs(team.linus, sent.message.id);
          assert.isTrue(linusRead?.mentionsReader);
          assert.strictEqual(linusRead?.mentionChange, change);
          // Someone not mentioned reads no change.
          assert.isNull((yield* readAs(team.owner, sent.message.id))?.mentionChange);

          // An earlier @here, then @channel: those online then keep their row and its change.
          const plain = yield* team.send(team.owner, team.generalId, "plain");
          const here = yield* team.edit(team.owner, team.generalId, plain.message.id, hereToken, [
            team.ada,
          ]);
          const hereChange = here.message.change;
          const both = yield* team.edit(
            team.owner,
            team.generalId,
            plain.message.id,
            `${hereToken} ${channelToken}`,
          );
          assert.notStrictEqual(both.message.change, hereChange);
          const bothRows = yield* changesOf(plain.message.id);
          assert.strictEqual(bothRows.get(team.ada), hereChange);
          assert.strictEqual(bothRows.get(team.linus), both.message.change);
        }),
      ),
    timeout,
  );

  it.live(
    "drops the mention count when the edit takes a mention away, past or before the read position",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.send(team.owner, team.generalId, personToken(team.ada));
          yield* team.send(team.owner, team.generalId, personToken(team.ada));
          assert.strictEqual(yield* team.mentionCountOf(team.ada, team.generalId), 2);
          yield* team.edit(team.owner, team.generalId, first.message.id, "never mind");
          assert.strictEqual(yield* team.mentionCountOf(team.ada, team.generalId), 1);
          // A mention added to a message already read past counts for no badge.
          yield* markChannelRead(yield* team.accessOf(team.linus, team.generalId), 2);
          const late = yield* team.edit(
            team.owner,
            team.generalId,
            first.message.id,
            personToken(team.linus),
          );
          assert.deepStrictEqual(late.mentionRows?.userIds, [team.linus]);
          assert.strictEqual(yield* team.mentionCountOf(team.linus, team.generalId), 0);
          // The reader sees it mentions them.
          const page = yield* listMessagesBefore(yield* team.accessOf(team.linus, team.generalId), {
            before: undefined,
            limit: 10,
          });
          assert.isTrue(page.messages[0]?.mentionsReader);
        }),
      ),
    timeout,
  );

  it.live(
    "makes someone a reply newly names follow its thread, and moves nobody's seen position",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const reply = yield* team.send(team.admin, team.generalId, "reply", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          // Linus follows already, having replied: his seen position is his reply.
          const linusReply = yield* team.send(team.linus, team.generalId, "me too", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          const seenOf = (userId: string) =>
            Effect.gen(function* () {
              const drizzle = drizzleOf(yield* Database);
              const rows = yield* drizzle
                .select({ seen: threadReads.lastSeenSequence, userId: threadReads.userId })
                .from(threadReads)
                .where(eq(threadReads.parentMessageId, parent.message.id));
              return rows.find((row) => row.userId === userId)?.seen;
            });
          assert.isUndefined(yield* seenOf(team.ada));
          yield* team.edit(
            team.admin,
            team.generalId,
            reply.message.id,
            `${personToken(team.ada)} ${personToken(team.linus)} ${channelToken}`,
          );
          assert.strictEqual(yield* seenOf(team.ada), 0);
          assert.strictEqual(yield* seenOf(team.linus), linusReply.message.sequence);
          // The author's own row is untouched; the thread shows New to Ada.
          assert.strictEqual(yield* seenOf(team.admin), reply.message.sequence);
          const page = yield* listMessagesBefore(yield* team.accessOf(team.ada, team.generalId), {
            before: undefined,
            limit: 10,
          });
          const summary = page.messages.find((message) => message.id === parent.message.id)?.thread;
          assert.isTrue(summary?.following);
          assert.strictEqual(summary?.lastSeenSequence, 0);
          // A plain reply's @channel counted for nobody.
          assert.deepStrictEqual(
            yield* rowsOf(reply.message.id),
            [team.ada, team.linus].toSorted(),
          );
        }),
      ),
    timeout,
  );
});

describe("the messages changed after a number", () => {
  it.live(
    "reads them in change order, bounded, with the latest change read first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.owner, team.generalId);
          assert.deepStrictEqual(
            yield* listMessagesChangedAfter(access, { changedAfter: 0, limit: 10 }),
            { messages: [], latestChange: 0, hasMore: false },
          );
          const sent = [];
          for (let index = 0; index < 4; index += 1) {
            sent.push(yield* team.send(team.ada, team.generalId, `message ${index}`));
          }
          const reply = yield* team.send(team.ada, team.generalId, "reply", {
            parentMessageId: sent[0]?.message.id ?? "",
            alsoInChannel: false,
          });
          // Edited out of order; the second edit of message 2 moves it last.
          for (const [message, text] of [
            [sent[2], "two"],
            [sent[0], "zero"],
            [reply, "the reply"],
            [sent[2], "TWO"],
          ] as const) {
            yield* team.edit(team.ada, team.generalId, message?.message.id ?? "", text);
          }
          const all = yield* listMessagesChangedAfter(access, { changedAfter: 0, limit: 10 });
          assert.deepStrictEqual(
            all.messages.map((message) => [message.text, message.change]),
            [
              ["zero", 2],
              ["the reply", 3],
              ["TWO", 4],
            ],
          );
          assert.strictEqual(all.latestChange, 4);
          assert.isFalse(all.hasMore);
          const firstPage = yield* listMessagesChangedAfter(access, { changedAfter: 0, limit: 2 });
          assert.deepStrictEqual(
            firstPage.messages.map((message) => message.change),
            [2, 3],
          );
          assert.isTrue(firstPage.hasMore);
          const rest = yield* listMessagesChangedAfter(access, { changedAfter: 3, limit: 2 });
          assert.deepStrictEqual(
            rest.messages.map((message) => message.change),
            [4],
          );
          assert.isFalse(rest.hasMore);
          // The other pages carry the latest change too.
          const after = yield* listMessagesAfter(access, { after: 0, limit: 10 });
          assert.strictEqual(after.latestChange, 4);
          const sequences = yield* listChannelSequences(yield* team.memberOf(team.ada));
          assert.strictEqual(
            sequences.find((entry) => entry.channelId === team.generalId)?.latestChange,
            4,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "and the latest change are read through messages_channel_id_change_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 2_000,
          });
          const drizzle = drizzleOf(yield* Database);
          // A few hundred changed rows among them, and in another channel.
          yield* drizzle.execute(
            sql`update messages set change = sequence / 5, edited_at = now()
              where channel_id = ${team.generalId}::uuid and sequence % 5 = 0`,
          );
          const otherTeam = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: otherTeam.workspaceId,
            channelId: otherTeam.generalId,
            authorUserId: otherTeam.ada,
            count: 1_000,
          });
          yield* drizzle.execute(
            sql`update messages set change = sequence where channel_id = ${otherTeam.generalId}::uuid`,
          );
          yield* analyzeMessagesForTests;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const member = yield* team.memberOf(team.ada);
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const plan = (query: { getSQL: () => ReturnType<typeof sql> }) =>
                Effect.map(tx.execute(sql`explain (format json) ${query.getSQL()}`), (result) =>
                  JSON.stringify(result.rows),
                );
              return {
                changed: yield* plan(
                  changedAfterQuery(tx, access, {
                    changedAfter: 100,
                    latestChange: 400,
                    limit: 50,
                  }),
                ),
                sequences: yield* plan(channelSequencesQuery(tx, member)),
              };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plans.changed, `"Index Name":"messages_channel_id_change_idx"`);
          assert.notInclude(plans.changed, `"Index Name":"messages_channel_id_sequence_key"`);
          assert.include(plans.sequences, `"Index Name":"messages_channel_id_change_idx"`);
          // The rows are what the plan reads.
          const page = yield* listMessagesChangedAfter(access, { changedAfter: 100, limit: 50 });
          assert.strictEqual(page.messages[0]?.change, 101);
          assert.strictEqual(page.messages.length, 50);
          assert.strictEqual(page.latestChange, 400);
          assert.isTrue(page.hasMore);
        }),
      ),
    planTestTimeout,
  );
});
