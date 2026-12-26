import type { DocAccessRole } from "@zeke/shared/docRules";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { spaceMembers } from "./schema.ts";
import {
  buildSpaceDetails,
  lockSpace,
  lockSpaceForEdit,
  type NoSpaceAccess,
  readSpaceDocIds,
  readSpaceMembers,
  type SpaceAccess,
  type SpaceDetails,
  SpaceLastEditor,
  type SpaceMemberDetails,
  SpaceMemberTargetInvalid,
  SpaceRoleNotAllowed,
} from "./spaces.ts";
import { isShareablePerson, unionOf } from "./shareTargets.ts";
import { readSpaceFolders } from "./spaceFolderRows.ts";
import { dropUnfinishedPublishesLocked } from "./spacePublishDrops.ts";
import type { NotAWorkspaceMember } from "./workspaces.ts";

/**
 * Space membership writes (`spaces.ts` holds Space access checks and lifecycle;
 * `spaceDocs.ts` holds documents inside a Space).
 *
 * Every write here holds `spaces ... FOR UPDATE`, reads the active members list
 * once under that lock, and checks {@link wouldLeaveNoEditor} in memory before
 * mutating, so concurrent Space membership writes serialize and can never leave
 * a Space with zero active `edit` members. That check covers these writes only:
 * leaving the workspace, or a guest's end date passing, drops their Space rows
 * through `space_members_workspace_member_fkey` (or makes them inactive) without
 * ever blocking the workspace change, even when it takes the last editor.
 */

/** Shared result shape for Space membership changes. */
export interface SpaceMembershipChanged {
  /** Every doc currently in the Space, for notifying open doc rooms. */
  readonly docIds: ReadonlyArray<string>;
  readonly affectedUserIds: ReadonlyArray<string>;
  /** Whose role on `docIds` changed: the one member set or removed, none for a no-op. */
  readonly changedUserIds: ReadonlyArray<string>;
}

/** What {@link setSpaceMember} answers. */
export interface SpaceMemberSet extends SpaceMembershipChanged {
  readonly space: SpaceDetails;
  /** `true` when the person was added, `false` when an existing member's role was updated. */
  readonly added: boolean;
}

/** What {@link removeSpaceMember} answers. */
export interface SpaceMemberRemoved extends SpaceMembershipChanged {
  readonly space: SpaceDetails;
  readonly removed: boolean;
  /** The rooms of the person's unfinished publishes into the Space, dropped now: wipe them. */
  readonly droppedPublishDocIds: ReadonlyArray<string>;
}

/** What {@link leaveSpace} answers. */
export interface LeftSpace extends SpaceMembershipChanged {
  readonly spaceId: string;
  /** The rooms of the person's unfinished publishes into the Space, dropped now: wipe them. */
  readonly droppedPublishDocIds: ReadonlyArray<string>;
}

/**
 * Pure last-editor check over a Space's active members: `true` if removing
 * `userId` or lowering their role from `edit` would leave zero active editors.
 */
export const wouldLeaveNoEditor = (
  members: ReadonlyArray<Pick<SpaceMemberDetails, "userId" | "role">>,
  userId: string,
): boolean => {
  const target = members.find((member) => member.userId === userId);
  if (target === undefined || target.role !== "edit") {
    return false;
  }
  return !members.some((member) => member.userId !== userId && member.role === "edit");
};

/**
 * Shared removal body for {@link removeSpaceMember} and {@link leaveSpace},
 * run under `spaces ... FOR UPDATE` with active `members` already read.
 */
const removeMemberLocked = (
  tx: Transaction,
  workspaceId: string,
  spaceId: string,
  members: ReadonlyArray<SpaceMemberDetails>,
  targetUserId: string,
) =>
  Effect.gen(function* () {
    if (wouldLeaveNoEditor(members, targetUserId)) {
      return yield* new SpaceLastEditor();
    }
    const deleted = yield* tx
      .delete(spaceMembers)
      .where(
        and(
          eq(spaceMembers.workspaceId, workspaceId),
          eq(spaceMembers.spaceId, spaceId),
          eq(spaceMembers.userId, targetUserId),
        ),
      )
      .returning({ userId: spaceMembers.userId })
      .pipe(Effect.mapError(toDatabaseError));
    // Without the Space they can never finish; finished ones are the Space's docs.
    const droppedPublishDocIds = yield* dropUnfinishedPublishesLocked(tx, {
      workspaceId,
      spaceId,
      userId: targetUserId,
    });
    const docIds = yield* readSpaceDocIds(tx, workspaceId, spaceId);
    const remaining = members.filter((member) => member.userId !== targetUserId);
    const removed = deleted.length > 0;
    return {
      removed,
      remaining,
      docIds,
      // Nobody's view changed when there was no one to remove.
      changedUserIds: removed ? [targetUserId] : [],
      affectedUserIds: removed ? members.map((member) => member.userId).toSorted() : [],
      droppedPublishDocIds,
    };
  });

/**
 * Adds a workspace member to the Space with `role`, or changes an existing
 * member's role. Anyone in the Space with `edit` may. Adding a new member
 * applies the guest sharing rule (`canShareDocWithPerson`). Lowering an
 * editor's role fails with {@link SpaceLastEditor} if they are the last active
 * editor, enforced under the `spaces` row `FOR UPDATE` lock.
 */
export const setSpaceMember = (
  access: SpaceAccess,
  input: { readonly userId: string; readonly role: DocAccessRole },
): Effect.Effect<
  SpaceMemberSet,
  | SpaceMemberTargetInvalid
  | SpaceRoleNotAllowed
  | SpaceLastEditor
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (input.userId.includes("\u0000")) {
      return yield* new SpaceMemberTargetInvalid();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockSpaceForEdit(tx, access, "update", [input.userId]);
        const members = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
        // Only active workspace members are listed, so an existing one is active.
        const existingActive = members.find((member) => member.userId === input.userId);
        if (existingActive === undefined) {
          const shareable = yield* isShareablePerson(
            tx,
            access.workspaceId,
            locked.actor,
            locked.memberRows,
            input.userId,
          );
          if (!shareable) {
            return yield* new SpaceMemberTargetInvalid();
          }
        } else if (input.role !== "edit" && wouldLeaveNoEditor(members, input.userId)) {
          return yield* new SpaceLastEditor();
        }
        yield* tx
          .insert(spaceMembers)
          .values({
            spaceId: access.spaceId,
            workspaceId: access.workspaceId,
            userId: input.userId,
            role: input.role,
          })
          .onConflictDoUpdate({
            target: [spaceMembers.spaceId, spaceMembers.userId],
            set: { role: input.role, updatedAt: sql`now()` },
          })
          .pipe(Effect.mapError(toDatabaseError));
        const nextMembers = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
        const actorRole = input.userId === access.userId ? input.role : locked.access.spaceRole;
        const docIds = yield* readSpaceDocIds(tx, access.workspaceId, access.spaceId);
        return {
          space: buildSpaceDetails(
            locked.space,
            access.userId,
            actorRole,
            nextMembers,
            yield* readSpaceFolders(tx, access.workspaceId, access.spaceId),
          ),
          added: existingActive === undefined,
          docIds,
          changedUserIds: [input.userId],
          affectedUserIds: unionOf(
            members.map((member) => member.userId),
            [input.userId],
          ),
        };
      }),
    );
  }).pipe(Effect.withSpan("setSpaceMember"));

/**
 * Removes another member from the Space, ending their access to every document
 * in it. Anyone in the Space with `edit` may, except removing the last active
 * editor ({@link SpaceLastEditor}, enforced under `spaces ... FOR UPDATE`).
 * Removing oneself always fails with {@link SpaceRoleNotAllowed} (use
 * {@link leaveSpace}). Someone who is not a member changes nothing
 * (`removed: false`, no `affectedUserIds`).
 */
export const removeSpaceMember = (
  access: SpaceAccess,
  input: { readonly userId: string },
): Effect.Effect<
  SpaceMemberRemoved,
  | SpaceMemberTargetInvalid
  | SpaceRoleNotAllowed
  | SpaceLastEditor
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (input.userId.includes("\u0000")) {
      return yield* new SpaceMemberTargetInvalid();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockSpaceForEdit(tx, access, "update", [input.userId]);
        if (input.userId === access.userId) {
          return yield* new SpaceRoleNotAllowed();
        }
        const members = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
        const { remaining, ...result } = yield* removeMemberLocked(
          tx,
          access.workspaceId,
          access.spaceId,
          members,
          input.userId,
        );
        return {
          ...result,
          space: buildSpaceDetails(
            locked.space,
            access.userId,
            locked.access.spaceRole,
            remaining,
            yield* readSpaceFolders(tx, access.workspaceId, access.spaceId),
          ),
        };
      }),
    );
  }).pipe(Effect.withSpan("removeSpaceMember"));

/**
 * Leaves the Space, ending access to every document in it. Any member may
 * leave except the last active editor ({@link SpaceLastEditor}, enforced under
 * `spaces ... FOR UPDATE`).
 */
export const leaveSpace = (
  access: SpaceAccess,
): Effect.Effect<
  LeftSpace,
  SpaceLastEditor | NoSpaceAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpace(tx, access, "update");
        const members = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
        const result = yield* removeMemberLocked(
          tx,
          access.workspaceId,
          access.spaceId,
          members,
          access.userId,
        );
        return {
          spaceId: access.spaceId,
          docIds: result.docIds,
          affectedUserIds: result.affectedUserIds,
          changedUserIds: result.changedUserIds,
          droppedPublishDocIds: result.droppedPublishDocIds,
        };
      }),
    );
  }).pipe(Effect.withSpan("leaveSpace"));
