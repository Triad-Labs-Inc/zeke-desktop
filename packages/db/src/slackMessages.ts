import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { maxReactionsPerMessage, reactionEmojiOf } from "@zeke/shared/reactionEmoji";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelScope } from "./channels.ts";
import { latestChangeOf } from "./latestSequence.ts";
import { resolveMentions } from "./mentions.ts";
import { type DeletedMessage, tombstoneMessage } from "./messageDeletes.ts";
import { type EditedMessage, rewriteMessage } from "./messageEdits.ts";
import {
  type ChannelMessage,
  readLatestSequence,
  selectMessages,
  toChannelMessage,
} from "./messageRows.ts";
import { insertMessage, readMessage, type SentMessage } from "./messages.ts";
import {
  type ChannelVisibility,
  channels,
  isNotDeleted,
  messageReactions,
  messages,
  slackAccounts,
  slackChannelMembers,
  slackChannels,
  slackLinks,
  slackMessages,
  slackPeople,
  slackPersonNameMaxLength,
  slackReactions,
  slackWorkspaces,
  workspaceMembers,
} from "./schema.ts";
import { lockMatchedMember } from "./slackAuthors.ts";
import { isSlackIdShape } from "./slackChannels.ts";
import type { LinkedChannel } from "./slackLinks.ts";
import { lockSlackOf } from "./slackLock.ts";
import type { SlackReadToken } from "./slackPeopleReads.ts";
import { findReplyParent } from "./threads.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";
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
 * - One Slack message is one Zeke message: the map's primary key
 *   `(workspace, Slack channel, ts)` is written in the message's own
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
 * Lock order (steps 2, 12, 14 and 15 of the one list in the header of
 * `slackConnections.ts`): the channel row (`for update`), then the link
 * row, then `slack_messages`, then the channel's messages and reactions;
 * never a member row, since no member acts, and never the Slack lock. The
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
}

const placeOf = (linked: LinkedChannel, visibility: ChannelVisibility): SlackWritePlace => ({
  workspaceId: linked.workspaceId,
  channelId: linked.channelId,
  visibility,
});

/** A Slack `ts`: seconds, a dot and a fraction. Anything else is never stored. */
const slackTsPattern = /^\d{1,12}\.\d{1,9}$/;

export const isSlackTs = (ts: string) => slackTsPattern.test(ts);

/**
 * The reader a Slack write reads its messages as: nobody. A Slack event
 * acts for no member, and the message helpers read a few facts for their
 * reader (whether a message mentions them, their reactions, their thread
 * position): no user id is empty, so every one of those reads answers
 * "not them", which is what a write that tells the room needs.
 */
const nobody = "";

/** The scope the message helpers read with: the channel's ids, read as {@link nobody}. */
const scopeOf = (linked: LinkedChannel): ChannelScope => ({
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
      .select({ slackPersonId: slackPeople.id, matchedUserId: workspaceMembers.userId })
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
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, linked.workspaceId);
        const [found] = yield* tx
          .select({ slackPersonId: slackPeople.id })
          .from(slackPeople)
          .where(
            and(
              eq(slackPeople.workspaceId, linked.workspaceId),
              app.slackUserId === null
                ? eq(slackPeople.botId, app.botId)
                : sql`(${slackPeople.botId} = ${app.botId} or ${slackPeople.slackUserId} = ${app.slackUserId})`,
            ),
          )
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        if (found !== undefined) {
          return { slackPersonId: found.slackPersonId, matchedUserId: null };
        }
        const name = cleanSlackText(app.name, slackPersonNameMaxLength) || "Slack app";
        const imageUrl =
          app.imageUrl !== null &&
          app.imageUrl.startsWith("https://") &&
          app.imageUrl.length <= 1024
            ? app.imageUrl
            : null;
        const [inserted] = yield* tx
          .insert(slackPeople)
          .values({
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
          })
          .returning({ slackPersonId: slackPeople.id })
          .pipe(Effect.mapError(toDatabaseError));
        return inserted === undefined
          ? undefined
          : { slackPersonId: inserted.slackPersonId, matchedUserId: null };
      }),
    );
  }).pipe(Effect.withSpan("saveSlackApp"));

/** A connected account's token that may read the linked channel, those in it first. */
export interface SlackChannelReader extends SlackReadToken {
  /** Whether Zeke last read them as a member of the Slack channel. */
  readonly inChannel: boolean;
}

/**
 * The connected accounts' tokens that may read the linked channel: those
 * Zeke knows are in it first, then, for a public channel, everyone else
 * (a user token reads every public channel's history,
 * https://docs.slack.dev/reference/methods/conversations.history). One
 * statement.
 */
export const listSlackChannelReaders = (
  linked: LinkedChannel,
): Effect.Effect<ReadonlyArray<SlackChannelReader>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        userId: slackAccounts.userId,
        slackUserId: slackAccounts.slackUserId,
        scopes: slackAccounts.scopes,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
        inChannel: sql<boolean>`(${slackChannelMembers.slackUserId} is not null)`,
        isPrivate: slackChannels.isPrivate,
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
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackAccounts.workspaceId),
          eq(slackChannels.slackChannelId, linked.slackChannelId),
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
      row.ciphertext === null ||
      row.iv === null ||
      row.keyVersion === null ||
      (row.isPrivate && !row.inChannel)
        ? []
        : [
            {
              userId: row.userId,
              slackUserId: row.slackUserId,
              scopes: row.scopes,
              inChannel: row.inChannel,
              token: { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion },
            },
          ],
    );
  }).pipe(Effect.withSpan("listSlackChannelReaders"));

/**
 * The visibility of the linked Zeke channel, or `undefined` when it is
 * gone: one statement by the primary key, for an event Slack delivered as
 * a private channel's.
 */
export const linkedChannelVisibility = (
  linked: LinkedChannel,
): Effect.Effect<ChannelVisibility | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ visibility: channels.visibility })
      .from(channels)
      .where(and(eq(channels.id, linked.channelId), eq(channels.workspaceId, linked.workspaceId)))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.visibility;
  }).pipe(Effect.withSpan("linkedChannelVisibility"));

/** The Zeke messages the map holds for these Slack `ts`es, and the ones known deleted. */
export interface SlackMapped {
  readonly slackTs: string;
  /** `null` for a Slack message deleted before Zeke saw it. */
  readonly messageId: string | null;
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

const mappedIn = (
  db: Transaction | ReturnType<typeof drizzleOf>,
  linked: LinkedChannel,
  tses: ReadonlyArray<string>,
) =>
  db
    .select({ slackTs: slackMessages.slackTs, messageId: slackMessages.messageId })
    .from(slackMessages)
    .where(
      and(
        eq(slackMessages.workspaceId, linked.workspaceId),
        eq(slackMessages.slackChannelId, linked.slackChannelId),
        inArray(slackMessages.slackTs, [...tses]),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Inside a write's transaction: locks the linked channel's row, then
 * checks that its link is still active for a workspace still connected to
 * the event's Slack team, moving the link's `last_seen_ts` forward to
 * `seenTs` when given (the newest Slack message synced, for copying what
 * was missed when the pair is linked again). Answers the channel's kind
 * and visibility, or `undefined` when the link is gone.
 *
 * With `slackPersonId` (a message's author, a reaction's reactor), it also
 * answers the active member matched to that Slack person now
 * (`authorUserId`, `null` for someone only in Slack), read under a share
 * lock of the person's row (step 8, before the link's row): a match that
 * changes meanwhile either waits for this write to commit, so its rewrite
 * (`slackAuthors.ts`) finds the row, or commits first and is read here.
 * `matched_user_id` alone never decides: the member must be active.
 */
const lockLinked = (
  tx: Transaction,
  linked: LinkedChannel,
  seenTs: string | null,
  slackPersonId?: string,
) =>
  Effect.gen(function* () {
    const [channel] = yield* tx
      .select({ kind: channels.kind, visibility: channels.visibility })
      .from(channels)
      .where(and(eq(channels.id, linked.channelId), eq(channels.workspaceId, linked.workspaceId)))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    if (channel === undefined) {
      return undefined;
    }
    const authorUserId =
      slackPersonId === undefined ? null : yield* lockAuthorNow(tx, linked, slackPersonId);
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
      : { kind: channel.kind, visibility: channel.visibility, authorUserId };
  });

/** The member matched to the linked workspace's Slack person now, under a share lock. */
const lockAuthorNow = (tx: Transaction, linked: LinkedChannel, slackPersonId: string) =>
  lockMatchedMember(tx, linked.workspaceId, slackPersonId);

/** What {@link sendSlackMessage} did. */
export type SlackSendOutcome =
  | {
      readonly kind: "sent";
      readonly sent: SentMessage;
      readonly place: SlackWritePlace;
    }
  /** The map already holds this `ts` (a second delivery), or it was deleted first. */
  | { readonly kind: "known" }
  /** The channel is no longer linked, or the workspace no longer connected. */
  | { readonly kind: "unlinked" }
  /** A reply whose parent is not in Zeke yet. */
  | { readonly kind: "parent-missing" }
  /** A reply whose parent cannot take replies here (a deleted thread, a reply). */
  | { readonly kind: "parent-refused" };

/**
 * Saves the Slack message `slackTs` of the linked channel as a Zeke
 * message, in one transaction, unless the map knows it: the text already
 * read into Zeke's Markdown (`slackText.ts`), its author, and for a reply
 * the Slack thread's parent `threadTs`, which must be mapped already.
 *
 * After the channel's lock and the link check, it reads the map (`known`
 * for a `ts` it holds), finds the parent for a reply (`findReplyParent`),
 * resolves the mentions, takes the channel's next sequence, and writes the
 * message (`insertMessage`) and its map row. `onlineUserIds` are read only
 * for a text with `<!here>`.
 */
export const sendSlackMessage = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly clientMessageId: string;
    readonly text: string;
    readonly author: SlackAuthorRef;
    readonly threadTs: string | null;
    readonly alsoInChannel: boolean;
    readonly openInSlackUrl: string | null;
    readonly onlineUserIds: ReadonlyArray<string>;
  },
): Effect.Effect<SlackSendOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs) || (input.threadTs !== null && !isSlackTs(input.threadTs))) {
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
        if (mapped.some((row) => row.slackTs === input.slackTs)) {
          return { kind: "known" } as const;
        }
        let parentMessageId: string | null = null;
        if (input.threadTs !== null) {
          const parent = mapped.find((row) => row.slackTs === input.threadTs);
          if (parent === undefined) {
            return { kind: "parent-missing" } as const;
          }
          if (parent.messageId === null) {
            return { kind: "parent-refused" } as const;
          }
          parentMessageId = yield* findReplyParent(tx, scope, parent.messageId);
        }
        const mentions = yield* resolveMentions(tx, scope, claims, channel.kind);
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
        });
        yield* tx
          .insert(slackMessages)
          .values({
            workspaceId: linked.workspaceId,
            slackChannelId: linked.slackChannelId,
            slackTs: input.slackTs,
            messageId: inserted.messageId,
            origin: "slack",
            openInSlackUrl: input.openInSlackUrl,
          })
          .pipe(Effect.mapError(toDatabaseError));
        const outcome: SlackSendOutcome = {
          kind: "sent",
          sent: {
            message: yield* readMessage(tx, scope, inserted.messageId),
            latestSequence: sequence,
            conversationPeopleIds: null,
            mentionRows: inserted.mentionRows,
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
        (error) => isUniqueViolation(error, "slack_messages_pkey"),
        () => Effect.succeed({ kind: "known" } as const),
      ),
    );
  }).pipe(Effect.withSpan("sendSlackMessage"));

/** The Zeke message a Slack `ts` maps to, inside a write, or why there is none. */
const mappedMessage = (tx: Transaction, linked: LinkedChannel, slackTs: string) =>
  Effect.gen(function* () {
    const [mapped] = yield* mappedIn(tx, linked, [slackTs]);
    if (mapped === undefined) {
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
    return row === undefined ? ({ kind: "gone" } as const) : ({ kind: "found", row } as const);
  });

/** What {@link editSlackMessage} did. */
export type SlackEditOutcome =
  | { readonly kind: "edited"; readonly edited: EditedMessage; readonly place: SlackWritePlace }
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
 * mentions resolved again, the channel's next change.
 */
export const editSlackMessage = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly text: string;
    readonly onlineUserIds: ReadonlyArray<string>;
  },
): Effect.Effect<SlackEditOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs)) {
      return { kind: "unmapped" } as const;
    }
    const claims = mentionClaimsOf(input.text);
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
        if (found.row.kind !== "text" || found.row.text === input.text) {
          return { kind: "unchanged" } as const;
        }
        const edited = yield* rewriteMessage(tx, scopeOf(linked), {
          row: found.row,
          kind: channel.kind,
          claims,
          text: input.text,
          editId: null,
          authorUserId: found.row.authorUserId,
          onlineUserIds: input.onlineUserIds,
        });
        const outcome: SlackEditOutcome = {
          kind: "edited",
          edited,
          place: placeOf(linked, channel.visibility),
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("editSlackMessage"));

/** What {@link deleteSlackMessage} did. */
export type SlackDeleteOutcome =
  | {
      readonly kind: "deleted";
      readonly deleted: Omit<DeletedMessage, "removedFiles">;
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
): Effect.Effect<SlackDeleteOutcome, DatabaseError, Database> =>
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
          yield* tx
            .insert(slackMessages)
            .values({
              workspaceId: linked.workspaceId,
              slackChannelId: linked.slackChannelId,
              slackTs: input.slackTs,
              messageId: null,
              origin: "slack",
              deletedAt: sql`now()`,
            })
            .onConflictDoNothing()
            .pipe(Effect.mapError(toDatabaseError));
          return { kind: "recorded" } as const;
        }
        if (found.row.kind !== "text") {
          return { kind: "gone" } as const;
        }
        const deleted = yield* tombstoneMessage(tx, scopeOf(linked), found.row);
        const outcome: SlackDeleteOutcome = {
          kind: "deleted",
          deleted,
          place: placeOf(linked, channel.visibility),
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("deleteSlackMessage"));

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
    }
  /** Added already, or not there to take back. */
  | { readonly kind: "unchanged" }
  /** A new emoji on a message that carries `maxReactionsPerMessage` already. */
  | { readonly kind: "full" }
  | { readonly kind: "unmapped" }
  | { readonly kind: "gone" }
  | { readonly kind: "unlinked" };

/**
 * Slack's `reaction_added` or `reaction_removed` (`on`): the reactor's
 * reaction `emoji` (already one canonical emoji) on the mapped message, in
 * one transaction. A matched member's is a `message_reactions` row, as
 * their own press would make; someone only in Slack's a `slack_reactions`
 * row. A real change stamps the message with the channel's next change,
 * as a reaction does; one that changes nothing writes nothing. The limit
 * of different emoji counts both kinds of rows.
 */
export const setSlackReaction = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly emoji: string;
    readonly on: boolean;
    readonly reactor: SlackAuthorRef;
  },
): Effect.Effect<SlackReactionOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs) || reactionEmojiOf(input.emoji) !== input.emoji) {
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
        const mine =
          matchedUserId === null
            ? sql`exists (select 1 from ${slackReactions} as reaction
                where reaction.message_id = message.id and reaction.emoji = ${input.emoji}
                  and reaction.slack_person_id = ${slackPersonId}::uuid)`
            : sql`exists (select 1 from ${messageReactions} as reaction
                where reaction.message_id = message.id and reaction.emoji = ${input.emoji}
                  and reaction.user_id = ${matchedUserId})`;
        const [facts] = yield* tx
          .execute<{
            readonly kind: string;
            readonly mine: boolean;
            readonly emoji_count: string | number | null;
          }>(
            sql`select message.kind, ${mine} as mine,
              case when ${input.on} and not exists (
                select 1 from ${messageReactions} as reaction
                where reaction.message_id = message.id and reaction.emoji = ${input.emoji}
                union all
                select 1 from ${slackReactions} as reaction
                where reaction.message_id = message.id and reaction.emoji = ${input.emoji}
              ) then (
                select count(distinct every_reaction.emoji) from (
                  select reaction.emoji from ${messageReactions} as reaction
                  where reaction.message_id = message.id
                  union all
                  select reaction.emoji from ${slackReactions} as reaction
                  where reaction.message_id = message.id
                ) as every_reaction
              ) end as emoji_count
            from ${messages} as message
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
        if (input.on === facts.mine) {
          return { kind: "unchanged" } as const;
        }
        if (input.on && Number(facts.emoji_count ?? 0) >= maxReactionsPerMessage) {
          return { kind: "full" } as const;
        }
        const row =
          matchedUserId === null
            ? input.on
              ? sql`insert into ${slackReactions}
                  (workspace_id, channel_id, message_id, emoji, slack_person_id, created_at)
                values (${linked.workspaceId}::uuid, ${linked.channelId}::uuid, ${messageId}::uuid,
                  ${input.emoji}, ${slackPersonId}::uuid, clock_timestamp())
                returning 1`
              : sql`delete from ${slackReactions}
                where message_id = ${messageId}::uuid and emoji = ${input.emoji}
                  and slack_person_id = ${slackPersonId}::uuid
                returning 1`
            : input.on
              ? sql`insert into ${messageReactions}
                  (workspace_id, channel_id, message_id, emoji, user_id, created_at)
                values (${linked.workspaceId}::uuid, ${linked.channelId}::uuid, ${messageId}::uuid,
                  ${input.emoji}, ${matchedUserId}, clock_timestamp())
                returning 1`
              : sql`delete from ${messageReactions}
                where message_id = ${messageId}::uuid and emoji = ${input.emoji}
                  and user_id = ${matchedUserId}
                returning 1`;
        const [stamped] = yield* tx
          .execute<{ readonly change: string | number }>(
            sql`with written as (${row})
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
    };
    return outcome;
  }).pipe(Effect.withSpan("setSlackReaction"));

/**
 * The address of the Slack picture of the workspace's Slack person
 * `personId`, for the server to fetch and answer to `member` (any active
 * member: whoever reads the messages of a linked channel sees its authors'
 * pictures), or `undefined` when there is no such person or no picture.
 * One statement by the primary key.
 */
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
      .select({ imageUrl: slackPeople.imageUrl })
      .from(slackPeople)
      .where(and(eq(slackPeople.id, personId), eq(slackPeople.workspaceId, member.workspaceId)))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.imageUrl ?? undefined;
  }).pipe(Effect.withSpan("findSlackPersonPicture"));

/** A Slack user a message names, as {@link findSlackPeopleNamed} found them. */
export interface SlackPersonNamed {
  readonly slackUserId: string;
  readonly name: string;
  /** The active member matched to them, if any. */
  readonly matchedUserId: string | null;
}

/** The most Slack users a message's names are looked up for; the rest read as unknown. */
const namedMaxPeople = 100;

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
        : [{ slackUserId: row.slackUserId, name: row.name, matchedUserId: row.matchedUserId }],
    );
  }).pipe(Effect.withSpan("findSlackPeopleNamed"));
