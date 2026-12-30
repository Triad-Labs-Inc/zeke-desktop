import { grantsDmSync } from "@zeke/shared/slackDms";
import { slackLengthOf, slackTextMaxLength } from "@zeke/shared/slackText";
import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRow, stampMessage } from "../channelRowLock.ts";
import {
  type ChannelAccess,
  ChannelArchived,
  type ChannelScope,
  lockChannel,
} from "../channels.ts";
import {
  type ChannelVisibility,
  channels,
  messages,
  slackAccounts,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackOutbound,
  type slackOutboundFailures,
  type slackOutboundPosters,
  slackPeople,
  slackWorkspaces,
  users,
} from "../schema.ts";
import type { EncryptedSlackToken } from "./slackConnections.ts";
import { dmOutboundAllowedSql } from "./slackDmOutboundRule.ts";
import { findLinkedChannelOfLink, type LinkedChannel } from "./slackLinks.ts";
import { uuidShape } from "../workspaces.ts";

/** A Slack `ts`, as `slack_outbound_ts_check` takes it (`isSlackTs` in `slackMessages.ts`). */
const isSlackTs = (ts: string) => /^\d{1,12}\.\d{1,9}$/.test(ts);

/**
 * What Zeke writes to Slack as a member (`slack_outbound`): the jobs a
 * Zeke write in a channel synced with Slack leaves for the live queue's
 * consumer (`slackOutbound.ts` in `apps/server`), which posts each with
 * the author's own Slack token, or, for someone with no connected account
 * where `SLACK_BOT=on`, with the Zeke Sync bot's token under the author's
 * Zeke name (never as itself); a message that came from Slack is never
 * posted back, since only the writes of `messages.ts`, `messageEdits.ts`,
 * `messageDeletes.ts` and `messageReactions.ts` make jobs, and the Slack
 * writer (`slackMessages.ts`) makes none.
 *
 * - A channel is synced ({@link slackSyncOf}) while it has an active link
 *   of a connected workspace whose Slack channel is not gone, deleted or
 *   archived, and not private with a public Zeke channel: exactly when
 *   `findLinkedChannel` would carry Slack's messages into it. There, every
 *   write needs someone to go as ({@link SlackAccountNeeded} otherwise), a
 *   message or an edit at most `slackTextMaxLength` characters as Slack's
 *   text ({@link SlackTextTooLong}), and the write's own transaction
 *   inserts its job, with who it goes as (`poster`), decided there once
 *   and never changed (but Try again on a post that never went decides
 *   again):
 *   - a new message ({@link checkSlackPost}): the writer's own connected
 *     account; else, with the bot on, the Zeke Sync bot where it may post
 *     ({@link SlackSyncBot.canPost}); an agent always the bot;
 *   - an edit or a delete ({@link checkSlackChange}): the token that
 *     posted it, so a bot post is changed by the bot even once its author
 *     connected, and one posted as its author needs their account
 *     (`postedAsYou`);
 *   - a reaction ({@link slackReactionAs}): the writer's own account;
 *     without one, where the bot posts for them, it stays in Zeke (the bot
 *     never reacts); taking one's own back needs none.
 *   With the bot off (`botOn` false, the default) the bot is never chosen
 *   and every rule is as before it.
 * - Every new message gets its post job, and the consumer decides what can
 *   go: a reply whose thread is not in Slack fails with its reason, so the
 *   author is told. A message with files posts them with its text, one
 *   upload a run ({@link recordSlackUpload}), then shares them all in one
 *   message ({@link markSlackFilesShared}); Slack's answer names no
 *   message, so the post is mapped by `files.info`'s shares or by Slack's
 *   event of it, known by its files. An
 *   edit, a delete or a reaction gets one only for a message in Slack, or
 *   on its way ({@link isInSlack}).
 * - A job names the message and the Slack user it goes as at the write
 *   (the author's, or the bot's); the consumer reads the text and the
 *   reaction from Zeke when it runs, so the newest is what Slack gets, and
 *   posts only with that Slack user's token ({@link findSlackJobToken}).
 * - A message's jobs run in order, and an author's posts in a link too
 *   ({@link claimSlackJobs} waits for every earlier one still out), at
 *   most {@link slackJobMaxAttempts} times. A message holds at most one
 *   post still to do (`slack_outbound_open_post_idx`).
 * - Every step of a consumer after its claim checks that the claim is
 *   still its own (`claimedAs`, by the job's `claim_seq`, which every
 *   claim moves up and nothing moves down: `attempts` goes back down when
 *   a wait gives its try back), so a consumer that ran past its lease
 *   writes nothing.
 * - Echoes. Slack sends the events of the person's own posts back:
 *   {@link listSlackPostsOut} finds the posts whose call may be out, for
 *   the event of one to wait for the answer or be adopted
 *   ({@link adoptSlackPost}) when the answer was lost;
 *   {@link isSlackEditEcho} and {@link isSlackReactionEcho} know the
 *   events of an edit or a reaction Zeke made, by the job's span of time,
 *   so none is applied back.
 *
 * Exceptions to design decision 1, each acting only on our own rows: the
 * consumer's steps ({@link claimSlackJobs} to {@link mapSlackPost}) act
 * for nobody on the ids of our own job rows that our own queue message
 * carried (a bot post's author's name, {@link findSlackJobAuthorName},
 * by the author id the job holds); the echo checks take the
 * `LinkedChannel` of a signed Slack event, whose ids are lookup keys
 * only. A Zeke write and Try again
 * ({@link retrySlackJobs}) take the `ChannelAccess`.
 *
 * Lock order (the list in the header of `slackConnections.ts`): the jobs
 * are step 15b, after the map and before the channel's messages. The
 * consumer's writes lock the channel row first (2), then the map (15), the
 * job (15b), then stamp the message (16). A Zeke write inserts its job
 * last, after its message: a new row nobody waits for.
 *
 * Nothing here logs, or puts in an error, a text, a name or an id.
 */

/**
 * The writer has no Slack account to write with here, in a channel synced
 * with Slack: their own is not connected, and Zeke Sync may not post for
 * them. `postedAsYou`: an edit or a delete of a message Zeke posted to
 * Slack with their own account, which only that account may change (given
 * only where Zeke Sync posts for people without an account).
 */
export class SlackAccountNeeded extends Schema.TaggedError<
  SlackAccountNeeded,
  { readonly brand: unique symbol }
>()("SlackAccountNeeded", { postedAsYou: Schema.Boolean }) {}

/**
 * An edit or a delete of a message posted through the Zeke Sync bot while
 * the bot is off (`SLACK_BOT=off`, after a rollback): only the bot may
 * change it in Slack, so Zeke refuses it before changing anything.
 */
export class SlackBotPostOff extends Schema.TaggedError<
  SlackBotPostOff,
  { readonly brand: unique symbol }
>()("SlackBotPostOff", {}) {}

/** A message or an edit longer than `slackTextMaxLength`, in a channel synced with Slack. */
export class SlackTextTooLong extends Schema.TaggedError<
  SlackTextTooLong,
  { readonly brand: unique symbol }
>()("SlackTextTooLong", {}) {}

/** How often a job is tried before it is `failed` (`unavailable`). */
export const slackJobMaxAttempts = 8;

/** How long a consumer holds the jobs it claimed: far longer than one call. */
const leaseMinutes = 5;

/**
 * How long the uploads' step holds the post it claimed
 * ({@link claimSlackJobForUploads}): 15 minutes, the history queue's
 * consumer's whole wall time, so no other consumer takes the post while
 * a step that can last that long still runs. The step sends one file of
 * up to 1 GiB within 12 minutes (`uploadTimeout` in the server's
 * `slackApi.ts`), its other calls within the rest; a consumer cut off at
 * the wall time leaves the lease ending then. Every step after the claim
 * is fenced by `claim_seq` all the same.
 */
const uploadsLeaseMinutes = 15;

/** How long a job may stay due without moving before the sweep sends it again. */
const stuckAfterMinutes = 10;

/** How long a job done with is kept: the echo checks look back minutes, Slack's retries hours. */
export const slackJobKeepDays = 3;

/**
 * How long after Slack shared a post's files a reply waits for Slack's
 * event of that message to name its `ts` (its answer names none), and the
 * event may still be taken for it.
 */
const filesEchoWaitSeconds = 120;

/** How long after Slack shared a post's files its event is still taken for it. */
const filesEchoKeepHours = 24;

/** Who a write's job goes as: the author's own account, or the Zeke Sync bot (`slackPosters`). */
export type SlackPoster = (typeof slackOutboundPosters)[number];

/** Who a job goes as, and as which Slack user: the author's own, or the bot's. */
export interface SlackPostAs {
  readonly poster: SlackPoster;
  readonly slackUserId: string;
}

/** What kind of member writes: a person, or (later) an agent, which always goes through the bot. */
export type SlackAuthorKind = "person" | "agent";

/** The Zeke Sync bot of a channel synced with Slack, as a write reads it. */
export interface SlackSyncBot {
  /** The bot's Slack user, stored since its approval (kept once its token went). */
  readonly slackUserId: string;
  /** Approved and its token kept (`bot_state` `ready`). */
  readonly ready: boolean;
  /**
   * It may post here now: ready, and in the Slack channel (as written
   * since its current approval), or the channel is public and nobody
   * took it out (`bot_removed_at`), so a post's `not_in_channel` joins it.
   */
  readonly canPost: boolean;
}

/** A channel synced with Slack, as a Zeke write reads it under its channel's lock. */
export interface SlackSync {
  readonly linkId: string;
  readonly slackChannelId: string;
  /** The connected Slack workspace's team id (`slack_workspaces.slack_team_id`). */
  readonly slackTeamId: string;
  /** Whether the linked Slack channel is a DM (`im` or `mpim`) rather than a named channel. */
  readonly isDm: boolean;
  /** The writer's own connected Slack user there, or `null` for none. */
  readonly slackUserId: string | null;
  /**
   * Zeke Sync posts for people without an account (`SLACK_BOT=on`, the
   * server's switch, which the write is handed). With it off every rule
   * here is as before the bot: the bot is never chosen.
   */
  readonly botOn: boolean;
  /** With {@link botOn}: the workspace's bot, or `null` for none. Always `null` with it off. */
  readonly bot: SlackSyncBot | null;
}

/**
 * Whether the channel `scope` names is synced with Slack now, the
 * writer's (`scope.userId`) own connected Slack user, and with `botOn`
 * the workspace's Zeke Sync bot and whether it may post in the channel,
 * inside a write's transaction after the channel's lock (a link or an
 * unlink of an existing channel takes that lock too, so the answer holds
 * for the write). One statement through the active links' unique index on
 * the channel and the primary keys of the workspace's connection, its
 * Slack channel and the writer's account. `undefined` for a channel not
 * synced, which costs only the index probe that finds no link.
 */
export const slackSyncOf = (
  tx: Transaction,
  scope: ChannelScope,
  options: { readonly botOn?: boolean } = {},
): Effect.Effect<SlackSync | undefined, DatabaseError> =>
  tx
    .execute<{
      readonly link_id: string;
      readonly slack_channel_id: string;
      readonly slack_team_id: string;
      readonly is_dm: boolean;
      readonly slack_user_id: string | null;
      readonly account_scopes: string | null;
      readonly has_active_dm_sync: boolean;
      readonly has_active_dm_sync_link: boolean;
      readonly dm_outbound_allowed: boolean;
      readonly bot_user_id: string | null;
      readonly bot_ready: boolean;
      readonly bot_can_post: boolean;
    }>(
      sql`select link.id as link_id, link.slack_channel_id,
          connected.slack_team_id,
          slack_channel.kind <> 'channel' as is_dm,
          account.slack_user_id,
          account.scopes as account_scopes,
          dm_sync.user_id is not null as has_active_dm_sync,
          dm_sync_link.link_id is not null as has_active_dm_sync_link,
          case when slack_channel.kind = 'channel' then true
            else ${dmOutboundAllowedSql({
              workspaceId: sql`link.workspace_id`,
              channelId: sql`link.channel_id`,
              linkId: sql`link.id`,
              slackTeamId: sql`connected.slack_team_id`,
            })}
          end as dm_outbound_allowed,
          connected.bot_user_id, connected.bot_state = 'ready' as bot_ready,
          -- The channel list's botPosts (channelListQuery in channels.ts) is
          -- this same rule: change both together.
          (slack_channel.kind = 'channel' and connected.bot_state = 'ready' and (
            (slack_channel.bot_member
              and coalesce(slack_channel.bot_member_marked_at >= connected.bot_approved_at, false))
            or (not slack_channel.is_private and slack_channel.bot_removed_at is null)
          )) as bot_can_post
        from slack_links as link
        join slack_workspaces as connected
          on connected.workspace_id = link.workspace_id and connected.status = 'connected'
        join slack_channels as slack_channel
          on slack_channel.workspace_id = link.workspace_id
            and slack_channel.slack_channel_id = link.slack_channel_id
            and not slack_channel.gone and not slack_channel.is_deleted
            and not slack_channel.is_archived
        join ${channels} as channel
          on channel.id = link.channel_id and channel.workspace_id = link.workspace_id
        left join slack_accounts as account
          on account.workspace_id = link.workspace_id
            and account.user_id = ${scope.userId}
            and account.status = 'connected'
            and account.slack_team_id = connected.slack_team_id
            and account.token_ciphertext is not null
        left join slack_dm_syncs as dm_sync
          on dm_sync.workspace_id = link.workspace_id
            and dm_sync.user_id = ${scope.userId}
            and dm_sync.state = 'active'
        left join slack_dm_sync_links as dm_sync_link
          on dm_sync_link.workspace_id = link.workspace_id
            and dm_sync_link.user_id = ${scope.userId}
            and dm_sync_link.link_id = link.id
            and dm_sync_link.state = 'active'
        where link.channel_id = ${scope.channelId}::uuid
          and link.workspace_id = ${scope.workspaceId}::uuid
          and link.status = 'active'
          and (slack_channel.kind = 'channel' or connected.allow_dm_sync)
          and not (slack_channel.is_private and channel.visibility = 'public')`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => {
        if (row === undefined) {
          return undefined;
        }
        const botOn = options.botOn === true;
        // On a synced DM, only a member with active DM sync, an active per-DM
        // sync link, DM scopes, and outbound allowed (no non-syncing active
        // Zeke participant in an all-Zeke DM) posts to Slack.
        const slackUserId =
          row.slack_user_id !== null &&
          (!row.is_dm ||
            (row.has_active_dm_sync &&
              row.has_active_dm_sync_link &&
              row.dm_outbound_allowed &&
              row.account_scopes !== null &&
              grantsDmSync(row.account_scopes)))
            ? row.slack_user_id
            : null;
        const sync: SlackSync = {
          linkId: row.link_id,
          slackChannelId: row.slack_channel_id,
          slackTeamId: row.slack_team_id,
          isDm: row.is_dm,
          slackUserId,
          botOn,
          bot:
            !row.is_dm && botOn && row.bot_user_id !== null
              ? {
                  slackUserId: row.bot_user_id,
                  ready: row.bot_ready,
                  canPost: row.bot_can_post,
                }
              : null,
        };
        return sync;
      }),
    );

/**
 * Who a new post goes as, decided once, in the write's transaction, and
 * kept on its job: a person with their own Slack account connected goes
 * as themselves; anyone else (and an agent, always) through the Zeke Sync
 * bot under their Zeke name, when it may post in the channel
 * ({@link SlackSyncBot.canPost}); otherwise {@link SlackAccountNeeded}.
 * With the bot off the bot is never chosen.
 */
export const chooseSlackPoster = (
  authorKind: SlackAuthorKind,
  sync: SlackSync,
): Effect.Effect<SlackPostAs, SlackAccountNeeded> => {
  const as = posterFor(authorKind, sync);
  return as === null
    ? Effect.fail(new SlackAccountNeeded({ postedAsYou: false }))
    : Effect.succeed(as);
};

/** The writer's own connected account as who a job goes as, or `null` for none. */
const ownPostAs = (sync: SlackSync): SlackPostAs | null =>
  sync.slackUserId === null ? null : { poster: "person", slackUserId: sync.slackUserId };

/** The Zeke Sync bot as who a job goes as, while it may post in the channel; else `null`. */
const botPostAs = (sync: SlackSync): SlackPostAs | null =>
  sync.bot !== null && sync.bot.canPost
    ? { poster: "bot", slackUserId: sync.bot.slackUserId }
    : null;

/** {@link chooseSlackPoster}'s rule: `null` where nobody may post. */
const posterFor = (authorKind: SlackAuthorKind, sync: SlackSync): SlackPostAs | null =>
  (authorKind === "person" ? ownPostAs(sync) : null) ?? botPostAs(sync);

/**
 * A text of at most `slackTextMaxLength` characters written as Slack's, with the line below it
 * that names the agent that sent it (`sentByAgent`), or {@link SlackTextTooLong}.
 */
export const checkSlackLength = (
  text: string,
  sentByAgent: string | null,
): Effect.Effect<void, SlackTextTooLong> =>
  text.length > slackTextMaxLength || slackLengthOf(text, sentByAgent) > slackTextMaxLength
    ? Effect.fail(new SlackTextTooLong())
    : Effect.void;

/**
 * The check of a new message in a synced channel or synced DM:
 * - In a synced DM (`sync.isDm`): posts ONLY with the author's own connected
 *   Slack account (never the bot). If they have no connected account, answers
 *   `null` so the message saves quietly in Zeke ("Only in Zeke") instead of
 *   blocking the composer with {@link SlackAccountNeeded}.
 * - In a synced channel: who posts it ({@link chooseSlackPoster}), then a text
 *   of at most `slackTextMaxLength` characters written as Slack's
 *   ({@link SlackTextTooLong}, `slackLengthOf`).
 */
export const checkSlackPost = (
  sync: SlackSync,
  text: string,
  {
    authorKind = "person",
    sentByAgent = null,
  }: { readonly authorKind?: SlackAuthorKind; readonly sentByAgent?: string | null } = {},
): Effect.Effect<SlackPostAs | null, SlackAccountNeeded | SlackTextTooLong> => {
  if (sync.isDm) {
    const own = authorKind === "person" ? ownPostAs(sync) : null;
    return own === null
      ? Effect.succeed(null)
      : checkSlackLength(text, sentByAgent).pipe(Effect.as(own));
  }
  return chooseSlackPoster(authorKind, sync).pipe(
    Effect.tap(() => checkSlackLength(text, sentByAgent)),
  );
};

/**
 * How long a post of files Slack shared may stay unmapped (`done` with
 * `files_shared_at` and no `slack_ts`) before Zeke stops waiting for
 * Slack's event of it: an owner's or admin's delete then says Zeke cannot
 * find it in Slack ({@link SlackPost.shareLost}).
 */
const unmappedShareLostSeconds = 10 * 60;

/** Where a message stands in Slack, as one statement reads it ({@link slackPostOf}). */
export interface SlackPost {
  /**
   * Who posted it: the map's `posted_by` (`person` for a row from Slack,
   * or one written before it), else its newest post's `poster` while not
   * given up; `undefined` for a message not in Slack nor on its way.
   */
  readonly poster: SlackPoster | undefined;
  /** Where the map holds it in Slack, or `undefined` while it is not mapped. */
  readonly place: { readonly slackChannelId: string; readonly slackTs: string } | undefined;
  /**
   * A post of it failed after its call may have gone (its sent text kept,
   * or `share_may_have_gone`): it may be in Slack all the same.
   */
  readonly mayHaveGone: boolean;
  /**
   * Its post shared files and Slack's event never named the message, for
   * longer than {@link unmappedShareLostSeconds}: Zeke cannot find it there.
   */
  readonly shareLost: boolean;
}

/**
 * The statement of {@link slackPostOf}, for its plan test: the map's
 * unique index on the message, then `slack_outbound_message_idx` for its
 * newest post not given up and for a failed one whose call may have gone.
 */
export const slackPostStatement = (scope: ChannelScope, messageId: string) =>
  sql`select mapped.slack_channel_id, mapped.slack_ts,
      coalesce(
        case when mapped.message_id is not null then coalesce(mapped.posted_by, 'person') end,
        post.poster
      ) as poster,
      coalesce(post.state = 'done' and post.slack_ts is null
        and post.files_shared_at < now() - make_interval(secs => ${unmappedShareLostSeconds}),
        false) as share_lost,
      exists (select 1 from ${slackOutbound} as failed
        where failed.message_id = ${messageId}::uuid
          and failed.channel_id = ${scope.channelId}::uuid
          and failed.kind = 'post'
          and failed.state = 'failed'
          and (failed.sent_text is not null or failed.share_may_have_gone)) as may_have_gone
    from (select 1) as one
    left join slack_messages as mapped
      on mapped.message_id = ${messageId}::uuid
        and mapped.channel_id = ${scope.channelId}::uuid
    left join lateral (
      select job.poster, job.state, job.slack_ts, job.files_shared_at
      from ${slackOutbound} as job
      where job.message_id = ${messageId}::uuid
        and job.channel_id = ${scope.channelId}::uuid
        and job.kind = 'post'
        and job.state in ('queued', 'posting', 'unknown', 'done')
      order by job.created_at desc
      limit 1
    ) as post on true`;

/** {@link SlackPost} of message `messageId`, in one statement ({@link slackPostStatement}). */
export const slackPostOf = (
  tx: Transaction,
  scope: ChannelScope,
  messageId: string,
): Effect.Effect<SlackPost, DatabaseError> =>
  tx
    .execute<{
      readonly slack_channel_id: string | null;
      readonly slack_ts: string | null;
      readonly poster: string | null;
      readonly share_lost: boolean;
      readonly may_have_gone: boolean;
    }>(slackPostStatement(scope, messageId), "objects")
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]): SlackPost => ({
        poster: row?.poster === "bot" ? "bot" : row?.poster === "person" ? "person" : undefined,
        place:
          row?.slack_channel_id == null || row.slack_ts === null
            ? undefined
            : { slackChannelId: row.slack_channel_id, slackTs: row.slack_ts },
        mayHaveGone: row?.may_have_gone === true,
        shareLost: row?.share_lost === true,
      })),
    );

/**
 * Who posted message `messageId` to Slack, when it is there or on its way
 * ({@link isInSlack}): {@link SlackPost.poster}.
 */
const slackPosterOf = (
  tx: Transaction,
  scope: ChannelScope,
  messageId: string,
): Effect.Effect<SlackPoster | undefined, DatabaseError> =>
  slackPostOf(tx, scope, messageId).pipe(Effect.map((post) => post.poster));

/** Who an edit or a delete in a synced channel goes as, and whether its message is in Slack. */
export interface SlackChange {
  /**
   * Who changes it in Slack: the token that posted it. `null`: the writer
   * has no account, the message is not in Slack, and Zeke Sync may post
   * for them here, so the change is Zeke's alone, as a message of theirs
   * that never reached Slack.
   */
  readonly as: SlackPostAs | null;
  /** The message is in Slack or on its way: the change gets its job. */
  readonly inSlack: boolean;
}

/**
 * The check of an edit or a delete of message `messageId` (its Slack
 * author `slackAuthorId`, for a message from Slack) in a synced channel:
 * it goes with the token that posted it ({@link slackPosterOf}).
 *
 * - With the bot off: a message the bot posted is refused
 *   ({@link SlackBotPostOff}: only the bot may change it); any other goes
 *   with the writer's own account, as before the bot
 *   ({@link SlackAccountNeeded} without one).
 * - A message the bot posted: the bot, even once its author connected
 *   their own account (Slack lets only the bot change it). Its job fails
 *   `bot` when the bot cannot act by then.
 * - A message posted as its author, or from Slack: their own account;
 *   without one, {@link SlackAccountNeeded} with `postedAsYou`.
 * - A message not in Slack: their own account when connected; else,
 *   where the bot may post for them, Zeke's alone (`as: null`); else
 *   {@link SlackAccountNeeded}.
 */
export const checkSlackChange = (
  tx: Transaction,
  scope: ChannelScope,
  sync: SlackSync,
  input: { readonly messageId: string; readonly fromSlack: boolean },
): Effect.Effect<SlackChange, SlackAccountNeeded | SlackBotPostOff | DatabaseError> =>
  Effect.gen(function* () {
    const posted = input.fromSlack ? "person" : yield* slackPosterOf(tx, scope, input.messageId);
    const inSlack = posted !== undefined;
    const own = ownPostAs(sync);
    if (sync.isDm) {
      if (own !== null) {
        return { as: own, inSlack };
      }
      if (input.fromSlack) {
        return yield* new SlackAccountNeeded({ postedAsYou: true });
      }
      return { as: null, inSlack: false };
    }
    if (!sync.botOn) {
      // A bot post (which only exists once the bot was on): only the bot
      // changes it, so nothing changes while it is off.
      if (posted === "bot") {
        return yield* new SlackBotPostOff();
      }
      if (own === null) {
        return yield* new SlackAccountNeeded({ postedAsYou: false });
      }
      return { as: own, inSlack };
    }
    if (posted === "bot" && sync.bot !== null) {
      return { as: { poster: "bot", slackUserId: sync.bot.slackUserId }, inSlack };
    }
    if (own !== null) {
      return { as: own, inSlack };
    }
    if (posted === "person") {
      return yield* new SlackAccountNeeded({ postedAsYou: true });
    }
    if (posted === undefined && botPostAs(sync) !== null) {
      return { as: null, inSlack };
    }
    return yield* new SlackAccountNeeded({ postedAsYou: false });
  });

/**
 * Who a reaction in a synced channel goes as: the writer's own account
 * (taking one back needs none: without one it changes Zeke only). Adding
 * one without an account is Zeke's alone (`null`: no job, no refusal)
 * where Zeke Sync may post for them; the bot never reacts. Otherwise
 * {@link SlackAccountNeeded}, as before the bot.
 */
export const slackReactionAs = (
  sync: SlackSync,
  on: boolean,
): Effect.Effect<SlackPostAs | null, SlackAccountNeeded> => {
  const own = ownPostAs(sync);
  if (own !== null) {
    return Effect.succeed(own);
  }
  if (sync.isDm || !on || botPostAs(sync) !== null) {
    return Effect.succeed(null);
  }
  return Effect.fail(new SlackAccountNeeded({ postedAsYou: false }));
};

/**
 * Whether message `messageId` is in Slack or on its way there: the map
 * holds it (written in Slack, or posted from Zeke), or a post of it is not
 * given up. The one rule, {@link slackPosterOf}: someone posted it.
 */
export const isInSlack = (tx: Transaction, scope: ChannelScope, messageId: string) =>
  slackPosterOf(tx, scope, messageId).pipe(Effect.map((poster) => poster !== undefined));

/**
 * Whether the Slack person `slackAuthorId` (a message's Slack author) is
 * the Slack user `slackUserId`: Slack lets a token change only its own
 * person's messages. One lookup by the primary key.
 */
export const isSlackAuthor = (
  tx: Transaction,
  scope: ChannelScope,
  slackAuthorId: string,
  slackUserId: string,
) =>
  tx
    .select({ slackUserId: slackPeople.slackUserId })
    .from(slackPeople)
    .where(and(eq(slackPeople.id, slackAuthorId), eq(slackPeople.workspaceId, scope.workspaceId)))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row !== undefined && row.slackUserId === slackUserId),
    );

/**
 * Inserts the job of a Zeke write, inside its transaction after its
 * message is written, and answers its id. `as` is who it goes as, which
 * {@link checkSlackPost}, {@link checkSlackChange} or
 * {@link slackReactionAs} answered.
 */
export const queueSlackJob = (
  tx: Transaction,
  scope: ChannelScope,
  sync: SlackSync,
  input: {
    readonly messageId: string;
    readonly as: SlackPostAs;
    readonly kind: "post" | "edit" | "delete" | "reaction";
    readonly emoji?: string;
  },
) =>
  tx
    .insert(slackOutbound)
    .values({
      workspaceId: scope.workspaceId,
      channelId: scope.channelId,
      linkId: sync.linkId,
      messageId: input.messageId,
      userId: scope.userId,
      slackUserId: input.as.slackUserId,
      poster: input.as.poster,
      kind: input.kind,
      emoji: input.kind === "reaction" ? (input.emoji ?? null) : null,
    })
    .returning({ id: slackOutbound.id })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.die(new Error("Saving a job to Slack returned no row."))
          : Effect.succeed(row.id),
      ),
    );

/** One job, as the consumer reads it. */
export interface SlackJob {
  readonly id: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly linkId: string;
  readonly messageId: string;
  readonly userId: string;
  readonly slackUserId: string;
  /** Who it goes as: the author's own token, or the Zeke Sync bot's under their name. */
  readonly poster: SlackPoster;
  readonly kind: "post" | "edit" | "delete" | "reaction";
  readonly emoji: string | null;
  /** The state it was claimed in: `posting` or `unknown` when an earlier call may have gone. */
  readonly state: "queued" | "posting" | "unknown";
  readonly attempts: number;
  readonly postingAt: Date | null;
  readonly sentText: string | null;
  /** For a bot post whose call may be out: the name it carried. */
  readonly sentUsername: string | null;
  readonly threadTs: string | null;
  /** The author pressed Try again since its last call (`author_retried`). */
  readonly authorRetried: boolean;
  /** The author pressed Try again on it at some time (`retried_at`): its end stamps the message. */
  readonly retried: boolean;
  /** For a post still out: how far the read for it got (`saveLostPostProgress`), or `null`. */
  readonly slackTs: string | null;
  readonly createdAt: Date;
  /** For a post with files: the Slack ids of the files uploaded so far, in the message's order. */
  readonly slackFileIds: ReadonlyArray<string>;
  /** For a post with files: when Slack shared them (the post is in Slack), else `null`. */
  readonly filesSharedAt: Date | null;
  /** For a post with files: whether a call sharing them may have gone (no answer of Slack's to it). */
  readonly shareMayHaveGone: boolean;
  /** The job's claim counter when this consumer claimed it (`claim_seq`): the fence of its steps. */
  readonly claimSeq: number;
}

/** A job still to do, held by no consumer: one more of them may run. */
const isOpen = sql`${slackOutbound.state} in ('queued', 'posting', 'unknown')`;

/**
 * Whether this job waits: for an earlier job of the same message still
 * out, or, for a post, an earlier post of the same author in the same
 * link still out (through `slack_outbound_author_posts_idx`), so Slack
 * holds an author's messages in Zeke's order, which nothing can fix
 * later. An earlier post given up (`failed`) waits for nothing.
 */
const waitsForEarlier = sql`(exists (
  select 1 from ${slackOutbound} as earlier
  where earlier.message_id = ${slackOutbound.messageId}
    and earlier.state in ('queued', 'posting', 'unknown')
    and (earlier.created_at, earlier.id) < (${slackOutbound.createdAt}, ${slackOutbound.id})
) or (${slackOutbound.kind} = 'post' and exists (
  select 1 from ${slackOutbound} as earlier
  where earlier.link_id = ${slackOutbound.linkId}
    and earlier.user_id = ${slackOutbound.userId}
    and earlier.kind = 'post'
    and earlier.state in ('queued', 'posting', 'unknown')
    and (earlier.created_at, earlier.id) < (${slackOutbound.createdAt}, ${slackOutbound.id})
)))`;

/** The columns a claim answers, as {@link toSlackJob} reads them. */
const jobColumns = {
  id: slackOutbound.id,
  workspaceId: slackOutbound.workspaceId,
  channelId: slackOutbound.channelId,
  linkId: slackOutbound.linkId,
  messageId: slackOutbound.messageId,
  userId: slackOutbound.userId,
  slackUserId: slackOutbound.slackUserId,
  poster: slackOutbound.poster,
  kind: slackOutbound.kind,
  emoji: slackOutbound.emoji,
  state: slackOutbound.state,
  attempts: slackOutbound.attempts,
  postingAt: slackOutbound.postingAt,
  sentText: slackOutbound.sentText,
  sentUsername: slackOutbound.sentUsername,
  threadTs: slackOutbound.threadTs,
  authorRetried: slackOutbound.authorRetried,
  retriedAt: slackOutbound.retriedAt,
  slackTs: slackOutbound.slackTs,
  slackFileIds: slackOutbound.slackFileIds,
  filesSharedAt: slackOutbound.filesSharedAt,
  claimSeq: slackOutbound.claimSeq,
  shareMayHaveGone: slackOutbound.shareMayHaveGone,
  createdAt: slackOutbound.createdAt,
};

/** A claimed row as the job a consumer works. */
const toSlackJob = (
  row: Pick<typeof slackOutbound.$inferSelect, keyof typeof jobColumns>,
): SlackJob => ({
  id: row.id,
  workspaceId: row.workspaceId,
  channelId: row.channelId,
  linkId: row.linkId,
  messageId: row.messageId,
  userId: row.userId,
  slackUserId: row.slackUserId,
  poster: row.poster,
  kind: row.kind,
  emoji: row.emoji,
  state: row.state === "posting" || row.state === "unknown" ? row.state : "queued",
  attempts: row.attempts,
  postingAt: row.postingAt,
  sentText: row.sentText,
  sentUsername: row.sentUsername,
  threadTs: row.threadTs,
  authorRetried: row.authorRetried,
  retried: row.retriedAt !== null,
  slackTs: row.slackTs,
  createdAt: row.createdAt,
  slackFileIds: row.slackFileIds,
  filesSharedAt: row.filesSharedAt,
  claimSeq: row.claimSeq,
  shareMayHaveGone: row.shareMayHaveGone,
});

/**
 * Claims the jobs `ids` that are still to do, due, held by no other
 * consumer and waiting for no earlier job of their message: each takes one
 * more attempt and a lease. A `posting` job is claimed only once its lease
 * ended (a consumer stopped during its call): the call may have gone, as
 * for `unknown`. Answers them oldest first. One statement by the primary
 * key.
 */
export const claimSlackJobs = (
  ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SlackJob>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const wanted = ids.filter((id) => uuidShape.test(id));
    if (wanted.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackOutbound)
      .set({
        attempts: sql`${slackOutbound.attempts} + 1`,
        claimSeq: sql`${slackOutbound.claimSeq} + 1`,
        leaseUntil: sql`now() + make_interval(mins => ${leaseMinutes})`,
      })
      .where(
        and(
          inArray(slackOutbound.id, wanted),
          isOpen,
          sql`${slackOutbound.nextTryAt} <= now()`,
          sql`(${slackOutbound.leaseUntil} is null or ${slackOutbound.leaseUntil} < now())`,
          sql`not ${waitsForEarlier}`,
        ),
      )
      .returning(jobColumns)
      .pipe(Effect.mapError(toDatabaseError));
    return rows
      .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
      .map(toSlackJob);
  }).pipe(Effect.withSpan("claimSlackJobs"));

/**
 * Claims post `id` for its uploads (`slackOutbound.ts` in the server, on
 * the history queue): a post of files still `queued`, its files not yet
 * shared, held by no other consumer and waiting for no earlier job, as
 * {@link claimSlackJobs}, but whenever it is due or not: the live queue
 * handed the uploads over and put the job off, so the uploads, not the
 * live queue, decide when the next one goes. Takes an attempt and a lease
 * as a claim does, the lease of {@link uploadsLeaseMinutes}. One statement
 * by the primary key.
 */
export const claimSlackJobForUploads = (
  id: string,
): Effect.Effect<SlackJob | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(id)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(slackOutbound)
      .set({
        attempts: sql`${slackOutbound.attempts} + 1`,
        claimSeq: sql`${slackOutbound.claimSeq} + 1`,
        leaseUntil: sql`now() + make_interval(mins => ${uploadsLeaseMinutes})`,
      })
      .where(
        and(
          eq(slackOutbound.id, id),
          eq(slackOutbound.kind, "post"),
          eq(slackOutbound.state, "queued"),
          sql`${slackOutbound.filesSharedAt} is null`,
          sql`(${slackOutbound.leaseUntil} is null or ${slackOutbound.leaseUntil} < now())`,
          sql`not ${waitsForEarlier}`,
        ),
      )
      .returning(jobColumns)
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? undefined : toSlackJob(row);
  }).pipe(Effect.withSpan("claimSlackJobForUploads"));

/**
 * For the jobs of `ids` still to do that a claim did not take: how many
 * seconds until one can be (its lease ends, it is due, or, waiting for an
 * earlier job of its message, a few seconds), at least 1. One statement by
 * the primary key.
 */
export const slackJobsWaiting = (
  ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, number>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const wanted = ids.filter((id) => uuidShape.test(id));
    if (wanted.length === 0) {
      return new Map();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        id: slackOutbound.id,
        seconds: sql<number>`greatest(1, case when ${waitsForEarlier} then 5 else
          ceil(extract(epoch from (greatest(${slackOutbound.nextTryAt},
            coalesce(${slackOutbound.leaseUntil}, ${slackOutbound.nextTryAt})) - now())))
          end)::int`,
      })
      .from(slackOutbound)
      .where(and(inArray(slackOutbound.id, wanted), isOpen))
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(rows.map((row) => [row.id, row.seconds]));
  }).pipe(Effect.withSpan("slackJobsWaiting"));

/**
 * The next post of `job`'s author in its link still to do, other than
 * `job`, oldest first: the one that waited for it (`waitsForEarlier`), for
 * the consumer to send the queue once `job`, a post, has ended, so it goes
 * at once rather than at its queue message's next try. `undefined` for
 * none. One range of `slack_outbound_author_posts_idx`.
 */
export const nextWaitingSlackPost = (
  job: SlackJob,
): Effect.Effect<string | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ id: slackOutbound.id })
      .from(slackOutbound)
      .where(
        and(
          eq(slackOutbound.linkId, job.linkId),
          eq(slackOutbound.userId, job.userId),
          eq(slackOutbound.kind, "post"),
          isOpen,
          sql`${slackOutbound.id} <> ${job.id}`,
        ),
      )
      .orderBy(slackOutbound.createdAt, slackOutbound.id)
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    return row?.id;
  }).pipe(Effect.withSpan("nextWaitingSlackPost"));

/** The stored token a job calls Slack with, and whose it is. */
export type SlackJobToken =
  | { readonly kind: "person"; readonly token: EncryptedSlackToken }
  | { readonly kind: "bot"; readonly slackTeamId: string; readonly token: EncryptedSlackToken };

/**
 * The stored Slack token `job` calls Slack with, of the Slack workspace
 * connected now (never a token of another company's Slack the person
 * used before). `undefined` otherwise. One lookup by each primary key.
 *
 * - A job as its author (`poster` `person`): the author's own account in
 *   the job's workspace, while connected and still the job's Slack user
 *   (never another Slack user's, even should the person have connected
 *   another account since).
 * - A job of the Zeke Sync bot: the workspace's bot token, while the bot
 *   is ready and still the job's Slack user (`bot_user_id`), never a
 *   person's token.
 */
export const findSlackJobToken = (
  job: SlackJob,
): Effect.Effect<SlackJobToken | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    if (job.poster === "bot") {
      const [bot] = yield* drizzle
        .select({
          slackTeamId: slackWorkspaces.slackTeamId,
          ciphertext: slackWorkspaces.botTokenCiphertext,
          iv: slackWorkspaces.botTokenIv,
          keyVersion: slackWorkspaces.botTokenKeyVersion,
          slackChannelKind: slackChannels.kind,
        })
        .from(slackWorkspaces)
        .innerJoin(
          slackLinks,
          and(
            eq(slackLinks.id, job.linkId),
            eq(slackLinks.workspaceId, slackWorkspaces.workspaceId),
          ),
        )
        .innerJoin(
          slackChannels,
          and(
            eq(slackChannels.workspaceId, slackLinks.workspaceId),
            eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
          ),
        )
        .where(
          and(
            eq(slackWorkspaces.workspaceId, job.workspaceId),
            eq(slackWorkspaces.status, "connected"),
            eq(slackWorkspaces.botState, "ready"),
            eq(slackWorkspaces.botUserId, job.slackUserId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      return bot === undefined ||
        bot.slackChannelKind !== "channel" ||
        bot.ciphertext === null ||
        bot.iv === null ||
        bot.keyVersion === null
        ? undefined
        : {
            kind: "bot" as const,
            slackTeamId: bot.slackTeamId,
            token: { ciphertext: bot.ciphertext, iv: bot.iv, keyVersion: bot.keyVersion },
          };
    }
    const [row] = yield* drizzle
      .select({
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
        scopes: slackAccounts.scopes,
        allowDmSync: slackWorkspaces.allowDmSync,
        slackChannelKind: slackChannels.kind,
        dmSyncState: slackDmSyncs.state,
        dmSyncLinkState: slackDmSyncLinks.state,
        dmOutboundAllowed: sql<boolean>`case when ${slackChannels.kind} = 'channel' then true
          else ${dmOutboundAllowedSql({
            workspaceId: sql`${slackLinks.workspaceId}`,
            channelId: sql`${slackLinks.channelId}`,
            linkId: sql`${slackLinks.id}`,
            slackTeamId: sql`${slackWorkspaces.slackTeamId}`,
          })}
        end`,
      })
      .from(slackAccounts)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackAccounts.workspaceId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.slackTeamId, slackAccounts.slackTeamId),
        ),
      )
      .innerJoin(
        slackLinks,
        and(eq(slackLinks.id, job.linkId), eq(slackLinks.workspaceId, slackAccounts.workspaceId)),
      )
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
        ),
      )
      .leftJoin(
        slackDmSyncs,
        and(
          eq(slackDmSyncs.workspaceId, slackAccounts.workspaceId),
          eq(slackDmSyncs.userId, slackAccounts.userId),
          eq(slackDmSyncs.state, "active"),
        ),
      )
      .leftJoin(
        slackDmSyncLinks,
        and(
          eq(slackDmSyncLinks.workspaceId, slackAccounts.workspaceId),
          eq(slackDmSyncLinks.userId, slackAccounts.userId),
          eq(slackDmSyncLinks.linkId, slackLinks.id),
          eq(slackDmSyncLinks.state, "active"),
        ),
      )
      .where(
        and(
          eq(slackAccounts.workspaceId, job.workspaceId),
          eq(slackAccounts.userId, job.userId),
          eq(slackAccounts.status, "connected"),
          eq(slackAccounts.slackUserId, job.slackUserId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (
      row === undefined ||
      row.ciphertext === null ||
      row.iv === null ||
      row.keyVersion === null
    ) {
      return undefined;
    }
    // On a synced DM, re-verify workspace policy, active personal DM sync, active
    // per-DM link, and DM scopes at delivery time so stopping DM sync (globally or
    // for this DM) prevents a queued job from using the member's token.
    if (
      row.slackChannelKind !== "channel" &&
      (!row.allowDmSync ||
        row.dmSyncState !== "active" ||
        row.dmSyncLinkState !== "active" ||
        !row.dmOutboundAllowed ||
        !grantsDmSync(row.scopes))
    ) {
      return undefined;
    }
    return {
      kind: "person" as const,
      token: { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion },
    };
  }).pipe(Effect.withSpan("findSlackJobToken"));

/**
 * The Zeke name of `job`'s author (`users.name`), which a bot post
 * carries as its `username` once made safe (`slackBotUsername`), or
 * `undefined` for an account gone. One lookup by the primary key. Acts
 * for nobody, as every consumer step does, on the author id our own job
 * row holds.
 */
export const findSlackJobAuthorName = (
  job: SlackJob,
): Effect.Effect<string | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, job.userId))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.name;
  }).pipe(Effect.withSpan("findSlackJobAuthorName"));

/**
 * The {@link LinkedChannel} a job writes to, by the rules of
 * `findLinkedChannelOfLink`: none (`undefined`) once its link is turned
 * off, its workspace disconnected, its Slack channel closed, or the link
 * names another Zeke channel. The job then has nothing to do.
 */
export const findSlackJobLink = (
  job: SlackJob,
): Effect.Effect<LinkedChannel | "suppressed" | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const linked = yield* findLinkedChannelOfLink(job.linkId);
    if (
      typeof linked === "string" ||
      linked.channelId !== job.channelId ||
      linked.workspaceId !== job.workspaceId ||
      // As `slackSyncOf`: a private Slack channel's link to a public Zeke
      // channel is not synced (the server turns it off).
      (linked.slackChannelPrivate && linked.channelVisibility === "public")
    ) {
      return undefined;
    }
    if (linked.isDm) {
      const drizzle = drizzleOf(yield* Database);
      const [row] = yield* drizzle
        .select({
          allowed: dmOutboundAllowedSql({
            workspaceId: sql`${slackLinks.workspaceId}`,
            channelId: sql`${slackLinks.channelId}`,
            linkId: sql`${slackLinks.id}`,
            slackTeamId: sql`${linked.teamId}`,
          }),
        })
        .from(slackLinks)
        .where(eq(slackLinks.id, linked.linkId))
        .pipe(Effect.mapError(toDatabaseError));
      if (row?.allowed !== true) {
        return "suppressed" as const;
      }
    }
    return linked;
  }).pipe(Effect.withSpan("findSlackJobLink"));

/** What a job needs of Zeke when it runs, read together. */
export interface SlackJobFacts {
  /** `null` for a message that is no longer a text entry of its channel. */
  readonly message: {
    readonly text: string;
    readonly deleted: boolean;
    readonly parentMessageId: string | null;
    readonly alsoInChannel: boolean;
    /** The agent that sent it as its author, which Slack is told below the text; `null` for none. */
    readonly sentByAgent: string | null;
    /** The Zeke users its text mentions, as saved. */
    readonly mentionedUserIds: ReadonlyArray<string>;
    /**
     * The people only in Slack its text mentions, by their Slack person's
     * id, as saved (`slackPeople`: a message from Slack, edited from Zeke
     * by its Slack author).
     */
    readonly mentionedSlackPeople: ReadonlyArray<string>;
    /** How many files it was sent with (layer 7 sends them). */
    readonly fileCount: number;
    /** Its files, in order, which a post uploads to Slack. */
    readonly files: ReadonlyArray<SlackJobFile>;
  } | null;
  /** The message's Slack `ts`, if the map holds it. */
  readonly slackTs: string | null;
  /** For a reply, its parent's Slack `ts`, if the map holds it. */
  readonly parentTs: string | null;
  /** For a reply, whether its parent's post is still out (the reply waits for it). */
  readonly parentPostOut: boolean;
  /** For a reaction job, whether the author has that reaction in Zeke now. */
  readonly reacted: boolean;
}

/** A file of a job's message, as the post uploads it. */
export interface SlackJobFile {
  readonly fileId: string;
  readonly name: string;
  readonly size: number;
}

/**
 * The facts of `job` as Zeke holds them now: its message, the Slack `ts`es
 * of it and of its parent, whether the parent's post is still out, and
 * for a reaction whether the author has it now (their own press, or
 * theirs made in Slack). One statement through primary keys and unique
 * indexes.
 */
export const readSlackJobFacts = (
  job: SlackJob,
): Effect.Effect<SlackJobFacts, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{
        readonly kind: string | null;
        readonly text: string | null;
        readonly deleted: boolean | null;
        readonly parent_message_id: string | null;
        readonly also_in_channel: boolean | null;
        readonly sent_by_agent: string | null;
        readonly mentions: unknown;
        readonly file_count: number | null;
        readonly slack_ts: string | null;
        readonly parent_ts: string | null;
        readonly parent_post_out: boolean;
        readonly reacted: boolean;
        readonly files: unknown;
      }>(
        sql`select message.kind, message.text, message.deleted_at is not null as deleted,
            message.parent_message_id, message.also_in_channel, message.mentions,
            message.sent_by_agent,
            message.file_count,
            (select mapped.slack_ts from slack_messages as mapped
              where mapped.message_id = message.id) as slack_ts,
            (select mapped.slack_ts from slack_messages as mapped
              where mapped.message_id = message.parent_message_id) as parent_ts,
            exists (select 1 from ${slackOutbound} as parent_job
              where parent_job.message_id = message.parent_message_id
                and parent_job.kind = 'post'
                and (parent_job.state in ('queued', 'posting', 'unknown')
                  -- A post of files Slack shared, whose message Slack's
                  -- event has still to name: a reply waits for it a while.
                  or (parent_job.files_shared_at is not null and parent_job.slack_ts is null
                    and parent_job.files_shared_at > now() - make_interval(secs => ${filesEchoWaitSeconds})))
            ) as parent_post_out,
            case when message.file_count > 0 then (
              select json_agg(json_build_object('fileId', sent.id, 'name', sent.name,
                  'size', sent.size) order by sent.position)
              from message_files as sent
              where sent.message_id = message.id and sent.status = 'ready'
            ) end as files,
            (${job.emoji ?? ""} <> '' and (exists (
              select 1 from message_reactions as reaction
              where reaction.message_id = message.id and reaction.emoji = ${job.emoji ?? ""}
                and reaction.user_id = ${job.userId}
            ) or exists (
              select 1 from slack_reactions as reaction
              where reaction.message_id = message.id and reaction.emoji = ${job.emoji ?? ""}
                and reaction.user_id = ${job.userId} and not reaction.removed
            ))) as reacted
          from ${messages} as message
          where message.id = ${job.messageId}::uuid
            and message.channel_id = ${job.channelId}::uuid
            and message.workspace_id = ${job.workspaceId}::uuid`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || row.kind !== "text") {
      return { message: null, slackTs: null, parentTs: null, parentPostOut: false, reacted: false };
    }
    return {
      message: {
        text: row.text ?? "",
        deleted: row.deleted === true,
        parentMessageId: row.parent_message_id,
        alsoInChannel: row.also_in_channel === true,
        sentByAgent: row.sent_by_agent,
        mentionedUserIds: mentionedUserIdsOf(row.mentions),
        mentionedSlackPeople: mentionedSlackPeopleOf(row.mentions),
        fileCount: row.file_count ?? 0,
        files: jobFilesOf(row.files),
      },
      slackTs: row.slack_ts,
      parentTs: row.parent_ts,
      parentPostOut: row.parent_post_out,
      reacted: row.reacted,
    };
  }).pipe(Effect.withSpan("readSlackJobFacts"));

/** A message's files as the facts' statement reads them, loosely: nothing for anything else. */
const jobFilesOf = (files: unknown): ReadonlyArray<SlackJobFile> =>
  Array.isArray(files)
    ? files.flatMap((file: unknown) =>
        typeof file === "object" &&
        file !== null &&
        "fileId" in file &&
        typeof file.fileId === "string" &&
        "name" in file &&
        typeof file.name === "string" &&
        "size" in file &&
        (typeof file.size === "number" || typeof file.size === "string")
          ? [{ fileId: file.fileId, name: file.name, size: Number(file.size) }]
          : [],
      )
    : [];

/**
 * The ids a stored `mentions` names (`StoredMentions`), read loosely: none
 * for a value of another shape.
 */
const StoredMentionIds = Schema.Struct({
  userIds: Schema.optionalKey(Schema.Array(Schema.String)),
  slackPeople: Schema.optionalKey(Schema.Array(Schema.String)),
});

const decodeMentionIds = Schema.decodeUnknownOption(StoredMentionIds);

/** The Zeke users a stored `mentions` names. */
const mentionedUserIdsOf = (mentions: unknown): ReadonlyArray<string> =>
  Option.match(decodeMentionIds(mentions), {
    onNone: () => [],
    onSome: (ids) => ids.userIds ?? [],
  });

/** The people only in Slack a stored `mentions` names, by their Slack person's id. */
const mentionedSlackPeopleOf = (mentions: unknown): ReadonlyArray<string> =>
  Option.match(decodeMentionIds(mentions), {
    onNone: () => [],
    onSome: (ids) => ids.slackPeople ?? [],
  });

/** A member a Zeke text mentions, as Slack will name them. */
export interface SlackMentionPerson {
  readonly userId: string;
  readonly name: string;
  /** The Slack person matched to them in the workspace's Slack, or `null`. */
  readonly slackUserId: string | null;
}

/**
 * The members `userIds` with their names and the Slack person matched to
 * each in the workspace's connected Slack (never another company's), for
 * writing a Zeke text's mentions as Slack's. At most `maxMentionedPeople`
 * ids reach here (a message names no more). One statement through the
 * primary key of `users` and `slack_people_matched` lookups.
 */
export const findSlackMentionPeople = (
  workspaceId: string,
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SlackMentionPerson>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (userIds.length === 0 || !uuidShape.test(workspaceId)) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{
        readonly id: string;
        readonly name: string;
        readonly slack_user_id: string | null;
      }>(
        sql`select person.id, person.name, (
            select matched.slack_user_id from ${slackPeople} as matched
            join slack_workspaces as connected
              on connected.workspace_id = matched.workspace_id
                and connected.status = 'connected'
                and connected.slack_team_id = matched.slack_team_id
            where matched.workspace_id = ${workspaceId}::uuid
              and matched.matched_user_id = person.id
              and matched.kind = 'person' and not matched.deleted and not matched.is_external
            order by matched.updated_at desc
            limit 1
          ) as slack_user_id
          from users as person
          where person.id in (${sql.join(
            userIds.map((userId) => sql`${userId}`),
            sql`, `,
          )})`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({ userId: row.id, name: row.name, slackUserId: row.slack_user_id }));
  }).pipe(Effect.withSpan("findSlackMentionPeople"));

/** Someone only in Slack a Zeke text's token names, as Slack will name them. */
export interface SlackMentionedSlackPerson {
  /** Their Slack person's id in Zeke (`slack_people.id`): the id the token holds. */
  readonly slackPersonId: string;
  readonly name: string;
  /** Their own Slack user id, or `null` when Zeke no longer holds it. */
  readonly slackUserId: string | null;
}

/**
 * The people only in Slack that `ids` (Slack persons' ids in Zeke, as a
 * message stores them in `mentions.slackPeople`) name in the workspace, with
 * their Slack user id and name, for writing them as Slack `<@U...>` mentions
 * on outbound posts and edits. One statement through `slack_people`'s primary
 * key; none forgotten (a Slack workspace connected before), whose Slack id is
 * gone.
 */
export const findSlackMentionedSlackPeople = (
  workspaceId: string,
  ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SlackMentionedSlackPerson>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const wanted = ids.filter((id) => uuidShape.test(id));
    if (wanted.length === 0 || !uuidShape.test(workspaceId)) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    // This workspace's Slack people by id, none forgotten, as the Slack
    // writer (`slackPeopleAmong` in `mentions.ts`) and the read
    // (`slackMentionPeople` in `messageRows.ts`) take them.
    const rows = yield* drizzle
      .select({ id: slackPeople.id, name: slackPeople.name, slackUserId: slackPeople.slackUserId })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.workspaceId, workspaceId),
          inArray(slackPeople.id, wanted),
          isNull(slackPeople.forgottenAt),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      slackPersonId: row.id,
      name: row.name,
      slackUserId: row.slackUserId,
    }));
  }).pipe(Effect.withSpan("findSlackMentionedSlackPeople"));

/**
 * Whether `job` is still this consumer's claim: still to do, and claimed
 * by it last (`claim_seq` moves up at every claim and never down, unlike
 * `attempts`, which a give-back lowers; a lease that ran out and a claim
 * since by another consumer moved it). Every step of a consumer
 * after its claim checks it, so a consumer that ran past its lease writes
 * nothing.
 */
const claimedAs = (job: SlackJob) =>
  and(
    eq(slackOutbound.id, job.id),
    isOpen,
    eq(slackOutbound.claimSeq, job.claimSeq),
    // Also `attempts`, as a Worker from before `claim_seq` fences: during
    // a deploy that Worker's claims move only `attempts`.
    eq(slackOutbound.attempts, job.attempts),
  );

/**
 * The job's call is about to go: `posting` from now, with what it sends
 * (`sentText` for a post, the parent's `threadTs`, the target `slackTs`,
 * what a reaction does). Only while this consumer's claim and lease hold.
 * One statement by the primary key.
 */
export const startSlackPosting = (
  job: SlackJob,
  input: {
    readonly sentText: string | null;
    readonly threadTs: string | null;
    readonly slackTs: string | null;
    readonly reactionOn: boolean | null;
    /** The call shares the post's uploaded files (`files.completeUploadExternal`). */
    readonly sharesFiles?: boolean;
    /** A bot post's name (`username`), kept as its sent text is. */
    readonly sentUsername?: string | null;
  },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackOutbound)
      .set({
        state: "posting",
        postingAt: sql`now()`,
        shareMayHaveGone: input.sharesFiles === true,
        sentText: input.sentText,
        sentUsername: input.sentUsername ?? null,
        threadTs: input.threadTs !== null && isSlackTs(input.threadTs) ? input.threadTs : null,
        slackTs: input.slackTs !== null && isSlackTs(input.slackTs) ? input.slackTs : null,
        reactionOn: input.reactionOn,
      })
      .where(and(claimedAs(job), sql`${slackOutbound.leaseUntil} > now()`))
      .returning({ id: slackOutbound.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("startSlackPosting"));

/**
 * A post's upload of its next file went: Slack's id of it joins the
 * job's, in order, only while this consumer's claim and lease hold
 * (`claimedAs`) and only as the file after those it has. One statement by the primary key.
 */
export const recordSlackUpload = (
  job: SlackJob,
  slackFileId: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!/^[A-Z0-9]{2,32}$/.test(slackFileId)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackOutbound)
      .set({ slackFileIds: sql`array_append(${slackOutbound.slackFileIds}, ${slackFileId})` })
      .where(
        and(
          claimedAs(job),
          sql`${slackOutbound.leaseUntil} > now()`,
          sql`cardinality(${slackOutbound.slackFileIds}) = ${job.slackFileIds.length}`,
          sql`${slackOutbound.filesSharedAt} is null`,
        ),
      )
      .returning({ id: slackOutbound.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("recordSlackUpload"));

/**
 * Slack shared the post's files (`files.completeUploadExternal` answered):
 * the post is in Slack, whatever comes next, and never shared again. Its
 * answer names no message, so the job is then mapped by `files.info` or by
 * Slack's event of it ({@link listSlackPostsOut}). Not fenced by the
 * claim: it records what Slack holds, so even a consumer that ran past
 * its lease writes it, and the next claim never shares those files again.
 * One statement by the primary key.
 */
export const markSlackFilesShared = (job: SlackJob): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackOutbound)
      .set({ filesSharedAt: sql`now()` })
      .where(
        and(
          eq(slackOutbound.id, job.id),
          sql`cardinality(${slackOutbound.slackFileIds}) > 0`,
          sql`${slackOutbound.filesSharedAt} is null`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("markSlackFilesShared"));

/** How a job's run ended. */
export type SlackJobOutcome =
  | { readonly kind: "done" }
  /** Nothing to do: the link turned off, the message gone, its target never in Slack. */
  | { readonly kind: "skipped" }
  /**
   * Try again in `delaySeconds`; `counted` false gives the attempt back (a
   * wait, not a failure). `nothingWent` says no call of this run reached
   * Slack (Slack's pause, a 429, a wait decided before the call): only then
   * does a post this run marked `posting` go back to `queued`; otherwise a
   * post whose call may have gone stays `unknown`, never queued, so it is
   * never posted again by itself.
   */
  | {
      readonly kind: "retry";
      readonly delaySeconds: number;
      readonly counted: boolean;
      readonly nothingWent?: boolean;
    }
  /** The call went and no answer came back: try again in `delaySeconds`, as a call that may have gone. */
  | { readonly kind: "unknown"; readonly delaySeconds: number }
  | {
      readonly kind: "failed";
      readonly reason: (typeof slackOutboundFailures)[number];
      /**
       * Slack itself answered this run's call of the job (a refusal, a dead
       * token): the post surely did not go then, and its sent text is not
       * kept.
       */
      readonly slackAnswered?: boolean;
    };

/** Where a settled job is, and the change its message took, if any (for the room). */
export interface SlackJobSettled {
  readonly state: "queued" | "unknown" | "done" | "skipped" | "failed";
  /**
   * For a job that failed, or one its author tried again that ended: its
   * message's new change, so the author's app reads it again.
   */
  readonly change: number | null;
  /** With `change`: its channel's visibility, which the room's notice says. */
  readonly visibility: ChannelVisibility | null;
}

/**
 * Settles a job this consumer claimed. `done` and `skipped` empty its sent
 * text, and for a job its author tried again (`retried_at`) stamp its
 * message too, under the channel's lock, so the author's app reads it no
 * longer on its way (`slackPending`) and says it went; a retry is `failed`
 * (`unavailable`) once it took its last attempt.
 * A failure (or a retry that turns into one) stamps its message with the
 * channel's next change, under the channel's lock, so the author's app
 * reads "Not sent to Slack" through `?changedAfter=`.
 */
export const settleSlackJob = (
  job: SlackJob,
  outcome: SlackJobOutcome,
): Effect.Effect<SlackJobSettled, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const mine = claimedAs(job);
    if (outcome.kind === "done" || outcome.kind === "skipped") {
      const end = drizzle
        .update(slackOutbound)
        .set({
          state: outcome.kind,
          doneAt: sql`now()`,
          leaseUntil: null,
          sentText: null,
          sentUsername: null,
        })
        .where(mine)
        .pipe(Effect.mapError(toDatabaseError));
      if (!job.retried) {
        yield* end;
        const settled: SlackJobSettled = { state: outcome.kind, change: null, visibility: null };
        return settled;
      }
      // A post mapped by its answer is done already (`mapSlackPost`), so the
      // stamp does not wait on this update: only on the job being retried.
      return yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const visibility = yield* lockChannelRow(tx, job.workspaceId, job.channelId);
          yield* tx
            .update(slackOutbound)
            .set({
              state: outcome.kind,
              doneAt: sql`now()`,
              leaseUntil: null,
              sentText: null,
              sentUsername: null,
            })
            .where(mine)
            .pipe(Effect.mapError(toDatabaseError));
          const settled: SlackJobSettled = {
            state: outcome.kind,
            change: yield* stampMessage(tx, job),
            visibility,
          };
          return settled;
        }),
      );
    }
    if (outcome.kind === "retry" || outcome.kind === "unknown") {
      const delay = Math.min(Math.max(Math.ceil(outcome.delaySeconds), 1), 24 * 60 * 60);
      const giveBack = outcome.kind === "retry" && !outcome.counted;
      if (giveBack || job.attempts < slackJobMaxAttempts) {
        // A post whose call may have gone, this run or an earlier one, is
        // `unknown`; only a post no call of which went is `queued` again.
        const nothingWent = outcome.kind === "retry" && outcome.nothingWent === true;
        const surelyMaybe =
          job.kind === "post" && (outcome.kind === "unknown" || job.state !== "queued");
        const [row] = yield* drizzle
          .update(slackOutbound)
          .set({
            state: surelyMaybe
              ? "unknown"
              : job.kind === "post" && !nothingWent
                ? sql`case when ${slackOutbound.state} = 'posting' then 'unknown' else 'queued' end`
                : "queued",
            attempts: giveBack
              ? sql`greatest(${slackOutbound.attempts} - 1, 0)`
              : sql`${slackOutbound.attempts}`,
            // The author's Try again holds until a call of the post went:
            // a 429 or a pause, which no call passed, keeps it.
            authorRetried:
              outcome.kind === "unknown"
                ? false
                : nothingWent
                  ? sql`${slackOutbound.authorRetried}`
                  : sql`${slackOutbound.authorRetried} and ${slackOutbound.state} <> 'posting'`,
            nextTryAt: sql`now() + make_interval(secs => ${delay})`,
            leaseUntil: null,
          })
          .where(mine)
          .returning({ state: slackOutbound.state })
          .pipe(Effect.mapError(toDatabaseError));
        const settled: SlackJobSettled = {
          state: row?.state === "unknown" ? "unknown" : "queued",
          change: null,
          visibility: null,
        };
        return settled;
      }
    }
    const reason = outcome.kind === "failed" ? outcome.reason : "unavailable";
    // The sent text stays only while a call of the post may really have
    // gone: given up as unavailable, or failed from `posting` or `unknown`
    // with no answer of Slack to this run's call. Then Try again looks for
    // it first, and Slack's late event adopts it (`listSlackPostsOut`).
    const mayHaveGone =
      job.kind === "post" &&
      (reason === "unavailable" ||
        (job.state !== "queued" && !(outcome.kind === "failed" && outcome.slackAnswered === true)));
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const visibility = yield* lockChannelRow(tx, job.workspaceId, job.channelId);
        const failed = yield* tx
          .update(slackOutbound)
          .set({
            state: "failed",
            failure: reason,
            doneAt: sql`now()`,
            leaseUntil: null,
            sentText: mayHaveGone
              ? sql`case when ${slackOutbound.postingAt} is not null
                  then ${slackOutbound.sentText} end`
              : null,
            sentUsername: mayHaveGone
              ? sql`case when ${slackOutbound.postingAt} is not null
                  then ${slackOutbound.sentUsername} end`
              : null,
            // Likewise for a share of files: kept only while it may have gone.
            shareMayHaveGone: mayHaveGone ? sql`${slackOutbound.shareMayHaveGone}` : false,
          })
          .where(mine)
          .returning({ id: slackOutbound.id })
          .pipe(Effect.mapError(toDatabaseError));
        const settled: SlackJobSettled = {
          state: "failed",
          change: failed.length === 0 ? null : yield* stampMessage(tx, job),
          visibility,
        };
        return settled;
      }),
    );
  }).pipe(Effect.withSpan("settleSlackJob"));

/**
 * A post's answer, or its message found in Slack: maps Slack's `ts` to the
 * job's message (`origin` `zeke`, its version its own `ts`) and settles the
 * job `done` (its failure cleared), in one transaction after the channel's
 * lock, while the job is still this consumer's claim. Answers `false`, and
 * leaves the job as it is, when the map already holds that `ts` for
 * another message, or the message under another `ts`: the caller decides
 * (a found message is then not found; a new post's answer is done all the
 * same, with nothing mapped twice). The same `ts` for the same message
 * (Slack's event of it adopted first) is `true`.
 */
export const mapSlackPost = (
  job: SlackJob,
  input: { readonly slackChannelId: string; readonly slackTs: string },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockChannelRow(tx, job.workspaceId, job.channelId);
        const inserted = yield* insertMapRow(tx, {
          workspaceId: job.workspaceId,
          channelId: job.channelId,
          slackChannelId: input.slackChannelId,
          slackTs: input.slackTs,
          messageId: job.messageId,
          postedBy: job.poster,
        });
        // Slack's event for it may have been adopted first, with this `ts`.
        const mapped =
          inserted ||
          (yield* tx
            .execute<{ readonly message_id: string | null }>(
              sql`select message_id from slack_messages
                where workspace_id = ${job.workspaceId}::uuid
                  and slack_channel_id = ${input.slackChannelId}
                  and channel_id = ${job.channelId}::uuid
                  and slack_ts = ${input.slackTs}`,
              "objects",
            )
            .pipe(
              Effect.mapError(toDatabaseError),
              Effect.map(([row]) => row?.message_id === job.messageId),
            ));
        if (!mapped) {
          return false;
        }
        yield* tx
          .update(slackOutbound)
          .set({
            state: "done",
            failure: null,
            slackTs: input.slackTs,
            doneAt: sql`now()`,
            leaseUntil: null,
            sentText: null,
            sentUsername: null,
          })
          .where(claimedAs(job))
          .pipe(Effect.mapError(toDatabaseError));
        return true;
      }),
    );
  }).pipe(Effect.withSpan("mapSlackPost"));

/**
 * The map's row for a message posted from Zeke, keyed by the link's Zeke
 * channel as every map row is, unless the map holds the `ts` there or the
 * message already (both unique): answers whether it wrote one.
 */
const insertMapRow = (
  tx: Transaction,
  row: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly slackChannelId: string;
    readonly slackTs: string;
    readonly messageId: string;
    /** Whose token posted it, so its edits and deletes go with the same. */
    readonly postedBy: SlackPoster;
  },
) =>
  tx
    .execute<{ readonly slack_ts: string }>(
      sql`insert into slack_messages
          (workspace_id, slack_channel_id, channel_id, slack_ts, message_id, origin,
            version_ts, posted_by)
        select ${row.workspaceId}::uuid, ${row.slackChannelId}, ${row.channelId}::uuid,
          ${row.slackTs}, ${row.messageId}::uuid, 'zeke', ${row.slackTs}, ${row.postedBy}
        where exists (
          select 1 from slack_channels as slack_channel
          where slack_channel.workspace_id = ${row.workspaceId}::uuid
            and slack_channel.slack_channel_id = ${row.slackChannelId}
        )
        on conflict do nothing
        returning slack_ts`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );

/**
 * How far the read for a post still out got: its `slack_ts` until the post
 * is found or posted again, so a read Slack cut short (a page limit, a
 * 429) goes on from there the next time. `null` once a read covered the
 * whole window without finding it: the next read starts afresh, since the
 * post may show up anywhere in it later. Only while the job is out.
 */
export const saveLostPostProgress = (
  jobId: string,
  slackTs: string | null,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(jobId) || (slackTs !== null && !isSlackTs(slackTs))) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackOutbound)
      .set({ slackTs })
      .where(
        and(
          eq(slackOutbound.id, jobId),
          eq(slackOutbound.kind, "post"),
          sql`${slackOutbound.state} in ('posting', 'unknown')`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("saveLostPostProgress"));

/**
 * The message the map holds for Slack message `slackTs` of the linked
 * channel: its id, `null` for a row with no message, `undefined` for none.
 * One lookup by the map's key.
 */
export const slackMessageOfTs = (
  linked: LinkedChannel,
  slackTs: string,
): Effect.Effect<string | null | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(slackTs)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly message_id: string | null }>(
        sql`select message_id from slack_messages
          where workspace_id = ${linked.workspaceId}::uuid
            and slack_channel_id = ${linked.slackChannelId}
            and channel_id = ${linked.channelId}::uuid
            and slack_ts = ${slackTs}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? undefined : row.message_id;
  }).pipe(Effect.withSpan("slackMessageOfTs"));

/**
 * How long after its call a failed post's event may still be worked and
 * adopted: Slack's retries of a delivery end within minutes ("after 5
 * minutes", https://docs.slack.dev/apis/events-api#retries), and the inbox
 * may work a stored event later, after its own backoff; a few hours covers
 * both. A same text typed after that is the person's own message.
 */
const failedEchoHours = 3;

/** A post whose call may be out, as an event from its Slack user is checked against. */
export interface SlackPostOut {
  readonly id: string;
  readonly messageId: string;
  /** The Slack text it sent; `null` for a post of files Slack shared, known by its files. */
  readonly sentText: string | null;
  /** Who it went as: the bot's posts are listed by the bot's Slack user. */
  readonly poster: SlackPoster;
  /** For a bot post: the name it carried (`username`), which Slack's event of it shows. */
  readonly sentUsername: string | null;
  readonly threadTs: string | null;
  /** Seconds since its call started. */
  readonly ageSeconds: number;
  /**
   * `failed`: given up while a call may have gone; its event is adopted,
   * never waited for. `done`: a post of files Slack shared whose message
   * has no `ts` yet, known by its files.
   */
  readonly state: "posting" | "unknown" | "failed" | "done";
  /** For a post with files, the Slack ids of its files: Slack's event of it carries them. */
  readonly slackFileIds: ReadonlyArray<string>;
  /** Whether Slack shared its files: the post is in Slack, its call long answered. */
  readonly filesShared: boolean;
}

/**
 * The posts of Slack user `slackUserId` in the linked channel whose call
 * may be out (`posting`, `unknown`), oldest first, for the event of a new
 * message from them that the map does not hold. One range of
 * `slack_outbound_echo_idx`, usually empty.
 */
export const listSlackPostsOut = (
  linked: LinkedChannel,
  slackUserId: string,
): Effect.Effect<ReadonlyArray<SlackPostOut>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        id: slackOutbound.id,
        messageId: slackOutbound.messageId,
        sentText: slackOutbound.sentText,
        poster: slackOutbound.poster,
        sentUsername: slackOutbound.sentUsername,
        threadTs: slackOutbound.threadTs,
        ageSeconds: sql<number>`extract(epoch from (now() - ${slackOutbound.postingAt}))`.mapWith(
          Number,
        ),
        state: slackOutbound.state,
        slackFileIds: slackOutbound.slackFileIds,
        filesShared: sql<boolean>`${slackOutbound.filesSharedAt} is not null`,
      })
      .from(slackOutbound)
      .where(
        and(
          eq(slackOutbound.linkId, linked.linkId),
          eq(slackOutbound.slackUserId, slackUserId),
          eq(slackOutbound.kind, "post"),
          // Known by its text, or for a post of files by its files.
          sql`(${slackOutbound.sentText} is not null or cardinality(${slackOutbound.slackFileIds}) > 0)`,
          sql`${slackOutbound.postingAt} is not null`,
          // A failed post only within the reach of Slack's retries of an
          // event: a message typed later with the same text is the
          // person's own, never that post. A post of files Slack shared
          // whose message has no `ts` yet (`slack_outbound_files_echo_idx`)
          // is known by its files.
          sql`(${slackOutbound.state} in ('posting', 'unknown')
            or (${slackOutbound.state} = 'failed'
              and ${slackOutbound.postingAt} > now() - make_interval(hours => ${failedEchoHours}))
            or (${slackOutbound.filesSharedAt} is not null and ${slackOutbound.slackTs} is null
              and ${slackOutbound.filesSharedAt} > now() - make_interval(hours => ${filesEchoKeepHours})))`,
        ),
      )
      .orderBy(slackOutbound.postingAt)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.flatMap((row) =>
      (row.sentText === null && row.slackFileIds.length === 0) ||
      (row.state !== "posting" &&
        row.state !== "unknown" &&
        row.state !== "failed" &&
        row.state !== "done")
        ? []
        : [{ ...row, state: row.state }],
    );
  }).pipe(Effect.withSpan("listSlackPostsOut"));

/**
 * Slack's event for a post whose answer is lost (or not back yet): maps
 * the event's `ts` to the job's message and settles the job `done`, in one
 * transaction after the channel's lock, while the job is still out and
 * the map holds neither. Answers whether it did.
 */
export const adoptSlackPost = (
  linked: LinkedChannel,
  input: { readonly jobId: string; readonly slackTs: string },
): Effect.Effect<
  { readonly adopted: boolean; readonly change: number | null },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const none = { adopted: false, change: null };
    if (!isSlackTs(input.slackTs) || !uuidShape.test(input.jobId)) {
      return none;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockChannelRow(tx, linked.workspaceId, linked.channelId);
        const [job] = yield* (
          tx
            .select({
              messageId: slackOutbound.messageId,
              poster: slackOutbound.poster,
              state: slackOutbound.state,
              retriedAt: slackOutbound.retriedAt,
            })
            .from(slackOutbound)
            .where(
              and(
                eq(slackOutbound.id, input.jobId),
                eq(slackOutbound.linkId, linked.linkId),
                sql`(${slackOutbound.state} in ('posting', 'unknown')
                  or (${slackOutbound.state} = 'failed'
                    and ${slackOutbound.postingAt} > now() - make_interval(hours => ${failedEchoHours}))
                  or (${slackOutbound.filesSharedAt} is not null and ${slackOutbound.slackTs} is null))`,
              ),
            )
            // Read, not locked: the lock order takes the map before the job.
            .pipe(Effect.mapError(toDatabaseError))
        );
        if (job === undefined) {
          return none;
        }
        const mapped = yield* insertMapRow(tx, {
          workspaceId: linked.workspaceId,
          channelId: linked.channelId,
          slackChannelId: linked.slackChannelId,
          slackTs: input.slackTs,
          messageId: job.messageId,
          postedBy: job.poster,
        });
        if (!mapped) {
          return none;
        }
        yield* tx
          .update(slackOutbound)
          .set({
            state: "done",
            failure: null,
            slackTs: input.slackTs,
            doneAt: sql`now()`,
            leaseUntil: null,
            sentText: null,
            sentUsername: null,
          })
          .where(eq(slackOutbound.id, input.jobId))
          .pipe(Effect.mapError(toDatabaseError));
        // A job its author saw as "Not sent to Slack", or tried again: its
        // message takes the channel's next change, so their app reads the
        // line gone.
        const change =
          job.state === "failed" || job.retriedAt !== null
            ? yield* stampMessage(tx, {
                workspaceId: linked.workspaceId,
                channelId: linked.channelId,
                messageId: job.messageId,
              })
            : null;
        return { adopted: true, change };
      }),
    );
  }).pipe(Effect.withSpan("adoptSlackPost"));

/**
 * How far around a job's call Slack's event for it may be stamped: Slack's
 * `ts` is Slack's clock, the job's times are Postgres', and the two may
 * differ by a few seconds.
 */
const echoSlackSeconds = 15;

/** A Slack `ts` as seconds, for comparing with Postgres' clock. */
const tsSeconds = (ts: string) => sql`${ts}::numeric`;

/** The window of a job's call, as a condition on a Slack `ts` in seconds. */
const withinCall = (ts: string) => sql`${tsSeconds(ts)}
  between extract(epoch from job.posting_at) - ${echoSlackSeconds}
    and extract(epoch from coalesce(job.done_at, now())) + ${echoSlackSeconds}`;

/**
 * Whether Slack's `message_changed` of message `slackTs`, by Slack user
 * `slackUserId` at Slack version `editedTs`, is the echo of an edit Zeke
 * made (an edit job of theirs whose call was out around that time): then
 * it moves the map's version forward to `editedTs`, in one transaction
 * after the channel's lock, so a later retry of the same event changes
 * nothing either, and answers `true`. One lookup by the map's key, then a
 * range of `slack_outbound_message_idx`.
 */
export const isSlackEditEcho = (
  linked: LinkedChannel,
  input: { readonly slackTs: string; readonly slackUserId: string; readonly editedTs: string },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs) || !isSlackTs(input.editedTs)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockChannelRow(tx, linked.workspaceId, linked.channelId);
        const rows = yield* tx
          .execute<{ readonly slack_ts: string }>(
            sql`update slack_messages as mapped
              set version_ts = case when mapped.version_ts is null
                  or mapped.version_ts::numeric < ${tsSeconds(input.editedTs)}
                then ${input.editedTs} else mapped.version_ts end
              where mapped.workspace_id = ${linked.workspaceId}::uuid
                and mapped.slack_channel_id = ${linked.slackChannelId}
                and mapped.channel_id = ${linked.channelId}::uuid
                and mapped.slack_ts = ${input.slackTs}
                and mapped.message_id is not null
                and exists (
                  select 1 from ${slackOutbound} as job
                  where job.message_id = mapped.message_id
                    and job.kind = 'edit'
                    and job.slack_user_id = ${input.slackUserId}
                    and job.posting_at is not null
                    and ${withinCall(input.editedTs)}
                )
              returning mapped.slack_ts`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        return rows.length > 0;
      }),
    );
  }).pipe(Effect.withSpan("isSlackEditEcho"));

/**
 * Whether Slack's `reaction_added` (`on`) or `reaction_removed` of message
 * `slackTs` by Slack user `slackUserId` at `eventTs` is the echo of a
 * reaction Zeke set (a reaction job of theirs with that emoji and that
 * direction whose call was out around then). An event Zeke cannot place
 * in time (no `eventTs`) is never an echo. One lookup by the map's key,
 * then a range of `slack_outbound_message_idx`.
 */
export const isSlackReactionEcho = (
  linked: LinkedChannel,
  input: {
    readonly slackTs: string;
    readonly slackUserId: string;
    readonly emoji: string;
    readonly on: boolean;
    readonly eventTs: string | null;
  },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(input.slackTs) || input.eventTs === null || !isSlackTs(input.eventTs)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly echo: boolean }>(
        sql`select exists (
            select 1 from slack_messages as mapped
            join ${slackOutbound} as job on job.message_id = mapped.message_id
            where mapped.workspace_id = ${linked.workspaceId}::uuid
              and mapped.slack_channel_id = ${linked.slackChannelId}
              and mapped.channel_id = ${linked.channelId}::uuid
              and mapped.slack_ts = ${input.slackTs}
              and job.kind = 'reaction'
              and job.emoji = ${input.emoji}
              and job.reaction_on = ${input.on}
              and job.slack_user_id = ${input.slackUserId}
              and job.posting_at is not null
              and ${withinCall(input.eventTs)}
          ) as echo`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.echo === true;
  }).pipe(Effect.withSpan("isSlackReactionEcho"));

/** What {@link retrySlackJobs} did. */
export interface SlackJobsRetried {
  readonly ids: ReadonlyArray<string>;
  /** The message's new change, or `null` when nothing was failed. */
  readonly change: number | null;
}

/**
 * Try again, for the person's own jobs of message `messageId` that failed:
 * each is queued again from its first attempt, and the message takes the
 * channel's next change, so their app reads the line gone. In one
 * transaction after `lockChannel`, never in an archived channel
 * ({@link ChannelArchived}), only in a channel still synced with Slack,
 * and only for someone who can write there now: their own account
 * connected, or, with `botOn`, Zeke Sync able to post for them
 * ({@link SlackAccountNeeded} otherwise). Nothing failed: nothing
 * changes.
 *
 * Who each goes as:
 *
 * - A post that never went decides again, as a new one does
 *   ({@link chooseSlackPoster}): as the person once they connected, else
 *   through the bot.
 * - A post one of whose calls may have gone keeps its poster: its read
 *   would look for the wrong sender's message and post it twice. Gone as
 *   another Slack user than the person's now, it stays failed as
 *   `other-account`, which the window says (connected again as that
 *   Slack user, Try again takes it as any other); gone as the bot, it
 *   goes again only while that bot is ready, else it stays failed as
 *   `bot`.
 * - An edit, a delete or a reaction goes as it went: the bot's while it
 *   is ready (else `bot`), the person's with their account now (else it
 *   stays as it is).
 *
 * With the bot off everything goes as the person, as before the bot.
 */
export const retrySlackJobs = (
  access: ChannelAccess,
  input: { readonly messageId: string; readonly botOn?: boolean },
) =>
  Effect.gen(function* () {
    const none: SlackJobsRetried = { ids: [], change: null };
    if (!uuidShape.test(input.messageId)) {
      return none;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (channel.isArchived) {
          return yield* new ChannelArchived();
        }
        const sync = yield* slackSyncOf(tx, access, { botOn: input.botOn === true });
        if (sync === undefined) {
          return none;
        }
        if (posterFor("person", sync) === null) {
          return yield* new SlackAccountNeeded({ postedAsYou: false });
        }
        // Someone who may no longer post here takes back only their deletes,
        // as a delete needs no right to post.
        const mayPost = canPostInChannel({
          isInChannel: actor.isInChannel,
          isArchived: channel.isArchived,
        });
        const mine = and(
          eq(slackOutbound.messageId, input.messageId),
          eq(slackOutbound.channelId, access.channelId),
          eq(slackOutbound.userId, access.userId),
          eq(slackOutbound.state, "failed"),
        );
        // A call that may have gone: a text post's (its sent text kept) or
        // a share of files (`share_may_have_gone`, kept the same way).
        const mayHaveGone = sql`(${slackOutbound.kind} = 'post'
          and ${slackOutbound.postingAt} is not null
          and (${slackOutbound.sentText} is not null or ${slackOutbound.shareMayHaveGone}))`;
        const failed = yield* tx
          .select({
            id: slackOutbound.id,
            kind: slackOutbound.kind,
            poster: slackOutbound.poster,
            slackUserId: slackOutbound.slackUserId,
            failure: slackOutbound.failure,
            mayHaveGone: sql<boolean>`${mayHaveGone}`,
          })
          .from(slackOutbound)
          .where(mine)
          .pipe(Effect.mapError(toDatabaseError));
        const decided = failed.flatMap((job) => {
          const decision = retryAs(job, sync);
          // Someone who may no longer post here takes back only their
          // deletes; what stays failed says why all the same.
          return decision === undefined ||
            (decision.kind === "retry" && !mayPost && job.kind !== "delete")
            ? []
            : [{ job, decision }];
        });
        const heldBack: Array<string> = [];
        const retried: Array<string> = [];
        for (const { job, decision } of decided) {
          if (decision.kind === "held") {
            if (job.failure === decision.failure) {
              continue;
            }
            yield* tx
              .update(slackOutbound)
              .set({ failure: decision.failure })
              .where(and(mine, eq(slackOutbound.id, job.id)))
              .pipe(Effect.mapError(toDatabaseError));
            heldBack.push(job.id);
            continue;
          }
          yield* tx
            .update(slackOutbound)
            .set({
              // A post one of whose calls may have gone looks in Slack first
              // (its `posting_at` and `sent_text` kept), then posts, since its
              // author asked.
              state: sql`case when ${mayHaveGone} then 'unknown' else 'queued' end`,
              failure: null,
              attempts: 0,
              nextTryAt: sql`now()`,
              doneAt: null,
              leaseUntil: null,
              authorRetried: true,
              retriedAt: sql`now()`,
              // A post's uploads start afresh (Slack drops files never
              // shared), unless its share's call may have gone (no answer of
              // Slack to it): then `files.info` looks for those files first.
              slackFileIds: sql`case when ${slackOutbound.shareMayHaveGone}
                then ${slackOutbound.slackFileIds} else '{}'::text[] end`,
              slackUserId: decision.as.slackUserId,
              poster: decision.as.poster,
              linkId: sync.linkId,
              // A post's read starts afresh over its whole window.
              slackTs: null,
            })
            .where(and(mine, eq(slackOutbound.id, job.id)))
            .pipe(Effect.mapError(toDatabaseError));
          retried.push(job.id);
        }
        if (retried.length === 0 && heldBack.length === 0) {
          return none;
        }
        const change = yield* stampMessage(tx, {
          workspaceId: access.workspaceId,
          channelId: access.channelId,
          messageId: input.messageId,
        });
        const done: SlackJobsRetried = { ids: retried, change };
        return done;
      }),
    );
  }).pipe(Effect.withSpan("retrySlackJobs"));

/** What Try again does with one failed job: go again as `as`, or stay failed as `failure`. */
type RetryDecision =
  | { readonly kind: "retry"; readonly as: SlackPostAs }
  | { readonly kind: "held"; readonly failure: (typeof slackOutboundFailures)[number] };

/**
 * Who one failed job goes as on Try again ({@link retrySlackJobs} says
 * the rules), or why it stays failed; `undefined` leaves it as it is.
 */
const retryAs = (
  job: {
    readonly kind: "post" | "edit" | "delete" | "reaction";
    readonly poster: SlackPoster;
    readonly slackUserId: string;
    readonly mayHaveGone: boolean;
  },
  sync: SlackSync,
): RetryDecision | undefined => {
  const own = ownPostAs(sync);
  // The bot that made a job of the bot's, ready now: only it may finish it.
  const sameBot =
    sync.bot !== null && sync.bot.ready && sync.bot.slackUserId === job.slackUserId
      ? ({ poster: "bot", slackUserId: sync.bot.slackUserId } as const)
      : null;
  if (job.kind === "post" && !job.mayHaveGone) {
    // Decides again, as a new post: someone may post (Try again asked first).
    const as = posterFor("person", sync);
    return as === null ? undefined : { kind: "retry", as };
  }
  if (job.kind === "post") {
    if (job.poster === "bot") {
      return sameBot === null ? { kind: "held", failure: "bot" } : { kind: "retry", as: sameBot };
    }
    return own !== null && own.slackUserId === job.slackUserId
      ? { kind: "retry", as: own }
      : { kind: "held", failure: "other-account" };
  }
  if (job.poster === "bot") {
    // Only that bot changes a bot post: with the bot off, or another bot,
    // it stays failed as `bot`.
    return sameBot === null || !sync.botOn
      ? { kind: "held", failure: "bot" }
      : { kind: "retry", as: sameBot };
  }
  return own === null ? undefined : { kind: "retry", as: own };
};

/**
 * At most `limit` jobs still to do that have been due for a while with no
 * consumer on them, oldest first: their queue message was lost. Through
 * `slack_outbound_due_idx`. `onlyWorkspaceIds` keeps it to those
 * workspaces (tests share one Postgres).
 */
export const listStuckSlackJobs = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const only = input.onlyWorkspaceIds?.filter((id) => uuidShape.test(id));
    // Named but none valid: none, as `pruneSlackJobs` does.
    if (only !== undefined && only.length === 0) {
      return [];
    }
    const rows = yield* drizzle
      .select({ id: slackOutbound.id })
      .from(slackOutbound)
      .where(
        and(
          isOpen,
          sql`${slackOutbound.nextTryAt} < now() - make_interval(mins => ${stuckAfterMinutes})`,
          sql`(${slackOutbound.leaseUntil} is null or ${slackOutbound.leaseUntil} < now())`,
          only === undefined ? undefined : inArray(slackOutbound.workspaceId, only),
        ),
      )
      .orderBy(slackOutbound.nextTryAt)
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listStuckSlackJobs"));

/**
 * Deletes at most `limit` jobs done with or skipped more than
 * {@link slackJobKeepDays} days ago, through `slack_outbound_done_idx`. A
 * failed job stays while its message does: it is the author's "Not sent
 * to Slack". Answers how many went.
 */
export const pruneSlackJobs = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const only = input.onlyWorkspaceIds?.filter((id) => uuidShape.test(id));
    if (only !== undefined && only.length === 0) {
      return 0;
    }
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`delete from ${slackOutbound} where id in (
          select id from ${slackOutbound}
          where state in ('done', 'skipped')
            and done_at < now() - make_interval(days => ${slackJobKeepDays})
            ${
              only === undefined
                ? sql``
                : sql`and workspace_id in (${sql.join(
                    only.map((id) => sql`${id}::uuid`),
                    sql`, `,
                  )})`
            }
          order by done_at
          limit ${input.limit}
        ) returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("pruneSlackJobs"));
