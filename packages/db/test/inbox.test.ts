import { assert, describe, it } from "@effect/vitest";
import type { InboxFilter } from "@zeke/shared/inboxFilters";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { inboxStatement } from "../src/inbox.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  Database,
  deleteMessage,
  findChannelAccess,
  findWorkspaceMember,
  type InboxCursor,
  type InboxItemDetails,
  listChannelsOf,
  listWorkspaceInbox,
  markAllInboxRead,
  markChannelRead,
  markInboxItemRead,
  markThreadRead,
  sendMessage,
  setChannelNotify,
  setReaction,
  startConversation,
} from "../src/index.ts";
import { type WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  insertMessagesForTests,
  insertSlackPeopleForTests,
} from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * The Inbox against the real local Postgres: what each kind of item is,
 * who sees what, read state from the person's own rows, marking read, the
 * filters, and the pages.
 */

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
    options: { readonly parentMessageId?: string; readonly onlineUserIds?: Array<string> } = {},
  ) =>
    Effect.map(
      Effect.flatMap(accessOf(userId, channelId), (access) =>
        sendMessage(access, {
          clientMessageId: crypto.randomUUID(),
          text,
          reply:
            options.parentMessageId === undefined
              ? null
              : { parentMessageId: options.parentMessageId, alsoInChannel: false },
          ...(options.onlineUserIds === undefined ? {} : { onlineUserIds: options.onlineUserIds }),
        }),
      ),
      (sent) => sent.message,
    );
  const react = (userId: string, channelId: string, messageId: string, emoji: string, on = true) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      setReaction(access, { messageId, emoji, on }),
    );
  const inbox = (
    userId: string,
    input: {
      readonly filter?: InboxFilter;
      readonly unreadsOnly?: boolean;
      readonly limit?: number;
      readonly before?: InboxCursor;
    } = {},
  ) =>
    Effect.flatMap(memberOf(userId), (member) =>
      listWorkspaceInbox(member, {
        filter: input.filter ?? "all",
        unreadsOnly: input.unreadsOnly ?? false,
        includeDocs: true,
        includePublicDocLinks: true,
        includeSavedReminders: false,
        docKinds: ["doc"],
        limit: input.limit ?? 100,
        before: input.before,
      }),
    );
  const keysOf = (userId: string, input: Parameters<typeof inbox>[1] = {}) =>
    Effect.map(inbox(userId, input), (page) => page.items.map((item) => item.itemKey));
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
    react,
    inbox,
    keysOf,
  };
});

/**
 * A reaction made in Slack, as a live event stores one (`setSlackReaction`,
 * with its `event_ts`), or, with `eventTs: null`, as a copy of the
 * channel's history does (`writeReactions` in `slackHistory.ts`).
 */
const insertSlackReaction = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly slackPersonId: string;
  readonly userId?: string;
  readonly emoji: string;
  readonly removed?: boolean;
  readonly eventTs?: string | null;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const eventTs = input.eventTs === undefined ? "1765100000.000100" : input.eventTs;
    yield* drizzle
      .execute(
        sql`insert into slack_reactions
            (workspace_id, channel_id, message_id, emoji, slack_person_id, user_id, removed,
              event_ts, created_at)
          values (${input.workspaceId}::uuid, ${input.channelId}::uuid, ${input.messageId}::uuid,
            ${input.emoji}, ${input.slackPersonId}::uuid, ${input.userId ?? null},
            ${input.removed ?? false}, ${eventTs}, clock_timestamp())`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    // A real Slack reaction stamps the message with the channel's next change.
    yield* drizzle
      .execute(
        sql`update messages set change = coalesce((
            select max(change) from messages where channel_id = ${input.channelId}::uuid), 0) + 1
          where id = ${input.messageId}::uuid and change is null`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

const mentionOf = (items: ReadonlyArray<InboxItemDetails>, messageId: string) => {
  const item = items.find((entry) => entry.itemKey === `mention:${messageId}`);
  if (item?.kind !== "mention") {
    throw new Error("No such mention.");
  }
  return item;
};

describe("listWorkspaceInbox", () => {
  it.live(
    "lists mentions, followed threads and reactions to the person's messages, newest first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // A direct mention of Ada by Linus.
          const direct = yield* team.send(
            team.linus,
            team.generalId,
            `${personToken(team.ada)} hi`,
          );
          // An @channel and an @here (Ada online).
          const everyone = yield* team.send(team.owner, team.generalId, `${channelToken} look`);
          const here = yield* team.send(team.linus, team.generalId, `${hereToken} now`, {
            onlineUserIds: [team.ada],
          });
          // Ada's own thread, which Linus replies in.
          const own = yield* team.send(team.ada, team.generalId, "my parent");
          yield* team.send(team.linus, team.generalId, "a reply", { parentMessageId: own.id });
          // Reactions to Ada's message, by Linus and the owner, and her own.
          const reacted = yield* team.send(team.ada, team.generalId, "react to me");
          yield* team.react(team.linus, team.generalId, reacted.id, "👍");
          yield* team.react(team.owner, team.generalId, reacted.id, "👍");
          yield* team.react(team.owner, team.generalId, reacted.id, "🎉");
          yield* team.react(team.ada, team.generalId, reacted.id, "🚀");

          const page = yield* team.inbox(team.ada);
          assert.deepStrictEqual(
            page.items.map((item) => item.itemKey),
            [
              `reaction:${reacted.id}`,
              `thread:${own.id}`,
              `mention:${here.id}`,
              `mention:${everyone.id}`,
              `mention:${direct.id}`,
            ],
          );
          assert.isFalse(page.hasMore);
          assert.isNull(page.nextBefore);
          assert.strictEqual(page.unreadCount, 5);
          assert.isTrue(page.items.every((item) => item.isUnread));

          const directItem = mentionOf(page.items, direct.id);
          assert.strictEqual(directItem.mentionKind, "direct");
          assert.strictEqual(directItem.author?.userId, team.linus);
          assert.strictEqual(directItem.channelId, team.generalId);
          assert.strictEqual(directItem.channelKind, "channel");
          assert.strictEqual(directItem.channelName, "general");
          assert.isNull(directItem.parentMessageId);
          assert.strictEqual(mentionOf(page.items, everyone.id).mentionKind, "channel");
          assert.strictEqual(mentionOf(page.items, here.id).mentionKind, "here");

          const thread = page.items.find((item) => item.kind === "thread");
          assert.strictEqual(thread?.kind, "thread");
          if (thread?.kind === "thread") {
            assert.strictEqual(thread.parentMessageId, own.id);
            assert.strictEqual(thread.replyCount, 1);
            assert.strictEqual(thread.lastSeenSequence, 0);
            assert.strictEqual(thread.latestReply?.author?.userId, team.linus);
            assert.strictEqual(thread.latestReply?.excerpt, "a reply");
            assert.strictEqual(thread.parentExcerpt, "my parent");
          }

          const reaction = page.items[0];
          assert.strictEqual(reaction?.kind, "reaction");
          if (reaction?.kind === "reaction") {
            assert.strictEqual(reaction.messageId, reacted.id);
            assert.strictEqual(reaction.messageExcerpt, "react to me");
            // Ada's own 🚀 is not counted.
            assert.deepStrictEqual(reaction.emojis, [
              { emoji: "👍", count: 2 },
              { emoji: "🎉", count: 1 },
            ]);
            assert.strictEqual(reaction.totalReactorCount, 2);
            // Newest first: the owner reacted last.
            assert.deepStrictEqual(
              reaction.reactors.map((person) => person.userId),
              [team.owner, team.linus],
            );
            assert.strictEqual(reaction.lastReactedAt.getTime(), reaction.activityAt.getTime());
          }
        }),
      ),
    timeout,
  );

  it.live("filters by kind, and keeps the unread items only when asked", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const direct = yield* team.send(team.linus, team.generalId, `${personToken(team.ada)} hi`);
        const own = yield* team.send(team.ada, team.generalId, "parent");
        yield* team.send(team.linus, team.generalId, "reply", { parentMessageId: own.id });
        const reacted = yield* team.send(team.ada, team.generalId, "mine");
        yield* team.react(team.linus, team.generalId, reacted.id, "👍");
        const older = yield* team.send(team.owner, team.generalId, `${personToken(team.ada)} old`);
        // Ada read the channel past the older mention only... then a newer one.
        yield* markChannelRead(yield* team.accessOf(team.ada, team.generalId), older.sequence);
        const newer = yield* team.send(team.owner, team.generalId, `${personToken(team.ada)} new`);

        assert.deepStrictEqual(yield* team.keysOf(team.ada, { filter: "mentions" }), [
          `mention:${newer.id}`,
          `mention:${older.id}`,
          `mention:${direct.id}`,
        ]);
        assert.deepStrictEqual(yield* team.keysOf(team.ada, { filter: "threads" }), [
          `thread:${own.id}`,
        ]);
        assert.deepStrictEqual(yield* team.keysOf(team.ada, { filter: "reactions" }), [
          `reaction:${reacted.id}`,
        ]);
        // Reading the channel read the mentions before it, never the reaction
        // or the thread, which have read states of their own.
        const unread = yield* team.inbox(team.ada, { unreadsOnly: true });
        assert.deepStrictEqual(
          unread.items.map((item) => item.itemKey),
          [`mention:${newer.id}`, `reaction:${reacted.id}`, `thread:${own.id}`],
        );
        assert.strictEqual(unread.unreadCount, 3);
        assert.deepStrictEqual(
          yield* team.keysOf(team.ada, { filter: "mentions", unreadsOnly: true }),
          [`mention:${newer.id}`],
        );
        // The unread count is the whole Inbox's whatever the filter.
        assert.strictEqual((yield* team.inbox(team.ada, { filter: "threads" })).unreadCount, 3);
      }),
    ),
  );

  it.live("pages through every item once, newest first, by a cursor", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const expected: Array<string> = [];
        for (let index = 0; index < 4; index += 1) {
          const mention = yield* team.send(
            team.linus,
            team.generalId,
            `${personToken(team.ada)} ${index}`,
          );
          expected.unshift(`mention:${mention.id}`);
          const own = yield* team.send(team.ada, team.generalId, `mine ${index}`);
          yield* team.react(team.linus, team.generalId, own.id, "👍");
          expected.unshift(`reaction:${own.id}`);
        }
        const seen: Array<string> = [];
        let before: InboxCursor | undefined;
        for (;;) {
          const page = yield* team.inbox(team.ada, { limit: 3, ...(before ? { before } : {}) });
          seen.push(...page.items.map((item) => item.itemKey));
          if (page.nextBefore === null) {
            assert.isFalse(page.hasMore);
            break;
          }
          assert.isTrue(page.hasMore);
          before = page.nextBefore;
        }
        assert.deepStrictEqual(seen, expected);
      }),
    ),
  );

  it.live(
    "leaves out muted channels, deleted messages, other workspaces, and what the person may not read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // A private channel Ada is not in: Linus is, and mentions her there.
          const secret = yield* createChannel(yield* team.memberOf(team.linus), {
            name: "secret",
            visibility: "private",
          });
          yield* team.send(team.linus, secret.id, `${personToken(team.ada)} not for you`);
          // A channel Ada muted, with a mention, a thread and a reaction.
          const muted = yield* createChannel(yield* team.memberOf(team.linus), {
            name: "loud",
            visibility: "public",
          });
          yield* addChannelMember(yield* team.accessOf(team.linus, muted.id), team.ada);
          yield* team.send(team.linus, muted.id, `${personToken(team.ada)} muted`);
          const mutedOwn = yield* team.send(team.ada, muted.id, "muted parent");
          yield* team.send(team.linus, muted.id, "reply", { parentMessageId: mutedOwn.id });
          yield* team.react(team.linus, muted.id, mutedOwn.id, "👍");
          yield* setChannelNotify(yield* team.accessOf(team.ada, muted.id), "nothing");
          // A deleted mention.
          const gone = yield* team.send(team.linus, team.generalId, `${personToken(team.ada)} x`);
          yield* deleteMessage(yield* team.accessOf(team.linus, team.generalId), {
            messageId: gone.id,
          });
          // Another workspace of Ada's.
          const other = yield* createWorkspace({ name: "Other", userId: team.ada });
          const otherGeneral =
            (yield* listChannelsOf(
              yield* findWorkspaceMember({ workspaceId: other.id, userId: team.ada }),
            ))[0]?.id ?? "";
          const otherOwn = yield* Effect.flatMap(
            findWorkspaceMember({ workspaceId: other.id, userId: team.ada }),
            (member) =>
              Effect.flatMap(findChannelAccess(member, otherGeneral), (access) =>
                sendMessage(access, {
                  clientMessageId: crypto.randomUUID(),
                  text: "hi",
                  reply: null,
                }),
              ),
          );
          assert.isDefined(otherOwn);

          const page = yield* team.inbox(team.ada);
          assert.deepStrictEqual(page.items, []);
          assert.strictEqual(page.unreadCount, 0);

          // Unmuted, the channel's items come back.
          yield* setChannelNotify(yield* team.accessOf(team.ada, muted.id), "usual");
          assert.lengthOf((yield* team.inbox(team.ada)).items, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "names a conversation by its people, and shows a guest nothing once their access ended",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* startConversation(yield* team.memberOf(team.linus), [team.ada]);
          const hello = yield* team.send(
            team.linus,
            pair.conversation.id,
            `${personToken(team.ada)} hi`,
          );
          const item = mentionOf((yield* team.inbox(team.ada)).items, hello.id);
          assert.strictEqual(item.channelKind, "conversation");
          assert.isNull(item.channelName);
          assert.deepStrictEqual(
            item.people.map((person) => person.userId).toSorted(),
            [team.ada, team.linus].toSorted(),
          );

          // A guest in a private channel, mentioned there.
          const grace = yield* team.add("Grace", "guest");
          const room = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "room",
            visibility: "private",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, room.id), grace);
          const toGrace = yield* team.send(team.owner, room.id, `${personToken(grace)} hi`);
          const member = yield* team.memberOf(grace);
          assert.deepStrictEqual(yield* team.keysOf(grace), [`mention:${toGrace.id}`]);
          // A public channel she is not in shows her nothing, even a thread there.
          yield* team.send(team.linus, team.generalId, `${channelToken} all`);
          // Her access ends: the statement re-checks her member row.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .execute(
              sql`update workspace_members set access_ends_at = now() - interval '1 minute'
              where workspace_id = ${team.workspaceId}::uuid and user_id = ${grace}`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          const after = yield* listWorkspaceInbox(member, {
            filter: "all",
            unreadsOnly: false,
            includeDocs: true,
            includePublicDocLinks: true,
            includeSavedReminders: false,
            docKinds: ["doc"],
            limit: 10,
          });
          assert.deepStrictEqual(after.items, []);
          assert.strictEqual(after.unreadCount, 0);
        }),
      ),
  );

  it.live("groups Slack reactions with Zeke's, without removed ones or the person's own", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const own = yield* team.send(team.ada, team.generalId, "from Ada");
        const [only, removed, matched] = yield* insertSlackPeopleForTests(team.workspaceId, 3);
        if (only === undefined || removed === undefined || matched === undefined) {
          throw new Error("No Slack people.");
        }
        yield* team.react(team.linus, team.generalId, own.id, "👍");
        const reaction = {
          workspaceId: team.workspaceId,
          channelId: team.generalId,
          messageId: own.id,
        };
        yield* insertSlackReaction({ ...reaction, slackPersonId: only, emoji: "👍" });
        yield* insertSlackReaction({
          ...reaction,
          slackPersonId: removed,
          emoji: "🎉",
          removed: true,
        });
        // Ada's own reaction from Slack, matched to her: not counted.
        yield* insertSlackReaction({
          ...reaction,
          slackPersonId: matched,
          userId: team.ada,
          emoji: "🔥",
        });
        const item = (yield* team.inbox(team.ada, { filter: "reactions" })).items[0];
        assert.strictEqual(item?.kind, "reaction");
        if (item?.kind === "reaction") {
          assert.deepStrictEqual(item.emojis, [{ emoji: "👍", count: 2 }]);
          assert.strictEqual(item.totalReactorCount, 2);
          assert.deepStrictEqual(
            item.reactors.map((person) => person.userId),
            [`slack:${only}`, team.linus],
          );
        }
      }),
    ),
  );

  it.live("never lists the reactions a copy of Slack history wrote, only live ones", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const own = yield* team.send(team.ada, team.generalId, "copied from Slack");
        const [copier, live] = yield* insertSlackPeopleForTests(team.workspaceId, 2);
        if (copier === undefined || live === undefined) {
          throw new Error("No Slack people.");
        }
        const reaction = {
          workspaceId: team.workspaceId,
          channelId: team.generalId,
          messageId: own.id,
        };
        // The copy writes its reactions now, with no event, and stamps the message.
        yield* insertSlackReaction({
          ...reaction,
          slackPersonId: copier,
          emoji: "👀",
          eventTs: null,
        });
        const copied = yield* team.inbox(team.ada);
        assert.deepStrictEqual(copied.items, []);
        assert.strictEqual(copied.unreadCount, 0);
        // A live reaction from Slack lists the message, counting only itself.
        yield* insertSlackReaction({ ...reaction, slackPersonId: live, emoji: "🎉" });
        const after = yield* team.inbox(team.ada);
        assert.deepStrictEqual(
          after.items.map((item) => item.itemKey),
          [`reaction:${own.id}`],
        );
        assert.strictEqual(after.unreadCount, 1);
        const item = after.items[0];
        if (item?.kind === "reaction") {
          assert.deepStrictEqual(item.emojis, [{ emoji: "🎉", count: 1 }]);
          assert.strictEqual(item.totalReactorCount, 1);
        }
      }),
    ),
  );
});

describe("marking Inbox items read", () => {
  it.live(
    "reads a mention, a reaction item and a thread, each by its own rows, and nothing else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const direct = yield* team.send(team.linus, team.generalId, `${personToken(team.ada)} a`);
          const own = yield* team.send(team.ada, team.generalId, "parent");
          const reply = yield* team.send(team.linus, team.generalId, "reply", {
            parentMessageId: own.id,
          });
          yield* team.react(team.linus, team.generalId, own.id, "👍");
          const access = yield* team.accessOf(team.ada, team.generalId);

          yield* markInboxItemRead(access, { kind: "mention", messageId: direct.id });
          yield* markInboxItemRead(access, { kind: "reaction", messageId: own.id });
          const thread = yield* markInboxItemRead(access, {
            kind: "thread",
            messageId: own.id,
            lastReplySequence: reply.sequence,
          });
          assert.strictEqual(thread.thread?.lastSeenSequence, reply.sequence);
          const page = yield* team.inbox(team.ada);
          assert.lengthOf(page.items, 3);
          assert.isTrue(page.items.every((item) => !item.isUnread));
          assert.strictEqual(page.unreadCount, 0);

          // The channel's read position did not move: the mention still counts there.
          const drizzle = drizzleOf(yield* Database);
          const [position] = yield* drizzle
            .execute<{ readonly last_read_sequence: string | number }>(
              sql`select last_read_sequence from channel_members
                where channel_id = ${team.generalId}::uuid and user_id = ${team.ada}`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          assert.isBelow(Number(position?.last_read_sequence ?? 0), direct.sequence);

          // A new reaction makes the reaction item unread again; marking twice is the same.
          yield* team.react(team.owner, team.generalId, own.id, "🎉");
          const again = yield* team.inbox(team.ada, { unreadsOnly: true });
          assert.deepStrictEqual(
            again.items.map((item) => item.itemKey),
            [`reaction:${own.id}`],
          );
          yield* markInboxItemRead(access, { kind: "reaction", messageId: own.id });
          yield* markInboxItemRead(access, { kind: "reaction", messageId: own.id });
          assert.strictEqual((yield* team.inbox(team.ada)).unreadCount, 0);
        }),
      ),
    timeout,
  );

  it.live("reads a reply's mention once its thread is seen", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const parent = yield* team.send(team.owner, team.generalId, "parent");
        const reply = yield* team.send(team.linus, team.generalId, `${personToken(team.ada)} r`, {
          parentMessageId: parent.id,
        });
        const before = mentionOf((yield* team.inbox(team.ada)).items, reply.id);
        assert.isTrue(before.isUnread);
        assert.strictEqual(before.parentMessageId, parent.id);
        yield* markThreadRead(yield* team.accessOf(team.ada, team.generalId), {
          parentMessageId: parent.id,
          sequence: reply.sequence,
        });
        assert.isFalse(mentionOf((yield* team.inbox(team.ada)).items, reply.id).isUnread);
      }),
    ),
  );

  it.live("refuses an item that is not the person's in this channel", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const plain = yield* team.send(team.linus, team.generalId, "no mention");
        const access = yield* team.accessOf(team.ada, team.generalId);
        const notMentioned = yield* Effect.exit(
          markInboxItemRead(access, { kind: "mention", messageId: plain.id }),
        );
        const notTheirs = yield* Effect.exit(
          markInboxItemRead(access, { kind: "reaction", messageId: plain.id }),
        );
        const notUuid = yield* Effect.exit(
          markInboxItemRead(access, { kind: "mention", messageId: "nope" }),
        );
        const reply = yield* team.send(team.linus, team.generalId, "reply", {
          parentMessageId: plain.id,
        });
        const notParent = yield* Effect.exit(
          markInboxItemRead(access, { kind: "thread", messageId: reply.id }),
        );
        for (const exit of [notMentioned, notTheirs, notUuid, notParent]) {
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            assert.include(String(exit.cause), "InboxItemNotFound");
          }
        }
        // Another channel's message, through this channel's access.
        const other = yield* createChannel(yield* team.memberOf(team.linus), {
          name: "other",
          visibility: "public",
        });
        const elsewhere = yield* team.send(team.linus, other.id, `${personToken(team.ada)} hi`);
        const wrongChannel = yield* Effect.exit(
          markInboxItemRead(access, { kind: "mention", messageId: elsewhere.id }),
        );
        assert.isTrue(Exit.isFailure(wrongChannel));
        // A thread Ada does not follow: nothing is written, as opening it.
        const unfollowed = yield* markInboxItemRead(access, {
          kind: "thread",
          messageId: plain.id,
        });
        assert.isFalse(unfollowed.thread?.following);
      }),
    ),
  );

  it.live("marks everything read at once, and later activity is unread again", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.send(team.linus, team.generalId, `${personToken(team.ada)} one`);
        const own = yield* team.send(team.ada, team.generalId, "parent");
        yield* team.send(team.linus, team.generalId, "reply", { parentMessageId: own.id });
        yield* team.react(team.linus, team.generalId, own.id, "👍");
        assert.strictEqual((yield* team.inbox(team.ada)).unreadCount, 3);

        const first = yield* markAllInboxRead(yield* team.memberOf(team.ada));
        const page = yield* team.inbox(team.ada);
        assert.strictEqual(page.unreadCount, 0);
        assert.lengthOf(page.items, 3);
        assert.isTrue(page.items.every((item) => !item.isUnread));
        // Marking again never moves the mark back.
        const second = yield* markAllInboxRead(yield* team.memberOf(team.ada));
        assert.isAtLeast(second.markedAllReadAt.getTime(), first.markedAllReadAt.getTime());
        // Linus's Inbox is his own.
        yield* team.send(team.ada, team.generalId, `${personToken(team.linus)} back`);
        assert.strictEqual((yield* team.inbox(team.linus)).unreadCount, 1);

        // New activity of each kind is unread again.
        const newer = yield* team.send(team.owner, team.generalId, `${personToken(team.ada)} two`);
        yield* team.send(team.owner, team.generalId, "another", { parentMessageId: own.id });
        yield* team.react(team.owner, team.generalId, own.id, "🎉");
        const unread = yield* team.inbox(team.ada, { unreadsOnly: true });
        assert.deepStrictEqual(
          unread.items.map((item) => item.itemKey),
          [`reaction:${own.id}`, `thread:${own.id}`, `mention:${newer.id}`],
        );
        assert.strictEqual(unread.unreadCount, 3);
      }),
    ),
  );
});

describe("the Inbox's plan", () => {
  it.live(
    "reads each branch from the person's own rows through its index",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // Thousands of Ada's messages, a couple of hundred of them reacted
          // to (stamped with a change), and thousands of others' messages,
          // a hundred mentioning her.
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 1_500,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.linus,
            count: 1_500,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`update messages set change = sequence
              where channel_id = ${team.generalId}::uuid and author_user_id = ${team.ada}
                and sequence % 20 = 0`,
          );
          yield* drizzle.execute(
            sql`insert into message_reactions (workspace_id, channel_id, message_id, emoji, user_id)
              select workspace_id, channel_id, id, '👍', ${team.linus} from messages
              where channel_id = ${team.generalId}::uuid and change is not null`,
          );
          yield* drizzle.execute(
            sql`insert into message_mentions (workspace_id, channel_id, message_id, sequence, user_id)
              select workspace_id, channel_id, id, sequence, ${team.ada} from messages
              where channel_id = ${team.generalId}::uuid and author_user_id = ${team.linus}
                and sequence % 40 = 0`,
          );
          // Every one of Ada's messages mentions Linus: thousands of rows
          // of another person's that her mentions must not walk.
          yield* drizzle.execute(
            sql`insert into message_mentions (workspace_id, channel_id, message_id, sequence, user_id)
              select workspace_id, channel_id, id, sequence, ${team.linus} from messages
              where channel_id = ${team.generalId}::uuid and author_user_id = ${team.ada}`,
          );
          yield* analyzePlanDatabase;
          const member = yield* team.memberOf(team.ada);
          const statement = inboxStatement(member, {
            filter: "all",
            unreadsOnly: false,
            includeDocs: false,
            includePublicDocLinks: false,
            includeSavedReminders: false,
            docKinds: ["doc"],
            limit: 30,
          });
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const result = yield* tx.execute(sql`explain (format json) ${statement}`);
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"messages_author_changed_idx"`);
          assert.include(plan, `"Index Name":"message_mentions_count_idx"`);
          // The thread branches are `followedThreads.ts`' own, whose plan test covers them.
          assert.include(plan, `"Index Name":"messages_author_threads_idx"`);
          const page = yield* team.inbox(team.ada, { limit: 30 });
          assert.lengthOf(page.items, 30);
          assert.isTrue(page.hasMore);
          assert.strictEqual(page.unreadCount, 100);
        }),
      ),
    planTestTimeout,
  );
});
