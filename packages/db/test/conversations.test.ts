import { readdir, readFile } from "node:fs/promises";
import { assert, describe, it } from "@effect/vitest";
import { conversationHistoryCopyLimit } from "@zeke/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  acceptInvite,
  addChannelMember,
  addConversationPeople,
  ChannelMemberNotFound,
  ConversationHistoryTooLong,
  ConversationNotAllowed,
  ConversationPersonGone,
  ConversationTooLarge,
  createChannel,
  createWorkspace,
  createWorkspaceInvite,
  Database,
  findChannelAccess,
  findConversation,
  findRoutingNote,
  findWorkspaceMember,
  hideConversation,
  joinChannel,
  leaveChannel,
  leaveWorkspace,
  listChannelMembers,
  listChannelSequences,
  listChannelsOf,
  listConversationCandidates,
  listConversationsOf,
  listMessagesAfter,
  listPublicChannels,
  listUnlistedConversationIds,
  NoChannelAccess,
  NotAWorkspaceMember,
  removeChannelMember,
  removeWorkspaceMember,
  renameChannel,
  sendMessage,
  setGuestAccessEnd,
  startConversation,
  WorkspaceMemberNotFound,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  messages,
  users,
  type WorkspaceRole,
  workspaceMembers,
} from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  deleteNotesForTests,
  insertMessagesForTests,
  removeConversationReachForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Conversations against the real local Postgres: notes, starting and
 * finding, the guest rule, hiding, people who leave, adding people with
 * and without the history, and that nothing that lists channels leaks one.
 * Like the channel tests, the concurrency tests fire many writes at once:
 * the pool gives each transaction its own connection, so they really meet
 * in Postgres.
 */

const inAnHour = () => new Date(Date.now() + 60 * 60_000);

const sequencesOf = (page: { readonly messages: ReadonlyArray<{ readonly sequence: number }> }) =>
  page.messages.map((message) => message.sequence);
const aMinuteAgo = () => new Date(Date.now() - 60_000);

/**
 * A workspace owned by a new user, with an admin, two members, two guests
 * and an expired guest, and a private channel "guests" that the owner, the
 * member and the first guest are in. Returns everyone's user id and helpers.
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
  const guest = yield* add("Guest", "guest", inAnHour());
  const otherGuest = yield* add("OtherGuest", "guest", inAnHour());
  const expiredGuest = yield* add("Expired", "guest", aMinuteAgo());
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  const ownerMember = yield* memberOf(owner);
  const guestsChannel = (yield* createChannel(ownerMember, {
    name: "guests",
    visibility: "private",
  })).id;
  for (const userId of [member, guest]) {
    yield* addChannelMember(yield* accessOf(owner, guestsChannel), userId);
  }
  /** Starts (or opens) the conversation of `userId` with `others`, answering its id. */
  const start = (userId: string, others: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const started = yield* startConversation(yield* memberOf(userId), others);
      return started.conversation.id;
    });
  /** Sends `text` as `userId`. */
  const send = (userId: string, channelId: string, text: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null }),
    );
  /** Every entry of the channel, as `userId` reads it, from the start. */
  const readAll = (userId: string, channelId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listMessagesAfter(access, { after: 0, limit: 100 }),
    );
  /** The ids of the conversations in `userId`'s list, in order. */
  const listed = (userId: string) =>
    Effect.gen(function* () {
      const list = yield* listConversationsOf(yield* memberOf(userId));
      return list.map((conversation) => conversation.id);
    });
  /** The id of `userId`'s notes. */
  const notesOf = (userId: string) =>
    Effect.gen(function* () {
      const found = yield* findConversation(yield* memberOf(userId), []);
      return found?.id ?? "";
    });
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    member,
    otherMember,
    guest,
    otherGuest,
    expiredGuest,
    guestsChannel,
    add,
    memberOf,
    accessOf,
    start,
    send,
    readAll,
    listed,
    notesOf,
  };
});

/** Asserts that `effect` fails with an error of `errorClass`. */
const expectFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  errorClass: new (...args: never) => unknown,
  label?: string,
) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(effect);
    assert.instanceOf(error, errorClass, label);
  });

/** How many conversation rows the workspace has for exactly these people, read straight from the table. */
const conversationRowsFor = (workspaceId: string, userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const key = JSON.stringify(userIds.toSorted((first, second) => (first < second ? -1 : 1)));
    const rows = yield* drizzle
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.workspaceId, workspaceId), eq(channels.peopleKey, key)));
    return rows.length;
  });

/** Every entry of a channel, straight from the table, in order. */
const storedEntries = (channelId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        id: messages.id,
        sequence: messages.sequence,
        authorUserId: messages.authorUserId,
        clientMessageId: messages.clientMessageId,
        text: messages.text,
        createdAt: messages.createdAt,
        kind: messages.kind,
        event: messages.event,
      })
      .from(messages)
      .where(eq(messages.channelId, channelId))
      .orderBy(asc(messages.sequence));
  });

/** A stored entry without its id, which a copy never keeps. */
const withoutId = (entry: Effect.Success<ReturnType<typeof storedEntries>>[number]) => ({
  sequence: entry.sequence,
  authorUserId: entry.authorUserId,
  clientMessageId: entry.clientMessageId,
  text: entry.text,
  createdAt: entry.createdAt,
  kind: entry.kind,
  event: entry.event,
});

/** Moves a guest's end date straight in the table, as if it passed meanwhile. */
const setAccessEnd = (workspaceId: string, userId: string, accessEndsAt: Date | null) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceMembers)
      .set({ accessEndsAt })
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      );
  });

describe("notes", () => {
  it.live(
    "exist from the moment someone is a member, show first, and cannot be hidden or added to",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const userId of [team.owner, team.member, team.guest]) {
            const list = yield* listConversationsOf(yield* team.memberOf(userId));
            assert.strictEqual(list.length, 1, userId);
            assert.deepStrictEqual(
              list[0]?.people.map((person) => [person.userId, person.isInWorkspace]),
              [[userId, true]],
            );
            assert.isNull(list[0]?.lastEntryAt ?? null);
          }
          // Joining through an invite gives them too.
          const codeHash = `test-hash-${crypto.randomUUID()}`;
          yield* createWorkspaceInvite(yield* team.memberOf(team.owner), {
            role: "member",
            codeHash,
            guestAccessEndsAt: null,
          });
          const joiner = yield* insertUser("Joiner");
          yield* acceptInvite({ codeHash, userId: joiner });
          assert.strictEqual((yield* team.listed(joiner)).length, 1);

          const notes = yield* team.notesOf(team.member);
          // Starting with nobody opens them, and creates nothing.
          const again = yield* startConversation(yield* team.memberOf(team.member), []);
          assert.deepStrictEqual([again.conversation.id, again.created], [notes, false]);
          const sent = yield* team.send(team.member, notes, "a note to self");
          assert.strictEqual(sent.message.sequence, 1);
          const access = yield* team.accessOf(team.member, notes);
          assert.strictEqual(access.kind, "conversation");
          yield* expectFailure(hideConversation(access), WorkspaceRoleNotAllowed);
          yield* expectFailure(
            addConversationPeople(access, [team.otherMember], "shared"),
            WorkspaceRoleNotAllowed,
          );
          // Nobody else sees them, the owner included.
          for (const userId of [team.owner, team.admin, team.otherMember]) {
            yield* expectFailure(team.accessOf(userId, notes), NoChannelAccess, userId);
          }
          // A later conversation never comes before them.
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.otherMember, pair, "newer than the note");
          assert.deepStrictEqual(yield* team.listed(team.member), [notes, pair]);
        }),
      ),
    timeout,
  );
});

describe("the backfill migration of notes", () => {
  /** The SQL of the custom migration that gives older members their notes. */
  const backfillStatements = Effect.promise(async () => {
    const folder = new URL("../migrations/", import.meta.url);
    const name = (await readdir(folder)).find((entry) => entry.endsWith("_backfill_notes_spaces"));
    if (name === undefined) {
      throw new Error("The backfill migration of notes is missing.");
    }
    const text = await readFile(new URL(`${name}/migration.sql`, folder), "utf8");
    return text
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
  });

  it.live(
    "gives every member without notes theirs, once, with the key the app computes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);
          // An id with characters JSON escapes, to prove both sides write the same key.
          const oddId = `test-${crypto.randomUUID()}-"quote"\\back\tslash-é`;
          yield* drizzle.insert(users).values({
            id: oddId,
            name: "Odd",
            email: `odd-${crypto.randomUUID()}@test.invalid`,
          });
          const deleteOdd = drizzle.delete(users).where(eq(users.id, oddId)).pipe(Effect.ignore);
          yield* Effect.gen(function* () {
            yield* addWorkspaceMemberForTests({
              workspaceId: team.workspaceId,
              userId: oddId,
              role: "member",
            });
            const kept = yield* team.notesOf(team.owner);
            for (const userId of [team.member, team.guest, team.expiredGuest, oddId]) {
              yield* deleteNotesForTests({ workspaceId: team.workspaceId, userId });
            }
            assert.deepStrictEqual(yield* team.listed(team.member), []);

            for (let run = 0; run < 2; run += 1) {
              for (const statement of yield* backfillStatements) {
                // The statement covers every member in the database, and the
                // other test files delete workspaces while it runs: a member
                // gone between its read and its insert fails the foreign
                // key, which a production run, alone in its transaction,
                // never meets. Tried again, it passes.
                yield* drizzle.execute(sql.raw(statement)).pipe(Effect.retry({ times: 5 }));
              }
            }

            for (const userId of [team.owner, team.member, team.guest, team.expiredGuest, oddId]) {
              assert.strictEqual(yield* conversationRowsFor(team.workspaceId, [userId]), 1, userId);
            }
            assert.strictEqual(yield* team.notesOf(team.owner), kept);
            for (const userId of [team.member, team.guest, oddId]) {
              const started = yield* startConversation(yield* team.memberOf(userId), []);
              assert.isFalse(started.created, userId);
              assert.deepStrictEqual(yield* team.listed(userId), [started.conversation.id]);
              yield* team.send(userId, started.conversation.id, "works");
            }
            // The expired guest's notes come back with their access.
            yield* setAccessEnd(team.workspaceId, team.expiredGuest, inAnHour());
            assert.strictEqual((yield* team.listed(team.expiredGuest)).length, 1);
          }).pipe(Effect.ensuring(deleteOdd));
        }),
      ),
    timeout,
  );
});

describe("startConversation and findConversation", () => {
  it.live(
    "start once per set of people, show it to the starter at once and to the others with its first message",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const memberNotes = yield* team.notesOf(team.member);
          const otherNotes = yield* team.notesOf(team.otherMember);
          const asker = yield* team.memberOf(team.member);
          assert.isNull(yield* findConversation(asker, [team.otherMember]));

          const first = yield* startConversation(asker, [team.otherMember]);
          assert.isTrue(first.created);
          assert.deepStrictEqual(
            first.conversation.people.map((person) => person.userId).toSorted(),
            [team.member, team.otherMember].toSorted(),
          );
          const id = first.conversation.id;
          assert.deepStrictEqual(yield* team.listed(team.member), [memberNotes, id]);
          // Starting one tells the other person nothing yet.
          assert.deepStrictEqual(yield* team.listed(team.otherMember), [otherNotes]);

          // The same set, from either side, in any order, is the same conversation.
          const again = yield* startConversation(yield* team.memberOf(team.otherMember), [
            team.member,
            team.otherMember,
          ]);
          assert.deepStrictEqual([again.conversation.id, again.created], [id, false]);
          assert.strictEqual((yield* findConversation(asker, [team.otherMember]))?.id, id);
          assert.strictEqual(
            yield* conversationRowsFor(team.workspaceId, [team.member, team.otherMember]),
            1,
          );

          // Its first message shows it to everyone in it.
          const otherList = yield* listConversationsOf(yield* team.memberOf(team.otherMember));
          assert.deepStrictEqual(
            otherList.map((conversation) => conversation.id),
            [otherNotes, id],
          );
          const sent = yield* team.send(team.member, id, "hi");
          const afterSend = yield* listConversationsOf(yield* team.memberOf(team.otherMember));
          assert.deepStrictEqual(afterSend[1]?.lastEntryAt, sent.message.createdAt);
          assert.deepStrictEqual(sequencesOf(yield* team.readAll(team.otherMember, id)), [1]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a person who is not an active member, and more than nine people, the same way",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const stranger = yield* insertUser("Stranger");
          const asker = yield* team.memberOf(team.member);
          for (const target of [team.expiredGuest, stranger, "no-such-user", "a\u0000b"]) {
            yield* expectFailure(
              startConversation(asker, [target]),
              WorkspaceMemberNotFound,
              target,
            );
            yield* expectFailure(
              findConversation(asker, [target]),
              WorkspaceMemberNotFound,
              target,
            );
          }
          const crowd = [team.owner, team.admin, team.otherMember];
          for (let index = 0; index < 5; index += 1) {
            crowd.push(yield* team.add(`Crowd${index}`, "member"));
          }
          // Eight others and the asker: nine.
          const nine = yield* startConversation(asker, crowd);
          assert.strictEqual(nine.conversation.people.length, 9);
          const tenth = yield* team.add("Tenth", "member");
          yield* expectFailure(startConversation(asker, [...crowd, tenth]), ConversationTooLarge);
          yield* expectFailure(findConversation(asker, [...crowd, tenth]), ConversationTooLarge);
          const access = yield* team.accessOf(team.member, nine.conversation.id);
          yield* expectFailure(
            addConversationPeople(access, [tenth], "none"),
            ConversationTooLarge,
          );
          // A stale asker who left meanwhile.
          yield* leaveWorkspace(asker);
          yield* expectFailure(startConversation(asker, [team.owner]), NotAWorkspaceMember);
        }),
      ),
    timeout,
  );

  it.live(
    "serialize concurrent starts of one set: exactly one conversation, the same id for everyone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const people = [team.owner, team.admin, team.member, team.otherMember];
          const starts = Array.from({ length: 12 }, (_, index) => {
            const actor = people[index % people.length] ?? team.owner;
            const others = people.filter((userId) => userId !== actor);
            return Effect.flatMap(team.memberOf(actor), (member) =>
              startConversation(member, index % 2 === 0 ? others : others.toReversed()),
            );
          });
          const results = yield* Effect.all(starts, { concurrency: "unbounded" });
          const ids = new Set(results.map((result) => result.conversation.id));
          assert.strictEqual(ids.size, 1);
          assert.strictEqual(results.filter((result) => result.created).length, 1);
          assert.strictEqual(yield* conversationRowsFor(team.workspaceId, people), 1);
        }),
      ),
    timeout,
  );
});

describe("the guest rule", () => {
  it.live(
    "lets a guest converse only with people who share a channel with them, whoever starts it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // The guest shares "guests" with the owner and the member, not with the others.
          yield* team.start(team.member, [team.guest]);
          yield* team.start(team.guest, [team.owner]);
          for (const [actor, others] of [
            [team.otherMember, [team.guest]],
            [team.guest, [team.otherMember]],
            [team.admin, [team.guest]],
            // Two guests who share nothing.
            [team.guest, [team.otherGuest]],
            // A group with one pair that shares nothing.
            [team.member, [team.guest, team.otherMember]],
            [team.guest, [team.member, team.otherMember]],
          ] as const) {
            const member = yield* team.memberOf(actor);
            yield* expectFailure(startConversation(member, others), ConversationNotAllowed);
            yield* expectFailure(findConversation(member, others), ConversationNotAllowed);
          }
          // A group where every pair with the guest shares the channel.
          yield* team.start(team.member, [team.guest, team.owner]);
          // Two guests who share a channel.
          yield* addChannelMember(
            yield* team.accessOf(team.owner, team.guestsChannel),
            team.otherGuest,
          );
          yield* team.start(team.otherGuest, [team.guest]);
        }),
      ),
    timeout,
  );

  it.live(
    "does not count a shared conversation, and leaves an existing conversation working after the channel is gone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.guest]);
          yield* team.send(team.guest, pair, "hello");
          yield* removeChannelMember(
            yield* team.accessOf(team.owner, team.guestsChannel),
            team.guest,
          );
          // They no longer share a channel: the conversation keeps working…
          yield* team.send(team.guest, pair, "still here");
          yield* team.send(team.member, pair, "me too");
          // …but the conversation itself does not count for a new one.
          yield* expectFailure(
            startConversation(yield* team.memberOf(team.guest), [team.member, team.owner]),
            ConversationNotAllowed,
          );
          yield* expectFailure(
            findConversation(yield* team.memberOf(team.guest), [team.member, team.owner]),
            ConversationNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "gives the people picker exactly the people the rule allows",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const candidatesOf = (userId: string) =>
            Effect.gen(function* () {
              const people = yield* listConversationCandidates(yield* team.memberOf(userId));
              return people.map((person) => person.userId).toSorted();
            });
          assert.deepStrictEqual(
            yield* candidatesOf(team.guest),
            [team.owner, team.member].toSorted(),
          );
          assert.deepStrictEqual(yield* candidatesOf(team.otherGuest), []);
          assert.deepStrictEqual(
            yield* candidatesOf(team.member),
            [team.owner, team.admin, team.otherMember, team.guest].toSorted(),
          );
          assert.deepStrictEqual(
            yield* candidatesOf(team.otherMember),
            [team.owner, team.admin, team.member].toSorted(),
          );
          const first = (yield* listConversationCandidates(yield* team.memberOf(team.guest)))[0];
          assert.deepStrictEqual(Object.keys(first ?? {}).toSorted(), [
            "email",
            "image",
            "name",
            "role",
            "userId",
          ]);
          // A stale asker gets nobody.
          const stale = yield* team.memberOf(team.guest);
          yield* setAccessEnd(team.workspaceId, team.guest, aMinuteAgo());
          assert.deepStrictEqual(yield* listConversationCandidates(stale), []);
        }),
      ),
    timeout,
  );
});

describe("an existing conversation", () => {
  it.live(
    "opens and is found whatever the guest rule says now, while a new set is still refused",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.guest]);
          yield* team.send(team.member, pair, "hello");
          yield* hideConversation(yield* team.accessOf(team.member, pair));
          yield* hideConversation(yield* team.accessOf(team.guest, pair));
          yield* removeChannelMember(
            yield* team.accessOf(team.owner, team.guestsChannel),
            team.guest,
          );
          // Both sides find and open it again: it is back in their lists.
          for (const [actor, other] of [
            [team.member, team.guest],
            [team.guest, team.member],
          ] as const) {
            const found = yield* findConversation(yield* team.memberOf(actor), [other]);
            assert.strictEqual(found?.id, pair);
            const opened = yield* startConversation(yield* team.memberOf(actor), [other]);
            assert.deepStrictEqual([opened.conversation.id, opened.created], [pair, false]);
            assert.include(yield* team.listed(actor), pair);
          }
          // A set with no conversation yet is still refused…
          yield* expectFailure(
            startConversation(yield* team.memberOf(team.guest), [team.owner]),
            ConversationNotAllowed,
          );
          yield* expectFailure(
            findConversation(yield* team.memberOf(team.guest), [team.owner]),
            ConversationNotAllowed,
          );
          // …and someone outside the pair learns nothing: the same refusal
          // as for a set that has none.
          yield* expectFailure(
            findConversation(yield* team.memberOf(team.otherMember), [team.guest]),
            ConversationNotAllowed,
          );
          yield* expectFailure(
            startConversation(yield* team.memberOf(team.otherMember), [team.guest]),
            ConversationNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "opens a one-to-one with someone who left, to read it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.otherMember, pair, "bye");
          yield* hideConversation(yield* team.accessOf(team.member, pair));
          yield* leaveWorkspace(yield* team.memberOf(team.otherMember));
          const found = yield* findConversation(yield* team.memberOf(team.member), [
            team.otherMember,
          ]);
          assert.strictEqual(found?.id, pair);
          const opened = yield* startConversation(yield* team.memberOf(team.member), [
            team.otherMember,
          ]);
          assert.deepStrictEqual([opened.conversation.id, opened.created], [pair, false]);
          assert.deepStrictEqual(
            opened.conversation.people.map((person) => person.isInWorkspace),
            [true, false],
          );
          // Opening is not posting: a new message is still refused.
          yield* expectFailure(team.send(team.member, pair, "hello?"), ConversationPersonGone);
          // Someone not yet in any conversation with them is refused as before.
          yield* expectFailure(
            startConversation(yield* team.memberOf(team.owner), [team.otherMember]),
            WorkspaceMemberNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "of the larger set opens when people are added, whatever the rule says now",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.guest]);
          const group = yield* team.start(team.member, [team.guest, team.owner]);
          yield* removeChannelMember(
            yield* team.accessOf(team.owner, team.guestsChannel),
            team.guest,
          );
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.guest, pair),
            [team.owner],
            "none",
          );
          assert.deepStrictEqual([added.conversation.id, added.created], [group, false]);
          assert.isNull(added.historyLines);
          assert.include(yield* team.listed(team.guest), group);
          // A larger set with no conversation is still checked.
          yield* expectFailure(
            addConversationPeople(yield* team.accessOf(team.guest, pair), [team.admin], "none"),
            ConversationNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "puts the people of a conversation the asker can reach in the picker when it has an entry or the asker created it, any size",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const candidatesOf = (userId: string) =>
            Effect.gen(function* () {
              const people = yield* listConversationCandidates(yield* team.memberOf(userId));
              return people.map((person) => person.userId).toSorted();
            });
          const pair = yield* team.start(team.member, [team.guest]);
          const group = yield* team.start(team.owner, [team.guest, team.member]);
          yield* hideConversation(yield* team.accessOf(team.member, pair));
          yield* removeChannelMember(
            yield* team.accessOf(team.owner, team.guestsChannel),
            team.guest,
          );
          // An empty one-to-one, and an empty group, count for the person
          // who started them, hidden or not: each opens again for them.
          assert.include(yield* candidatesOf(team.member), team.guest);
          assert.include(yield* candidatesOf(team.owner), team.guest);
          const reopenedPair = yield* startConversation(yield* team.memberOf(team.member), [
            team.guest,
          ]);
          assert.deepStrictEqual(
            [reopenedPair.conversation.id, reopenedPair.created],
            [pair, false],
          );
          // An empty one someone else started counts for nothing.
          assert.deepStrictEqual(yield* candidatesOf(team.guest), []);
          // A group with an entry, hidden by everyone, counts for each of
          // its people, so it can be assembled again.
          yield* team.send(team.owner, group, "hello");
          for (const userId of [team.owner, team.guest, team.member]) {
            yield* hideConversation(yield* team.accessOf(userId, group));
          }
          assert.include(yield* candidatesOf(team.owner), team.guest);
          assert.include(yield* candidatesOf(team.member), team.guest);
          assert.deepStrictEqual(
            yield* candidatesOf(team.guest),
            [team.member, team.owner].toSorted(),
          );
          const reopened = yield* startConversation(yield* team.memberOf(team.guest), [
            team.owner,
            team.member,
          ]);
          assert.deepStrictEqual([reopened.conversation.id, reopened.created], [group, false]);
          // Nobody else gains the guest.
          assert.notInclude(yield* candidatesOf(team.admin), team.guest);
          assert.notInclude(yield* candidatesOf(team.otherMember), team.guest);
          // Someone who left is never a candidate, conversation or not.
          const goodbye = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.member, goodbye, "bye");
          yield* leaveWorkspace(yield* team.memberOf(team.otherMember));
          assert.notInclude(yield* candidatesOf(team.member), team.otherMember);
        }),
      ),
    timeout,
  );

  it.live(
    "gives the actor back a reach of it they lost, when they open it or add people to reach it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.otherMember, pair, "hello");
          const trio = yield* team.start(team.member, [team.otherMember, team.admin]);
          for (const channelId of [pair, trio]) {
            yield* removeConversationReachForTests({
              workspaceId: team.workspaceId,
              channelId,
              userId: team.member,
            });
            yield* expectFailure(team.accessOf(team.member, channelId), NoChannelAccess);
          }
          // Opening the pair again mends the member's reach of it.
          const opened = yield* startConversation(yield* team.memberOf(team.member), [
            team.otherMember,
          ]);
          assert.deepStrictEqual([opened.conversation.id, opened.created], [pair, false]);
          assert.include(yield* team.listed(team.member), pair);
          assert.deepStrictEqual(sequencesOf(yield* team.readAll(team.member, pair)), [1]);
          // Adding the admin to the pair opens the trio, and mends that reach too.
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.member, pair),
            [team.admin],
            "shared",
          );
          assert.deepStrictEqual([added.conversation.id, added.created], [trio, false]);
          assert.isNull(added.historyLines);
          assert.include(yield* team.listed(team.member), trio);
          yield* team.accessOf(team.member, trio);
        }),
      ),
    timeout,
  );
});

describe("listUnlistedConversationIds", () => {
  it.live(
    "answers the conversations with an entry the person can reach that their list leaves out",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const unlistedOf = (userId: string) =>
            Effect.gen(function* () {
              const member = yield* team.memberOf(userId);
              const listed = (yield* listConversationsOf(member)).map((entry) => entry.id);
              return yield* listUnlistedConversationIds(member, listed);
            });
          const listedPair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.member, listedPair, "hi");
          const hiddenPair = yield* team.start(team.member, [team.admin]);
          yield* team.send(team.admin, hiddenPair, "hi");
          yield* hideConversation(yield* team.accessOf(team.member, hiddenPair));
          // Empty ones are never named: opened by someone else, or opened
          // and hidden by the person while still empty.
          yield* team.start(team.owner, [team.member]);
          const hiddenEmpty = yield* team.start(team.member, [team.guest]);
          yield* hideConversation(yield* team.accessOf(team.member, hiddenEmpty));
          // Not theirs at all.
          const notTheirs = yield* team.start(team.owner, [team.admin]);
          yield* team.send(team.owner, notTheirs, "hi");
          assert.deepStrictEqual(yield* unlistedOf(team.member), [hiddenPair]);
          // The rest of the call only takes away what the caller listed
          // (their notes, empty, are not named either).
          assert.deepStrictEqual(
            yield* listUnlistedConversationIds(yield* team.memberOf(team.member), []),
            [listedPair, hiddenPair].toSorted(),
          );
          // A stale asker gets none.
          const stale = yield* team.memberOf(team.member);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.member);
          assert.deepStrictEqual(yield* listUnlistedConversationIds(stale, []), []);
        }),
      ),
    timeout,
  );
});

describe("notes by their people key", () => {
  it.live(
    "a one-to-one whose other account was deleted is not notes: it hides, and refuses new messages",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const notes = (yield* listConversationsOf(yield* team.memberOf(team.member))).find(
            (entry) => entry.isNotes,
          );
          assert.strictEqual(notes?.id, yield* team.notesOf(team.member));
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.otherMember, pair, "hi");
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, team.otherMember));
          const listed = (yield* listConversationsOf(yield* team.memberOf(team.member))).find(
            (entry) => entry.id === pair,
          );
          // One person left in its people, but its key still names two.
          assert.strictEqual(listed?.people.length, 1);
          assert.isFalse(listed?.isNotes);
          yield* expectFailure(team.send(team.member, pair, "hello?"), ConversationPersonGone);
          yield* hideConversation(yield* team.accessOf(team.member, pair));
          assert.notInclude(yield* team.listed(team.member), pair);
          // Adding people is not refused as notes would be: the set is checked.
          yield* expectFailure(
            addConversationPeople(yield* team.accessOf(team.member, pair), [team.owner], "none"),
            ConversationNotAllowed,
          );
          // Notes are still refused both.
          const notesAccess = yield* team.accessOf(team.member, notes?.id ?? "");
          yield* expectFailure(hideConversation(notesAccess), WorkspaceRoleNotAllowed);
          yield* expectFailure(
            addConversationPeople(notesAccess, [team.owner], "none"),
            WorkspaceRoleNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a history line whose event does not read is a defect, never an empty message",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.insert(messages).values({
            workspaceId: team.workspaceId,
            channelId: pair,
            sequence: 1,
            authorUserId: team.member,
            clientMessageId: crypto.randomUUID(),
            text: "",
            kind: "people-added",
            position: 1,
            // The column's type says otherwise; a row from elsewhere might not.
            event: sql`'{"addedUserIds":"nobody","sharedHistory":true}'::jsonb`,
          });
          const exit = yield* Effect.exit(team.readAll(team.member, pair));
          assert.isTrue(Exit.hasDies(exit));
        }),
      ),
    timeout,
  );
});

describe("routing notes", () => {
  it.live(
    "name a conversation the person opened or that has an entry, hidden or not",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const noteOf = (userId: string) =>
            Effect.gen(function* () {
              const note = yield* findRoutingNote(yield* team.memberOf(userId));
              return note.conversationIds;
            });
          const notes = yield* team.notesOf(team.member);
          assert.include(yield* noteOf(team.member), notes);
          // Empty, started by someone else: only the opener's note names it.
          const pair = yield* team.start(team.otherMember, [team.member]);
          assert.include(yield* noteOf(team.otherMember), pair);
          assert.notInclude(yield* noteOf(team.member), pair);
          // Its first entry puts it in every note.
          yield* team.send(team.otherMember, pair, "hi");
          assert.include(yield* noteOf(team.member), pair);
          // Hidden with entries, it stays: its next message must reach them.
          yield* hideConversation(yield* team.accessOf(team.member, pair));
          assert.include(yield* noteOf(team.member), pair);
          // Opened while empty: in the opener's note.
          const opened = yield* team.start(team.otherMember, [team.admin]);
          assert.notInclude(yield* noteOf(team.admin), opened);
          yield* team.start(team.admin, [team.otherMember]);
          assert.include(yield* noteOf(team.admin), opened);
          // Many empty conversations naming someone do not grow their note.
          const before = (yield* noteOf(team.guest)).length;
          for (const userId of [team.owner, team.member]) {
            yield* team.start(userId, [team.guest]);
          }
          assert.strictEqual((yield* noteOf(team.guest)).length, before);
        }),
      ),
    timeout,
  );
});

describe("what lists and checks a conversation", () => {
  it.live(
    "refuses everyone not in it, owners and admins too, like a channel that does not exist",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          for (const userId of [team.owner, team.admin, team.guest]) {
            for (const channelId of [pair, crypto.randomUUID()]) {
              const error = yield* Effect.flip(team.accessOf(userId, channelId));
              assert.instanceOf(error, NoChannelAccess, userId);
              assert.deepStrictEqual(Object.keys(error as object), ["_tag"]);
            }
          }
        }),
      ),
    timeout,
  );

  it.live(
    "never lists or counts one as a channel, and keeps channel ids and conversation ids apart in notes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.guest]);
          yield* team.send(team.member, pair, "hi");
          const hidden = yield* team.start(team.otherMember, [team.member]);
          for (const userId of [team.owner, team.member, team.guest, team.otherMember]) {
            const member = yield* team.memberOf(userId);
            const ids = (yield* listChannelsOf(member)).map((channel) => channel.id);
            assert.notInclude(ids, pair);
            assert.notInclude(ids, hidden);
            if (userId !== team.guest) {
              const browsed = (yield* listPublicChannels(member)).map((channel) => channel.id);
              assert.notInclude(browsed, pair);
            }
          }
          const counted = (yield* listChannelsOf(yield* team.memberOf(team.owner))).find(
            (channel) => channel.id === team.guestsChannel,
          );
          assert.strictEqual(counted?.memberCount, 3);

          const sequencesOfPerson = (userId: string) =>
            Effect.gen(function* () {
              const list = yield* listChannelSequences(yield* team.memberOf(userId));
              return list.map((entry) => entry.channelId);
            });
          assert.include(yield* sequencesOfPerson(team.member), pair);
          // An empty conversation someone else started is not in their list, nor here.
          assert.notInclude(yield* sequencesOfPerson(team.member), hidden);
          assert.include(yield* sequencesOfPerson(team.otherMember), hidden);
          assert.notInclude(yield* sequencesOfPerson(team.owner), pair);

          const note = yield* findRoutingNote(yield* team.memberOf(team.guest));
          assert.notInclude(note.channelIds, pair);
          assert.include(note.conversationIds, pair);
          assert.include(note.channelIds, team.guestsChannel);
          // Routing names an empty one only for the person who opened it.
          const memberNote = yield* findRoutingNote(yield* team.memberOf(team.member));
          assert.notInclude(memberNote.conversationIds, hidden);
          const otherNote = yield* findRoutingNote(yield* team.memberOf(team.otherMember));
          assert.include(otherNote.conversationIds, hidden);
          const ownerNote = yield* findRoutingNote(yield* team.memberOf(team.owner));
          assert.notInclude(ownerNote.conversationIds, pair);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses the channel actions to the people in it, and lists who can reach it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          const access = yield* team.accessOf(team.member, pair);
          yield* expectFailure(renameChannel(access, "named"), WorkspaceRoleNotAllowed);
          yield* expectFailure(joinChannel(access), WorkspaceRoleNotAllowed);
          yield* expectFailure(leaveChannel(access), WorkspaceRoleNotAllowed);
          for (const target of [team.owner, team.otherMember, "no-such-user"]) {
            yield* expectFailure(addChannelMember(access, target), WorkspaceRoleNotAllowed, target);
            yield* expectFailure(
              removeChannelMember(access, target),
              WorkspaceRoleNotAllowed,
              target,
            );
          }
          assert.deepStrictEqual(
            (yield* listChannelMembers(access)).map((person) => person.userId).toSorted(),
            [team.member, team.otherMember].toSorted(),
          );
          // A channel action with a stale access of someone who left is the usual refusal.
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.otherMember);
          assert.deepStrictEqual(
            (yield* listChannelMembers(access)).map((person) => person.userId),
            [team.member],
          );
          // Not a ChannelMemberNotFound: the kind is checked first.
          const error = yield* Effect.flip(removeChannelMember(access, team.otherMember));
          assert.notInstanceOf(error, ChannelMemberNotFound);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a conversation's own operations on a channel that is not one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.member, team.guestsChannel);
          yield* expectFailure(hideConversation(access), NoChannelAccess);
          yield* expectFailure(
            addConversationPeople(access, [team.owner], "none"),
            NoChannelAccess,
          );
        }),
      ),
    timeout,
  );
});

describe("hideConversation", () => {
  it.live(
    "hides it from the person's own list until its next message, and opening it brings it back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const notes = yield* team.notesOf(team.member);
          const otherNotes = yield* team.notesOf(team.otherMember);
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.member, pair, "one");
          yield* hideConversation(yield* team.accessOf(team.member, pair));
          assert.deepStrictEqual(yield* team.listed(team.member), [notes]);
          // The other person's list does not change.
          assert.deepStrictEqual(yield* team.listed(team.otherMember), [otherNotes, pair]);
          // A message brings it back by itself.
          yield* team.send(team.otherMember, pair, "two");
          assert.deepStrictEqual(yield* team.listed(team.member), [notes, pair]);
          // Hidden again, then opened through the people picker.
          yield* hideConversation(yield* team.accessOf(team.member, pair));
          assert.deepStrictEqual(yield* team.listed(team.member), [notes]);
          const opened = yield* startConversation(yield* team.memberOf(team.member), [
            team.otherMember,
          ]);
          assert.deepStrictEqual([opened.conversation.id, opened.created], [pair, false]);
          assert.deepStrictEqual(yield* team.listed(team.member), [notes, pair]);
          // Hiding never touches the messages.
          assert.deepStrictEqual(sequencesOf(yield* team.readAll(team.member, pair)), [1, 2]);
        }),
      ),
    timeout,
  );
});

describe("people who leave", () => {
  it.live(
    "a one-to-one refuses new messages, still reads, and still names them; a group keeps writing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          const group = yield* team.start(team.member, [team.otherMember, team.admin]);
          const savedId = crypto.randomUUID();
          const pairAccess = yield* team.accessOf(team.member, pair);
          yield* sendMessage(pairAccess, { clientMessageId: savedId, text: "before", reply: null });
          yield* team.send(team.member, group, "before");
          const staleOther = yield* team.memberOf(team.otherMember);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.otherMember);

          yield* expectFailure(team.send(team.member, pair, "after"), ConversationPersonGone);
          // A retry of a message saved before is still answered.
          const retried = yield* sendMessage(pairAccess, {
            clientMessageId: savedId,
            text: "x",
            reply: null,
          });
          assert.strictEqual(retried.message.sequence, 1);
          assert.deepStrictEqual(sequencesOf(yield* team.readAll(team.member, pair)), [1]);
          yield* team.send(team.member, group, "after");
          yield* team.send(team.admin, group, "after too");

          const list = yield* listConversationsOf(yield* team.memberOf(team.member));
          const listedPair = list.find((conversation) => conversation.id === pair);
          assert.deepStrictEqual(
            listedPair?.people
              .map((person) => ({ userId: person.userId, isInWorkspace: person.isInWorkspace }))
              .toSorted((first, second) => (first.userId < second.userId ? -1 : 1)),
            [
              { userId: team.member, isInWorkspace: true },
              { userId: team.otherMember, isInWorkspace: false },
            ].toSorted((first, second) => (first.userId < second.userId ? -1 : 1)),
          );
          // The person who left is refused before any channel is looked at.
          yield* expectFailure(findChannelAccess(staleOther, pair), NotAWorkspaceMember);
          yield* expectFailure(
            findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.otherMember }),
            NotAWorkspaceMember,
          );
          // Adding people to a conversation someone has left is refused.
          yield* expectFailure(
            addConversationPeople(yield* team.accessOf(team.member, group), [team.owner], "none"),
            ConversationNotAllowed,
          );

          // Rejoining gives them their conversations back.
          const codeHash = `test-hash-${crypto.randomUUID()}`;
          yield* createWorkspaceInvite(yield* team.memberOf(team.owner), {
            role: "member",
            codeHash,
            guestAccessEndsAt: null,
          });
          yield* acceptInvite({ codeHash, userId: team.otherMember });
          assert.deepStrictEqual(sequencesOf(yield* team.readAll(team.otherMember, pair)), [1]);
          yield* team.send(team.member, pair, "welcome back");
          assert.include(yield* team.listed(team.otherMember), pair);
          assert.include(yield* team.listed(team.otherMember), group);
          // And the same notes as before.
          assert.strictEqual(yield* conversationRowsFor(team.workspaceId, [team.otherMember]), 1);
        }),
      ),
    timeout,
  );

  it.live(
    "a guest whose end date passes is out of the workspace until it is extended, and a fresh invite keeps their conversations",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.guest]);
          yield* team.send(team.guest, pair, "hi");
          yield* setAccessEnd(team.workspaceId, team.guest, aMinuteAgo());
          yield* expectFailure(
            team.send(team.member, pair, "are you there?"),
            ConversationPersonGone,
          );
          yield* expectFailure(team.accessOf(team.guest, pair), NotAWorkspaceMember);
          yield* setGuestAccessEnd(yield* team.memberOf(team.owner), team.guest, inAnHour());
          yield* team.send(team.member, pair, "back");

          // Expired again, then a new guest invite: channels start afresh, conversations come back.
          yield* setAccessEnd(team.workspaceId, team.guest, aMinuteAgo());
          const codeHash = `test-hash-${crypto.randomUUID()}`;
          yield* createWorkspaceInvite(yield* team.memberOf(team.owner), {
            role: "guest",
            codeHash,
            guestAccessEndsAt: null,
          });
          yield* acceptInvite({ codeHash, userId: team.guest });
          yield* expectFailure(team.accessOf(team.guest, team.guestsChannel), NoChannelAccess);
          assert.deepStrictEqual(sequencesOf(yield* team.readAll(team.guest, pair)), [1, 2]);
        }),
      ),
    timeout,
  );
});

describe("addConversationPeople", () => {
  it.live(
    "copies the history exactly, writes both history lines, and leaves the original working",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.member, pair, "one");
          yield* team.send(team.otherMember, pair, "two");
          const pairAccess = yield* team.accessOf(team.member, pair);
          const first = yield* addConversationPeople(pairAccess, [team.admin], "shared");
          assert.isTrue(first.created);
          assert.deepStrictEqual(
            {
              original: first.historyLines?.original,
              conversation: first.historyLines?.conversation,
            },
            { original: 3, conversation: 3 },
          );
          const trio = first.conversation.id;

          // Adding to the trio copies its entries too, its history line included.
          const trioBefore = yield* storedEntries(trio);
          const second = yield* addConversationPeople(
            yield* team.accessOf(team.admin, trio),
            [team.owner],
            "shared",
          );
          const quartet = second.conversation.id;
          const copied = yield* storedEntries(quartet);
          assert.strictEqual(copied.length, trioBefore.length + 1);
          assert.deepStrictEqual(
            copied.slice(0, trioBefore.length).map(withoutId),
            trioBefore.map(withoutId),
          );
          for (const [index, entry] of trioBefore.entries()) {
            assert.notStrictEqual(copied[index]?.id, entry.id);
          }
          assert.deepStrictEqual(trioBefore[2]?.event, {
            addedUserIds: [team.admin],
            sharedHistory: true,
          });
          const line = copied.at(-1);
          assert.deepStrictEqual(
            [line?.sequence, line?.kind, line?.authorUserId, line?.text, line?.event],
            [
              4,
              "people-added",
              team.admin,
              "",
              { addedUserIds: [team.owner], sharedHistory: true },
            ],
          );
          // The trio got its own line, and nothing else changed there.
          const trioAfter = yield* storedEntries(trio);
          assert.deepStrictEqual(trioAfter.slice(0, trioBefore.length), trioBefore);
          assert.deepStrictEqual(trioAfter.at(-1)?.event, {
            addedUserIds: [team.owner],
            sharedHistory: true,
          });

          // The original pair keeps its people and keeps working.
          const pairPage = yield* team.readAll(team.member, pair);
          assert.deepStrictEqual(sequencesOf(pairPage), [1, 2, 3]);
          assert.deepStrictEqual(pairPage.messages[2]?.event, {
            kind: "people-added",
            people: [{ userId: team.admin, name: "Admin" }],
            sharedHistory: true,
          });
          assert.strictEqual(pairPage.messages[2]?.author?.userId, team.member);
          const next = yield* team.send(team.otherMember, pair, "three");
          assert.strictEqual(next.message.sequence, 4);
          yield* expectFailure(team.accessOf(team.admin, pair), NoChannelAccess);

          // Everyone added sees the new one at once; the adder too.
          assert.include(yield* team.listed(team.owner), quartet);
          assert.include(yield* team.listed(team.otherMember), quartet);
          const read = yield* team.readAll(team.owner, quartet);
          assert.deepStrictEqual(read.messages.map((message) => message.text).slice(0, 2), [
            "one",
            "two",
          ]);

          // A retry answers the same conversation and copies nothing twice.
          const retry = yield* addConversationPeople(
            yield* team.accessOf(team.admin, trio),
            [team.owner],
            "shared",
          );
          assert.deepStrictEqual(
            [retry.conversation.id, retry.created, retry.historyLines],
            [quartet, false, null],
          );
          assert.strictEqual((yield* storedEntries(quartet)).length, copied.length);
          assert.strictEqual((yield* storedEntries(trio)).length, trioAfter.length);
        }),
      ),
    timeout,
  );

  it.live(
    "without the history starts with the history line only, and names a deleted account no more",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.member, pair, "private");
          const leaver = yield* team.add("Leaver", "member");
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.member, pair),
            [team.admin, leaver],
            "none",
          );
          const entries = yield* storedEntries(added.conversation.id);
          assert.deepStrictEqual(
            entries.map((entry) => [entry.sequence, entry.kind, entry.text]),
            [[1, "people-added", ""]],
          );
          assert.deepStrictEqual(
            {
              original: added.historyLines?.original,
              conversation: added.historyLines?.conversation,
            },
            { original: 2, conversation: 1 },
          );
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, leaver));
          const page = yield* team.readAll(team.admin, added.conversation.id);
          assert.deepStrictEqual(page.messages[0]?.event, {
            kind: "people-added",
            people: [{ userId: team.admin, name: "Admin" }],
            sharedHistory: false,
          });
          // The deleted account is gone from the conversation's people too.
          const list = yield* listConversationsOf(yield* team.memberOf(team.admin));
          assert.strictEqual(
            list.find((conversation) => conversation.id === added.conversation.id)?.people.length,
            3,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "opens the conversation the larger set already has, and adding the people already in it opens it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const trio = yield* team.start(team.admin, [team.member, team.otherMember]);
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.member, pair, "hello");
          const opened = yield* addConversationPeople(
            yield* team.accessOf(team.member, pair),
            [team.admin],
            "shared",
          );
          assert.deepStrictEqual([opened.conversation.id, opened.created], [trio, false]);
          assert.deepStrictEqual(yield* storedEntries(trio), []);
          assert.strictEqual((yield* storedEntries(pair)).length, 1);
          assert.include(yield* team.listed(team.member), trio);
          const same = yield* addConversationPeople(
            yield* team.accessOf(team.member, pair),
            [team.otherMember],
            "none",
          );
          assert.deepStrictEqual([same.conversation.id, same.created], [pair, false]);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps to the guest rule and refuses people who are not active members",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.guest, [team.member]);
          const guestAccess = yield* team.accessOf(team.guest, pair);
          // A guest may add people, within the rule.
          yield* expectFailure(
            addConversationPeople(guestAccess, [team.otherMember], "none"),
            ConversationNotAllowed,
          );
          const trio = yield* addConversationPeople(guestAccess, [team.owner], "none");
          assert.isTrue(trio.created);
          for (const target of [team.expiredGuest, "no-such-user"]) {
            yield* expectFailure(
              addConversationPeople(guestAccess, [target], "none"),
              WorkspaceMemberNotFound,
              target,
            );
          }
          // Someone not in the conversation adds nobody: they cannot see it.
          yield* expectFailure(team.accessOf(team.otherMember, pair), NoChannelAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "serializes identical concurrent adds: one new conversation, one history line",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.member, [team.otherMember]);
          yield* team.send(team.member, pair, "hello");
          const adds = Array.from({ length: 8 }, (_, index) =>
            Effect.flatMap(
              team.accessOf(index % 2 === 0 ? team.member : team.otherMember, pair),
              (access) => addConversationPeople(access, [team.admin, team.owner], "shared"),
            ),
          );
          const results = yield* Effect.all(adds, { concurrency: "unbounded" });
          assert.strictEqual(new Set(results.map((result) => result.conversation.id)).size, 1);
          assert.strictEqual(results.filter((result) => result.created).length, 1);
          assert.strictEqual(
            yield* conversationRowsFor(team.workspaceId, [
              team.member,
              team.otherMember,
              team.admin,
              team.owner,
            ]),
            1,
          );
          const pairEntries = yield* storedEntries(pair);
          assert.deepStrictEqual(
            pairEntries.map((entry) => entry.kind),
            ["text", "people-added"],
          );
          assert.strictEqual((yield* storedEntries(results[0]?.conversation.id ?? "")).length, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "copies a history of exactly the limit, and refuses one entry more before writing anything",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const atLimit = yield* team.start(team.member, [team.otherMember]);
          const overLimit = yield* team.start(team.member, [team.admin]);
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: atLimit,
            authorUserId: team.member,
            count: conversationHistoryCopyLimit,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: overLimit,
            authorUserId: team.member,
            count: conversationHistoryCopyLimit + 1,
          });
          yield* expectFailure(
            addConversationPeople(
              yield* team.accessOf(team.member, overLimit),
              [team.owner],
              "shared",
            ),
            ConversationHistoryTooLong,
          );
          assert.strictEqual(
            yield* conversationRowsFor(team.workspaceId, [team.member, team.admin, team.owner]),
            0,
          );
          assert.strictEqual(
            (yield* storedEntries(overLimit)).length,
            conversationHistoryCopyLimit + 1,
          );
          // Without the history it works.
          const without = yield* addConversationPeople(
            yield* team.accessOf(team.member, overLimit),
            [team.owner],
            "none",
          );
          assert.isTrue(without.created);

          const copied = yield* addConversationPeople(
            yield* team.accessOf(team.member, atLimit),
            [team.owner],
            "shared",
          );
          assert.deepStrictEqual(
            {
              original: copied.historyLines?.original,
              conversation: copied.historyLines?.conversation,
            },
            {
              original: conversationHistoryCopyLimit + 1,
              conversation: conversationHistoryCopyLimit + 1,
            },
          );
          assert.strictEqual(
            (yield* storedEntries(copied.conversation.id)).length,
            conversationHistoryCopyLimit + 1,
          );
        }),
      ),
    60_000,
  );
});

describe("the conversation tables", () => {
  it.live(
    "refuse a conversation with a name, a public or general one, a channel with a people key, and a history line without its event",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);
          const pair = yield* team.start(team.member, [team.otherMember]);
          const attempts = [
            sql`insert into channels (workspace_id, kind, name, visibility, people_key) values (${team.workspaceId}, 'conversation', 'named', 'private', '["x"]')`,
            sql`insert into channels (workspace_id, kind, visibility, people_key) values (${team.workspaceId}, 'conversation', 'public', '["y"]')`,
            sql`insert into channels (workspace_id, kind, visibility) values (${team.workspaceId}, 'conversation', 'private')`,
            sql`insert into channels (workspace_id, name, visibility, people_key) values (${team.workspaceId}, 'keyed', 'private', '["z"]')`,
            sql`insert into channels (workspace_id, visibility) values (${team.workspaceId}, 'private')`,
          ];
          for (const statement of attempts) {
            const exit = yield* Effect.exit(drizzle.execute(statement));
            assert.isTrue(Exit.isFailure(exit));
            assert.include(String(exit), "channels_kind_shape_check");
          }
          const lineAttempts = [
            sql`insert into messages (workspace_id, channel_id, sequence, author_user_id, client_message_id, text, kind, position) values (${team.workspaceId}, ${pair}, 1, ${team.member}, gen_random_uuid(), '', 'people-added', 1)`,
            sql`insert into messages (workspace_id, channel_id, sequence, author_user_id, client_message_id, text, event, position) values (${team.workspaceId}, ${pair}, 1, ${team.member}, gen_random_uuid(), 'x', '{}'::jsonb, 1)`,
          ];
          for (const statement of lineAttempts) {
            const exit = yield* Effect.exit(drizzle.execute(statement));
            assert.isTrue(Exit.isFailure(exit));
            assert.include(String(exit), "messages_event_check");
          }
          // The people rows stay when someone leaves; their channel rows do not.
          yield* leaveWorkspace(yield* team.memberOf(team.otherMember));
          const people = yield* drizzle
            .select({ userId: conversationPeople.userId })
            .from(conversationPeople)
            .where(eq(conversationPeople.channelId, pair));
          assert.strictEqual(people.length, 2);
          const reach = yield* drizzle
            .select({ userId: channelMembers.userId })
            .from(channelMembers)
            .where(eq(channelMembers.channelId, pair));
          assert.deepStrictEqual(
            reach.map((row) => row.userId),
            [team.member],
          );
        }),
      ),
    timeout,
  );
});
