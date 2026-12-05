import { grantsDmSync } from "@zeke/shared/slackDms";
import { slackFileDownloadReasons, slackFilesPerMessage } from "@zeke/shared/slackFiles";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "../Database.ts";
import type { ChannelAccess, NoChannelAccess } from "../channels.ts";
import { MessageFileNotFound } from "../messageFileRows.ts";
import { checkCanRead } from "../messageRows.ts";
import {
  messages,
  slackAccounts,
  slackDmSyncLinks,
  slackDmSyncs,
  slackFiles,
  slackPeople,
  slackWorkspaces,
} from "../schema.ts";
import { findLinkedChannelOfLink, type LinkedChannel } from "./slackLinks.ts";
import type { SlackReadToken } from "./slackPeopleReads.ts";
import { uuidShape } from "../workspaces.ts";

/**
 * Downloading a Slack file left in Slack (`slack_files` in `in-slack`
 * with a reason of `slackFileDownloadReasons`): the server streams its
 * bytes from Slack's file host to the person, with a connected account's
 * token, and keeps nothing (`apps/server/src/slack/slackFileDownloads.ts`).
 *
 * {@link findSlackFileToDownload} takes the person's `ChannelAccess`, as
 * every read of a channel's messages does: whoever can read the channel
 * may download a file of a message they can read there. It is the only
 * way to the {@link SlackFileToDownload} the server reads Slack for, and
 * it answers the link's {@link LinkedChannel} only while the link is
 * active, its Zeke channel is the one the person reads, and a private
 * Slack channel is not linked to a public Zeke channel (whose readers
 * Slack never let in).
 *
 * Exception to design decision 1, as the file copy's: the tokens that
 * read the file belong to other people of the workspace. Which accounts
 * may be used is decided from our own rows alone, through that
 * `LinkedChannel`: {@link findSlackAuthorReader}, the connected account
 * of the message's Slack author in the link's Slack team, and
 * `listSlackChannelReaders` (`slackMessages.ts`), the accounts that may
 * read the linked Slack channel. Slack then decides whether that person
 * may see the file (`files.info`): a token never reads anything for the
 * person but that one file, and its bytes are never stored.
 *
 * Nothing here writes, locks or logs; both reads are one statement by
 * primary keys or unique indexes.
 */

/** A Slack file left in Slack that the person may download, with the link to read it through. */
export interface SlackFileToDownload {
  readonly linked: LinkedChannel;
  readonly slackFileId: string;
  /** The name it is stored under (`slack_files.name`), as Zeke cleaned it. */
  readonly name: string;
  /** Slack's word for its size when the message was written; `null` when it gave none. */
  readonly size: number | null;
  /** The Slack user id of the message's author, when Zeke knows one. */
  readonly authorSlackUserId: string | null;
}

/**
 * The Slack file at `position` of message `messageId`, for someone who
 * can read the channel (`canReadChannel`, else the channel check's
 * `NoChannelAccess`): a message from Slack of this channel, not deleted,
 * whose file is left in Slack for a reason that may be downloaded, of an
 * active link of this very channel that does not pair a private Slack
 * channel with a public Zeke one. Everything else is one
 * {@link MessageFileNotFound}: an unknown or malformed id or position,
 * another channel's or workspace's message, a deleted one, a Zeke
 * message, a file copied, on its way, remote or of a link that stopped.
 * Two statements: the file with its message and author, then the link.
 */
export const findSlackFileToDownload = (
  access: ChannelAccess,
  input: { readonly messageId: string; readonly position: number },
): Effect.Effect<
  SlackFileToDownload,
  NoChannelAccess | MessageFileNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* checkCanRead(access);
    if (
      !uuidShape.test(input.messageId) ||
      !Number.isInteger(input.position) ||
      input.position < 0 ||
      input.position >= slackFilesPerMessage
    ) {
      return yield* new MessageFileNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        linkId: slackFiles.linkId,
        slackFileId: slackFiles.slackFileId,
        name: slackFiles.name,
        size: slackFiles.size,
        authorSlackUserId: slackPeople.slackUserId,
      })
      .from(slackFiles)
      .innerJoin(
        messages,
        and(eq(messages.id, slackFiles.messageId), eq(messages.channelId, slackFiles.channelId)),
      )
      .leftJoin(
        slackPeople,
        and(
          eq(slackPeople.id, messages.slackAuthorId),
          eq(slackPeople.workspaceId, messages.workspaceId),
        ),
      )
      .where(
        and(
          eq(slackFiles.messageId, input.messageId),
          eq(slackFiles.position, input.position),
          eq(slackFiles.channelId, access.channelId),
          eq(slackFiles.workspaceId, access.workspaceId),
          eq(slackFiles.state, "in-slack"),
          inArray(slackFiles.reason, [...slackFileDownloadReasons]),
          isNull(messages.deletedAt),
          isNotNull(messages.slackAuthorId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new MessageFileNotFound();
    }
    const linked = yield* findLinkedChannelOfLink(row.linkId);
    if (
      typeof linked === "string" ||
      linked.channelId !== access.channelId ||
      linked.workspaceId !== access.workspaceId ||
      (linked.slackChannelPrivate && linked.channelVisibility === "public")
    ) {
      return yield* new MessageFileNotFound();
    }
    return {
      linked,
      slackFileId: row.slackFileId,
      name: row.name,
      size: row.size,
      authorSlackUserId: row.authorSlackUserId,
    };
  }).pipe(Effect.withSpan("findSlackFileToDownload"));

/**
 * The connected account of Slack user `authorSlackUserId` in the linked
 * channel's workspace, of the link's Slack team, with its token:
 * `undefined` when they have none (never connected, revoked, or another
 * Slack team's person). One statement, through the connected Slack user's
 * unique index.
 */
export const findSlackAuthorReader = (
  linked: LinkedChannel,
  authorSlackUserId: string,
): Effect.Effect<SlackReadToken | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const base = drizzle
      .select({
        userId: slackAccounts.userId,
        slackUserId: slackAccounts.slackUserId,
        scopes: slackAccounts.scopes,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
      })
      .from(slackAccounts)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackAccounts.workspaceId),
          eq(slackWorkspaces.slackTeamId, slackAccounts.slackTeamId),
          eq(slackWorkspaces.status, "connected"),
          linked.isDm ? eq(slackWorkspaces.allowDmSync, true) : undefined,
        ),
      )
      .$dynamic();
    const withAccess = linked.isDm
      ? base
          .innerJoin(
            slackDmSyncs,
            and(
              eq(slackDmSyncs.workspaceId, slackAccounts.workspaceId),
              eq(slackDmSyncs.userId, slackAccounts.userId),
              eq(slackDmSyncs.state, "active"),
            ),
          )
          .innerJoin(
            slackDmSyncLinks,
            and(
              eq(slackDmSyncLinks.workspaceId, slackAccounts.workspaceId),
              eq(slackDmSyncLinks.userId, slackAccounts.userId),
              eq(slackDmSyncLinks.linkId, linked.linkId),
              eq(slackDmSyncLinks.state, "active"),
            ),
          )
      : base;
    const [row] = yield* withAccess
      .where(
        and(
          eq(slackAccounts.workspaceId, linked.workspaceId),
          eq(slackAccounts.slackUserId, authorSlackUserId),
          eq(slackAccounts.slackTeamId, linked.teamId),
          eq(slackAccounts.status, "connected"),
        ),
      )
      .orderBy(asc(slackAccounts.connectedAt))
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (
      row === undefined ||
      row.ciphertext === null ||
      row.iv === null ||
      row.keyVersion === null ||
      (linked.isDm && !grantsDmSync(row.scopes))
    ) {
      return undefined;
    }
    return {
      userId: row.userId,
      slackUserId: row.slackUserId,
      scopes: row.scopes,
      token: { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion },
    };
  }).pipe(Effect.withSpan("findSlackAuthorReader"));
