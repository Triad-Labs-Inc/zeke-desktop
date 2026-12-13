import { grantsDmSync } from "@zeke/shared/slackDms";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRow } from "../channelRowLock.ts";
import type { ChannelAccess } from "../channels.ts";
import {
  channelMembers,
  channels,
  isSlackDmChannel,
  slackAccounts,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackWorkspaces,
} from "../schema.ts";
import { lockMemberRows } from "../workspaces.ts";
import { activateDmLinkInTx } from "./slackDmLinks.ts";
import {
  readSharedLinkIdsInTx,
  SlackDmAccountMissing,
  SlackDmMissingScopes,
  SlackDmNotConnected,
  SlackDmSyncNotAllowed,
  unlinkDmLinksInTx,
} from "./slackDmSync.ts";
import { lockSlackOf } from "./slackLock.ts";

/**
 * Per-conversation Slack DM sync stop & resume (`slack_dm_sync_links.state = 'stopped'`).
 *
 * Each participant controls their own sync on a synced DM without touching
 * their global DM sync or other synced DMs:
 * - Stopping marks the caller's `slack_dm_sync_links` row `stopped` so Slack
 *   DM discovery and live inbound events never re-link it behind their back.
 *   If no other participant still actively syncs the link, `slack_links` is
 *   unlinked and any running history copy stops (existing copies always stay).
 * - Resuming flips the caller's `stopped` row back to `active` (re-activating
 *   `slack_links` and reserving a catch-up history band when it was unlinked)
 *   as long as workspace DM sync and the caller's own DM sync are active.
 *
 * Canonical lock order (matching `slackConnections.ts`):
 * `workspace_members` (1) -> `channels` (2) -> `lockSlackOf` (3) ->
 * `slack_workspaces` share (5) -> `slack_accounts` share (6) ->
 * `slack_dm_syncs` share (11b) -> `slack_links` then `slack_dm_sync_links` (12) ->
 * `slack_history_copies` (13).
 */

export interface StoppedChannelSlackDm {
  readonly changed: boolean;
  readonly unlinked: boolean;
  readonly affectedUserIds: ReadonlyArray<string>;
}

export interface ResumedChannelSlackDm {
  readonly changed: boolean;
  readonly linkId: string | null;
  readonly slackChannelId: string | null;
  readonly needsBoundary: boolean;
  readonly copyId: string | null;
  readonly affectedUserIds: ReadonlyArray<string>;
}

const memberIdsOfChannelInTx = (
  tx: Transaction,
  workspaceId: string,
  channelId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  tx
    .select({ userId: channelMembers.userId })
    .from(channelMembers)
    .where(
      and(eq(channelMembers.workspaceId, workspaceId), eq(channelMembers.channelId, channelId)),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.userId)),
    );

/**
 * Stops Slack DM sync for the caller alone on `access.channelId` (keeping all
 * synced messages and files in Zeke). Idempotent when the caller is not
 * actively syncing this DM.
 */
export const stopChannelSlackDmSync = (
  access: ChannelAccess,
): Effect.Effect<StoppedChannelSlackDm, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Step 1: lock member row and confirm active membership.
        const lockedMembers = yield* lockMemberRows(tx, access.workspaceId, [access.userId]);
        if (lockedMembers[0]?.isActive !== true) {
          return { changed: false, unlinked: false, affectedUserIds: [] };
        }

        // Step 2: lock channel row and verify it is a conversation.
        const visibility = yield* lockChannelRow(tx, access.workspaceId, access.channelId);
        if (visibility === null) {
          return { changed: false, unlinked: false, affectedUserIds: [] };
        }
        const [channelRow] = yield* tx
          .select({ kind: channels.kind })
          .from(channels)
          .where(
            and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (channelRow?.kind !== "conversation") {
          return { changed: false, unlinked: false, affectedUserIds: [] };
        }

        // Step 3: workspace Slack lock.
        yield* lockSlackOf(tx, access.workspaceId);

        // Step 12: lock the active DM link for this conversation, then the caller's sync-link row.
        const [activeLink] = yield* tx
          .select({ id: slackLinks.id })
          .from(slackLinks)
          .innerJoin(
            slackChannels,
            and(
              eq(slackChannels.workspaceId, slackLinks.workspaceId),
              eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
              isSlackDmChannel,
            ),
          )
          .where(
            and(
              eq(slackLinks.workspaceId, access.workspaceId),
              eq(slackLinks.channelId, access.channelId),
              eq(slackLinks.status, "active"),
            ),
          )
          .for("update", { of: slackLinks })
          .pipe(Effect.mapError(toDatabaseError));
        if (activeLink === undefined) {
          return { changed: false, unlinked: false, affectedUserIds: [] };
        }

        const [ownSyncLink] = yield* tx
          .select({ linkId: slackDmSyncLinks.linkId })
          .from(slackDmSyncLinks)
          .where(
            and(
              eq(slackDmSyncLinks.workspaceId, access.workspaceId),
              eq(slackDmSyncLinks.userId, access.userId),
              eq(slackDmSyncLinks.linkId, activeLink.id),
              eq(slackDmSyncLinks.state, "active"),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (ownSyncLink === undefined) {
          return { changed: false, unlinked: false, affectedUserIds: [] };
        }

        yield* tx
          .update(slackDmSyncLinks)
          .set({ state: "stopped", updatedAt: sql`now()` })
          .where(
            and(
              eq(slackDmSyncLinks.workspaceId, access.workspaceId),
              eq(slackDmSyncLinks.userId, access.userId),
              eq(slackDmSyncLinks.linkId, activeLink.id),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));

        const sharedSet = yield* readSharedLinkIdsInTx(tx, access.workspaceId, access.userId, [
          activeLink.id,
        ]);
        const unlinkedCount = sharedSet.has(activeLink.id)
          ? 0
          : yield* unlinkDmLinksInTx(tx, access.workspaceId, [activeLink.id]);
        const affectedUserIds = yield* memberIdsOfChannelInTx(
          tx,
          access.workspaceId,
          access.channelId,
        );
        return {
          changed: true,
          unlinked: unlinkedCount > 0,
          affectedUserIds,
        };
      }),
    );
  }).pipe(Effect.withSpan("stopChannelSlackDmSync"));

/**
 * Resumes Slack DM sync for the caller on `access.channelId` after a previous
 * per-DM stop. Re-activates the DM's `slack_links` row (with a catch-up history
 * copy from its previous boundary) if it was unlinked.
 */
export const resumeChannelSlackDmSync = (
  access: ChannelAccess,
): Effect.Effect<
  ResumedChannelSlackDm,
  | DatabaseError
  | SlackDmNotConnected
  | SlackDmSyncNotAllowed
  | SlackDmAccountMissing
  | SlackDmMissingScopes,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Step 1: lock member row.
        const lockedMembers = yield* lockMemberRows(tx, access.workspaceId, [access.userId]);
        if (lockedMembers[0]?.isActive !== true) {
          return {
            changed: false,
            linkId: null,
            slackChannelId: null,
            needsBoundary: false,
            copyId: null,
            affectedUserIds: [],
          };
        }

        // Step 2: lock channel row and verify it is a conversation.
        const visibility = yield* lockChannelRow(tx, access.workspaceId, access.channelId);
        if (visibility === null) {
          return {
            changed: false,
            linkId: null,
            slackChannelId: null,
            needsBoundary: false,
            copyId: null,
            affectedUserIds: [],
          };
        }
        const [channelRow] = yield* tx
          .select({ kind: channels.kind })
          .from(channels)
          .where(
            and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (channelRow?.kind !== "conversation") {
          return {
            changed: false,
            linkId: null,
            slackChannelId: null,
            needsBoundary: false,
            copyId: null,
            affectedUserIds: [],
          };
        }

        // Step 3: workspace Slack lock.
        yield* lockSlackOf(tx, access.workspaceId);

        // Step 5: workspace connected and DM sync allowed.
        const [workspace] = yield* tx
          .select({
            status: slackWorkspaces.status,
            slackTeamId: slackWorkspaces.slackTeamId,
            allowDmSync: slackWorkspaces.allowDmSync,
          })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, access.workspaceId))
          .for("share")
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined || workspace.status !== "connected") {
          return yield* new SlackDmNotConnected();
        }
        if (!workspace.allowDmSync) {
          return yield* new SlackDmSyncNotAllowed();
        }

        // Step 6: caller's connected Slack account with DM read scopes.
        const [account] = yield* tx
          .select({
            scopes: slackAccounts.scopes,
            hasToken: sql<boolean>`${slackAccounts.tokenCiphertext} is not null`,
          })
          .from(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, access.workspaceId),
              eq(slackAccounts.userId, access.userId),
              eq(slackAccounts.slackTeamId, workspace.slackTeamId),
              eq(slackAccounts.status, "connected"),
            ),
          )
          .for("share")
          .pipe(Effect.mapError(toDatabaseError));
        if (account === undefined || !account.hasToken) {
          return yield* new SlackDmAccountMissing();
        }
        if (!grantsDmSync(account.scopes)) {
          return yield* new SlackDmMissingScopes();
        }

        // Step 11b: caller's personal DM sync must be active.
        const [dmSync] = yield* tx
          .select({ state: slackDmSyncs.state })
          .from(slackDmSyncs)
          .where(
            and(
              eq(slackDmSyncs.workspaceId, access.workspaceId),
              eq(slackDmSyncs.userId, access.userId),
            ),
          )
          .for("share")
          .pipe(Effect.mapError(toDatabaseError));
        if (dmSync?.state !== "active") {
          return {
            changed: false,
            linkId: null,
            slackChannelId: null,
            needsBoundary: false,
            copyId: null,
            affectedUserIds: [],
          };
        }

        // Step 12: find the caller's stopped DM link row on this conversation.
        const [stopped] = yield* tx
          .select({
            linkId: slackLinks.id,
            slackChannelId: slackLinks.slackChannelId,
            kind: slackChannels.kind,
          })
          .from(slackLinks)
          .innerJoin(
            slackDmSyncLinks,
            and(
              eq(slackDmSyncLinks.workspaceId, slackLinks.workspaceId),
              eq(slackDmSyncLinks.linkId, slackLinks.id),
              eq(slackDmSyncLinks.userId, access.userId),
              eq(slackDmSyncLinks.state, "stopped"),
            ),
          )
          .innerJoin(
            slackChannels,
            and(
              eq(slackChannels.workspaceId, slackLinks.workspaceId),
              eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
              isSlackDmChannel,
              eq(slackChannels.gone, false),
              eq(slackChannels.isDeleted, false),
              eq(slackChannels.isArchived, false),
            ),
          )
          .where(
            and(
              eq(slackLinks.workspaceId, access.workspaceId),
              eq(slackLinks.channelId, access.channelId),
            ),
          )
          .for("update", { of: slackLinks })
          .pipe(Effect.mapError(toDatabaseError));
        if (stopped === undefined || (stopped.kind !== "im" && stopped.kind !== "mpim")) {
          return {
            changed: false,
            linkId: null,
            slackChannelId: null,
            needsBoundary: false,
            copyId: null,
            affectedUserIds: [],
          };
        }

        const linked = yield* activateDmLinkInTx(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          slackChannelId: stopped.slackChannelId,
          kind: stopped.kind,
          channelId: access.channelId,
          createdConversation: false,
          activeSyncUserIds: [access.userId],
          resumeActor: true,
          emitHistoryLine: false,
        });
        const affectedUserIds = yield* memberIdsOfChannelInTx(
          tx,
          access.workspaceId,
          access.channelId,
        );
        return {
          changed: true,
          linkId: linked.linkId,
          slackChannelId: stopped.slackChannelId,
          needsBoundary: linked.needsBoundary,
          copyId: linked.copyId,
          affectedUserIds,
        };
      }),
    );
  }).pipe(Effect.withSpan("resumeChannelSlackDmSync"));
