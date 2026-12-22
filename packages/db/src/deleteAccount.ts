import { asc, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import { deleteWorkspaceLocked } from "./deleteWorkspace.ts";
import { departLocked, type WorkspaceDeparture } from "./members.ts";
import {
  accounts,
  analyticsPreferences,
  messageFiles,
  notificationSettings,
  pushDevices,
  sessions,
  users,
  workspaceInvites,
  workspaceMembers,
} from "./schema.ts";

/**
 * Raised when a user attempts to delete their account while still owning at
 * least one workspace that has other members.
 */
export class AccountOwnsSharedWorkspaceError extends Schema.TaggedError<
  AccountOwnsSharedWorkspaceError,
  { readonly brand: unique symbol }
>()("AccountOwnsSharedWorkspaceError", {
  workspaceIds: Schema.Array(Schema.String),
}) {}

/** A workspace departure performed during account deletion, for room notices. */
export interface AccountWorkspaceDeparture {
  readonly workspaceId: string;
  readonly departure: WorkspaceDeparture;
}

/** What {@link deleteUserAccount} hands back for post-commit revocation and cleanup. */
export interface DeletedAccount {
  readonly deletedAt: Date;
  readonly slackTokens: ReadonlyArray<string>;
  readonly deletedWorkspaceIds: ReadonlyArray<string>;
  readonly departedWorkspaces: ReadonlyArray<AccountWorkspaceDeparture>;
  readonly deletedIconKeys: ReadonlyArray<string>;
  readonly deletedDocIds: ReadonlyArray<string>;
}

const anonymizedAccountName = "Deleted User";

/** Deterministic, PII-free email placeholder using Web Crypto SHA-256. */
const anonymizedAccountEmail = (userId: string) =>
  Effect.promise(async () => {
    const encoded = new TextEncoder().encode(userId);
    const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
    const hex = Array.from(new Uint8Array(hashBuffer), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return `deleted-${hex.slice(0, 16)}@deleted.invalid`;
  });

/**
 * Self-service account deletion, atomic in one transaction:
 *
 * 1. Blocks with {@link AccountOwnsSharedWorkspaceError} while the user still
 *    owns any workspace that has other members (the user must transfer
 *    ownership or delete those workspaces first).
 * 2. Deletes any solo workspace the user owns (queueing its Slack tokens and
 *    marking its files/images/emoji `removing`).
 * 3. Departs every non-owner workspace membership via {@link departLocked}
 *    (queueing the user's Slack tokens into `slack_tokens_to_revoke`, settling
 *    Spaces, and dropping unfinished publishes while preserving shared team
 *    messages, channels, and workspace artifacts).
 * 4. Marks any remaining unsent `message_files` uploaded by the user as
 *    `removing` so the R2 sweep deletes their bytes.
 * 5. Deletes all Better Auth `sessions` and `accounts` rows, plus personal
 *    `push_devices`, `notification_settings`, and `analytics_preferences`.
 * 6. Scrubs personal profile fields (`name`, `email`, `emailVerified`, `image`)
 *    on the `users` row while retaining the row id for historical foreign-key
 *    integrity.
 */
export const deleteUserAccount = (
  userId: string,
): Effect.Effect<DeletedAccount, AccountOwnsSharedWorkspaceError | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const redactedEmail = yield* anonymizedAccountEmail(userId);
    const deletedAt = new Date();

    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Lock all memberships of this user in workspace_id order.
        const memberships = yield* tx
          .select({
            workspaceId: workspaceMembers.workspaceId,
            role: workspaceMembers.role,
          })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.userId, userId))
          .orderBy(asc(workspaceMembers.workspaceId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));

        const ownedWorkspaceIds = memberships
          .filter((row) => row.role === "owner")
          .map((row) => row.workspaceId);
        const nonOwnerWorkspaceIds = memberships
          .filter((row) => row.role !== "owner")
          .map((row) => row.workspaceId);

        // Inspect all owned workspaces under canonical lock order to distinguish
        // shared workspaces (block deletion) from solo workspaces (delete).
        const sharedOwnedWorkspaceIds: Array<string> = [];
        const soloOwnedWorkspaces: Array<{
          readonly workspaceId: string;
          readonly lockedMembers: ReadonlyArray<{ readonly userId: string }>;
        }> = [];

        for (const workspaceId of ownedWorkspaceIds) {
          yield* tx
            .select({ id: workspaceInvites.id })
            .from(workspaceInvites)
            .where(eq(workspaceInvites.workspaceId, workspaceId))
            .orderBy(asc(workspaceInvites.id))
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));

          const lockedMembers = yield* tx
            .select({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(eq(workspaceMembers.workspaceId, workspaceId))
            .orderBy(asc(workspaceMembers.userId))
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));

          if (lockedMembers.some((row) => row.userId !== userId)) {
            sharedOwnedWorkspaceIds.push(workspaceId);
          } else {
            soloOwnedWorkspaces.push({ workspaceId, lockedMembers });
          }
        }

        if (sharedOwnedWorkspaceIds.length > 0) {
          return yield* new AccountOwnsSharedWorkspaceError({
            workspaceIds: sharedOwnedWorkspaceIds,
          });
        }

        const slackTokens: Array<string> = [];
        const deletedWorkspaceIds: Array<string> = [];
        const departedWorkspaces: Array<AccountWorkspaceDeparture> = [];
        const deletedIconKeys: Array<string> = [];
        const deletedDocIds: Array<string> = [];

        // Delete solo workspaces owned by this user.
        for (const solo of soloOwnedWorkspaces) {
          const deleted = yield* deleteWorkspaceLocked(
            tx,
            solo.workspaceId,
            solo.lockedMembers,
          ).pipe(Effect.catchTag("NotAWorkspaceMember", () => Effect.succeed(undefined)));
          if (deleted !== undefined) {
            deletedWorkspaceIds.push(solo.workspaceId);
            slackTokens.push(...deleted.revokedSlackTokens);
            if (deleted.iconKey !== null) {
              deletedIconKeys.push(deleted.iconKey);
            }
            deletedDocIds.push(...deleted.docIds);
          }
        }

        // Depart every non-owner workspace while preserving shared channels/messages/artifacts.
        for (const workspaceId of nonOwnerWorkspaceIds) {
          const departure = yield* departLocked(tx, workspaceId, userId);
          slackTokens.push(...departure.slackTokens);
          deletedDocIds.push(...departure.droppedPublishDocIds);
          departedWorkspaces.push({ workspaceId, departure });
        }

        // Mark any remaining unsent uploads owned by this user as removing for R2 cleanup.
        yield* tx
          .execute(
            sql`with locked as materialized (
                  select id from ${messageFiles}
                  where uploaded_by = ${userId}
                    and message_id is null
                    and status <> 'removing'
                  order by id
                  for update
                )
                update ${messageFiles} as file
                set status = 'removing',
                    removing_at = coalesce(file.removing_at, now())
                from locked
                where file.id = locked.id`,
          )
          .pipe(Effect.mapError(toDatabaseError));

        // Revoke all Better Auth sessions and linked OAuth accounts + personal settings.
        yield* tx
          .delete(sessions)
          .where(eq(sessions.userId, userId))
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .delete(accounts)
          .where(eq(accounts.userId, userId))
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .delete(pushDevices)
          .where(eq(pushDevices.userId, userId))
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .delete(notificationSettings)
          .where(eq(notificationSettings.userId, userId))
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .delete(analyticsPreferences)
          .where(eq(analyticsPreferences.userId, userId))
          .pipe(Effect.mapError(toDatabaseError));

        // Scrub personal profile fields while preserving the user row for FK integrity.
        yield* tx
          .update(users)
          .set({
            name: anonymizedAccountName,
            email: redactedEmail,
            emailVerified: false,
            image: null,
          })
          .where(eq(users.id, userId))
          .pipe(Effect.mapError(toDatabaseError));

        return {
          deletedAt,
          slackTokens,
          deletedWorkspaceIds,
          departedWorkspaces,
          deletedIconKeys,
          deletedDocIds,
        };
      }),
    );
  }).pipe(Effect.withSpan("deleteUserAccount"));
