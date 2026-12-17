import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { isRoutedTo } from "./conversationLists.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  spaceMembers,
  type WorkspaceRole,
  workspaceMembers,
} from "./schema.ts";
import { activeMember, NotAWorkspaceMember, type WorkspaceMember } from "./workspaces.ts";

/**
 * Routing notes: what a workspace's room needs to know about a person to
 * decide which live notices reach their connections (see "Live delivery on
 * the server" in AGENTS.md). The server reads them here and hands them to
 * the room when the person connects, when their channels or role change,
 * and at every check.
 *
 * A note is a routing hint, never an answer about access: the room may hold
 * it until the next check (`liveCheckDeadlineSeconds`), and every read the
 * app makes after a notice goes through the checks in `workspaces.ts`,
 * `channels.ts` and `messages.ts` again. So these are plain reads, without
 * locks.
 *
 * Every read says when it was taken, by Postgres' clock
 * (`readAtMicros`): two reads can reach the room in the other order, and
 * the room keeps the newer one (`roomRouting.ts`). The time keeps
 * Postgres' full precision, microseconds, as a plain integer (about
 * 1.8e15 today, far below `Number.MAX_SAFE_INTEGER`): milliseconds would
 * make two reads a moment apart look equal.
 */

/** One person's routing note, as our rows said at `readAtMicros`. */
export interface RoutingNote {
  readonly userId: string;
  readonly role: WorkspaceRole;
  /** A guest's end date, or `null`. Always in the future: only active members have a note. */
  readonly accessEndsAt: Date | null;
  /** The channels (of the kind `channel`) the person is in. */
  readonly channelIds: ReadonlyArray<string>;
  /**
   * The conversations the person can reach that they opened themselves or
   * that have an entry, hidden ones included, so the room routes a
   * conversation's notices to them (`isRoutedTo` in
   * `conversationLists.ts`). Apart from
   * `channelIds` because the room lets a guest hear presence only about
   * people who share a channel with them, and a conversation must not
   * widen that.
   */
  readonly conversationIds: ReadonlyArray<string>;
  /**
   * The Spaces the person is a member of: the room tells only them how
   * many people have a Space's document open ("here now").
   */
  readonly spaceIds: ReadonlyArray<string>;
  /** When the read that made this note was taken (see {@link RoutingNotesRead}). */
  readonly readAtMicros: number;
}

/**
 * The notes one read found, and when it was taken, in epoch microseconds
 * by Postgres' clock: every write committed before `readAtMicros` shows in
 * them. It is there even when no note was found, since "no note" (the
 * person left) is an answer that has a time too.
 */
export interface RoutingNotesRead {
  readonly readAtMicros: number;
  readonly notes: ReadonlyArray<RoutingNote>;
}

/** The user ids a notes read is for, read inside its transaction. */
type ReadUserIds = (tx: Transaction) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;

/**
 * The notes of the people `readUserIds` names who are active members of
 * the workspace `scope` belongs to, in user id order, read in one
 * read-only transaction at repeatable read, which takes its snapshot at
 * its first statement. That statement reads the clock, so `readAtMicros`
 * is no later than the snapshot: whatever committed before it is in the
 * notes.
 */
const readNotes = (scope: { readonly workspaceId: string }, readUserIds: ReadUserIds) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(
      drizzle,
      (tx) =>
        Effect.gen(function* () {
          // `extract` answers an exact numeric; as text, so no step through
          // a float loses the microseconds.
          const clock = yield* tx
            .execute<{ read_at_micros: string }>(
              sql`select (extract(epoch from statement_timestamp()) * 1000000)::bigint::text as read_at_micros`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          const readAtMicros = Number(clock.rows[0]?.read_at_micros);
          // Postgres text cannot hold NUL, and a user id can come from a
          // request path (see `lockMemberRows`).
          const userIds = [...new Set(yield* readUserIds(tx))].filter(
            (userId) => !userId.includes("\u0000"),
          );
          if (userIds.length === 0) {
            return { readAtMicros, notes: [] };
          }
          const memberRows = yield* tx
            .select({
              userId: workspaceMembers.userId,
              role: workspaceMembers.role,
              accessEndsAt: workspaceMembers.accessEndsAt,
            })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, scope.workspaceId),
                inArray(workspaceMembers.userId, userIds),
                activeMember,
              ),
            )
            .orderBy(asc(workspaceMembers.userId))
            .pipe(Effect.mapError(toDatabaseError));
          if (memberRows.length === 0) {
            return { readAtMicros, notes: [] };
          }
          const channelRows = yield* (
            tx
              .select({
                userId: channelMembers.userId,
                channelId: channelMembers.channelId,
                kind: channels.kind,
              })
              .from(channelMembers)
              .innerJoin(
                channels,
                and(
                  eq(channels.id, channelMembers.channelId),
                  eq(channels.workspaceId, channelMembers.workspaceId),
                ),
              )
              // Only a conversation has a row here.
              .leftJoin(
                conversationPeople,
                and(
                  eq(conversationPeople.channelId, channelMembers.channelId),
                  eq(conversationPeople.workspaceId, channelMembers.workspaceId),
                  eq(conversationPeople.userId, channelMembers.userId),
                ),
              )
              .where(
                and(
                  eq(channelMembers.workspaceId, scope.workspaceId),
                  inArray(
                    channelMembers.userId,
                    memberRows.map((row) => row.userId),
                  ),
                  or(eq(channels.kind, "channel"), isRoutedTo),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError))
          );
          const spaceRows = yield* tx
            .select({ userId: spaceMembers.userId, spaceId: spaceMembers.spaceId })
            .from(spaceMembers)
            .where(
              and(
                eq(spaceMembers.workspaceId, scope.workspaceId),
                inArray(
                  spaceMembers.userId,
                  memberRows.map((row) => row.userId),
                ),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          const idsByUser = new Map<
            string,
            { channel: Array<string>; conversation: Array<string>; space: Array<string> }
          >(memberRows.map((row) => [row.userId, { channel: [], conversation: [], space: [] }]));
          for (const channelRow of channelRows) {
            idsByUser.get(channelRow.userId)?.[channelRow.kind].push(channelRow.channelId);
          }
          for (const spaceRow of spaceRows) {
            idsByUser.get(spaceRow.userId)?.space.push(spaceRow.spaceId);
          }
          const notes = memberRows.map((row) => ({
            userId: row.userId,
            role: row.role,
            accessEndsAt: row.accessEndsAt,
            channelIds: idsByUser.get(row.userId)?.channel ?? [],
            conversationIds: idsByUser.get(row.userId)?.conversation ?? [],
            spaceIds: idsByUser.get(row.userId)?.space ?? [],
            readAtMicros,
          }));
          return { readAtMicros, notes };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });

/**
 * The notes of those of `userIds` who are active members of the workspace
 * `scope` belongs to, in user id order. Anyone else (not a member,
 * removed, a guest whose end date passed, or an id with a NUL character)
 * is left out. `scope` is the acting person's `WorkspaceMember` or
 * `ChannelAccess`: it proves the workspace was checked, so a bare
 * workspace id never reaches this read (AGENTS.md design decision 1).
 */
export const listRoutingNotes = (
  scope: WorkspaceMember | ChannelAccess,
  userIds: ReadonlyArray<string>,
): Effect.Effect<RoutingNotesRead, DatabaseError, Database> =>
  readNotes(scope, () => Effect.succeed(userIds)).pipe(Effect.withSpan("listRoutingNotes"));

/**
 * {@link listRoutingNotes} for work that acts for nobody: the notes of
 * those of `userIds` who are active members of the workspace
 * `workspaceId`, an id read from our rows, never from a request (auto-sync
 * of new Slack channels, which put them in a new channel: `slackAutoSync.ts`).
 * Anyone not an active member is left out.
 */
export const listRoutingNotesInWorkspace = (input: {
  readonly workspaceId: string;
  readonly userIds: ReadonlyArray<string>;
}): Effect.Effect<RoutingNotesRead, DatabaseError, Database> =>
  readNotes({ workspaceId: input.workspaceId }, () => Effect.succeed(input.userIds)).pipe(
    Effect.withSpan("listRoutingNotesInWorkspace"),
  );

/**
 * The notes of everyone who can reach the channel `access` names now (its
 * `channel_members` rows) and is an active member, in user id order, with
 * who they are read in the same snapshot as their notes. For the first
 * entry of a conversation, which puts it in every one of its people's
 * notes (`isRoutedTo`). The people are read from our rows, never from a
 * request.
 */
export const listRoutingNotesOfChannel = (
  access: ChannelAccess,
): Effect.Effect<RoutingNotesRead, DatabaseError, Database> =>
  readNotes(access, (tx) =>
    tx
      .select({ userId: channelMembers.userId })
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.workspaceId, access.workspaceId),
          eq(channelMembers.channelId, access.channelId),
        ),
      )
      .pipe(
        Effect.mapError(toDatabaseError),
        Effect.map((rows) => rows.map((row) => row.userId)),
      ),
  ).pipe(Effect.withSpan("listRoutingNotesOfChannel"));

/**
 * The member's own note, read again now. Fails with
 * {@link NotAWorkspaceMember} when their row is gone or no longer active,
 * so a stale `WorkspaceMember` gets no note.
 */
export const findRoutingNote = (
  member: WorkspaceMember,
): Effect.Effect<RoutingNote, NotAWorkspaceMember | DatabaseError, Database> =>
  listRoutingNotes(member, [member.userId]).pipe(
    Effect.flatMap(({ notes: [note] }) =>
      note === undefined ? Effect.fail(new NotAWorkspaceMember()) : Effect.succeed(note),
    ),
    Effect.withSpan("findRoutingNote"),
  );
