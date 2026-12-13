import {
  grantsDmSync,
  type SlackDmRevokedReason,
  type SlackDmSyncState,
} from "@zeke/shared/slackDms";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { stopSlackHistoryCopies } from "../historyBand.ts";
import {
  isSlackDmChannel,
  slackAccounts,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackHistoryCopies,
  slackLinks,
  slackWorkspaces,
} from "../schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../workspaces.ts";

/**
 * Per-person opt-in and workspace policy for syncing Slack direct messages
 * and group DMs (`slack_workspaces.allow_dm_sync`, `slack_dm_syncs`,
 * `slack_dm_sync_links`).
 *
 * Rules:
 * - Owners and admins may turn `allow_dm_sync` off or on for the workspace
 *   ({@link setSlackAllowDmSync}), and can never turn DM sync on for someone
 *   else or inspect anyone else's DM sync state. Turning `allow_dm_sync` off
 *   immediately stops active DM syncs for everyone in the workspace (copies
 *   stay); turning it back on leaves everyone `off` until they opt in again.
 * - Any active member (guests included) may opt in for themselves once the
 *   workspace is connected, `allow_dm_sync` is on, and their own connected
 *   Slack account (on the connected Slack team) holds the four DM read
 *   scopes (`grantsDmSync`).
 * - Stopping DM sync (`stopSlackDmSync`) deletes the person's active link
 *   rows (or marks them `removing` when `removeCopies: true` and NO other
 *   participant still has an `active` row on that link), and turns a DM's
 *   `slack_links` row `unlinked` (stopping its history copies) only when its
 *   last active participant stops.
 *
 * Lock order: step 11b in the combined list in `slackConnections.ts`
 * (after `slack_channel_members` (11), before `slack_links` (12),
 * `slack_history_copies` (13) and `slack_tokens_to_revoke` (14)).
 */

/** The workspace is not connected to Slack. */
export class SlackDmNotConnected extends Schema.TaggedError<
  SlackDmNotConnected,
  { readonly brand: unique symbol }
>()("SlackDmNotConnected", {}) {}

/** An owner or admin turned off Slack DM sync for this workspace. */
export class SlackDmSyncNotAllowed extends Schema.TaggedError<
  SlackDmSyncNotAllowed,
  { readonly brand: unique symbol }
>()("SlackDmSyncNotAllowed", {}) {}

/** The member has no connected Slack account in this workspace. */
export class SlackDmAccountMissing extends Schema.TaggedError<
  SlackDmAccountMissing,
  { readonly brand: unique symbol }
>()("SlackDmAccountMissing", {}) {}

/** The member's connected Slack account does not have the DM scopes yet. */
export class SlackDmMissingScopes extends Schema.TaggedError<
  SlackDmMissingScopes,
  { readonly brand: unique symbol }
>()("SlackDmMissingScopes", {}) {}

/** Previous DM copies are still being removed for this member. */
export class SlackDmRemovalInProgress extends Schema.TaggedError<
  SlackDmRemovalInProgress,
  { readonly brand: unique symbol }
>()("SlackDmRemovalInProgress", {}) {}

/** A member's own Slack DM sync state and progress, read for themselves only. */
export interface SlackDmSyncDetails {
  readonly state: SlackDmSyncState;
  readonly revokedReason: SlackDmRevokedReason | null;
  readonly hasScopes: boolean;
  readonly discovering: boolean;
  readonly totalConversations: number;
  readonly syncedConversations: number;
  readonly removingConversations: number;
}

/** Intent passed to {@link stopMemberSlackDmSyncInTx}. */
export type StopMemberDmSyncMode =
  { readonly kind: "stop"; readonly removeCopies: boolean } | { readonly kind: "leave" };

/** Pure decision for {@link reconcileSlackDmSyncOnFinishInTx} on OAuth finish. */
export const decideDmSyncOnFinish = (input: {
  readonly existingState: SlackDmSyncState | null;
  readonly requestDms: boolean;
  readonly allowDmSync: boolean;
  readonly grantsScopes: boolean;
  readonly accountSwitched: boolean;
}): {
  readonly retire: boolean;
  readonly next: "none" | "revoke" | "activate";
} => {
  if (input.existingState === "removing") {
    return { retire: false, next: "none" };
  }
  const retire = input.accountSwitched && input.existingState !== null;
  const hadActiveOrRevoked = input.existingState === "active" || input.existingState === "revoked";
  if (!input.grantsScopes) {
    return {
      retire,
      next: !input.accountSwitched && input.existingState === "active" ? "revoke" : "none",
    };
  }
  if (!input.allowDmSync) {
    return { retire, next: "none" };
  }
  const shouldActivate =
    input.requestDms ||
    input.existingState === "revoked" ||
    (input.accountSwitched && hadActiveOrRevoked);
  return { retire, next: shouldActivate ? "activate" : "none" };
};

/**
 * Pure classification of one member's active DM links into those shared
 * with another active syncer (keep link active, never remove copies) and
 * those exclusive to this member (unlink, and optionally schedule copy
 * removal).
 */
export const classifyDmLinks = (
  ownedLinkIds: ReadonlyArray<string>,
  sharedLinkIds: ReadonlySet<string>,
): {
  readonly exclusive: ReadonlyArray<string>;
  readonly shared: ReadonlyArray<string>;
} => {
  const exclusive: Array<string> = [];
  const shared: Array<string> = [];
  for (const linkId of ownedLinkIds) {
    if (sharedLinkIds.has(linkId)) {
      shared.push(linkId);
    } else {
      exclusive.push(linkId);
    }
  }
  return { exclusive, shared };
};

const activeRowValues = () => ({
  state: "active" as const,
  revokedReason: null,
  discoveryDue: true,
  discoveryDone: false,
  cursor: null,
  leaseId: null,
  leaseUntil: null,
  pausedUntil: null,
  startedAt: sql`now()`,
  completedAt: null,
  stoppedAt: null,
  updatedAt: sql`now()`,
});

const stoppedRowSet = (state: "off" | "removing") => ({
  state,
  revokedReason: null,
  discoveryDue: false,
  cursor: null,
  leaseId: null,
  leaseUntil: null,
  pausedUntil: null,
  stoppedAt: sql`now()`,
  updatedAt: sql`now()`,
});

export const revokedRowSet = (reason: SlackDmRevokedReason) => ({
  state: "revoked" as const,
  revokedReason: reason,
  discoveryDue: false,
  leaseId: null,
  leaseUntil: null,
  pausedUntil: null,
  updatedAt: sql`now()`,
});

/**
 * Reads `member`'s own DM sync row (and link progress counts only when
 * `active` or `removing`), given the already-computed `hasScopes` from the
 * workspace's connected Slack team and the member's connected account.
 * Used directly by `findSlackConnection` so `connection()` never runs
 * duplicate workspace/account queries or count queries for non-opted-in
 * members.
 */
export const findSlackDmSyncForMember = (
  drizzle: ReturnType<typeof drizzleOf>,
  member: WorkspaceMember,
  hasScopes: boolean,
): Effect.Effect<SlackDmSyncDetails, DatabaseError> =>
  Effect.gen(function* () {
    const [sync] = yield* drizzle
      .select({
        state: slackDmSyncs.state,
        revokedReason: slackDmSyncs.revokedReason,
        discoveryDone: slackDmSyncs.discoveryDone,
      })
      .from(slackDmSyncs)
      .where(
        and(
          eq(slackDmSyncs.workspaceId, member.workspaceId),
          eq(slackDmSyncs.userId, member.userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const state: SlackDmSyncState = sync?.state ?? "off";
    const revokedReason: SlackDmRevokedReason | null =
      state === "revoked" ? (sync?.revokedReason ?? null) : null;

    if (state !== "active" && state !== "removing") {
      return {
        state,
        revokedReason,
        hasScopes,
        discovering: false,
        totalConversations: 0,
        syncedConversations: 0,
        removingConversations: 0,
      };
    }

    const countsResult = yield* drizzle
      .execute<{
        readonly total_active: number;
        readonly synced_active: number;
        readonly removing_count: number;
      }>(
        sql`
        select
          count(*) filter (where l.state = 'active')::int as total_active,
          count(*) filter (
            where l.state = 'active'
              and not exists (
                select 1 from ${slackHistoryCopies} c
                where c.link_id = l.link_id
                  and c.state in ('queued', 'copying')
              )
          )::int as synced_active,
          count(*) filter (where l.state = 'removing')::int as removing_count
        from ${slackDmSyncLinks} l
        where l.workspace_id = ${member.workspaceId}::uuid
          and l.user_id = ${member.userId}
      `,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const counts = countsResult.rows[0];
    return {
      state,
      revokedReason,
      hasScopes,
      discovering: state === "active" && sync?.discoveryDone !== true,
      totalConversations: counts?.total_active ?? 0,
      syncedConversations: counts?.synced_active ?? 0,
      removingConversations: counts?.removing_count ?? 0,
    };
  });

/**
 * Unlinks active DM `slack_links` rows (restricted to `slack_channels.kind`
 * `im` or `mpim` via {@link isSlackDmChannel}) and stops their history
 * copies. When `linkIds` is provided, unlinks only those ids; when omitted,
 * unlinks every active DM link in `workspaceId`. Lock order: steps 12 & 13.
 */
export const unlinkDmLinksInTx = (
  tx: Transaction,
  workspaceId: string,
  linkIds?: ReadonlyArray<string>,
): Effect.Effect<number, DatabaseError> =>
  Effect.gen(function* () {
    if (linkIds !== undefined && linkIds.length === 0) {
      return 0;
    }
    const unlinked = yield* tx
      .update(slackLinks)
      .set({ status: "unlinked", unlinkedAt: sql`now()` })
      .where(
        and(
          eq(slackLinks.workspaceId, workspaceId),
          eq(slackLinks.status, "active"),
          linkIds === undefined ? undefined : inArray(slackLinks.id, [...linkIds]),
          sql`exists (select 1 from ${slackChannels}
            where ${slackChannels.workspaceId} = ${slackLinks.workspaceId}
              and ${slackChannels.slackChannelId} = ${slackLinks.slackChannelId}
              and ${isSlackDmChannel})`,
        ),
      )
      .returning({ id: slackLinks.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (unlinked.length > 0) {
      yield* stopSlackHistoryCopies(
        tx,
        unlinked.map((row) => row.id),
        "unlinked",
      );
    }
    return unlinked.length;
  });

/**
 * Owners and admins: turn "Let people sync their Slack DMs" on or off for
 * the workspace. Turning it off stops all active and revoked DM syncs for
 * everyone in the workspace (copies stay) and unlinks all active DM links.
 * Turning it back on changes only the workspace switch; each member still
 * opts in for themselves.
 */
export const setSlackAllowDmSync = (
  member: WorkspaceMember,
  allowed: boolean,
): Effect.Effect<
  { readonly changed: boolean; readonly linksChanged: boolean },
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | SlackDmNotConnected | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [workspace] = yield* tx
          .select({ status: slackWorkspaces.status, allowDmSync: slackWorkspaces.allowDmSync })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined || workspace.status !== "connected") {
          return yield* new SlackDmNotConnected();
        }
        if (workspace.allowDmSync === allowed) {
          return { changed: false, linksChanged: false };
        }
        yield* tx
          .update(slackWorkspaces)
          .set({ allowDmSync: allowed })
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (allowed) {
          return { changed: true, linksChanged: false };
        }
        // Turning it off stops every active/revoked DM sync in the workspace (copies stay).
        const clearedLinks = yield* clearAllSlackDmSyncsInTx(tx, member.workspaceId);
        const unlinkedCount = yield* unlinkDmLinksInTx(tx, member.workspaceId);
        return { changed: true, linksChanged: unlinkedCount > 0 || clearedLinks > 0 };
      }),
    );
  }).pipe(Effect.withSpan("setSlackAllowDmSync"));

/**
 * Turns DM sync on for `member` alone (any active member, guests included),
 * using their own connected Slack account. Refuses if the workspace is not
 * connected, `allow_dm_sync` is off, their own Slack account is not
 * connected, their account lacks DM scopes, or a previous copy removal is
 * still in progress.
 */
export const startSlackDmSync = (
  member: WorkspaceMember,
): Effect.Effect<
  { readonly activated: boolean },
  | NotAWorkspaceMember
  | SlackDmNotConnected
  | SlackDmSyncNotAllowed
  | SlackDmAccountMissing
  | SlackDmMissingScopes
  | SlackDmRemovalInProgress
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        yield* lockSlackOf(tx, member.workspaceId);
        const [workspace] = yield* tx
          .select({
            status: slackWorkspaces.status,
            slackTeamId: slackWorkspaces.slackTeamId,
            allowDmSync: slackWorkspaces.allowDmSync,
          })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .for("share")
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined || workspace.status !== "connected") {
          return yield* new SlackDmNotConnected();
        }
        if (!workspace.allowDmSync) {
          return yield* new SlackDmSyncNotAllowed();
        }
        const [account] = yield* tx
          .select({ status: slackAccounts.status, scopes: slackAccounts.scopes })
          .from(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, member.workspaceId),
              eq(slackAccounts.userId, member.userId),
              eq(slackAccounts.slackTeamId, workspace.slackTeamId),
            ),
          )
          .for("share")
          .pipe(Effect.mapError(toDatabaseError));
        if (account === undefined || account.status !== "connected") {
          return yield* new SlackDmAccountMissing();
        }
        if (!grantsDmSync(account.scopes)) {
          return yield* new SlackDmMissingScopes();
        }
        const [existing] = yield* tx
          .select({ state: slackDmSyncs.state })
          .from(slackDmSyncs)
          .where(
            and(
              eq(slackDmSyncs.workspaceId, member.workspaceId),
              eq(slackDmSyncs.userId, member.userId),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (existing?.state === "removing") {
          return yield* new SlackDmRemovalInProgress();
        }
        if (existing?.state === "active") {
          return { activated: false };
        }
        yield* upsertActiveDmSyncInTx(tx, member.workspaceId, member.userId);
        return { activated: true };
      }),
    );
  }).pipe(Effect.withSpan("startSlackDmSync"));

/**
 * Turns DM sync off for `member` alone.
 *
 * - With `removeCopies: false`: copies stay in Zeke; their active DM sync
 *   links are removed, and any DM link with no other active participant is
 *   unlinked.
 * - With `removeCopies: true`: for DM links where another participant still
 *   has DM sync active, this member's link row is deleted and the link stays
 *   active (copies untouched); for DM links where NO other participant has DM
 *   sync active, the link is unlinked and this member's link row is marked
 *   `removing` for batched copy deletion.
 */
export const stopSlackDmSync = (
  member: WorkspaceMember,
  options: { readonly removeCopies: boolean },
): Effect.Effect<
  { readonly changed: boolean; readonly linksChanged: boolean; readonly removing: boolean },
  NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        yield* lockSlackOf(tx, member.workspaceId);
        return yield* stopMemberSlackDmSyncInTx(tx, member.workspaceId, member.userId, {
          kind: "stop",
          removeCopies: options.removeCopies,
        });
      }),
    );
  }).pipe(Effect.withSpan("stopSlackDmSync"));

/** Upserts `slack_dm_syncs` into `active` with discovery due and all cursors/timestamps reset. */
const upsertActiveDmSyncInTx = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
): Effect.Effect<void, DatabaseError> => {
  const active = activeRowValues();
  return tx
    .insert(slackDmSyncs)
    .values({ workspaceId, userId, ...active })
    .onConflictDoUpdate({
      target: [slackDmSyncs.workspaceId, slackDmSyncs.userId],
      set: active,
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
};

/**
 * Inside `finishSlackConnect` (step 11b, skipped on workspace team change
 * since `forgetSlackChannelsOf` already cleared all DM syncs):
 *
 * 1. If the member switched to a different Slack account (`accountSwitched`),
 *    retires the previous Slack account's DM sync state, cursor, completion
 *    flags and exclusive links first (`mode: { kind: "leave" }`).
 * 2. If the newly granted scopes do NOT include the DM read scopes:
 *    transitions any remaining `active` row (same account) to `revoked` with
 *    reason `permission` and clears discovery leases, so status is never
 *    `active` with `hasScopes: false`.
 * 3. Otherwise, if `allowDmSync` is on and either `requestDms` was asked,
 *    the member's DM sync was `revoked`, or the previous account had an
 *    active DM sync and `accountSwitched` with DM scopes granted, activates
 *    DM sync cleanly with fresh discovery (unless `removing`).
 *
 * Answers whether DM sync was activated and is due for discovery.
 */
export const reconcileSlackDmSyncOnFinishInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly requestDms: boolean;
    readonly allowDmSync: boolean;
    readonly scopes: string;
    readonly accountSwitched: boolean;
  },
): Effect.Effect<boolean, DatabaseError> =>
  Effect.gen(function* () {
    const [existing] = yield* tx
      .select({ state: slackDmSyncs.state })
      .from(slackDmSyncs)
      .where(
        and(eq(slackDmSyncs.workspaceId, input.workspaceId), eq(slackDmSyncs.userId, input.userId)),
      )
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));

    const decision = decideDmSyncOnFinish({
      existingState: existing?.state ?? null,
      requestDms: input.requestDms,
      allowDmSync: input.allowDmSync,
      grantsScopes: grantsDmSync(input.scopes),
      accountSwitched: input.accountSwitched,
    });

    if (decision.retire) {
      yield* stopMemberSlackDmSyncInTx(tx, input.workspaceId, input.userId, { kind: "leave" });
    }
    if (decision.next === "revoke") {
      yield* tx
        .update(slackDmSyncs)
        .set(revokedRowSet("permission"))
        .where(
          and(
            eq(slackDmSyncs.workspaceId, input.workspaceId),
            eq(slackDmSyncs.userId, input.userId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      return false;
    }
    if (decision.next === "activate") {
      yield* upsertActiveDmSyncInTx(tx, input.workspaceId, input.userId);
      return true;
    }
    return false;
  });

/**
 * Inside a transaction (step 11b): stops every active or revoked DM sync in
 * `workspaceId` (copies stay) and deletes active `slack_dm_sync_links`,
 * without touching `slack_links`. Callers that unlink all links in step 12
 * (`disconnectSlackWorkspace`, `forgetSlackChannelsOf`) call this at step
 * 11b so the lock order stays strictly monotonic.
 */
export const clearAllSlackDmSyncsInTx = (
  tx: Transaction,
  workspaceId: string,
): Effect.Effect<number, DatabaseError> =>
  Effect.gen(function* () {
    yield* tx
      .update(slackDmSyncs)
      .set(stoppedRowSet("off"))
      .where(
        and(
          eq(slackDmSyncs.workspaceId, workspaceId),
          inArray(slackDmSyncs.state, ["active", "revoked"]),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const deleted = yield* tx
      .delete(slackDmSyncLinks)
      .where(
        and(
          eq(slackDmSyncLinks.workspaceId, workspaceId),
          inArray(slackDmSyncLinks.state, ["active", "stopped"]),
        ),
      )
      .returning({ linkId: slackDmSyncLinks.linkId })
      .pipe(Effect.mapError(toDatabaseError));
    return deleted.length;
  });

/** Finds which of `ownLinkIds` still have another active syncer in `workspaceId`. */
export const readSharedLinkIdsInTx = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  ownLinkIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlySet<string>, DatabaseError> =>
  ownLinkIds.length === 0
    ? Effect.succeed(new Set<string>())
    : tx
        .select({ linkId: slackDmSyncLinks.linkId })
        .from(slackDmSyncLinks)
        .innerJoin(
          slackDmSyncs,
          and(
            eq(slackDmSyncs.workspaceId, slackDmSyncLinks.workspaceId),
            eq(slackDmSyncs.userId, slackDmSyncLinks.userId),
            eq(slackDmSyncs.state, "active"),
          ),
        )
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, workspaceId),
            inArray(slackDmSyncLinks.linkId, [...ownLinkIds]),
            ne(slackDmSyncLinks.userId, userId),
            eq(slackDmSyncLinks.state, "active"),
          ),
        )
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => new Set(rows.map((row) => row.linkId))),
        );

/** Deletes `userId`'s `slack_dm_sync_links` rows matching `linkIds`. */
const deleteMemberDmLinksInTx = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  linkIds: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError> =>
  linkIds.length === 0
    ? Effect.void
    : tx
        .delete(slackDmSyncLinks)
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, workspaceId),
            eq(slackDmSyncLinks.userId, userId),
            inArray(slackDmSyncLinks.linkId, [...linkIds]),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Inside a transaction that holds the workspace's Slack lock (step 11b ->
 * 12 -> 13): stops or removes one member's DM sync.
 *
 * - `{ kind: "leave" }`: member left/removed or switched Slack account —
 *   deletes all of their `slack_dm_sync_links` and `slack_dm_syncs` rows
 *   and unlinks exclusive DM links (copies stay).
 * - `{ kind: "stop", removeCopies }`: member turned DM sync off — deletes
 *   shared link rows, deletes or marks `removing` exclusive link rows,
 *   updates `slack_dm_syncs` to `off` or `removing`, and unlinks exclusive
 *   DM links.
 */
export const stopMemberSlackDmSyncInTx = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  mode: StopMemberDmSyncMode,
): Effect.Effect<
  { readonly changed: boolean; readonly linksChanged: boolean; readonly removing: boolean },
  DatabaseError
> =>
  Effect.gen(function* () {
    const [existing] = yield* tx
      .select({ state: slackDmSyncs.state })
      .from(slackDmSyncs)
      .where(and(eq(slackDmSyncs.workspaceId, workspaceId), eq(slackDmSyncs.userId, userId)))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));

    if (mode.kind === "stop") {
      if (existing === undefined || existing.state === "off") {
        return { changed: false, linksChanged: false, removing: false };
      }
      if (existing.state === "removing") {
        return { changed: false, linksChanged: false, removing: true };
      }
    }

    const ownActiveLinks = yield* tx
      .select({ linkId: slackDmSyncLinks.linkId })
      .from(slackDmSyncLinks)
      .where(
        and(
          eq(slackDmSyncLinks.workspaceId, workspaceId),
          eq(slackDmSyncLinks.userId, userId),
          eq(slackDmSyncLinks.state, "active"),
        ),
      )
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));

    const ownLinkIds = ownActiveLinks.map((row) => row.linkId);
    const sharedSet = yield* readSharedLinkIdsInTx(tx, workspaceId, userId, ownLinkIds);
    const { exclusive, shared } = classifyDmLinks(ownLinkIds, sharedSet);

    if (mode.kind === "leave") {
      yield* tx
        .delete(slackDmSyncLinks)
        .where(
          and(eq(slackDmSyncLinks.workspaceId, workspaceId), eq(slackDmSyncLinks.userId, userId)),
        )
        .pipe(Effect.mapError(toDatabaseError));
      yield* tx
        .delete(slackDmSyncs)
        .where(and(eq(slackDmSyncs.workspaceId, workspaceId), eq(slackDmSyncs.userId, userId)))
        .pipe(Effect.mapError(toDatabaseError));
      const unlinked = yield* unlinkDmLinksInTx(tx, workspaceId, exclusive);
      return {
        changed: existing !== undefined,
        linksChanged: unlinked > 0 || shared.length > 0,
        removing: false,
      };
    }

    const removing = mode.removeCopies && exclusive.length > 0;
    let deletedStoppedCount = 0;
    if (removing) {
      // Shared links and per-DM stopped rows are deleted immediately (copies stay for those).
      yield* deleteMemberDmLinksInTx(tx, workspaceId, userId, shared);
      const deletedStopped = yield* tx
        .delete(slackDmSyncLinks)
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, workspaceId),
            eq(slackDmSyncLinks.userId, userId),
            eq(slackDmSyncLinks.state, "stopped"),
          ),
        )
        .returning({ linkId: slackDmSyncLinks.linkId })
        .pipe(Effect.mapError(toDatabaseError));
      deletedStoppedCount = deletedStopped.length;
      yield* tx
        .update(slackDmSyncLinks)
        .set({ state: "removing", updatedAt: sql`now()` })
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, workspaceId),
            eq(slackDmSyncLinks.userId, userId),
            inArray(slackDmSyncLinks.linkId, [...exclusive]),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
    } else {
      const deletedLinks = yield* tx
        .delete(slackDmSyncLinks)
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, workspaceId),
            eq(slackDmSyncLinks.userId, userId),
            inArray(slackDmSyncLinks.state, ["active", "stopped"]),
          ),
        )
        .returning({ state: slackDmSyncLinks.state })
        .pipe(Effect.mapError(toDatabaseError));
      deletedStoppedCount = deletedLinks.filter((row) => row.state === "stopped").length;
    }

    yield* tx
      .update(slackDmSyncs)
      .set(stoppedRowSet(removing ? "removing" : "off"))
      .where(and(eq(slackDmSyncs.workspaceId, workspaceId), eq(slackDmSyncs.userId, userId)))
      .pipe(Effect.mapError(toDatabaseError));

    const unlinked = yield* unlinkDmLinksInTx(tx, workspaceId, exclusive);
    return {
      changed: true,
      linksChanged: unlinked > 0 || shared.length > 0 || deletedStoppedCount > 0,
      removing,
    };
  });

/**
 * Inside a transaction (step 11b): marks active `slack_dm_syncs` rows in
 * `workspaceId` as `revoked` (for all members when `userIds` is omitted, or
 * only for `userIds` when supplied). Keeps `slack_dm_sync_links` so
 * reconnecting resumes cleanly.
 */
export const revokeSlackDmSyncsInTx = (
  tx: Transaction,
  workspaceId: string,
  reason: SlackDmRevokedReason,
  userIds?: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError> =>
  userIds !== undefined && userIds.length === 0
    ? Effect.void
    : tx
        .update(slackDmSyncs)
        .set(revokedRowSet(reason))
        .where(
          and(
            eq(slackDmSyncs.workspaceId, workspaceId),
            eq(slackDmSyncs.state, "active"),
            userIds === undefined ? undefined : inArray(slackDmSyncs.userId, [...userIds]),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
