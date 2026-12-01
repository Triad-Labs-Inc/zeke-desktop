import { assert, describe, it } from "@effect/vitest";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  addConversationPeople,
  createChannel,
  createWorkspace,
  Database,
  findChannelAccess,
  findWorkspaceMember,
  listChannelSequences,
  listChannelsOf,
  listMessagesBefore,
  listThreadReplies,
  markChannelRead,
  sendMessage,
  startConversation,
  TooManyMentions,
} from "../src/index.ts";
import { channelSequencesQuery } from "../src/messages.ts";
import { messageMentions, users, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests, insertMessagesForTests } from "../src/testing.ts";
import {
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Mentions against the real local Postgres: what a send resolves from our
 * rows and saves in `messages.mentions`, the `message_mentions` rows it
 * writes for each kind, what reads carry (current names, whether the
 * reader is mentioned), and the mention count `listChannelSequences`
 * works out, with its plan.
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

/** A workspace with an owner and two members, and helpers. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const send = (
    userId: string,
    channelId: string,
    text: string,
    options: {
      readonly reply?: { readonly parentMessageId: string; readonly alsoInChannel: boolean };
      readonly onlineUserIds?: ReadonlyArray<string>;
      readonly clientMessageId?: string;
    } = {},
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, {
        clientMessageId: options.clientMessageId ?? crypto.randomUUID(),
        text,
        reply: options.reply ?? null,
        ...(options.onlineUserIds === undefined ? {} : { onlineUserIds: options.onlineUserIds }),
      }),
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
    ada,
    linus,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    rowsOf,
    mentionCountOf,
  };
});

const sortedIds = (...ids: ReadonlyArray<string>) => ids.toSorted();

describe("sending a message with mentions", () => {
  it.live(
    "resolves people from our rows, shows everyone named, and counts only people in the channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const quiet = yield* createChannel(owner, { name: "quiet", visibility: "private" });
          yield* addChannelMember(yield* team.accessOf(team.owner, quiet.id), team.ada);
          // Linus is in the workspace, not in "quiet"; Eve is in another
          // workspace; a made-up id names nobody.
          const eve = yield* insertUser("Eve");
          yield* createWorkspace({ name: "Elsewhere", userId: eve });
          const text = `${personToken(team.ada)} ${personToken(team.linus)} ${personToken(eve)} ${personToken("nobody")} ${personToken(team.owner)}`;
          const sent = yield* team.send(team.owner, quiet.id, text);
          // Shown: the workspace's members in the order named, the author too.
          assert.deepStrictEqual(sent.message.mentions, {
            people: [
              { userId: team.ada, name: "Ada" },
              { userId: team.linus, name: "Linus" },
              { userId: team.owner, name: "Owner" },
            ],
            channel: false,
            here: false,
          });
          assert.strictEqual(sent.message.text, text);
          // Counted: only Ada, in the channel and not the author.
          assert.deepStrictEqual(yield* team.rowsOf(sent.message.id), [team.ada]);
          assert.deepStrictEqual(sent.mentionRows, {
            userIds: [team.ada],
            channel: false,
            here: false,
          });
          // Not added to the channel.
          assert.isUndefined(yield* team.mentionCountOf(team.linus, quiet.id));
          // A message naming nobody real stores nothing.
          const plain = yield* team.send(team.owner, quiet.id, `hi ${personToken("nobody")}`);
          assert.isNull(plain.message.mentions);
          assert.isNull(plain.mentionRows);
          const none = yield* team.send(team.owner, quiet.id, "no tokens here");
          assert.isNull(none.message.mentions);
        }),
      ),
    timeout,
  );

  it.live(
    "writes rows for <!channel> and <!here> in a channel, never for the author, and keeps one row a person",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const everyone = yield* team.send(
            team.owner,
            team.generalId,
            `${channelToken} and ${personToken(team.ada)}`,
          );
          assert.deepStrictEqual(
            yield* team.rowsOf(everyone.message.id),
            sortedIds(team.ada, team.linus),
          );
          assert.deepStrictEqual(everyone.mentionRows, {
            userIds: [team.ada],
            channel: true,
            here: false,
          });
          assert.isTrue(everyone.message.mentions?.channel);

          // <!here> counts for the online people in the channel only.
          const outsider = yield* insertUser("Outsider");
          const here = yield* team.send(team.owner, team.generalId, hereToken, {
            onlineUserIds: [team.linus, team.owner, outsider],
          });
          assert.deepStrictEqual(yield* team.rowsOf(here.message.id), [team.linus]);
          assert.deepStrictEqual(here.mentionRows, { userIds: [], channel: false, here: true });
          // Nobody online: still a mention to show, counted for nobody.
          const nobody = yield* team.send(team.owner, team.generalId, hereToken);
          assert.deepStrictEqual(nobody.message.mentions, {
            people: [],
            channel: false,
            here: true,
          });
          assert.deepStrictEqual(yield* team.rowsOf(nobody.message.id), []);
          assert.isNull(nobody.mentionRows);
        }),
      ),
    timeout,
  );

  it.live(
    "counts no broadcast in a plain reply, but a person named in it, and broadcasts in a reply sent to the channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          const reply = { parentMessageId: parent.message.id, alsoInChannel: false };
          const plain = yield* team.send(
            team.owner,
            team.generalId,
            `${channelToken} ${hereToken} ${personToken(team.linus)}`,
            { reply, onlineUserIds: [team.ada] },
          );
          assert.deepStrictEqual(yield* team.rowsOf(plain.message.id), [team.linus]);
          // Still shown as mentions.
          assert.isTrue(plain.message.mentions?.channel);
          assert.isTrue(plain.message.mentions?.here);
          const alsoInChannel = yield* team.send(team.owner, team.generalId, channelToken, {
            reply: { ...reply, alsoInChannel: true },
          });
          assert.deepStrictEqual(
            yield* team.rowsOf(alsoInChannel.message.id),
            sortedIds(team.ada, team.linus),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "mentions no broadcast in a conversation, but people in it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = (yield* startConversation(yield* team.memberOf(team.owner), [team.ada]))
            .conversation.id;
          const sent = yield* team.send(
            team.owner,
            pair,
            `${channelToken} ${hereToken} ${personToken(team.ada)} ${personToken(team.linus)}`,
            { onlineUserIds: [team.ada] },
          );
          assert.deepStrictEqual(sent.message.mentions, {
            people: [
              { userId: team.ada, name: "Ada" },
              { userId: team.linus, name: "Linus" },
            ],
            channel: false,
            here: false,
          });
          // Ada is in it; Linus is not, so he is shown and not counted.
          assert.deepStrictEqual(yield* team.rowsOf(sent.message.id), [team.ada]);
          const broadcastsOnly = yield* team.send(team.owner, pair, channelToken);
          assert.isNull(broadcastsOnly.message.mentions);
          // A copied history shows its mentions, and counts for nobody.
          const copied = yield* addConversationPeople(
            yield* team.accessOf(team.owner, pair),
            [team.linus],
            "shared",
          );
          const page = yield* listMessagesBefore(
            yield* team.accessOf(team.linus, copied.conversation.id),
            { before: undefined, limit: 10 },
          );
          const copy = page.messages.find((message) => message.sequence === sent.message.sequence);
          assert.deepStrictEqual(copy?.mentions, sent.message.mentions);
          assert.isFalse(copy?.mentionsReader);
        }),
      ),
    timeout,
  );

  it.live(
    "counts no token in code or after a backslash, where the window shows none",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const text of [
            `\`${channelToken}\``,
            `\`\`\`\n${personToken(team.ada)} ${hereToken}\n\`\`\``,
            `\\${channelToken} \\${personToken(team.ada)}`,
          ]) {
            const sent = yield* team.send(team.owner, team.generalId, text, {
              onlineUserIds: [team.ada],
            });
            assert.isNull(sent.message.mentions, text);
            assert.deepStrictEqual(yield* team.rowsOf(sent.message.id), [], text);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses more than 50 people, and answers a retry as saved, writing nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const many = Array.from({ length: 51 }, (_, index) => personToken(`someone-${index}`));
          const refused = yield* Effect.flip(team.send(team.owner, team.generalId, many.join(" ")));
          assert.instanceOf(refused, TooManyMentions);
          const fifty = yield* team.send(team.owner, team.generalId, many.slice(0, 50).join(" "));
          assert.isNull(fifty.message.mentions);

          const clientMessageId = crypto.randomUUID();
          const first = yield* team.send(team.owner, team.generalId, personToken(team.ada), {
            clientMessageId,
          });
          const retry = yield* team.send(team.owner, team.generalId, channelToken, {
            clientMessageId,
          });
          assert.strictEqual(retry.message.id, first.message.id);
          assert.deepStrictEqual(retry.message.mentions, first.message.mentions);
          assert.isNull(retry.mentionRows);
          assert.deepStrictEqual(yield* team.rowsOf(first.message.id), [team.ada]);
        }),
      ),
    timeout,
  );
});

describe("reading mentions", () => {
  it.live(
    "carries current names, leaves out deleted accounts, and says whether the reader is mentioned",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const gone = yield* team.add("Gone");
          const sent = yield* team.send(
            team.owner,
            team.generalId,
            `${personToken(team.ada)} ${personToken(gone)}`,
          );
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.update(users).set({ name: "Ada Lovelace" }).where(eq(users.id, team.ada));
          yield* drizzle.delete(users).where(eq(users.id, gone));
          const read = (userId: string) =>
            Effect.gen(function* () {
              const page = yield* listMessagesBefore(yield* team.accessOf(userId, team.generalId), {
                before: undefined,
                limit: 10,
              });
              return page.messages.find((message) => message.id === sent.message.id);
            });
          const asAda = yield* read(team.ada);
          assert.deepStrictEqual(asAda?.mentions, {
            people: [{ userId: team.ada, name: "Ada Lovelace" }],
            channel: false,
            here: false,
          });
          assert.isTrue(asAda?.mentionsReader);
          assert.isFalse((yield* read(team.linus))?.mentionsReader);

          // A thread's replies carry them too.
          const reply = yield* team.send(team.owner, team.generalId, personToken(team.linus), {
            reply: { parentMessageId: sent.message.id, alsoInChannel: false },
          });
          const thread = yield* listThreadReplies(
            yield* team.accessOf(team.linus, team.generalId),
            { parentMessageId: sent.message.id, before: undefined, limit: 10 },
          );
          const readReply = thread.replies.find((message) => message.id === reply.message.id);
          assert.isTrue(readReply?.mentionsReader);
        }),
      ),
    timeout,
  );
});

describe("the mention count", () => {
  it.live(
    "counts mentions past the read position, plain replies included, up to the cap",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          assert.strictEqual(yield* team.mentionCountOf(team.ada, team.generalId), 0);
          const parent = yield* team.send(team.owner, team.generalId, personToken(team.ada));
          yield* team.send(team.owner, team.generalId, `reply ${personToken(team.ada)}`, {
            reply: { parentMessageId: parent.message.id, alsoInChannel: false },
          });
          yield* team.send(team.owner, team.generalId, channelToken);
          // Her own message never counts.
          yield* team.send(team.ada, team.generalId, `${personToken(team.ada)} ${channelToken}`);
          assert.strictEqual(yield* team.mentionCountOf(team.ada, team.generalId), 3);
          assert.strictEqual(yield* team.mentionCountOf(team.linus, team.generalId), 2);
          yield* markChannelRead(yield* team.accessOf(team.ada, team.generalId), 2);
          assert.strictEqual(yield* team.mentionCountOf(team.ada, team.generalId), 1);

          // The cap: rows written straight in one statement, much faster
          // than a hundred sends.
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.owner,
            count: unreadCountCap + 2,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`insert into message_mentions (workspace_id, channel_id, message_id, sequence, user_id)
              select workspace_id, channel_id, id, sequence, ${team.linus} from messages
              where channel_id = ${team.generalId}::uuid and sequence > 4`,
          );
          assert.strictEqual(
            yield* team.mentionCountOf(team.linus, team.generalId),
            unreadCountCap,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is read through message_mentions_count_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (let index = 0; index < 20; index += 1) {
            yield* team.send(team.owner, team.generalId, personToken(team.ada));
          }
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(sql`analyze message_mentions`);
          const member = yield* team.memberOf(team.ada);
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${channelSequencesQuery(tx, member).getSQL()}`,
              );
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"message_mentions_count_idx"`);
          // The rows are where the count reads them.
          const rows = yield* drizzle
            .select({ count: sql<number>`count(*)`.mapWith(Number) })
            .from(messageMentions)
            .where(
              and(
                eq(messageMentions.channelId, team.generalId),
                eq(messageMentions.userId, team.ada),
              ),
            );
          assert.strictEqual(rows[0]?.count, 20);
        }),
      ),
    planTestTimeout,
  );
});
