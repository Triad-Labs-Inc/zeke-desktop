import { channelNameFromSlack } from "@zeke/shared/channelNames";
import { slackAutoSyncUndoWalk } from "@zeke/shared/slackAutoSync";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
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
} from "./schema.ts";
import type { WorkspaceMember } from "./workspaces.ts";

/**
 * What the Channels tab says of auto-sync on a row (`slackAutoSync.ts`
 * says the rules), and the two facts that cost a statement each, worked
 * out only for owners and admins, who may act on them:
 *
 * - a held row (its name is taken in Zeke): the Zeke channel's `name`,
 *   and `canLink` when "Link to it" may work for the person asking: the
 *   channel of that name is a named channel they can see, of the same
 *   visibility as the Slack channel, in no active link;
 * - a row auto-sync linked, while that link is still its active one:
 *   `canUndo` while no message after the link was written from Zeke
 *   ({@link zekeWriteSeen}).
 *
 * Its own module, which imports neither `slackChannels.ts` nor
 * `slackAutoSync.ts`, so both use it.
 */

export type SlackAutoSyncRowState =
  | {
      readonly state: "held";
      readonly reason: "name-taken";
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
    'state', a.state,
    'at', floor(extract(epoch from a.updated_at) * 1000),
    'linkId', a.link_id)
  from ${slackAutoSyncs} as a
  where a.workspace_id = ${slackChannels.workspaceId}
    and a.slack_channel_id = ${slackChannels.slackChannelId})`;

interface StoredAutoSync {
  readonly state: string;
  readonly at: number;
  readonly linkId: string | null;
}

const isStoredAutoSync = (value: unknown): value is StoredAutoSync =>
  typeof value === "object" &&
  value !== null &&
  "state" in value &&
  typeof value.state === "string" &&
  "at" in value &&
  typeof value.at === "number" &&
  "linkId" in value &&
  (value.linkId === null || typeof value.linkId === "string");

/**
 * A row's auto-sync state as the tab shows it, before the facts of
 * {@link withAutoSyncFacts}: held, or synced while `activeLinkId` (the
 * row's active link) is the one auto-sync made; else nothing.
 */
export const autoSyncStateOf = (
  stored: unknown,
  row: { readonly name: string; readonly activeLinkId: string | null },
): SlackAutoSyncRowState | undefined => {
  if (!isStoredAutoSync(stored)) {
    return undefined;
  }
  const at = new Date(stored.at).toISOString();
  if (stored.state === "held") {
    return { state: "held", reason: "name-taken", name: channelNameFromSlack(row.name), at };
  }
  if (
    stored.state === "synced" &&
    row.activeLinkId !== null &&
    stored.linkId === row.activeLinkId
  ) {
    return { state: "synced", at };
  }
  return undefined;
};

/**
 * Whether a message after the link `linkId` made in `channelId` was
 * written from Zeke, or Zeke cannot say: looks through at most
 * {@link slackAutoSyncUndoWalk} messages above the link's band (the
 * history copied from Slack is below it), by the channel's sequence key.
 * Written from Zeke is a row with no Slack author that the copy did not
 * write: a message someone sent in Zeke (deleted ones too), the Zeke Sync
 * bot's posts among them. A message from Slack whose Slack person Zeke
 * forgot since counts too, which only ever keeps a channel. One
 * statement.
 */
export const zekeWriteSeen = (
  db: Transaction | EffectPgDatabase,
  input: { readonly channelId: string; readonly linkId: string },
): Effect.Effect<boolean, DatabaseError> =>
  db
    .execute<{ zeke: number; walked: number }>(
      sql`select count(*) filter (where m.slack_author_id is null and not m.copied_from_slack)::int as zeke,
          count(*)::int as walked
        from (select ${messages.slackAuthorId} as slack_author_id,
            ${messages.copiedFromSlack} as copied_from_slack
          from ${messages}
          where ${messages.channelId} = ${input.channelId}
            and ${messages.sequence} > coalesce((select min(${slackHistoryCopies.top})
              from ${slackHistoryCopies} where ${slackHistoryCopies.linkId} = ${input.linkId}), 0)
          order by ${messages.sequence}
          limit ${slackAutoSyncUndoWalk + 1}) as m`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => {
        const row = result.rows[0];
        return row === undefined || row.zeke > 0 || row.walked > slackAutoSyncUndoWalk;
      }),
    );

/**
 * Adds the facts only owners and admins act on to the rows' auto-sync
 * states: one statement for the held rows' taken names, and one walk
 * ({@link zekeWriteSeen}) per synced row. Anyone else gets the states
 * as they are.
 */
export const withAutoSyncFacts = <
  Row extends {
    readonly isPrivate: boolean;
    readonly link: { readonly id: string; readonly channel: { readonly id: string } | null } | null;
    readonly autoSync?: SlackAutoSyncRowState;
  },
>(
  member: WorkspaceMember,
  rows: ReadonlyArray<Row>,
): Effect.Effect<ReadonlyArray<Row>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role) || rows.every((row) => row.autoSync === undefined)) {
      return rows;
    }
    const drizzle = drizzleOf(yield* Database);
    const heldNames = rows.flatMap((row) =>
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
              inChannel: sql<boolean>`${channelMembers.userId} is not null`,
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
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const auto = row.autoSync;
        if (auto === undefined) {
          return row;
        }
        if (auto.state === "held") {
          const channel = taken.find((entry) => entry.name === auto.name);
          const canLink =
            channel !== undefined &&
            channel.kind === "channel" &&
            !channel.linked &&
            (channel.visibility === "private") === row.isPrivate &&
            (channel.visibility === "public" || channel.inChannel);
          return canLink ? { ...row, autoSync: { ...auto, canLink: true as const } } : row;
        }
        const channelId = row.link?.channel?.id;
        if (row.link === null || channelId === undefined) {
          return row;
        }
        const written = yield* zekeWriteSeen(drizzle, { channelId, linkId: row.link.id });
        return written ? row : { ...row, autoSync: { ...auto, canUndo: true as const } };
      }),
    );
  });
