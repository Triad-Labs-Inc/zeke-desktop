import { channelNameFromSlack } from "@zeke/shared/channelNames";
import {
  type SlackAutoSyncHeldReason,
  slackAutoSyncListMax,
  type SlackAutoSyncReason,
} from "@zeke/shared/slackAutoSync";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  channels,
  isNamedSlackChannel,
  slackAutoSyncs,
  slackChannelMembers,
  slackChannels,
  slackLinks,
  slackWorkspaces,
} from "../schema.ts";
import { connectedSlackUserOf } from "./slackAccountOf.ts";
import { autoSyncStart } from "./slackAutoSyncRows.ts";
import { botInNow, hasConnectedMember, SlackChannelsNotConnected } from "./slackChannels.ts";
import { autoSyncMembersIn, createLinkedChannel, type SlackLinkMade } from "./slackLinks.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockActor,
  lockMemberRows,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../workspaces.ts";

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
 *      private ones included, while they are in it now. A `joined` note
 *      counts only while its join is after the start too, so a switch
 *      turned off and on, or a workspace connected again, never takes a
 *      channel joined before.
 *   A Slack channel that was ever in a link (`slack_links`, active or
 *   not), or that has a row here beyond a `joined` note, is never taken
 *   again: an Undo, a skip or an admin's unlink stands. A channel shared
 *   with another company (Slack Connect, `is_shared`: `is_ext_shared` or
 *   `is_pending_ext_shared`) never counts: an owner or admin links one by
 *   hand.
 * - A channel that counts is linked to a new Zeke channel named after
 *   it, private when it is, holding the active members but guests whose
 *   own connected Slack account is in the Slack channel, or whose Slack
 *   person in it is matched to them by their own account or by email,
 *   never by an admin's hand (`autoSyncMembersIn` in `slackLinks.ts`;
 *   anyone else joins a public one from Browse), with its
 *   history copied as a link by hand does, and its line says the link was
 *   automatic. A private one waits while nobody would be in it, or while
 *   nobody connected (nor, with `SLACK_BOT=on`, the ready Zeke Sync bot)
 *   is in it to read it; it never shows to anyone else, owners and admins
 *   included. Once made, it follows Slack's members both ways
 *   (`slackAutoSyncMembers.ts`): someone whose own connected account
 *   leaves it in Slack leaves it here, and joins again with Slack.
 *   A channel linked by hand, or a held one an owner or admin linked, is
 *   not followed.
 * - A name taken by any Zeke channel, conversations aside, holds the
 *   channel (`held`, `name-taken`, the clashing channel kept in
 *   `held_channel_id`): nothing is merged or renamed by itself. So does a
 *   Slack name Zeke can make no name of (`name-unusable`: it would be the
 *   generic `slack-channel`), and a channel Slack gave no name waits for
 *   the read that names it. An owner or admin then links it to the
 *   channel it clashed with ("Link to it", only of the same visibility,
 *   in no other link: a merge by time as a link by hand to an existing
 *   channel; for a private one, only once they confirmed who of that
 *   channel would newly see its Slack history), creates it as a new
 *   channel under a name they type, or dismisses it
 *   (`resolveHeldSlackChannel` in `slackAutoSyncHeld.ts`). Settling looks
 *   again at held channels: one whose clash is gone (either channel
 *   renamed, or the Zeke channel deleted) is linked, or held against the
 *   new clash.
 * - Undo (`undoSlackAutoSync` in `slackAutoSyncRemoval.ts`): an owner or admin removes a channel
 *   auto-sync made while its link is still the active one and nothing
 *   after the link was written from Zeke (`zekeWriteSeen`). Zeke has no
 *   other way to delete a channel, so the removal is two steps: the
 *   request unlinks it, takes everyone out, makes it private and frees
 *   its name (`removed-<id>`), and marks its files `removing` (`removing`
 *   here); then `continueSlackAutoSyncRemoval`, after the files'
 *   bytes are gone, deletes its messages a batch at a time and the
 *   channel itself (`removed`). That Slack channel never syncs again by
 *   itself.
 *
 * Exceptions to design decision 1, each acting only on our own rows:
 * {@link settleSlackAutoSync} acts for nobody, on a workspace id read
 * from our rows (a channel event's, a read's, the sweep's), linking only
 * for a workspace connected now with the switch on, under the Slack lock;
 * {@link listSlackAutoSyncWorkspaces} and {@link pruneSlackAutoSyncNotes},
 * a removal's steps (`slackAutoSyncRemoval.ts`), and following Slack's
 * members (`slackAutoSyncMembers.ts`), act for nobody on our own rows'
 * ids. The `joined` note is written by a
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

/**
 * "Link to it" on a held private channel: people of the Zeke channel who
 * are not in the Slack channel would newly see its history, and the
 * request did not confirm that set, or it changed: `count` is how many
 * would now.
 */
export class SlackLinkWidensAccess extends Schema.TaggedError<
  SlackLinkWidensAccess,
  { readonly brand: unique symbol }
>()("SlackLinkWidensAccess", { count: Schema.Number }) {}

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

/**
 * The workspace's team, start and connecting person, while connected with
 * the switch on; with `share`, its row held shared (step 5 of the lock
 * order), so a disconnect or the switch turned off waits for the write.
 * One statement by the primary keys.
 */
const readAutoSyncWorkspace = (
  db: Transaction | EffectPgDatabase,
  workspaceId: string,
  options: { readonly share: boolean },
) => {
  const query = db
    .select({
      teamId: slackWorkspaces.slackTeamId,
      since: sql<string>`${autoSyncStart}::text`,
      connectorUserId: slackWorkspaces.connectedBy,
      connectorSlackUserId: connectedSlackUserOf({
        workspaceId: slackWorkspaces.workspaceId,
        teamId: slackWorkspaces.slackTeamId,
        userId: slackWorkspaces.connectedBy,
      }),
    })
    .from(slackWorkspaces)
    .where(
      and(
        eq(slackWorkspaces.workspaceId, workspaceId),
        eq(slackWorkspaces.status, "connected"),
        eq(slackWorkspaces.autoSync, true),
      ),
    );
  return (options.share ? query.for("share", { of: slackWorkspaces }) : query).pipe(
    Effect.mapError(toDatabaseError),
    Effect.map(([row]): AutoSyncWorkspace | undefined => row),
  );
};

/**
 * The Slack channels auto-sync would link now (see the top of this file),
 * oldest first, at most `limit`, or only `slackChannelRowId`: those Slack
 * dates after the start (through `slack_channels_created_idx`), and, with
 * a connecting person, those a `joined` note dated after the start names.
 * Each answers which rule it meets.
 */
/**
 * Whether the Slack channel of the `slack_channels` row in the statement
 * can be linked by auto-sync now: of the connected team, not gone,
 * deleted, archived or shared with another company, and never in a link.
 * What auto-sync decided for it is each caller's own condition.
 */
const linkableNow = (teamId: SQLWrapper) => sql`${slackChannels.slackTeamId} = ${teamId}
    and ${isNamedSlackChannel}
    and not ${slackChannels.gone} and not ${slackChannels.isDeleted} and not ${slackChannels.isArchived}
    and not ${slackChannels.isShared}
    and not exists (select 1 from ${slackLinks}
      where ${slackLinks.workspaceId} = ${slackChannels.workspaceId}
        and ${slackLinks.slackChannelId} = ${slackChannels.slackChannelId})`;

const candidatesOf = (
  db: Transaction | EffectPgDatabase,
  workspaceId: string,
  workspace: AutoSyncWorkspace,
  input: { readonly limit: number; readonly slackChannelRowId?: string },
) => {
  const since = sql`${workspace.since}::timestamptz`;
  const one =
    input.slackChannelRowId === undefined
      ? sql``
      : sql`and ${slackChannels.id} = ${input.slackChannelRowId}::uuid`;
  // Linkable now, never linked, and nothing decided for it yet.
  const eligible = sql`${linkableNow(sql`${workspace.teamId}`)}
    and not exists (select 1 from ${slackAutoSyncs} as "decided"
      where "decided"."workspace_id" = ${slackChannels.workspaceId}
        and "decided"."slack_channel_id" = ${slackChannels.slackChannelId}
        and "decided"."state" <> 'joined')`;
  const created = sql`select ${slackChannels.id} as id, ${slackChannels.slackCreatedAt} as created_at,
      case when ${slackChannels.isPrivate} then 'connector' else 'new-public' end as reason
    from ${slackChannels}
    where ${slackChannels.workspaceId} = ${workspaceId}
      and ${slackChannels.slackCreatedAt} > ${since}
      and ${eligible} ${one}`;
  const connector = workspace.connectorSlackUserId;
  let statement: SQL;
  if (connector === null) {
    // No connecting person's own account: only new public channels count.
    statement = sql`${created} and not ${slackChannels.isPrivate}`;
  } else {
    const connectorIn = sql`exists (select 1 from ${slackChannelMembers}
      where ${slackChannelMembers.workspaceId} = ${slackChannels.workspaceId}
        and ${slackChannelMembers.slackChannelId} = ${slackChannels.slackChannelId}
        and ${slackChannelMembers.slackUserId} = ${connector})`;
    statement = sql`${created}
        and (not ${slackChannels.isPrivate}
          or (${slackChannels.creatorSlackUserId} = ${connector} and ${connectorIn}))
      union
      select ${slackChannels.id}, ${slackChannels.slackCreatedAt}, 'connector'
      from ${slackAutoSyncs}
      join ${slackChannels} on ${slackChannels.workspaceId} = ${slackAutoSyncs.workspaceId}
        and ${slackChannels.slackChannelId} = ${slackAutoSyncs.slackChannelId}
      where ${slackAutoSyncs.workspaceId} = ${workspaceId}
        and ${slackAutoSyncs.state} = 'joined'
        and ${slackAutoSyncs.joinedEventTime} > ${since}
        and ${eligible} ${one} and ${connectorIn}`;
  }
  return db
    .execute<{ id: string; reason: SlackAutoSyncReason }>(
      sql`select id, reason from (${statement}) as candidates
        order by created_at nulls last, id
        limit ${input.limit}`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => result.rows),
    );
};

/** Whether someone who can read the private Slack channel for Zeke is in it: a connected account, or (`SLACK_BOT=on`) the ready bot. */
const readableInPrivate = (tx: Transaction, slackChannelRowId: string, withBot: boolean) =>
  tx
    .select({
      readable: sql<boolean>`(${hasConnectedMember}
        or (${withBot} and ${slackWorkspaces.botState} = 'ready' and ${botInNow}))`,
    })
    .from(slackChannels)
    .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackChannels.workspaceId))
    .where(eq(slackChannels.id, slackChannelRowId))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.readable === true),
    );

/** How one candidate went. */
type CandidateOutcome =
  | { readonly kind: "made"; readonly made: SlackAutoSyncMade }
  | { readonly kind: "held" }
  | { readonly kind: "waiting" };

const waiting: CandidateOutcome = { kind: "waiting" };

/**
 * Inside {@link syncOne}, under the Slack lock: why the Slack channel of
 * `slackChannelRowId` counts now, or `undefined` when it no longer does.
 */
type CandidateCheck = (
  tx: Transaction,
  workspaceId: string,
  workspace: AutoSyncWorkspace,
  slackChannelRowId: string,
) => Effect.Effect<SlackAutoSyncReason | undefined, DatabaseError>;

/** A channel new to auto-sync: still one of its candidates ({@link candidatesOf}). */
const stillNewCandidate: CandidateCheck = (tx, workspaceId, workspace, slackChannelRowId) =>
  candidatesOf(tx, workspaceId, workspace, { limit: 1, slackChannelRowId }).pipe(
    Effect.map(([candidate]) => candidate?.reason),
  );

/**
 * The generic name {@link channelNameFromSlack} falls back to when a Slack
 * name keeps nothing Zeke's names take (a name in another script): a
 * channel that would get it is held (`name-unusable`), so unrelated
 * channels never clash or merge under it.
 */
const fallbackName = channelNameFromSlack("");

/**
 * The Zeke name a Slack channel would get, or what holds it: `none` when
 * Slack gave no name (a read keeps the channel's id in its place: the next
 * read names it), `unusable` when only the generic fallback is left.
 */
const autoSyncNameOf = (slackChannel: {
  readonly slackChannelId: string;
  readonly name: string;
}):
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "none" }
  | { readonly kind: "unusable" } => {
  if (slackChannel.name === slackChannel.slackChannelId) {
    return { kind: "none" };
  }
  const name = channelNameFromSlack(slackChannel.name);
  return name === fallbackName && slackChannel.name.toLowerCase() !== fallbackName
    ? { kind: "unusable" }
    : { kind: "name", name };
};

/**
 * Inside a held row's settling, under the Slack lock: why it counted when
 * held, while the row is still held and its Slack channel linkable now
 * ({@link linkableNow}).
 */
const stillHeldCandidate: CandidateCheck = (tx, workspaceId, workspace, slackChannelRowId) =>
  tx
    .select({ reason: slackAutoSyncs.reason })
    .from(slackChannels)
    .innerJoin(
      slackAutoSyncs,
      and(
        eq(slackAutoSyncs.workspaceId, slackChannels.workspaceId),
        eq(slackAutoSyncs.slackChannelId, slackChannels.slackChannelId),
        eq(slackAutoSyncs.state, "held"),
      ),
    )
    .where(
      and(
        eq(slackChannels.id, slackChannelRowId),
        eq(slackChannels.workspaceId, workspaceId),
        linkableNow(sql`${workspace.teamId}`),
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.reason),
    );

/**
 * One candidate in one transaction: everything checked again under the
 * Slack lock, then held for its name or linked to a new channel through
 * the step a link by hand takes (`createLinkedChannel`), with auto-sync's
 * people (`autoSyncMembersIn`). `stillCounts` says why it counts now:
 * {@link stillNewCandidate} for a new one, {@link stillHeldCandidate} for a
 * held row whose clash is gone ({@link heldToSettle}), linked or held
 * again against the new clash. A name taken between the check and the insert is tried
 * once more, which holds it; a link made by hand at the same moment
 * leaves it.
 */
const syncOne = (
  workspaceId: string,
  slackChannelRowId: string,
  withBot: boolean,
  stillCounts: CandidateCheck,
): Effect.Effect<CandidateOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const attempt = inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const before = yield* autoSyncMembersIn(tx, workspaceId, slackChannelRowId);
        const locked = yield* lockMemberRows(tx, workspaceId, before);
        yield* lockSlackOf(tx, workspaceId);
        const workspace = yield* readAutoSyncWorkspace(tx, workspaceId, { share: true });
        if (workspace === undefined) {
          return waiting;
        }
        const reason = yield* stillCounts(tx, workspaceId, workspace, slackChannelRowId);
        if (reason === undefined) {
          return waiting;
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
          return waiting;
        }
        const named = autoSyncNameOf(slackChannel);
        if (named.kind === "none") {
          return waiting;
        }
        // Read again under the Slack lock: only who is still in it now.
        const stillIn = new Set(yield* autoSyncMembersIn(tx, workspaceId, slackChannelRowId));
        const addedUserIds = locked
          .filter((row) => row.isActive && row.role !== "guest" && stillIn.has(row.userId))
          .map((row) => row.userId);
        if (
          slackChannel.isPrivate &&
          (addedUserIds.length === 0 || !(yield* readableInPrivate(tx, slackChannelRowId, withBot)))
        ) {
          return waiting;
        }
        const auto = { workspaceId, slackChannelId: slackChannel.slackChannelId, reason };
        if (named.kind === "unusable") {
          yield* writeAutoSyncRow(tx, {
            ...auto,
            state: "held",
            heldReason: "name-unusable",
            heldChannelId: null,
          });
          return { kind: "held" } as const;
        }
        const { name } = named;
        const [taken] = yield* tx
          .select({ id: channels.id })
          .from(channels)
          .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, name)))
          .pipe(Effect.mapError(toDatabaseError));
        if (taken !== undefined) {
          yield* writeAutoSyncRow(tx, {
            ...auto,
            state: "held",
            heldReason: "name-taken",
            heldChannelId: taken.id,
          });
          return { kind: "held" } as const;
        }
        const made = yield* createLinkedChannel(tx, {
          workspaceId,
          slackChannel,
          names: [name],
          createdBy: null,
          addedUserIds,
          automatic: true,
        });
        yield* writeAutoSyncRow(tx, {
          ...auto,
          state: "synced",
          heldReason: null,
          heldChannelId: null,
          linkId: made.linkId,
          channelId: made.channelId,
        });
        return {
          kind: "made",
          made: {
            ...made,
            workspaceId,
            slackChannelRowId,
            connectorUserId: workspace.connectorUserId,
          },
        } as const;
      }),
    );
    return yield* attempt.pipe(
      Effect.catchTag("ChannelNameInUse", () =>
        attempt.pipe(Effect.catchTag("ChannelNameInUse", () => Effect.succeed(waiting))),
      ),
      Effect.catchTag("SlackLinkTaken", () => Effect.succeed(waiting)),
    );
  });

/** Inserts or rewrites the Slack channel's row here (its `joined` note included): the last step of the lock order. */
const writeAutoSyncRow = (
  tx: Transaction,
  row: {
    readonly workspaceId: string;
    readonly slackChannelId: string;
    readonly reason: SlackAutoSyncReason;
    readonly state: "held" | "synced";
    readonly heldReason: SlackAutoSyncHeldReason | null;
    readonly heldChannelId: string | null;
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
        heldChannelId: row.heldChannelId,
        linkId: row.linkId ?? null,
        channelId: row.channelId ?? null,
        updatedAt: sql`now()`,
      },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * The held rows of the workspace whose reason is gone, at most `limit`,
 * looked for among the oldest {@link slackAutoSyncListMax} held rows: a taken name whose clashing channel was deleted
 * (`held_channel_id` `null`) or no longer has the name the Slack channel
 * would get (either was renamed), or a name Zeke could not use that Slack
 * renamed to one it can. One statement through `slack_auto_syncs_state_idx`;
 * which are gone is worked out here, by {@link autoSyncNameOf}.
 */
const heldToSettle = (db: EffectPgDatabase, workspaceId: string, limit: number) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({
        id: slackChannels.id,
        slackChannelId: slackChannels.slackChannelId,
        name: slackChannels.name,
        heldReason: slackAutoSyncs.heldReason,
        clashName: channels.name,
      })
      .from(slackAutoSyncs)
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackAutoSyncs.workspaceId),
          eq(slackChannels.slackChannelId, slackAutoSyncs.slackChannelId),
        ),
      )
      .leftJoin(channels, eq(channels.id, slackAutoSyncs.heldChannelId))
      .where(and(eq(slackAutoSyncs.workspaceId, workspaceId), eq(slackAutoSyncs.state, "held")))
      .orderBy(asc(slackAutoSyncs.updatedAt))
      .limit(slackAutoSyncListMax)
      .pipe(Effect.mapError(toDatabaseError));
    const settle = rows.flatMap((row) => {
      const named = autoSyncNameOf(row);
      const gone =
        row.heldReason === "name-unusable"
          ? named.kind === "name"
          : named.kind !== "none" && (named.kind === "unusable" || named.name !== row.clashName);
      return gone ? [row.id] : [];
    });
    return settle.slice(0, limit);
  });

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
  readonly withBot: boolean;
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
    const settleOne = (slackChannelRowId: string, stillCounts: CandidateCheck) =>
      Effect.gen(function* () {
        const outcome = yield* syncOne(
          input.workspaceId,
          slackChannelRowId,
          input.withBot,
          stillCounts,
        );
        if (outcome.kind === "made") {
          made.push(outcome.made);
        } else if (outcome.kind === "held") {
          held += 1;
        }
      });
    for (const candidate of candidates) {
      yield* settleOne(candidate.id, stillNewCandidate);
    }
    // Held rows whose clash is gone: linked now, or held against the new one.
    const room = input.limit - made.length;
    if (room > 0) {
      for (const slackChannelRowId of yield* heldToSettle(drizzle, input.workspaceId, room)) {
        yield* settleOne(slackChannelRowId, stillHeldCandidate);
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
        // In random order: with more workspaces than a run takes, each gets its turn.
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
 * For the hourly sweep: deletes `joined` notes not refreshed for a month
 * (`updated_at`, which a later join moves: `noteConnectorJoin`), of a channel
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
          sql`${slackAutoSyncs.updatedAt} < now() - interval '30 days'`,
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
