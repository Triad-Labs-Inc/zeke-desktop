import { channelNameFromSlack, isChannelName } from "@zeke/shared/channelNames";
import { slackAutoSyncListMax } from "@zeke/shared/slackAutoSync";
import { canManageSlack, canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { ChannelNameInUse, findChannelAccess, NoChannelAccess } from "./channels.ts";
import { stopSlackHistoryCopies } from "./historyBand.ts";
import { fileObjectColumns, type FileObjects, markedRemoving } from "./messageFileRows.ts";
import {
  channelMembers,
  channels,
  type ChannelVisibility,
  messageFiles,
  messages,
  slackAutoSyncs,
  slackChannels,
  slackLinks,
  slackWorkspaces,
} from "./schema.ts";
import { zekeWriteSeen } from "./slackAutoSyncRows.ts";
import {
  findSlackChannelRow,
  findSlackChannelRows,
  type SlackChannelRow,
  SlackChannelsNotConnected,
} from "./slackChannels.ts";
import {
  activateLink,
  linkExisting,
  linkNew,
  type SlackChannelMissing,
  type SlackLinkMade,
  type SlackLinkNotPrivate,
  type SlackLinkTaken,
} from "./slackLinks.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockActor,
  lockMemberRows,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * "Auto-sync new channels": Zeke links new Slack channels to new Zeke
 * channels by itself (`slack_auto_syncs` keeps what it did with each).
 *
 * - The switch is the workspace's (`slack_workspaces.auto_sync`), on by
 *   default once connected; owners and admins turn it off and on
 *   ({@link setSlackAutoSync}). Off, nothing new is linked, and the links
 *   auto-sync made stay.
 * - New is after the later of `connected_at` and `auto_sync_since` (when
 *   it was last turned on), compared in whole seconds: something Slack
 *   dates in that same second, of unknown order, is not new. Slack's
 *   clock is compared with Postgres' here, which is accepted (no channel
 *   is new because of a few seconds' difference that matter). Turning it
 *   on sweeps up nothing older.
 * - Two rules, either enough:
 *   1. `new-public`: a public Slack channel Slack says was `created`
 *      after then (`slack_channels.slack_created_at`, from a read's page,
 *      or from `conversations.info` after Slack's `channel_created`).
 *   2. `connector`: a channel the person who connected the workspace
 *      (`slack_workspaces.connected_by`, through their own connected
 *      account) created after then (`creator_slack_user_id`) or joined
 *      after then (Slack's `member_joined_channel`, noted as a `joined`
 *      row by the channel event, even before Zeke knows the channel),
 *      private ones included, while they are in it now.
 *   A Slack channel that was ever in a link (`slack_links`, active or
 *   not), or that has a row here beyond a `joined` note, is never taken
 *   again: an Undo, a skip or an admin's unlink stands.
 * - A channel that counts is linked to a new Zeke channel named after
 *   it, private when it is, holding the active members but guests whose
 *   own connected Slack account, or whose matched Slack person, is in the
 *   Slack channel (anyone else joins a public one from Browse), with its
 *   history copied as a link by hand does, and its line says the link was
 *   automatic. A private one waits while nobody would be in it, or while
 *   nobody connected (nor, with `SLACK_BOT=on`, the ready Zeke Sync bot)
 *   is in it to read it; it never shows to anyone else, owners and admins
 *   included.
 * - A name taken by any Zeke channel, conversations aside, holds the
 *   channel (`held`, `name-taken`): nothing is merged or renamed by
 *   itself. An owner or admin then links it to the channel of that name
 *   ("Link to it", only of the same visibility, in no other link: a
 *   merge by time as a link by hand to an existing channel), creates it
 *   as a new channel under a name they type, or dismisses it
 *   ({@link resolveHeldSlackChannel}).
 * - Undo ({@link undoSlackAutoSync}): an owner or admin removes a channel
 *   auto-sync made while its link is still the active one and nothing
 *   after the link was written from Zeke (`zekeWriteSeen`). Zeke has no
 *   other way to delete a channel, so the removal is two steps: the
 *   request unlinks it, takes everyone out, makes it private and frees
 *   its name (`removed-<id>`), and marks its files `removing` (`removing`
 *   here); then {@link continueSlackAutoSyncRemoval}, after the files'
 *   bytes are gone, deletes its messages a batch at a time and the
 *   channel itself (`removed`). That Slack channel never syncs again by
 *   itself.
 *
 * Exceptions to design decision 1, each acting only on our own rows:
 * {@link settleSlackAutoSync} acts for nobody, on a workspace id read
 * from our rows (a channel event's, a read's, the sweep's), linking only
 * for a workspace connected now with the switch on, under the Slack lock;
 * {@link listSlackAutoSyncWorkspaces}, {@link listSlackAutoSyncRemovals},
 * {@link continueSlackAutoSyncRemoval} and {@link pruneSlackAutoSyncNotes}
 * act for nobody on our own rows' ids. The `joined` note is written by a
 * signed channel event (`applySlackChannelEvent`). Every other operation
 * takes the `WorkspaceMember` of an owner or admin, checked again,
 * locked, in its write.
 *
 * Lock order: the one list in the header of `slackConnections.ts`, with
 * `slack_auto_syncs` last (19); every writer of it holds the workspace's
 * Slack lock. A link auto-sync makes takes the member rows it adds, the
 * Slack lock, the `slack_workspaces` row shared, then what a link to a new
 * channel takes. An Undo takes member rows, the channel row, the Slack
 * lock, the link, its copies, the channel's files and people, then its
 * row here.
 */

/** No such held or auto-synced Slack channel for this person: unknown, not theirs to see, or decided. */
export class SlackAutoSyncMissing extends Schema.TaggedError<
  SlackAutoSyncMissing,
  { readonly brand: unique symbol }
>()("SlackAutoSyncMissing", {}) {}

/** Undo refused: someone wrote in it from Zeke, or its link is no longer the one auto-sync made. */
export class SlackAutoSyncKept extends Schema.TaggedError<
  SlackAutoSyncKept,
  { readonly brand: unique symbol }
>()("SlackAutoSyncKept", {}) {}

/** "Link to it": a public Slack channel links only to a public Zeke channel here. */
export class SlackLinkNotPublic extends Schema.TaggedError<
  SlackLinkNotPublic,
  { readonly brand: unique symbol }
>()("SlackLinkNotPublic", {}) {}

/** The name typed is not a channel name (`channelNames.ts`). */
export class SlackChannelNameNotValid extends Schema.TaggedError<
  SlackChannelNameNotValid,
  { readonly brand: unique symbol }
>()("SlackChannelNameNotValid", {}) {}

/** What auto-sync linked, for the server to read its boundary, add the bot and tell the rooms. */
export interface SlackAutoSyncMade extends SlackLinkMade {
  readonly workspaceId: string;
  /** The Channels tab's row of the Slack channel. */
  readonly slackChannelRowId: string;
  /** The person who connected the workspace, when still a member: who invites the bot to a private channel. */
  readonly connectorUserId: string | null;
}

/** The workspace as auto-sync reads it: `undefined` when not connected or switched off. */
interface AutoSyncWorkspace {
  readonly teamId: string;
  /** The second auto-sync counts from: anything Slack dates after it is new. */
  readonly since: string;
  readonly connectorUserId: string | null;
  /** The connecting person's own connected Slack account, or `null`. */
  readonly connectorSlackUserId: string | null;
}

const readAutoSyncWorkspace = (
  db: Transaction | ReturnType<typeof drizzleOf>,
  workspaceId: string,
  options: { readonly share: boolean },
) =>
  db
    .execute<{
      team_id: string;
      since: string;
      connector_user_id: string | null;
      connector_slack_user_id: string | null;
    }>(
      sql`select w.slack_team_id as team_id,
          date_trunc('second', greatest(w.connected_at, w.auto_sync_since))::text as since,
          w.connected_by as connector_user_id,
          (select a.slack_user_id from slack_accounts a
            where a.workspace_id = w.workspace_id and a.user_id = w.connected_by
              and a.status = 'connected' and a.slack_team_id = w.slack_team_id) as connector_slack_user_id
        from slack_workspaces w
        where w.workspace_id = ${workspaceId} and w.status = 'connected' and w.auto_sync
        ${options.share ? sql`for share of w` : sql``}`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result): AutoSyncWorkspace | undefined => {
        const row = result.rows[0];
        return row === undefined
          ? undefined
          : {
              teamId: row.team_id,
              since: row.since,
              connectorUserId: row.connector_user_id,
              connectorSlackUserId: row.connector_slack_user_id,
            };
      }),
    );

/**
 * The Slack channels auto-sync would link now (see the top of this file),
 * oldest first, at most `limit`, or only `slackChannelRowId`: those Slack
 * dates after `since` (through `slack_channels_created_idx`), and those a
 * `joined` note names. Each answers which rule it meets.
 */
const candidatesOf = (
  db: Transaction | ReturnType<typeof drizzleOf>,
  workspaceId: string,
  workspace: AutoSyncWorkspace,
  input: { readonly limit: number; readonly slackChannelRowId?: string },
) => {
  const connector = workspace.connectorSlackUserId;
  const one =
    input.slackChannelRowId === undefined
      ? sql``
      : sql`and c.id = ${input.slackChannelRowId}::uuid`;
  const eligible = sql`c.slack_team_id = ${workspace.teamId}
    and not c.gone and not c.is_deleted and not c.is_archived
    and not exists (select 1 from slack_links l
      where l.workspace_id = c.workspace_id and l.slack_channel_id = c.slack_channel_id)
    and not exists (select 1 from slack_auto_syncs d
      where d.workspace_id = c.workspace_id and d.slack_channel_id = c.slack_channel_id
        and d.state <> 'joined')`;
  const connectorIn =
    connector === null
      ? sql`false`
      : sql`exists (select 1 from slack_channel_members m
          where m.workspace_id = c.workspace_id and m.slack_channel_id = c.slack_channel_id
            and m.slack_user_id = ${connector})`;
  return db
    .execute<{ id: string; reason: "new-public" | "connector" }>(
      sql`select id, reason from (
          select c.id, c.slack_created_at,
            case when not c.is_private then 'new-public' else 'connector' end as reason
          from slack_channels c
          where c.workspace_id = ${workspaceId}
            and c.slack_created_at > ${workspace.since}::timestamptz
            and ${eligible} ${one}
            and (not c.is_private or (c.creator_slack_user_id = ${connector ?? ""} and ${connectorIn}))
          union
          select c.id, c.slack_created_at, 'connector' as reason
          from slack_auto_syncs j
          join slack_channels c on c.workspace_id = j.workspace_id
            and c.slack_channel_id = j.slack_channel_id
          where j.workspace_id = ${workspaceId} and j.state = 'joined'
            and ${eligible} ${one} and ${connectorIn}
        ) as candidates
        order by slack_created_at nulls last, id
        limit ${input.limit}`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => result.rows),
    );
};

/**
 * The active members but guests to put in the new channel of the Slack
 * channel `slackChannelRowId`: those whose own connected Slack account
 * is in it, or whose matched Slack person is, by Slack's memberships Zeke
 * holds (`slack_channel_members`). Read before the member rows are
 * locked, and again after the Slack lock (only who is still in it).
 */
const membersToAdd = (
  db: Transaction | ReturnType<typeof drizzleOf>,
  workspaceId: string,
  slackChannelRowId: string,
) =>
  db
    .execute<{ user_id: string }>(
      sql`select distinct wm.user_id
        from slack_channels c
        join slack_channel_members m on m.workspace_id = c.workspace_id
          and m.slack_channel_id = c.slack_channel_id
        left join slack_accounts a on a.workspace_id = m.workspace_id
          and a.slack_user_id = m.slack_user_id and a.status = 'connected'
          and a.slack_team_id = c.slack_team_id
        left join slack_people p on p.workspace_id = m.workspace_id
          and p.slack_user_id = m.slack_user_id and p.matched_user_id is not null
        join workspace_members wm on wm.workspace_id = c.workspace_id
          and wm.user_id in (a.user_id, p.matched_user_id)
          and wm.role <> 'guest'
          and (wm.access_ends_at is null or wm.access_ends_at > now())
        where c.id = ${slackChannelRowId}::uuid and c.workspace_id = ${workspaceId}::uuid`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => result.rows.map((row) => row.user_id).toSorted()),
    );

/** Whether someone who can read the private Slack channel for Zeke is in it: a connected account, or (`SLACK_BOT=on`) the ready bot. */
const readableInPrivate = (tx: Transaction, slackChannelRowId: string, withBot: boolean) =>
  tx
    .execute<{ readable: boolean }>(
      sql`select (exists (select 1 from slack_channel_members m
            join slack_accounts a on a.workspace_id = m.workspace_id
              and a.slack_user_id = m.slack_user_id and a.status = 'connected'
              and a.slack_team_id = c.slack_team_id
            where m.workspace_id = c.workspace_id and m.slack_channel_id = c.slack_channel_id)
          or (${withBot} and c.bot_member and w.bot_state = 'ready'
            and coalesce(c.bot_member_marked_at >= w.bot_approved_at, false))) as readable
        from slack_channels c
        join slack_workspaces w on w.workspace_id = c.workspace_id
        where c.id = ${slackChannelRowId}::uuid`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => result.rows[0]?.readable === true),
    );

/** How one candidate went. */
type CandidateOutcome =
  | { readonly kind: "made"; readonly made: SlackAutoSyncMade }
  | { readonly kind: "held" }
  | { readonly kind: "waiting" };

/**
 * One candidate in one transaction: everything checked again under the
 * Slack lock, then held for its name or linked to a new channel (see the
 * top of this file). A name taken between the check and the insert is
 * tried once more, which holds it.
 */
const syncOne = (
  workspaceId: string,
  slackChannelRowId: string,
  withBot: boolean,
): Effect.Effect<CandidateOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const attempt = inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const before = yield* membersToAdd(tx, workspaceId, slackChannelRowId);
        const locked = yield* lockMemberRows(tx, workspaceId, before);
        yield* lockSlackOf(tx, workspaceId);
        const workspace = yield* readAutoSyncWorkspace(tx, workspaceId, { share: true });
        if (workspace === undefined) {
          return { kind: "waiting" } as const;
        }
        const [candidate] = yield* candidatesOf(tx, workspaceId, workspace, {
          limit: 1,
          slackChannelRowId,
        });
        if (candidate === undefined) {
          return { kind: "waiting" } as const;
        }
        const [slackChannel] = yield* tx
          .select({
            slackChannelId: slackChannels.slackChannelId,
            name: slackChannels.name,
            isPrivate: slackChannels.isPrivate,
          })
          .from(slackChannels)
          .where(eq(slackChannels.id, slackChannelRowId))
          .pipe(Effect.mapError(toDatabaseError));
        if (slackChannel === undefined) {
          return { kind: "waiting" } as const;
        }
        const stillIn = new Set(yield* membersToAdd(tx, workspaceId, slackChannelRowId));
        const addedUserIds = locked
          .filter((row) => row.isActive && row.role !== "guest" && stillIn.has(row.userId))
          .map((row) => row.userId);
        if (
          slackChannel.isPrivate &&
          (addedUserIds.length === 0 || !(yield* readableInPrivate(tx, slackChannelRowId, withBot)))
        ) {
          return { kind: "waiting" } as const;
        }
        const name = channelNameFromSlack(slackChannel.name);
        const [taken] = yield* tx
          .select({ id: channels.id })
          .from(channels)
          .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, name)))
          .pipe(Effect.mapError(toDatabaseError));
        const auto = {
          workspaceId,
          slackChannelId: slackChannel.slackChannelId,
          reason: candidate.reason,
        };
        if (taken !== undefined) {
          yield* writeAutoSyncRow(tx, { ...auto, state: "held", heldReason: "name-taken" });
          return { kind: "held" } as const;
        }
        const visibility: ChannelVisibility = slackChannel.isPrivate ? "private" : "public";
        const [created] = yield* tx
          .insert(channels)
          .values({ workspaceId, name, visibility, createdBy: null })
          .returning({ id: channels.id })
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.catchIf(
              (error) => isUniqueViolation(error, "channels_workspace_id_name_idx"),
              () => Effect.fail(new ChannelNameInUse()),
            ),
          );
        if (created === undefined) {
          return yield* Effect.die(new Error("Creating a channel returned no row."));
        }
        if (addedUserIds.length > 0) {
          // The read positions start at 0, the new channel's latest sequence.
          yield* tx
            .insert(channelMembers)
            .values(addedUserIds.map((userId) => ({ channelId: created.id, workspaceId, userId })))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const { linkId, historyCopyIds, line } = yield* activateLink(tx, {
          workspaceId,
          channelId: created.id,
          slackChannelId: slackChannel.slackChannelId,
          linkedBy: null,
          // Its line says the link was automatic.
          line: { slackChannelName: slackChannel.name, automatic: true },
        });
        yield* writeAutoSyncRow(tx, {
          ...auto,
          state: "synced",
          heldReason: null,
          linkId,
          channelId: created.id,
        });
        return {
          kind: "made",
          made: {
            workspaceId,
            slackChannelRowId,
            connectorUserId: workspace.connectorUserId,
            linkId,
            channelId: created.id,
            visibility,
            created: true,
            addedUserIds,
            historyCopyIds,
            line,
          },
        } as const;
      }),
    );
    const waiting: CandidateOutcome = { kind: "waiting" };
    return yield* attempt.pipe(
      Effect.catchTag("ChannelNameInUse", () =>
        attempt.pipe(Effect.catchTag("ChannelNameInUse", () => Effect.succeed(waiting))),
      ),
      // Linked by hand at this moment: nothing for auto-sync to do.
      Effect.catchTag("SlackLinkTaken", () => Effect.succeed(waiting)),
    );
  });

/** Inserts or rewrites the Slack channel's row here (its `joined` note included): the last step of the lock order. */
const writeAutoSyncRow = (
  tx: Transaction,
  row: {
    readonly workspaceId: string;
    readonly slackChannelId: string;
    readonly reason: "new-public" | "connector";
    readonly state: "held" | "synced";
    readonly heldReason: "name-taken" | null;
    readonly linkId?: string;
    readonly channelId?: string;
  },
) =>
  tx
    .insert(slackAutoSyncs)
    .values({ ...row, updatedAt: sql`now()` })
    .onConflictDoUpdate({
      target: [slackAutoSyncs.workspaceId, slackAutoSyncs.slackChannelId],
      set: {
        state: row.state,
        reason: row.reason,
        heldReason: row.heldReason,
        linkId: row.linkId ?? null,
        channelId: row.channelId ?? null,
        updatedAt: sql`now()`,
      },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Links what auto-sync would link now in the workspace `workspaceId` (an
 * id read from our rows), at most `limit` channels, each in its own
 * transaction: answers what it linked and how many it held. Nothing for a
 * workspace not connected, or switched off. `withBot` (`SLACK_BOT=on`):
 * the ready Zeke Sync bot in a private channel can read it. Acts for
 * nobody.
 */
export const settleSlackAutoSync = (input: {
  readonly workspaceId: string;
  readonly limit: number;
  readonly withBot?: boolean;
}): Effect.Effect<
  { readonly made: ReadonlyArray<SlackAutoSyncMade>; readonly held: number },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return { made: [], held: 0 };
    }
    const drizzle = drizzleOf(yield* Database);
    const workspace = yield* readAutoSyncWorkspace(drizzle, input.workspaceId, { share: false });
    if (workspace === undefined) {
      return { made: [], held: 0 };
    }
    const candidates = yield* candidatesOf(drizzle, input.workspaceId, workspace, {
      limit: input.limit,
    });
    const made: Array<SlackAutoSyncMade> = [];
    let held = 0;
    for (const candidate of candidates) {
      const outcome = yield* syncOne(input.workspaceId, candidate.id, input.withBot === true);
      if (outcome.kind === "made") {
        made.push(outcome.made);
      } else if (outcome.kind === "held") {
        held += 1;
      }
    }
    return { made, held };
  }).pipe(Effect.withSpan("settleSlackAutoSync"));

/**
 * For the hourly sweep: connected workspaces with the switch on, at most
 * `limit`, in random order. `onlyWorkspaceIds` keeps the answer to those:
 * tests share one Postgres.
 */
export const listSlackAutoSyncWorkspaces = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* (
      drizzle
        .select({ workspaceId: slackWorkspaces.workspaceId })
        .from(slackWorkspaces)
        .where(
          and(
            eq(slackWorkspaces.status, "connected"),
            eq(slackWorkspaces.autoSync, true),
            input.onlyWorkspaceIds === undefined
              ? undefined
              : inArray(
                  slackWorkspaces.workspaceId,
                  input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
                ),
          ),
        )
        // Each run starts with the workspaces whose candidates went longest unseen.
        .orderBy(sql`random()`)
        .limit(input.limit)
        .pipe(Effect.mapError(toDatabaseError))
    );
    return rows.map((row) => row.workspaceId);
  }).pipe(Effect.withSpan("listSlackAutoSyncWorkspaces"));

/**
 * Turns "Auto-sync new channels" on or off for the workspace: an owner or
 * admin, by the role locked in the write, of a connected workspace
 * ({@link SlackChannelsNotConnected} otherwise). Turning it on starts
 * "new" again from now. Off keeps every link. Answers whether it changed.
 * Lock order: the member row, the Slack lock, the `slack_workspaces` row.
 */
export const setSlackAutoSync = (
  member: WorkspaceMember,
  on: boolean,
): Effect.Effect<
  { readonly changed: boolean },
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | SlackChannelsNotConnected | DatabaseError,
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
        const [row] = yield* tx
          .select({ autoSync: slackWorkspaces.autoSync })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, member.workspaceId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new SlackChannelsNotConnected();
        }
        if (row.autoSync === on) {
          return { changed: false };
        }
        yield* tx
          .update(slackWorkspaces)
          .set(on ? { autoSync: true, autoSyncSince: sql`now()` } : { autoSync: false })
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return { changed: true };
      }),
    );
  }).pipe(Effect.withSpan("setSlackAutoSync"));

/**
 * The held channels and those auto-sync linked (while that link is on),
 * as the Channels tab shows them to `member` (everyone but guests; a
 * private one only to who may see it there), each newest first, at most
 * {@link slackAutoSyncListMax} of each. For each list, one statement of
 * ids and one of rows, then the facts owners and admins act on
 * (`slackAutoSyncRows.ts`).
 */
export const listSlackAutoSyncChannels = (
  member: WorkspaceMember,
  options: { readonly withBot?: boolean } = {},
): Effect.Effect<
  {
    readonly held: ReadonlyArray<SlackChannelRow>;
    readonly synced: ReadonlyArray<SlackChannelRow>;
  },
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const idsOf = (state: "held" | "synced") =>
      drizzle
        .select({ id: slackChannels.id })
        .from(slackAutoSyncs)
        .innerJoin(
          slackChannels,
          and(
            eq(slackChannels.workspaceId, slackAutoSyncs.workspaceId),
            eq(slackChannels.slackChannelId, slackAutoSyncs.slackChannelId),
          ),
        )
        .where(
          and(eq(slackAutoSyncs.workspaceId, member.workspaceId), eq(slackAutoSyncs.state, state)),
        )
        .orderBy(sql`${slackAutoSyncs.updatedAt} desc`)
        .limit(slackAutoSyncListMax)
        .pipe(Effect.mapError(toDatabaseError));
    const rowsOf = (state: "held" | "synced") =>
      Effect.gen(function* () {
        const ids = yield* idsOf(state);
        const rows = yield* findSlackChannelRows(
          member,
          ids.map((entry) => entry.id),
          { withBot: options.withBot === true },
        );
        return rows.filter((row) => row.autoSync?.state === state);
      });
    return { held: yield* rowsOf("held"), synced: yield* rowsOf("synced") };
  }).pipe(Effect.withSpan("listSlackAutoSyncChannels"));

/** What an owner or admin decides for a held channel. */
export type HeldSlackChannelAction =
  | { readonly kind: "link" }
  | { readonly kind: "create"; readonly name: string }
  | { readonly kind: "skip" };

/**
 * Inside a held channel's link, under the Slack lock: its row is still
 * held, and for "Link to it" the Zeke channel has the Slack channel's
 * visibility. Answers the row's reason.
 */
const heldGuard =
  (workspaceId: string, sameVisibility: boolean) =>
  (
    tx: Transaction,
    slackChannel: { readonly slackChannelId: string; readonly isPrivate: boolean },
    channelVisibility: ChannelVisibility | null,
  ) =>
    Effect.gen(function* () {
      const [row] = yield* tx
        .select({ state: slackAutoSyncs.state })
        .from(slackAutoSyncs)
        .where(
          and(
            eq(slackAutoSyncs.workspaceId, workspaceId),
            eq(slackAutoSyncs.slackChannelId, slackChannel.slackChannelId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      if (row?.state !== "held") {
        return yield* new SlackAutoSyncMissing();
      }
      if (sameVisibility && !slackChannel.isPrivate && channelVisibility !== "public") {
        return yield* new SlackLinkNotPublic();
      }
      return undefined;
    });

/** After a held channel's link: its row says an admin linked it. */
const markLinked =
  (workspaceId: string, decidedBy: string) =>
  (tx: Transaction, made: SlackLinkMade, slackChannelId: string) =>
    tx
      .update(slackAutoSyncs)
      .set({
        state: "linked",
        heldReason: null,
        linkId: made.linkId,
        channelId: made.channelId,
        decidedBy,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(slackAutoSyncs.workspaceId, workspaceId),
          eq(slackAutoSyncs.slackChannelId, slackChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * An owner's or admin's decision for the held Slack channel
 * `slackChannelRowId` (the Channels tab's row), which the tab must list
 * for them as held ({@link SlackAutoSyncMissing} otherwise):
 *
 * - `link` ("Link to it"): to the Zeke channel of its name, a merge by
 *   time as a link by hand to an existing channel is, only when they can
 *   see that channel ({@link NoChannelAccess}), of the same visibility
 *   ({@link SlackLinkNotPrivate}, {@link SlackLinkNotPublic}), in no
 *   other link ({@link SlackLinkTaken});
 * - `create`: a new channel under `name` and only that name
 *   ({@link SlackChannelNameNotValid}, {@link ChannelNameInUse}), with the
 *   people a link to a new channel puts in it;
 * - `skip`: dismissed, never synced by itself.
 *
 * A private Slack channel is linked only by someone in it in Slack, as
 * any link (`slackLinks.ts`). Answers the link made, or `null` for a skip.
 */
export const resolveHeldSlackChannel = (
  member: WorkspaceMember,
  slackChannelRowId: string,
  action: HeldSlackChannelAction,
): Effect.Effect<
  SlackLinkMade | null,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | NoChannelAccess
  | SlackAutoSyncMissing
  | SlackChannelMissing
  | SlackLinkTaken
  | SlackLinkNotPrivate
  | SlackLinkNotPublic
  | SlackChannelNameNotValid
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const row = yield* findSlackChannelRow(member, slackChannelRowId);
    if (row === undefined || row.autoSync?.state !== "held") {
      return yield* new SlackAutoSyncMissing();
    }
    const guard = heldGuard(member.workspaceId, true);
    const afterLink = markLinked(member.workspaceId, member.userId);
    switch (action.kind) {
      case "link": {
        const drizzle = drizzleOf(yield* Database);
        const [channel] = yield* drizzle
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(
              eq(channels.workspaceId, member.workspaceId),
              eq(channels.name, row.autoSync.name),
              eq(channels.kind, "channel"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (channel === undefined) {
          return yield* new NoChannelAccess();
        }
        const access = yield* findChannelAccess(member, channel.id);
        return yield* linkExisting(member, access, slackChannelRowId, { guard, afterLink });
      }
      case "create": {
        if (!isChannelName(action.name)) {
          return yield* new SlackChannelNameNotValid();
        }
        return yield* linkNew(member, slackChannelRowId, { guard, afterLink, name: action.name });
      }
      case "skip":
        break;
    }
    return yield* skipHeld(member, row);
  }).pipe(Effect.withSpan("resolveHeldSlackChannel"));

const skipHeld = (member: WorkspaceMember, row: SlackChannelRow) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const skipped = yield* tx
          .update(slackAutoSyncs)
          .set({
            state: "skipped",
            heldReason: null,
            decidedBy: actor.userId,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(slackAutoSyncs.workspaceId, member.workspaceId),
              eq(slackAutoSyncs.state, "held"),
              sql`${slackAutoSyncs.slackChannelId} = (select ${slackChannels.slackChannelId}
                from ${slackChannels} where ${slackChannels.id} = ${row.id}::uuid
                  and ${slackChannels.workspaceId} = ${member.workspaceId}::uuid)`,
            ),
          )
          .returning({ id: slackAutoSyncs.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (skipped.length === 0) {
          return yield* new SlackAutoSyncMissing();
        }
        return null;
      }),
    );
  });

/** What an Undo did, for the server: the channel's files to delete, and who lost it. */
export interface SlackAutoSyncUndone {
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
  /** Who was in the channel: their channel lists and notes change. */
  readonly removedUserIds: ReadonlyArray<string>;
  /** The channel's files, `removing` now: their bytes go before their rows. */
  readonly files: ReadonlyArray<FileObjects>;
  /** The Channels tab's row of the Slack channel. */
  readonly slackChannelRowId: string;
  /** The auto-sync row the removal goes on with ({@link continueSlackAutoSyncRemoval}). */
  readonly removalId: string;
}

/**
 * Undo: an owner or admin removes the channel auto-sync made for the
 * Slack channel `slackChannelRowId`, which the tab must list for them as
 * synced, its Zeke channel theirs to see ({@link SlackAutoSyncMissing}
 * otherwise), while nothing after the link was written from Zeke and the
 * link is still the one auto-sync made ({@link SlackAutoSyncKept}). In one
 * transaction: the link off and its copies stopped, the channel's files
 * `removing`, everyone out of it, the channel private under a freed name
 * (`removed-<id>`), and its row `removing`. The rest is
 * {@link continueSlackAutoSyncRemoval}'s.
 */
export const undoSlackAutoSync = (
  member: WorkspaceMember,
  slackChannelRowId: string,
): Effect.Effect<
  SlackAutoSyncUndone,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | SlackAutoSyncMissing
  | SlackAutoSyncKept
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const row = yield* findSlackChannelRow(member, slackChannelRowId);
    const channel = row?.link?.channel;
    if (row === undefined || row.link === null || channel === undefined || channel === null) {
      return yield* new SlackAutoSyncMissing();
    }
    if (row.autoSync?.state !== "synced") {
      return yield* new SlackAutoSyncMissing();
    }
    const linkId = row.link.id;
    const channelId = channel.id;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const people = yield* tx
          .select({ userId: channelMembers.userId })
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.workspaceId, member.workspaceId),
              eq(channelMembers.channelId, channelId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const locked = yield* lockMemberRows(tx, member.workspaceId, [
          member.userId,
          ...people.map((person) => person.userId).filter((userId) => userId !== member.userId),
        ]);
        const actor = locked.find((entry) => entry.userId === member.userId);
        if (actor === undefined || !actor.isActive) {
          return yield* new NotAWorkspaceMember();
        }
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [locking] = yield* tx
          .select({ visibility: channels.visibility })
          .from(channels)
          .where(and(eq(channels.id, channelId), eq(channels.workspaceId, member.workspaceId)))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (locking === undefined) {
          return yield* new SlackAutoSyncMissing();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [auto] = yield* tx
          .select({ id: slackAutoSyncs.id, slackChannelId: slackAutoSyncs.slackChannelId })
          .from(slackAutoSyncs)
          .innerJoin(
            slackLinks,
            and(
              eq(slackLinks.id, slackAutoSyncs.linkId),
              eq(slackLinks.status, "active"),
              eq(slackLinks.channelId, channelId),
            ),
          )
          .where(
            and(
              eq(slackAutoSyncs.workspaceId, member.workspaceId),
              eq(slackAutoSyncs.state, "synced"),
              eq(slackAutoSyncs.linkId, linkId),
              eq(slackAutoSyncs.channelId, channelId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (auto === undefined || (yield* zekeWriteSeen(tx, { channelId, linkId }))) {
          return yield* new SlackAutoSyncKept();
        }
        yield* tx
          .update(slackLinks)
          .set({ status: "unlinked", unlinkedAt: sql`now()` })
          .where(eq(slackLinks.id, linkId))
          .pipe(Effect.mapError(toDatabaseError));
        yield* stopSlackHistoryCopies(tx, [linkId], "unlinked");
        const files = yield* markChannelFilesRemoving(tx, member.workspaceId, channelId);
        const removed = yield* tx
          .delete(channelMembers)
          .where(
            and(
              eq(channelMembers.workspaceId, member.workspaceId),
              eq(channelMembers.channelId, channelId),
            ),
          )
          .returning({ userId: channelMembers.userId })
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(channels)
          .set({
            visibility: "private",
            name: sql`'removed-' || replace(${channels.id}::text, '-', '')`,
          })
          .where(eq(channels.id, channelId))
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(slackAutoSyncs)
          .set({ state: "removing", decidedBy: actor.userId, updatedAt: sql`now()` })
          .where(eq(slackAutoSyncs.id, auto.id))
          .pipe(Effect.mapError(toDatabaseError));
        return {
          channelId,
          visibility: locking.visibility,
          removedUserIds: removed.map((entry) => entry.userId),
          files,
          slackChannelRowId,
          removalId: auto.id,
        } satisfies SlackAutoSyncUndone;
      }),
    );
  }).pipe(Effect.withSpan("undoSlackAutoSync"));

/**
 * Marks `removing` every file of the channel's messages not marked yet,
 * answering what the store holds for them: through the channel's messages
 * that were sent with files (`file_count`), then
 * `message_files_message_idx`.
 */
const markChannelFilesRemoving = (tx: Transaction, workspaceId: string, channelId: string) =>
  tx
    .update(messageFiles)
    .set(markedRemoving)
    .where(
      and(
        eq(messageFiles.workspaceId, workspaceId),
        isNotNull(messageFiles.messageId),
        sql`${messageFiles.status} <> 'removing'`,
        sql`${messageFiles.messageId} in (select ${messages.id} from ${messages}
          where ${messages.channelId} = ${channelId}::uuid and ${messages.fileCount} > 0)`,
      ),
    )
    .returning(fileObjectColumns)
    .pipe(Effect.mapError(toDatabaseError));

/** How many messages one step of a removal deletes. */
export const removalBatchSize = 200;

/**
 * For the hourly sweep and right after an Undo: the removals still to
 * finish, oldest first, at most `limit` (`slack_auto_syncs_removing_idx`).
 * `onlyWorkspaceIds` keeps the answer to those: tests share one Postgres.
 */
export const listSlackAutoSyncRemovals = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: slackAutoSyncs.id })
      .from(slackAutoSyncs)
      .where(
        and(
          eq(slackAutoSyncs.state, "removing"),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackAutoSyncs.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(slackAutoSyncs.updatedAt)
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listSlackAutoSyncRemovals"));

/**
 * One step of the removal `removalId` (an id read from our rows), for
 * nobody: while the channel still has files' rows, marks any not
 * `removing` yet and answers them, for the server to delete their bytes
 * (the files sweep forgets their rows): no file's row may cascade away
 * while its bytes are stored. Then deletes its messages, at most
 * `batches` batches of {@link removalBatchSize} (plain replies first, so
 * the parent foreign key's cascade has nothing left to do), each under
 * the channel row's lock, and once none is left the channel itself, its
 * row then `removed`. Answers whether it finished.
 */
export const continueSlackAutoSyncRemoval = (input: {
  readonly removalId: string;
  readonly batches: number;
}): Effect.Effect<
  { readonly done: boolean; readonly files: ReadonlyArray<FileObjects> },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.removalId)) {
      return { done: true, files: [] };
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ workspaceId: slackAutoSyncs.workspaceId, channelId: slackAutoSyncs.channelId })
      .from(slackAutoSyncs)
      .where(and(eq(slackAutoSyncs.id, input.removalId), eq(slackAutoSyncs.state, "removing")))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return { done: true, files: [] };
    }
    const { workspaceId, channelId } = row;
    if (channelId === null) {
      yield* markRemoved(drizzle, input.removalId);
      return { done: true, files: [] };
    }
    const filesLeft = yield* drizzle
      .select({ status: messageFiles.status })
      .from(messageFiles)
      .where(
        and(
          eq(messageFiles.workspaceId, workspaceId),
          sql`${messageFiles.messageId} in (select ${messages.id} from ${messages}
            where ${messages.channelId} = ${channelId}::uuid and ${messages.fileCount} > 0)`,
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (filesLeft.length > 0) {
      const files = yield* inTransaction(drizzle, (tx) =>
        markChannelFilesRemoving(tx, workspaceId, channelId),
      );
      return { done: false, files };
    }
    for (let batch = 0; batch < input.batches; batch += 1) {
      const step = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const [held] = yield* tx
            .select({ id: channels.id })
            .from(channels)
            .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));
          if (held === undefined) {
            return "gone" as const;
          }
          const deleted = yield* tx
            .execute<{ id: string }>(
              sql`delete from ${messages} where ${messages.id} in (
                  select ${messages.id} from ${messages}
                  where ${messages.channelId} = ${channelId}::uuid
                  order by (${messages.parentMessageId} is null), ${messages.sequence} desc
                  limit ${removalBatchSize})
                returning ${messages.id} as id`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          if (deleted.rows.length > 0) {
            return "more" as const;
          }
          yield* tx
            .delete(channels)
            .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
            .pipe(Effect.mapError(toDatabaseError));
          return "gone" as const;
        }),
      );
      if (step === "gone") {
        yield* markRemoved(drizzle, input.removalId);
        return { done: true, files: [] };
      }
    }
    return { done: false, files: [] };
  }).pipe(Effect.withSpan("continueSlackAutoSyncRemoval"));

const markRemoved = (drizzle: ReturnType<typeof drizzleOf>, removalId: string) =>
  drizzle
    .update(slackAutoSyncs)
    .set({ state: "removed", channelId: null, linkId: null, updatedAt: sql`now()` })
    .where(and(eq(slackAutoSyncs.id, removalId), eq(slackAutoSyncs.state, "removing")))
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * For the hourly sweep: deletes `joined` notes a month old, of a channel
 * that never became one auto-sync links (never read, or the connecting
 * person no longer in it). One statement. `onlyWorkspaceIds` as above.
 */
export const pruneSlackAutoSyncNotes = (
  input: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(slackAutoSyncs)
      .where(
        and(
          eq(slackAutoSyncs.state, "joined"),
          sql`${slackAutoSyncs.createdAt} < now() - interval '30 days'`,
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackAutoSyncs.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("pruneSlackAutoSyncNotes"));

/** Whether the workspace's switch is on, for the connection's view: `null` while not connected. */
export const findSlackAutoSync = (
  member: WorkspaceMember,
): Effect.Effect<boolean | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ autoSync: slackWorkspaces.autoSync })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackWorkspaces.workspaceId, member.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.autoSync ?? null;
  }).pipe(Effect.withSpan("findSlackAutoSync"));
