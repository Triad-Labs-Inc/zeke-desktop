import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { withoutSlackAgentLine } from "@zeke/shared/slackText";
import { grantsDmSync } from "@zeke/shared/slackDms";
import { canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { isReaction, maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { and, asc, eq, inArray, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { Effect, Predicate, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import type { ChannelScope } from "../channels.ts";
import { latestChangeOf } from "../latestSequence.ts";
import { resolveMentions, slackWriterPeople } from "../mentions.ts";
import { type DeletedMessage, tombstoneMessage } from "../messageDeletes.ts";
import { type EditedMessage, rewriteMessage } from "../messageEdits.ts";
import {
  type ChannelMessage,
  type MessageRow,
  readLatestSequence,
  selectMessages,
  toChannelMessage,
} from "../messageRows.ts";
import { insertMessage, readMessage, type SentMessage } from "../messages.ts";
import {
  type ChannelVisibility,
  channelMembers,
  channels,
  conversationSlackPeople,
  isNotDeleted,
  messageFiles,
  messageReactions,
  messages,
  slackAccounts,
  slackChannelMembers,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackMessages,
  slackPeople,
  slackPersonNameMaxLength,
  slackReactions,
  slackWorkspaces,
  type StoredLinkPreview,
  workspaceMembers,
} from "../schema.ts";
import {
  editedLinkPreviews,
  sameLinkPreviews,
  stampLinkPreviews,
  storedLinkPreviewsOfRow,
} from "../linkPreviewRows.ts";
import { linkPreviewUrlsOf } from "@zeke/shared/linkPreviewRules";
import { lockMatchedMembers } from "./slackAuthors.ts";
import { dropSlackFilesOf, insertSlackFiles, type SlackFileInput } from "./slackFiles.ts";
import type { FileObjects } from "../messageFileRows.ts";
import { fileObjectColumns, markedRemoving } from "../messageFileRows.ts";
import { isSlackIdShape } from "./slackChannels.ts";
import type { LinkedChannel } from "./slackLinks.ts";
import { lockSlackOf } from "./slackLock.ts";
import { rematch } from "./slackPeopleMatches.ts";
import type { SlackReadToken } from "./slackPeopleReads.ts";
import { isKeptAtSlackTs, retentionFloorMicros } from "../messageRetention.ts";
import { findSlackReplyParent } from "../threads.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "../workspaces.ts";
import { cleanSlackText } from "./slackNames.ts";

/**
 * Messages that come from a linked Slack channel (`slack_messages`, and
 * the `messages` rows they map to). The server reads Slack's events from
 * the live queue (`slackInbox.ts`) and writes here.
 *
 * - Every write takes the {@link LinkedChannel} that only
 *   `findLinkedChannel` builds, and checks again inside its transaction,
 *   after the channel's lock, that the link is still active for a
 *   workspace still connected to that Slack team: an unlink or a
 *   disconnect meanwhile makes it write nothing. That is this file's
 *   exception to design decision 1: a signed Slack event acts for no
 *   member, and its ids are only lookup keys.
 * - One Slack message is one Zeke message in each Zeke channel it was
 *   linked to: the map's primary key `(workspace, Slack channel, Zeke
 *   channel, ts)`, every read and write of it naming the link's Zeke
 *   channel, is written in the message's own
 *   transaction, so a second delivery finds it and writes nothing. A row
 *   with no message records a `ts` Slack deleted before Zeke saw it, so a
 *   late copy is skipped.
 * - A message is written by the send's own steps (`insertMessage`): its
 *   sequence is the channel's next, under the channel's lock; its
 *   mentions are resolved from our rows; a reply is counted on its parent.
 *   Its author is the member matched to the Slack person
 *   (`author_user_id`) when there is one, and always the Slack person
 *   (`slack_author_id`). Nothing asks whether the author is in the Zeke
 *   channel: someone only in Slack is in none, and what Slack shows in a
 *   linked channel shows here. Its `client_message_id` is a name made
 *   from the Slack channel and `ts` (the server's), unique per message.
 * - Edits, deletes and reactions go through the same steps as the
 *   person's own (`rewriteMessage`, `tombstoneMessage`, the reaction's
 *   write), with no "is it theirs" check: Slack already allowed them.
 *
 * - Order: an edit applies only when its Slack version (`edited.ts`) is
 *   later than the one Zeke holds (`slack_messages.version_ts`), and a
 *   reaction only when its event (`event_ts`) is later than the last one
 *   applied to that person's reaction (`slack_reactions.event_ts`, kept
 *   on a reaction taken back too): a retried older event changes nothing.
 *   Where the order cannot be known the server reads Slack again and
 *   writes what Slack holds now.
 *
 * Lock order (steps 2, 8, 10, 12, 15 and 16 of the one list in the header
 * of `slackConnections.ts`): the channel row (`for update`), then for a
 * new message or a reaction its Slack person's row (`for share`), then the
 * Slack channel's row (`for share`, so an archive, a delete or a new id
 * waits for the write or is seen by it, and the map's foreign key takes
 * nothing later), then the link row, then `slack_messages`, then the
 * channel's messages and reactions; never a member row, since no member
 * acts, and never the Slack lock. The
 * one write of `slack_people` here ({@link saveSlackApp}) is a
 * transaction of its own that takes the workspace's Slack lock first, as
 * every write of it does, and holds no channel row.
 *
 * Nothing here logs, or puts in an error, a text, a name or an id.
 */

/** Where a written message is, for the server to tell the room. */
export interface SlackWritePlace {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
}

/** The Slack author of a message or a reaction, as {@link findSlackAuthor} found them. */
export interface SlackAuthorRef {
  readonly slackPersonId: string;
  /** The active member matched to them, or `null` for someone only in Slack (or an app). */
  readonly matchedUserId: string | null;
  /**
   * A person kept while not read yet ({@link saveUnreadSlackPerson}) whose
   * last read or try is an hour old: `users.info` is asked again.
   */
  readonly rereadDue?: boolean;
}

/**
 * The link changed between `findLinkedChannel` and the write's locks: the
 * Zeke channel's visibility is not the one the link was found with, or
 * the Slack channel is private now while the Zeke channel is public. The
 * write writes nothing; the server finds the link again and decides
 * afresh (a private Slack channel's link to a public Zeke channel is
 * turned off).
 */
export class SlackLinkChanged extends Schema.TaggedError<
  SlackLinkChanged,
  { readonly brand: unique symbol }
>()("SlackLinkChanged", {}) {}

/**
 * The Slack person a write was given (a message's author, a reactor) has
 * no row any more: deleted since the server read it. The write writes
 * nothing; the server tries again, reading the person afresh.
 */
export class SlackPersonGone extends Schema.TaggedError<
  SlackPersonGone,
  { readonly brand: unique symbol }
>()("SlackPersonGone", {}) {}

export const placeOf = (linked: LinkedChannel, visibility: ChannelVisibility): SlackWritePlace => ({
  workspaceId: linked.workspaceId,
  channelId: linked.channelId,
  visibility,
});

/** A Slack `ts`: seconds, a dot and a fraction. Anything else is never stored. */
const slackTsPattern = /^\d{1,12}\.\d{1,9}$/;

export const isSlackTs = (ts: string) => slackTsPattern.test(ts);

/** The later of two Slack `ts`es, either of which may be missing; `null` when both are. */
const laterSlackTs = (a: string | null, b: string | null) =>
  a === null ? b : b === null || isSlackTsAfter(a, b) ? a : b;

/** Whether Slack `ts` `a` is after `b`: whole seconds, then the fraction, as numbers. */
export const isSlackTsAfter = (a: string, b: string) => {
  const [aSeconds = "0", aFraction = ""] = a.split(".");
  const [bSeconds = "0", bFraction = ""] = b.split(".");
  const aWhole = aSeconds.replace(/^0+(?=\d)/, "");
  const bWhole = bSeconds.replace(/^0+(?=\d)/, "");
  if (aWhole.length !== bWhole.length) {
    return aWhole.length > bWhole.length;
  }
  if (aWhole !== bWhole) {
    return aWhole > bWhole;
  }
  const width = Math.max(aFraction.length, bFraction.length);
  return aFraction.padEnd(width, "0") > bFraction.padEnd(width, "0");
};

/**
 * The reader a Slack write reads its messages as: nobody. A Slack event
 * acts for no member, and the message helpers read a few facts for their
 * reader (whether a message mentions them, their reactions, their thread
 * position): no user id is empty, so every one of those reads answers
 * "not them", which is what a write that tells the room needs.
 */
const nobody = "";

/** The scope the message helpers read with: the channel's ids, read as {@link nobody}. */
export const scopeOf = (linked: LinkedChannel): ChannelScope => ({
  workspaceId: linked.workspaceId,
  channelId: linked.channelId,
  userId: nobody,
});

/**
 * The person or app `who` names in the linked channel's workspace, with
 * the active member matched to a person, or `undefined` when Zeke has no
 * row for them yet. One statement through `slack_people`' unique indexes.
 */
export const findSlackAuthor = (
  linked: LinkedChannel,
  who: { readonly slackUserId: string } | { readonly botId: string },
): Effect.Effect<SlackAuthorRef | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const id = "slackUserId" in who ? who.slackUserId : who.botId;
    if (!isSlackIdShape(id)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        slackPersonId: slackPeople.id,
        matchedUserId: workspaceMembers.userId,
        rereadDue: sql<boolean>`(${notReadYet} and ${slackPeople.updatedAt} < now() - interval '1 hour')`,
      })
      .from(slackPeople)
      .leftJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
          eq(workspaceMembers.userId, slackPeople.matchedUserId),
          activeMember,
        ),
      )
      .where(
        and(
          eq(slackPeople.workspaceId, linked.workspaceId),
          "slackUserId" in who
            ? eq(slackPeople.slackUserId, who.slackUserId)
            : eq(slackPeople.botId, who.botId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("findSlackAuthor"));

/** A Slack app as `bots.info` describes it (https://docs.slack.dev/reference/methods/bots.info). */
export interface SlackAppInput {
  readonly botId: string;
  readonly appId: string | null;
  /** The bot's own user, when Slack gives one. */
  readonly slackUserId: string | null;
  readonly name: string;
  readonly imageUrl: string | null;
}

/**
 * Inserts `values` as a row of `slack_people` of the linked channel's
 * workspace unless one that `existing` names is there: answers that row's
 * id, and whether it was inserted now. Under the workspace's Slack lock,
 * as every write of `slack_people`; `afterInsert` runs in the same
 * transaction, only for a row inserted.
 */
const insertSlackPersonOnce = (
  linked: LinkedChannel,
  existing: SQL,
  values: typeof slackPeople.$inferInsert,
  afterInsert: (tx: Transaction) => Effect.Effect<unknown, DatabaseError> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, linked.workspaceId);
        const [found] = yield* tx
          .select({ slackPersonId: slackPeople.id })
          .from(slackPeople)
          .where(and(eq(slackPeople.workspaceId, linked.workspaceId), existing))
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        if (found !== undefined) {
          return found.slackPersonId;
        }
        const [inserted] = yield* tx
          .insert(slackPeople)
          .values(values)
          .returning({ slackPersonId: slackPeople.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (inserted !== undefined) {
          yield* afterInsert(tx);
        }
        return inserted?.slackPersonId;
      }),
    );
  });

/**
 * Saves the Slack app a bot's message came from, as an app of the linked
 * channel's workspace (never matched to a member), unless Zeke has a row
 * for its bot or its user already: answers the row. Under the workspace's
 * Slack lock, as every write of `slack_people`.
 */
export const saveSlackApp = (
  linked: LinkedChannel,
  app: SlackAppInput,
): Effect.Effect<SlackAuthorRef | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !isSlackIdShape(app.botId) ||
      (app.slackUserId !== null && !isSlackIdShape(app.slackUserId))
    ) {
      return undefined;
    }
    const name = cleanSlackText(app.name, slackPersonNameMaxLength) || "Slack app";
    const imageUrl =
      app.imageUrl !== null && app.imageUrl.startsWith("https://") && app.imageUrl.length <= 1024
        ? app.imageUrl
        : null;
    const slackPersonId = yield* insertSlackPersonOnce(
      linked,
      app.slackUserId === null
        ? eq(slackPeople.botId, app.botId)
        : sql`(${slackPeople.botId} = ${app.botId} or ${slackPeople.slackUserId} = ${app.slackUserId})`,
      {
        workspaceId: linked.workspaceId,
        slackUserId: app.slackUserId,
        slackTeamId: linked.teamId,
        name,
        displayName: null,
        sortKey: name.toLowerCase(),
        imageUrl,
        email: null,
        kind: "app",
        botId: app.botId,
        appId: app.appId !== null && isSlackIdShape(app.appId) ? app.appId : null,
        isExternal: false,
        companyName: null,
        deleted: false,
        match: "none",
        adminUnmatched: false,
      },
    );
    return slackPersonId === undefined ? undefined : { slackPersonId, matchedUserId: null };
  }).pipe(Effect.withSpan("saveSlackApp"));

/** The name a Slack person not read yet is kept under. */
const unreadSlackPersonName = "Slack user";

/**
 * A row {@link saveUnreadSlackPerson} keeps, told apart with no column
 * of its own: a person named {@link unreadSlackPersonName}, with no
 * display name, no picture and no match. (Someone Slack really names so,
 * with neither, is read again too, at most hourly, which changes nothing.)
 */
const notReadYet = sql<boolean>`(${slackPeople.kind} = 'person' and ${slackPeople.name} = ${unreadSlackPersonName} and ${slackPeople.displayName} is null and ${slackPeople.imageUrl} is null and ${slackPeople.match} = 'none')`;

/**
 * Keeps a Slack person Zeke could not read yet (`users.info` refused, or
 * nobody to ask), so their message is never dropped: a person of the
 * linked channel's workspace named {@link unreadSlackPersonName}, with no
 * email, no match and no picture, unless Zeke has a row for that Slack
 * user already (one a read saved meanwhile is never written over), then
 * their matches worked out (`rematch`: a member whose own account is that
 * Slack user is matched at once). Answers the row's id (the caller reads
 * the author again, with its match, as for any person saved).
 *
 * Such a row counts as not read ({@link SlackAuthorRef.rereadDue}): a
 * message of theirs an hour after the last try asks `users.info` again
 * ({@link markSlackPersonReadTried} notes a try that failed). A read, the
 * next read of Slack's people or a `user_change` event writes it over
 * (`upsertPeople`, by their Slack user), which sets `names_due` and, once
 * matched, `authors_due`: the authors' pass then stamps their messages
 * with the name and rewrites their author (`slackAuthors.ts`).
 */
export const saveUnreadSlackPerson = (
  linked: LinkedChannel,
  slackUserId: string,
): Effect.Effect<string | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackIdShape(slackUserId)) {
      return undefined;
    }
    return yield* insertSlackPersonOnce(
      linked,
      eq(slackPeople.slackUserId, slackUserId),
      {
        workspaceId: linked.workspaceId,
        slackUserId,
        slackTeamId: linked.teamId,
        name: unreadSlackPersonName,
        displayName: null,
        sortKey: unreadSlackPersonName.toLowerCase(),
        imageUrl: null,
        email: null,
        kind: "person",
        botId: null,
        appId: null,
        isExternal: false,
        companyName: null,
        deleted: false,
        match: "none",
        adminUnmatched: false,
      },
      (tx) => rematch(tx, linked.workspaceId, slackUserId),
    );
  }).pipe(Effect.withSpan("saveUnreadSlackPerson"));

/**
 * A read of a person kept while not read yet failed again: their row's
 * `updated_at` moves, so `users.info` is asked again an hour later at the
 * soonest. Only while the row is still that, so a read that named them
 * meanwhile is untouched. One statement by the unique index; it changes
 * nothing anyone sees, so it needs no Slack lock.
 */
export const markSlackPersonReadTried = (
  linked: LinkedChannel,
  slackUserId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackIdShape(slackUserId)) {
      return;
    }
    yield* drizzleOf(yield* Database)
      .update(slackPeople)
      .set({ updatedAt: sql`now()` })
      .where(
        and(
          eq(slackPeople.workspaceId, linked.workspaceId),
          eq(slackPeople.slackUserId, slackUserId),
          notReadYet,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("markSlackPersonReadTried"));

/** A connected account's token that may read the linked channel, those in it first. */
export interface SlackChannelReader extends SlackReadToken {
  /** Whether Zeke last read them as a member of the Slack channel. */
  readonly inChannel: boolean;
}

const toChannelReader = (
  row: {
    readonly userId: string;
    readonly slackUserId: string;
    readonly scopes: string;
    readonly ciphertext: Uint8Array | null;
    readonly iv: Uint8Array | null;
    readonly keyVersion: number | null;
  },
  inChannel: boolean,
): ReadonlyArray<SlackChannelReader> =>
  row.ciphertext === null || row.iv === null || row.keyVersion === null
    ? []
    : [
        {
          userId: row.userId,
          slackUserId: row.slackUserId,
          scopes: row.scopes,
          inChannel,
          token: { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion },
        },
      ];

/**
 * The connected accounts' tokens that may read the linked channel or DM:
 *
 * - For named channels (`linked.isDm === false`): those Zeke knows are in
 *   it first (`slack_channel_members`), then, for a public channel,
 *   everyone else (a user token reads every public channel's history,
 *   https://docs.slack.dev/reference/methods/conversations.history).
 * - For synced DMs (`linked.isDm === true`): ONLY connected accounts with
 *   an `active` row in `slack_dm_sync_links` for this link AND an `active`
 *   row in `slack_dm_syncs` AND `grantsDmSync(scopes)`. Never uses
 *   `slack_channel_members`, never uses non-opted-in users, never uses the
 *   bot.
 *
 * One statement.
 */
export const listSlackChannelReaders = (
  linked: LinkedChannel,
): Effect.Effect<ReadonlyArray<SlackChannelReader>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    if (linked.isDm) {
      const dmRows = yield* drizzle
        .select({
          userId: slackAccounts.userId,
          slackUserId: slackAccounts.slackUserId,
          scopes: slackAccounts.scopes,
          ciphertext: slackAccounts.tokenCiphertext,
          iv: slackAccounts.tokenIv,
          keyVersion: slackAccounts.tokenKeyVersion,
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
        .innerJoin(
          slackWorkspaces,
          and(
            eq(slackWorkspaces.workspaceId, slackAccounts.workspaceId),
            eq(slackWorkspaces.slackTeamId, slackAccounts.slackTeamId),
            eq(slackWorkspaces.status, "connected"),
          ),
        )
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, linked.workspaceId),
            eq(slackDmSyncLinks.linkId, linked.linkId),
            eq(slackDmSyncLinks.state, "active"),
            eq(slackWorkspaces.slackTeamId, linked.teamId),
          ),
        )
        .orderBy(asc(slackAccounts.connectedAt))
        .pipe(Effect.mapError(toDatabaseError));
      return dmRows.flatMap((row) => (grantsDmSync(row.scopes) ? toChannelReader(row, true) : []));
    }
    const rows = yield* drizzle
      .select({
        userId: slackAccounts.userId,
        slackUserId: slackAccounts.slackUserId,
        scopes: slackAccounts.scopes,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
        inChannel: sql<boolean>`(${slackChannelMembers.slackUserId} is not null)`,
      })
      .from(slackAccounts)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackAccounts.workspaceId),
          eq(slackWorkspaces.slackTeamId, slackAccounts.slackTeamId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .leftJoin(
        slackChannelMembers,
        and(
          eq(slackChannelMembers.workspaceId, slackAccounts.workspaceId),
          eq(slackChannelMembers.slackChannelId, linked.slackChannelId),
          eq(slackChannelMembers.slackUserId, slackAccounts.slackUserId),
        ),
      )
      .where(
        and(
          eq(slackAccounts.workspaceId, linked.workspaceId),
          eq(slackAccounts.status, "connected"),
          eq(slackWorkspaces.slackTeamId, linked.teamId),
        ),
      )
      .orderBy(
        sql`(${slackChannelMembers.slackUserId} is not null) desc`,
        asc(slackAccounts.connectedAt),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.flatMap((row) =>
      linked.slackChannelPrivate && !row.inChannel ? [] : toChannelReader(row, row.inChannel),
    );
  }).pipe(Effect.withSpan("listSlackChannelReaders"));

/** The Zeke messages the map holds for these Slack `ts`es, and the ones known deleted. */
export interface SlackMapped {
  readonly slackTs: string;
  /** `null` for a Slack message deleted before Zeke saw it, or one Zeke did not carry. */
  readonly messageId: string | null;
  /** A message Zeke did not carry: no message, and not deleted. */
  readonly skipped: boolean;
  /** The Slack version of the text Zeke holds (`edited.ts`, else `ts`), if known. */
  readonly versionTs: string | null;
  /** Zeke posted it through the Zeke Sync bot (`posted_by` `bot`). */
  readonly postedByBot: boolean;
}

/** What the map holds for `tses` in the linked channel: one statement by its primary key. */
export const findSlackMessages = (
  linked: LinkedChannel,
  tses: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SlackMapped>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const wanted = tses.filter(isSlackTs);
    if (wanted.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* mappedIn(drizzle, linked, wanted);
  }).pipe(Effect.withSpan("findSlackMessages"));

/** The map's rows for `tses`, inside a write too. Shared with `slackHistory.ts`; not exported from the package. */
export const mappedIn = (
  db: Transaction | ReturnType<typeof drizzleOf>,
  linked: LinkedChannel,
  tses: ReadonlyArray<string>,
) =>
  db
    .select({
      slackTs: slackMessages.slackTs,
      messageId: slackMessages.messageId,
      skipped: sql<boolean>`(${slackMessages.skippedAt} is not null
        and ${slackMessages.messageId} is null and ${slackMessages.deletedAt} is null)`,
      versionTs: slackMessages.versionTs,
      postedByBot: sql<boolean>`coalesce(${slackMessages.postedBy} = 'bot', false)`,
    })
    .from(slackMessages)
    .where(
      and(
        eq(slackMessages.workspaceId, linked.workspaceId),
        eq(slackMessages.slackChannelId, linked.slackChannelId),
        // The link's Zeke channel: a row of another one is not this link's.
        eq(slackMessages.channelId, linked.channelId),
        inArray(slackMessages.slackTs, [...tses]),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Inside a write's transaction: locks the linked channel's row, then
 * checks that its Slack channel is not deleted, archived or `gone` and
 * that its link is still active for a workspace still connected to the
 * event's Slack team (else `undefined`), and that neither channel's
 * visibility moved since the link was found (else
 * {@link SlackLinkChanged}), moving the link's `last_seen_ts` forward to
 * `seenTs` when given (the newest Slack message synced, for copying what
 * was missed when the pair is linked again). Answers the channel's kind
 * and visibility, or `undefined` when the link is gone or the channel is
 * archived.
 *
 * With `slackPersonId` (a message's author, a reaction's reactor), it also
 * answers the active member matched to that Slack person now
 * (`authorUserId`, `null` for someone only in Slack), read under a share
 * lock of the person's row (step 8, before the link's row): a match that
 * changes meanwhile either waits for this write to commit, so its rewrite
 * (`slackAuthors.ts`) finds the row, or commits first and is read here.
 * `matched_user_id` alone never decides: the member must be active.
 * Shared with `slackHistory.ts`; not exported from the package.
 */
export const lockLinked = (
  tx: Transaction,
  linked: LinkedChannel,
  seenTs: string | null,
  slackPersonId?: string,
) =>
  lockLinkedWithAuthors(
    tx,
    linked,
    seenTs,
    slackPersonId === undefined ? [] : [slackPersonId],
  ).pipe(
    Effect.map((locked) =>
      locked === undefined
        ? undefined
        : {
            kind: locked.kind,
            visibility: locked.visibility,
            authorUserId:
              slackPersonId === undefined ? null : (locked.authors.get(slackPersonId) ?? null),
          },
    ),
  );

/**
 * {@link lockLinked} for several Slack people at once (the history copy's
 * authors and reactors of one step): answers, for each of
 * `slackPersonIds` the workspace has, the active member matched to them
 * now (`null` for someone only in Slack), read under a share lock of
 * their rows, taken in one statement in `id` order (step 8). Shared with
 * `slackHistory.ts`; not exported from the package.
 */
export const lockLinkedWithAuthors = (
  tx: Transaction,
  linked: LinkedChannel,
  seenTs: string | null,
  slackPersonIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const [channel] = yield* tx
      .select({
        kind: channels.kind,
        visibility: channels.visibility,
        archivedAt: channels.archivedAt,
      })
      .from(channels)
      .where(and(eq(channels.id, linked.channelId), eq(channels.workspaceId, linked.workspaceId)))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    // An archived channel is read-only: nothing from Slack lands in it,
    // as if its link were gone.
    if (channel === undefined || channel.archivedAt !== null) {
      return undefined;
    }
    const authors = yield* lockAuthorsNow(tx, linked, slackPersonIds);
    // A Slack person read before this write is gone (a forgotten person
    // deleted): writing would break the message's or the reaction's
    // foreign key. The server tries again, reading the person afresh.
    if (slackPersonIds.some((id) => !authors.has(id))) {
      return yield* new SlackPersonGone();
    }
    // The Slack channel as it is now, held for share (step 10, before the
    // link's row): an archive, a delete, a `gone` read or a new id that
    // commits during the Slack reads before this write is seen here, and
    // one that comes after waits for it. The map's foreign key to this
    // row then takes nothing the lock order has passed.
    const [slackChannel] = yield* tx
      .select({ isPrivate: slackChannels.isPrivate })
      .from(slackChannels)
      .where(
        and(
          eq(slackChannels.workspaceId, linked.workspaceId),
          eq(slackChannels.slackChannelId, linked.slackChannelId),
          eq(slackChannels.gone, false),
          eq(slackChannels.isDeleted, false),
          eq(slackChannels.isArchived, false),
        ),
      )
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    if (slackChannel === undefined) {
      return undefined;
    }
    if (
      channel.visibility !== linked.channelVisibility ||
      (slackChannel.isPrivate && channel.visibility === "public")
    ) {
      return yield* new SlackLinkChanged();
    }
    const [link] = yield* tx
      .update(slackLinks)
      .set({
        lastSeenTs:
          seenTs === null
            ? sql`${slackLinks.lastSeenTs}`
            : sql`case when ${slackLinks.lastSeenTs} is null
                or ${slackLinks.lastSeenTs}::numeric < ${seenTs}::numeric
              then ${seenTs} else ${slackLinks.lastSeenTs} end`,
      })
      .where(
        and(
          eq(slackLinks.id, linked.linkId),
          eq(slackLinks.workspaceId, linked.workspaceId),
          eq(slackLinks.status, "active"),
          sql`exists (select 1 from ${slackWorkspaces}
            where ${slackWorkspaces.workspaceId} = ${linked.workspaceId}::uuid
              and ${slackWorkspaces.slackTeamId} = ${linked.teamId}
              and ${slackWorkspaces.status} = 'connected')`,
        ),
      )
      .returning({ id: slackLinks.id })
      .pipe(Effect.mapError(toDatabaseError));
    return link === undefined
      ? undefined
      : { kind: channel.kind, visibility: channel.visibility, authors };
  });

/**
 * The active member matched to each of the linked workspace's Slack people
 * `slackPersonIds` now, or `null`, under share locks of their rows
 * (`lockMatchedMembers`, layer 4's `lockMatchedMember` for several people).
 */
const lockAuthorsNow = (
  tx: Transaction,
  linked: LinkedChannel,
  slackPersonIds: ReadonlyArray<string>,
) => lockMatchedMembers(tx, linked.workspaceId, slackPersonIds);

/** What {@link sendSlackMessage} did. */
export type SlackSendOutcome =
  | {
      readonly kind: "sent";
      readonly sent: SentMessage;
      readonly place: SlackWritePlace;
      /** Whether it has Slack files for the file copy to copy (`slackFiles.ts`). */
      readonly filesQueued: boolean;
      /**
       * For a reply whose parent was a hidden tombstone: the change the
       * parent took as it came back as "This message was deleted.", for a
       * quiet notice; else `null`.
       */
      readonly parentShownChange: number | null;
    }
  /**
   * Older than the channel's "Keep messages" cutoff (`messageRetention.ts`):
   * nothing written, as the sweep would delete it.
   */
  | { readonly kind: "expired" }
  /**
   * A kept reply whose parent Zeke does not hold (never stored, or known
   * only as deleted in Slack first) and is older than the cutoff: the
   * caller writes the parent as a tombstone with no body
   * (`saveSlackExpiredParent` in `slackHistory.ts`), then the reply again.
   */
  | { readonly kind: "parent-expired" }
  /** The map already holds this `ts` (a second delivery), or it was deleted first. */
  | { readonly kind: "known" }
  /** The channel is no longer linked, or the workspace no longer connected. */
  | { readonly kind: "unlinked" }
  /** A reply whose parent is not in Zeke yet. */
  | { readonly kind: "parent-missing" }
  /** A reply whose parent cannot take replies here (a deleted thread, a reply). */
  | { readonly kind: "parent-refused" }
  /** A reply whose parent Zeke did not carry (nothing to show): settled, never tried again. */
  | { readonly kind: "parent-skipped" };

/**
 * Saves the Slack message `slackTs` of the linked channel as a Zeke
 * message, in one transaction, unless the map knows it: the text already
 * read into Zeke's Markdown (`slackText.ts`), its author, its Slack
 * version (`versionTs`: `edited.ts`, else `ts`), and for a reply the Slack
 * thread's parent `threadTs`, which must be mapped already.
 *
 * After the channel's lock and the link check, it reads the map (`known`
 * for a `ts` it holds, unless Zeke skipped it, whose row it then fills),
 * then the channel's "Keep messages" cutoff (one statement,
 * `retentionFloorMicros`): a message older than it is `expired`, and a
 * reply's parent Zeke does not hold that is older than it is
 * `parent-expired`. The check is here, under the channel's lock, rather
 * than in each caller: every live path that writes a Slack message (a new
 * message, an edit or a reaction of one Zeke never stored, a parent read
 * for its reply) comes through this one write, so none can bring back,
 * or notify about, a message the sweep would delete. A message is kept by
 * its own age, as the sweep deletes it: a young reply of an old parent is
 * written. It finds the parent for a reply (`findSlackReplyParent`: a
 * hidden tombstone takes it, and comes back shown, stamped with the
 * channel's next change),
 * resolves the mentions, takes the channel's next sequence, and writes the
 * message (`insertMessage`), its map row and a row for each of its Slack
 * `files` (`insertSlackFiles`): the file copy copies them after, so the
 * message is written with none of its own yet (its text may be empty when
 * it has files). `onlineUserIds` are read only for a text with `<!here>`.
 */
export const sendSlackMessage = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly versionTs: string;
    readonly clientMessageId: string;
    readonly text: string;
    readonly author: SlackAuthorRef;
    readonly threadTs: string | null;
    readonly alsoInChannel: boolean;
    readonly openInSlackUrl: string | null;
    readonly onlineUserIds: ReadonlyArray<string>;
    readonly files: ReadonlyArray<SlackFileInput>;
    /** Slack's own unfurls of its links (`linkPreviews.ts`); `null` for none. */
    readonly linkPreviews: ReadonlyArray<StoredLinkPreview> | null;
  },
): Effect.Effect<SlackSendOutcome, DatabaseError | SlackLinkChanged | SlackPersonGone, Database> =>
  Effect.gen(function* () {
    if (
      !isSlackTs(input.slackTs) ||
      !isSlackTs(input.versionTs) ||
      (input.threadTs !== null && !isSlackTs(input.threadTs))
    ) {
      return { kind: "known" } as const;
    }
    const claims = mentionClaimsOf(input.text);
    const drizzle = drizzleOf(yield* Database);
    const scope = scopeOf(linked);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, input.slackTs, input.author.slackPersonId);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const tses = input.threadTs === null ? [input.slackTs] : [input.slackTs, input.threadTs];
        const mapped = yield* mappedIn(tx, linked, tses);
        const own = mapped.find((row) => row.slackTs === input.slackTs);
        if (own !== undefined && !own.skipped) {
          return { kind: "known" } as const;
        }
        const floor = yield* retentionFloorMicros(tx, linked);
        if (!isKeptAtSlackTs(floor, input.slackTs)) {
          return { kind: "expired" } as const;
        }
        let parentMessageId: string | null = null;
        let parentWasHidden = false;
        if (input.threadTs !== null) {
          const parent = mapped.find((row) => row.slackTs === input.threadTs);
          const notHeld = parent === undefined || (parent.messageId === null && !parent.skipped);
          if (notHeld && !isKeptAtSlackTs(floor, input.threadTs)) {
            return { kind: "parent-expired" } as const;
          }
          if (parent === undefined) {
            return { kind: "parent-missing" } as const;
          }
          if (parent.skipped) {
            return { kind: "parent-skipped" } as const;
          }
          if (parent.messageId === null) {
            return { kind: "parent-refused" } as const;
          }
          const found = yield* findSlackReplyParent(tx, scope, parent.messageId);
          parentMessageId = found.id;
          parentWasHidden = found.hidden;
        }
        const mentions = yield* resolveMentions(tx, scope, claims, channel.kind, slackWriterPeople);
        const sequence = (yield* readLatestSequence(tx, scope)) + 1;
        const inserted = yield* insertMessage(tx, scope, {
          sequence,
          clientMessageId: input.clientMessageId,
          text: input.text,
          parentMessageId,
          alsoInChannel: parentMessageId !== null && input.alsoInChannel,
          mentions,
          fileCount: 0,
          authorUserId: channel.authorUserId,
          slackAuthorId: input.author.slackPersonId,
          onlineUserIds: input.onlineUserIds,
          linkPreviews: input.linkPreviews,
        });
        if (own === undefined) {
          yield* tx
            .insert(slackMessages)
            .values({
              workspaceId: linked.workspaceId,
              slackChannelId: linked.slackChannelId,
              channelId: linked.channelId,
              slackTs: input.slackTs,
              messageId: inserted.messageId,
              origin: "slack",
              openInSlackUrl: input.openInSlackUrl,
              versionTs: input.versionTs,
            })
            .pipe(Effect.mapError(toDatabaseError));
        } else {
          // A message skipped before that has something to show now.
          yield* tx
            .update(slackMessages)
            .set({
              messageId: inserted.messageId,
              skippedAt: null,
              skipReason: null,
              openInSlackUrl: input.openInSlackUrl,
              versionTs: input.versionTs,
            })
            .where(slackMessageKey(linked, input.slackTs))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const filesQueued =
          (yield* insertSlackFiles(tx, linked, [
            { messageId: inserted.messageId, files: input.files },
          ])).length > 0;
        // A hidden tombstone counted its first reply: it shows again, as
        // "This message was deleted.", so it takes the channel's next
        // change and the catch-up of changes brings it to every app.
        const parentShownChange =
          parentMessageId !== null && parentWasHidden
            ? yield* stampChanged(tx, linked, parentMessageId)
            : null;
        const outcome: SlackSendOutcome = {
          kind: "sent",
          filesQueued,
          parentShownChange,
          sent: {
            message: yield* readMessage(tx, scope, inserted.messageId),
            inserted: true,
            latestSequence: sequence,
            latestPosition: inserted.position,
            conversationPeopleIds: null,
            mentionRows: inserted.mentionRows,
            draftEnded: false,
          },
          place: placeOf(linked, channel.visibility),
        };
        return outcome;
      }),
    ).pipe(
      Effect.catchTags({
        ParentMessageNotFound: () => Effect.succeed({ kind: "parent-refused" } as const),
        ReplyNotAllowed: () => Effect.succeed({ kind: "parent-refused" } as const),
      }),
      // A second consumer saved it between the read and the insert: the
      // channel's lock makes that impossible, but the key is the backstop.
      Effect.catchIf(
        (error) =>
          Predicate.isTagged(error, "DatabaseError") &&
          isUniqueViolation(error, "slack_messages_pkey"),
        () => Effect.succeed({ kind: "known" } as const),
      ),
    );
  }).pipe(Effect.withSpan("sendSlackMessage"));

/**
 * Stamps message `messageId` of the linked channel with the channel's next
 * change, under the channel's lock, and answers it. One statement.
 */
const stampChanged = (tx: Transaction, linked: LinkedChannel, messageId: string) =>
  tx
    .update(messages)
    .set({ change: sql`${latestChangeOf(linked.workspaceId, linked.channelId)} + 1` })
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.workspaceId, linked.workspaceId),
        eq(messages.channelId, linked.channelId),
      ),
    )
    .returning({ change: messages.change })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.change ?? null),
    );

/** The map's primary key for Slack message `slackTs` of the linked channel, in its Zeke channel. */
const slackMessageKey = (linked: LinkedChannel, slackTs: string) =>
  and(
    eq(slackMessages.workspaceId, linked.workspaceId),
    eq(slackMessages.slackChannelId, linked.slackChannelId),
    eq(slackMessages.channelId, linked.channelId),
    eq(slackMessages.slackTs, slackTs),
  );

/** What {@link recordSkippedSlackMessage} did. */
export type SlackSkipOutcome =
  { readonly kind: "recorded" } | { readonly kind: "known" } | { readonly kind: "unlinked" };

/**
 * Records that Zeke did not carry the Slack message `slackTs` of the
 * linked channel (it has nothing to show: no text and no file), unless the
 * map holds it: a map row with no message, a `skipped_at` and the reason
 * `empty`. A reply to it is then settled at once, never tried again, and
 * a later edit that gives it text saves it. One transaction, after the
 * link's locks; the link's `last_seen_ts` stays where it was.
 */
export const recordSkippedSlackMessage = (
  linked: LinkedChannel,
  input: { readonly slackTs: string },
): Effect.Effect<SlackSkipOutcome, DatabaseError | SlackLinkChanged | SlackPersonGone, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs)) {
      return { kind: "known" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const written = yield* tx
          .insert(slackMessages)
          .values({
            workspaceId: linked.workspaceId,
            slackChannelId: linked.slackChannelId,
            channelId: linked.channelId,
            slackTs: input.slackTs,
            messageId: null,
            origin: "slack",
            skippedAt: sql`now()`,
            skipReason: "empty",
          })
          .onConflictDoNothing()
          .returning({ slackTs: slackMessages.slackTs })
          .pipe(Effect.mapError(toDatabaseError));
        return written.length > 0 ? ({ kind: "recorded" } as const) : ({ kind: "known" } as const);
      }),
    );
  }).pipe(Effect.withSpan("recordSkippedSlackMessage"));

/** The Zeke message a Slack `ts` maps to, inside a write, or why there is none. */
const mappedMessage = (tx: Transaction, linked: LinkedChannel, slackTs: string) =>
  Effect.gen(function* () {
    const [mapped] = yield* mappedIn(tx, linked, [slackTs]);
    // A message Zeke did not carry is as good as unknown: the caller saves it if it has something to show now.
    if (mapped === undefined || mapped.skipped) {
      return { kind: "unmapped" } as const;
    }
    if (mapped.messageId === null) {
      return { kind: "gone" } as const;
    }
    const [row] = yield* selectMessages(
      tx,
      scopeOf(linked),
      and(eq(messages.id, mapped.messageId), isNotDeleted),
    ).pipe(Effect.mapError(toDatabaseError));
    return row === undefined
      ? ({ kind: "gone" } as const)
      : ({ kind: "found", row, versionTs: mapped.versionTs } as const);
  });

/** What {@link editSlackMessage} did. */
export type SlackEditOutcome =
  | {
      readonly kind: "edited";
      readonly edited: EditedMessage;
      readonly place: SlackWritePlace;
      /**
       * Whether the server reads its pages now: a message written in Zeke,
       * edited in Slack, keeps Zeke's previews, of its new text's links.
       */
      readonly readsPages: boolean;
    }
  /** The text is the one Zeke has (Slack's language detection sends such changes). */
  | { readonly kind: "unchanged" }
  /** The map holds no such message: the caller decides whether to fetch it. */
  | { readonly kind: "unmapped" }
  /** The message was deleted. */
  | { readonly kind: "gone" }
  | { readonly kind: "unlinked" };

/**
 * Slack's `message_changed`: gives the mapped message the new text, in one
 * transaction, through the edit's own steps (`rewriteMessage`): its
 * mentions resolved again, the channel's next change. Only a `versionTs`
 * (the edit's `edited.ts`) later than the one the map holds applies: an
 * older or the same version is `unchanged`, so a retried edit never
 * writes over a newer one. A version later than Zeke's whose text reads
 * as Zeke has it only moves the version forward.
 */
export const editSlackMessage = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly versionTs: string;
    readonly text: string;
    readonly onlineUserIds: ReadonlyArray<string>;
    /** Slack's unfurls as the change shows them (`linkPreviews.ts`); `null` for none. */
    readonly linkPreviews: ReadonlyArray<StoredLinkPreview> | null;
  },
): Effect.Effect<SlackEditOutcome, DatabaseError | SlackLinkChanged | SlackPersonGone, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs) || !isSlackTs(input.versionTs)) {
      return { kind: "unmapped" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const found = yield* mappedMessage(tx, linked, input.slackTs);
        if (found.kind !== "found") {
          return found;
        }
        if (found.versionTs !== null && !isSlackTsAfter(input.versionTs, found.versionTs)) {
          return { kind: "unchanged" } as const;
        }
        yield* tx
          .update(slackMessages)
          .set({ versionTs: input.versionTs })
          .where(slackMessageKey(linked, input.slackTs))
          .pipe(Effect.mapError(toDatabaseError));
        // Slack holds the line that names the agent below the text; Zeke keeps it beside the text.
        const { sentByAgent } = found.row;
        const text =
          sentByAgent === null ? input.text : withoutSlackAgentLine(input.text, sentByAgent);
        // The same text is no edit: a change of Slack's unfurls alone goes
        // through `setSlackLinkPreviews`, the caller's one other path.
        // One that leaves only the agent's line empties the message, which no edit from Slack does.
        if (found.row.kind !== "text" || found.row.text === text || text.trim() === "") {
          return { kind: "unchanged" } as const;
        }
        const linkPreviews = previewsAfterSlackChange(found.row, input.linkPreviews, text);
        const edited = yield* rewriteMessage(tx, scopeOf(linked), {
          row: found.row,
          kind: channel.kind,
          // Of the message's own words: an agent's name mentions nobody.
          claims: mentionClaimsOf(text),
          text,
          editId: null,
          authorUserId: found.row.authorUserId,
          onlineUserIds: input.onlineUserIds,
          slackPeople: slackWriterPeople,
          ...(linkPreviews === undefined ? {} : { linkPreviews }),
        });
        const outcome: SlackEditOutcome = {
          kind: "edited",
          edited,
          place: placeOf(linked, channel.visibility),
          readsPages:
            found.row.slackAuthorId === null &&
            (linkPreviews ?? []).some((preview) => preview.source === "page"),
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("editSlackMessage"));

/**
 * A message's previews after a change Slack sent, the one rule of what
 * Slack may write there: a message from Slack (a Slack author) takes
 * Slack's unfurls `slackPreviews` as they are; a message written in Zeke,
 * posted to Slack, keeps Zeke's own previews whatever Slack unfurls on its
 * side, of the links of `newText` when its text changed
 * (`editedLinkPreviews`; the server then reads their pages), and as they
 * are otherwise (`undefined`).
 */
const previewsAfterSlackChange = (
  row: MessageRow,
  slackPreviews: ReadonlyArray<StoredLinkPreview> | null,
  newText: string | null,
): ReadonlyArray<StoredLinkPreview> | null | undefined => {
  if (row.slackAuthorId !== null) {
    return slackPreviews;
  }
  return newText === null
    ? undefined
    : editedLinkPreviews(storedLinkPreviewsOfRow(row.linkPreviews), linkPreviewUrlsOf(newText));
};

/** What {@link setSlackLinkPreviews} did. */
export type SlackPreviewsOutcome =
  | { readonly kind: "changed"; readonly change: number; readonly place: SlackWritePlace }
  | { readonly kind: "unchanged" }
  | { readonly kind: "unlinked" };

/**
 * Slack's `message_changed` that keeps the text and changes the unfurls
 * (how Slack adds a link's unfurl after the message): gives the mapped
 * message `linkPreviews` by the one rule ({@link previewsAfterSlackChange}:
 * only a message from Slack takes them), in one transaction after the
 * link's locks, with the channel's next change and nothing else
 * (`stampLinkPreviews`). A message the map does not hold, or deleted, one
 * written in Zeke, or with these very previews, is `unchanged`; the
 * history copy writes an unmapped one with its unfurls. Slack's unfurl
 * changes carry no version of their own: the last one worked wins.
 */
export const setSlackLinkPreviews = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly linkPreviews: ReadonlyArray<StoredLinkPreview> | null;
  },
): Effect.Effect<
  SlackPreviewsOutcome,
  DatabaseError | SlackLinkChanged | SlackPersonGone,
  Database
> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs)) {
      return { kind: "unchanged" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const found = yield* mappedMessage(tx, linked, input.slackTs);
        if (found.kind !== "found" || found.row.kind !== "text") {
          return { kind: "unchanged" } as const;
        }
        const next = previewsAfterSlackChange(found.row, input.linkPreviews, null);
        const change =
          next === undefined ||
          sameLinkPreviews(storedLinkPreviewsOfRow(found.row.linkPreviews), next)
            ? null
            : yield* stampLinkPreviews(
                tx,
                {
                  workspaceId: linked.workspaceId,
                  channelId: linked.channelId,
                  messageId: found.row.id,
                },
                next,
              );
        return change === null
          ? ({ kind: "unchanged" } as const)
          : ({ kind: "changed", change, place: placeOf(linked, channel.visibility) } as const);
      }),
    );
  }).pipe(Effect.withSpan("setSlackLinkPreviews"));

/** What {@link deleteSlackMessage} did. */
export type SlackDeleteOutcome =
  | {
      readonly kind: "deleted";
      readonly deleted: DeletedMessage;
      readonly place: SlackWritePlace;
    }
  /** Unknown to Zeke: recorded, so a late copy of it is skipped. */
  | { readonly kind: "recorded" }
  /** Already deleted. */
  | { readonly kind: "gone" }
  | { readonly kind: "unlinked" };

/**
 * Slack's `message_deleted`: makes the mapped message a tombstone, in one
 * transaction, through the delete's own steps (`tombstoneMessage`). A
 * `ts` the map does not know gets a map row with no message, so a late
 * copy of it (history, a fetch) is skipped.
 */
export const deleteSlackMessage = (
  linked: LinkedChannel,
  input: { readonly slackTs: string },
): Effect.Effect<
  SlackDeleteOutcome,
  DatabaseError | SlackLinkChanged | SlackPersonGone,
  Database
> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs)) {
      return { kind: "gone" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const found = yield* mappedMessage(tx, linked, input.slackTs);
        if (found.kind === "gone") {
          return found;
        }
        if (found.kind === "unmapped") {
          yield* (
            tx
              .insert(slackMessages)
              .values({
                workspaceId: linked.workspaceId,
                slackChannelId: linked.slackChannelId,
                channelId: linked.channelId,
                slackTs: input.slackTs,
                messageId: null,
                origin: "slack",
                deletedAt: sql`now()`,
              })
              // A message Zeke skipped is deleted now: nothing will carry it.
              .onConflictDoUpdate({
                target: [
                  slackMessages.workspaceId,
                  slackMessages.slackChannelId,
                  slackMessages.channelId,
                  slackMessages.slackTs,
                ],
                set: { deletedAt: sql`now()`, skippedAt: null, skipReason: null },
                setWhere: isNull(slackMessages.messageId),
              })
              .pipe(Effect.mapError(toDatabaseError))
          );
          return { kind: "recorded" } as const;
        }
        if (found.row.kind !== "text") {
          return { kind: "gone" } as const;
        }
        // Its files go with it, as a Zeke delete's do (`messageDeletes.ts`):
        // marked `removing` here, their bytes deleted by the server after
        // the commit; its Slack files not copied go with their rows.
        const removedFiles = yield* removeFilesOfMessage(tx, linked, found.row.id);
        yield* dropSlackFilesOf(tx, linked, found.row.id, []);
        const deleted = yield* tombstoneMessage(tx, scopeOf(linked), found.row);
        const outcome: SlackDeleteOutcome = {
          kind: "deleted",
          deleted: { kind: "deleted", ...deleted, removedFiles },
          place: placeOf(linked, channel.visibility),
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("deleteSlackMessage"));

/**
 * Marks every file of message `messageId` of the linked channel
 * `removing`, inside its delete's transaction, and answers what the store
 * holds for them. One statement through `message_files_message_idx`.
 */
const removeFilesOfMessage = (tx: Transaction, linked: LinkedChannel, messageId: string) =>
  tx
    .update(messageFiles)
    .set(markedRemoving)
    .where(
      and(
        eq(messageFiles.workspaceId, linked.workspaceId),
        eq(messageFiles.channelId, linked.channelId),
        eq(messageFiles.messageId, messageId),
        sql`${messageFiles.status} <> 'removing'`,
      ),
    )
    .returning(fileObjectColumns)
    .pipe(Effect.mapError(toDatabaseError));

/** What {@link dropSlackFiles} did. */
export type SlackFilesDropped =
  | {
      readonly kind: "dropped";
      readonly change: number;
      readonly place: SlackWritePlace;
      /** What the store may hold for the copied files that left, for the server to delete. */
      readonly removed: ReadonlyArray<FileObjects>;
    }
  | { readonly kind: "unchanged" }
  | { readonly kind: "unlinked" };

/**
 * A Slack message whose files changed (a file deleted in Slack, which
 * Slack sends as `message_changed` with the files left, a deleted one as
 * a tombstone): the mapped message's Slack files that its Slack message no
 * longer carries (`keep`, the ids it still has) leave it, in one
 * transaction after the link's locks, and the message takes the channel's
 * next change. A copied one's bytes are deleted by the server after the
 * commit (`removed`). Nothing for a message the map does not hold, or one
 * whose files are all still there.
 */
export const dropSlackFiles = (
  linked: LinkedChannel,
  input: { readonly slackTs: string; readonly keep: ReadonlyArray<string> },
): Effect.Effect<SlackFilesDropped, DatabaseError | SlackLinkChanged | SlackPersonGone, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs)) {
      return { kind: "unchanged" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const found = yield* mappedMessage(tx, linked, input.slackTs);
        if (found.kind !== "found") {
          return { kind: "unchanged" } as const;
        }
        const dropped = yield* dropSlackFilesOf(tx, linked, found.row.id, input.keep);
        if (dropped.left === 0) {
          return { kind: "unchanged" } as const;
        }
        const [stamped] = yield* tx
          .update(messages)
          .set({ change: sql`${latestChangeOf(linked.workspaceId, linked.channelId)} + 1` })
          .where(
            and(
              eq(messages.workspaceId, linked.workspaceId),
              eq(messages.channelId, linked.channelId),
              eq(messages.id, found.row.id),
            ),
          )
          .returning({ change: messages.change })
          .pipe(Effect.mapError(toDatabaseError));
        const outcome: SlackFilesDropped = {
          kind: "dropped",
          change: stamped?.change ?? 0,
          place: placeOf(linked, channel.visibility),
          removed: dropped.removed,
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("dropSlackFiles"));

/** What {@link setSlackReaction} did. */
export type SlackReactionOutcome =
  | {
      readonly kind: "changed";
      readonly change: number;
      /** The message as it is now, read after the commit. */
      readonly message: ChannelMessage;
      readonly place: SlackWritePlace;
      /**
       * The member the reaction counts for, read under the person's lock
       * inside the write (`null` for someone only in Slack): who the room
       * is told reacted, never the match read before the write.
       */
      readonly reactorUserId: string | null;
      /** Whether the reaction was added (else taken back). */
      readonly added: boolean;
    }
  /** Added already, not there to take back, or an event no later than the last one applied. */
  | { readonly kind: "unchanged" }
  /**
   * An event whose `event_ts` is the last one applied's but whose change is
   * the other way: which came last cannot be known, so the server reads
   * Slack's reactions again and writes what Slack holds.
   */
  | { readonly kind: "unknown-order" }
  /** A new emoji on a message that carries `maxReactionsPerMessage` already. */
  | { readonly kind: "full" }
  | { readonly kind: "unmapped" }
  | { readonly kind: "gone" }
  | { readonly kind: "unlinked" };

/**
 * Slack's `reaction_added` or `reaction_removed` (`on`): the reactor's
 * reaction `emoji` (already one canonical emoji) on the mapped message, in
 * one transaction. Every Slack reaction is a `slack_reactions` row keyed
 * by its Slack person, whatever their match, counting as the member
 * matched now (`user_id`, read under the person's lock), so taking it back
 * finds it whatever the match did meanwhile.
 *
 * `eventTs` is the event's own `event_ts`: one no later than the last
 * applied to that reaction changes nothing, a reaction taken back stays as
 * a removed row to remember it, and the same `event_ts` the other way
 * answers `unknown-order`. With `readFromSlack`, `on` is what Slack holds
 * now, read again by the server after the event: it applies whatever the
 * order, and `eventTs` (if any) still counts as applied, so an older
 * event retried later changes nothing. A real change
 * stamps the message with the channel's next change, as a reaction does;
 * one that changes nothing writes no change. The limit of different emoji
 * counts Zeke's and Slack's rows.
 */
export const setSlackReaction = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly emoji: string;
    readonly on: boolean;
    readonly reactor: SlackAuthorRef;
    readonly eventTs: string | null;
    readonly readFromSlack: boolean;
  },
): Effect.Effect<
  SlackReactionOutcome,
  DatabaseError | SlackLinkChanged | SlackPersonGone,
  Database
> =>
  Effect.gen(function* () {
    if (
      !isSlackTs(input.slackTs) ||
      !isReaction(input.emoji) ||
      (input.eventTs !== null && !isSlackTs(input.eventTs))
    ) {
      return { kind: "unmapped" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    const scope = scopeOf(linked);
    const written = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null, input.reactor.slackPersonId);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const [mapped] = yield* mappedIn(tx, linked, [input.slackTs]);
        if (mapped === undefined) {
          return { kind: "unmapped" } as const;
        }
        if (mapped.messageId === null) {
          return { kind: "gone" } as const;
        }
        const messageId = mapped.messageId;
        // The member matched now, read under the person's lock, not the
        // reactor's match read before this write.
        const { slackPersonId } = input.reactor;
        const matchedUserId = channel.authorUserId;
        const [facts] = yield* tx
          .execute<{
            readonly kind: string;
            readonly removed: boolean | null;
            readonly event_ts: string | null;
            readonly emoji_count: string | number | null;
            readonly member_reacted: boolean;
          }>(
            sql`select message.kind, own.removed, own.event_ts,
              exists (
                select 1 from ${messageReactions} as pressed
                where pressed.message_id = message.id and pressed.emoji = ${input.emoji}
                  and pressed.user_id = ${matchedUserId}
              ) as member_reacted,
              case when ${input.on} and not exists (
                select 1 from ${messageReactions} as reaction
                where reaction.message_id = message.id and reaction.emoji = ${input.emoji}
                union all
                select 1 from ${slackReactions} as reaction
                where reaction.message_id = message.id and reaction.emoji = ${input.emoji}
                  and not reaction.removed
              ) then (
                select count(distinct every_reaction.emoji) from (
                  select reaction.emoji from ${messageReactions} as reaction
                  where reaction.message_id = message.id
                  union all
                  select reaction.emoji from ${slackReactions} as reaction
                  where reaction.message_id = message.id and not reaction.removed
                ) as every_reaction
              ) end as emoji_count
            from ${messages} as message
            left join ${slackReactions} as own
              on own.message_id = message.id and own.emoji = ${input.emoji}
                and own.slack_person_id = ${slackPersonId}::uuid
            where message.workspace_id = ${linked.workspaceId}::uuid
              and message.channel_id = ${linked.channelId}::uuid
              and message.id = ${messageId}::uuid
              and message.deleted_at is null`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (facts === undefined || facts.kind !== "text") {
          return { kind: "gone" } as const;
        }
        // The member the Slack person counts as may have pressed it in Zeke
        // (sent to Slack as theirs): that is the same reaction, never a second.
        const present = facts.removed === false || facts.member_reacted;
        const lastEventTs = facts.event_ts;
        if (!input.readFromSlack && input.eventTs !== null && lastEventTs !== null) {
          if (input.eventTs === lastEventTs && input.on !== present) {
            return { kind: "unknown-order" } as const;
          }
          if (!isSlackTsAfter(input.eventTs, lastEventTs)) {
            return { kind: "unchanged" } as const;
          }
        }
        const eventTs = laterSlackTs(input.eventTs, lastEventTs);
        if (input.on === present) {
          // Nothing shows differently; the event is remembered all the same.
          // The insert's values only ever land for a reaction Zeke has no
          // Slack row of: a take-back of nothing, or an add of what the
          // member pressed in Zeke (their own press sent to Slack); a
          // removed row, counting as nobody, is what remembers it. An
          // existing row only moves its `event_ts`.
          yield* tx
            .execute(
              sql`insert into ${slackReactions}
                  (workspace_id, channel_id, message_id, emoji, slack_person_id, user_id,
                    removed, event_ts)
                values (${linked.workspaceId}::uuid, ${linked.channelId}::uuid, ${messageId}::uuid,
                  ${input.emoji}, ${slackPersonId}::uuid, null, true, ${eventTs})
                on conflict (message_id, emoji, slack_person_id)
                do update set event_ts = excluded.event_ts`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { kind: "unchanged" } as const;
        }
        if (input.on && Number(facts.emoji_count ?? 0) >= maxReactionsPerMessage) {
          return { kind: "full" } as const;
        }
        // The common table expressions that write, ending with `written`
        // (Postgres takes data-modifying ones at the top level only).
        const writes = input.on
          ? sql`written as (
              insert into ${slackReactions}
                (workspace_id, channel_id, message_id, emoji, slack_person_id, user_id,
                  removed, event_ts, created_at)
              values (${linked.workspaceId}::uuid, ${linked.channelId}::uuid, ${messageId}::uuid,
                ${input.emoji}, ${slackPersonId}::uuid, ${matchedUserId}, false, ${eventTs},
                clock_timestamp())
              on conflict (message_id, emoji, slack_person_id)
              do update set user_id = excluded.user_id, removed = false,
                event_ts = excluded.event_ts, created_at = excluded.created_at
              returning 1
            )`
          : // Taken back in Slack: their Slack row, and their press in Zeke
            // if that is what showed, with the event remembered either way.
            sql`taken_in_zeke as (
                delete from ${messageReactions}
                where message_id = ${messageId}::uuid and emoji = ${input.emoji}
                  and user_id = ${matchedUserId}
                returning 1
              ), taken as (
                insert into ${slackReactions}
                  (workspace_id, channel_id, message_id, emoji, slack_person_id, user_id,
                    removed, event_ts)
                values (${linked.workspaceId}::uuid, ${linked.channelId}::uuid,
                  ${messageId}::uuid, ${input.emoji}, ${slackPersonId}::uuid, null, true, ${eventTs})
                on conflict (message_id, emoji, slack_person_id)
                do update set removed = true, event_ts = excluded.event_ts
                returning 1
              ), written as (
                select 1 from taken_in_zeke union all select 1 from taken
              )`;
        const [stamped] = yield* tx
          .execute<{ readonly change: string | number }>(
            sql`with ${writes}
              update ${messages}
              set change = ${latestChangeOf(linked.workspaceId, linked.channelId)} + 1
              where ${messages.workspaceId} = ${linked.workspaceId}::uuid
                and ${messages.channelId} = ${linked.channelId}::uuid
                and ${messages.id} = ${messageId}::uuid
                and exists (select 1 from written)
              returning ${messages.change} as change`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (stamped === undefined) {
          return yield* Effect.die(new Error("A reaction's write found nothing to change."));
        }
        return {
          kind: "written",
          change: Number(stamped.change),
          messageId,
          place: placeOf(linked, channel.visibility),
          reactorUserId: matchedUserId,
          added: input.on,
        } as const;
      }),
    );
    if (written.kind !== "written") {
      return written;
    }
    const [saved] = yield* selectMessages(drizzle, scope, eq(messages.id, written.messageId)).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (saved === undefined) {
      return { kind: "gone" } as const;
    }
    const outcome: SlackReactionOutcome = {
      kind: "changed",
      change: written.change,
      message: yield* toChannelMessage(drizzle, scope, saved),
      place: written.place,
      reactorUserId: written.reactorUserId,
      added: written.added,
    };
    return outcome;
  }).pipe(Effect.withSpan("setSlackReaction"));

/**
 * The address of the Slack picture of the workspace's Slack person
 * `personId`, for the server to fetch and answer to `member`, or
 * `undefined` when there is no such person, no picture, or `member` may
 * not see it. Whoever may see the People list (`canSeeSlackPeople`: not
 * a guest) sees every Slack person's picture. A guest sees only the
 * picture of a Slack person who wrote a message, or has a reaction, in a
 * channel the guest is in, the only channels a guest reads: one
 * statement, the person by the primary key, then at most
 * {@link guestPictureWalk} of their messages (through
 * `messages_slack_author_idx`) and as many of their reactions (through
 * `slack_reactions_slack_person_idx`), each checked against the guest's
 * `channel_members` row by its primary key, stopping at the first. The
 * walk is capped so a busy app's thousands of messages never make one
 * picture a long read; a person found in none of the rows walked is
 * refused (the same answer as no picture), which a guest of a quiet
 * channel beside a busy one may see as an initial in place of a picture.
 */
/** The most messages, and reactions, of one Slack person a guest's picture check walks. */
const guestPictureWalk = 500;

export const findSlackPersonPicture = (
  member: WorkspaceMember,
  personId: string,
): Effect.Effect<string | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(personId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly image_url: string | null }>(
        slackPictureStatement(member, personId),
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.image_url ?? undefined;
  }).pipe(Effect.withSpan("findSlackPersonPicture"));

/** The statement {@link findSlackPersonPicture} runs, for the tests of its plan. */
export const slackPictureStatement = (member: WorkspaceMember, personId: string) => {
  const inGuestsChannel = (channelId: SQLWrapper) => sql`exists (
    select 1 from ${channelMembers}
    where ${channelMembers.channelId} = ${channelId} and ${channelMembers.userId} = ${member.userId})`;
  const seen = canSeeSlackPeople(member.role)
    ? sql``
    : sql`and (exists (
        select 1 from (
          select authored.channel_id from ${messages} as authored
          where authored.slack_author_id = person.id
            and authored.workspace_id = ${member.workspaceId}::uuid
            and authored.deleted_at is null
          limit ${guestPictureWalk}
        ) as authored
        where ${inGuestsChannel(sql`authored.channel_id`)}
      ) or exists (
        select 1 from (
          select reacted.channel_id from ${slackReactions} as reacted
          where reacted.slack_person_id = person.id
            and reacted.workspace_id = ${member.workspaceId}::uuid
            and not reacted.removed
          limit ${guestPictureWalk}
        ) as reacted
        where ${inGuestsChannel(sql`reacted.channel_id`)}
      ) or exists (
        select 1 from ${conversationSlackPeople} as dm_person
        where dm_person.workspace_id = ${member.workspaceId}::uuid
          and dm_person.slack_person_id = person.id
          and ${inGuestsChannel(sql`dm_person.channel_id`)}
      ))`;
  return sql`select person.image_url from ${slackPeople} as person
    where person.id = ${personId}::uuid
      and person.workspace_id = ${member.workspaceId}::uuid
      ${seen}`;
};

/** A Slack user a message names, as {@link findSlackPeopleNamed} found them. */
export interface SlackPersonNamed {
  /** Their Slack person's id in Zeke (`slack_people.id`). */
  readonly id: string;
  readonly slackUserId: string;
  readonly name: string;
  /** The active member matched to them, if any. */
  readonly matchedUserId: string | null;
}

/** The most Slack users a message's names are looked up for; the rest read as unknown. */
export const namedMaxPeople = 100;

/**
 * The people of the linked channel's workspace that `slackUserIds` name, for
 * reading a message's `<@U…>`: one statement through `slack_people`'s
 * unique index, at most {@link namedMaxPeople} of them.
 */
export const findSlackPeopleNamed = (
  linked: LinkedChannel,
  slackUserIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SlackPersonNamed>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = slackUserIds.filter(isSlackIdShape).slice(0, namedMaxPeople);
    if (ids.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        id: slackPeople.id,
        slackUserId: slackPeople.slackUserId,
        name: slackPeople.name,
        matchedUserId: workspaceMembers.userId,
      })
      .from(slackPeople)
      .leftJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
          eq(workspaceMembers.userId, slackPeople.matchedUserId),
          activeMember,
        ),
      )
      .where(
        and(eq(slackPeople.workspaceId, linked.workspaceId), inArray(slackPeople.slackUserId, ids)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.flatMap((row) =>
      row.slackUserId === null
        ? []
        : [
            {
              id: row.id,
              slackUserId: row.slackUserId,
              name: row.name,
              matchedUserId: row.matchedUserId,
            },
          ],
    );
  }).pipe(Effect.withSpan("findSlackPeopleNamed"));
