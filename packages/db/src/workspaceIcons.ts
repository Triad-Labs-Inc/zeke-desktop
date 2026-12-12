import { type RetentionChoice, retentionForever } from "@zeke/shared/messageRetention";
import { canChangeWorkspaceIcon } from "@zeke/shared/workspacePermissions";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import { workspaces } from "./schema.ts";
import {
  iconVersionOf,
  lockActor,
  NotAWorkspaceMember,
  type WorkspaceMember,
  type WorkspaceOfMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * A workspace's picture: the store key of its bytes on the `workspaces`
 * row (`icon_key`), a version that moves up with every change
 * (`icon_version`), and whether an owner or admin removed it
 * (`icon_dismissed`). The bytes are the server's
 * (`workspaceIconRoutes.ts`, `slackTeamIcon.ts`): it stores new bytes under a new key before the row names them,
 * and deletes the bytes a change replaced after the change commits.
 *
 * Every change takes the actor's `WorkspaceMember`. A hand change (add,
 * replace, remove) is an owner's or admin's (`canChangeWorkspaceIcon`),
 * asked of their row locked and read again. The picture Slack gives when
 * the workspace is connected ({@link setWorkspaceIconFromSlack}) is taken
 * only while the workspace has none and nobody removed one, in the one
 * statement that writes it, so it never replaces a picture someone chose
 * nor brings back one someone removed.
 */

/** A workspace's picture as the server serves it. */
export interface WorkspaceIconRow {
  /** The store key of its bytes, or `null` for none. */
  readonly key: string | null;
  /** The row's counter: the picture's version while `key` is set. */
  readonly version: number;
  /** Whether an owner or admin removed the picture. */
  readonly dismissed: boolean;
}

/** What a hand change answers: the workspace now, and the key it no longer names. */
export interface WorkspaceIconChanged {
  readonly workspace: WorkspaceOfMember;
  /** The key of the bytes the change replaced or removed, to delete; `null` for none. */
  readonly replacedKey: string | null;
  /**
   * Whether the picture changed (and its version moved): `false` only for
   * a removal while there was none.
   */
  readonly changed: boolean;
}

/** The member's workspace's picture (any member may read it). */
export const findWorkspaceIcon = (
  member: WorkspaceMember,
): Effect.Effect<WorkspaceIconRow, NotAWorkspaceMember | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        key: workspaces.iconKey,
        version: workspaces.iconVersion,
        dismissed: workspaces.iconDismissed,
      })
      .from(workspaces)
      .where(eq(workspaces.id, member.workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    return row;
  }).pipe(Effect.withSpan("findWorkspaceIcon"));

/**
 * Changes the picture inside one transaction, after locking the actor's
 * member row (the lock order in `workspaces.ts`) and checking their role:
 * one statement locks the `workspaces` row, reads the key it names, and
 * writes `set`, moving the version only when the key changes.
 */
const changeIcon = (
  member: WorkspaceMember,
  set: { readonly key: string | null; readonly dismissed: boolean },
  spanName: string,
): Effect.Effect<
  WorkspaceIconChanged,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canChangeWorkspaceIcon(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [row] = yield* tx
          .execute<{
            readonly id: string;
            readonly name: string;
            readonly link_previews: boolean;
            readonly public_doc_links_enabled: boolean;
            readonly message_retention: RetentionChoice | null;
            readonly icon_version: number | null;
            readonly previous_key: string | null;
          }>(
            sql`with before as materialized (
                select icon_key from ${workspaces} where id = ${member.workspaceId}::uuid for update
              )
              update ${workspaces} set
                icon_key = ${set.key}::text,
                icon_version = case
                  when (select icon_key from before) is distinct from ${set.key}::text
                  then icon_version + 1 else icon_version end,
                icon_dismissed = ${set.dismissed}
              where id = ${member.workspaceId}::uuid
              returning id, name, link_previews, public_doc_links_enabled, message_retention,
                ${iconVersionOf} as icon_version,
                (select icon_key from before) as previous_key`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new NotAWorkspaceMember();
        }
        const changed = row.previous_key !== set.key;
        return {
          workspace: {
            id: row.id,
            name: row.name,
            role: actor.role,
            linkPreviews: row.link_previews,
            messageRetention: row.message_retention ?? retentionForever,
            publicDocLinksEnabled: row.public_doc_links_enabled,
            iconVersion: row.icon_version,
          },
          replacedKey: changed ? row.previous_key : null,
          changed,
        };
      }),
    );
  }).pipe(Effect.withSpan(spanName));

/**
 * Makes the bytes at `key` (already stored) the workspace's picture, for an
 * owner or admin: a new version, and a removal before it no longer holds
 * Slack back.
 */
export const setWorkspaceIcon = (member: WorkspaceMember, key: string) =>
  changeIcon(member, { key, dismissed: false }, "setWorkspaceIcon");

/**
 * Removes the workspace's picture, for an owner or admin: a new version, and
 * connecting Slack no longer brings one back by itself. Removing when there
 * is none still marks it removed, but keeps the version and answers
 * `changed: false`.
 */
export const clearWorkspaceIcon = (member: WorkspaceMember) =>
  changeIcon(member, { key: null, dismissed: true }, "clearWorkspaceIcon");

/**
 * Makes the bytes at `key` (already stored) the workspace's picture only if
 * it has none and nobody removed one, in one statement, so a picture an
 * owner or admin chose or removed meanwhile always wins. Answers whether it
 * was taken; when not, the caller deletes the bytes. `member` is whoever
 * just connected the workspace to Slack (which only an owner or admin may);
 * no role is asked again.
 */
export const setWorkspaceIconFromSlack = (
  member: WorkspaceMember,
  key: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const taken = yield* drizzle
      .update(workspaces)
      .set({ iconKey: key, iconVersion: sql`${workspaces.iconVersion} + 1` })
      .where(
        and(
          eq(workspaces.id, member.workspaceId),
          isNull(workspaces.iconKey),
          eq(workspaces.iconDismissed, false),
        ),
      )
      .returning({ id: workspaces.id })
      .pipe(Effect.mapError(toDatabaseError));
    return taken.length > 0;
  }).pipe(Effect.withSpan("setWorkspaceIconFromSlack"));
