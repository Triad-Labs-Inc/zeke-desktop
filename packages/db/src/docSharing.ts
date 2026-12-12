import type { DocAccessRole } from "@zeke/shared/docRules";
import { canSeeChannel, canShareDocWithPerson } from "@zeke/shared/workspacePermissions";
import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { deletePublicLinkLocked } from "./docPublicLinkRows.ts";
import { type DocDetails, readAudience, readDetails } from "./docReads.ts";
import {
  type DocAccess,
  DocRoleNotAllowed,
  DocShareTargetInvalid,
  docVanished,
  lockOwnDoc,
  NoDocAccess,
} from "./docs.ts";
import { channelMembers, channels, docAccess, type WorkspaceRole } from "./schema.ts";
import { type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";

/**
 * Changing a doc's access list: its owner only, inside one transaction
 * that keeps the lock order at the top of `docs.ts`.
 */

/** Who a person or channel entry names. */
export type DocShareTarget =
  | { readonly kind: "user"; readonly userId: string }
  | { readonly kind: "channel"; readonly channelId: string };

/**
 * What a change of a doc's access list answers: the doc as its owner now
 * sees it, and everyone who had it before or has it now, for the live
 * notice.
 */
export interface DocSharingChanged {
  readonly doc: DocDetails;
  readonly affectedUserIds: ReadonlyArray<string>;
}

/**
 * What {@link shareDoc} answers: {@link DocSharingChanged}, and whether
 * the entry is new (`false` when it only changed an entry's role), so the
 * server posts a doc card only for a new one.
 */
export interface DocShared extends DocSharingChanged {
  readonly added: boolean;
}

/**
 * What {@link makeDocPrivate} answers: {@link DocSharingChanged}, and
 * whether its owner's Inbox lost the item of a public link someone else
 * turned on, since a Private doc has no public link either.
 */
export interface DocMadePrivate extends DocSharingChanged {
  readonly ownerInboxChanged: boolean;
}

/**
 * Whether `target`'s id can name a row at all: a user id with no NUL
 * character, a channel id that is a uuid. Any other names nothing and is
 * never sent to Postgres.
 */
const namesARow = (target: DocShareTarget) =>
  target.kind === "user" ? !target.userId.includes("\u0000") : uuidShape.test(target.channelId);

/**
 * A target's entry in `doc_access`: the column it fills (and its unique
 * index's), the value it puts there, and the condition that finds it.
 */
const entryOf = (target: DocShareTarget) =>
  target.kind === "user"
    ? {
        column: docAccess.userId,
        values: { userId: target.userId },
        matches: eq(docAccess.userId, target.userId),
      }
    : {
        column: docAccess.channelId,
        values: { channelId: target.channelId },
        matches: eq(docAccess.channelId, target.channelId),
      };

type Actor = { readonly userId: string; readonly role: WorkspaceRole };

/** Whether `firstId` and `secondId` are both in at least one named channel of `workspaceId`. */
const shareAChannel = (tx: Transaction, workspaceId: string, firstId: string, secondId: string) =>
  Effect.gen(function* () {
    const theirs = alias(channelMembers, "theirs");
    const [shared] = yield* tx
      .select({ channelId: channelMembers.channelId })
      .from(channelMembers)
      .innerJoin(
        theirs,
        and(
          eq(theirs.workspaceId, channelMembers.workspaceId),
          eq(theirs.channelId, channelMembers.channelId),
          eq(theirs.userId, secondId),
        ),
      )
      .innerJoin(
        channels,
        and(
          eq(channels.workspaceId, channelMembers.workspaceId),
          eq(channels.id, channelMembers.channelId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, workspaceId),
          eq(channelMembers.userId, firstId),
          eq(channels.kind, "channel"),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    return shared !== undefined;
  });

/**
 * Inside a sharing write that holds both member rows: whether the person
 * `userId` names may get an entry: another active member the actor may
 * reach (`canShareDocWithPerson`).
 */
const isShareablePerson = (
  tx: Transaction,
  workspaceId: string,
  actor: Actor,
  memberRows: ReadonlyArray<{
    readonly userId: string;
    readonly role: WorkspaceRole;
    readonly isActive: boolean;
  }>,
  userId: string,
) =>
  Effect.gen(function* () {
    const person = memberRows.find((row) => row.userId === userId);
    if (person === undefined || !person.isActive || person.userId === actor.userId) {
      return false;
    }
    return canShareDocWithPerson({
      actorRole: actor.role,
      targetRole: person.role,
      shareAChannel: yield* shareAChannel(tx, workspaceId, actor.userId, person.userId),
    });
  });

/**
 * Inside a sharing write: whether `channelId` is a named channel of the
 * workspace that the actor may see (`canSeeChannel`).
 */
const isShareableChannel = (
  tx: Transaction,
  workspaceId: string,
  actor: Actor,
  channelId: string,
) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({
        kind: channels.kind,
        visibility: channels.visibility,
        channelMemberUserId: channelMembers.userId,
      })
      .from(channels)
      .leftJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, channels.id),
          eq(channelMembers.workspaceId, channels.workspaceId),
          eq(channelMembers.userId, actor.userId),
        ),
      )
      .where(and(eq(channels.workspaceId, workspaceId), eq(channels.id, channelId)))
      .pipe(Effect.mapError(toDatabaseError));
    return (
      row !== undefined &&
      row.kind === "channel" &&
      canSeeChannel({
        role: actor.role,
        visibility: row.visibility,
        isInChannel: row.channelMemberUserId !== null,
      })
    );
  });

const unionOf = (first: ReadonlyArray<string>, second: ReadonlyArray<string>) =>
  [...new Set([...first, ...second])].toSorted();

/**
 * Runs `change` on the doc's access list inside one write by its owner,
 * and answers the doc as its owner then sees it, with everyone who had it
 * before or has it after.
 */
const changeSharing = <A, E>(
  access: DocAccess,
  otherUserIds: ReadonlyArray<string>,
  change: (
    tx: Transaction,
    locked: Effect.Success<ReturnType<typeof lockOwnDoc>>,
  ) => Effect.Effect<A, E | DatabaseError>,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockOwnDoc(tx, access, otherUserIds);
        const before = yield* readAudience(tx, access.workspaceId, access.docId);
        const result = yield* change(tx, locked);
        const after = yield* readAudience(tx, access.workspaceId, access.docId);
        const doc = yield* readDetails(tx, access.workspaceId, access.userId, access.docId);
        const changed: DocSharingChanged = {
          doc: doc ?? (yield* docVanished),
          affectedUserIds: unionOf(before, after),
        };
        return { changed, result };
      }),
    );
  });

/**
 * Gives `role` on the doc to one active member of the workspace the owner
 * may reach (`canShareDocWithPerson`), or to everyone in one named channel
 * the owner may see; changes the role of an entry already there. Its owner
 * only. Answers the doc as its owner now sees it, everyone who had it
 * before or has it now, and whether the entry is new ({@link DocShared}).
 * Whether it is new is read under the doc row's lock, which every change
 * of the access list takes.
 */
export const shareDoc = (
  access: DocAccess,
  input: { readonly target: DocShareTarget; readonly role: DocAccessRole },
): Effect.Effect<
  DocShared,
  DocShareTargetInvalid | DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const { target, role } = input;
    if (!namesARow(target)) {
      return yield* new DocShareTargetInvalid();
    }
    const { changed, result } = yield* changeSharing(
      access,
      target.kind === "user" ? [target.userId] : [],
      (tx, locked) =>
        Effect.gen(function* () {
          const shareable =
            target.kind === "user"
              ? yield* isShareablePerson(
                  tx,
                  access.workspaceId,
                  locked.actor,
                  locked.memberRows,
                  target.userId,
                )
              : yield* isShareableChannel(tx, access.workspaceId, locked.actor, target.channelId);
          if (!shareable) {
            return yield* new DocShareTargetInvalid();
          }
          const entry = entryOf(target);
          const [existing] = yield* tx
            .select({ role: docAccess.role })
            .from(docAccess)
            .where(
              and(
                eq(docAccess.workspaceId, access.workspaceId),
                eq(docAccess.docId, access.docId),
                entry.matches,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          yield* tx
            .insert(docAccess)
            .values({
              workspaceId: access.workspaceId,
              docId: access.docId,
              role,
              ...entry.values,
            })
            .onConflictDoUpdate({
              target: [docAccess.docId, entry.column],
              targetWhere: sql`${entry.column} is not null`,
              set: { role, updatedAt: sql`now()` },
            })
            .pipe(Effect.mapError(toDatabaseError));
          return existing === undefined;
        }),
    );
    const shared: DocShared = { ...changed, added: result };
    return shared;
  }).pipe(Effect.withSpan("shareDoc"));

/**
 * Removes one entry from the doc's access list; removing the last one
 * makes it Private again, and its owner sees it in its folder again if it
 * had one. An entry that is not there changes nothing. Its owner only.
 * Answers as {@link shareDoc}: whoever lost the doc is among
 * `affectedUserIds`.
 */
export const unshareDoc = (
  access: DocAccess,
  input: { readonly target: DocShareTarget },
): Effect.Effect<
  DocSharingChanged,
  DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  changeSharing(access, [], (tx) => {
    const { target } = input;
    if (!namesARow(target)) {
      return Effect.void;
    }
    return tx
      .delete(docAccess)
      .where(
        and(
          eq(docAccess.workspaceId, access.workspaceId),
          eq(docAccess.docId, access.docId),
          entryOf(target).matches,
        ),
      )
      .pipe(Effect.asVoid, Effect.mapError(toDatabaseError));
  }).pipe(
    Effect.map(({ changed }) => changed),
    Effect.withSpan("unshareDoc"),
  );

/**
 * Removes every entry from the doc's access list in one write, so it is
 * Private again, back in its owner's folder if it had one, and turns its
 * public link off. A doc already Private with no link changes nothing.
 * Its owner only. Answers as {@link unshareDoc}: everyone who lost the doc
 * is among `affectedUserIds`.
 */
export const makeDocPrivate = (
  access: DocAccess,
): Effect.Effect<
  DocMadePrivate,
  DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  changeSharing(access, [], (tx) =>
    Effect.gen(function* () {
      yield* tx
        .delete(docAccess)
        .where(
          and(eq(docAccess.workspaceId, access.workspaceId), eq(docAccess.docId, access.docId)),
        )
        .pipe(Effect.mapError(toDatabaseError));
      // Only the owner gets here (`lockOwnDoc`), so they are `ownerId`.
      return yield* deletePublicLinkLocked(tx, access.workspaceId, access.docId, access.userId);
    }),
  ).pipe(
    Effect.map(({ changed, result }) => ({
      ...changed,
      ownerInboxChanged: result.ownerInboxChanged,
    })),
    Effect.withSpan("makeDocPrivate"),
  );
