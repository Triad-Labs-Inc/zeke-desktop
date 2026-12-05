import { canDeleteWorkspace } from "@zeke/shared/workspacePermissions";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { lockEmojiOf } from "./customEmoji.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import {
  channels,
  customEmoji,
  customEmojiNames,
  messageFiles,
  slackEmojiImportItems,
  slackEmojiImports,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { queueWorkspaceSlackTokensInTx } from "./slack/slackConnections.ts";
import { lockSlackOf } from "./slack/slackLock.ts";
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
}

/**
 * Permanently deletes the member's workspace and everything in it. Owners and
 * admins only (`canDeleteWorkspace`), checked against their locked row in
 * `workspace_members`.
 *
 * Inside one transaction (following canonical lock order across the package:
 * `workspace_invites` in id order -> all `workspace_members` in user_id order
 * -> all `channels` in id order -> `lockSlackOf` -> `lockEmojiOf` ->
 * `workspaces` -> `message_files`):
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
 *    `markStaleCustomEmojiRemoving`).
 * 4. Locks the `workspaces` row, detaches and marks every `message_files` row
 *    `removing` (in `id` order), releasing the `ON DELETE RESTRICT` foreign key
 *    to `messages` so the hourly R2 sweep deletes all stored bytes with zero
 *    orphans.
 * 5. Deletes the `workspaces` row, cascading channels, messages, members,
 *    invites, and Slack metadata rows.
 */
export const deleteWorkspace = (
  member: WorkspaceMember,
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

        const lockedImportItems = yield* tx
          .select({
            importId: slackEmojiImportItems.importId,
            name: slackEmojiImportItems.name,
          })
          .from(slackEmojiImportItems)
          .innerJoin(slackEmojiImports, eq(slackEmojiImports.id, slackEmojiImportItems.importId))
          .where(eq(slackEmojiImports.workspaceId, member.workspaceId))
          .orderBy(asc(slackEmojiImportItems.importId), asc(slackEmojiImportItems.name))
          .for("update", { of: slackEmojiImportItems })
          .pipe(Effect.mapError(toDatabaseError));
        if (lockedImportItems.length > 0) {
          yield* tx
            .delete(slackEmojiImportItems)
            .where(
              inArray(
                slackEmojiImportItems.importId,
                Array.from(new Set(lockedImportItems.map((row) => row.importId))),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }

        const lockedEmoji = yield* tx
          .select({ id: customEmoji.id })
          .from(customEmoji)
          .where(eq(customEmoji.workspaceId, member.workspaceId))
          .orderBy(asc(customEmoji.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (lockedEmoji.length > 0) {
          yield* tx
            .update(customEmoji)
            .set({
              status: "removing",
              removingAt: sql`coalesce(${customEmoji.removingAt}, now())`,
            })
            .where(
              inArray(
                customEmoji.id,
                lockedEmoji.map((row) => row.id),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }

        yield* tx
          .delete(customEmojiNames)
          .where(eq(customEmojiNames.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .delete(slackEmojiImports)
          .where(eq(slackEmojiImports.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));

        // Step 6: lock workspaces row, detach and mark message_files removing, then delete workspace.
        const [lockedWorkspace] = yield* tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, member.workspaceId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (lockedWorkspace === undefined) {
          return yield* new NotAWorkspaceMember();
        }

        const lockedFiles = yield* tx
          .select({ id: messageFiles.id })
          .from(messageFiles)
          .where(eq(messageFiles.workspaceId, member.workspaceId))
          .orderBy(asc(messageFiles.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (lockedFiles.length > 0) {
          yield* tx
            .update(messageFiles)
            .set({
              status: "removing",
              removingAt: sql`coalesce(${messageFiles.removingAt}, now())`,
              messageId: null,
              position: null,
              attachedAt: null,
            })
            .where(
              inArray(
                messageFiles.id,
                lockedFiles.map((row) => row.id),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }

        yield* tx
          .delete(workspaces)
          .where(eq(workspaces.id, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));

        return {
          memberUserIds: lockedMembers.map((row) => row.userId),
          revokedSlackTokens,
        };
      }),
    );
  }).pipe(Effect.withSpan("deleteWorkspace"));
