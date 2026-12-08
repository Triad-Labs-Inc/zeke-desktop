import { channelNameFromSlack, channelNameMaxLength } from "@zeke/shared/channelNames";
import { grantsDmSync } from "@zeke/shared/slackDms";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { alias } from "drizzle-orm/pg-core";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  type ChannelAccess,
  ChannelArchived,
  ChannelNameInUse,
  findChannelAccess,
  lockChannel,
  NoChannelAccess,
} from "../channels.ts";
import {
  channelMembers,
  channels,
  type ChannelVisibility,
  isNamedSlackChannel,
  isSlackDmChannel,
  slackAccounts,
  slackChannelMembers,
  slackChannelReads,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackPeople,
  slackWorkspaces,
  workspaceMembers,
} from "../schema.ts";
import {
  reserveSlackHistory,
  resumeSlackHistoryCopies,
  stampRepliesUntil,
  stopSlackHistoryCopies,
} from "../historyBand.ts";
import { findSlackChannelRow, isSlackIdShape } from "./slackChannels.ts";
import { isSlackTsAfter } from "./slackMessages.ts";
import { existingLinkRefusal } from "./slackLinkRules.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  activeMember,
  lockActor,
  lockMemberRows,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../workspaces.ts";

/**
 * Links between Slack channels and Zeke channels (`slack_links`).
 *
 * - Only an owner or admin (`canManageSlack`) links or unlinks, by the
 *   role locked inside the write.
 * - A Slack channel links to a new Zeke channel, created with the link,
 *   or to one that exists: a named channel (never a conversation) the
 *   person can see, "general" included. A private Slack channel links
 *   only to a private Zeke channel; a public one to either.
 * - A Zeke channel and a Slack channel are each in one active link at
 *   most. Linking the same two again makes their row active again, so it
 *   keeps `last_seen_ts`, for the history layer to copy what was missed.
 * - A private Slack channel is linked only by someone whose own connected
 *   Slack account is in it in Slack, owners and admins alike: its name
 *   and messages are only for the people in it (`slackChannels.ts` lists
 *   it for them alone). For anyone else it is {@link SlackChannelMissing},
 *   the answer for a channel that does not exist, so a refusal never says
 *   that a private channel is there; one who sees it only because it is
 *   linked to a private Zeke channel they are in gets {@link SlackLinkTaken}.
 * - Unlinking keeps the Zeke channel and its messages: it becomes a
 *   normal channel. Disconnecting the workspace, by an admin or by Slack,
 *   unlinks every channel (`unlinkAllSlackLinks`). A Slack channel made
 *   private while linked to a public channel is unlinked too, with its
 *   reason (`unlinkNowPrivateLinks` in `slackChannels.ts`); linking that
 *   Slack channel again forgets the reason.
 * - The boundary between history and live messages (`boundary_ts`, the
 *   Slack channel's newest `ts`) is read after the link commits, never
 *   before: a message posted between that read and the commit would
 *   belong to neither. The link commits with none; the server then reads
 *   it and saves it once ({@link saveSlackLinkBoundary}, only while still
 *   none). A read that fails marks the link
 *   ({@link markSlackLinkBoundaryFailed}), which then needs attention, and
 *   the hourly sweep reads it again ({@link listSlackLinksToRead}). An
 *   empty channel's boundary is `0.000000`. Each activation of a row has
 *   its own `activation`, which both steps name, so a read that started
 *   before an unlink is never saved on the same pair linked again: the
 *   messages between the two would be lost. The message layer holds the
 *   live events of a link with no boundary, and a message with
 *   `ts <= boundary` is history's, one after it live's.
 * - Thread replies and the boundary (the contract for the message and
 *   history layers): `conversations.history` answers top-level messages
 *   only, so a reply posted after the newest top-level message but before
 *   the link would be neither history nor live by its own `ts`. A reply's
 *   own `ts` is never compared with the boundary; its parent's is. The
 *   history copy takes every reply of every thread it copies, whatever
 *   the reply's time (those after the boundary above its band);
 *   a live reply whose parent is not in Zeke yet is held (or its parent
 *   fetched), never dropped, unless its parent is older than any history
 *   copy reaches.
 * - Reading the boundary honours Slack's `Retry-After` for the whole
 *   workspace ({@link pauseSlackLinkBoundaryReads}): no boundary read of
 *   it, the link's or the sweep's, until it is over.
 *
 * Lock order: the one list in the header of `slackConnections.ts`. A
 * link takes member rows, then (to an existing channel) its channel row
 * through `lockChannel`, then the workspace's Slack lock, then the
 * `slack_workspaces` row shared, then its `slack_links` row (whose insert
 * takes a share lock on its `slack_channels` row). A new channel's row is
 * its own, so nobody else waits for it. An unlink takes the member row,
 * the Slack lock and the link. A disconnect, by an admin or by Slack,
 * unlinks after the workspace's row and its accounts.
 *
 * Exceptions to design decision 1, each acting only on our own rows:
 * {@link findLinkedChannel} builds a {@link LinkedChannel} for a signed
 * Slack event, whose ids are only lookup keys, and only from an active
 * link of a workspace connected to that event's Slack team. It is the
 * only way to get one, as `findChannelAccess` is for a `ChannelAccess`;
 * the message layer writes a linked channel's messages with it. The
 * boundary's steps ({@link findSlackLinkToRead},
 * {@link listSlackLinksToRead}, {@link saveSlackLinkBoundary},
 * {@link markSlackLinkBoundaryFailed}) act for nobody, on an active link
 * of a connected workspace whose boundary is not read yet, by ids read
 * from our rows; they answer ids only. Each is one statement on the
 * `slack_links` row alone (and reads), so it takes no other lock.
 */

/** The Slack channel is not one this workspace can link now: unknown, deleted, archived or gone. */
export class SlackChannelMissing extends Schema.TaggedError<
  SlackChannelMissing,
  { readonly brand: unique symbol }
>()("SlackChannelMissing", {}) {}

/** That Slack channel, or that Zeke channel, is in another active link. */
export class SlackLinkTaken extends Schema.TaggedError<
  SlackLinkTaken,
  { readonly brand: unique symbol }
>()("SlackLinkTaken", {}) {}

/** A private Slack channel links only to a private Zeke channel. */
export class SlackLinkNotPrivate extends Schema.TaggedError<
  SlackLinkNotPrivate,
  { readonly brand: unique symbol }
>()("SlackLinkNotPrivate", {}) {}

/** A public Slack channel links only to a public Zeke channel (auto-sync's "Link to it"). */
export class SlackLinkNotPublic extends Schema.TaggedError<
  SlackLinkNotPublic,
  { readonly brand: unique symbol }
>()("SlackLinkNotPublic", {}) {}

/** No such active link in this workspace. */
export class SlackLinkMissing extends Schema.TaggedError<
  SlackLinkMissing,
  { readonly brand: unique symbol }
>()("SlackLinkMissing", {}) {}

/**
 * Proof that a Slack channel is linked now: an active `slack_links` row of
 * a Zeke workspace connected to the Slack team the event came from. Only
 * {@link findLinkedChannel} builds one, and the class is not exported, so
 * nothing else can stand in for it.
 */
class LinkedChannel {
  declare private readonly brand: never;

  readonly workspaceId: string;
  readonly channelId: string;
  readonly linkId: string;
  readonly teamId: string;
  readonly slackChannelId: string;
  /**
   * The newest Slack `ts` when it was linked (`0.000000` for an empty
   * channel), or `null` while it is not read yet: the message layer holds
   * the link's live events until it is.
   */
  readonly boundaryTs: string | null;
  readonly lastSeenTs: string | null;
  /**
   * The Zeke channel's visibility now. A message Slack delivers as a
   * private channel's (`message.groups`) for a link whose Zeke channel is
   * public must turn the link off (`applySlackChannelEvent` with
   * `madePrivate`), never be copied: anyone may join a public channel.
   */
  readonly channelVisibility: ChannelVisibility;
  /**
   * Whether Zeke last read the Slack channel as private. With a public
   * Zeke channel that pair must never receive a message (the link is
   * turned off instead, as `channelMadePrivate` does): every write checks
   * it again under its locks (`slackMessages.ts`).
   */
  readonly slackChannelPrivate: boolean;
  /** Whether the linked Slack conversation is a direct message (`im` or `mpim`). */
  readonly isDm: boolean;
  /**
   * The workspace's Zeke Sync bot, as Slack names it (its bot id, its bot
   * user, its app), kept from its approval even once its token went, or
   * `null` for none: a message Slack sends with any of them is the bot's
   * own post (Zeke's), never a new message.
   */
  readonly zekeSyncBot: ZekeSyncBotIds | null;

  constructor(fields: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly linkId: string;
    readonly teamId: string;
    readonly slackChannelId: string;
    readonly boundaryTs: string | null;
    readonly lastSeenTs: string | null;
    readonly channelVisibility: ChannelVisibility;
    readonly slackChannelPrivate: boolean;
    readonly isDm: boolean;
    readonly botId: string | null;
    readonly botUserId: string | null;
    readonly appId: string | null;
  }) {
    this.workspaceId = fields.workspaceId;
    this.channelId = fields.channelId;
    this.linkId = fields.linkId;
    this.teamId = fields.teamId;
    this.slackChannelId = fields.slackChannelId;
    this.boundaryTs = fields.boundaryTs;
    this.lastSeenTs = fields.lastSeenTs;
    this.channelVisibility = fields.channelVisibility;
    this.slackChannelPrivate = fields.slackChannelPrivate;
    this.isDm = fields.isDm;
    this.zekeSyncBot =
      fields.botId === null && fields.botUserId === null && fields.appId === null
        ? null
        : { botId: fields.botId, botUserId: fields.botUserId, appId: fields.appId };
    Object.freeze(this);
  }
}

export type { LinkedChannel };

/** How Slack names the workspace's Zeke Sync bot: any may be missing. */
export interface ZekeSyncBotIds {
  readonly botId: string | null;
  readonly botUserId: string | null;
  readonly appId: string | null;
}

/** A Slack `ts`: seconds, a dot and a fraction. Anything else is never stored. */
const slackTsPattern = /^\d{1,12}\.\d{1,9}$/;

/** Where a linked Slack channel's messages appear in Zeke. */
export type SlackLinkTarget =
  { readonly kind: "new" } | { readonly kind: "existing"; readonly channelId: string };

/** What a link did, for the server to tell the rooms. */
export interface SlackLinkMade {
  readonly linkId: string;
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
  /** Whether the Zeke channel was created with the link. */
  readonly created: boolean;
  /** Who was put in the new channel, its creator included; none for an existing one. */
  readonly addedUserIds: ReadonlyArray<string>;
  /**
   * The history copies to queue (`historyBand.ts`): the one the link
   * started, unless its band does not fit, and, for a pair linked again,
   * its earlier copies that the unlink stopped, which go on.
   */
  readonly historyCopyIds: ReadonlyArray<string>;
  /**
   * For a link to an existing channel, the line it wrote at its place by
   * time (`reserveSlackHistory`): its sequence and position, for the
   * rooms' notice. `null` for a channel made with the link, or a band that
   * did not fit.
   */
  readonly line: { readonly sequence: number; readonly position: number } | null;
}

/** The names a new channel tries, in order: the name, then `name-2` to `name-20`. */
export const candidateNames = (base: string) => [
  base,
  ...Array.from({ length: 19 }, (_, index) => {
    const suffix = `-${index + 2}`;
    return `${base.slice(0, channelNameMaxLength - suffix.length)}${suffix}`;
  }),
];

/**
 * Inside the link's transaction, after the Slack lock: the Slack channel
 * as it is now (of the connected team, not deleted, archived or gone),
 * with the `slack_workspaces` row held shared, so an uninstall that
 * disconnects the workspace waits for this write and then unlinks it. A
 * private one only for someone whose own connected account is in it;
 * for anyone else it is {@link SlackChannelMissing}, as if it did not
 * exist, or {@link SlackLinkTaken} for one they see because it is linked
 * to a private Zeke channel they are in. Those reads take no lock, and
 * the Slack lock keeps an event from changing the membership meanwhile.
 */
const lockedSlackChannel = (
  tx: Transaction,
  workspaceId: string,
  slackChannelRowId: string,
  actorUserId: string,
) =>
  Effect.gen(function* () {
    const [workspace] = yield* tx
      .select({ teamId: slackWorkspaces.slackTeamId })
      .from(slackWorkspaces)
      .where(
        and(eq(slackWorkspaces.workspaceId, workspaceId), eq(slackWorkspaces.status, "connected")),
      )
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    if (workspace === undefined) {
      return yield* new SlackChannelMissing();
    }
    const [channel] = yield* tx
      .select({
        slackChannelId: slackChannels.slackChannelId,
        name: slackChannels.name,
        isPrivate: slackChannels.isPrivate,
      })
      .from(slackChannels)
      .where(
        and(
          eq(slackChannels.id, slackChannelRowId),
          eq(slackChannels.workspaceId, workspaceId),
          eq(slackChannels.slackTeamId, workspace.teamId),
          isNamedSlackChannel,
          eq(slackChannels.gone, false),
          eq(slackChannels.isDeleted, false),
          eq(slackChannels.isArchived, false),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (channel === undefined) {
      return yield* new SlackChannelMissing();
    }
    if (channel.isPrivate) {
      // Only someone in it in Slack, through their own connected account.
      const [own] = yield* tx
        .select({ slackUserId: slackChannelMembers.slackUserId })
        .from(slackAccounts)
        .innerJoin(
          slackChannelMembers,
          and(
            eq(slackChannelMembers.workspaceId, slackAccounts.workspaceId),
            eq(slackChannelMembers.slackChannelId, channel.slackChannelId),
            eq(slackChannelMembers.slackUserId, slackAccounts.slackUserId),
          ),
        )
        .where(
          and(
            eq(slackAccounts.workspaceId, workspaceId),
            eq(slackAccounts.userId, actorUserId),
            eq(slackAccounts.status, "connected"),
            eq(slackAccounts.slackTeamId, workspace.teamId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      if (own === undefined) {
        // Seen only through a link to a private Zeke channel they are in?
        const [linked] = yield* tx
          .select({ id: slackLinks.id })
          .from(slackLinks)
          .innerJoin(
            channels,
            and(
              eq(channels.id, slackLinks.channelId),
              eq(channels.workspaceId, slackLinks.workspaceId),
              eq(channels.visibility, "private"),
            ),
          )
          .innerJoin(
            channelMembers,
            and(
              eq(channelMembers.channelId, channels.id),
              eq(channelMembers.workspaceId, channels.workspaceId),
              eq(channelMembers.userId, actorUserId),
            ),
          )
          .where(
            and(
              eq(slackLinks.workspaceId, workspaceId),
              eq(slackLinks.slackChannelId, channel.slackChannelId),
              eq(slackLinks.status, "active"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return yield* linked === undefined ? new SlackChannelMissing() : new SlackLinkTaken();
      }
    }
    return channel;
  });

/**
 * Inside the link's transaction, after the channel row's lock: the link
 * row for the pair, made active (a new row, or the pair's earlier one,
 * which keeps `last_seen_ts`), after checking that neither side is in
 * another active link; then the history copy's band (`historyBand.ts`).
 * A new link copies everything up to its boundary; the same pair linked
 * again copies what came after the later of its earlier boundary and
 * `last_seen_ts`, what was missed meanwhile, and an earlier copy the
 * unlink stopped goes on in its own band (`resumeSlackHistoryCopies`; one
 * that never started hands the new copy where it would have started).
 * Answers the link and the copies to queue.
 */
export const activateLink = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly slackChannelId: string;
    /** Who linked it, or `null` for auto-sync (`slackAutoSync.ts`). */
    readonly linkedBy: string | null;
    /**
     * For a link to an existing channel, or one auto-sync made: the Slack
     * channel's name, for the link's line, and whether auto-sync made it.
     */
    readonly line: { readonly slackChannelName: string; readonly automatic?: boolean } | null;
  },
) =>
  Effect.gen(function* () {
    const earlier = yield* earlierLinkOf(tx, input);
    const linkId = yield* activateLinkRow(tx, input);
    const resumed = yield* resumeSlackHistoryCopies(tx, linkId);
    const fromTs =
      resumed.fromTs !== undefined
        ? resumed.fromTs
        : earlier === undefined
          ? null
          : laterTs(earlier.boundaryTs, earlier.lastSeenTs);
    // A pair linked before with an empty Slack channel copies everything now.
    const reserved = yield* reserveSlackHistory(
      tx,
      { workspaceId: input.workspaceId, channelId: input.channelId, userId: "" },
      { linkId, fromTs, line: input.line },
    );
    const historyCopyIds = [...resumed.resumedIds, ...(reserved === null ? [] : [reserved.copyId])];
    // The link's last statement (every caller commits right after): where
    // the copies' replies stop is read as close to the commit as can be.
    yield* stampRepliesUntil(tx, historyCopyIds);
    return { linkId, historyCopyIds, line: reserved?.line ?? null };
  });

/** The later of two Slack `ts`es, either of which may be missing. */
const laterTs = (a: string | null, b: string | null) => {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return isSlackTsAfter(b, a) ? b : a;
};

/** The pair's earlier boundary and last `ts` seen, read before {@link activateLinkRow} writes over them. */
const earlierLinkOf = (
  tx: Transaction,
  input: { readonly channelId: string; readonly slackChannelId: string },
) =>
  tx
    .select({ boundaryTs: slackLinks.boundaryTs, lastSeenTs: slackLinks.lastSeenTs })
    .from(slackLinks)
    .where(
      and(
        eq(slackLinks.channelId, input.channelId),
        eq(slackLinks.slackChannelId, input.slackChannelId),
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows[0]),
    );

const activateLinkRow = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly slackChannelId: string;
    readonly linkedBy: string | null;
  },
) =>
  Effect.gen(function* () {
    const [taken] = yield* tx
      .select({ id: slackLinks.id })
      .from(slackLinks)
      .where(
        and(
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.status, "active"),
          sql`(${slackLinks.channelId} = ${input.channelId}::uuid or ${slackLinks.slackChannelId} = ${input.slackChannelId})`,
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (taken !== undefined) {
      return yield* new SlackLinkTaken();
    }
    const [link] = yield* tx
      .insert(slackLinks)
      .values({
        workspaceId: input.workspaceId,
        channelId: input.channelId,
        slackChannelId: input.slackChannelId,
        status: "active",
        linkedBy: input.linkedBy,
        linkedAt: sql`now()`,
        boundaryTs: null,
        boundaryFailedAt: null,
      })
      .onConflictDoUpdate({
        target: [slackLinks.channelId, slackLinks.slackChannelId],
        set: {
          status: "active",
          linkedBy: input.linkedBy,
          linkedAt: sql`now()`,
          unlinkedAt: null,
          unlinkedReason: null,
          // A read of the earlier activation's boundary can no longer save.
          activation: sql`gen_random_uuid()`,
          // Read again after the commit: what was missed is copied up to it.
          boundaryTs: null,
          boundaryFailedAt: null,
          // The Zeke Sync bot is tried again for the new activation.
          botJoinTriedAt: null,
          botJoinFailure: null,
        },
      })
      .returning({ id: slackLinks.id })
      .pipe(
        Effect.mapError(toDatabaseError),
        Effect.catchIf(
          (error) =>
            isUniqueViolation(error, "slack_links_active_channel_idx") ||
            isUniqueViolation(error, "slack_links_active_slack_channel_idx"),
          () => Effect.fail(new SlackLinkTaken()),
        ),
      );
    if (link === undefined) {
      return yield* Effect.die(new Error("Linking a Slack channel returned no row."));
    }
    // Linked again: why Zeke turned its other links off no longer applies.
    yield* tx
      .update(slackLinks)
      .set({ unlinkedReason: null })
      .where(
        and(
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.slackChannelId, input.slackChannelId),
          sql`${slackLinks.unlinkedReason} is not null`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return link.id;
  });

/**
 * The members of the workspace to put in a new channel for the Slack
 * channel: everyone active, but guests, whose connected Slack account is
 * in it in Slack. Read twice: before the write locks their member rows
 * (which come before the Slack lock in the lock order), and again under
 * the Slack lock, so someone who left the Slack channel in between is
 * never added.
 */
const connectedMembersIn = (tx: Transaction, workspaceId: string, slackChannelRowId: string) =>
  tx
    .select({ userId: slackAccounts.userId })
    .from(slackChannels)
    .innerJoin(
      slackChannelMembers,
      and(
        eq(slackChannelMembers.workspaceId, slackChannels.workspaceId),
        eq(slackChannelMembers.slackChannelId, slackChannels.slackChannelId),
      ),
    )
    .innerJoin(
      slackAccounts,
      and(
        eq(slackAccounts.workspaceId, slackChannelMembers.workspaceId),
        eq(slackAccounts.slackUserId, slackChannelMembers.slackUserId),
        eq(slackAccounts.status, "connected"),
        eq(slackAccounts.slackTeamId, slackChannels.slackTeamId),
      ),
    )
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, slackAccounts.workspaceId),
        eq(workspaceMembers.userId, slackAccounts.userId),
        ne(workspaceMembers.role, "guest"),
        activeMember,
      ),
    )
    .where(and(eq(slackChannels.id, slackChannelRowId), eq(slackChannels.workspaceId, workspaceId)))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.userId)),
    );

/**
 * Links the workspace's Slack channel `slackChannelRowId` (the Channels
 * tab's row) to a Zeke channel, in one transaction: an owner or admin
 * only, and for a private Slack channel only one whose own connected
 * Slack account is in it (`lockedSlackChannel`). The link commits with no boundary; the server
 * reads it next ({@link saveSlackLinkBoundary}).
 *
 * - `new`: a channel named after the Slack one (the first free name of
 *   `name`, `name-2` … `name-20`), private when the Slack channel is,
 *   with the person linking in it and every active member but guests
 *   whose connected Slack account is in the Slack channel. Others join a
 *   public one from Browse, or are added, as for any channel.
 * - `existing`: a named channel the person can see ({@link NoChannelAccess}
 *   otherwise, a conversation included), private if the Slack channel is
 *   ({@link SlackLinkNotPrivate}).
 *
 * {@link SlackChannelMissing} for a Slack channel not linkable now, the
 * workspace not connected, or a private one the person is not in,
 * {@link SlackLinkTaken} when either side
 * is in another active link, {@link ChannelNameInUse} when every name was
 * taken, or a channel of that name appeared meanwhile.
 */
export const linkSlackChannel = (
  member: WorkspaceMember,
  input: {
    readonly slackChannelRowId: string;
    readonly target: SlackLinkTarget;
  },
): Effect.Effect<
  SlackLinkMade,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | NoChannelAccess
  | SlackChannelMissing
  | SlackLinkTaken
  | SlackLinkNotPrivate
  | SlackLinkNotPublic
  | ChannelArchived
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.slackChannelRowId)) {
      return yield* new SlackChannelMissing();
    }
    const { target } = input;
    if (target.kind === "existing") {
      const access = yield* findChannelAccess(member, target.channelId);
      return yield* linkExisting(member, access, input.slackChannelRowId);
    }
    return yield* linkNew(member, input.slackChannelRowId);
  }).pipe(Effect.withSpan("linkSlackChannel"));

/**
 * Inside a link to an existing channel's transaction: the channel row
 * locked with the member's (`lockChannel`), an owner's or admin's role
 * checked locked, the channel not archived ({@link ChannelArchived}),
 * then the Slack lock and the Slack channel as it is now
 * (`lockedSlackChannel`), and the one rule of a link to an existing
 * channel ({@link existingLinkRefusal}; `sameVisibility` for auto-sync's
 * "Link to it"), each refusal its error here. Answers what the link needs.
 */
export const lockForExistingLink = (
  tx: Transaction,
  member: WorkspaceMember,
  access: ChannelAccess,
  slackChannelRowId: string,
  options: { readonly sameVisibility: boolean },
) =>
  Effect.gen(function* () {
    const { actor, channel } = yield* lockChannel(tx, access, []);
    if (!canManageSlack(actor.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    // Read-only while archived: Slack's messages would land in it.
    if (channel.isArchived) {
      return yield* new ChannelArchived();
    }
    yield* lockSlackOf(tx, member.workspaceId);
    const slackChannel = yield* lockedSlackChannel(
      tx,
      member.workspaceId,
      slackChannelRowId,
      actor.userId,
    );
    switch (
      existingLinkRefusal({
        slackIsPrivate: slackChannel.isPrivate,
        kind: channel.kind,
        visibility: channel.visibility,
        sameVisibility: options.sameVisibility,
      })
    ) {
      case "not-channel":
        return yield* new NoChannelAccess();
      case "not-private":
        return yield* new SlackLinkNotPrivate();
      case "not-public":
        return yield* new SlackLinkNotPublic();
      case null:
        break;
    }
    return { actorUserId: actor.userId, visibility: channel.visibility, slackChannel };
  });

/**
 * Inside the same transaction, after {@link lockForExistingLink}: the
 * link, whose line shows where, by time, the copied history ends and the
 * link begins (the channel has messages of its own).
 */
export const linkToExisting = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly visibility: ChannelVisibility;
    readonly slackChannel: { readonly slackChannelId: string; readonly name: string };
    readonly linkedBy: string;
  },
) =>
  Effect.gen(function* () {
    const { linkId, historyCopyIds, line } = yield* activateLink(tx, {
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      slackChannelId: input.slackChannel.slackChannelId,
      linkedBy: input.linkedBy,
      line: { slackChannelName: input.slackChannel.name },
    });
    return {
      linkId,
      channelId: input.channelId,
      visibility: input.visibility,
      created: false,
      addedUserIds: [],
      historyCopyIds,
      line,
    } satisfies SlackLinkMade;
  });

const linkExisting = (member: WorkspaceMember, access: ChannelAccess, slackChannelRowId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockForExistingLink(tx, member, access, slackChannelRowId, {
          sameVisibility: false,
        });
        return yield* linkToExisting(tx, {
          workspaceId: member.workspaceId,
          channelId: access.channelId,
          visibility: locked.visibility,
          slackChannel: locked.slackChannel,
          linkedBy: locked.actorUserId,
        });
      }),
    );
  });

/**
 * Inside a link to a new channel's transaction: the member rows of the
 * person linking and of the people a link by hand puts in it (read before
 * the lock, {@link connectedMembersIn}), an owner's or admin's role
 * checked locked, the Slack lock, the Slack channel as it is now, and,
 * read again under the Slack lock, who of them is still in it. Answers the
 * people a link by hand puts in the new channel: the person linking, and
 * every active member but guests whose own connected account is in it.
 */
export const lockForNewLink = (
  tx: Transaction,
  member: WorkspaceMember,
  slackChannelRowId: string,
) =>
  Effect.gen(function* () {
    const others = yield* connectedMembersIn(tx, member.workspaceId, slackChannelRowId);
    const locked = yield* lockMemberRows(tx, member.workspaceId, [
      member.userId,
      ...others.filter((userId) => userId !== member.userId),
    ]);
    const actor = locked.find((row) => row.userId === member.userId);
    if (actor === undefined || !actor.isActive) {
      return yield* new NotAWorkspaceMember();
    }
    if (!canManageSlack(actor.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    yield* lockSlackOf(tx, member.workspaceId);
    const slackChannel = yield* lockedSlackChannel(
      tx,
      member.workspaceId,
      slackChannelRowId,
      actor.userId,
    );
    const stillIn = new Set(yield* connectedMembersIn(tx, member.workspaceId, slackChannelRowId));
    const addedUserIds = locked
      .filter(
        (row) =>
          row.isActive &&
          (row.userId === actor.userId || (row.role !== "guest" && stillIn.has(row.userId))),
      )
      .map((row) => row.userId);
    return { actorUserId: actor.userId, slackChannel, addedUserIds };
  });

/**
 * Inside a link's transaction, after the Slack lock: the new Zeke channel
 * of a Slack channel (the first of `names` that is free, private when the
 * Slack channel is), the people `addedUserIds` in it (each caller decides
 * who, with their member rows locked), and its link. A link by hand and
 * auto-sync (`slackAutoSync.ts`) both make a new linked channel here.
 * `automatic` gives the channel the link's line, saying auto-sync made it
 * (a channel made with its link by hand needs none).
 * {@link ChannelNameInUse} when every name is taken, or one became taken
 * meanwhile.
 */
export const createLinkedChannel = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly slackChannel: {
      readonly slackChannelId: string;
      readonly name: string;
      readonly isPrivate: boolean;
    };
    readonly names: ReadonlyArray<string>;
    readonly createdBy: string | null;
    readonly addedUserIds: ReadonlyArray<string>;
    readonly automatic: boolean;
  },
) =>
  Effect.gen(function* () {
    const visibility: ChannelVisibility = input.slackChannel.isPrivate ? "private" : "public";
    const taken = yield* tx
      .select({ name: channels.name })
      .from(channels)
      .where(
        and(eq(channels.workspaceId, input.workspaceId), inArray(channels.name, [...input.names])),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const takenNames = new Set(taken.map((row) => row.name));
    const name = input.names.find((candidate) => !takenNames.has(candidate));
    if (name === undefined) {
      return yield* new ChannelNameInUse();
    }
    const [created] = yield* tx
      .insert(channels)
      .values({ workspaceId: input.workspaceId, name, visibility, createdBy: input.createdBy })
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
    if (input.addedUserIds.length > 0) {
      // The read positions start at 0, the new channel's latest sequence.
      yield* tx
        .insert(channelMembers)
        .values(
          input.addedUserIds.map((userId) => ({
            channelId: created.id,
            workspaceId: input.workspaceId,
            userId,
          })),
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
    const { linkId, historyCopyIds, line } = yield* activateLink(tx, {
      workspaceId: input.workspaceId,
      channelId: created.id,
      slackChannelId: input.slackChannel.slackChannelId,
      linkedBy: input.createdBy,
      line: input.automatic ? { slackChannelName: input.slackChannel.name, automatic: true } : null,
    });
    return {
      linkId,
      channelId: created.id,
      visibility,
      created: true,
      addedUserIds: input.addedUserIds,
      historyCopyIds,
      line,
    } satisfies SlackLinkMade;
  });

const linkNew = (member: WorkspaceMember, slackChannelRowId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockForNewLink(tx, member, slackChannelRowId);
        return yield* createLinkedChannel(tx, {
          workspaceId: member.workspaceId,
          slackChannel: locked.slackChannel,
          names: candidateNames(channelNameFromSlack(locked.slackChannel.name)),
          createdBy: locked.actorUserId,
          addedUserIds: locked.addedUserIds,
          automatic: false,
        });
      }),
    );
  });

/**
 * The active members, but guests, auto-sync puts in the new channel of
 * the Slack channel `slackChannelRowId` (`slackAutoSync.ts`): those whose
 * own connected Slack account is in it in Slack, and those whose Slack
 * person is matched to them by their own account or by email and is in
 * it. Never a match an admin made by hand: a private channel is only for
 * the people in it, never theirs by role, and a hand match is an owner's
 * or admin's word, not the person's. Read before the member rows are
 * locked, and again under the Slack lock.
 */
export const autoSyncMembersIn = (
  tx: Transaction,
  workspaceId: string,
  slackChannelRowId: string,
) =>
  tx
    .selectDistinct({ userId: workspaceMembers.userId })
    .from(slackChannels)
    .innerJoin(
      slackChannelMembers,
      and(
        eq(slackChannelMembers.workspaceId, slackChannels.workspaceId),
        eq(slackChannelMembers.slackChannelId, slackChannels.slackChannelId),
      ),
    )
    .leftJoin(
      slackAccounts,
      and(
        eq(slackAccounts.workspaceId, slackChannelMembers.workspaceId),
        eq(slackAccounts.slackUserId, slackChannelMembers.slackUserId),
        eq(slackAccounts.status, "connected"),
        eq(slackAccounts.slackTeamId, slackChannels.slackTeamId),
      ),
    )
    .leftJoin(
      slackPeople,
      and(
        eq(slackPeople.workspaceId, slackChannelMembers.workspaceId),
        eq(slackPeople.slackUserId, slackChannelMembers.slackUserId),
        inArray(slackPeople.match, ["email", "account"]),
      ),
    )
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, slackChannels.workspaceId),
        or(
          eq(workspaceMembers.userId, slackAccounts.userId),
          eq(workspaceMembers.userId, slackPeople.matchedUserId),
        ),
        ne(workspaceMembers.role, "guest"),
        activeMember,
      ),
    )
    .where(and(eq(slackChannels.id, slackChannelRowId), eq(slackChannels.workspaceId, workspaceId)))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.userId).toSorted()),
    );

/** A Zeke channel the link dialog offers, with how many people are in it. */
export interface SlackLinkChoice {
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly memberCount: number;
}

/** The most channels the link dialog lists. */
export const slackLinkChoicesMax = 500;

/**
 * The Zeke channels the link dialog offers `member` (an owner or admin)
 * for the Slack channel `slackChannelRowId`, read when the dialog opens,
 * never from the window's own lists: named channels the person is in
 * (never a conversation), in no active link, private ones only when the
 * Slack channel is private, by name, at most {@link slackLinkChoicesMax},
 * each with how many people are in it. {@link SlackChannelMissing} when
 * the tab does not list that Slack channel for them, or it is linked, or
 * not linkable now (deleted, archived, gone). Two statements: the Slack
 * channel's row, then the channels with their counts.
 */
export const listSlackLinkChoices = (
  member: WorkspaceMember,
  slackChannelRowId: string,
): Effect.Effect<
  ReadonlyArray<SlackLinkChoice>,
  WorkspaceRoleNotAllowed | SlackChannelMissing | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const row = yield* findSlackChannelRow(member, slackChannelRowId);
    if (row === undefined || row.link !== null || row.isArchived) {
      return yield* new SlackChannelMissing();
    }
    const drizzle = drizzleOf(yield* Database);
    const counts = alias(channelMembers, "counted_members");
    const rows = yield* drizzle
      .select({
        id: channels.id,
        name: channels.name,
        visibility: channels.visibility,
        memberCount: sql<number>`(select count(*)::int from ${channelMembers} as "counted_members"
          where ${counts.channelId} = ${channels.id})`,
      })
      .from(channels)
      .innerJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, channels.id),
          eq(channelMembers.workspaceId, channels.workspaceId),
          eq(channelMembers.userId, member.userId),
        ),
      )
      .where(
        and(
          eq(channels.workspaceId, member.workspaceId),
          eq(channels.kind, "channel"),
          row.isPrivate ? eq(channels.visibility, "private") : undefined,
          sql`not exists (select 1 from ${slackLinks}
            where ${slackLinks.channelId} = ${channels.id} and ${slackLinks.status} = 'active')`,
        ),
      )
      .orderBy(asc(channels.name))
      .limit(slackLinkChoicesMax)
      .pipe(Effect.mapError(toDatabaseError));
    // A named channel always has its name.
    return rows.map((choice) => ({ ...choice, name: choice.name ?? "" }));
  }).pipe(Effect.withSpan("listSlackLinkChoices"));

/**
 * Turns the workspace's active link `linkId` off: an owner or admin only.
 * The Zeke channel and its messages stay, as a normal channel; the row
 * stays too, for linking the same two again. Answers the channel it was
 * linked to, and whether the person can see it (a private channel they
 * are not in is not theirs to name). {@link SlackLinkMissing} for no such
 * active link here.
 */
export const unlinkSlackChannel = (
  member: WorkspaceMember,
  linkId: string,
): Effect.Effect<
  {
    readonly channelId: string;
    readonly visibility: ChannelVisibility;
    /** Whether the person who unlinked can see that channel: a private one only if in it. */
    readonly seenByActor: boolean;
    /** The Channels tab's row of the Slack channel that was linked. */
    readonly slackChannelRowId: string;
  },
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | SlackLinkMissing | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(linkId)) {
      return yield* new SlackLinkMissing();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [ended] = yield* tx
          .update(slackLinks)
          .set({ status: "unlinked", unlinkedAt: sql`now()` })
          .where(
            and(
              eq(slackLinks.id, linkId),
              eq(slackLinks.workspaceId, member.workspaceId),
              eq(slackLinks.status, "active"),
              sql`exists (select 1 from ${slackChannels}
                where ${slackChannels.workspaceId} = ${slackLinks.workspaceId}
                  and ${slackChannels.slackChannelId} = ${slackLinks.slackChannelId}
                  and ${isNamedSlackChannel})`,
            ),
          )
          .returning({ channelId: slackLinks.channelId, slackChannelId: slackLinks.slackChannelId })
          .pipe(Effect.mapError(toDatabaseError));
        if (ended === undefined) {
          return yield* new SlackLinkMissing();
        }
        yield* stopSlackHistoryCopies(tx, [linkId], "unlinked");
        const [slackChannel] = yield* tx
          .select({ id: slackChannels.id })
          .from(slackChannels)
          .where(
            and(
              eq(slackChannels.workspaceId, member.workspaceId),
              eq(slackChannels.slackChannelId, ended.slackChannelId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const [channel] = yield* tx
          .select({
            visibility: channels.visibility,
            isInChannel: sql<boolean>`${channelMembers.userId} is not null`,
          })
          .from(channels)
          .leftJoin(
            channelMembers,
            and(
              eq(channelMembers.channelId, channels.id),
              eq(channelMembers.workspaceId, channels.workspaceId),
              eq(channelMembers.userId, actor.userId),
            ),
          )
          .where(
            and(eq(channels.id, ended.channelId), eq(channels.workspaceId, member.workspaceId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const visibility = channel?.visibility ?? "private";
        return {
          channelId: ended.channelId,
          visibility,
          seenByActor: visibility === "public" || channel?.isInChannel === true,
          // The foreign key keeps the row while a link names it.
          slackChannelRowId: slackChannel?.id ?? "",
        };
      }),
    );
  }).pipe(Effect.withSpan("unlinkSlackChannel"));

/**
 * Inside the transaction that disconnects the workspace from Slack (an
 * admin's, or Slack's uninstall): every active link is turned off, each
 * keeping its row, and their history copies stop (`unlinked`). Two
 * statements: the links through their workspace index, then their copies.
 * Answers the channels that were linked.
 */
export const unlinkAllSlackLinks = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .update(slackLinks)
      .set({ status: "unlinked", unlinkedAt: sql`now()` })
      .where(and(eq(slackLinks.workspaceId, workspaceId), eq(slackLinks.status, "active")))
      .returning({ id: slackLinks.id, channelId: slackLinks.channelId })
      .pipe(Effect.mapError(toDatabaseError));
    yield* stopSlackHistoryCopies(
      tx,
      rows.map((row) => row.id),
      "unlinked",
    );
    return rows.map((row) => row.channelId);
  });

/** An active link whose boundary is not read yet, with whose tokens can read its channel. */
export interface SlackLinkToRead {
  readonly workspaceId: string;
  readonly linkId: string;
  /** The link's activation the read is for: saved only while it is still that one. */
  readonly activation: string;
  readonly slackChannelId: string;
  readonly isPrivate: boolean;
  /** Whether this link is for a Slack DM (`im` or `mpim`): only opted-in syncers' tokens may read it. */
  readonly isDm: boolean;
  readonly teamId: string;
  /**
   * The connected people's Slack ids that may read this channel's boundary:
   * channel members for named channels, or active opted-in DM syncers with
   * DM scopes for DMs.
   */
  readonly memberSlackUserIds: ReadonlyArray<string>;
  /**
   * Whether Slack's `Retry-After` for the workspace's boundary reads is
   * not over yet ({@link pauseSlackLinkBoundaryReads}): no call now.
   */
  readonly paused: boolean;
}

/** Slack asked the workspace's boundary reads to wait: `slack_channel_reads.boundary_paused_until`. */
const boundaryPaused = sql<boolean>`exists (select 1 from ${slackChannelReads}
  where ${slackChannelReads.workspaceId} = ${slackLinks.workspaceId}
    and ${slackChannelReads.boundaryPausedUntil} > now())`;

/** The active links of connected workspaces whose boundary is not read yet. */
const unreadBoundary = and(
  eq(slackLinks.status, "active"),
  isNull(slackLinks.boundaryTs),
  sql`exists (select 1 from ${slackWorkspaces}
    where ${slackWorkspaces.workspaceId} = ${slackLinks.workspaceId}
      and ${slackWorkspaces.status} = 'connected')`,
);

/** The links of `rows` with the connected people who may read each channel's boundary. */
const withChannelMembers = (rows: ReadonlyArray<Omit<SlackLinkToRead, "memberSlackUserIds">>) =>
  Effect.gen(function* () {
    if (rows.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const namedRows = rows.filter((row) => !row.isDm);
    const dmRows = rows.filter((row) => row.isDm);
    const namedMembers =
      namedRows.length === 0
        ? []
        : yield* drizzle
            .select({
              workspaceId: slackChannelMembers.workspaceId,
              slackChannelId: slackChannelMembers.slackChannelId,
              slackUserId: slackChannelMembers.slackUserId,
            })
            .from(slackChannelMembers)
            .innerJoin(
              slackAccounts,
              and(
                eq(slackAccounts.workspaceId, slackChannelMembers.workspaceId),
                eq(slackAccounts.slackUserId, slackChannelMembers.slackUserId),
                eq(slackAccounts.status, "connected"),
              ),
            )
            .where(
              or(
                ...namedRows.map((row) =>
                  and(
                    eq(slackChannelMembers.workspaceId, row.workspaceId),
                    eq(slackChannelMembers.slackChannelId, row.slackChannelId),
                  ),
                ),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    // DM links are read ONLY by connected accounts with an active DM sync and DM scopes.
    const dmMembers =
      dmRows.length === 0
        ? []
        : (yield* drizzle
            .select({
              workspaceId: slackDmSyncLinks.workspaceId,
              linkId: slackDmSyncLinks.linkId,
              slackUserId: slackAccounts.slackUserId,
              scopes: slackAccounts.scopes,
            })
            .from(slackDmSyncLinks)
            .innerJoin(
              slackDmSyncs,
              and(
                eq(slackDmSyncs.workspaceId, slackDmSyncLinks.workspaceId),
                eq(slackDmSyncs.userId, slackDmSyncLinks.userId),
                eq(slackDmSyncs.state, "active"),
              ),
            )
            .innerJoin(
              slackAccounts,
              and(
                eq(slackAccounts.workspaceId, slackDmSyncLinks.workspaceId),
                eq(slackAccounts.userId, slackDmSyncLinks.userId),
                eq(slackAccounts.status, "connected"),
              ),
            )
            .where(
              and(
                eq(slackDmSyncLinks.state, "active"),
                inArray(
                  slackDmSyncLinks.linkId,
                  dmRows.map((row) => row.linkId),
                ),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError))).filter((entry) => grantsDmSync(entry.scopes));
    return rows.map((row) => ({
      ...row,
      memberSlackUserIds: row.isDm
        ? dmMembers
            .filter((entry) => entry.workspaceId === row.workspaceId && entry.linkId === row.linkId)
            .map((entry) => entry.slackUserId)
        : namedMembers
            .filter(
              (entry) =>
                entry.workspaceId === row.workspaceId &&
                entry.slackChannelId === row.slackChannelId,
            )
            .map((entry) => entry.slackUserId),
    }));
  });

const linkToReadColumns = {
  paused: boundaryPaused,
  workspaceId: slackLinks.workspaceId,
  linkId: slackLinks.id,
  activation: slackLinks.activation,
  slackChannelId: slackLinks.slackChannelId,
  isPrivate: slackChannels.isPrivate,
  isDm: sql<boolean>`${isSlackDmChannel}`,
  teamId: slackChannels.slackTeamId,
};

/**
 * The link `linkId` of workspace `workspaceId` (both read from our rows:
 * the link the server just made), if it is active, its workspace still
 * connected and its boundary not read yet. Two statements by primary keys.
 */
export const findSlackLinkToRead = (input: {
  readonly workspaceId: string;
  readonly linkId: string;
}): Effect.Effect<SlackLinkToRead | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !uuidShape.test(input.linkId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select(linkToReadColumns)
      .from(slackLinks)
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
        ),
      )
      .where(
        and(
          eq(slackLinks.id, input.linkId),
          eq(slackLinks.workspaceId, input.workspaceId),
          unreadBoundary,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const [link] = yield* withChannelMembers(rows);
    return link;
  }).pipe(Effect.withSpan("findSlackLinkToRead"));

/**
 * For the hourly sweep: the active links of connected workspaces whose
 * boundary is not read yet (a read that failed, or a server that stopped
 * between the commit and the read), and whose workspace Slack has not
 * asked to wait, oldest first through `slack_links_boundary_due_idx`, at
 * most `limit`. `onlyWorkspaceIds`
 * keeps the answer to those workspaces: tests share one Postgres.
 */
export const listSlackLinksToRead = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<SlackLinkToRead>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select(linkToReadColumns)
      .from(slackLinks)
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
        ),
      )
      .where(
        and(
          unreadBoundary,
          sql`not ${boundaryPaused}`,
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackLinks.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(asc(slackLinks.linkedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return yield* withChannelMembers(rows);
  }).pipe(Effect.withSpan("listSlackLinksToRead"));

/**
 * Slack's rate limit on reading a linked channel's newest message
 * (`conversations.history`, whose limit is per workspace and method):
 * no boundary read of the workspace for `seconds` (Slack's `Retry-After`),
 * the link's nor the sweep's. One upsert on the workspace's
 * `slack_channel_reads` row, which only moves the pause later.
 */
export const pauseSlackLinkBoundaryReads = (input: {
  readonly workspaceId: string;
  readonly seconds: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return;
    }
    const seconds = Math.max(1, Math.min(Math.ceil(input.seconds), 3600));
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .insert(slackChannelReads)
      .values({
        workspaceId: input.workspaceId,
        due: false,
        phase: "list",
        boundaryPausedUntil: sql`now() + make_interval(secs => ${seconds})`,
      })
      .onConflictDoUpdate({
        target: slackChannelReads.workspaceId,
        set: {
          boundaryPausedUntil: sql`greatest(${slackChannelReads.boundaryPausedUntil}, excluded.boundary_paused_until)`,
        },
      })
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("pauseSlackLinkBoundaryReads"));

/** The boundary of a channel that had no message when it was linked: every message is live. */
export const emptyChannelBoundary = "0.000000";

/**
 * Saves the boundary the server read just after the link committed (or
 * the sweep read later): `boundaryTs`, the Slack channel's newest `ts`,
 * or `null` for an empty channel ({@link emptyChannelBoundary}). Only
 * while the link is active in the activation that was read, and has none:
 * a boundary is never moved. One statement on the link's row. Answers
 * whether it was saved.
 */
export const saveSlackLinkBoundary = (input: {
  readonly workspaceId: string;
  readonly linkId: string;
  readonly activation: string;
  readonly boundaryTs: string | null;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const boundaryTs = input.boundaryTs ?? emptyChannelBoundary;
    if (
      !uuidShape.test(input.workspaceId) ||
      !uuidShape.test(input.linkId) ||
      !uuidShape.test(input.activation) ||
      !slackTsPattern.test(boundaryTs)
    ) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    const saved = yield* drizzle
      .update(slackLinks)
      .set({ boundaryTs, boundaryFailedAt: null })
      .where(
        and(
          eq(slackLinks.id, input.linkId),
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.activation, input.activation),
          eq(slackLinks.status, "active"),
          isNull(slackLinks.boundaryTs),
        ),
      )
      .returning({ id: slackLinks.id })
      .pipe(Effect.mapError(toDatabaseError));
    return saved.length > 0;
  }).pipe(Effect.withSpan("saveSlackLinkBoundary"));

/**
 * Reading the link's boundary failed (Slack could not be reached, asked to
 * wait, or no connected token could read the channel): the link needs
 * attention ("not-read") until the hourly sweep reads it. One statement
 * on the link's row, only while it is active in the activation that was
 * read, and has none.
 */
export const markSlackLinkBoundaryFailed = (input: {
  readonly workspaceId: string;
  readonly linkId: string;
  readonly activation: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !uuidShape.test(input.workspaceId) ||
      !uuidShape.test(input.linkId) ||
      !uuidShape.test(input.activation)
    ) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackLinks)
      .set({ boundaryFailedAt: sql`now()` })
      .where(
        and(
          eq(slackLinks.id, input.linkId),
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.activation, input.activation),
          eq(slackLinks.status, "active"),
          isNull(slackLinks.boundaryTs),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("markSlackLinkBoundaryFailed"));

/**
 * The {@link LinkedChannel} of Slack channel `slackChannelId` for the Zeke
 * workspace connected to Slack team `teamId`, if its link is active and
 * its Slack channel is not deleted, archived or `gone` (the last read did
 * not see it: Zeke cannot tell what it is now, so it receives nothing).
 * It also answers whether the Slack channel is private, read with the
 * Zeke channel's visibility: a private Slack channel with a public Zeke
 * channel receives nothing (the server turns the link off).
 * Both ids come from a signed Slack event and are only lookup keys: one
 * statement through the connected team's unique index, the active links'
 * one, and the Slack and Zeke channels' keys. `undefined` for anything
 * else.
 */
export const findLinkedChannel = (input: {
  readonly teamId: string;
  readonly slackChannelId: string;
}): Effect.Effect<LinkedChannel | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackIdShape(input.teamId) || !isSlackIdShape(input.slackChannelId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        workspaceId: slackLinks.workspaceId,
        channelId: slackLinks.channelId,
        linkId: slackLinks.id,
        boundaryTs: slackLinks.boundaryTs,
        lastSeenTs: slackLinks.lastSeenTs,
        channelVisibility: channels.visibility,
        slackChannelPrivate: slackChannels.isPrivate,
        isDm: sql<boolean>`${isSlackDmChannel}`,
        botId: slackWorkspaces.botId,
        botUserId: slackWorkspaces.botUserId,
        appId: slackWorkspaces.appId,
      })
      .from(slackLinks)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackLinks.workspaceId),
          eq(slackWorkspaces.slackTeamId, input.teamId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
          eq(slackChannels.gone, false),
          eq(slackChannels.isDeleted, false),
          eq(slackChannels.isArchived, false),
        ),
      )
      .innerJoin(
        channels,
        and(
          eq(channels.id, slackLinks.channelId),
          eq(channels.workspaceId, slackLinks.workspaceId),
          // An archived channel is read-only: it receives nothing.
          isNull(channels.archivedAt),
        ),
      )
      .where(
        and(
          eq(slackLinks.slackChannelId, input.slackChannelId),
          eq(slackLinks.status, "active"),
          sql`(not ${isSlackDmChannel} or ${slackWorkspaces.allowDmSync})`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    return new LinkedChannel({
      ...row,
      teamId: input.teamId,
      slackChannelId: input.slackChannelId,
    });
  }).pipe(Effect.withSpan("findLinkedChannel"));

/**
 * The {@link LinkedChannel} of link `linkId`, for the history copy's
 * steps (`slackHistory.ts`), which act for nobody on the id of our own row
 * that our own queue message carried. The same rules as
 * {@link findLinkedChannel}: when the link no longer receives messages,
 * answers why instead, `unlinked` (the link is not active, or its
 * workspace is not connected), `slack-channel-closed` (its Slack channel
 * is deleted) or `slack-channel-archived` (archived, or `gone`: it may come
 * back), so a copy never writes into it. One
 * statement through the primary keys and the connected team's row. Never
 * exported from the package.
 */
export const findLinkedChannelOfLink = (
  linkId: string,
): Effect.Effect<
  LinkedChannel | "unlinked" | "slack-channel-closed" | "slack-channel-archived",
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(linkId)) {
      return "unlinked";
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        workspaceId: slackLinks.workspaceId,
        channelId: slackLinks.channelId,
        linkId: slackLinks.id,
        slackChannelId: slackLinks.slackChannelId,
        boundaryTs: slackLinks.boundaryTs,
        lastSeenTs: slackLinks.lastSeenTs,
        teamId: slackWorkspaces.slackTeamId,
        channelVisibility: channels.visibility,
        slackChannelPrivate: sql<boolean>`coalesce(${slackChannels.isPrivate}, false)`,
        isDm: sql<boolean>`coalesce(${isSlackDmChannel}, false)`,
        receives: sql<boolean>`coalesce(not (${slackChannels.gone} or ${slackChannels.isDeleted}
          or ${slackChannels.isArchived}), false)`,
        deleted: sql<boolean>`coalesce(${slackChannels.isDeleted}, false)`,
        botId: slackWorkspaces.botId,
        botUserId: slackWorkspaces.botUserId,
        appId: slackWorkspaces.appId,
      })
      .from(slackLinks)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackLinks.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .innerJoin(
        channels,
        and(
          eq(channels.id, slackLinks.channelId),
          eq(channels.workspaceId, slackLinks.workspaceId),
          // An archived channel is read-only: its copy stops as unlinked.
          isNull(channels.archivedAt),
        ),
      )
      .leftJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
        ),
      )
      .where(and(eq(slackLinks.id, linkId), eq(slackLinks.status, "active")))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return "unlinked";
    }
    const { receives, deleted, ...fields } = row;
    if (receives) {
      return new LinkedChannel(fields);
    }
    // A deleted Slack channel is for good; an archived one, or one the last
    // read did not see, may come back.
    return deleted ? "slack-channel-closed" : "slack-channel-archived";
  }).pipe(Effect.withSpan("findLinkedChannelOfLink"));
