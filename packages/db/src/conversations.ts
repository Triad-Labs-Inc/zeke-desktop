import {
  canAddPeopleToConversation,
  canConverse,
  canHideConversation,
  conversationHistoryCopyLimit,
  conversationPeopleLimit,
  type PersonForConversation,
} from "@zeke/shared/workspacePermissions";
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { type ChannelAccess, lockChannel, NoChannelAccess } from "./channels.ts";
import { isListedFor } from "./conversationLists.ts";
import { WorkspaceMemberNotFound } from "./members.ts";
import { readLatestSequence } from "./messages.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  messages,
  type PeopleAddedEvent,
  type WorkspaceRole,
  users,
  workspaceMembers,
} from "./schema.ts";
import {
  activeMember,
  lockMemberRows,
  NotAWorkspaceMember,
  peopleKey,
  sortedUserIds,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Conversations (direct messages): one-to-one, groups of up to
 * `conversationPeopleLimit` people, and each person's notes, the
 * conversation with only themselves.
 *
 * A conversation is a `channels` row of the kind `conversation`: private,
 * with no name, and with a `people_key` that names its people
 * ({@link peopleKey}), unique per workspace. So sending, history, live
 * notices and the channel check (`findChannelAccess`, `lockChannel`) serve
 * it unchanged, and an operation on one conversation takes a
 * `ChannelAccess` like any channel operation.
 *
 * Two tables say who is in one:
 *
 * - `conversation_people`, its fixed set of people, written once when it is
 *   created and never changed. It keeps someone who left the workspace, so
 *   the others still see who the conversation was with.
 * - `channel_members`, as for any channel, who can reach it now: one row
 *   per person of the set while they are a workspace member. Leaving the
 *   workspace deletes it (its foreign key), and rejoining puts it back
 *   (`restoreConversations` in `workspaces.ts`).
 *
 * Who may do what is decided by the conversation functions in
 * `@zeke/shared/workspacePermissions`, asked inside each write with the
 * rows it just locked. Starting one, and adding people to one, lock the
 * member rows of the whole set of people first (the lock order next to
 * `lockMemberRows` in `workspaces.ts`): every write that changes someone's
 * channels or membership locks their member row too, so what these writes
 * read about the people (active, role, channels) cannot change before they
 * commit, and two writes for the same set of people take turns. The unique
 * index on the people key is the backstop: a start that still loses a race
 * to it answers the conversation the other one made.
 *
 * Which conversations show in a person's list is the one rule in
 * `conversationLists.ts`.
 */

/** One person of a conversation, as its people see them. */
export interface ConversationPersonDetails {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  /** Whether they are an active member of the workspace now. */
  readonly isInWorkspace: boolean;
}

/** A conversation as one of its people sees it. */
export interface ConversationOfMember {
  readonly id: string;
  /** Everyone in it, the asker included, by name. */
  readonly people: ReadonlyArray<ConversationPersonDetails>;
  /** When its newest entry was saved, or `null` while it has none. */
  readonly lastEntryAt: Date | null;
}

/** What {@link startConversation} answers. */
export interface StartedConversation {
  readonly conversation: ConversationOfMember;
  /** `false` when the conversation already existed: it was opened, and nothing else changed. */
  readonly created: boolean;
}

/** What {@link addConversationPeople} answers. */
export interface PeopleAddedToConversation extends StartedConversation {
  /**
   * The sequences of the two history lines it wrote, in the original
   * conversation and in the new one; `null` when nothing was written
   * (`created: false`).
   */
  readonly historyLines: {
    readonly original: number;
    readonly conversation: number;
  } | null;
}

/** Someone the asker may start a one-to-one with. */
export interface ConversationCandidateDetails {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
}

/**
 * These people may not be in one conversation (`canConverse`): a guest
 * among them shares no channel with someone else in it, or, when people
 * are added, someone already in the conversation is no longer an active
 * member of the workspace. It never says which.
 */
export class ConversationNotAllowed extends Schema.TaggedError<
  ConversationNotAllowed,
  { readonly brand: unique symbol }
>()("ConversationNotAllowed", {}) {}

/** The set of people would be larger than `conversationPeopleLimit`. */
export class ConversationTooLarge extends Schema.TaggedError<
  ConversationTooLarge,
  { readonly brand: unique symbol }
>()("ConversationTooLarge", {}) {}

/**
 * The conversation has more than `conversationHistoryCopyLimit` entries, so
 * its history cannot be copied. Nothing was written; adding the people
 * without the history works.
 */
export class ConversationHistoryTooLong extends Schema.TaggedError<
  ConversationHistoryTooLong,
  { readonly brand: unique symbol }
>()("ConversationHistoryTooLong", {}) {}

/** The unique index on people keys; see `channels` in `schema.ts`. */
const peopleKeyIndex = "channels_workspace_id_people_key_idx";

/**
 * Runs `write` once more, in a fresh transaction, when it lost a race on
 * the people key's unique index: the other transaction created the
 * conversation, and the retry finds and opens it. The member-row locks make
 * that race all but impossible; this keeps it from ever becoming an error.
 */
const retryIfRaced = <A, E>(write: Effect.Effect<A, E | DatabaseError>) =>
  write.pipe(
    Effect.catchIf(
      (error): error is DatabaseError =>
        error instanceof DatabaseError && isUniqueViolation(error, peopleKeyIndex),
      () => write,
    ),
  );

/** Whether the outer query's `conversation_people` row's person is an active member now. */
const personIsInWorkspace = sql<boolean>`exists (
  select 1 from ${workspaceMembers}
  where ${workspaceMembers.workspaceId} = ${conversationPeople.workspaceId}
    and ${workspaceMembers.userId} = ${conversationPeople.userId}
    and ${activeMember}
)`;

/** When the newest entry of the outer query's `channels` row was saved, or null. */
const lastEntryAt = sql<Date | null>`(
  select ${messages.createdAt} from ${messages}
  where ${messages.workspaceId} = ${channels.workspaceId}
    and ${messages.channelId} = ${channels.id}
  order by ${messages.sequence} desc
  limit 1
)`.mapWith(messages.createdAt);

/**
 * The conversations of `userId` in the workspace that match `filter`: the
 * ones they can reach now (a `channel_members` row) while they are an
 * active member, their notes first, then by newest entry (an empty one by
 * when it was created), each with all of its people.
 */
const selectConversations = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userId: string,
  filter: SQL | undefined,
) =>
  Effect.gen(function* () {
    const isNotes = sql<boolean>`${channels.peopleKey} = ${peopleKey([userId])}`;
    const rows = yield* db
      .select({ id: channels.id, lastEntryAt })
      .from(conversationPeople)
      .innerJoin(
        channels,
        and(
          eq(channels.id, conversationPeople.channelId),
          eq(channels.workspaceId, conversationPeople.workspaceId),
        ),
      )
      .innerJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, conversationPeople.channelId),
          eq(channelMembers.workspaceId, conversationPeople.workspaceId),
          eq(channelMembers.userId, conversationPeople.userId),
        ),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, conversationPeople.workspaceId),
          eq(workspaceMembers.userId, conversationPeople.userId),
        ),
      )
      .where(
        and(
          eq(conversationPeople.workspaceId, workspaceId),
          eq(conversationPeople.userId, userId),
          eq(channels.kind, "conversation"),
          activeMember,
          filter,
        ),
      )
      .orderBy(
        desc(isNotes),
        desc(sql`coalesce(${lastEntryAt}, ${channels.createdAt})`),
        asc(channels.id),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (rows.length === 0) {
      return [];
    }
    const people = yield* (
      db
        .select({
          channelId: conversationPeople.channelId,
          userId: conversationPeople.userId,
          name: users.name,
          image: users.image,
          isInWorkspace: personIsInWorkspace,
        })
        .from(conversationPeople)
        .innerJoin(users, eq(users.id, conversationPeople.userId))
        .where(
          and(
            eq(conversationPeople.workspaceId, workspaceId),
            inArray(
              conversationPeople.channelId,
              rows.map((row) => row.id),
            ),
          ),
        )
        // The user id breaks ties between people with the same name.
        .orderBy(asc(users.name), asc(conversationPeople.userId))
        .pipe(Effect.mapError(toDatabaseError))
    );
    return rows.map((row): ConversationOfMember => ({
      id: row.id,
      people: people
        .filter((person) => person.channelId === row.id)
        .map((person) => ({
          userId: person.userId,
          name: person.name,
          image: person.image,
          isInWorkspace: person.isInWorkspace,
        })),
      lastEntryAt: row.lastEntryAt,
    }));
  });

/** One conversation as `userId` sees it, read inside the write that just opened or made it. */
const readConversation = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  channelId: string,
) =>
  Effect.gen(function* () {
    const [conversation] = yield* selectConversations(
      tx,
      workspaceId,
      userId,
      eq(channels.id, channelId),
    );
    if (conversation === undefined) {
      // The person's member row was locked, and their rows written, in this transaction.
      return yield* Effect.die(new Error("A conversation vanished inside its own transaction."));
    }
    return conversation;
  });

/**
 * The conversations in the member's list (`isListedFor`): their notes
 * first, then by newest entry. Empty for a person whose member row is no
 * longer active. This is a read, so it trusts `member` from this request.
 */
export const listConversationsOf = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<ConversationOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* selectConversations(
      drizzle,
      member.workspaceId,
      member.userId,
      isListedFor(member.userId),
    );
  }).pipe(Effect.withSpan("listConversationsOf"));

/** The `workspace_members` rows of `userIds`, read without a lock, with whether each is active. */
const readMemberRows = (
  db: EffectPgDatabase,
  workspaceId: string,
  userIds: ReadonlyArray<string>,
) => {
  // As in `lockMemberRows`: Postgres text cannot hold NUL, and an id with
  // one matches nobody.
  const storableUserIds = userIds.filter((userId) => !userId.includes("\u0000"));
  if (storableUserIds.length === 0) {
    return Effect.succeed([]);
  }
  return db
    .select({
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      isActive: sql<boolean>`${activeMember}`,
    })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        inArray(workspaceMembers.userId, storableUserIds),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError));
};

/** The channels (never conversations) each of `userIds` is in, by user id. */
const readChannelIdsOf = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ userId: channelMembers.userId, channelId: channelMembers.channelId })
      .from(channelMembers)
      .innerJoin(
        channels,
        and(
          eq(channels.id, channelMembers.channelId),
          eq(channels.workspaceId, channelMembers.workspaceId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, workspaceId),
          inArray(channelMembers.userId, [...userIds]),
          eq(channels.kind, "channel"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const byUser = new Map<string, Array<string>>();
    for (const row of rows) {
      byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.channelId]);
    }
    return byUser;
  });

/**
 * The checks a set of people must pass to be one conversation, with their
 * member rows as the caller read them (locked, for a write):
 *
 * 1. the actor is an active member (else {@link NotAWorkspaceMember});
 * 2. everyone the actor named is an active member (else
 *    {@link WorkspaceMemberNotFound});
 * 3. everyone else in the set (people already in a conversation that
 *    people are added to) is an active member, and the set passes
 *    `canConverse`, read with the people's channels now (else
 *    {@link ConversationNotAllowed}).
 *
 * In a write, the channels read here cannot change before it commits:
 * every write that adds someone to a channel or takes them out holds their
 * member row, which the caller locked.
 */
const checkPeople = (
  db: EffectPgDatabase | Transaction,
  input: {
    readonly workspaceId: string;
    readonly actorUserId: string;
    readonly peopleIds: ReadonlyArray<string>;
    readonly namedUserIds: ReadonlyArray<string>;
    readonly memberRows: ReadonlyArray<{
      readonly userId: string;
      readonly role: WorkspaceRole;
      readonly isActive: boolean;
    }>;
  },
) =>
  Effect.gen(function* () {
    const rowOf = (userId: string) => input.memberRows.find((row) => row.userId === userId);
    if (rowOf(input.actorUserId)?.isActive !== true) {
      return yield* new NotAWorkspaceMember();
    }
    if (input.namedUserIds.some((userId) => rowOf(userId)?.isActive !== true)) {
      return yield* new WorkspaceMemberNotFound();
    }
    const people: Array<PersonForConversation> = [];
    const channelIds = yield* readChannelIdsOf(db, input.workspaceId, input.peopleIds);
    for (const userId of input.peopleIds) {
      const row = rowOf(userId);
      if (row?.isActive !== true) {
        return yield* new ConversationNotAllowed();
      }
      people.push({ userId, role: row.role, channelIds: channelIds.get(userId) ?? [] });
    }
    if (!canConverse(people)) {
      return yield* new ConversationNotAllowed();
    }
    return yield* Effect.void;
  });

/** The id of the conversation of the people `key` names, if there is one. */
const findByPeopleKey = (db: EffectPgDatabase | Transaction, workspaceId: string, key: string) =>
  db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.kind, "conversation"),
        eq(channels.peopleKey, key),
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.id),
    );

/**
 * Creates the conversation of `peopleIds` (sorted, the actor among them),
 * with every one of them in its people and able to reach it. Call it only
 * after locking their member rows and {@link checkPeople}.
 */
const createConversation = (
  tx: Transaction,
  workspaceId: string,
  actorUserId: string,
  peopleIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const [created] = yield* tx
      .insert(channels)
      .values({
        workspaceId,
        kind: "conversation",
        visibility: "private",
        peopleKey: peopleKey(peopleIds),
        createdBy: actorUserId,
      })
      .returning({ id: channels.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (created === undefined) {
      // `insert ... returning` gives back the row it wrote.
      return yield* Effect.die(new Error("Creating a conversation returned no row."));
    }
    const rows = peopleIds.map((userId) => ({ channelId: created.id, workspaceId, userId }));
    yield* tx.insert(conversationPeople).values(rows).pipe(Effect.mapError(toDatabaseError));
    yield* tx.insert(channelMembers).values(rows).pipe(Effect.mapError(toDatabaseError));
    return created.id;
  });

/** Shows the conversation in `userId`'s list from now on, even while it is empty. */
const openFor = (tx: Transaction, workspaceId: string, channelId: string, userId: string) =>
  tx
    .update(conversationPeople)
    .set({ hiddenAfterSequence: -1 })
    .where(
      and(
        eq(conversationPeople.workspaceId, workspaceId),
        eq(conversationPeople.channelId, channelId),
        eq(conversationPeople.userId, userId),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** `{member} ∪ userIds`, in people key order, refused past `conversationPeopleLimit`. */
const setWithActor = (member: WorkspaceMember, userIds: ReadonlyArray<string>) => {
  const peopleIds = sortedUserIds([member.userId, ...userIds]);
  return peopleIds.length > conversationPeopleLimit
    ? Effect.fail(new ConversationTooLarge())
    : Effect.succeed(peopleIds);
};

/**
 * The conversation of `{member} ∪ userIds`, without writing anything, or
 * `null` when they have none yet. It runs the same checks as
 * {@link startConversation} first, so a set that could not start one is
 * refused before anything is said about whether it exists. No `userIds`
 * means the member's notes.
 */
export const findConversation = (
  member: WorkspaceMember,
  userIds: ReadonlyArray<string>,
): Effect.Effect<
  ConversationOfMember | null,
  | NotAWorkspaceMember
  | WorkspaceMemberNotFound
  | ConversationNotAllowed
  | ConversationTooLarge
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const peopleIds = yield* setWithActor(member, userIds);
    const drizzle = drizzleOf(yield* Database);
    const memberRows = yield* readMemberRows(drizzle, member.workspaceId, peopleIds);
    yield* checkPeople(drizzle, {
      workspaceId: member.workspaceId,
      actorUserId: member.userId,
      peopleIds,
      namedUserIds: peopleIds.filter((userId) => userId !== member.userId),
      memberRows,
    });
    const id = yield* findByPeopleKey(drizzle, member.workspaceId, peopleKey(peopleIds));
    if (id === undefined) {
      return null;
    }
    const [conversation] = yield* selectConversations(
      drizzle,
      member.workspaceId,
      member.userId,
      eq(channels.id, id),
    );
    return conversation ?? null;
  }).pipe(Effect.withSpan("findConversation"));

/**
 * Starts the conversation of `{member} ∪ userIds`, or opens the one they
 * already have, in one transaction, and shows it in the member's own list
 * from now on. No `userIds` means the member's notes, which always exist.
 *
 * It locks the member rows of every person of the set (the lock order in
 * `workspaces.ts`), then checks them ({@link checkPeople}): a person named
 * who is not an active member fails with {@link WorkspaceMemberNotFound},
 * a set the rule refuses with {@link ConversationNotAllowed}, and more
 * than `conversationPeopleLimit` people with {@link ConversationTooLarge}.
 *
 * Opening an existing one tells nobody: the others' lists do not change.
 * A new one shows in theirs with its first entry.
 */
export const startConversation = (
  member: WorkspaceMember,
  userIds: ReadonlyArray<string>,
): Effect.Effect<
  StartedConversation,
  | NotAWorkspaceMember
  | WorkspaceMemberNotFound
  | ConversationNotAllowed
  | ConversationTooLarge
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const peopleIds = yield* setWithActor(member, userIds);
    const key = peopleKey(peopleIds);
    const drizzle = drizzleOf(yield* Database);
    const write = inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const memberRows = yield* lockMemberRows(tx, member.workspaceId, peopleIds);
        yield* checkPeople(tx, {
          workspaceId: member.workspaceId,
          actorUserId: member.userId,
          peopleIds,
          namedUserIds: peopleIds.filter((userId) => userId !== member.userId),
          memberRows,
        });
        const existing = yield* findByPeopleKey(tx, member.workspaceId, key);
        const channelId =
          existing ?? (yield* createConversation(tx, member.workspaceId, member.userId, peopleIds));
        yield* openFor(tx, member.workspaceId, channelId, member.userId);
        return {
          conversation: yield* readConversation(tx, member.workspaceId, member.userId, channelId),
          created: existing === undefined,
        };
      }),
    );
    return yield* retryIfRaced(write);
  }).pipe(Effect.withSpan("startConversation"));

/** A history line's row, for {@link addConversationPeople}. */
const historyLine = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly sequence: number;
  readonly authorUserId: string;
  readonly event: PeopleAddedEvent;
}) => ({
  workspaceId: input.workspaceId,
  channelId: input.channelId,
  sequence: input.sequence,
  authorUserId: input.authorUserId,
  // Made here, not by a client: no request can write a history line.
  clientMessageId: crypto.randomUUID(),
  text: "",
  kind: "people-added" as const,
  event: input.event,
});

/**
 * Adds `userIds` to the conversation `access` names, which makes the
 * conversation of the larger set (or opens the one that set already has);
 * the original conversation stays as it is, with its people, and keeps
 * working. In one transaction:
 *
 * 1. `lockChannel` locks the member rows of the whole larger set, in the
 *    lock order in `workspaces.ts`, then the original conversation's row
 *    (the only existing channel row it locks; the new one is its own
 *    insert), and refuses an actor who is no longer in it;
 * 2. the larger set is checked ({@link checkPeople}): someone named who is
 *    not an active member fails with {@link WorkspaceMemberNotFound}, and
 *    someone of the original who left the workspace makes the set fail
 *    with {@link ConversationNotAllowed}, as a guest who shares no channel
 *    with someone does;
 * 3. if the larger set already has a conversation, it is opened for the
 *    actor and nothing else is written (`created: false`), so a retry of
 *    the same call, or the same call from someone else, copies nothing
 *    twice;
 * 4. otherwise the conversation is created and, with `history: "shared"`,
 *    the original's entries are copied into it in one statement: the same
 *    sequences, authors, times, client ids, kinds and events (earlier
 *    history lines included), with new ids. More than
 *    `conversationHistoryCopyLimit` entries fail with
 *    {@link ConversationHistoryTooLong} before anything is written, never
 *    a silent cut;
 * 5. a history line is added to the new conversation and to the original,
 *    each at its next sequence.
 *
 * Not for a channel that is not a conversation ({@link NoChannelAccess}),
 * nor for the actor's notes (`canAddPeopleToConversation`,
 * {@link WorkspaceRoleNotAllowed}).
 */
export const addConversationPeople = (
  access: ChannelAccess,
  userIds: ReadonlyArray<string>,
  history: "shared" | "none",
): Effect.Effect<
  PeopleAddedToConversation,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | WorkspaceMemberNotFound
  | ConversationNotAllowed
  | ConversationTooLarge
  | ConversationHistoryTooLong
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (access.kind !== "conversation") {
      return yield* new NoChannelAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    // The people of a conversation never change, so they need no lock.
    const original = yield* drizzle
      .select({ userId: conversationPeople.userId })
      .from(conversationPeople)
      .where(
        and(
          eq(conversationPeople.workspaceId, access.workspaceId),
          eq(conversationPeople.channelId, access.channelId),
        ),
      )
      .pipe(
        Effect.mapError(toDatabaseError),
        Effect.map((rows) => rows.map((row) => row.userId)),
      );
    if (!canAddPeopleToConversation({ peopleCount: original.length })) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const namedUserIds = sortedUserIds(userIds).filter((userId) => !original.includes(userId));
    const peopleIds = sortedUserIds([...original, ...namedUserIds]);
    if (peopleIds.length > conversationPeopleLimit) {
      return yield* new ConversationTooLarge();
    }
    const key = peopleKey(peopleIds);
    const write = inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, memberRows } = yield* lockChannel(
          tx,
          access,
          peopleIds.filter((userId) => userId !== access.userId),
        );
        yield* checkPeople(tx, {
          workspaceId: access.workspaceId,
          actorUserId: actor.userId,
          peopleIds,
          namedUserIds,
          memberRows,
        });
        const existing = yield* findByPeopleKey(tx, access.workspaceId, key);
        if (existing !== undefined) {
          yield* openFor(tx, access.workspaceId, existing, actor.userId);
          return {
            conversation: yield* readConversation(tx, access.workspaceId, actor.userId, existing),
            created: false,
            historyLines: null,
          };
        }
        // The number of entries too: sequences have no gaps, and this
        // transaction holds the original's lock.
        const originalLatest = yield* readLatestSequence(tx, access);
        if (history === "shared" && originalLatest > conversationHistoryCopyLimit) {
          return yield* new ConversationHistoryTooLong();
        }
        const channelId = yield* createConversation(
          tx,
          access.workspaceId,
          actor.userId,
          peopleIds,
        );
        if (history === "shared") {
          yield* tx
            .insert(messages)
            .select(
              tx
                .select({
                  workspaceId: sql<string>`${access.workspaceId}::uuid`.as("workspace_id"),
                  channelId: sql<string>`${channelId}::uuid`.as("channel_id"),
                  sequence: messages.sequence,
                  authorUserId: messages.authorUserId,
                  clientMessageId: messages.clientMessageId,
                  text: messages.text,
                  createdAt: messages.createdAt,
                  kind: messages.kind,
                  event: messages.event,
                })
                .from(messages)
                .where(
                  and(
                    eq(messages.workspaceId, access.workspaceId),
                    eq(messages.channelId, access.channelId),
                  ),
                ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        const event: PeopleAddedEvent = {
          addedUserIds: namedUserIds,
          sharedHistory: history === "shared",
        };
        const lines = {
          original: originalLatest + 1,
          conversation: (history === "shared" ? originalLatest : 0) + 1,
        };
        yield* tx
          .insert(messages)
          .values([
            historyLine({
              workspaceId: access.workspaceId,
              channelId: access.channelId,
              sequence: lines.original,
              authorUserId: actor.userId,
              event,
            }),
            historyLine({
              workspaceId: access.workspaceId,
              channelId,
              sequence: lines.conversation,
              authorUserId: actor.userId,
              event,
            }),
          ])
          .pipe(Effect.mapError(toDatabaseError));
        yield* openFor(tx, access.workspaceId, channelId, actor.userId);
        return {
          conversation: yield* readConversation(tx, access.workspaceId, actor.userId, channelId),
          created: true,
          historyLines: lines,
        };
      }),
    );
    return yield* retryIfRaced(write);
  }).pipe(Effect.withSpan("addConversationPeople"));

/**
 * Hides the conversation from the person's own list until its next entry:
 * their `hidden_after_sequence` becomes its latest sequence, read while
 * holding its lock, so a message sent at the same moment either is older
 * (and hidden) or brings it back. Nobody else's list changes. Not for a
 * channel that is not a conversation ({@link NoChannelAccess}), nor for the
 * person's notes (`canHideConversation`, {@link WorkspaceRoleNotAllowed}).
 */
export const hideConversation = (
  access: ChannelAccess,
): Effect.Effect<
  void,
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (access.kind !== "conversation") {
      return yield* new NoChannelAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor } = yield* lockChannel(tx, access, []);
        const people = yield* tx
          .select({ userId: conversationPeople.userId })
          .from(conversationPeople)
          .where(
            and(
              eq(conversationPeople.workspaceId, access.workspaceId),
              eq(conversationPeople.channelId, access.channelId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (!canHideConversation({ peopleCount: people.length })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const latest = yield* readLatestSequence(tx, access);
        return yield* tx
          .update(conversationPeople)
          .set({ hiddenAfterSequence: latest })
          .where(
            and(
              eq(conversationPeople.workspaceId, access.workspaceId),
              eq(conversationPeople.channelId, access.channelId),
              eq(conversationPeople.userId, actor.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("hideConversation"));

/**
 * The active members, but the asker, whom the asker may start a one-to-one
 * with (`canConverse` on the pair), by name: for the people picker. A guest
 * gets only the people who share a channel with them; anyone else gets
 * every non-guest and the guests who share a channel with them. Empty for
 * an asker who is no longer an active member. This is a read, so it trusts
 * `member` from this request.
 */
export const listConversationCandidates = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<ConversationCandidateDetails>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [asker] = yield* readMemberRows(drizzle, member.workspaceId, [member.userId]);
    if (asker?.isActive !== true) {
      return [];
    }
    const askerChannels =
      (yield* readChannelIdsOf(drizzle, member.workspaceId, [member.userId])).get(member.userId) ??
      [];
    const askerPerson: PersonForConversation = {
      userId: asker.userId,
      role: asker.role,
      channelIds: askerChannels,
    };
    // Only the channels each person shares with the asker: all the pair
    // rule looks at.
    const shared =
      askerChannels.length === 0
        ? []
        : yield* drizzle
            .select({ userId: channelMembers.userId, channelId: channelMembers.channelId })
            .from(channelMembers)
            .where(
              and(
                eq(channelMembers.workspaceId, member.workspaceId),
                inArray(channelMembers.channelId, askerChannels),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    const people = yield* (
      drizzle
        .select({
          userId: workspaceMembers.userId,
          name: users.name,
          email: users.email,
          image: users.image,
          role: workspaceMembers.role,
        })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(and(eq(workspaceMembers.workspaceId, member.workspaceId), activeMember))
        // The user id breaks ties between people with the same name.
        .orderBy(asc(users.name), asc(workspaceMembers.userId))
        .pipe(Effect.mapError(toDatabaseError))
    );
    return people.filter(
      (person) =>
        person.userId !== member.userId &&
        canConverse([
          askerPerson,
          {
            userId: person.userId,
            role: person.role,
            channelIds: shared
              .filter((row) => row.userId === person.userId)
              .map((row) => row.channelId),
          },
        ]),
    );
  }).pipe(Effect.withSpan("listConversationCandidates"));
