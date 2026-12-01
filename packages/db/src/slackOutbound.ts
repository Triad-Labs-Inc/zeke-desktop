import { slackLengthOf, slackTextMaxLength } from "@zeke/shared/slackText";
import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { lockChannelRow, stampMessage } from "./channelRowLock.ts";
import { type ChannelAccess, type ChannelScope, lockChannel } from "./channels.ts";
import {
  type ChannelVisibility,
  channels,
  messages,
  slackAccounts,
  slackOutbound,
  type slackOutboundFailures,
  slackPeople,
  slackWorkspaces,
} from "./schema.ts";
import type { EncryptedSlackToken } from "./slackConnections.ts";
import { findLinkedChannelOfLink, type LinkedChannel } from "./slackLinks.ts";
import { uuidShape } from "./workspaces.ts";

/** A Slack `ts`, as `slack_outbound_ts_check` takes it (`isSlackTs` in `slackMessages.ts`). */
const isSlackTs = (ts: string) => /^\d{1,12}\.\d{1,9}$/.test(ts);

/**
 * What Zeke writes to Slack as a member (`slack_outbound`): the jobs a
 * Zeke write in a channel synced with Slack leaves for the live queue's
 * consumer (`slackOutbound.ts` in `apps/server`), which posts each with
 * the author's own Slack token. Zeke Sync has no bot and never posts as
 * itself; a message that came from Slack is never posted back, since only
 * the writes of `messages.ts`, `messageEdits.ts`, `messageDeletes.ts` and
 * `messageReactions.ts` make jobs, and the Slack writer (`slackMessages.ts`)
 * makes none.
 *
 * - A channel is synced ({@link slackSyncOf}) while it has an active link
 *   of a connected workspace whose Slack channel is not gone, deleted or
 *   archived, and not private with a public Zeke channel: exactly when
 *   `findLinkedChannel` would carry Slack's messages into it. There, every
 *   write needs the writer's own connected Slack account
 *   ({@link SlackAccountNeeded}; taking one's own reaction back does not),
 *   a message or an edit at most `slackTextMaxLength` characters as
 *   Slack's text ({@link SlackTextTooLong}), and the write's own
 *   transaction inserts its job.
 * - Every new message gets its post job, and the consumer decides what can
 *   go: a reply whose thread is not in Slack fails with its reason, so the
 *   author is told. A message with files posts them with its text, one
 *   upload a run ({@link recordSlackUpload}), then shares them all in one
 *   message ({@link markSlackFilesShared}); Slack's answer names no
 *   message, so the post is mapped by `files.info`'s shares or by Slack's
 *   event of it, known by its files. An
 *   edit, a delete or a reaction gets one only for a message in Slack, or
 *   on its way ({@link isInSlack}).
 * - A job names the message and the author's Slack user at the write; the
 *   consumer reads the text and the reaction from Zeke when it runs, so the
 *   newest is what Slack gets, and posts only with that Slack user's
 *   token.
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
 * carried; the echo checks take the `LinkedChannel` of a signed Slack
 * event, whose ids are lookup keys only. A Zeke write and Try again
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

/** The writer's own Slack account is not connected, in a channel synced with Slack. */
export class SlackAccountNeeded extends Schema.TaggedError<
  SlackAccountNeeded,
  { readonly brand: unique symbol }
>()("SlackAccountNeeded", {}) {}

/** A message or an edit longer than `slackTextMaxLength`, in a channel synced with Slack. */
export class SlackTextTooLong extends Schema.TaggedError<
  SlackTextTooLong,
  { readonly brand: unique symbol }
>()("SlackTextTooLong", {}) {}

/** How often a job is tried before it is `failed` (`unavailable`). */
export const slackJobMaxAttempts = 8;

/** How long a consumer holds the jobs it claimed: far longer than one call. */
const leaseMinutes = 5;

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

/** A channel synced with Slack, as a Zeke write reads it under its channel's lock. */
export interface SlackSync {
  readonly linkId: string;
  readonly slackChannelId: string;
  /** The writer's own connected Slack user there, or `null` for none. */
  readonly slackUserId: string | null;
}

/**
 * Whether the channel `scope` names is synced with Slack now, and the
 * writer's (`scope.userId`) own connected Slack user, inside a write's
 * transaction after the channel's lock (a link or an unlink of an existing
 * channel takes that lock too, so the answer holds for the write). One
 * statement through the active links' unique index on the channel and the
 * primary keys of the workspace's connection, its Slack channel and the
 * writer's account. `undefined` for a channel not synced, which costs only
 * the index probe that finds no link.
 */
export const slackSyncOf = (
  tx: Transaction,
  scope: ChannelScope,
): Effect.Effect<SlackSync | undefined, DatabaseError> =>
  tx
    .execute<{
      readonly link_id: string;
      readonly slack_channel_id: string;
      readonly slack_user_id: string | null;
    }>(
      sql`select link.id as link_id, link.slack_channel_id, account.slack_user_id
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
        where link.channel_id = ${scope.channelId}::uuid
          and link.workspace_id = ${scope.workspaceId}::uuid
          and link.status = 'active'
          and not (slack_channel.is_private and channel.visibility = 'public')`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) =>
        row === undefined
          ? undefined
          : {
              linkId: row.link_id,
              slackChannelId: row.slack_channel_id,
              slackUserId: row.slack_user_id,
            },
      ),
    );

/**
 * The check every Zeke write in a synced channel passes: the writer's own
 * Slack account connected ({@link SlackAccountNeeded}). Answers their
 * Slack user.
 */
export const checkSlackAccount = (sync: SlackSync): Effect.Effect<string, SlackAccountNeeded> =>
  sync.slackUserId === null
    ? Effect.fail(new SlackAccountNeeded())
    : Effect.succeed(sync.slackUserId);

/**
 * {@link checkSlackAccount}, and for a message or an edit, a text of at
 * most `slackTextMaxLength` characters written as Slack's
 * ({@link SlackTextTooLong}, `slackLengthOf`), so a message Slack
 * would refuse is refused before it shows.
 */
export const checkSlackWrite = (
  sync: SlackSync,
  text: string,
): Effect.Effect<string, SlackAccountNeeded | SlackTextTooLong> =>
  checkSlackAccount(sync).pipe(
    Effect.flatMap((slackUserId) =>
      text.length > slackTextMaxLength || slackLengthOf(text) > slackTextMaxLength
        ? Effect.fail(new SlackTextTooLong())
        : Effect.succeed(slackUserId),
    ),
  );

/**
 * Whether message `messageId` is in Slack or on its way there: the map
 * holds it (written in Slack, or posted from Zeke), or a post of it is not
 * given up. One statement through the map's unique index on the message
 * and `slack_outbound_message_idx`.
 */
export const isInSlack = (tx: Transaction, scope: ChannelScope, messageId: string) =>
  tx
    .execute<{ readonly in_slack: boolean }>(
      sql`select exists (
          select 1 from slack_messages as mapped where mapped.message_id = ${messageId}::uuid
        ) or exists (
          select 1 from ${slackOutbound} as job
          where job.message_id = ${messageId}::uuid
            and job.channel_id = ${scope.channelId}::uuid
            and job.kind = 'post'
            and job.state in ('queued', 'posting', 'unknown', 'done')
        ) as in_slack`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.in_slack === true),
    );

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
 * message is written, and answers its id. `slackUserId` is the writer's
 * own Slack user, which {@link checkSlackWrite} answered.
 */
export const queueSlackJob = (
  tx: Transaction,
  scope: ChannelScope,
  sync: SlackSync,
  input: {
    readonly messageId: string;
    readonly slackUserId: string;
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
      slackUserId: input.slackUserId,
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
  readonly kind: "post" | "edit" | "delete" | "reaction";
  readonly emoji: string | null;
  /** The state it was claimed in: `posting` or `unknown` when an earlier call may have gone. */
  readonly state: "queued" | "posting" | "unknown";
  readonly attempts: number;
  readonly postingAt: Date | null;
  readonly sentText: string | null;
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
  kind: slackOutbound.kind,
  emoji: slackOutbound.emoji,
  state: slackOutbound.state,
  attempts: slackOutbound.attempts,
  postingAt: slackOutbound.postingAt,
  sentText: slackOutbound.sentText,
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
  kind: row.kind,
  emoji: row.emoji,
  state: row.state === "posting" || row.state === "unknown" ? row.state : "queued",
  attempts: row.attempts,
  postingAt: row.postingAt,
  sentText: row.sentText,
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
 * as a claim does. One statement by the primary key.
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
        leaseUntil: sql`now() + make_interval(mins => ${leaseMinutes})`,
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

/**
 * The author's own stored Slack token for `job`: their account in the
 * job's workspace, while connected and still the job's Slack user (never
 * another Slack user's, even should the person have connected another
 * account since), of the Slack workspace connected now (never a token of
 * another company's Slack the person used before). `undefined` otherwise.
 * One lookup by each primary key.
 */
export const findSlackJobToken = (
  job: SlackJob,
): Effect.Effect<EncryptedSlackToken | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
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
      .where(
        and(
          eq(slackAccounts.workspaceId, job.workspaceId),
          eq(slackAccounts.userId, job.userId),
          eq(slackAccounts.status, "connected"),
          eq(slackAccounts.slackUserId, job.slackUserId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ||
      row.ciphertext === null ||
      row.iv === null ||
      row.keyVersion === null
      ? undefined
      : { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion };
  }).pipe(Effect.withSpan("findSlackJobToken"));

/**
 * The {@link LinkedChannel} a job writes to, by the rules of
 * `findLinkedChannelOfLink`: none (`undefined`) once its link is turned
 * off, its workspace disconnected, its Slack channel closed, or the link
 * names another Zeke channel. The job then has nothing to do.
 */
export const findSlackJobLink = (
  job: SlackJob,
): Effect.Effect<LinkedChannel | undefined, DatabaseError, Database> =>
  findLinkedChannelOfLink(job.linkId).pipe(
    Effect.map((linked) =>
      typeof linked === "string" ||
      linked.channelId !== job.channelId ||
      linked.workspaceId !== job.workspaceId ||
      // As `slackSyncOf`: a private Slack channel's link to a public Zeke
      // channel is not synced (the server turns it off).
      (linked.slackChannelPrivate && linked.channelVisibility === "public")
        ? undefined
        : linked,
    ),
    Effect.withSpan("findSlackJobLink"),
  );

/** What a job needs of Zeke when it runs, read together. */
export interface SlackJobFacts {
  /** `null` for a message that is no longer a text entry of its channel. */
  readonly message: {
    readonly text: string;
    readonly deleted: boolean;
    readonly parentMessageId: string | null;
    readonly alsoInChannel: boolean;
    /** The Zeke users its text mentions, as saved. */
    readonly mentionedUserIds: ReadonlyArray<string>;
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
        mentionedUserIds: mentionedUserIdsOf(row.mentions),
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

/** The user ids a stored `mentions` names, read loosely: nothing for anything else. */
const mentionedUserIdsOf = (mentions: unknown): ReadonlyArray<string> => {
  if (typeof mentions !== "object" || mentions === null || !("userIds" in mentions)) {
    return [];
  }
  const userIds: unknown = mentions.userIds;
  return Array.isArray(userIds)
    ? userIds.filter((userId): userId is string => typeof userId === "string")
    : [];
};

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
        .set({ state: outcome.kind, doneAt: sql`now()`, leaseUntil: null, sentText: null })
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
            .set({ state: outcome.kind, doneAt: sql`now()`, leaseUntil: null, sentText: null })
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
  },
) =>
  tx
    .execute<{ readonly slack_ts: string }>(
      sql`insert into slack_messages
          (workspace_id, slack_channel_id, channel_id, slack_ts, message_id, origin,
            version_ts)
        select ${row.workspaceId}::uuid, ${row.slackChannelId}, ${row.channelId}::uuid,
          ${row.slackTs}, ${row.messageId}::uuid, 'zeke', ${row.slackTs}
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
 * each is queued again from its first attempt, as their Slack user now,
 * and the message takes the channel's next change, so their app reads the
 * line gone. In one transaction after `lockChannel`, only in a channel
 * still synced with Slack and with the person's own account connected
 * ({@link SlackAccountNeeded} otherwise). Nothing failed: nothing changes.
 *
 * A post whose call may have gone under another Slack user than the
 * person's now is not tried again: its read would look for the wrong
 * user's message and post it twice. It stays failed as `other-account`,
 * which the window says; connected again as that Slack user, Try again
 * takes it as any other.
 */
export const retrySlackJobs = (access: ChannelAccess, input: { readonly messageId: string }) =>
  Effect.gen(function* () {
    const none: SlackJobsRetried = { ids: [], change: null };
    if (!uuidShape.test(input.messageId)) {
      return none;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor } = yield* lockChannel(tx, access, []);
        const sync = yield* slackSyncOf(tx, access);
        if (sync === undefined) {
          return none;
        }
        const slackUserId = yield* checkSlackAccount(sync);
        // Someone who may no longer post here takes back only their deletes,
        // as a delete needs no right to post.
        const mayPost = canPostInChannel({ isInChannel: actor.isInChannel });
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
        const mayHaveGoneAsAnother = sql`(${mayHaveGone}
          and ${slackOutbound.slackUserId} <> ${slackUserId})`;
        const heldBack = yield* tx
          .update(slackOutbound)
          .set({ failure: "other-account" })
          .where(and(mine, mayHaveGoneAsAnother, sql`${slackOutbound.failure} <> 'other-account'`))
          .returning({ id: slackOutbound.id })
          .pipe(Effect.mapError(toDatabaseError));
        const retried = yield* tx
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
            slackUserId,
            linkId: sync.linkId,
            // A post's read starts afresh over its whole window.
            slackTs: null,
          })
          .where(
            and(
              mine,
              sql`not ${mayHaveGoneAsAnother}`,
              mayPost ? undefined : eq(slackOutbound.kind, "delete"),
            ),
          )
          .returning({ id: slackOutbound.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (retried.length === 0 && heldBack.length === 0) {
          return none;
        }
        const change = yield* stampMessage(tx, {
          workspaceId: access.workspaceId,
          channelId: access.channelId,
          messageId: input.messageId,
        });
        const done: SlackJobsRetried = { ids: retried.map((row) => row.id), change };
        return done;
      }),
    );
  }).pipe(Effect.withSpan("retrySlackJobs"));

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
