import { channelNameFromSlack } from "@zeke/shared/channelNames";
import {
  type SlackAutoSyncHeldReason,
  slackAutoSyncHeldReasons,
  slackAutoSyncNewlySeeNamesMax,
  slackAutoSyncStates,
  slackAutoSyncUndoWalk,
} from "@zeke/shared/slackAutoSync";
import { canManageSlack, canSeeChannel } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  channelMembers,
  channels,
  messages,
  slackAutoSyncs,
  slackChannelMembers,
  slackChannels,
  slackHistoryCopies,
  slackLinks,
  slackPeople,
  slackWorkspaces,
  users,
  workspaceMembers,
} from "../schema.ts";
import { connectedSlackUserOf } from "./slackAccountOf.ts";
import { existingLinkRefusal } from "./slackLinkRules.ts";
import type { ChannelAccess } from "../channels.ts";
import { activeMember, type WorkspaceMember } from "../workspaces.ts";

/**
 * What the Channels tab says of auto-sync on a row (`slackAutoSync.ts`
 * says the rules), and the two facts owners and admins act on, which only
 * auto-sync's list carries (`listSlackAutoSyncChannels`), one statement
 * each for the whole list:
 *
 * - a held row (its name is taken in Zeke): the Zeke channel's `name`,
 *   and `canLink` when "Link to it" may work for the person asking, by
 *   the rule its write checks (`existingLinkRefusal`, with the person
 *   able to see that channel and the channel in no active link);
 * - a row auto-sync linked, while that link is still its active one:
 *   `canUndo` while no message after the link was written from Zeke
 *   ({@link zekeWriteSeen}).
 *
 * Its own module, which imports neither `slackChannels.ts` nor
 * `slackAutoSync.ts`, so both use it.
 */

/**
 * The second auto-sync counts from, of the `slack_workspaces` row in the
 * statement: the later of `connected_at` and `auto_sync_since` (when it
 * was last turned on), truncated to the second. Anything Slack dates
 * strictly after it is new; the same second is a doubt and is not.
 */
export const autoSyncStart = sql`date_trunc('second', greatest(${slackWorkspaces.connectedAt}, ${slackWorkspaces.autoSyncSince}))`;

/** A Postgres `uuid[]` of ids read from our rows, one bound value each. */
const uuidArray = (ids: ReadonlyArray<string>) =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;

export type SlackAutoSyncRowState =
  | {
      readonly state: "held";
      readonly reason: SlackAutoSyncHeldReason;
      /** The Zeke channel's name that is taken: the Slack channel's, as a new channel would be named. */
      readonly name: string;
      /** When it was held, ISO 8601. */
      readonly at: string;
      readonly canLink?: true;
      /** Who of the clashing private channel would newly see its Slack history ({@link newlySeeingOf}). */
      readonly wouldNewlySee?: NewlySeeing;
    }
  | {
      readonly state: "synced";
      /** When auto-sync linked it, ISO 8601. */
      readonly at: string;
      readonly canUndo?: true;
    };

/**
 * The row's auto-sync row as JSON (its state, when it last changed in
 * epoch milliseconds, its link, and for a held row why and the name of the
 * Zeke channel it clashed with), or `null` for none: one read of
 * `slack_auto_syncs_slack_channel_key` per row of `slack_channels`, and of
 * the clashing channel's primary key for a held one.
 */
export const autoSyncOfRow = sql<unknown>`(select json_build_object(
    'state', ${slackAutoSyncs.state},
    'at', floor(extract(epoch from ${slackAutoSyncs.updatedAt}) * 1000),
    'linkId', ${slackAutoSyncs.linkId},
    'heldReason', ${slackAutoSyncs.heldReason},
    'heldName', (select ${channels.name} from ${channels}
      where ${channels.id} = ${slackAutoSyncs.heldChannelId}))
  from ${slackAutoSyncs}
  where ${slackAutoSyncs.workspaceId} = ${slackChannels.workspaceId}
    and ${slackAutoSyncs.slackChannelId} = ${slackChannels.slackChannelId})`;

/** What {@link autoSyncOfRow} holds: a row that does not match is a defect. */
const StoredAutoSync = Schema.NullOr(
  Schema.Struct({
    state: Schema.Literals(slackAutoSyncStates),
    at: Schema.Finite,
    linkId: Schema.NullOr(Schema.String),
    heldReason: Schema.NullOr(Schema.Literals(slackAutoSyncHeldReasons)),
    heldName: Schema.NullOr(Schema.String),
  }),
);

const decodeStoredAutoSync = Schema.decodeUnknownSync(StoredAutoSync);

/**
 * A row's auto-sync state as the tab shows it, before the facts of
 * {@link withAutoSyncFacts}: held, or synced while `activeLinkId` (the
 * row's active link) is the one auto-sync made; else nothing.
 */
export const autoSyncStateOf = (
  stored: unknown,
  row: { readonly name: string; readonly activeLinkId: string | null },
): SlackAutoSyncRowState | undefined => {
  const decoded = decodeStoredAutoSync(stored);
  if (decoded === null) {
    return undefined;
  }
  const at = new Date(decoded.at).toISOString();
  // A held row always has its reason (`slack_auto_syncs_held_check`).
  if (decoded.state === "held" && decoded.heldReason !== null) {
    return {
      state: "held",
      reason: decoded.heldReason,
      // The clashing channel's name now; the name the Slack channel would get when it is gone.
      name: decoded.heldName ?? channelNameFromSlack(row.name),
      at,
    };
  }
  if (
    decoded.state === "synced" &&
    row.activeLinkId !== null &&
    decoded.linkId === row.activeLinkId
  ) {
    return { state: "synced", at };
  }
  return undefined;
};

/**
 * The walk of one channel's messages above its link's band (the history
 * copied from Slack is below it), by the channel's sequence key, at most
 * {@link slackAutoSyncUndoWalk} and one: how many it walked and how many
 * were written from Zeke (no Slack author, not written by the copy).
 */
const walkAboveBand = (channelId: SQL, linkId: SQL) => sql`select
    count(*) filter (where walked.slack_author_id is null and not walked.copied_from_slack)::int as zeke,
    count(*)::int as walked
  from (select ${messages.slackAuthorId} as slack_author_id,
      ${messages.copiedFromSlack} as copied_from_slack
    from ${messages}
    where ${messages.channelId} = ${channelId}
      and ${messages.sequence} > coalesce((select min(${slackHistoryCopies.top})
        from ${slackHistoryCopies} where ${slackHistoryCopies.linkId} = ${linkId}), 0)
    order by ${messages.sequence}
    limit ${slackAutoSyncUndoWalk + 1}) as walked`;

/** Whether a walk says Zeke cannot be sure nothing was written from it. */
const writtenOrUnknown = (walk: { readonly zeke: number; readonly walked: number } | undefined) =>
  walk === undefined || walk.zeke > 0 || walk.walked > slackAutoSyncUndoWalk;

/**
 * Whether a message after the link `linkId` made in `channelId` was
 * written from Zeke, or Zeke cannot say ({@link walkAboveBand}). Written
 * from Zeke is a row with no Slack author that the copy did not write: a
 * message someone sent in Zeke (deleted ones too), the Zeke Sync bot's
 * posts among them. A message from Slack whose Slack person Zeke forgot
 * since counts too, which only ever keeps a channel. A Zeke reaction, or
 * a Zeke edit of a message from Slack, does not (an accepted gap: finding
 * them would walk the whole channel; AGENTS.md says why). One statement.
 */
export const zekeWriteSeen = (
  db: Transaction | EffectPgDatabase,
  input: { readonly channelId: string; readonly linkId: string },
): Effect.Effect<boolean, DatabaseError> =>
  db
    .execute<{ zeke: number; walked: number }>(
      walkAboveBand(sql`${input.channelId}::uuid`, sql`${input.linkId}::uuid`),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => writtenOrUnknown(result.rows[0])),
    );

interface AutoSyncListRow {
  readonly id: string;
  readonly isPrivate: boolean;
  readonly link: { readonly id: string; readonly channel: { readonly id: string } | null } | null;
  readonly autoSync?: SlackAutoSyncRowState;
}

/** Who would newly see a private Slack channel's history if it were linked to a Zeke channel. */
export interface NewlySeeing {
  readonly count: number;
  /** The first {@link slackAutoSyncNewlySeeNamesMax} of their names, in order. */
  readonly names: ReadonlyArray<string>;
  /** The set's key (an MD5 of their sorted user ids): what a link must confirm. */
  readonly key: string;
}

/**
 * The people of the Zeke channel `channelId` (active members) who are not
 * in the Slack channel of the Channels tab's row `slackChannelRowId` by
 * their own connected account, or by a Slack person in it matched to
 * them by their account or email: who would newly see its copied history
 * if it were linked. As a statement answering `count`, `names` and `key`,
 * through `channel_members`' primary key, then one range of
 * `slack_channel_members` and the accounts' and people's keys per person.
 */
const newlySeeingStatement = (channelId: SQL, slackChannelRowId: SQL) => sql`select
    count(*)::int as count,
    coalesce(md5(string_agg(seeing.user_id, ',' order by seeing.user_id)), '') as key,
    coalesce((array_agg(seeing.name order by seeing.name, seeing.user_id))[1:${slackAutoSyncNewlySeeNamesMax}],
      '{}') as names
  from (select ${channelMembers.userId} as user_id, ${users.name} as name
    from ${channelMembers}
    join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${channelMembers.workspaceId}
      and ${workspaceMembers.userId} = ${channelMembers.userId} and ${activeMember}
    join ${users} on ${users.id} = ${channelMembers.userId}
    where ${channelMembers.channelId} = ${channelId}
      and not exists (select 1 from ${slackChannels} as sc
        join ${slackChannelMembers} as scm on scm.workspace_id = sc.workspace_id
          and scm.slack_channel_id = sc.slack_channel_id
        where sc.id = ${slackChannelRowId}
          and (scm.slack_user_id = ${connectedSlackUserOf({
            workspaceId: sql`sc.workspace_id`,
            teamId: sql`sc.slack_team_id`,
            userId: channelMembers.userId,
          })}
            or exists (select 1 from ${slackPeople} as sp
              where sp.workspace_id = sc.workspace_id and sp.slack_user_id = scm.slack_user_id
                and sp.match in ('email', 'account')
                and sp.matched_user_id = ${channelMembers.userId})))) as seeing`;

/** A {@link newlySeeingStatement} row as {@link NewlySeeing}, `undefined` for nobody. */
const toNewlySeeing = (
  row:
    | { readonly count: number; readonly key: string; readonly names: ReadonlyArray<string> }
    | undefined,
): NewlySeeing | undefined =>
  row === undefined || row.count === 0
    ? undefined
    : { count: row.count, names: row.names, key: row.key };

/**
 * Who would newly see the private Slack channel of `slackChannelRowId`'s
 * history if it were linked to the Zeke channel `channelId`
 * ({@link newlySeeingStatement}), or `undefined` for nobody. Inside "Link
 * to it"'s transaction, after the channel's and the Slack lock. One
 * statement.
 */
export const newlySeeingOf = (
  db: Transaction | EffectPgDatabase,
  input: { readonly channelId: string; readonly slackChannelRowId: string },
): Effect.Effect<NewlySeeing | undefined, DatabaseError> =>
  db
    .execute<{ count: number; key: string; names: ReadonlyArray<string> }>(
      newlySeeingStatement(sql`${input.channelId}::uuid`, sql`${input.slackChannelRowId}::uuid`),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => toNewlySeeing(result.rows[0])),
    );

/**
 * Adds the facts only owners and admins act on to auto-sync's list: one
 * statement for the held rows' clashing channels, one for who would newly
 * see the private ones' history ({@link newlySeeingStatement}, side by
 * side), one for every synced row's walk ({@link walkAboveBand}, side by
 * side). Anyone else gets the rows as they are.
 */
export const withAutoSyncFacts = <Row extends AutoSyncListRow>(
  member: WorkspaceMember,
  lists: { readonly held: ReadonlyArray<Row>; readonly synced: ReadonlyArray<Row> },
): Effect.Effect<
  { readonly held: ReadonlyArray<Row>; readonly synced: ReadonlyArray<Row> },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role)) {
      return lists;
    }
    const drizzle = drizzleOf(yield* Database);
    const heldIds = lists.held.flatMap((row) =>
      row.autoSync?.state === "held" && row.autoSync.reason === "name-taken" ? [row.id] : [],
    );
    const clashes =
      heldIds.length === 0
        ? []
        : yield* drizzle
            .select({
              rowId: slackChannels.id,
              channelId: channels.id,
              kind: channels.kind,
              visibility: channels.visibility,
              isInChannel: sql<boolean>`${channelMembers.userId} is not null`,
              linked: sql<boolean>`exists (select 1 from ${slackLinks}
                where ${slackLinks.channelId} = ${channels.id} and ${slackLinks.status} = 'active')`,
            })
            .from(slackChannels)
            .innerJoin(
              slackAutoSyncs,
              and(
                eq(slackAutoSyncs.workspaceId, slackChannels.workspaceId),
                eq(slackAutoSyncs.slackChannelId, slackChannels.slackChannelId),
              ),
            )
            .innerJoin(
              channels,
              and(
                eq(channels.id, slackAutoSyncs.heldChannelId),
                eq(channels.workspaceId, slackChannels.workspaceId),
              ),
            )
            .leftJoin(
              channelMembers,
              and(
                eq(channelMembers.channelId, channels.id),
                eq(channelMembers.workspaceId, channels.workspaceId),
                eq(channelMembers.userId, member.userId),
              ),
            )
            .where(
              and(
                eq(slackChannels.workspaceId, member.workspaceId),
                inArray(slackChannels.id, heldIds),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    const linkable = lists.held.flatMap((row) => {
      const clash = clashes.find((entry) => entry.rowId === row.id);
      return clash !== undefined &&
        !clash.linked &&
        canSeeChannel({ role: member.role, ...clash }) &&
        existingLinkRefusal({ slackIsPrivate: row.isPrivate, sameVisibility: true, ...clash }) ===
          null
        ? [{ row, channelId: clash.channelId }]
        : [];
    });
    const privatePairs = linkable.filter((entry) => entry.row.isPrivate);
    const seeing =
      privatePairs.length === 0
        ? []
        : (yield* drizzle
            .execute<{
              row_id: string;
              count: number;
              key: string;
              names: ReadonlyArray<string>;
            }>(
              sql`select pair.row_id, seeing.count, seeing.key, seeing.names
                from unnest(${uuidArray(privatePairs.map((pair) => pair.row.id))},
                  ${uuidArray(privatePairs.map((pair) => pair.channelId))}) as pair(row_id, channel_id)
                cross join lateral (${newlySeeingStatement(sql`pair.channel_id`, sql`pair.row_id`)}) as seeing`,
            )
            .pipe(Effect.mapError(toDatabaseError))).rows;
    const held = lists.held.map((row): Row => {
      const auto = row.autoSync;
      if (auto?.state !== "held" || !linkable.some((entry) => entry.row.id === row.id)) {
        return row;
      }
      const wouldNewlySee = toNewlySeeing(seeing.find((entry) => entry.row_id === row.id));
      return {
        ...row,
        autoSync: {
          ...auto,
          canLink: true,
          ...(wouldNewlySee === undefined ? {} : { wouldNewlySee }),
        },
      };
    });
    const pairs = lists.synced.flatMap((row) =>
      row.link?.channel === null || row.link?.channel === undefined
        ? []
        : [{ channelId: row.link.channel.id, linkId: row.link.id }],
    );
    const walks =
      pairs.length === 0
        ? []
        : (yield* drizzle
            .execute<{ channel_id: string; zeke: number; walked: number }>(
              sql`select pair.channel_id, walk.zeke, walk.walked
                from unnest(${uuidArray(pairs.map((pair) => pair.channelId))},
                  ${uuidArray(pairs.map((pair) => pair.linkId))}) as pair(channel_id, link_id)
                cross join lateral (${walkAboveBand(sql`pair.channel_id`, sql`pair.link_id`)}) as walk`,
            )
            .pipe(Effect.mapError(toDatabaseError))).rows;
    const synced = lists.synced.map((row): Row => {
      const auto = row.autoSync;
      const walk = walks.find((entry) => entry.channel_id === row.link?.channel?.id);
      return auto?.state === "synced" && walk !== undefined && !writtenOrUnknown(walk)
        ? { ...row, autoSync: { ...auto, canUndo: true } }
        : row;
    });
    return { held, synced };
  });

/**
 * After a message was sent from Zeke in a channel synced with Slack (the
 * route knows it from the send's Slack job): whether the channel is one
 * auto-sync made, its link still the one auto-sync made, and the send one
 * of its first two messages written from Zeke ({@link walkAboveBand}): it
 * just ended Undo, which the tab shows (`canUndo`), so the workspace hears
 * `SlackChanged`. Two writes at once can each find the other: the second
 * tells too. One statement through `slack_auto_syncs_channel_idx`, which
 * walks only for such a channel.
 */
export const endsAutoSyncUndo = (
  access: ChannelAccess,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const result = yield* drizzleOf(yield* Database)
      .execute<{ zeke: number; walked: number }>(
        sql`select walk.zeke, walk.walked
          from ${slackAutoSyncs}
          join ${slackLinks} on ${slackLinks.id} = ${slackAutoSyncs.linkId}
            and ${slackLinks.status} = 'active'
            and ${slackLinks.channelId} = ${slackAutoSyncs.channelId}
          cross join lateral (${walkAboveBand(sql`${slackAutoSyncs.channelId}`, sql`${slackAutoSyncs.linkId}`)}) as walk
          where ${slackAutoSyncs.channelId} = ${access.channelId}::uuid
            and ${slackAutoSyncs.workspaceId} = ${access.workspaceId}::uuid
            and ${slackAutoSyncs.state} = 'synced'`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const walk = result.rows[0];
    return (
      walk !== undefined && walk.zeke >= 1 && walk.zeke <= 2 && walk.walked <= slackAutoSyncUndoWalk
    );
  }).pipe(Effect.withSpan("endsAutoSyncUndo"));
