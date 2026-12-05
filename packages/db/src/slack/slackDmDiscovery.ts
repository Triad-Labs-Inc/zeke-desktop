import { grantsDmSync } from "@zeke/shared/slackDms";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRow } from "../channelRowLock.ts";
import { reserveSlackHistory } from "../historyBand.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  conversationSlackPeople,
  slackAccounts,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackPeople,
  slackWorkspaces,
  workspaceMembers,
} from "../schema.ts";
import { isSlackIdShape } from "./slackChannels.ts";
import type { EncryptedSlackToken } from "./slackConnections.ts";
import {
  type DmParticipantPlan,
  type KnownDmParticipant,
  planDmParticipants,
} from "./slackDmPlan.ts";
import { revokedRowSet } from "./slackDmSync.ts";
import { lockSlackOf } from "./slackLock.ts";
import { activeMember, lockMemberRows, uuidShape } from "../workspaces.ts";

/**
 * Per-person Slack DM discovery lease lifecycle and DM-to-conversation
 * linking (`slack_dm_syncs`, `slack_channels` with `kind: 'im' | 'mpim'`,
 * `slack_links`, `slack_dm_sync_links`, `conversation_slack_people`).
 *
 * Settled behaviour:
 * - Self-DMs (only the actor's own Slack user id) link into the actor's
 *   Zeke notes space, interleaving messages by time.
 * - If teammates already have a Zeke DM with the same set of people, a
 *   discovered Slack DM merges into that existing Zeke DM immediately
 *   (`createdConversation = false`).
 * - Newly created Slack DMs (`createdConversation = true`) grant
 *   `channel_members` + `pending_slack_dm = false` ONLY to the opted-in
 *   actor; other Zeke participants receive `pending_slack_dm = true` and
 *   no `channel_members` row until they turn DM sync on themselves (or
 *   explicitly start a DM with those people in Zeke).
 * - External (Slack Connect) and Slack-only teammates are recorded in
 *   `conversation_slack_people` and encoded in `people_key`; they are
 *   never invited or made workspace members.
 *
 * Canonical lock order (matching `slackConnections.ts`):
 * existing `channels` row if any (2) -> `lockSlackOf` (3) ->
 * `slack_workspaces` share (5) -> `slack_people` share (8) ->
 * `slack_channels` (10) -> `slack_dm_syncs` (11b) -> `slack_links` then
 * `slack_dm_sync_links` (12) -> `slack_history_copies` (13). A brand-new
 * conversation creates its own `channels` row that nobody else waits for.
 */

/** A claimed per-person DM discovery lease. */
export interface SlackDmDiscoveryLease {
  readonly workspaceId: string;
  readonly userId: string;
  readonly leaseId: string;
  readonly cursor: string | null;
  readonly slackTeamId: string;
  readonly slackUserId: string;
  readonly scopes: string;
  readonly token: EncryptedSlackToken;
}

/** Result of linking one discovered Slack DM into Zeke. */
export interface LinkedDiscoveredSlackDm {
  readonly channelId: string;
  readonly linkId: string;
  readonly needsBoundary: boolean;
  readonly copyId: string | null;
  /** All Zeke participants whose sidebar visibility changed (actor + any other opted-in syncers). */
  readonly revealedUserIds: ReadonlyArray<string>;
  readonly createdConversation: boolean;
}

/** One active DM syncer matching a Slack event's user IDs, for on-demand unseen DM discovery. */
export interface ActiveDmSyncer {
  readonly workspaceId: string;
  readonly userId: string;
  readonly slackTeamId: string;
  readonly slackUserId: string;
  readonly scopes: string;
  readonly token: EncryptedSlackToken;
}

/**
 * Lists active DM syncers in the connected workspace for `teamId` (with
 * `allow_dm_sync = true`) whose connected Slack user ID is in `slackUserIds`
 * and whose token holds the DM read scopes. Used for on-demand live discovery
 * of newly created or newly messaged unseen Slack DMs.
 */
export const listActiveDmSyncersBySlackIds = (input: {
  readonly teamId: string;
  readonly slackUserIds: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<ActiveDmSyncer>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const unique = [...new Set(input.slackUserIds)].filter(isSlackIdShape);
    if (!isSlackIdShape(input.teamId) || unique.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        workspaceId: slackDmSyncs.workspaceId,
        userId: slackDmSyncs.userId,
        slackTeamId: slackWorkspaces.slackTeamId,
        slackUserId: slackAccounts.slackUserId,
        scopes: slackAccounts.scopes,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
      })
      .from(slackWorkspaces)
      .innerJoin(
        slackDmSyncs,
        and(
          eq(slackDmSyncs.workspaceId, slackWorkspaces.workspaceId),
          eq(slackDmSyncs.state, "active"),
        ),
      )
      .innerJoin(
        slackAccounts,
        and(
          eq(slackAccounts.workspaceId, slackDmSyncs.workspaceId),
          eq(slackAccounts.userId, slackDmSyncs.userId),
          eq(slackAccounts.slackTeamId, slackWorkspaces.slackTeamId),
          eq(slackAccounts.status, "connected"),
          inArray(slackAccounts.slackUserId, unique),
        ),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackDmSyncs.workspaceId),
          eq(workspaceMembers.userId, slackDmSyncs.userId),
          activeMember,
        ),
      )
      .where(
        and(
          eq(slackWorkspaces.slackTeamId, input.teamId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.allowDmSync, true),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.flatMap((row): ReadonlyArray<ActiveDmSyncer> => {
      if (
        row.ciphertext === null ||
        row.iv === null ||
        row.keyVersion === null ||
        !grantsDmSync(row.scopes)
      ) {
        return [];
      }
      return [
        {
          workspaceId: row.workspaceId,
          userId: row.userId,
          slackTeamId: row.slackTeamId,
          slackUserId: row.slackUserId,
          scopes: row.scopes,
          token: {
            ciphertext: row.ciphertext,
            iv: row.iv,
            keyVersion: row.keyVersion,
          },
        },
      ];
    });
  }).pipe(Effect.withSpan("listActiveDmSyncersBySlackIds"));

/**
 * Claims a discovery lease for `(workspaceId, userId)` if their DM sync is
 * `active`, `discovery_due = true`, not paused, not currently leased, the
 * workspace is connected with `allow_dm_sync = true`, and their own
 * connected Slack account holds the DM read scopes.
 */
export const claimSlackDmDiscovery = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly seconds: number;
}): Effect.Effect<SlackDmDiscoveryLease | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const leaseId = crypto.randomUUID();
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, input.workspaceId);
        const [workspace] = yield* tx
          .select({
            status: slackWorkspaces.status,
            slackTeamId: slackWorkspaces.slackTeamId,
            allowDmSync: slackWorkspaces.allowDmSync,
          })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, input.workspaceId))
          .for("share")
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined || workspace.status !== "connected" || !workspace.allowDmSync) {
          return undefined;
        }
        const [account] = yield* tx
          .select({
            slackUserId: slackAccounts.slackUserId,
            scopes: slackAccounts.scopes,
            ciphertext: slackAccounts.tokenCiphertext,
            iv: slackAccounts.tokenIv,
            keyVersion: slackAccounts.tokenKeyVersion,
          })
          .from(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, input.workspaceId),
              eq(slackAccounts.userId, input.userId),
              eq(slackAccounts.slackTeamId, workspace.slackTeamId),
              eq(slackAccounts.status, "connected"),
            ),
          )
          .for("share")
          .pipe(Effect.mapError(toDatabaseError));
        if (
          account === undefined ||
          account.ciphertext === null ||
          account.iv === null ||
          account.keyVersion === null ||
          !grantsDmSync(account.scopes)
        ) {
          return undefined;
        }
        const [claimed] = yield* tx
          .update(slackDmSyncs)
          .set({
            leaseId,
            leaseUntil: sql`now() + make_interval(secs => ${input.seconds})`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(slackDmSyncs.workspaceId, input.workspaceId),
              eq(slackDmSyncs.userId, input.userId),
              eq(slackDmSyncs.state, "active"),
              eq(slackDmSyncs.discoveryDue, true),
              or(isNull(slackDmSyncs.leaseUntil), lte(slackDmSyncs.leaseUntil, sql`now()`)),
              or(isNull(slackDmSyncs.pausedUntil), lte(slackDmSyncs.pausedUntil, sql`now()`)),
            ),
          )
          .returning({ cursor: slackDmSyncs.cursor })
          .pipe(Effect.mapError(toDatabaseError));
        if (claimed === undefined) {
          return undefined;
        }
        return {
          workspaceId: input.workspaceId,
          userId: input.userId,
          leaseId,
          cursor: claimed.cursor,
          slackTeamId: workspace.slackTeamId,
          slackUserId: account.slackUserId,
          scopes: account.scopes,
          token: {
            ciphertext: account.ciphertext,
            iv: account.iv,
            keyVersion: account.keyVersion,
          },
        };
      }),
    );
  }).pipe(Effect.withSpan("claimSlackDmDiscovery"));

/** Saves the pagination cursor while `leaseId` still holds the discovery lease. */
export const saveSlackDmDiscoveryCursor = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly leaseId: string;
  readonly cursor: string | null;
  readonly extendSeconds: number;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackDmSyncs)
      .set({
        cursor: input.cursor,
        leaseUntil: sql`now() + make_interval(secs => ${input.extendSeconds})`,
        pausedUntil: null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(slackDmSyncs.workspaceId, input.workspaceId),
          eq(slackDmSyncs.userId, input.userId),
          eq(slackDmSyncs.state, "active"),
          eq(slackDmSyncs.leaseId, input.leaseId),
        ),
      )
      .returning({ userId: slackDmSyncs.userId })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("saveSlackDmDiscoveryCursor"));

/**
 * Releases a discovery lease without losing the saved cursor, optionally saving
 * mid-page progress and/or pausing discovery after a Slack 429 `Retry-After`.
 */
export const releaseSlackDmDiscovery = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly leaseId: string;
  readonly cursor?: string | null;
  readonly pauseSeconds?: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackDmSyncs)
      .set({
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.pauseSeconds === undefined
          ? {}
          : {
              pausedUntil: sql`now() + make_interval(secs => ${Math.max(1, Math.ceil(input.pauseSeconds))})`,
            }),
        leaseId: null,
        leaseUntil: null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(slackDmSyncs.workspaceId, input.workspaceId),
          eq(slackDmSyncs.userId, input.userId),
          eq(slackDmSyncs.leaseId, input.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("releaseSlackDmDiscovery"));

/** Marks discovery complete for `(workspaceId, userId)` while `leaseId` holds it. */
export const finishSlackDmDiscovery = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly leaseId: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackDmSyncs)
      .set({
        discoveryDue: false,
        discoveryDone: true,
        cursor: null,
        leaseId: null,
        leaseUntil: null,
        pausedUntil: null,
        completedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(slackDmSyncs.workspaceId, input.workspaceId),
          eq(slackDmSyncs.userId, input.userId),
          eq(slackDmSyncs.state, "active"),
          eq(slackDmSyncs.leaseId, input.leaseId),
        ),
      )
      .returning({ userId: slackDmSyncs.userId })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("finishSlackDmDiscovery"));

/**
 * Marks a member's DM sync `revoked` with reason `permission` when Slack
 * refuses a DM API call with `missing_scope` (channels remain unaffected).
 */
export const markSlackDmPermissionRevoked = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  /** When given, revokes ONLY if this lease still owns discovery (prevents stale runs revoking replacement syncs). */
  readonly leaseId?: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackDmSyncs)
      .set(revokedRowSet("permission"))
      .where(
        and(
          eq(slackDmSyncs.workspaceId, input.workspaceId),
          eq(slackDmSyncs.userId, input.userId),
          eq(slackDmSyncs.state, "active"),
          input.leaseId === undefined ? undefined : eq(slackDmSyncs.leaseId, input.leaseId),
        ),
      )
      .returning({ userId: slackDmSyncs.userId })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("markSlackDmPermissionRevoked"));

/** Lists active DM discoveries due for the hourly sweep (oldest updated first). */
export const listDueSlackDmDiscoveries = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<
  ReadonlyArray<{ readonly workspaceId: string; readonly userId: string }>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const workspaceFilter =
      input.onlyWorkspaceIds === undefined
        ? undefined
        : inArray(
            slackDmSyncs.workspaceId,
            input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
          );
    return yield* drizzle
      .select({ workspaceId: slackDmSyncs.workspaceId, userId: slackDmSyncs.userId })
      .from(slackDmSyncs)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackDmSyncs.workspaceId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.allowDmSync, true),
        ),
      )
      .where(
        and(
          eq(slackDmSyncs.state, "active"),
          eq(slackDmSyncs.discoveryDue, true),
          or(isNull(slackDmSyncs.leaseUntil), lte(slackDmSyncs.leaseUntil, sql`now()`)),
          or(isNull(slackDmSyncs.pausedUntil), lte(slackDmSyncs.pausedUntil, sql`now()`)),
          workspaceFilter,
        ),
      )
      .orderBy(asc(slackDmSyncs.updatedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listDueSlackDmDiscoveries"));

/**
 * Lists which of `slackChannelIds` already have an active `slack_dm_sync_links`
 * row for `(workspaceId, userId)` so a resumed discovery page skips previously
 * linked DMs without spending Slack API calls or re-running link writes.
 */
export const listMemberActiveDmChannelIds = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly slackChannelIds: ReadonlyArray<string>;
}): Effect.Effect<ReadonlySet<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const unique = [...new Set(input.slackChannelIds)].filter(isSlackIdShape);
    if (unique.length === 0 || !uuidShape.test(input.workspaceId)) {
      return new Set<string>();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ slackChannelId: slackDmSyncLinks.slackChannelId })
      .from(slackDmSyncLinks)
      .where(
        and(
          eq(slackDmSyncLinks.workspaceId, input.workspaceId),
          eq(slackDmSyncLinks.userId, input.userId),
          eq(slackDmSyncLinks.state, "active"),
          inArray(slackDmSyncLinks.slackChannelId, unique),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return new Set(rows.map((row) => row.slackChannelId));
  }).pipe(Effect.withSpan("listMemberActiveDmChannelIds"));

/** Looks up which Slack user IDs are already present in `slack_people` for `workspaceId`. */
export const listKnownSlackPeopleByIds = (
  workspaceId: string,
  slackUserIds: ReadonlyArray<string>,
): Effect.Effect<
  ReadonlyMap<
    string,
    {
      readonly id: string;
      readonly kind: "person" | "app";
      readonly isExternal: boolean;
    }
  >,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const unique = [...new Set(slackUserIds)].filter((id) => !id.includes("\u0000"));
    if (unique.length === 0 || !uuidShape.test(workspaceId)) {
      return new Map();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        id: slackPeople.id,
        slackUserId: slackPeople.slackUserId,
        kind: slackPeople.kind,
        isExternal: slackPeople.isExternal,
      })
      .from(slackPeople)
      .where(
        and(eq(slackPeople.workspaceId, workspaceId), inArray(slackPeople.slackUserId, unique)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(
      rows.map((row) => [
        row.slackUserId,
        { id: row.id, kind: row.kind, isExternal: row.isExternal },
      ]),
    );
  }).pipe(Effect.withSpan("listKnownSlackPeopleByIds"));

const peopleKeyIndex = "channels_workspace_id_people_key_idx";

interface LinkDmInput {
  readonly workspaceId: string;
  readonly actorUserId: string;
  readonly actorSlackUserId: string;
  readonly slackTeamId: string;
  readonly slackChannelId: string;
  readonly kind: "im" | "mpim";
  readonly isExternal: boolean;
  readonly createdAt: Date;
  readonly participantSlackUserIds: ReadonlyArray<string>;
  /** When given, verifies this lease still owns the actor's DM sync before writing. */
  readonly leaseId?: string;
}

/**
 * Reads `slack_people` (FOR SHARE, step 8) and verifies active workspace
 * membership inside the locked transaction so participant matches can
 * never go stale between read and write.
 */
const readKnownParticipantsInTx = (
  tx: Transaction,
  workspaceId: string,
  slackUserIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, KnownDmParticipant>, DatabaseError> =>
  Effect.gen(function* () {
    const unique = [...new Set(slackUserIds)].filter((id) => !id.includes("\u0000"));
    if (unique.length === 0) {
      return new Map();
    }
    const peopleRows = yield* tx
      .select({
        id: slackPeople.id,
        slackUserId: slackPeople.slackUserId,
        kind: slackPeople.kind,
        matchedUserId: slackPeople.matchedUserId,
      })
      .from(slackPeople)
      .where(
        and(eq(slackPeople.workspaceId, workspaceId), inArray(slackPeople.slackUserId, unique)),
      )
      .orderBy(asc(slackPeople.id))
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    const matchedUserIds = [
      ...new Set(
        peopleRows.map((row) => row.matchedUserId).filter((id): id is string => id !== null),
      ),
    ];
    const activeMatched = new Set(
      matchedUserIds.length === 0
        ? []
        : (yield* tx
            .select({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                inArray(workspaceMembers.userId, matchedUserIds),
                activeMember,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError))).map((row) => row.userId),
    );
    const map = new Map<string, KnownDmParticipant>();
    for (const row of peopleRows) {
      // Never link bot/app DMs even if an app row exists in `slack_people`.
      if (row.kind === "app" || row.slackUserId === null) {
        continue;
      }
      map.set(row.slackUserId, {
        slackPersonId: row.id,
        matchedActiveUserId:
          row.matchedUserId !== null && activeMatched.has(row.matchedUserId)
            ? row.matchedUserId
            : null,
      });
    }
    return map;
  });

/** Finds an existing candidate conversation channel id before opening the write lock. */
const hintExistingChannelId = (
  drizzle: ReturnType<typeof drizzleOf>,
  input: LinkDmInput,
): Effect.Effect<string | null, DatabaseError> =>
  Effect.gen(function* () {
    const [existingLink] = yield* drizzle
      .select({ channelId: slackLinks.channelId })
      .from(slackLinks)
      .where(
        and(
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.slackChannelId, input.slackChannelId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (existingLink !== undefined) {
      return existingLink.channelId;
    }
    const others = input.participantSlackUserIds.filter((id) => id !== input.actorSlackUserId);
    const knownRows =
      others.length === 0
        ? []
        : yield* drizzle
            .select({
              slackUserId: slackPeople.slackUserId,
              slackPersonId: slackPeople.id,
              matchedActiveUserId: sql<
                string | null
              >`case when ${workspaceMembers.userId} is not null and ${activeMember} then ${slackPeople.matchedUserId} else null end`,
            })
            .from(slackPeople)
            .leftJoin(
              workspaceMembers,
              and(
                eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
                eq(workspaceMembers.userId, slackPeople.matchedUserId),
              ),
            )
            .where(
              and(
                eq(slackPeople.workspaceId, input.workspaceId),
                inArray(slackPeople.slackUserId, others),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    const plan = planDmParticipants({
      actorUserId: input.actorUserId,
      actorSlackUserId: input.actorSlackUserId,
      participantSlackUserIds: input.participantSlackUserIds,
      knownBySlackUserId: new Map(
        knownRows.flatMap((row) =>
          row.slackUserId === null
            ? []
            : [
                [
                  row.slackUserId,
                  {
                    slackPersonId: row.slackPersonId,
                    matchedActiveUserId: row.matchedActiveUserId,
                  },
                ] as const,
              ],
        ),
      ),
    });
    if (plan.kind === "unresolved") {
      return null;
    }
    const [existing] = yield* drizzle
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.workspaceId, input.workspaceId),
          eq(channels.kind, "conversation"),
          eq(channels.peopleKey, plan.key),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    return existing?.id ?? null;
  });

/**
 * Resolves or creates the target Zeke conversation inside the transaction.
 * When targeting an existing conversation (`existingChannelId !== null`),
 * that channel row is already locked at step 2; a brand-new conversation
 * inserts its own `channels` row that nobody else waits for.
 */
const resolveConversationInTx = (
  tx: Transaction,
  input: LinkDmInput,
  plan: Exclude<DmParticipantPlan, { readonly kind: "unresolved" }>,
  existingChannelId: string | null,
  activeSyncUserIds: ReadonlyArray<string>,
): Effect.Effect<
  | {
      readonly channelId: string;
      readonly createdConversation: boolean;
      readonly revealedUserIds: ReadonlyArray<string>;
    }
  | undefined,
  DatabaseError
> =>
  Effect.gen(function* () {
    const activeSyncSet = new Set(activeSyncUserIds);
    if (existingChannelId !== null) {
      // Never grant `channel_members` unless the actor (and any co-synced participant) is
      // actually a participant of this conversation.
      const participants = yield* tx
        .select({
          userId: conversationPeople.userId,
          pendingSlackDm: conversationPeople.pendingSlackDm,
        })
        .from(conversationPeople)
        .where(
          and(
            eq(conversationPeople.workspaceId, input.workspaceId),
            eq(conversationPeople.channelId, existingChannelId),
            inArray(conversationPeople.userId, [...activeSyncSet]),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      if (!participants.some((entry) => entry.userId === input.actorUserId)) {
        return undefined;
      }
      const pendingUsers = participants
        .filter((entry) => entry.pendingSlackDm)
        .map((entry) => entry.userId);
      const updatedPending =
        pendingUsers.length === 0
          ? []
          : yield* tx
              .update(conversationPeople)
              .set({ pendingSlackDm: false })
              .where(
                and(
                  eq(conversationPeople.workspaceId, input.workspaceId),
                  eq(conversationPeople.channelId, existingChannelId),
                  inArray(conversationPeople.userId, pendingUsers),
                  eq(conversationPeople.pendingSlackDm, true),
                ),
              )
              .returning({ userId: conversationPeople.userId })
              .pipe(Effect.mapError(toDatabaseError));
      const insertedMembers = yield* tx
        .insert(channelMembers)
        .values(
          participants.map((entry) => ({
            workspaceId: input.workspaceId,
            channelId: existingChannelId,
            userId: entry.userId,
          })),
        )
        .onConflictDoNothing()
        .returning({ userId: channelMembers.userId })
        .pipe(Effect.mapError(toDatabaseError));
      const revealedSet = new Set([
        ...updatedPending.map((row) => row.userId),
        ...insertedMembers.map((row) => row.userId),
      ]);
      return {
        channelId: existingChannelId,
        createdConversation: false,
        revealedUserIds: [...revealedSet],
      };
    }

    const [created] = yield* tx
      .insert(channels)
      .values({
        workspaceId: input.workspaceId,
        kind: "conversation",
        visibility: "private",
        name: null,
        peopleKey: plan.key,
        createdBy: input.actorUserId,
      })
      .returning({ id: channels.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (created === undefined) {
      return yield* Effect.die(new Error("Creating a Slack DM conversation returned no row."));
    }
    const channelId = created.id;
    yield* tx
      .insert(conversationPeople)
      .values(
        plan.userIds.map((userId) => ({
          workspaceId: input.workspaceId,
          channelId,
          userId,
          // Non-opted-in teammates stay hidden until they turn DM sync on or open the DM.
          pendingSlackDm: !activeSyncSet.has(userId),
        })),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (plan.kind === "dm" && plan.slackPersonIds.length > 0) {
      yield* tx
        .insert(conversationSlackPeople)
        .values(
          plan.slackPersonIds.map((slackPersonId) => ({
            workspaceId: input.workspaceId,
            channelId,
            slackPersonId,
          })),
        )
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError));
    }
    const memberUserIds = plan.userIds.filter((userId) => activeSyncSet.has(userId));
    yield* tx
      .insert(channelMembers)
      .values(
        memberUserIds.map((userId) => ({
          workspaceId: input.workspaceId,
          channelId,
          userId,
        })),
      )
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError));
    return {
      channelId,
      createdConversation: true,
      revealedUserIds: memberUserIds,
    };
  });

/**
 * Upserts the DM's `slack_links` row, attaches `slack_dm_sync_links` rows for
 * all active DM syncers in this conversation (step 12), and reserves a 180-day
 * history band when newly active (step 13).
 */
const activateDmLinkInTx = (
  tx: Transaction,
  input: LinkDmInput,
  channelId: string,
  createdConversation: boolean,
  activeSyncUserIds: ReadonlyArray<string>,
): Effect.Effect<
  {
    readonly linkId: string;
    readonly needsBoundary: boolean;
    readonly copyId: string | null;
  },
  DatabaseError
> =>
  Effect.gen(function* () {
    const [existingLink] = yield* tx
      .select({
        id: slackLinks.id,
        status: slackLinks.status,
        boundaryTs: slackLinks.boundaryTs,
      })
      .from(slackLinks)
      .where(
        and(
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.slackChannelId, input.slackChannelId),
          eq(slackLinks.channelId, channelId),
        ),
      )
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));

    let linkId: string;
    let needsBoundary = false;
    let copyId: string | null = null;
    let newlyActivated = false;
    let previousBoundary: string | null = null;

    if (existingLink !== undefined && existingLink.status === "active") {
      linkId = existingLink.id;
      needsBoundary = existingLink.boundaryTs === null;
    } else {
      const [activated] =
        existingLink !== undefined
          ? yield* tx
              .update(slackLinks)
              .set({
                status: "active",
                activation: sql`gen_random_uuid()`,
                linkedBy: input.actorUserId,
                linkedAt: sql`now()`,
                unlinkedAt: null,
                unlinkedReason: null,
                boundaryTs: null,
                boundaryFailedAt: null,
              })
              .where(eq(slackLinks.id, existingLink.id))
              .returning({ id: slackLinks.id })
              .pipe(Effect.mapError(toDatabaseError))
          : yield* tx
              .insert(slackLinks)
              .values({
                workspaceId: input.workspaceId,
                slackChannelId: input.slackChannelId,
                channelId,
                status: "active",
                createdConversation,
                linkedBy: input.actorUserId,
                linkedAt: sql`now()`,
              })
              .returning({ id: slackLinks.id })
              .pipe(Effect.mapError(toDatabaseError));
      if (activated === undefined) {
        return yield* Effect.die(new Error("Activating a Slack DM link returned no row."));
      }
      previousBoundary = existingLink?.boundaryTs ?? null;
      linkId = activated.id;
      needsBoundary = true;
      newlyActivated = true;
    }

    const syncUserIds = [...new Set([input.actorUserId, ...activeSyncUserIds])];
    yield* tx
      .insert(slackDmSyncLinks)
      .values(
        syncUserIds.map((userId) => ({
          workspaceId: input.workspaceId,
          userId,
          linkId,
          slackChannelId: input.slackChannelId,
          state: "active" as const,
        })),
      )
      .onConflictDoUpdate({
        target: [slackDmSyncLinks.workspaceId, slackDmSyncLinks.userId, slackDmSyncLinks.linkId],
        set: { state: "active", updatedAt: sql`now()` },
      })
      .pipe(Effect.mapError(toDatabaseError));

    if (newlyActivated) {
      const reserved = yield* reserveSlackHistory(
        tx,
        { workspaceId: input.workspaceId, channelId, userId: input.actorUserId },
        {
          linkId,
          fromTs: previousBoundary,
          line: createdConversation
            ? null
            : { slackChannelName: input.kind === "mpim" ? "group DM" : "direct message" },
        },
      );
      copyId = reserved?.copyId ?? null;
    }

    return { linkId, needsBoundary, copyId };
  });

/**
 * Links one discovered Slack DM (`im` or `mpim`) to its matching Zeke
 * conversation (the actor's notes space for a self-DM, an existing Zeke DM
 * with the same participants when one already exists, or a newly created
 * private conversation with `pending_slack_dm = true` for non-opted-in
 * Zeke participants), upserts its `slack_channels` (`kind: 'im' | 'mpim'`),
 * `slack_links` and `slack_dm_sync_links` rows, and reserves its 180-day
 * history band when the link becomes newly active.
 *
 * Returns `undefined` if the member's DM sync is no longer active, the
 * workspace disabled DM sync / disconnected, or any non-self participant
 * is missing from `slack_people` (or is an app/bot).
 */
export const linkDiscoveredSlackDm = (
  input: LinkDmInput,
): Effect.Effect<LinkedDiscoveredSlackDm | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !isSlackIdShape(input.slackChannelId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    let candidateChannelId = yield* hintExistingChannelId(drizzle, input);

    const attempt = (
      lockedCandidate: string | null,
    ): Effect.Effect<
      | { readonly kind: "linked"; readonly value: LinkedDiscoveredSlackDm }
      | { readonly kind: "skip" }
      | { readonly kind: "retry"; readonly candidateChannelId: string | null },
      DatabaseError
    > =>
      inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          // Step 1: lock the actor's member row and verify they are still an active member.
          const lockedMembers = yield* lockMemberRows(tx, input.workspaceId, [input.actorUserId]);
          if (lockedMembers[0]?.isActive !== true) {
            return { kind: "skip" as const };
          }

          // Step 2: lock the candidate existing channel row BEFORE the Slack lock.
          let lockedChannelId: string | null = null;
          if (lockedCandidate !== null) {
            const visibility = yield* lockChannelRow(tx, input.workspaceId, lockedCandidate);
            if (visibility !== null) {
              lockedChannelId = lockedCandidate;
            }
          }

          // Step 3: workspace Slack lock (serializes against matchSlackPerson, stopSlackDmSync, removal).
          yield* lockSlackOf(tx, input.workspaceId);

          // Step 5: verify workspace is still connected with DM sync allowed.
          const [workspace] = yield* tx
            .select({
              status: slackWorkspaces.status,
              slackTeamId: slackWorkspaces.slackTeamId,
              allowDmSync: slackWorkspaces.allowDmSync,
            })
            .from(slackWorkspaces)
            .where(eq(slackWorkspaces.workspaceId, input.workspaceId))
            .for("share")
            .pipe(Effect.mapError(toDatabaseError));
          if (
            workspace === undefined ||
            workspace.status !== "connected" ||
            workspace.slackTeamId !== input.slackTeamId ||
            !workspace.allowDmSync
          ) {
            return { kind: "skip" as const };
          }

          // Step 6: verify actor is still connected to the same Slack user id (prevents stale account-switch writes).
          const [account] = yield* tx
            .select({ slackUserId: slackAccounts.slackUserId })
            .from(slackAccounts)
            .where(
              and(
                eq(slackAccounts.workspaceId, input.workspaceId),
                eq(slackAccounts.userId, input.actorUserId),
                eq(slackAccounts.slackTeamId, input.slackTeamId),
                eq(slackAccounts.status, "connected"),
              ),
            )
            .for("share")
            .pipe(Effect.mapError(toDatabaseError));
          if (account === undefined || account.slackUserId !== input.actorSlackUserId) {
            return { kind: "skip" as const };
          }

          // Pre-check `slack_dm_syncs` under `lockSlackOf` (plain read, no row lock) BEFORE any
          // writes so a stale discovery run cannot upsert `slack_channels` metadata after sync stops.
          const [syncPrecheck] = yield* tx
            .select({ state: slackDmSyncs.state, leaseId: slackDmSyncs.leaseId })
            .from(slackDmSyncs)
            .where(
              and(
                eq(slackDmSyncs.workspaceId, input.workspaceId),
                eq(slackDmSyncs.userId, input.actorUserId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          if (
            syncPrecheck?.state !== "active" ||
            (input.leaseId !== undefined && syncPrecheck.leaseId !== input.leaseId)
          ) {
            return { kind: "skip" as const };
          }

          // Step 8: read fresh participant matches FOR SHARE under lockSlackOf.
          const nonActorSlackIds = input.participantSlackUserIds.filter(
            (id) => id !== input.actorSlackUserId,
          );
          const knownBySlackUserId = yield* readKnownParticipantsInTx(
            tx,
            input.workspaceId,
            nonActorSlackIds,
          );
          const plan = planDmParticipants({
            actorUserId: input.actorUserId,
            actorSlackUserId: input.actorSlackUserId,
            participantSlackUserIds: input.participantSlackUserIds,
            knownBySlackUserId,
          });
          if (plan.kind === "unresolved") {
            return { kind: "skip" as const };
          }

          // Validate any existing link for this Slack DM against the fresh participant set (`plan.key`).
          const existingLinks = yield* tx
            .select({
              channelId: slackLinks.channelId,
              status: slackLinks.status,
              peopleKey: channels.peopleKey,
            })
            .from(slackLinks)
            .innerJoin(
              channels,
              and(
                eq(channels.id, slackLinks.channelId),
                eq(channels.workspaceId, slackLinks.workspaceId),
              ),
            )
            .where(
              and(
                eq(slackLinks.workspaceId, input.workspaceId),
                eq(slackLinks.slackChannelId, input.slackChannelId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));

          const activeLink = existingLinks.find((entry) => entry.status === "active");
          let existingChannelId: string | null = null;
          if (activeLink !== undefined) {
            // Never attach or grant membership to an active link whose participants no longer match.
            if (activeLink.peopleKey !== plan.key) {
              return { kind: "skip" as const };
            }
            existingChannelId = activeLink.channelId;
          } else {
            const matchingInactive = existingLinks.find((entry) => entry.peopleKey === plan.key);
            if (matchingInactive !== undefined) {
              existingChannelId = matchingInactive.channelId;
            } else {
              const [byKey] = yield* tx
                .select({ id: channels.id })
                .from(channels)
                .where(
                  and(
                    eq(channels.workspaceId, input.workspaceId),
                    eq(channels.kind, "conversation"),
                    eq(channels.peopleKey, plan.key),
                  ),
                )
                .limit(1)
                .pipe(Effect.mapError(toDatabaseError));
              existingChannelId = byKey?.id ?? null;
            }
          }

          // If an existing conversation was found that wasn't locked at step 2, retry locking it first.
          if (existingChannelId !== null && existingChannelId !== lockedChannelId) {
            return { kind: "retry" as const, candidateChannelId: existingChannelId };
          }

          // Step 10: upsert the Slack DM channel row (`im` / `mpim`).
          yield* tx
            .insert(slackChannels)
            .values({
              workspaceId: input.workspaceId,
              slackChannelId: input.slackChannelId,
              slackTeamId: input.slackTeamId,
              kind: input.kind,
              name: input.slackChannelId,
              isPrivate: true,
              isArchived: false,
              isDeleted: false,
              isShared: input.isExternal,
              gone: false,
              memberCount: Math.max(1, input.participantSlackUserIds.length),
              slackCreatedAt: input.createdAt,
            })
            .onConflictDoUpdate({
              target: [slackChannels.workspaceId, slackChannels.slackChannelId],
              set: {
                kind: input.kind,
                isPrivate: true,
                isArchived: false,
                isDeleted: false,
                isShared: input.isExternal,
                gone: false,
                memberCount: Math.max(1, input.participantSlackUserIds.length),
                updatedAt: sql`now()`,
              },
            })
            .pipe(Effect.mapError(toDatabaseError));

          // Step 11b: lock `slack_dm_syncs` FOR SHARE for all resolved Zeke participants so
          // the actor's lease is verified AND co-opted-in teammates with active connected DM
          // scopes immediately receive `channel_members` and `slack_dm_sync_links` rows.
          const participantSyncs = yield* tx
            .select({
              userId: slackDmSyncs.userId,
              state: slackDmSyncs.state,
              leaseId: slackDmSyncs.leaseId,
              scopes: slackAccounts.scopes,
            })
            .from(slackDmSyncs)
            .innerJoin(
              slackAccounts,
              and(
                eq(slackAccounts.workspaceId, slackDmSyncs.workspaceId),
                eq(slackAccounts.userId, slackDmSyncs.userId),
                eq(slackAccounts.slackTeamId, input.slackTeamId),
                eq(slackAccounts.status, "connected"),
              ),
            )
            .where(
              and(
                eq(slackDmSyncs.workspaceId, input.workspaceId),
                inArray(slackDmSyncs.userId, [...plan.userIds]),
              ),
            )
            .for("share")
            .pipe(Effect.mapError(toDatabaseError));
          const actorSync = participantSyncs.find((entry) => entry.userId === input.actorUserId);
          if (
            actorSync?.state !== "active" ||
            !grantsDmSync(actorSync.scopes) ||
            (input.leaseId !== undefined && actorSync.leaseId !== input.leaseId)
          ) {
            return { kind: "skip" as const };
          }
          const activeSyncUserIds = participantSyncs
            .filter((entry) => entry.state === "active" && grantsDmSync(entry.scopes))
            .map((entry) => entry.userId);

          const resolved = yield* resolveConversationInTx(
            tx,
            input,
            plan,
            existingChannelId,
            activeSyncUserIds,
          );
          if (resolved === undefined) {
            return { kind: "skip" as const };
          }

          // Step 12 & 13: activate link, attach syncer rows, and reserve history band if newly active.
          const linked = yield* activateDmLinkInTx(
            tx,
            input,
            resolved.channelId,
            resolved.createdConversation,
            activeSyncUserIds,
          );

          return {
            kind: "linked" as const,
            value: {
              channelId: resolved.channelId,
              linkId: linked.linkId,
              needsBoundary: linked.needsBoundary,
              copyId: linked.copyId,
              revealedUserIds: resolved.revealedUserIds,
              createdConversation: resolved.createdConversation,
            },
          };
        }),
      );

    for (let tries = 0; tries < 3; tries += 1) {
      const outcome = yield* attempt(candidateChannelId).pipe(
        Effect.catchIf(
          (error) => isUniqueViolation(error, peopleKeyIndex),
          () =>
            hintExistingChannelId(drizzle, input).pipe(
              Effect.map((found) => ({ kind: "retry" as const, candidateChannelId: found })),
            ),
        ),
      );
      if (outcome.kind === "linked") {
        return outcome.value;
      }
      if (outcome.kind === "skip") {
        return undefined;
      }
      candidateChannelId = outcome.candidateChannelId;
    }
    return undefined;
  }).pipe(Effect.withSpan("linkDiscoveredSlackDm"));
