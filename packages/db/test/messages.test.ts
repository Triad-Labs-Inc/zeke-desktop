import { assert, describe, it } from "@effect/vitest";
import { and, eq, sql } from "drizzle-orm";
import { Cause, Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  Database,
  DatabaseError,
  deleteMessage,
  editMessage,
  findChannelAccess,
  findSentMessage,
  findWorkspaceMember,
  joinChannel,
  leaveChannel,
  leaveWorkspace,
  listChannelSequences,
  listConversationsOf,
  listChannelsOf,
  listMessagesAfter,
  listMessagesBefore,
  NoChannelAccess,
  NotAWorkspaceMember,
  removeChannelMember,
  removeWorkspaceMember,
  sendMessage,
  setChannelArchived,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { messages, users, type WorkspaceRole, workspaceMembers } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Sending and reading messages against the real local Postgres. Like the
 * channel operations, a send re-reads the rows it depends on, so these
 * tests also hand it a stale `ChannelAccess` and expect the current rows to
 * win. The concurrency tests fire many sends at once: the pool gives each
 * transaction its own connection, so they really meet in Postgres.
 */

/**
 * A workspace owned by a new user, with an admin, two members and a guest.
 * Returns everyone's user id and helpers.
 */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole, accessEndsAt?: Date) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role,
        ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
      });
      return userId;
    });
  const admin = yield* add("Admin", "admin");
  const member = yield* add("Member", "member");
  const otherMember = yield* add("OtherMember", "member");
  const guest = yield* add("Guest", "guest", new Date(Date.now() + 60 * 60_000));
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  /** Creates a channel as `userId` and returns its id. */
  const channel = (userId: string, name: string, visibility: "public" | "private") =>
    Effect.gen(function* () {
      const created = yield* createChannel(yield* memberOf(userId), { name, visibility });
      return created.id;
    });
  /** Sends `text` as `userId`, with a new client id unless one is given. */
  const send = (
    userId: string,
    channelId: string,
    text: string,
    clientMessageId: string = crypto.randomUUID(),
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, { clientMessageId, text, reply: null }),
    );
  /** Every message of the channel, as `userId` reads it, from the start. */
  const readAll = (userId: string, channelId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listMessagesAfter(access, { after: 0, limit: 100 }),
    );
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    member,
    otherMember,
    guest,
    generalId,
    add,
    memberOf,
    accessOf,
    channel,
    send,
    readAll,
  };
});

/** How many message rows the channel has, read straight from the table. */
const storedCount = (channelId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(eq(messages.channelId, channelId));
    return row?.count ?? 0;
  });

/** Sets a guest's end date straight in the table, as if it passed meanwhile. */
const expireGuest = (workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceMembers)
      .set({ accessEndsAt: new Date(Date.now() - 60_000) })
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      );
  });

/** Asserts that `effect` dies (a defect, not a failure). */
const expectDefect = <A, E, R>(effect: Effect.Effect<A, E, R>, label: string) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause), label);
  });

const sequencesOf = (page: { readonly messages: ReadonlyArray<{ readonly sequence: number }> }) =>
  page.messages.map((message) => message.sequence);

describe("sendMessage", () => {
  it.live(
    "numbers messages 1, 2, 3 in each channel, and answers the saved message",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const clientMessageId = crypto.randomUUID();
          const first = yield* team.send(team.member, team.generalId, "hello", clientMessageId);
          assert.strictEqual(first.latestSequence, 1);
          // Its position is the channel's latest.
          assert.strictEqual(first.message.position, first.latestPosition);
          assert.strictEqual(first.message.position % 2, 1);
          assert.deepStrictEqual(
            { ...first.message, id: "", createdAt: null, position: null },
            {
              id: "",
              channelId: team.generalId,
              sequence: 1,
              position: null,
              clientMessageId,
              author: { userId: team.member, name: "Member", image: null },
              text: "hello",
              createdAt: null,
              event: null,
              thread: null,
              reply: null,
              mentions: null,
              mentionsReader: false,
              mentionChange: null,
              editedAt: null,
              change: null,
              deletedAt: null,
              reactions: [],
              files: [],
              filesNotCopied: 0,
              linkPreviews: [],
              linkPreviewsRemoved: false,
              slackAuthor: null,
              openInSlackUrl: null,
              fromSlack: false,
              slackHistory: false,
              copiedFromSlack: false,
              slackNotSent: false,
              slackNotSentReason: null,
              slackPending: false,
              onlyInZeke: false,
              slackFiles: [],
              pinned: null,
              isSaved: false,
              sentByAgent: null,
            },
          );
          assert.instanceOf(first.message.createdAt, Date);

          const second = yield* team.send(team.owner, team.generalId, "second");
          const third = yield* team.send(team.member, team.generalId, "third");
          assert.deepStrictEqual(
            [second.message.sequence, third.message.sequence, third.latestSequence],
            [2, 3, 3],
          );

          // Another channel starts at 1 again.
          const news = yield* team.channel(team.member, "news", "public");
          const elsewhere = yield* team.send(team.member, news, "news");
          assert.strictEqual(elsewhere.message.sequence, 1);
          assert.strictEqual(elsewhere.latestSequence, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "stores the text byte for byte",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const texts = [
            "  leading and trailing spaces  ",
            "\n\nblank lines around\n\n",
            "# Title\n\n**bold**, _italic_, `code`\n\n```ts\nconst x = 1;\n```\n\n> quote\n- item",
            "👋🏽 café 中文 ‍ zero width joiner",
            "x".repeat(10_000),
            "😀".repeat(5_000),
          ];
          for (const text of texts) {
            const sent = yield* team.send(team.member, team.generalId, text);
            assert.strictEqual(sent.message.text, text);
          }
          const page = yield* team.readAll(team.member, team.generalId);
          assert.deepStrictEqual(
            page.messages.map((message) => message.text),
            texts,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "gives 25 messages from 5 people sent at once exactly the sequences 1 to 25",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const senders = [team.owner, team.admin, team.member, team.otherMember];
          const fifth = yield* team.add("Fifth", "member");
          senders.push(fifth);
          const accesses = yield* Effect.forEach(senders, (userId) =>
            team.accessOf(userId, team.generalId),
          );
          const sends = accesses.flatMap((access) =>
            Array.from({ length: 5 }, (_, index) =>
              sendMessage(access, {
                clientMessageId: crypto.randomUUID(),
                text: `${access.userId} ${index}`,
                reply: null,
              }),
            ),
          );
          const sent = yield* Effect.all(sends, { concurrency: "unbounded" });

          const expected = Array.from({ length: 25 }, (_, index) => index + 1);
          assert.deepStrictEqual(
            sent.map((result) => result.message.sequence).toSorted((a, b) => a - b),
            expected,
          );
          const page = yield* team.readAll(team.owner, team.generalId);
          assert.deepStrictEqual(sequencesOf(page), expected);
          assert.strictEqual(page.latestSequence, 25);
          assert.isFalse(page.hasMore);
          // Each person's 5 messages are all there. Their order is whichever
          // send took the channel's lock first, since all 5 left at once.
          for (const userId of senders) {
            const own = page.messages.filter((message) => message.author?.userId === userId);
            assert.deepStrictEqual(
              own.map((message) => message.text).toSorted(),
              Array.from({ length: 5 }, (_, index) => `${userId} ${index}`).toSorted(),
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "leaves no gap after a send that was refused or rolled back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.send(team.member, team.generalId, "one");
          // Refused before writing: the other member is not in this public channel.
          const news = yield* team.channel(team.member, "news", "public");
          yield* team.send(team.member, news, "one");
          const refused = yield* Effect.flip(team.send(team.otherMember, news, "not in it"));
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          // Rolled back after its sequence was read: Postgres refuses NUL,
          // which the server never lets through.
          const failed = yield* Effect.flip(team.send(team.member, team.generalId, "a\u0000b"));
          assert.instanceOf(failed, DatabaseError);

          const two = yield* team.send(team.member, team.generalId, "two");
          assert.strictEqual(two.message.sequence, 2);
          const newsTwo = yield* team.send(team.member, news, "two");
          assert.strictEqual(newsTwo.message.sequence, 2);
          assert.deepStrictEqual(
            sequencesOf(yield* team.readAll(team.owner, team.generalId)),
            [1, 2],
          );
        }),
      ),
    timeout,
  );
});

describe("finding what a send saved", () => {
  it.live(
    "finds the person's own message by its client id, under any number of newer ones, archived or deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channelId = yield* team.channel(team.member, "launch", "private");
          const id = crypto.randomUUID();
          const find = (userId: string, clientMessageId = id) =>
            team
              .accessOf(userId, channelId)
              .pipe(Effect.flatMap((access) => findSentMessage(access, clientMessageId)));
          assert.isNull(yield* find(team.member));

          const sent = yield* team.send(team.member, channelId, "The plan is ready", id);
          yield* addChannelMember(yield* team.accessOf(team.member, channelId), team.otherMember);
          yield* Effect.forEach(Array.from({ length: 60 }), (_, nth) =>
            team.send(team.otherMember, channelId, `Newer ${nth}`),
          );
          assert.strictEqual((yield* find(team.member))?.id, sent.message.id);
          assert.isNull(yield* find(team.member, crypto.randomUUID()));

          // Someone else's message with the same id is theirs alone.
          assert.isNull(yield* find(team.otherMember));
          yield* team.send(team.otherMember, channelId, "Mine", id);
          assert.strictEqual((yield* find(team.member))?.text, "The plan is ready");
          assert.strictEqual((yield* find(team.otherMember))?.text, "Mine");

          yield* deleteMessage(yield* team.accessOf(team.member, channelId), {
            messageId: sent.message.id,
          });
          const deleted = yield* find(team.member);
          assert.strictEqual(deleted?.id, sent.message.id);
          assert.isNotNull(deleted?.deletedAt);

          yield* setChannelArchived(yield* team.accessOf(team.member, channelId), true);
          assert.strictEqual((yield* find(team.member))?.id, sent.message.id);

          const outsider = yield* Effect.flip(find(team.admin));
          assert.instanceOf(outsider, NoChannelAccess);
        }),
      ),
    timeout,
  );
});

describe("a message an agent sends as a person", () => {
  it.live(
    "keeps the person as its author and the agent's name beside it: in every read, a retry and an edit",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.member, team.generalId);
          const clientMessageId = crypto.randomUUID();
          const input = { clientMessageId, text: "The plan is ready", reply: null };
          const sent = yield* sendMessage(access, { ...input, sentByAgent: "Claude Code" });
          assert.strictEqual(sent.message.author?.userId, team.member);
          assert.strictEqual(sent.message.sentByAgent, "Claude Code");
          // The saved message answers a retry, whatever the retry says.
          const retry = yield* sendMessage(access, { ...input, sentByAgent: "Codex" });
          assert.strictEqual(retry.message.sentByAgent, "Claude Code");
          const reply = yield* sendMessage(access, {
            clientMessageId: crypto.randomUUID(),
            text: "In the thread",
            reply: { parentMessageId: sent.message.id, alsoInChannel: false },
            sentByAgent: "Codex",
          });
          assert.strictEqual(reply.message.sentByAgent, "Codex");

          const edited = yield* editMessage(access, {
            messageId: sent.message.id,
            text: "The plan is ready now",
          });
          assert.strictEqual(edited.message.sentByAgent, "Claude Code");
          yield* team.send(team.member, team.generalId, "Mine");
          const read = yield* team.readAll(team.owner, team.generalId);
          assert.deepStrictEqual(
            read.messages.map((message) => [
              message.author?.userId,
              message.text,
              message.sentByAgent,
            ]),
            [
              [team.member, "The plan is ready now", "Claude Code"],
              [team.member, "In the thread", "Codex"],
              [team.member, "Mine", null],
            ],
          );
        }),
      ),
    timeout,
  );
});

describe("sending the same clientMessageId again", () => {
  it.live(
    "answers the saved message, ignores the retry's text, and saves nothing new",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const clientMessageId = crypto.randomUUID();
          const first = yield* team.send(team.member, team.generalId, "first", clientMessageId);
          yield* team.send(team.owner, team.generalId, "someone else");
          const retry = yield* team.send(
            team.member,
            team.generalId,
            "a different text",
            clientMessageId,
          );
          assert.deepStrictEqual(retry.message, first.message);
          assert.strictEqual(retry.message.text, "first");
          // The retry still reports the channel's latest sequence now.
          assert.strictEqual(retry.latestSequence, 2);
          assert.strictEqual(yield* storedCount(team.generalId), 2);
        }),
      ),
    timeout,
  );

  it.live(
    "saves one message when the same send is fired 10 times at once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.member, team.generalId);
          const clientMessageId = crypto.randomUUID();
          const results = yield* Effect.all(
            Array.from({ length: 10 }, () =>
              sendMessage(access, { clientMessageId, text: "once", reply: null }),
            ),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(yield* storedCount(team.generalId), 1);
          for (const result of results) {
            assert.strictEqual(result.message.id, results[0]?.message.id);
            assert.strictEqual(result.message.sequence, 1);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "is a different message from another author or in another channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* team.channel(team.member, "news", "public");
          const clientMessageId = crypto.randomUUID();
          const mine = yield* team.send(team.member, team.generalId, "mine", clientMessageId);
          const theirs = yield* team.send(team.owner, team.generalId, "theirs", clientMessageId);
          const elsewhere = yield* team.send(team.member, news, "elsewhere", clientMessageId);
          assert.notStrictEqual(theirs.message.id, mine.message.id);
          assert.strictEqual(theirs.message.sequence, 2);
          assert.strictEqual(theirs.message.text, "theirs");
          assert.notStrictEqual(elsewhere.message.id, mine.message.id);
          assert.strictEqual(elsewhere.message.text, "elsewhere");
        }),
      ),
    timeout,
  );
});

describe("who may post and read", () => {
  it.live(
    "lets everyone in a channel post and read, an added guest included",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const secret = yield* team.channel(team.member, "secret", "private");
          const creator = yield* team.accessOf(team.member, secret);
          yield* addChannelMember(creator, team.owner);
          yield* addChannelMember(creator, team.admin);
          yield* addChannelMember(yield* team.accessOf(team.admin, secret), team.guest);
          for (const userId of [team.owner, team.admin, team.member, team.guest]) {
            yield* team.send(userId, secret, `from ${userId}`);
          }
          for (const userId of [team.owner, team.admin, team.member, team.guest]) {
            const page = yield* team.readAll(userId, secret);
            assert.deepStrictEqual(sequencesOf(page), [1, 2, 3, 4]);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "lets a member who only sees a public channel read it, and post once they join",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* team.channel(team.member, "news", "public");
          yield* team.send(team.member, news, "news");
          const onlySees = yield* team.accessOf(team.otherMember, news);
          assert.isFalse(onlySees.isInChannel);
          const page = yield* listMessagesBefore(onlySees, { before: undefined, limit: 50 });
          assert.deepStrictEqual(sequencesOf(page), [1]);
          const refused = yield* Effect.flip(
            sendMessage(onlySees, {
              clientMessageId: crypto.randomUUID(),
              text: "hi",
              reply: null,
            }),
          );
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);

          yield* joinChannel(onlySees);
          // The access read before joining is enough: the send reads the rows again.
          const sent = yield* sendMessage(onlySees, {
            clientMessageId: crypto.randomUUID(),
            text: "joined",
            reply: null,
          });
          assert.strictEqual(sent.message.sequence, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses someone removed from a private channel, an expired guest and someone removed from the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const secret = yield* team.channel(team.member, "secret", "private");
          const creator = yield* team.accessOf(team.member, secret);
          yield* addChannelMember(creator, team.otherMember);
          yield* addChannelMember(creator, team.admin);
          yield* addChannelMember(yield* team.accessOf(team.admin, secret), team.guest);
          const send = (access: Effect.Success<ReturnType<typeof team.accessOf>>) =>
            sendMessage(access, {
              clientMessageId: crypto.randomUUID(),
              text: "late",
              reply: null,
            });

          // Each access is read while it still works, then the rows change.
          const removedFromChannel = yield* team.accessOf(team.otherMember, secret);
          yield* removeChannelMember(creator, team.otherMember);
          assert.instanceOf(yield* Effect.flip(send(removedFromChannel)), NoChannelAccess);

          const expiring = yield* team.accessOf(team.guest, secret);
          yield* expireGuest(team.workspaceId, team.guest);
          assert.instanceOf(yield* Effect.flip(send(expiring)), NotAWorkspaceMember);

          const removedFromWorkspace = yield* team.accessOf(team.admin, secret);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.admin);
          assert.instanceOf(yield* Effect.flip(send(removedFromWorkspace)), NotAWorkspaceMember);

          assert.strictEqual(yield* storedCount(secret), 0);
        }),
      ),
    timeout,
  );
});

describe("messages of people who left", () => {
  it.live(
    "stay, with their name, and lose only the author when the account is deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* team.channel(team.owner, "news", "public");
          yield* joinChannel(yield* team.accessOf(team.member, news));
          yield* joinChannel(yield* team.accessOf(team.otherMember, news));
          const leaver = yield* team.add("Leaver", "member");
          yield* joinChannel(yield* team.accessOf(leaver, news));
          const deleted = yield* team.add("Deleted", "member");
          yield* joinChannel(yield* team.accessOf(deleted, news));

          yield* team.send(team.member, news, "left the channel");
          yield* team.send(team.otherMember, news, "was removed");
          yield* team.send(leaver, news, "left the workspace");
          yield* team.send(deleted, news, "account deleted");

          yield* leaveChannel(yield* team.accessOf(team.member, news));
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.otherMember);
          yield* leaveWorkspace(yield* team.memberOf(leaver));
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, deleted));

          const page = yield* team.readAll(team.owner, news);
          assert.deepStrictEqual(
            page.messages.map((message) => [message.text, message.author?.name ?? null]),
            [
              ["left the channel", "Member"],
              ["was removed", "OtherMember"],
              ["left the workspace", "Leaver"],
              ["account deleted", null],
            ],
          );
          assert.isNull(page.messages[3]?.author);
        }),
      ),
    timeout,
  );
});

describe("listMessagesBefore and listMessagesAfter", () => {
  it.live(
    "page through a channel in ascending order, with hasMore right at each end",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.member, team.generalId);
          const before = (value: number | undefined, limit: number) =>
            listMessagesBefore(access, { before: value, limit });
          const after = (value: number, limit: number) =>
            listMessagesAfter(access, { after: value, limit });

          // An empty channel.
          for (const page of [yield* before(undefined, 3), yield* after(0, 3)]) {
            assert.deepStrictEqual(page, {
              messages: [],
              latestSequence: 0,
              latestChange: 0,
              hasMore: false,
            });
          }

          for (let index = 1; index <= 7; index += 1) {
            yield* team.send(team.member, team.generalId, `message ${index}`);
          }
          // The label, the read, the sequences it answers and its hasMore.
          const pages: ReadonlyArray<
            readonly [string, ReturnType<typeof before>, ReadonlyArray<number>, boolean]
          > = [
            ["newest", before(undefined, 3), [5, 6, 7], true],
            ["before 5", before(5, 3), [2, 3, 4], true],
            ["before 2", before(2, 3), [1], false],
            ["before 1", before(1, 3), [], false],
            ["before 4, exactly the rest", before(4, 3), [1, 2, 3], false],
            ["newest, all of it", before(undefined, 7), [1, 2, 3, 4, 5, 6, 7], false],
            ["before past the end", before(100, 2), [6, 7], true],
            ["after 0", after(0, 3), [1, 2, 3], true],
            ["after 3", after(3, 3), [4, 5, 6], true],
            ["after 6", after(6, 3), [7], false],
            ["after 4, exactly the rest", after(4, 3), [5, 6, 7], false],
            ["after 7", after(7, 3), [], false],
          ];
          for (const [label, read, sequences, hasMore] of pages) {
            const page = yield* read;
            assert.deepStrictEqual(sequencesOf(page), sequences, label);
            assert.strictEqual(page.hasMore, hasMore, label);
            assert.strictEqual(page.latestSequence, 7, label);
          }
          const [first] = (yield* after(0, 1)).messages;
          assert.strictEqual(first?.text, "message 1");
        }),
      ),
    timeout,
  );

  it.live(
    "hold the page bound themselves",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.member, team.generalId);
          for (const limit of [0, -1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
            yield* expectDefect(
              listMessagesBefore(access, { before: undefined, limit }),
              `${limit}`,
            );
            yield* expectDefect(listMessagesAfter(access, { after: 0, limit }), `${limit}`);
          }
          yield* expectDefect(listMessagesBefore(access, { before: 1.5, limit: 10 }), "before");
          yield* expectDefect(listMessagesAfter(access, { after: Number.NaN, limit: 10 }), "after");
          yield* expectDefect(
            sendMessage(access, { clientMessageId: "not-a-uuid", text: "hi", reply: null }),
            "clientMessageId",
          );
          yield* listMessagesBefore(access, { before: undefined, limit: 100 });
          yield* listMessagesAfter(access, { after: 0, limit: 1 });
        }),
      ),
    timeout,
  );

  it.live(
    "returns a plain sent message byte-for-byte equal to reading it back, and handles empty ranges cleanly",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.member, team.generalId);

          // Empty channel short-circuit.
          const emptyBefore = yield* listMessagesBefore(access, {
            before: undefined,
            limit: 50,
            by: "position",
          });
          assert.deepStrictEqual(emptyBefore.messages, []);
          assert.strictEqual(emptyBefore.latestSequence, 0);
          assert.strictEqual(emptyBefore.latestPosition, 0);
          assert.isFalse(emptyBefore.hasMore);

          const sent = yield* sendMessage(access, {
            clientMessageId: crypto.randomUUID(),
            text: "plain fast-path message",
            reply: null,
          });
          assert.isTrue(sent.inserted);
          const page = yield* listMessagesBefore(access, {
            before: undefined,
            limit: 10,
            by: "position",
          });
          assert.deepStrictEqual(page.messages, [sent.message]);

          // Empty after-range short-circuit.
          const emptyAfter = yield* listMessagesAfter(access, {
            after: sent.latestPosition,
            limit: 10,
            by: "position",
          });
          assert.deepStrictEqual(emptyAfter.messages, []);
          assert.strictEqual(emptyAfter.latestSequence, sent.latestSequence);
          assert.strictEqual(emptyAfter.latestPosition, sent.latestPosition);
          assert.isFalse(emptyAfter.hasMore);
        }),
      ),
    timeout,
  );
});

/** A channel's latest sequence and read state, as `listChannelSequences` answers it. */
const byId = (
  channelId: string,
  latestSequence: number,
  read: { readonly lastReadSequence: number; readonly unreadCount: number } = {
    lastReadSequence: 0,
    unreadCount: 0,
  },
) => ({
  channelId,
  latestSequence,
  ...read,
  mentionCount: 0,
  notifySetting: "usual" as const,
  latestChange: 0,
});

/** Sorted by channel id, as `listChannelSequences` orders them. */
const sorted = <A extends { readonly channelId: string }>(entries: ReadonlyArray<A>) =>
  entries.toSorted((left, right) => (left.channelId < right.channelId ? -1 : 1));

describe("listChannelSequences", () => {
  it.live(
    "answers the latest sequence of each channel the member is in, and nothing else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownersPublic = yield* team.channel(team.owner, "news", "public");
          const ownersPrivate = yield* team.channel(team.owner, "secret", "private");
          const membersPrivate = yield* team.channel(team.member, "mine", "private");
          for (const text of ["one", "two", "three"]) {
            yield* team.send(team.owner, team.generalId, text);
          }
          yield* team.send(team.owner, ownersPublic, "news");
          yield* team.send(team.owner, ownersPrivate, "secret");
          const latestOf = (userId: string) =>
            Effect.flatMap(team.memberOf(userId), listChannelSequences);
          // Everyone's notes are in their list, so they are here too (the
          // other conversations are tested in `conversations.test.ts`).
          const notesOf = (userId: string) =>
            Effect.gen(function* () {
              const [notes] = yield* listConversationsOf(yield* team.memberOf(userId));
              return byId(notes?.id ?? "", 0);
            });

          assert.deepStrictEqual(
            yield* latestOf(team.owner),
            sorted([
              byId(team.generalId, 3),
              byId(ownersPublic, 1),
              byId(ownersPrivate, 1),
              yield* notesOf(team.owner),
            ]),
          );
          // A public channel the member only sees, and private channels they
          // are not in, are left out; a channel with no message is 0.
          const membersNotes = yield* notesOf(team.member);
          assert.deepStrictEqual(
            yield* latestOf(team.member),
            sorted([
              byId(team.generalId, 3, { lastReadSequence: 0, unreadCount: 3 }),
              byId(membersPrivate, 0),
              membersNotes,
            ]),
          );
          // A guest gets only the channels they were added to.
          const guestsNotes = yield* notesOf(team.guest);
          assert.deepStrictEqual(yield* latestOf(team.guest), [guestsNotes]);
          const ownersAccess = yield* team.accessOf(team.owner, ownersPrivate);
          yield* addChannelMember(ownersAccess, team.guest);
          assert.deepStrictEqual(
            yield* latestOf(team.guest),
            // Added after "secret": what came before is not new to them.
            sorted([byId(ownersPrivate, 1, { lastReadSequence: 1, unreadCount: 0 }), guestsNotes]),
          );
          // A guest whose end date passed after their member was read gets nothing.
          const guestMember = yield* team.memberOf(team.guest);
          yield* expireGuest(team.workspaceId, team.guest);
          assert.deepStrictEqual(yield* listChannelSequences(guestMember), []);
          // Leaving a channel takes it out.
          yield* leaveChannel(yield* team.accessOf(team.member, membersPrivate));
          assert.deepStrictEqual(
            yield* latestOf(team.member),
            sorted([
              byId(team.generalId, 3, { lastReadSequence: 0, unreadCount: 3 }),
              membersNotes,
            ]),
          );

          // Another workspace's member sees only their own workspace.
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceMember = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });
          const gracesGeneral = (yield* listChannelsOf(graceMember))[0]?.id ?? "";
          const gracesNotes = (yield* listConversationsOf(graceMember))[0]?.id ?? "";
          assert.deepStrictEqual(
            yield* listChannelSequences(graceMember),
            sorted([byId(gracesGeneral, 0), byId(gracesNotes, 0)]),
          );
        }),
      ),
    timeout,
  );
});

describe("another workspace", () => {
  it.live(
    "can neither read nor write this workspace's messages",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.send(team.member, team.generalId, "ours");
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceMember = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });
          // No ChannelAccess to our channel can be had from her workspace.
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(graceMember, team.generalId)),
            NoChannelAccess,
          );
          // Her own general has its own numbers and none of our messages.
          const gracesGeneral = (yield* listChannelsOf(graceMember))[0]?.id ?? "";
          const gracesAccess = yield* findChannelAccess(graceMember, gracesGeneral);
          const hers = yield* sendMessage(gracesAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "hers",
            reply: null,
          });
          assert.strictEqual(hers.message.sequence, 1);
          const page = yield* listMessagesAfter(gracesAccess, { after: 0, limit: 100 });
          assert.deepStrictEqual(
            page.messages.map((message) => message.text),
            ["hers"],
          );
          const ours = yield* team.readAll(team.member, team.generalId);
          assert.deepStrictEqual(
            ours.messages.map((message) => message.text),
            ["ours"],
          );
        }),
      ),
    timeout,
  );
});

describe("the messages table", () => {
  it.live(
    "refuses a sequence below 1, a repeated sequence and a channel of another workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.send(team.member, team.generalId, "one");
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const drizzle = drizzleOf(yield* Database);
          const insert = (workspaceId: string, sequence: number) =>
            sql`insert into messages (workspace_id, channel_id, sequence, author_user_id, client_message_id, text, position) values (${workspaceId}, ${team.generalId}, ${sequence}, ${team.member}, ${crypto.randomUUID()}, 'x', ${sequence + 1})`;
          const attempts = [
            [insert(team.workspaceId, 0), "messages_sequence_check"],
            [insert(team.workspaceId, 1), "messages_channel_id_sequence_key"],
            [insert(graces.id, 2), "messages_channel_fkey"],
          ] as const;
          for (const [statement, constraint] of attempts) {
            const exit = yield* Effect.exit(drizzle.execute(statement));
            assert.isTrue(Exit.isFailure(exit), constraint);
            assert.include(String(exit), constraint);
          }
        }),
      ),
    timeout,
  );
});
