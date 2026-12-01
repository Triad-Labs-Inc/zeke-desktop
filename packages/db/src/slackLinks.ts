import { channelNameMaxLength, isChannelName } from "@zeke/shared/channelNames";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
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
import {
  type ChannelAccess,
  ChannelNameInUse,
  findChannelAccess,
  lockChannel,
  NoChannelAccess,
} from "./channels.ts";
import {
  channelMembers,
  channels,
  type ChannelVisibility,
  slackAccounts,
  slackChannelMembers,
  slackChannels,
  slackLinks,
  slackWorkspaces,
  workspaceMembers,
} from "./schema.ts";
import { isSlackIdShape } from "./slackChannels.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  activeMember,
  lockActor,
  lockMemberRows,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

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
 * - Unlinking keeps the Zeke channel and its messages: it becomes a
 *   normal channel. Disconnecting the workspace, by an admin or by Slack,
 *   unlinks every channel (`unlinkAllSlackLinks`).
 *
 * Lock order (the one beside `lockMemberRows` in `workspaces.ts`): member
 * rows, then a channel row, then the workspace's Slack lock, then the
 * `slack_workspaces` row (shared) and Slack rows. A link to an existing
 * channel takes its channel row through `lockChannel`; a new channel's
 * row is its own, so nobody else waits for it.
 *
 * Exception to design decision 1: {@link findLinkedChannel} builds a
 * {@link LinkedChannel} for a signed Slack event, whose ids are only
 * lookup keys, and only from an active link of a workspace connected to
 * that event's Slack team. It is the only way to get one, as
 * `findChannelAccess` is for a `ChannelAccess`; the live layer writes a
 * linked channel's messages with it.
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
  /** The newest Slack `ts` when it was linked, or `null` for an empty channel. */
  readonly boundaryTs: string | null;
  readonly lastSeenTs: string | null;

  constructor(fields: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly linkId: string;
    readonly teamId: string;
    readonly slackChannelId: string;
    readonly boundaryTs: string | null;
    readonly lastSeenTs: string | null;
  }) {
    this.workspaceId = fields.workspaceId;
    this.channelId = fields.channelId;
    this.linkId = fields.linkId;
    this.teamId = fields.teamId;
    this.slackChannelId = fields.slackChannelId;
    this.boundaryTs = fields.boundaryTs;
    this.lastSeenTs = fields.lastSeenTs;
    Object.freeze(this);
  }
}

export type { LinkedChannel };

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
}

/**
 * A channel name made from a Slack channel's: lower case, every other
 * character a hyphen, starting with a letter or digit, within the
 * length. Slack's own names are already of this shape.
 */
export const channelNameFromSlack = (slackName: string) => {
  const shaped = slackName
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, channelNameMaxLength);
  return isChannelName(shaped) ? shaped : "slack-channel";
};

/** The names a new channel tries, in order: the name, then `name-2` to `name-20`. */
const candidateNames = (base: string) => [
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
 * disconnects the workspace waits for this write and then unlinks it.
 */
const lockedSlackChannel = (tx: Transaction, workspaceId: string, slackChannelRowId: string) =>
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
          eq(slackChannels.gone, false),
          eq(slackChannels.isDeleted, false),
          eq(slackChannels.isArchived, false),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (channel === undefined) {
      return yield* new SlackChannelMissing();
    }
    return channel;
  });

/**
 * Inside the link's transaction: the link row for the pair, made active
 * (a new row, or the pair's earlier one, which keeps `last_seen_ts`),
 * after checking that neither side is in another active link.
 */
const activateLink = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly slackChannelId: string;
    readonly linkedBy: string;
    readonly boundaryTs: string | null;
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
        boundaryTs: input.boundaryTs,
      })
      .onConflictDoUpdate({
        target: [slackLinks.channelId, slackLinks.slackChannelId],
        set: {
          status: "active",
          linkedBy: input.linkedBy,
          linkedAt: sql`now()`,
          unlinkedAt: null,
          boundaryTs: input.boundaryTs,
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
    return link.id;
  });

/**
 * The members of the workspace to put in a new channel for the Slack
 * channel: everyone active, but guests, whose connected Slack account is
 * in it in Slack. Read before the write locks their member rows.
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
 * only. `boundaryTs` is the Slack channel's newest message when the server
 * read it just before, or `null` for an empty channel.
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
 * {@link SlackChannelMissing} for a Slack channel not linkable now (or
 * the workspace not connected), {@link SlackLinkTaken} when either side
 * is in another active link, {@link ChannelNameInUse} when every name was
 * taken, or a channel of that name appeared meanwhile.
 */
export const linkSlackChannel = (
  member: WorkspaceMember,
  input: {
    readonly slackChannelRowId: string;
    readonly target: SlackLinkTarget;
    readonly boundaryTs: string | null;
  },
): Effect.Effect<
  SlackLinkMade,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | NoChannelAccess
  | SlackChannelMissing
  | SlackLinkTaken
  | SlackLinkNotPrivate
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.slackChannelRowId)) {
      return yield* new SlackChannelMissing();
    }
    const boundaryTs =
      input.boundaryTs !== null && slackTsPattern.test(input.boundaryTs) ? input.boundaryTs : null;
    const { target } = input;
    if (target.kind === "existing") {
      const access = yield* findChannelAccess(member, target.channelId);
      return yield* linkExisting(member, access, input.slackChannelRowId, boundaryTs);
    }
    return yield* linkNew(member, input.slackChannelRowId, boundaryTs);
  }).pipe(Effect.withSpan("linkSlackChannel"));

const linkExisting = (
  member: WorkspaceMember,
  access: ChannelAccess,
  slackChannelRowId: string,
  boundaryTs: string | null,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (channel.kind !== "channel") {
          return yield* new NoChannelAccess();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const slackChannel = yield* lockedSlackChannel(tx, member.workspaceId, slackChannelRowId);
        if (slackChannel.isPrivate && channel.visibility !== "private") {
          return yield* new SlackLinkNotPrivate();
        }
        const linkId = yield* activateLink(tx, {
          workspaceId: member.workspaceId,
          channelId: access.channelId,
          slackChannelId: slackChannel.slackChannelId,
          linkedBy: actor.userId,
          boundaryTs,
        });
        return {
          linkId,
          channelId: access.channelId,
          visibility: channel.visibility,
          created: false,
          addedUserIds: [],
        } satisfies SlackLinkMade;
      }),
    );
  });

const linkNew = (member: WorkspaceMember, slackChannelRowId: string, boundaryTs: string | null) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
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
        const slackChannel = yield* lockedSlackChannel(tx, member.workspaceId, slackChannelRowId);
        const visibility: ChannelVisibility = slackChannel.isPrivate ? "private" : "public";
        const candidates = candidateNames(channelNameFromSlack(slackChannel.name));
        const taken = yield* tx
          .select({ name: channels.name })
          .from(channels)
          .where(
            and(eq(channels.workspaceId, member.workspaceId), inArray(channels.name, candidates)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const takenNames = new Set(taken.map((row) => row.name));
        const name = candidates.find((candidate) => !takenNames.has(candidate));
        if (name === undefined) {
          return yield* new ChannelNameInUse();
        }
        const [created] = yield* tx
          .insert(channels)
          .values({ workspaceId: member.workspaceId, name, visibility, createdBy: actor.userId })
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
        const addedUserIds = locked
          .filter((row) => row.isActive && (row.userId === actor.userId || row.role !== "guest"))
          .map((row) => row.userId);
        // The read positions start at 0, the new channel's latest sequence.
        yield* tx
          .insert(channelMembers)
          .values(
            addedUserIds.map((userId) => ({
              channelId: created.id,
              workspaceId: member.workspaceId,
              userId,
            })),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const linkId = yield* activateLink(tx, {
          workspaceId: member.workspaceId,
          channelId: created.id,
          slackChannelId: slackChannel.slackChannelId,
          linkedBy: actor.userId,
          boundaryTs,
        });
        return {
          linkId,
          channelId: created.id,
          visibility,
          created: true,
          addedUserIds,
        } satisfies SlackLinkMade;
      }),
    );
  });

/**
 * Turns the workspace's active link `linkId` off: an owner or admin only.
 * The Zeke channel and its messages stay, as a normal channel; the row
 * stays too, for linking the same two again. Answers the channel it was
 * linked to. {@link SlackLinkMissing} for no such active link here.
 */
export const unlinkSlackChannel = (
  member: WorkspaceMember,
  linkId: string,
): Effect.Effect<
  { readonly channelId: string; readonly visibility: ChannelVisibility },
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
            ),
          )
          .returning({ channelId: slackLinks.channelId })
          .pipe(Effect.mapError(toDatabaseError));
        if (ended === undefined) {
          return yield* new SlackLinkMissing();
        }
        const [channel] = yield* tx
          .select({ visibility: channels.visibility })
          .from(channels)
          .where(
            and(eq(channels.id, ended.channelId), eq(channels.workspaceId, member.workspaceId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return { channelId: ended.channelId, visibility: channel?.visibility ?? "private" };
      }),
    );
  }).pipe(Effect.withSpan("unlinkSlackChannel"));

/**
 * Inside the transaction that disconnects the workspace from Slack (an
 * admin's, or Slack's uninstall): every active link is turned off, each
 * keeping its row. One statement through the links' workspace index.
 * Answers the channels that were linked.
 */
export const unlinkAllSlackLinks = (tx: Transaction, workspaceId: string) =>
  tx
    .update(slackLinks)
    .set({ status: "unlinked", unlinkedAt: sql`now()` })
    .where(and(eq(slackLinks.workspaceId, workspaceId), eq(slackLinks.status, "active")))
    .returning({ channelId: slackLinks.channelId })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.channelId)),
    );

/**
 * The {@link LinkedChannel} of Slack channel `slackChannelId` for the Zeke
 * workspace connected to Slack team `teamId`, if its link is active. Both
 * ids come from a signed Slack event and are only lookup keys: one
 * statement through the connected team's unique index and the active
 * links' one. `undefined` for anything else.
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
      .where(
        and(eq(slackLinks.slackChannelId, input.slackChannelId), eq(slackLinks.status, "active")),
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
