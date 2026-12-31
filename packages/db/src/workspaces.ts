import { type RetentionChoice, retentionForever } from "@zeke/shared/messageRetention";
import { uuidPattern } from "@zeke/shared/uuids";
import { generalChannelName } from "@zeke/shared/channelNames";
import { canRenameWorkspace } from "@zeke/shared/workspacePermissions";
import { and, type AnyColumn, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  type WorkspaceRole,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { latestSequenceOf } from "./latestSequence.ts";

/**
 * Workspaces and who belongs to them.
 *
 * The isolation rule (AGENTS.md design decision 1) lives here, in
 * {@link findWorkspaceMember}: it reads the caller's own row in
 * `workspace_members` and is the only way to get a {@link WorkspaceMember}.
 * Code outside this package cannot build one by hand.
 *
 * The rule for every later feature: an operation that touches a workspace's
 * data takes a `WorkspaceMember`, never a bare workspace id. Holding one
 * proves the membership was checked against our rows; the workspace, the
 * person and their role all come from it. An operation on one channel's
 * data goes one step further and takes the `ChannelAccess` that
 * `findChannelAccess` in `channels.ts` builds from a `WorkspaceMember`.
 *
 * A member row counts only while it is active ({@link activeMember}): a
 * guest whose end date has passed is not a member for any check, here or in
 * the writes in `members.ts`, `invites.ts` and `channels.ts`.
 */

/**
 * The one condition for "this `workspace_members` row is a member right
 * now": no end date, or an end date still ahead by Postgres' clock. Only a
 * guest row can have an end date. Every check of a member row uses this, so
 * an expired guest is refused everywhere at once.
 *
 * `now()` is the start of the current transaction, so every statement in
 * one transaction agrees on it.
 */
export const activeMember = sql`(${workspaceMembers.accessEndsAt} is null or ${workspaceMembers.accessEndsAt} > now())`;

/** A workspace as one person sees it: with their own role in it. */
export interface WorkspaceOfMember {
  readonly id: string;
  readonly name: string;
  readonly role: WorkspaceRole;
  /** Its "Show link previews" switch (`linkPreviews.ts`). */
  readonly linkPreviews: boolean;
  /** How long it keeps messages (`messageRetention.ts`). */
  readonly messageRetention: RetentionChoice;
  /** Whether its docs may have public links (`docPublicLinks.ts`). */
  readonly publicDocLinksEnabled: boolean;
  /**
   * Its picture's version while it has one (`workspaceIcons.ts`), or
   * `null` for none.
   */
  readonly iconVersion: number | null;
}

/**
 * A workspace's `iconVersion` as {@link WorkspaceOfMember} has it: `null`
 * while it has no picture, so a counter left by a removed picture never
 * names one.
 */
export const iconVersionOf = sql<
  number | null
>`case when ${workspaces.iconKey} is null then null else ${workspaces.iconVersion} end`;

/**
 * Proof that a person is a member of a workspace, with their role, as our
 * rows said when it was read. Only this package's membership/access lookups
 * (`findWorkspaceMember`, `findChannelAccessForUser`, `findDocAccessForUser`,
 * `findSpaceAccessForUser`) build one.
 *
 * The class is not exported (`index.ts` exports its type only), so code
 * outside the package cannot call `new`. The `private declare` brand exists
 * only for TypeScript: it makes the type nominal, so a plain object with the
 * same fields cannot stand in for it.
 */
class WorkspaceMember {
  declare private readonly brand: never;

  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;

  constructor(fields: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly role: WorkspaceRole;
  }) {
    this.workspaceId = fields.workspaceId;
    this.userId = fields.userId;
    this.role = fields.role;
    Object.freeze(this);
  }
}

export type { WorkspaceMember };

/**
 * Package-internal constructor for {@link WorkspaceMember} from a freshly
 * verified active `workspace_members` row (`channels.ts`, `docs.ts`). Never
 * exported from `index.ts`.
 */
export const makeWorkspaceMember = (fields: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
}): WorkspaceMember => new WorkspaceMember(fields);

/**
 * The person is not a member of the workspace. It is the same error whether
 * the workspace does not exist or the person simply has no row in it, so a
 * caller cannot learn which workspaces exist.
 */
export class NotAWorkspaceMember extends Schema.TaggedError<
  NotAWorkspaceMember,
  { readonly brand: unique symbol }
>()("NotAWorkspaceMember", {}) {}

/** The member's role does not allow this operation. */
export class WorkspaceRoleNotAllowed extends Schema.TaggedError<
  WorkspaceRoleNotAllowed,
  { readonly brand: unique symbol }
>()("WorkspaceRoleNotAllowed", {}) {}

/**
 * The shape of a Postgres `uuid` (`uuidPattern` of `@zeke/shared/uuids`).
 * A value of another shape is not sent to Postgres, which would fail the
 * query with an error in place of an answer.
 */
export const uuidShape = uuidPattern;

/**
 * Creates a workspace and makes `userId` its owner, with its "general"
 * channel and the owner in it, and the owner's notes, in one transaction:
 * either every row is written or none is.
 */
export const createWorkspace = (input: {
  readonly name: string;
  readonly userId: string;
}): Effect.Effect<WorkspaceOfMember, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [workspace] = yield* tx
          .insert(workspaces)
          .values({ name: input.name, createdBy: input.userId })
          .returning({ id: workspaces.id, name: workspaces.name })
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined) {
          // `insert ... returning` gives back the row it wrote.
          return yield* Effect.die(new Error("Creating a workspace returned no row."));
        }
        yield* tx
          .insert(workspaceMembers)
          .values({ workspaceId: workspace.id, userId: input.userId, role: "owner" })
          .pipe(Effect.mapError(toDatabaseError));
        const [general] = yield* tx
          .insert(channels)
          .values({
            workspaceId: workspace.id,
            name: generalChannelName,
            visibility: "public",
            isGeneral: true,
            createdBy: input.userId,
          })
          .returning({ id: channels.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (general === undefined) {
          return yield* Effect.die(new Error("Creating a general channel returned no row."));
        }
        // The read position starts at 0, the new channel's latest sequence.
        yield* tx
          .insert(channelMembers)
          .values({ channelId: general.id, workspaceId: workspace.id, userId: input.userId })
          .pipe(Effect.mapError(toDatabaseError));
        yield* restoreConversations(tx, workspace.id, input.userId);
        const created: WorkspaceOfMember = {
          id: workspace.id,
          name: workspace.name,
          role: "owner",
          linkPreviews: true,
          messageRetention: retentionForever,
          publicDocLinksEnabled: true,
          iconVersion: null,
        };
        return created;
      }),
    );
  }).pipe(Effect.withSpan("createWorkspace"));

/**
 * The workspaces `userId` is a member of, each with their own role in it,
 * oldest first. A workspace where they are a guest whose end date has
 * passed is not listed.
 */
export const listWorkspacesOf = (
  userId: string,
): Effect.Effect<ReadonlyArray<WorkspaceOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* (
      drizzle
        .select({
          id: workspaces.id,
          name: workspaces.name,
          role: workspaceMembers.role,
          linkPreviews: workspaces.linkPreviews,
          messageRetention: sql<RetentionChoice>`coalesce(${workspaces.messageRetention}, 'forever')`,
          publicDocLinksEnabled: workspaces.publicDocLinksEnabled,
          iconVersion: iconVersionOf,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .where(and(eq(workspaceMembers.userId, userId), activeMember))
        // The id breaks ties between workspaces created in the same instant.
        .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
        .pipe(Effect.mapError(toDatabaseError))
    );
  }).pipe(Effect.withSpan("listWorkspacesOf"));

/**
 * The isolation check: reads `userId`'s row in `workspace_members` for
 * `workspaceId` and returns it as a {@link WorkspaceMember}.
 *
 * Fails with {@link NotAWorkspaceMember} when there is no such row, whether
 * the workspace does not exist or the person is not in it, when the row is
 * a guest's whose end date has passed, and also when `workspaceId` is not a
 * uuid at all. A member row exists only while its
 * workspace does (deleting the workspace deletes its members), so the row
 * alone proves both.
 */
export const findWorkspaceMember = (input: {
  readonly workspaceId: string;
  readonly userId: string;
}): Effect.Effect<WorkspaceMember, NotAWorkspaceMember | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return yield* new NotAWorkspaceMember();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        workspaceId: workspaceMembers.workspaceId,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, input.workspaceId),
          eq(workspaceMembers.userId, input.userId),
          activeMember,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    return new WorkspaceMember(row);
  }).pipe(Effect.withSpan("findWorkspaceMember"));

/**
 * The lock order. Every write in this package that locks rows takes them in
 * this order, so two transactions can never each hold a row the other waits
 * for (Postgres would abort one of them as a deadlock):
 *
 * 1. at most one `workspace_invites` row (`revokeWorkspaceInvite` and
 *    `acceptInvite` in `invites.ts`);
 * 2. then `workspace_members` rows, only through {@link lockMemberRows} or
 *    {@link lockEveryMemberRow}, which lock them in one statement in user
 *    id order;
 * 3. then at most one `channels` row (every write to one channel in
 *    `channels.ts` locks it, so writes to the same channel take turns);
 *    the one write that takes two, a Slack DM merged into the Zeke DM of
 *    the same people (`slackDmMerge.ts`), takes them in `id` order;
 * 4. then `channel_members` rows, which are only inserted or deleted for
 *    people whose `workspace_members` row the write locked in step 2.
 *
 * Sending a message (`messages.ts`) takes steps 2 and 3 for the sender
 * alone, then reads and inserts `messages` rows of that channel only. Its
 * insert takes a share lock on the channel row it already holds and on the
 * author's `users` row, which no write in this package locks. A connected
 * agent's send then locks its connection and the conversation opened to it
 * (`agentMessages.ts`); what changes those holds no member or channel row
 * that a send could be waiting for.
 *
 * Doc writes (`docs.ts`) lock member rows (step 2), then one `docs` row.
 * Space writes (`spaces.ts`) lock member rows (step 2), then their `spaces`
 * rows, then `docs` (or `space_members`); no write locks `docs` before
 * `spaces`. Several `spaces` rows are locked in one statement in id order:
 * by a departure, the editors sweep, and a doc moved out of a Space.
 * A write that takes several `docs` rows (arranging, a doc put in a place,
 * a folder's or a Space's deletion) first locks every place those rows are
 * in: the `spaces` row `FOR UPDATE`, or for a person's own docs their member
 * row. A move locks the place the doc leaves as well as the one it enters,
 * since it holds the doc while it writes to others (`placeOrder.ts`).
 * A person's own order of Spaces locks their `space_members` rows in Space
 * id order after their member row.
 * Turning a doc's public link on puts the `workspaces` row `FOR SHARE`
 * between the two, and the workspace's public links switch locks the
 * actor's member row, then the `workspaces` row `FOR NO KEY UPDATE`, and
 * locks no doc (`docPublicLinks.ts`). The connected agents switch writes
 * rows of every member's, so it locks all the workspace's member rows, then
 * the `workspaces` row `FOR NO KEY UPDATE`, then connections. Approving an
 * agent locks the person's own member rows (`FOR KEY SHARE`, of all their
 * workspaces, in workspace id order), then those `workspaces` rows
 * `FOR SHARE`, then its connection (`agentConnections.ts`).
 *
 * Starring or unstarring (`setChannelFavorite` in `channelFavorites.ts`)
 * takes step 3 (`channels` with `FOR KEY SHARE`) before step 4
 * (`channel_members` with `FOR SHARE`), then writes `channel_favorites`.
 *
 * The Slack writes (`slackConnections.ts`, `slackPeople.ts`,
 * `slackChannels.ts`, `slackLinks.ts`) lock their member rows (step 2:
 * the actor's, and for an admin's choice of a member in the People tab
 * that member's too, in the same statement), then, for a link to an
 * existing channel only, its channel row (step 3, through `lockChannel`),
 * then the workspace's Slack lock (`lockSlackOf` in `slackLock.ts`, a
 * Postgres advisory lock keyed by the workspace), then their Slack rows:
 * the one combined list is in the header of `slackConnections.ts`. Only
 * those writes take the Slack lock, and none waits for a member or
 * channel row while holding it (inserts take share locks on rows the
 * write already holds, or created), so a write that locks member or
 * channel rows can never wait in a circle with it. It sits after steps 2
 * and 3, not before, so a Slack write never holds it while waiting for a
 * member row that a removal holds, or a channel row a send holds. Leaving
 * and being removed delete the person's Slack rows after their member row
 * (`takeSlackTokensOf`), taking the workspace's Slack lock (`lockSlackOf`)
 * first so removal serializes with every Slack write (including shared DM
 * links) in the header's lock order. A write that makes someone with no
 * active row active ends their Slack matches the same way, last
 * (`endSlackMatchesOf`).
 *
 * Conversations (`conversations.ts`) keep the same order: starting one, or
 * adding people to one, locks the member rows of the whole set of people
 * (step 2) before anything else, and adding people then locks the one
 * existing conversation it starts from (step 3); the conversation it
 * creates is its own new row. {@link restoreConversations} inserts
 * `channel_members` rows of several conversations for one person whose
 * member row the write holds: each insert takes a share lock on its
 * conversation row, and no write that locks a conversation row (step 3)
 * then waits for a member row, so this cannot deadlock either.
 *
 * What a write does after these locks (inserting a new row, or renaming the
 * `workspaces` row) waits on no row that another write holds while it waits
 * for one of these. Inserting a `channel_members` row also takes a share
 * lock on its channel and member rows (the foreign keys' check), which is
 * steps 2 and 3 in the same order. Removing someone from a workspace locks
 * their member row (step 2) before its foreign key deletes their
 * `channel_members` rows (step 4), so it keeps the order too. Code added
 * later that locks rows must keep this order.
 */

const lockMemberRowsWhere = (tx: Transaction, which: SQL | undefined) =>
  tx
    .select({
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      isActive: sql<boolean>`${activeMember}`,
    })
    .from(workspaceMembers)
    .where(which)
    .orderBy(asc(workspaceMembers.userId))
    .for("update")
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Locks the `workspace_members` rows of `userIds` in one workspace until the
 * transaction ends, and reads them with whether each is active. Another
 * write to the same rows waits, so what this reads stays true until the
 * transaction commits. A person with no row is simply missing from the
 * result. See the lock order above.
 *
 * A user id with a NUL character matches nobody and is left out without
 * being sent: Postgres text cannot hold NUL and would fail the whole
 * statement, which would read as a database outage. Such an id can arrive
 * in a request path, as `%00`.
 */
export const lockMemberRows = (
  tx: Transaction,
  workspaceId: string,
  userIds: ReadonlyArray<string>,
) => {
  const storableUserIds = userIds.filter((userId) => !userId.includes("\u0000"));
  if (storableUserIds.length === 0) {
    return Effect.succeed([]);
  }
  return lockMemberRowsWhere(
    tx,
    and(
      eq(workspaceMembers.workspaceId, workspaceId),
      inArray(workspaceMembers.userId, storableUserIds),
    ),
  );
};

/** {@link lockMemberRows} for everyone in the workspace, also guests whose access ended. */
export const lockEveryMemberRow = (tx: Transaction, workspaceId: string) =>
  lockMemberRowsWhere(tx, eq(workspaceMembers.workspaceId, workspaceId));

/**
 * Locks the member rows of the actor `userId` and of `otherUserIds` in one
 * statement ({@link lockMemberRows}) and refuses an actor who is no longer
 * active with {@link NotAWorkspaceMember}. Doc and Space writes start here.
 */
export const lockActorAmong = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  otherUserIds: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const memberRows = yield* lockMemberRows(tx, workspaceId, [userId, ...otherUserIds]);
    const actor = memberRows.find((row) => row.userId === userId);
    if (actor === undefined || !actor.isActive) {
      return yield* new NotAWorkspaceMember();
    }
    return { actor, memberRows };
  });

/**
 * The re-check every write starts with. `member` was read earlier in the
 * request, so the write locks the person's row and reads their role again:
 * someone removed in between, or a guest whose end date passed, fails with
 * {@link NotAWorkspaceMember}, and someone demoted acts with their new role.
 */
export const lockActor = (tx: Transaction, member: WorkspaceMember) =>
  Effect.gen(function* () {
    const [row] = yield* lockMemberRows(tx, member.workspaceId, [member.userId]);
    if (row === undefined || !row.isActive) {
      return yield* new NotAWorkspaceMember();
    }
    return { userId: row.userId, role: row.role };
  });

/**
 * Adds `userId` to the workspace's "general" channel, if they are not in it
 * already. Call it inside the write that makes them an owner, admin or
 * member (`isAlwaysInGeneral`), after locking their `workspace_members` row:
 * the lock order above. Every workspace has a general channel from the
 * moment it is created (or from the backfill migration, for older ones), so
 * a missing one is a bug.
 */
export const addToGeneralChannel = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const [general] = yield* tx
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.workspaceId, workspaceId), eq(channels.isGeneral, true)))
      .pipe(Effect.mapError(toDatabaseError));
    if (general === undefined) {
      return yield* Effect.die(new Error("A workspace has no general channel."));
    }
    return yield* tx
      .insert(channelMembers)
      .values({
        channelId: general.id,
        workspaceId,
        userId,
        // What "general" said before they joined is not new to them.
        lastReadSequence: latestSequenceOf(workspaceId, general.id),
      })
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
  });

/**
 * User ids, each once, sorted by plain UTF-16 code unit order: never a
 * locale's, which could change between versions and give one set of people
 * two keys.
 */
export const sortedUserIds = (userIds: ReadonlyArray<string>) =>
  [...new Set(userIds)].toSorted((first, second) => (first < second ? -1 : 1));

/**
 * The people key of a conversation: the user ids of its people, sorted
 * ({@link sortedUserIds}) and written as a JSON array, which no id can make
 * ambiguous. The unique index on `(workspace_id, people_key)` holds one
 * conversation per set. The backfill migration of notes and
 * {@link peopleKeyOfOne} write the same text for one id (`array_to_json`);
 * keep them in step.
 */
export const peopleKey = (userIds: ReadonlyArray<string>) => JSON.stringify(sortedUserIds(userIds));

/** {@link peopleKey} of the one id in `userId`, written in SQL, as the backfill of notes does. */
export const peopleKeyOfOne = (userId: AnyColumn | SQL) =>
  sql`array_to_json(array[${userId}])::text`;

const slackPersonKeyPrefix = "slack:";

const slackPersonKey = (slackPersonId: string) => `${slackPersonKeyPrefix}${slackPersonId}`;

const isSlackPersonKey = (entry: string) =>
  entry.startsWith(slackPersonKeyPrefix) &&
  uuidShape.test(entry.slice(slackPersonKeyPrefix.length));

const slackPersonIdOfKey = (entry: string): string | null =>
  isSlackPersonKey(entry) ? entry.slice(slackPersonKeyPrefix.length) : null;

/**
 * The people key of a conversation with Zeke members and optional
 * Slack-only participants (`slack:<uuid>`), sorted identically to
 * {@link peopleKey}. Pure Zeke conversations produce the exact same key
 * as {@link peopleKey}.
 */
export const conversationPeopleKey = (input: {
  readonly userIds: ReadonlyArray<string>;
  readonly slackPersonIds?: ReadonlyArray<string>;
}) =>
  peopleKey([...input.userIds, ...(input.slackPersonIds ?? []).map((id) => slackPersonKey(id))]);

const decodePeopleKey = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/**
 * Splits a conversation's `people_key` into Zeke `userIds` and Slack-only
 * `slackPersonIds`. The key is fixed when the conversation is made (or
 * updated when a Slack-only teammate is matched to a Zeke user) and
 * outlives a deleted account, whose `conversation_people` row the foreign
 * key deletes, so the key is what says who a conversation is between.
 * Kept as the sole exported decoder so callers always choose Zeke user ids
 * vs Slack-only ids deliberately.
 */
export const splitPeopleKey = (
  key: string,
): { readonly userIds: ReadonlyArray<string>; readonly slackPersonIds: ReadonlyArray<string> } => {
  const userIds: Array<string> = [];
  const slackPersonIds: Array<string> = [];
  for (const entry of decodePeopleKey(key)) {
    const slackId = slackPersonIdOfKey(entry);
    if (slackId === null) {
      userIds.push(entry);
    } else {
      slackPersonIds.push(slackId);
    }
  }
  return { userIds, slackPersonIds };
};

/**
 * Gives `userId` back their conversations in the workspace, inside the
 * write that makes them an active member (`createWorkspace`, `acceptInvite`,
 * after locking their `workspace_members` row: the lock order above):
 *
 * 1. their notes, the conversation with only themselves, if they have
 *    none yet (a new member);
 * 2. a `channel_members` row for every conversation that names them in
 *    `conversation_people`, which leaving the workspace deleted while
 *    keeping them in its people. So a person who rejoins finds their
 *    conversations working again.
 */
export const restoreConversations = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const [notes] = yield* (
      tx
        .insert(channels)
        .values({
          workspaceId,
          kind: "conversation",
          visibility: "private",
          peopleKey: peopleKey([userId]),
          createdBy: userId,
        })
        // Their notes from an earlier membership, kept in `conversation_people`.
        .onConflictDoNothing({ target: [channels.workspaceId, channels.peopleKey] })
        .returning({ id: channels.id })
        .pipe(Effect.mapError(toDatabaseError))
    );
    if (notes !== undefined) {
      yield* tx
        .insert(conversationPeople)
        .values({ channelId: notes.id, workspaceId, userId, hiddenAfterSequence: -1 })
        .pipe(Effect.mapError(toDatabaseError));
    }
    const theirs = tx
      .select({
        channelId: conversationPeople.channelId,
        workspaceId: conversationPeople.workspaceId,
        userId: conversationPeople.userId,
      })
      .from(conversationPeople)
      .where(
        and(
          eq(conversationPeople.workspaceId, workspaceId),
          eq(conversationPeople.userId, userId),
          eq(conversationPeople.pendingSlackDm, false),
        ),
      );
    // Each row's read position starts at 0, a conversation's start
    // (`readPositions.ts`): what was said while they were away was said to them.
    return yield* tx
      .insert(channelMembers)
      .select(theirs)
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
  });

/**
 * A guest end date that cannot be set: the person or the link is not a
 * guest's, or the date is not in the future by Postgres' clock. Setting a
 * guest's date (`members.ts`) and creating a guest link (`invites.ts`) both
 * fail with it.
 */
export class InvalidGuestAccessEnd extends Schema.TaggedError<
  InvalidGuestAccessEnd,
  { readonly brand: unique symbol }
>()("InvalidGuestAccessEnd", {}) {}

/** Whether `date` is later than Postgres' `now()`, the clock every check uses. */
export const isInTheFuture = (db: EffectPgDatabase | Transaction, date: Date) =>
  Effect.gen(function* () {
    const result = yield* db
      .execute<{ is_future: boolean }>(
        sql`select ${date.toISOString()}::timestamptz > now() as is_future`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0]?.is_future === true;
  });

/**
 * Renames the member's workspace. Only the owner may (`canRenameWorkspace`),
 * as their row says inside the write ({@link lockActor}). When the person or
 * the workspace is gone, it fails with {@link NotAWorkspaceMember}.
 */
export const renameWorkspace = (
  member: WorkspaceMember,
  name: string,
): Effect.Effect<
  WorkspaceOfMember,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canRenameWorkspace(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [workspace] = yield* (
          tx
            .update(workspaces)
            // `updated_at` is stamped by the column's `$onUpdate`, with this
            // process's clock.
            .set({ name })
            .where(eq(workspaces.id, member.workspaceId))
            .returning({
              id: workspaces.id,
              name: workspaces.name,
              linkPreviews: workspaces.linkPreviews,
              messageRetention: workspaces.messageRetention,
              publicDocLinksEnabled: workspaces.publicDocLinksEnabled,
              iconVersion: iconVersionOf,
            })
            .pipe(Effect.mapError(toDatabaseError))
        );
        if (workspace === undefined) {
          return yield* new NotAWorkspaceMember();
        }
        return {
          id: workspace.id,
          name: workspace.name,
          role: actor.role,
          linkPreviews: workspace.linkPreviews,
          messageRetention: workspace.messageRetention ?? retentionForever,
          publicDocLinksEnabled: workspace.publicDocLinksEnabled,
          iconVersion: workspace.iconVersion,
        };
      }),
    );
  }).pipe(Effect.withSpan("renameWorkspace"));
