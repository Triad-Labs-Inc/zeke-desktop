import { channelNameFromSlack } from "@zeke/shared/channelNames";
import {
  type SlackAutoSyncHeldReason,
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
} from "./Database.ts";
import {
  channelMembers,
  channels,
  messages,
  slackAutoSyncs,
  slackChannels,
  slackHistoryCopies,
  slackLinks,
  slackWorkspaces,
} from "./schema.ts";
import { existingLinkRefusal } from "./slackLinkRules.ts";
import type { WorkspaceMember } from "./workspaces.ts";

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
    }
  | {
      readonly state: "synced";
      /** When auto-sync linked it, ISO 8601. */
      readonly at: string;
      readonly canUndo?: true;
    };

/**
 * The row's auto-sync row as JSON (its state, when it last changed in
 * epoch milliseconds, and its link), or `null` for none: one read of
 * `slack_auto_syncs_slack_channel_key` per row of `slack_channels`.
 */
export const autoSyncOfRow = sql<unknown>`(select json_build_object(
    'state', ${slackAutoSyncs.state},
    'at', floor(extract(epoch from ${slackAutoSyncs.updatedAt}) * 1000),
    'linkId', ${slackAutoSyncs.linkId})
  from ${slackAutoSyncs}
  where ${slackAutoSyncs.workspaceId} = ${slackChannels.workspaceId}
    and ${slackAutoSyncs.slackChannelId} = ${slackChannels.slackChannelId})`;

/** What {@link autoSyncOfRow} holds: a row that does not match is a defect. */
const StoredAutoSync = Schema.NullOr(
  Schema.Struct({
    state: Schema.Literals(slackAutoSyncStates),
    at: Schema.Finite,
    linkId: Schema.NullOr(Schema.String),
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
  if (decoded.state === "held") {
    return { state: "held", reason: "name-taken", name: channelNameFromSlack(row.name), at };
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
  readonly isPrivate: boolean;
  readonly link: { readonly id: string; readonly channel: { readonly id: string } | null } | null;
  readonly autoSync?: SlackAutoSyncRowState;
}

/**
 * Adds the facts only owners and admins act on to auto-sync's list: one
 * statement for the held rows' taken names, one for every synced row's
 * walk ({@link walkAboveBand}, side by side). Anyone else gets the rows
 * as they are.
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
    const heldNames = lists.held.flatMap((row) =>
      row.autoSync?.state === "held" ? [row.autoSync.name] : [],
    );
    const taken =
      heldNames.length === 0
        ? []
        : yield* drizzle
            .select({
              name: channels.name,
              kind: channels.kind,
              visibility: channels.visibility,
              isInChannel: sql<boolean>`${channelMembers.userId} is not null`,
              linked: sql<boolean>`exists (select 1 from ${slackLinks}
                where ${slackLinks.channelId} = ${channels.id} and ${slackLinks.status} = 'active')`,
            })
            .from(channels)
            .leftJoin(
              channelMembers,
              and(
                eq(channelMembers.channelId, channels.id),
                eq(channelMembers.workspaceId, channels.workspaceId),
                eq(channelMembers.userId, member.userId),
              ),
            )
            .where(
              and(eq(channels.workspaceId, member.workspaceId), inArray(channels.name, heldNames)),
            )
            .pipe(Effect.mapError(toDatabaseError));
    const held = lists.held.map((row): Row => {
      const auto = row.autoSync;
      const channel = taken.find((entry) => auto?.state === "held" && entry.name === auto.name);
      const canLink =
        auto?.state === "held" &&
        channel !== undefined &&
        !channel.linked &&
        canSeeChannel({ role: member.role, ...channel }) &&
        existingLinkRefusal({ slackIsPrivate: row.isPrivate, sameVisibility: true, ...channel }) ===
          null;
      return canLink ? { ...row, autoSync: { ...auto, canLink: true } } : row;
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
