import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { spaceMembers, spaces, workspaceMembers } from "./schema.ts";
import { type DeletedSpace, deleteSpaceLocked, readSpaceDocIds } from "./spaces.ts";
import { activeMember, uuidShape } from "./workspaces.ts";

/**
 * Settling Spaces after the people in them change without a Space write: a
 * departure from the workspace ({@link lockSpacesOfDeparting},
 * {@link settleSpacesAfterDeparture}) and the hourly sweep for Spaces left
 * without an active editor ({@link sweepSpacesWithoutEditor}). Only a
 * departure that leaves a Space with no `space_members` rows at all deletes
 * it; the sweep only ever promotes.
 */

/**
 * A Space whose longest-standing active member was made an editor. In a
 * Space, membership is the whole rule (`roleFor`), so `promotedUserId`'s
 * role on each of `docIds` is `edit` as of `readAtMicros`.
 */
export interface SpaceEditorPromoted {
  readonly workspaceId: string;
  readonly spaceId: string;
  readonly promotedUserId: string;
  /** When the promotion was written, by Postgres' clock (as `readAtMicrosNow`). */
  readonly readAtMicros: number;
  readonly docIds: ReadonlyArray<string>;
  /** The Space's active members: everyone whose view of it changed. */
  readonly affectedUserIds: ReadonlyArray<string>;
}

/**
 * Postgres' clock after this transaction's writes, in `readAtMicrosNow`'s
 * format: `clock_timestamp()`, since `statement_timestamp()` would be no
 * later than the write itself.
 */
const clockMicrosNow = sql<string>`floor(extract(epoch from clock_timestamp()) * 1000000)::bigint::text`;

/**
 * Under `spaceId`'s `spaces` row lock: when the Space has active members
 * but no active editor, gives `edit` to its longest-standing active member
 * (earliest `space_members.created_at`, then user id). Answers `undefined`
 * when it already has an active editor or has no active member. Shared by
 * a departure and {@link sweepSpacesWithoutEditor}, so both pick the same
 * person.
 */
export const ensureActiveEditorLocked = (
  tx: Transaction,
  workspaceId: string,
  spaceId: string,
): Effect.Effect<SpaceEditorPromoted | undefined, DatabaseError> =>
  Effect.gen(function* () {
    const inSpace = and(
      eq(spaceMembers.workspaceId, workspaceId),
      eq(spaceMembers.spaceId, spaceId),
    );
    // Editors first, so the first row says whether the Space has one.
    const members = yield* tx
      .select({ userId: spaceMembers.userId, role: spaceMembers.role })
      .from(spaceMembers)
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, spaceMembers.workspaceId),
          eq(workspaceMembers.userId, spaceMembers.userId),
          activeMember,
        ),
      )
      .where(inSpace)
      .orderBy(
        desc(sql`${spaceMembers.role} = 'edit'`),
        asc(spaceMembers.createdAt),
        asc(spaceMembers.userId),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const [first] = members;
    if (first === undefined || first.role === "edit") {
      return undefined;
    }
    const [clock] = yield* tx
      .update(spaceMembers)
      .set({ role: "edit" })
      .where(and(inSpace, eq(spaceMembers.userId, first.userId)))
      .returning({ readAtMicros: clockMicrosNow })
      .pipe(Effect.mapError(toDatabaseError));
    return {
      workspaceId,
      spaceId,
      promotedUserId: first.userId,
      readAtMicros: Number(clock?.readAtMicros),
      docIds: yield* readSpaceDocIds(tx, workspaceId, spaceId),
      affectedUserIds: members.map((member) => member.userId).toSorted(),
    };
  });

/** What a person's departure from the workspace did to one of their Spaces. */
export type SpaceAfterDeparture =
  | ({
      readonly kind: "deleted";
      readonly workspaceId: string;
      readonly spaceId: string;
    } & Omit<DeletedSpace, "id">)
  | ({
      readonly kind: "promoted";
      /** Whose role on `docIds` changed: the promoted member. */
      readonly changedUserIds: ReadonlyArray<string>;
    } & SpaceEditorPromoted);

/**
 * The first half of a departure, inside its transaction after the leaving
 * person's `workspace_members` row is locked: the Spaces they have a row in,
 * locked in id order. The lock order is `workspace_members` → `spaces` →
 * (`space_members`, `docs`), as every Space write, so the `space_members`
 * rows the member row's delete cascades to are taken only under the Spaces'
 * locks: two editors leaving at once, or a departure beside a Space write,
 * wait for each other instead of deadlocking.
 */
export const lockSpacesOfDeparting = (tx: Transaction, workspaceId: string, userId: string) =>
  tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      and(
        eq(spaces.workspaceId, workspaceId),
        sql`${spaces.id} in (
          select ${spaceMembers.spaceId} from ${spaceMembers}
          where ${spaceMembers.workspaceId} = ${workspaceId} and ${spaceMembers.userId} = ${userId}
        )`,
      ),
    )
    .orderBy(asc(spaces.id))
    .for("update")
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.id)),
    );

/**
 * The second half of a departure, after the member row (and with it their
 * `space_members` rows) is deleted, for each Space {@link lockSpacesOfDeparting}
 * locked: a Space with no rows left is deleted ({@link deleteSpaceLocked});
 * any other gets an active editor if it has active members but none
 * ({@link ensureActiveEditorLocked}). A Space whose only rows are expired
 * guests (kept so an admin can extend them) stays as it is.
 */
export const settleSpacesAfterDeparture = (
  tx: Transaction,
  workspaceId: string,
  spaceIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SpaceAfterDeparture>, DatabaseError> =>
  Effect.gen(function* () {
    const settled: Array<SpaceAfterDeparture> = [];
    for (const spaceId of spaceIds) {
      const [remaining] = yield* tx
        .select({ userId: spaceMembers.userId })
        .from(spaceMembers)
        .where(and(eq(spaceMembers.workspaceId, workspaceId), eq(spaceMembers.spaceId, spaceId)))
        .limit(1)
        .pipe(Effect.mapError(toDatabaseError));
      if (remaining === undefined) {
        // No rows left means no active members either.
        const deleted = yield* deleteSpaceLocked(tx, workspaceId, spaceId, []);
        settled.push({ kind: "deleted", workspaceId, spaceId, ...deleted });
        continue;
      }
      const promoted = yield* ensureActiveEditorLocked(tx, workspaceId, spaceId);
      if (promoted !== undefined) {
        settled.push({
          kind: "promoted",
          ...promoted,
          changedUserIds: [promoted.promotedUserId],
        });
      }
    }
    return settled;
  });

/** How many Spaces one run of {@link sweepSpacesWithoutEditor} looks at. */
const spacesPerSweep = 200;

/**
 * The hourly sweep for Spaces left with active members but no active editor,
 * which happens when an editor's guest access ends: gives `edit` to each one's
 * longest-standing active member, as a departure does
 * ({@link ensureActiveEditorLocked}). It never deletes: a Space
 * whose only members are expired guests stays, so an admin can extend them.
 * Locks the candidates' `spaces` rows in id order and checks each again under
 * its lock. `onlyWorkspaceIds` keeps it to those workspaces: tests share one
 * Postgres, and one test's sweep must not take another's.
 */
export const sweepSpacesWithoutEditor = (
  options: { readonly limit?: number; readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<ReadonlyArray<SpaceEditorPromoted>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ofWorkspaces =
      options.onlyWorkspaceIds === undefined
        ? undefined
        : inArray(
            spaces.workspaceId,
            options.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
          );
    const membersOfSpace = sql`from ${spaceMembers}
      join ${workspaceMembers}
        on ${workspaceMembers.workspaceId} = ${spaceMembers.workspaceId}
        and ${workspaceMembers.userId} = ${spaceMembers.userId}
      where ${spaceMembers.spaceId} = ${spaces.id}
        and ${spaceMembers.workspaceId} = ${spaces.workspaceId}
        and ${activeMember}`;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const candidates = yield* tx
          .select({ id: spaces.id, workspaceId: spaces.workspaceId })
          .from(spaces)
          .where(
            and(
              sql`exists (select 1 ${membersOfSpace})`,
              sql`not exists (select 1 ${membersOfSpace} and ${spaceMembers.role} = 'edit')`,
              ofWorkspaces,
            ),
          )
          .orderBy(asc(spaces.id))
          .limit(options.limit ?? spacesPerSweep)
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const promoted: Array<SpaceEditorPromoted> = [];
        for (const candidate of candidates) {
          // Checked again under the lock: a Space write may have given it one.
          const done = yield* ensureActiveEditorLocked(tx, candidate.workspaceId, candidate.id);
          if (done !== undefined) {
            promoted.push(done);
          }
        }
        return promoted;
      }),
    );
  }).pipe(Effect.withSpan("sweepSpacesWithoutEditor"));
