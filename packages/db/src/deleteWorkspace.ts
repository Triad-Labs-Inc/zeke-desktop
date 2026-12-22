import { canDeleteWorkspace } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, gt, isNotNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { lockEmojiOf } from "./customEmoji.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import { type AuditContext, insertSecurityAuditEventTx } from "./auditLog.ts";
import {
  channels,
  customEmoji,
  docs,
  customEmojiNames,
  docImages,
  messageFiles,
  messages,
  slackEmojiImportItems,
  slackEmojiImports,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { queueWorkspaceSlackTokensInTx } from "./slack/slackConnections.ts";
import { lockSlackOf } from "./slack/slackLock.ts";
import { dropUnfinishedPublishesLocked } from "./spacePublishDrops.ts";
import {
  activeMember,
  NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/** What {@link deleteWorkspace} hands back for post-commit notifications and Slack revocation. */
export interface DeletedWorkspace {
  /** Every user who had a row in the workspace, so the room closes their live connections. */
  readonly memberUserIds: ReadonlyArray<string>;
  /** Ids in `slack_tokens_to_revoke` queued during deletion, for immediate best-effort revocation. */
  readonly revokedSlackTokens: ReadonlyArray<string>;
  /** The store key of the workspace's picture, for the server to delete; `null` for none. */
  readonly iconKey: string | null;
  /**
   * The workspace's docs, which the delete cascades away, and the doc ids
   * of its unfinished Space publishes, whose rooms may hold a seeded state:
   * the server wipes all their rooms.
   */
  readonly docIds: ReadonlyArray<string>;
}

/**
 * Permanently deletes the member's workspace and everything in it. Owners and
 * admins only (`canDeleteWorkspace`), checked against their locked row in
 * `workspace_members`.
 *
 * Inside one transaction (following canonical lock order across the package:
 * `workspace_invites` in id order -> all `workspace_members` in user_id order
 * -> all `channels` in id order -> `lockSlackOf` -> `lockEmojiOf` ->
 * `workspaces` -> deleted `messages` with files -> `doc_images` -> `message_files`):
 * 1. Locks all `workspace_invites`, `workspace_members`, and `channels` up
 *    front so the final `DELETE FROM workspaces` cascade never acquires locks
 *    out of order against concurrent member, invite, or channel writes.
 * 2. Deletes all Slack OAuth attempts and accounts and releases any ready bot
 *    token into `slack_tokens_to_revoke` so the background revoker revokes them
 *    at Slack.
 * 3. Under `lockEmojiOf`, deletes `slack_emoji_import_items` in `(import_id,
 *    name)` order, locks and marks `custom_emoji` `removing` in `id` order,
 *    deletes `custom_emoji_names`, and deletes `slack_emoji_imports` (matching
 *    the lock order of `claimSlackEmojiItems`, `failCustomEmojiStore`, and
 *    `markStaleCustomEmojiRemoving`), using single-parameter CTEs with no
 *    parameter-count ceiling.
 * 4. Locks the `workspaces` row, locks deleted `messages` with `file_count > 0`
 *    (matching `markFilesOfDeletedRemoving`'s `messages -> message_files` lock
 *    order), locks non-removing `doc_images` rows in `id` order before touching
 *    `workspace_storage`, then detaches and marks every `message_files` row
 *    `removing` in `id` order via a single-parameter CTE (releasing the
 *    `ON DELETE RESTRICT` foreign key to `messages` so the hourly R2 sweep
 *    deletes all stored bytes with zero orphans), then marks the locked
 *    `doc_images` rows `removing` in `id` order (they have no foreign key to
 *    the workspace).
 * 5. Deletes the `workspaces` row, cascading channels, messages, members,
 *    invites, and Slack metadata rows.
 */
export const deleteWorkspace = (
  member: WorkspaceMember,
  audit?: AuditContext,
): Effect.Effect<
  DeletedWorkspace,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Step 1: lock all workspace_invites in id order before workspace_members.
        yield* tx
          .select({ id: workspaceInvites.id })
          .from(workspaceInvites)
          .where(eq(workspaceInvites.workspaceId, member.workspaceId))
          .orderBy(asc(workspaceInvites.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));

        // Step 2: lock all workspace_members in user_id order and verify the actor.
        const lockedMembers = yield* tx
          .select({
            userId: workspaceMembers.userId,
            role: workspaceMembers.role,
            isActive: sql<boolean>`${activeMember}`,
          })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.workspaceId, member.workspaceId))
          .orderBy(asc(workspaceMembers.userId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const actor = lockedMembers.find((row) => row.userId === member.userId);
        if (actor === undefined || !actor.isActive) {
          return yield* new NotAWorkspaceMember();
        }
        if (!canDeleteWorkspace(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }

        // Step 3: lock all channels in id order.
        yield* tx
          .select({ id: channels.id })
          .from(channels)
          .where(eq(channels.workspaceId, member.workspaceId))
          .orderBy(asc(channels.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));

        // Step 4: Slack lock -> attempts (id order) -> slack_workspaces -> slack_accounts -> revoke queue.
        yield* lockSlackOf(tx, member.workspaceId);
        const revokedSlackTokens = yield* queueWorkspaceSlackTokensInTx(tx, member.workspaceId);

        // Step 5: emoji lock -> slack_emoji_import_items -> custom_emoji -> custom_emoji_names -> slack_emoji_imports.
        yield* lockEmojiOf(tx, member.workspaceId);

        yield* tx
          .execute(
            sql`with locked as materialized (
                  select item.import_id, item.name
                  from ${slackEmojiImportItems} as item
                  join ${slackEmojiImports} as imp on imp.id = item.import_id
                  where imp.workspace_id = ${member.workspaceId}::uuid
                  order by item.import_id, item.name
                  for update of item
                )
                delete from ${slackEmojiImportItems} as item
                using locked
                where item.import_id = locked.import_id and item.name = locked.name`,
          )
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .execute(
            sql`with locked as materialized (
                  select id from ${customEmoji}
                  where workspace_id = ${member.workspaceId}::uuid
                  order by id
                  for update
                )
                update ${customEmoji} as emoji
                set status = 'removing',
                    removing_at = coalesce(emoji.removing_at, now())
                from locked
                where emoji.id = locked.id`,
          )
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .delete(customEmojiNames)
          .where(eq(customEmojiNames.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .delete(slackEmojiImports)
          .where(eq(slackEmojiImports.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));

        // Step 6: lock workspaces row, lock deleted messages that still have
        // file_count > 0 before locking message_files (matching
        // markFilesOfDeletedRemoving's lock order), detach and mark every
        // message_files row removing via a single-parameter CTE, then delete
        // the workspace.
        const [lockedWorkspace] = yield* tx
          .select({ id: workspaces.id, iconKey: workspaces.iconKey })
          .from(workspaces)
          .where(eq(workspaces.id, member.workspaceId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (lockedWorkspace === undefined) {
          return yield* new NotAWorkspaceMember();
        }

        yield* tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, member.workspaceId),
              isNotNull(messages.deletedAt),
              gt(messages.fileCount, 0),
            ),
          )
          .orderBy(asc(messages.deletedAt), asc(messages.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));

        // Lock the workspace's active doc images in id order before the
        // `message_files` update touches `workspace_storage`, so this never
        // deadlocks with image cleanup paths (`markDocImagesRemoving`,
        // `markOrphanDocImagesRemoving`) that lock `doc_images` before firing
        // the storage trigger (`workspaceStorage.ts`).
        yield* tx
          .execute(
            sql`select id from ${docImages}
                where workspace_id = ${member.workspaceId}::uuid and status <> 'removing'
                order by id
                for update`,
          )
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .execute(
            sql`with locked as materialized (
                  select id from ${messageFiles}
                  where workspace_id = ${member.workspaceId}::uuid
                  order by id
                  for update
                )
                update ${messageFiles} as file
                set status = 'removing',
                    removing_at = coalesce(file.removing_at, now()),
                    message_id = null,
                    position = null,
                    attached_at = null
                from locked
                where file.id = locked.id`,
          )
          .pipe(Effect.mapError(toDatabaseError));

        // Doc images have no foreign key to the workspace (their bytes must
        // be swept first): they turn removing in id order, as the files do,
        // and the docs' cascade then clears their doc_id.
        yield* tx
          .execute(
            sql`with locked as materialized (
                  select id from ${docImages}
                  where workspace_id = ${member.workspaceId}::uuid and status <> 'removing'
                  order by id
                  for update
                )
                update ${docImages} as image
                set status = 'removing', removing_at = now()
                from locked
                where image.id = locked.id`,
          )
          .pipe(Effect.mapError(toDatabaseError));

        // Under the workspace row's lock, which every doc insert's foreign
        // key check waits on, so no doc is created between this and the delete.
        const deletedDocs = yield* tx
          .select({ id: docs.id })
          .from(docs)
          .where(eq(docs.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        // Every member row is locked above, so no publish starts meanwhile.
        const unfinishedPublishes = yield* dropUnfinishedPublishesLocked(tx, {
          workspaceId: member.workspaceId,
        });

        yield* tx
          .delete(workspaces)
          .where(eq(workspaces.id, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));

        yield* insertSecurityAuditEventTx(tx, {
          actorId: actor.userId,
          workspaceId: member.workspaceId,
          targetResourceId: member.workspaceId,
          action: "workspace.deleted",
          outcome: "success",
          correlationId: audit?.correlationId,
          metadata: {
            actorRole: actor.role,
            memberCount: lockedMembers.length,
            deletedDocCount: deletedDocs.length,
          },
        });

        return {
          memberUserIds: lockedMembers.map((row) => row.userId),
          revokedSlackTokens,
          iconKey: lockedWorkspace.iconKey,
          docIds: [...deletedDocs.map((row) => row.id), ...unfinishedPublishes],
        };
      }),
    );
  }).pipe(Effect.withSpan("deleteWorkspace"));
