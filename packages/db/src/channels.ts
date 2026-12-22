import { normalizeChannelDescription } from "@zeke/shared/channelNames";
import {
  canAddToChannel,
  canBrowseChannels,
  canCreateChannels,
  canJoinChannel,
  canLeaveChannel,
  canRemoveFromChannel,
  canRenameChannel,
  canSeeChannel,
} from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  type ChannelListOptions,
  type ChannelOfMember,
  readChannel,
  selectChannels,
} from "./channelReads.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
  uuidArray,
} from "./Database.ts";
import { WorkspaceMemberNotFound } from "./members.ts";
import {
  type ChannelKind,
  type ChannelVisibility,
  channelMembers,
  channels,
  users,
  type WorkspaceRole,
  workspaceMembers,
} from "./schema.ts";
import { latestSequenceOf } from "./latestSequence.ts";
import {
  activeMember,
  lockActor,
  lockMemberRows,
  makeWorkspaceMember,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

export {
  type ChannelListOptions,
  channelListQuery,
  type ChannelOfMember,
  readChannel,
} from "./channelReads.ts";

/**
 * Channels: creating, listing, renaming, joining and leaving them, and the
 * people in each.
 *
 * The channel check lives here, in {@link findChannelAccess}: it is the only
 * way to get a {@link ChannelAccess}, as `findWorkspaceMember` is the only
 * way to get a `WorkspaceMember`. The rule for every later feature: an
 * operation on one channel's data (its people here, its messages in
 * `messages.ts`) takes a `ChannelAccess`, never a bare channel id. Holding
 * one proves the person is an active member of the workspace and may see
 * the channel, and says whether they are in it (`isInChannel`) or only see
 * it because it is public and they are not a guest.
 *
 * Every refusal to see a channel is the one error {@link NoChannelAccess}:
 * a channel that does not exist, an id that is not a uuid, a channel of
 * another workspace, and a private channel the person is not in all look
 * the same, to owners and admins as well.
 *
 * Every write runs in one transaction that locks the rows it reads, in the
 * lock order next to `lockMemberRows` in `workspaces.ts`: the people's
 * `workspace_members` rows, then the channel row, then reads who is in the
 * channel. It asks the permission functions in
 * `@zeke/shared/workspacePermissions` with what it just read, and only then
 * writes. Every statement is scoped by the workspace id.
 *
 * A conversation (`conversations.ts`) is a channel row of another kind, so
 * the channel check and `lockChannel` serve it unchanged: it is private, so
 * only the people in it see it. The lists here hold only channels of the
 * kind `channel`, and the channel actions (rename, join, leave, add,
 * remove) refuse a conversation with `WorkspaceRoleNotAllowed` for someone
 * in it, before anything else, and with `NoChannelAccess` for anyone else,
 * as for any private channel.
 */

/**
 * Proof that a person may see one channel, with what the later checks need,
 * as our rows said when it was read. Only {@link findChannelAccess} builds
 * one.
 *
 * Like `WorkspaceMember`, the class is not exported (`index.ts` exports its
 * type only), and the `private declare` brand makes the type nominal, so a
 * plain object with the same fields cannot stand in for it.
 */
class ChannelAccess {
  declare private readonly brand: never;

  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
  /** The person's role in the workspace. */
  readonly role: WorkspaceRole;
  /** A named `channel`, or a `conversation` (see `conversations.ts`). */
  readonly kind: ChannelKind;
  readonly visibility: ChannelVisibility;
  readonly isGeneral: boolean;
  readonly isCreator: boolean;
  /**
   * Whether the person is in the channel. `false` means they see it only
   * because it is public and they are not a guest: they may read it, but
   * are not in it.
   */
  readonly isInChannel: boolean;
  /**
   * Whether it was archived when this was read: a pre-check only (an
   * upload), since every write reads it again under `lockChannel`.
   */
  readonly isArchived: boolean;

  constructor(fields: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly userId: string;
    readonly role: WorkspaceRole;
    readonly kind: ChannelKind;
    readonly visibility: ChannelVisibility;
    readonly isGeneral: boolean;
    readonly isCreator: boolean;
    readonly isInChannel: boolean;
    readonly isArchived: boolean;
  }) {
    this.workspaceId = fields.workspaceId;
    this.channelId = fields.channelId;
    this.userId = fields.userId;
    this.role = fields.role;
    this.kind = fields.kind;
    this.visibility = fields.visibility;
    this.isGeneral = fields.isGeneral;
    this.isCreator = fields.isCreator;
    this.isInChannel = fields.isInChannel;
    this.isArchived = fields.isArchived;
    Object.freeze(this);
  }
}

export type { ChannelAccess };

/**
 * What the message helpers inside this package need of a channel: its
 * workspace and its id, and whose reading it is (`userId`: their reactions,
 * mentions and seen threads in what is read). A {@link ChannelAccess} is
 * one. So is the scope the Slack writer makes from a `LinkedChannel`
 * (`slackMessages.ts`), which reads as nobody. Never part of this package's
 * exports: every exported operation still takes a `ChannelAccess`, a
 * `WorkspaceMember` or a `LinkedChannel`, so decision 1 holds at the
 * package's edge.
 */
export interface ChannelScope {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
}

/**
 * The person may not see this channel, or it does not exist. One error,
 * holding only its tag, for every case: see the top of this file.
 */
export class NoChannelAccess extends Schema.TaggedError<
  NoChannelAccess,
  { readonly brand: unique symbol }
>()("NoChannelAccess", {}) {}

/**
 * Another channel of the workspace already has this name, private channels
 * included.
 */
export class ChannelNameInUse extends Schema.TaggedError<
  ChannelNameInUse,
  { readonly brand: unique symbol }
>()("ChannelNameInUse", {}) {}

/**
 * The channel is archived, so read-only: no post, edit, reaction, link
 * preview change, Slack retry or new Slack link lands in it. Read under
 * the channel's lock.
 */
export class ChannelArchived extends Schema.TaggedError<
  ChannelArchived,
  { readonly brand: unique symbol }
>()("ChannelArchived", {}) {}

/** The channel has an active Slack link, which stops before it is archived. */
export class ChannelSyncedWithSlack extends Schema.TaggedError<
  ChannelSyncedWithSlack,
  { readonly brand: unique symbol }
>()("ChannelSyncedWithSlack", {}) {}

/** The person to remove is not in this channel. */
export class ChannelMemberNotFound extends Schema.TaggedError<
  ChannelMemberNotFound,
  { readonly brand: unique symbol }
>()("ChannelMemberNotFound", {}) {}

/** A person in a channel, as the channel's member list shows them. */
export interface ChannelMemberDetails {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  /** Their role in the workspace. */
  readonly role: WorkspaceRole;
  /** When they joined the channel. */
  readonly joinedAt: Date;
}

/** The unique index on channel names; see `channels` in `schema.ts`. */
const channelNameIndex = "channels_workspace_id_name_idx";

/** A name already in use becomes {@link ChannelNameInUse}; any other failure stays as it is. */
const nameInUseOr = (error: DatabaseError) =>
  isUniqueViolation(error, channelNameIndex) ? new ChannelNameInUse() : error;

/**
 * The channel check's one query: `userId`'s active member row in
 * `workspaceId`, with each channel `channelIds` (uuids) names there (one
 * row with all nulls for none) and whether they are in it. Exported for its
 * plan test only.
 */
export const channelAccessQuery = (
  db: EffectPgDatabase,
  workspaceId: string,
  userId: string,
  channelIds: ReadonlyArray<string>,
) =>
  db
    .select({
      workspaceId: workspaceMembers.workspaceId,
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      channelId: channels.id,
      kind: channels.kind,
      visibility: channels.visibility,
      isGeneral: channels.isGeneral,
      createdBy: channels.createdBy,
      archivedAt: channels.archivedAt,
      channelMemberUserId: channelMembers.userId,
    })
    .from(workspaceMembers)
    .leftJoin(
      channels,
      and(
        eq(channels.workspaceId, workspaceMembers.workspaceId),
        sql`${channels.id} = any(${uuidArray(channelIds)})`,
      ),
    )
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.workspaceId, workspaceMembers.workspaceId),
        eq(channelMembers.userId, workspaceMembers.userId),
      ),
    )
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        activeMember,
      ),
    );

/** {@link channelAccessQuery}, run. */
const channelAccessRows = (
  workspaceId: string,
  userId: string,
  channelIds: ReadonlyArray<string>,
) =>
  Effect.flatMap(Database, (database) =>
    channelAccessQuery(drizzleOf(database), workspaceId, userId, channelIds),
  ).pipe(Effect.mapError(toDatabaseError));

type ChannelAccessRow = Effect.Success<ReturnType<typeof channelAccessRows>>[number];

/** The access one row of {@link channelAccessRows} gives, or `null` for a channel they may not see. */
const channelAccessOf = (row: ChannelAccessRow): ChannelAccess | null => {
  if (
    row.channelId === null ||
    row.kind === null ||
    row.visibility === null ||
    row.isGeneral === null
  ) {
    return null;
  }
  const isInChannel = row.channelMemberUserId !== null;
  if (!canSeeChannel({ role: row.role, visibility: row.visibility, isInChannel })) {
    return null;
  }
  return new ChannelAccess({
    workspaceId: row.workspaceId,
    channelId: row.channelId,
    userId: row.userId,
    role: row.role,
    kind: row.kind,
    visibility: row.visibility,
    isGeneral: row.isGeneral,
    isCreator: row.createdBy === row.userId,
    isInChannel,
    isArchived: row.archivedAt !== null,
  });
};

/**
 * Combined workspace membership and channel access check in a single query.
 *
 * Keeps the exact error precedence of `findWorkspaceMember` followed by
 * `findChannelAccess`: an invalid workspace id or inactive/missing membership
 * fails with {@link NotAWorkspaceMember} even when `channelId` is invalid,
 * and an active member who cannot see `channelId` fails with
 * {@link NoChannelAccess}. Returns both the verified {@link WorkspaceMember}
 * and {@link ChannelAccess} built from the same row.
 */
export const findChannelAccessForUser = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly channelId: string;
}): Effect.Effect<
  { readonly member: WorkspaceMember; readonly access: ChannelAccess },
  NotAWorkspaceMember | NoChannelAccess | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || input.userId.includes("\u0000")) {
      return yield* new NotAWorkspaceMember();
    }
    const channelIds = uuidShape.test(input.channelId) ? [input.channelId] : [];
    const [row] = yield* channelAccessRows(input.workspaceId, input.userId, channelIds);
    if (row === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    const access = channelAccessOf(row);
    if (access === null) {
      return yield* new NoChannelAccess();
    }
    return {
      member: makeWorkspaceMember({
        workspaceId: row.workspaceId,
        userId: row.userId,
        role: row.role,
      }),
      access,
    };
  }).pipe(Effect.withSpan("findChannelAccessForUser"));

/**
 * The channel check: reads, in one query scoped by `member.workspaceId`,
 * the person's `workspace_members` row again, the channel `channelId`
 * names, and whether the person is in it, then asks `canSeeChannel`.
 *
 * Fails with {@link NotAWorkspaceMember} when the person's member row is
 * gone or no longer active (removed, left, or a guest whose end date passed
 * after `member` was read), so a stale `WorkspaceMember` is refused here
 * and not in each route. That tells the person only about their own
 * membership. Every other refusal is {@link NoChannelAccess}, an id that is
 * not a uuid included, which is never sent to Postgres.
 */
export const findChannelAccess = (
  member: WorkspaceMember,
  channelId: string,
): Effect.Effect<ChannelAccess, NotAWorkspaceMember | NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(channelId)) {
      return yield* new NoChannelAccess();
    }
    const { access } = yield* findChannelAccessForUser({
      workspaceId: member.workspaceId,
      userId: member.userId,
      channelId,
    });
    return access;
  }).pipe(Effect.withSpan("findChannelAccess"));

/**
 * {@link findChannelAccess} for many channels in one query, by the same
 * rules: those of `channelIds` the person may read, by id in lower case.
 * One that does not exist, that they may not see, of another workspace, or
 * whose id is not a uuid is not in the answer, and nothing tells those
 * apart.
 */
export const findChannelAccesses = (
  member: WorkspaceMember,
  channelIds: ReadonlyArray<string>,
): Effect.Effect<
  ReadonlyMap<string, ChannelAccess>,
  NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const ids = [...new Set(channelIds.filter((id) => uuidShape.test(id)))];
    const accesses = new Map<string, ChannelAccess>();
    if (ids.length === 0) {
      return accesses;
    }
    const rows = yield* channelAccessRows(member.workspaceId, member.userId, ids);
    if (rows.length === 0) {
      return yield* new NotAWorkspaceMember();
    }
    for (const row of rows) {
      const access = channelAccessOf(row);
      if (access !== null) {
        accesses.set(access.channelId, access);
      }
    }
    return accesses;
  }).pipe(Effect.withSpan("findChannelAccesses"));

/**
 * The checks every write to one channel starts with, inside its
 * transaction, in the lock order in `workspaces.ts`:
 *
 * 1. locks the `workspace_members` rows of the acting person and of
 *    `otherUserIds`, and refuses an actor who is no longer an active member
 *    ({@link NotAWorkspaceMember});
 * 2. locks the channel row, so writes to one channel take turns;
 * 3. reads which of the locked people are in the channel, which cannot
 *    change until this transaction ends, since every write that adds or
 *    removes someone holds their member row;
 * 4. refuses an actor who can no longer see the channel
 *    ({@link NoChannelAccess}), for example someone removed from a private
 *    channel after `access` was read.
 *
 * It returns the actor with their role as it is now, the channel (with a
 * conversation's people key, and `isArchived` read under its lock), the
 * locked member rows and who of them is
 * in the channel. `messages.ts` and `conversations.ts` use it too;
 * `index.ts` does not export it.
 */
export const lockChannel = (
  tx: Transaction,
  access: ChannelAccess,
  otherUserIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    // When only the acting person is locked (send, edit, delete, react, etc.),
    // join `users` on the locked `workspace_members` row (`FOR UPDATE OF
    // workspace_members`) so `sendMessage` has the author's profile without an
    // extra query. `channel_members` stays a separate post-lock query after
    // `channels FOR UPDATE` so it always reads a fresh snapshot once the
    // channel lock is held (never an EvalPlanQual pre-wait copy).
    const actorProfile =
      otherUserIds.length === 0
        ? yield* Effect.gen(function* () {
            if (access.userId.includes("\u0000")) {
              return yield* new NotAWorkspaceMember();
            }
            const [row] = yield* tx
              .select({
                userId: workspaceMembers.userId,
                role: workspaceMembers.role,
                isActive: sql<boolean>`${activeMember}`,
                name: users.name,
                image: users.image,
              })
              .from(workspaceMembers)
              .innerJoin(users, eq(users.id, workspaceMembers.userId))
              .where(
                and(
                  eq(workspaceMembers.workspaceId, access.workspaceId),
                  eq(workspaceMembers.userId, access.userId),
                ),
              )
              .for("update", { of: workspaceMembers })
              .pipe(Effect.mapError(toDatabaseError));
            if (row === undefined || !row.isActive) {
              return yield* new NotAWorkspaceMember();
            }
            return row;
          })
        : undefined;

    const memberRows =
      actorProfile !== undefined
        ? [
            {
              userId: actorProfile.userId,
              role: actorProfile.role,
              isActive: actorProfile.isActive,
            },
          ]
        : yield* lockMemberRows(tx, access.workspaceId, [access.userId, ...otherUserIds]);
    const actorRow = memberRows.find((row) => row.userId === access.userId);
    if (actorRow === undefined || !actorRow.isActive) {
      return yield* new NotAWorkspaceMember();
    }
    const [channel] = yield* tx
      .select({
        kind: channels.kind,
        visibility: channels.visibility,
        isGeneral: channels.isGeneral,
        createdBy: channels.createdBy,
        peopleKey: channels.peopleKey,
        archivedAt: channels.archivedAt,
      })
      .from(channels)
      .where(and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    if (channel === undefined) {
      // No operation deletes a channel yet; its workspace's deletion would.
      return yield* new NoChannelAccess();
    }
    const inChannelRows = yield* tx
      .select({ userId: channelMembers.userId })
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.workspaceId, access.workspaceId),
          eq(channelMembers.channelId, access.channelId),
          inArray(
            channelMembers.userId,
            memberRows.map((row) => row.userId),
          ),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const inChannel = new Set(inChannelRows.map((row) => row.userId));
    const actor = {
      userId: actorRow.userId,
      role: actorRow.role,
      name: actorProfile?.name ?? null,
      image: actorProfile?.image ?? null,
      isInChannel: inChannel.has(actorRow.userId),
      isCreator: channel.createdBy === actorRow.userId,
    };
    if (
      !canSeeChannel({
        role: actor.role,
        visibility: channel.visibility,
        isInChannel: actor.isInChannel,
      })
    ) {
      return yield* new NoChannelAccess();
    }
    return {
      actor,
      channel: { ...channel, isArchived: channel.archivedAt !== null },
      memberRows,
      inChannel,
    };
  });

/**
 * Puts `userId` in the channel `access` names, read up to its latest
 * sequence: what was said before they joined is not new to them
 * (`readPositions.ts`). Call it only after {@link lockChannel}, whose lock
 * keeps that sequence from moving until the transaction ends.
 */
const insertChannelMember = (tx: Transaction, access: ChannelAccess, userId: string) =>
  tx
    .insert(channelMembers)
    .values({
      channelId: access.channelId,
      workspaceId: access.workspaceId,
      userId,
      lastReadSequence: latestSequenceOf(access.workspaceId, access.channelId),
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** Takes `userId` out of the channel `access` names. Call it only after {@link lockChannel}. */
const deleteChannelMember = (tx: Transaction, access: ChannelAccess, userId: string) =>
  tx
    .delete(channelMembers)
    .where(
      and(
        eq(channelMembers.workspaceId, access.workspaceId),
        eq(channelMembers.channelId, access.channelId),
        eq(channelMembers.userId, userId),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * The channels the member is in, "general" first, then by name. Empty for
 * a person whose member row is no longer active.
 */
export const listChannelsOf = (
  member: WorkspaceMember,
  options: ChannelListOptions = {},
): Effect.Effect<ReadonlyArray<ChannelOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* selectChannels(
      drizzle,
      member.workspaceId,
      member.userId,
      isNotNull(channelMembers.userId),
      {
        ...options,
        // Guests never see external Slack Connect invite metadata (`recipientEmail`).
        includeSharedInvite: member.role !== "guest",
      },
    );
  }).pipe(Effect.withSpan("listChannelsOf"));

/**
 * Every public channel of the member's workspace, by name, each saying
 * whether the member is in it. For the roles `canBrowseChannels` allows;
 * this is a read, so it trusts the role `member` was read with in this
 * request.
 */
export const listPublicChannels = (
  member: WorkspaceMember,
  options: ChannelListOptions = {},
): Effect.Effect<
  ReadonlyArray<ChannelOfMember>,
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canBrowseChannels(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* selectChannels(
      drizzle,
      member.workspaceId,
      member.userId,
      eq(channels.visibility, "public"),
      // Never expose external invite metadata while browsing public channels.
      { ...options, includeSharedInvite: false },
    );
  }).pipe(Effect.withSpan("listPublicChannels"));

/**
 * Creates a channel in the member's workspace, with the member in it, in
 * one transaction, with its description if any. Who may: `canCreateChannels`, against their row inside
 * the write. A name another channel of the workspace has, "general"
 * included, fails with {@link ChannelNameInUse}.
 */
export const createChannel = (
  member: WorkspaceMember,
  input: {
    readonly name: string;
    readonly visibility: ChannelVisibility;
    /** Saved trimmed, and blank as none (`normalizeChannelDescription`). */
    readonly description?: string | null;
  },
  options: ChannelListOptions = {},
): Effect.Effect<
  ChannelOfMember,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | ChannelNameInUse | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canCreateChannels(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [created] = yield* tx
          .insert(channels)
          .values({
            workspaceId: member.workspaceId,
            name: input.name,
            visibility: input.visibility,
            description: normalizeChannelDescription(input.description),
            createdBy: actor.userId,
          })
          .returning({ id: channels.id })
          .pipe(Effect.mapError(toDatabaseError), Effect.mapError(nameInUseOr));
        if (created === undefined) {
          // `insert ... returning` gives back the row it wrote.
          return yield* Effect.die(new Error("Creating a channel returned no row."));
        }
        // The read position starts at 0, the new channel's latest sequence.
        yield* tx
          .insert(channelMembers)
          .values({ channelId: created.id, workspaceId: member.workspaceId, userId: actor.userId })
          .pipe(Effect.mapError(toDatabaseError));
        return yield* readChannel(tx, member.workspaceId, actor.userId, created.id, options);
      }),
    );
  }).pipe(Effect.withSpan("createChannel"));

/**
 * Renames the channel, if `canRenameChannel` allows it; never "general". A
 * name another channel of the workspace has fails with
 * {@link ChannelNameInUse}. The same name again changes nothing.
 */
export const renameChannel = (
  access: ChannelAccess,
  name: string,
  options: ChannelListOptions = {},
): Effect.Effect<
  ChannelOfMember,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (
          !canRenameChannel({
            kind: channel.kind,
            actor,
            isGeneral: channel.isGeneral,
            isArchived: channel.isArchived,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* (
          tx
            .update(channels)
            // `updated_at` is stamped by the column's `$onUpdate`.
            .set({ name })
            .where(
              and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
            )
            .pipe(Effect.mapError(toDatabaseError), Effect.mapError(nameInUseOr))
        );
        return yield* readChannel(tx, access.workspaceId, actor.userId, access.channelId, {
          ...options,
          includeSharedInvite: actor.role !== "guest",
        });
      }),
    );
  }).pipe(Effect.withSpan("renameChannel"));

/**
 * The person joins the channel by themselves, if `canJoinChannel` allows
 * it: a public channel that is not archived, and not as a guest. Someone
 * already in it succeeds and nothing changes, so a retry after a lost
 * answer is harmless.
 */
export const joinChannel = (
  access: ChannelAccess,
): Effect.Effect<
  void,
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        // Before the shortcut below: someone in a conversation is refused,
        // not told they joined it.
        if (channel.kind !== "channel") {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (actor.isInChannel) {
          return yield* Effect.void;
        }
        if (
          !canJoinChannel({
            kind: channel.kind,
            role: actor.role,
            visibility: channel.visibility,
            isArchived: channel.isArchived,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* insertChannelMember(tx, access, actor.userId);
      }),
    );
  }).pipe(Effect.withSpan("joinChannel"));

/**
 * The person leaves the channel. Anyone may but from "general"
 * (`canLeaveChannel`). Someone not in a public channel they can see
 * succeeds and nothing changes, like a second join.
 *
 * The last person may leave. The channel then has nobody in it: a public
 * one can still be found and joined, and a private one is seen by nobody.
 * Nothing deletes it in this version.
 */
export const leaveChannel = (
  access: ChannelAccess,
): Effect.Effect<
  void,
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!canLeaveChannel({ kind: channel.kind, isGeneral: channel.isGeneral })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!actor.isInChannel) {
          return yield* Effect.void;
        }
        return yield* deleteChannelMember(tx, access, actor.userId);
      }),
    );
  }).pipe(Effect.withSpan("leaveChannel"));

/**
 * The people in the channel, by when they joined it. Anyone who may see the
 * channel may list them, someone looking at a public channel they are not
 * in included. Guests whose end date has passed are left out: they cannot
 * reach the channel (their rows are kept, and come back if their date is
 * extended). This is a read, so it trusts `access` from this request.
 */
export const listChannelMembers = (
  access: ChannelAccess,
): Effect.Effect<ReadonlyArray<ChannelMemberDetails>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* (
      drizzle
        .select({
          userId: channelMembers.userId,
          name: users.name,
          email: users.email,
          image: users.image,
          role: workspaceMembers.role,
          joinedAt: channelMembers.createdAt,
        })
        .from(channelMembers)
        .innerJoin(
          workspaceMembers,
          and(
            eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
            eq(workspaceMembers.userId, channelMembers.userId),
          ),
        )
        .innerJoin(users, eq(users.id, channelMembers.userId))
        .where(
          and(
            eq(channelMembers.workspaceId, access.workspaceId),
            eq(channelMembers.channelId, access.channelId),
            activeMember,
          ),
        )
        // The user id breaks ties between people who joined in the same instant.
        .orderBy(asc(channelMembers.createdAt), asc(channelMembers.userId))
        .pipe(Effect.mapError(toDatabaseError))
    );
  }).pipe(Effect.withSpan("listChannelMembers"));

/**
 * Adds `targetUserId` to the channel, if `canAddToChannel` allows it. The
 * target must be an active member of the workspace (else
 * {@link WorkspaceMemberNotFound}). Someone already in it succeeds and
 * nothing changes.
 */
export const addChannelMember = (
  access: ChannelAccess,
  targetUserId: string,
): Effect.Effect<
  void,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | WorkspaceMemberNotFound
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel, memberRows, inChannel } = yield* lockChannel(tx, access, [
          targetUserId,
        ]);
        // Before looking at the target: a conversation's people are fixed.
        if (channel.kind !== "channel") {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const target = memberRows.find((row) => row.userId === targetUserId);
        if (target === undefined || !target.isActive) {
          return yield* new WorkspaceMemberNotFound();
        }
        if (
          !canAddToChannel({
            kind: channel.kind,
            actor,
            targetRole: target.role,
            isArchived: channel.isArchived,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (inChannel.has(target.userId)) {
          return yield* Effect.void;
        }
        return yield* insertChannelMember(tx, access, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("addChannelMember"));

/**
 * Removes `targetUserId` from the channel, if `canRemoveFromChannel` allows
 * it. Someone not in the channel, or not in the workspace, is
 * {@link ChannelMemberNotFound}. A guest whose end date has passed is still
 * in the channel and can be removed.
 */
export const removeChannelMember = (
  access: ChannelAccess,
  targetUserId: string,
): Effect.Effect<
  void,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | ChannelMemberNotFound
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel, memberRows, inChannel } = yield* lockChannel(tx, access, [
          targetUserId,
        ]);
        // Before looking at the target: a conversation's people are fixed.
        if (channel.kind !== "channel") {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const target = memberRows.find((row) => row.userId === targetUserId);
        if (target === undefined || !inChannel.has(target.userId)) {
          return yield* new ChannelMemberNotFound();
        }
        if (
          !canRemoveFromChannel({
            kind: channel.kind,
            actor,
            target: { userId: target.userId, role: target.role },
            isGeneral: channel.isGeneral,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* deleteChannelMember(tx, access, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("removeChannelMember"));
