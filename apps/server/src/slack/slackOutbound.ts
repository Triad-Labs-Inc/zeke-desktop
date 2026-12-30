import { customEmojiNameOfReaction } from "@zeke/shared/customEmojiNames";
import {
  claimSlackJobForUploads,
  claimSlackJobs,
  clearSlackLiveReadWaiting,
  type Database,
  type DatabaseError,
  findSlackJobLink,
  findSlackMentionPeople,
  findSlackMentionedSlackPeople,
  findSlackPeopleNamed,
  type LinkedChannel,
  isSlackTs,
  isSlackTsAfter,
  mapSlackPost,
  noteSlackLiveReadWaiting,
  pauseSlackMethod,
  markSlackFilesShared,
  readSlackJobFacts,
  recordSlackUpload,
  saveLostPostProgress,
  settleSlackJob,
  slackMessageOfTs,
  type SlackJob,
  type SlackJobFacts,
  type SlackJobFile,
  type SlackJobOutcome,
  slackJobsWaiting,
  nextWaitingSlackPost,
  slackPauseLeft,
  startSlackPosting,
} from "@zeke/db";
import {
  slackNameOfEmoji,
  slackTextMaxLength,
  quietSlackBroadcasts,
  slackUserIdsIn,
  withAgentLineForSlack,
  zekeTextToSlack,
} from "@zeke/shared/slackText";
import { Effect, Option, Predicate, type Redacted, Result } from "effect";
import type { FileStoreUnavailable } from "../FileStore.ts";
import type { TimeoutError } from "effect/Cause";
import { Rooms } from "../Rooms.ts";
import { tellSlackSyncChanged } from "../tellRooms.ts";
import type { FileStepResult } from "./slackFiles.ts";
import type {
  SlackApi,
  SlackCallFailure,
  SlackMessagesPage,
  SlackPostIdentity,
} from "./slackApi.ts";
import type { ReadAsBot } from "./slackBotReads.ts";
import { backoffSeconds, comparableSlackText, isWait } from "./slackInbound.ts";
import { isZekeSyncPost, senderOf, showsSentName } from "./zekeSyncPosts.ts";

/**
 * The jobs a Zeke write in a channel synced with Slack leaves
 * (`slack_outbound`, `slackOutbound.ts` in `@zeke/db`), run by the live
 * queue's consumer: each posts, edits, deletes or reacts in Slack with the
 * token of who it goes as (`poster`, decided in the write): the author's
 * own, never another person's, or the Zeke Sync bot's for someone with no
 * connected account (`SLACK_BOT=on`). A bot post always carries its
 * author's Zeke name (`username`, `slackBotUsername`) and their picture
 * (`icon_url`, an icon address from `ensureSlackIcon`, left out when they
 * have none or it cannot be read now), so Zeke Sync never posts as
 * itself; its edits and deletes go with the bot's token, which Slack keeps
 * the name on (untried). A bot job with no bot to call with (not ready,
 * another bot user, or `SLACK_BOT=off`) fails `bot` without calling
 * Slack. Only Zeke's own writes make jobs, so a message that came from
 * Slack is never posted back.
 *
 * The live queue carries Slack's events and these jobs alike, so one
 * consumer at a time (concurrency 1) works both: a post's answer is mapped
 * before the event of that post is read, unless the answer was lost.
 *
 * What each job does, reading Zeke as it is when the job runs:
 *
 * - `post`: the message's text as Slack mrkdwn (`zekeTextToSlack`), its
 *   mentions written as Slack's for the members matched to Slack people;
 *   a reply under its parent's Slack `ts` (waiting while the parent's own
 *   post is out), `reply_broadcast` for one also sent to the channel;
 *   `@channel` and `@here` as Slack's broadcast only in the main list,
 *   and never in a bot post (written `＠channel` there, edits and file
 *   shares included). The
 *   answer's `ts` goes in the map in the same step as the job is done. A
 *   message deleted before it ran posts nothing.
 * - `post` of a message with files: Slack's upload steps, as the author.
 *   The live queue hands the uploads to the history queue
 *   (`takeUploads`, claimed by `claimSlackJobForUploads`) and puts the
 *   job off, since one file's bytes can take minutes and the live queue
 *   has one lane for every workspace. There, one file a step:
 *   `files.getUploadURLExternal`, then its bytes streamed from the file
 *   store to the address Slack gave (on Slack's file hosts only), its
 *   Slack id kept on the job (`recordSlackUpload`); after the last, the
 *   job goes back to the live queue, due a second later, and one
 *   `files.completeUploadExternal` shares them all in one message, the
 *   text as its comment, under the parent for a reply (Slack's sharing has
 *   no "also send to the channel"). Its answer names no message: the job
 *   asks `files.info` for the message that shares the first file, and
 *   otherwise is done unmapped, and Slack's event of the message, known by
 *   its files, maps it (`slackInbound.ts`). A share with no answer
 *   (`share_may_have_gone`) is looked for with `files.info` at about one
 *   and five minutes, then fails `unavailable` and waits for its author's
 *   Try again, which looks once more and shares again: never by itself.
 *   Slack refusing a file (its type, its size, a workspace's or a Slack
 *   Connect rule) fails the job as `file-refused`, which its author's app
 *   offers no Try again for: the same file would be refused again. An
 *   upload address off Slack's hosts, or one that redirects, is Slack out
 *   of reach (`unavailable`).
 * - `edit`: `chat.update` of the message's Slack `ts` with its text now.
 * - `delete`: `chat.delete`; a message Slack no longer has is done.
 * - `reaction`: the author's reaction as Zeke holds it now, added or taken
 *   back (`reactions.add`, `reactions.remove`); one already so in Slack is
 *   done.
 *
 * Before a call the job is `posting`, with the text it sends: Slack's
 * event for it is then known for ours (`slackInbound.ts`). A call with no
 * answer leaves a post `unknown`: before posting again the next try reads
 * the channel (or the thread) since the first call for a message of that
 * Slack user with that text, and takes it if found, so a lost answer does
 * not post twice (a message that shows up only after that read is the one
 * duplicate left; the event's adoption usually takes it first).
 *
 * Failures: Slack's `Retry-After` is saved per workspace and method
 * (`slack_pauses`), so every consumer waits it out, and does not count as
 * a try; a token Slack says is dead marks the account (`withJobToken`)
 * and the job fails (`account`), as one with no account does (for the
 * bot: the bot is marked, and `bot`); a bot call Slack answers
 * `not_in_channel` notes the bot out of the channel (no removal) and, for
 * a post, joins a public channel nobody took it out of once and posts
 * again, else fails `bot`; Slack's
 * refusals become the job's failure (`not-in-channel`, `channel-closed`,
 * `too-long`, `not-allowed`, `restricted`, `refused`; a missing scope is
 * `account`); Slack out of reach, its own passing trouble answered as
 * `ok: false` included, is tried again after a backoff, at most
 * `slackJobMaxAttempts` times. What cannot go fails with its reason too:
 * the link turned off on the way (`link-off`), a reply whose thread is not
 * in Slack (`no-thread`), a boundary not read in five minutes
 * (`unavailable`). A message with files posts them (see `post` of files
 * below); `files-only` is never given now. A failed
 * job stamps its message, and the room hears it, so the author's app shows
 * "Not sent to Slack" and why, with Try again where it can help.
 *
 * Logs are fixed sentences: never a text, a name, a token or an id.
 */

/** What the consumer answers for each job it was given. */
export interface OutboundResult {
  readonly jobId: string;
  /** Seconds until the job is due again, or `null` when it is settled (or not this run's). */
  readonly retryInSeconds: number | null;
}

export interface SlackOutboundDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  readonly rooms: Rooms["Service"];
  /** Sends the live queue these jobs (`SlackWork.enqueueOutbound`). */
  readonly enqueue: (jobIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Sends posts' uploads to the history queue (`SlackWork.enqueueSlackUploads`). */
  readonly enqueueUploads: (jobIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Runs `call` with the job's stored token (`Slack`'s `withStoredToken`
   * over `findSlackJobToken`): the author's own, or for a job of the bot
   * the bot's. `None` when there is none as the job's Slack user (for the
   * bot: not ready, another bot user, or `SLACK_BOT=off`); a token that
   * does not decrypt, or that Slack answers is dead, marks that account
   * (or the bot) and fails with `SlackTokenRevoked`.
   */
  readonly withJobToken: <A>(
    job: SlackJob,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, SlackCallFailure | DatabaseError | TimeoutError>;
  /**
   * Who a bot post of `job` is shown as: its author's Zeke name, made safe
   * (`slackBotUsername`), and their picture's icon address, or none when
   * they have no picture or it cannot be read now (never a failed post).
   */
  readonly identity: (
    job: SlackJob,
  ) => Effect.Effect<SlackPostIdentity, DatabaseError | TimeoutError>;
  /**
   * A read as the Zeke Sync bot, first, in a linked channel it is in
   * (`slackBotReads.ts`): the lost-post read's pages.
   */
  readonly readAsBot: ReadAsBot;
  /** Our clock just before a bot call (`slackBotCheckStart`), for a `not_in_channel` it may answer. */
  readonly botCheckStart: Effect.Effect<string, DatabaseError | TimeoutError>;
  /**
   * Slack answered the bot's call `not_in_channel`, for a call started at
   * `startedAt`: notes the bot out of the channel (no removal), and for a
   * post (`join`) puts it in a public channel nobody took it out of, once.
   * Answers whether the bot is in the channel now, so the post goes again.
   */
  readonly botNotInChannel: (
    job: SlackJob,
    linked: LinkedChannel,
    input: { readonly startedAt: string; readonly join: boolean },
  ) => Effect.Effect<boolean>;
  /** A message file's bytes from the file store, streamed; `None` when nothing is stored. */
  readonly readFile: (
    workspaceId: string,
    fileId: string,
  ) => Effect.Effect<Option.Option<ReadableStream<Uint8Array>>, FileStoreUnavailable>;
}

/**
 * Where a job runs: the live queue (`live`), or the history queue for a
 * post's uploads (`uploads`), which may take minutes and so never run in
 * the live queue's one lane.
 */
type Lane = "live" | "uploads";

/**
 * A job's outcome, and what the lane does once it is settled: hand the
 * post's next upload to the history queue (`upload`), or its share back to
 * the live queue (`share`).
 */
type LaneOutcome = SlackJobOutcome & { readonly handOff?: "upload" | "share" };

/**
 * How long the live queue puts off a post whose uploads it handed to the
 * history queue: their chain brings it back for the share, and only if
 * that chain is lost (a Worker from before it acks its message unread) is
 * it handed over again then.
 */
const uploadsHandOffSeconds = 10 * 60;

/**
 * A post handed on, nothing of it gone to Slack: its next upload to the
 * history queue, the job put off until the uploads' chain brings it back
 * ({@link uploadsHandOffSeconds}); or its share to the live queue, due at
 * the settle's shortest wait.
 */
const handOffTo = (next: "upload" | "share"): LaneOutcome => ({
  kind: "retry",
  delaySeconds: next === "upload" ? uploadsHandOffSeconds : 0,
  counted: false,
  nothingWent: true,
  handOff: next,
});

/** How long a reply waits for its parent's post, which runs first. */
const parentWaitSeconds = 5;

/** How long after a post with no answer it is tried again (Slack's event usually comes first). */
const unknownWaitSeconds = 60;

/**
 * The window a lost call's post is looked for in: from a minute before the
 * call to two minutes after it (Slack's clock and Postgres' may differ a
 * little). Bounded, so the read always ends.
 */
const lostCallLookBackSeconds = 60;
const lostCallLookAheadSeconds = 120;

/**
 * How long after a lost call its post is looked for in Slack: about a
 * minute after it (`unknownWaitSeconds`), then once more at five minutes;
 * found in neither, the job fails (`unavailable`) and its author decides
 * with Try again. A post whose call may have gone never posts again by
 * itself.
 */
const lostCallGiveUpSeconds = 300;

/**
 * How many messages one page of that read asks for. An app outside the
 * Marketplace gets at most 15 a call
 * (https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps),
 * so the read goes page by page until the window is covered.
 */
const lostCallReadLimit = 100;

/**
 * The most pages one try of that read takes; it goes on from where it
 * stopped (`saveLostPostProgress`) at the next try.
 */
const lostCallReadPages = 10;

/** How long an unknown post waits between its reads, at least, before its last one at five minutes. */
const lostCallReadGapSeconds = 30;

/** How long a job waits for its link's boundary, read after the link commits. */
const boundaryWaitSeconds = 10;

/**
 * How long after it was made a job waits for that boundary at most: it is
 * read within seconds of the link; one still unread by then (Slack out of
 * reach, which the hourly sweep retries) fails as `unavailable`, so its
 * author sees it and can try again.
 */
const boundaryGiveUpSeconds = 300;

/** Slack's error codes, from the methods' pages, that say what a job's failure is. */
const closedCodes = new Set(["is_archived", "is_inactive", "channel_is_archived"]);
const tooLongCodes = new Set(["msg_too_long"]);
const notAllowedCodes = new Set([
  "cant_update_message",
  "cant_delete_message",
  "edit_window_closed",
  "compliance_exports_prevent_deletion",
]);
/**
 * Codes that say a setting of the Slack workspace refuses it:
 * `restricted_action` ("A workspace preference prevents the authenticated
 * user from posting", which is how a workspace that limits `@channel` and
 * `@here` answers) and its kinds, and a reply sent to the channel too that
 * Slack will not broadcast.
 */
const restrictedCodes = new Set([
  "restricted_action",
  "restricted_action_read_only_channel",
  "restricted_action_thread_only_channel",
  "restricted_action_non_threadable_channel",
  "restricted_action_thread_locked",
  "cant_broadcast_message",
]);
/**
 * Slack's codes for a file it will not take, from the pages of
 * `files.getUploadURLExternal` and `files.completeUploadExternal`.
 */
const fileRefusedCodes = new Set([
  "file_type_not_allowed",
  "file_upload_size_restricted",
  "file_uploads_disabled",
  "file_uploads_except_images_disabled",
  "blocked_file_type",
  "slack_connect_blocked_file_type",
  "slack_connect_clip_sharing_blocked",
  "slack_connect_file_upload_sharing_blocked",
  "storage_limit_reached",
  "user_is_external_guest",
  "snippet_too_large",
  "upload_refused",
]);
/** Codes that say Slack already is as the job wants it. */
const alreadyCodes = new Set(["already_reacted", "no_reaction", "message_not_found"]);

/**
 * The failure of a job with no token to call with, or whose token Slack
 * says is dead or lacks a scope: the author's account (`account`), or for
 * a job of the bot, the bot (`bot`).
 */
const tokenFailure = (job: SlackJob): "bot" | "account" =>
  job.poster === "bot" ? "bot" : "account";

/**
 * Whether Slack's `message` was sent as `job` goes: by the author's
 * Slack user, or for a bot post by the bot (`isZekeSyncPost`) under the
 * name the post carried (`showsSentName`).
 */
const isSender = (job: SlackJob, linked: LinkedChannel, message: object) => {
  const sender = senderOf(message);
  return job.poster === "person"
    ? sender.user === job.slackUserId
    : isZekeSyncPost(linked.zekeSyncBot, sender) && showsSentName(job.sentUsername, sender);
};

export const makeSlackOutbound = (deps: SlackOutboundDeps) => {
  const { slackApi, rooms } = deps;

  const tellOf = <A, E>(effect: Effect.Effect<A, E, Rooms>) =>
    effect.pipe(Effect.provideService(Rooms, rooms));

  /**
   * Slack's text as Zeke would read it back, for comparing a text Zeke
   * sent with one Slack holds: both read the same way, so Slack's own
   * rewriting (a link written `<url>`, an emoji as `:name:`) changes
   * nothing.
   */
  const readBack = (linked: LinkedChannel, slackText: string) =>
    deps
      .run(findSlackPeopleNamed(linked, slackUserIdsIn(slackText)))
      .pipe(Effect.map((named) => comparableSlackText(slackText, named)));

  /**
   * The message's text as Slack mrkdwn, its mentions named as Slack's.
   * `@channel` and `@here` are Slack's broadcast only for a message of the
   * main list (a top-level one, or a reply also sent to the channel); in a
   * plain thread reply they are plain text, as such a reply notifies
   * nobody in Zeke. In a bot post (or its edit) they are never a
   * broadcast, written with a full-width at sign (`quietSlackBroadcasts`):
   * the bot never pings a channel for someone. Below the text, the agent
   * that sent it as its author, if one did.
   */
  const slackTextOf = (job: SlackJob, message: NonNullable<SlackJobFacts["message"]>) =>
    Effect.gen(function* () {
      const people = yield* deps.run(
        findSlackMentionPeople(job.workspaceId, message.mentionedUserIds),
      );
      // A message from Slack edited from Zeke by its Slack author keeps its
      // people only in Slack: Slack's mention of them again, never the id
      // Zeke's text holds.
      const inSlack =
        message.mentionedSlackPeople.length === 0
          ? []
          : yield* deps.run(
              findSlackMentionedSlackPeople(job.workspaceId, message.mentionedSlackPeople),
            );
      const byId = new Map<string, { readonly name: string; readonly slackUserId: string | null }>([
        ...inSlack.map((person) => [person.slackPersonId, person] as const),
        ...people.map((person) => [person.userId, person] as const),
      ]);
      const text = zekeTextToSlack(message.text, {
        // Never from the bot: a member with no Slack account would ping a
        // whole Slack channel through it, past the workspace's own rule of
        // who may.
        broadcast:
          job.poster === "person" && (message.parentMessageId === null || message.alsoInChannel),
        person: (userId) => {
          const person = byId.get(userId);
          if (person === undefined) {
            return undefined;
          }
          return person.slackUserId === null
            ? { kind: "name", name: person.name }
            : { kind: "slack", slackUserId: person.slackUserId, name: person.name };
        },
      });
      // And never as plain text Slack might still expand (a file share's
      // comment takes no `parse`): a full-width at sign.
      return withAgentLineForSlack(
        job.poster === "bot" ? quietSlackBroadcasts(text) : text,
        message.sentByAgent,
      );
    });

  /** A Slack failure as the job's outcome (a rate limit is saved for every consumer first). */
  const outcomeOf = (
    job: SlackJob,
    method: string,
    failure: SlackCallFailure,
    call: "post" | "other" | "read",
  ): Effect.Effect<SlackJobOutcome, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      if (Predicate.isTagged(failure, "SlackRateLimited")) {
        yield* deps.run(pauseSlackMethod(job.workspaceId, method, failure.retryAfterSeconds));
        yield* Effect.logWarning("A write to Slack was rate limited; it waits.");
        // A 429 is Slack refusing the call: nothing of it went.
        return {
          kind: "retry",
          delaySeconds: failure.retryAfterSeconds,
          counted: false,
          nothingWent: true,
        } as const;
      }
      if (Predicate.isTagged(failure, "SlackUnavailable")) {
        // A post may have reached Slack all the same; nothing else repeats badly.
        return call === "post"
          ? ({ kind: "unknown", delaySeconds: unknownWaitSeconds } as const)
          : ({ kind: "retry", delaySeconds: backoffSeconds(job.attempts), counted: true } as const);
      }
      if (Predicate.isTagged(failure, "SlackTokenRevoked")) {
        return { kind: "failed", reason: tokenFailure(job) } as const;
      }
      if (Predicate.isTagged(failure, "SlackNotInChannel")) {
        // The bot not in the channel: Zeke Sync can't post here now.
        return {
          kind: "failed",
          reason: job.poster === "bot" ? "bot" : "not-in-channel",
        } as const;
      }
      if (Predicate.isTagged(failure, "SlackMissingScope")) {
        // Connecting again asks Slack for the scopes the app has now; for
        // the bot, approving it again with the settings file's scopes.
        return { kind: "failed", reason: tokenFailure(job) } as const;
      }
      const code = failure.code;
      if (alreadyCodes.has(code) && call === "other") {
        return { kind: "done" } as const;
      }
      if (closedCodes.has(code)) {
        return { kind: "failed", reason: "channel-closed" } as const;
      }
      // An upload address off Slack's file hosts, or one that redirects:
      // nothing is wrong with the file, so it is Slack out of reach, and
      // the author's Try again asks for a new address.
      if (code === "upload_url_refused") {
        return { kind: "failed", reason: "unavailable" } as const;
      }
      if (fileRefusedCodes.has(code)) {
        return { kind: "failed", reason: "file-refused" } as const;
      }
      if (tooLongCodes.has(code)) {
        return { kind: "failed", reason: "too-long" } as const;
      }
      if (notAllowedCodes.has(code)) {
        return { kind: "failed", reason: "not-allowed" } as const;
      }
      if (restrictedCodes.has(code)) {
        return { kind: "failed", reason: "restricted" } as const;
      }
      return { kind: "failed", reason: "refused" } as const;
    });

  /**
   * Calls Slack with the job's token (the author's, or the bot's), after
   * Slack's pause of `method` and once the job is `posting` with what it
   * sends; answers the call's result, or the job's outcome when it cannot
   * or did not go. A bot call Slack answers `not_in_channel` notes the bot
   * out of `linked`'s channel; a bot post (`kind` `post`) then joins a
   * public channel nobody took it out of and goes once more.
   */
  const callAs = <A>(
    job: SlackJob,
    method: string,
    sending: Parameters<typeof startSlackPosting>[1],
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    kind: "post" | "other",
    linked: LinkedChannel,
    joined = false,
  ): Effect.Effect<Result.Result<A, SlackJobOutcome>, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const paused = yield* deps.run(slackPauseLeft(job.workspaceId, method));
      if (paused > 0) {
        return Result.fail({
          kind: "retry",
          delaySeconds: paused,
          counted: false,
          nothingWent: true,
        } as const);
      }
      const startedAt = job.poster === "bot" ? yield* deps.botCheckStart : null;
      if (!(yield* deps.run(startSlackPosting(job, sending)))) {
        // The claim no longer holds: its lease ran out, and another
        // consumer may have claimed the job since. Nothing goes, and the
        // settle that follows is fenced the same way, so it writes nothing.
        return Result.fail({
          kind: "retry",
          delaySeconds: 30,
          counted: false,
          nothingWent: true,
        } as const);
      }
      const answer = yield* deps.withJobToken(job, call).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return Option.isNone(answer.success)
          ? Result.fail({ kind: "failed", reason: tokenFailure(job) } as const)
          : Result.succeed(answer.success.value);
      }
      const failure = answer.failure;
      if (
        Predicate.isTagged(failure, "DatabaseError") ||
        Predicate.isTagged(failure, "TimeoutError")
      ) {
        return yield* failure;
      }
      if (
        Predicate.isTagged(failure, "SlackNotInChannel") &&
        job.poster === "bot" &&
        startedAt !== null
      ) {
        // Nothing went. One join of a public channel, then the post once more.
        const inNow = yield* deps.botNotInChannel(job, linked, {
          startedAt,
          join: kind === "post" && !joined,
        });
        if (inNow && kind === "post" && !joined) {
          return yield* callAs(job, method, sending, call, kind, linked, true);
        }
      }
      const outcome = yield* outcomeOf(job, method, failure, kind);
      // Slack answered this call: a refusal says the post did not go.
      return Result.fail(outcome.kind === "failed" ? { ...outcome, slackAnswered: true } : outcome);
    });

  /**
   * A post whose earlier call had no answer: the channel (or the thread)
   * read for a message of the author's Slack user with the text Zeke sent,
   * in a bounded window around that call (from {@link lostCallLookBackSeconds}
   * before to {@link lostCallLookAheadSeconds} after), page by page. Each
   * page read moves the job's progress (`saveLostPostProgress`), so a read
   * that Slack cuts short (15 a page and a call a minute for an app outside
   * the Marketplace,
   * https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps)
   * goes on where it stopped at the next try, and the window is always
   * covered in the end. Answers its `ts` (`found`), `absent` once the
   * whole window was read without it, or the job's outcome when the read
   * could not finish now (`outcomeOf`: Slack's pause or a 429 waits, a dead
   * token or no account fails): never "not found" for a read that did not
   * happen. A 429 on a try that read no page counts as a try, so a read
   * that never gets through ends. A read that covers the whole window
   * without it forgets its progress, so the next read (at five minutes, or
   * after Try again) covers the whole window again.
   *
   * Only a message inside the window counts, never the thread's parent
   * (which `conversations.replies` always answers, and which may hold the
   * same text), and never one the map holds for another message.
   *
   * Each page of a person's post is read as the Zeke Sync bot where it is
   * in the channel (`readAsBot`, `SLACK_BOT=on`), else (or after a
   * refusal) with the author's own token; the bot's answer only finds this
   * post, as the author's would. A bot post's pages are read once, with
   * the job's own token, which is the bot's.
   *
   * It is a live read, as `readSlack`'s are for events: waiting on Slack's
   * pause or a 429 notes the method (`noteSlackLiveReadWaiting`), so the
   * history copy leaves the slow tier's next call to it, and a page that
   * answers clears the note.
   */
  const findLostPost = (
    job: SlackJob,
    linked: LinkedChannel,
  ): Effect.Effect<
    | { readonly kind: "found"; readonly ts: string }
    | { readonly kind: "absent" }
    | { readonly kind: "outcome"; readonly outcome: SlackJobOutcome },
    DatabaseError | TimeoutError
  > =>
    Effect.gen(function* () {
      if (job.postingAt === null || job.sentText === null) {
        return { kind: "absent" } as const;
      }
      const method = job.threadTs === null ? "conversations.history" : "conversations.replies";
      const paused = yield* deps.run(slackPauseLeft(job.workspaceId, method));
      if (paused > 0) {
        yield* deps.run(noteSlackLiveReadWaiting(job.workspaceId, method));
        return {
          kind: "outcome",
          outcome: { kind: "retry", delaySeconds: paused, counted: false, nothingWent: true },
        } as const;
      }
      // The text Zeke sent, read back once for every message compared.
      const sent = yield* readBack(linked, job.sentText);
      const calledAt = Math.floor(job.postingAt.getTime() / 1000);
      const windowStart = `${calledAt - lostCallLookBackSeconds}.000000`;
      const windowEnd = `${calledAt + lostCallLookAheadSeconds}.000000`;
      // History reads newest first, down from `windowEnd`; replies read
      // oldest first, up from `windowStart`. `progress` is the last `ts`
      // read in that order, kept on the job between tries.
      let progress = job.slackTs;
      for (let page = 0; page < lostCallReadPages; page += 1) {
        const threadTs = job.threadTs;
        const from = progress;
        const readPage = (token: Redacted.Redacted) =>
          threadTs === null
            ? slackApi.historyPage(token, {
                slackChannelId: linked.slackChannelId,
                latest: from ?? windowEnd,
                inclusive: from === null,
                oldest: windowStart,
                limit: lostCallReadLimit,
              })
            : slackApi.repliesPage(token, {
                slackChannelId: linked.slackChannelId,
                threadTs,
                oldest: from ?? windowStart,
                latest: windowEnd,
                limit: lostCallReadLimit,
                cursor: null,
              });
        // The bot first, where it is in the channel (`SLACK_BOT=on`); else,
        // or on a refusal, the job's own token, as before the bot. A bot
        // post's own token is the bot's already: asked once.
        const asBot =
          job.poster === "bot" || linked.isDm
            ? Result.succeed(Option.none<SlackMessagesPage>())
            : yield* deps.readAsBot(linked, method, readPage).pipe(Effect.result);
        const botAnswered = Result.isSuccess(asBot)
          ? Option.isSome(asBot.success)
          : isWait(asBot.failure);
        const answer = botAnswered
          ? asBot
          : yield* deps.withJobToken(job, readPage).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          const failure = answer.failure;
          if (
            Predicate.isTagged(failure, "DatabaseError") ||
            Predicate.isTagged(failure, "TimeoutError")
          ) {
            return yield* failure;
          }
          const outcome = yield* outcomeOf(job, method, failure, "read");
          if (Predicate.isTagged(failure, "SlackRateLimited")) {
            yield* deps.run(noteSlackLiveReadWaiting(job.workspaceId, method));
          }
          // A try that read no page at all counts, so it cannot go on for ever.
          return {
            kind: "outcome",
            outcome:
              outcome.kind === "retry" && page === 0 ? { ...outcome, counted: true } : outcome,
          } as const;
        }
        if (Option.isNone(answer.success)) {
          return {
            kind: "outcome",
            outcome: { kind: "failed", reason: tokenFailure(job) },
          } as const;
        }
        if (page === 0) {
          yield* deps.run(clearSlackLiveReadWaiting(job.workspaceId, method));
        }
        const read = answer.success.value;
        let reached: string | null = null;
        for (const message of read.messages) {
          if (typeof message !== "object" || message === null) {
            continue;
          }
          const text: unknown = Reflect.get(message, "text");
          const ts: unknown = Reflect.get(message, "ts");
          if (typeof ts !== "string" || !isSlackTs(ts)) {
            continue;
          }
          // Compared as numbers (`isSlackTsAfter`), never as strings.
          if (
            reached === null ||
            (threadTs === null ? isSlackTsAfter(reached, ts) : isSlackTsAfter(ts, reached))
          ) {
            reached = ts;
          }
          const inWindow = !isSlackTsAfter(windowStart, ts) && !isSlackTsAfter(ts, windowEnd);
          if (
            ts !== threadTs &&
            inWindow &&
            isSender(job, linked, message) &&
            typeof text === "string" &&
            (yield* readBack(linked, text)) === sent
          ) {
            const holder = yield* deps.run(slackMessageOfTs(linked, ts));
            if (holder === undefined || holder === null || holder === job.messageId) {
              return { kind: "found", ts } as const;
            }
          }
        }
        if (!read.hasMore || reached === null) {
          yield* deps.run(saveLostPostProgress(job.id, null));
          return { kind: "absent" } as const;
        }
        progress = reached;
        yield* deps.run(saveLostPostProgress(job.id, reached));
      }
      // This try's pages are spent: the next goes on from `progress`.
      return {
        kind: "outcome",
        outcome: { kind: "retry", delaySeconds: lostCallReadGapSeconds, counted: false },
      } as const;
    });

  /**
   * The Slack `ts` of the message that shares Slack file `slackFileId` in
   * the linked channel, as `files.info` says it (`shares`), with the
   * author's token; `undefined` when it names none yet or cannot be read.
   */
  const sharedTs = (job: SlackJob, linked: LinkedChannel, slackFileId: string) =>
    deps
      .withJobToken(job, (token) => slackApi.fileInfo(token, slackFileId))
      .pipe(
        Effect.map((answer) =>
          Option.isNone(answer) ? undefined : answer.value.shareTs.get(linked.slackChannelId),
        ),
        Effect.catch((failure) =>
          Predicate.isTagged(failure, "DatabaseError") ||
          Predicate.isTagged(failure, "TimeoutError")
            ? Effect.fail(failure)
            : Effect.succeed(undefined),
        ),
      );

  /** A post's files shared: mapped by `files.info` when it names the message, else left to Slack's event. */
  const mapShared = (job: SlackJob, linked: LinkedChannel, firstFileId: string) =>
    Effect.gen(function* () {
      const ts = yield* sharedTs(job, linked, firstFileId);
      if (ts !== undefined) {
        yield* deps.run(mapSlackPost(job, { slackChannelId: linked.slackChannelId, slackTs: ts }));
      }
      return { kind: "done" } as const;
    });

  /** A post of a message with files (see the top of this file). */
  const postFiles = (
    job: SlackJob,
    linked: LinkedChannel,
    files: ReadonlyArray<SlackJobFile>,
    text: string,
    threadTs: string | null,
    lane: Lane,
  ): Effect.Effect<LaneOutcome, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const uploaded = job.slackFileIds;
      const firstFileId = uploaded[0];
      if (job.filesSharedAt !== null && firstFileId !== undefined) {
        return yield* mapShared(job, linked, firstFileId);
      }
      const next = files[uploaded.length];
      if (next !== undefined && lane === "live") {
        // Uploads take the history queue: the live queue's one lane never
        // waits for a file's bytes. Put off until their chain is done.
        return handOffTo("upload");
      }
      if (next !== undefined) {
        return yield* uploadOne(job, next, uploaded.length + 1 === files.length);
      }
      if (lane === "uploads") {
        // Every file is in Slack: the share goes from the live queue, in
        // its author's order.
        return handOffTo("share");
      }
      if (firstFileId === undefined || uploaded.length !== files.length) {
        // Its files changed under it (none can be added to a sent message):
        // nothing is shared that does not match them.
        return { kind: "failed", reason: "refused" } as const;
      }
      // A share whose call may have gone, and a post that is not back to
      // `queued` (a 429 or a pause, which no call passed, puts it back):
      // the same rule as a text post's lost call.
      if (job.shareMayHaveGone && job.state !== "queued") {
        // A share's call may have gone (no answer of Slack's to it): it may
        // be in Slack already. As for a text post (`findLostPost`), it is
        // looked for (`files.info`) about a minute after the call and again
        // at five minutes, then left to its author's Try again, which looks
        // once more and shares again: it never shares again by itself.
        const ts = yield* sharedTs(job, linked, firstFileId);
        if (ts !== undefined) {
          yield* deps.run(markSlackFilesShared(job));
          yield* deps.run(
            mapSlackPost(job, { slackChannelId: linked.slackChannelId, slackTs: ts }),
          );
          return { kind: "done" } as const;
        }
        if (!job.authorRetried) {
          const age =
            job.postingAt === null
              ? lostCallGiveUpSeconds
              : (Date.now() - job.postingAt.getTime()) / 1000;
          return age < lostCallGiveUpSeconds
            ? ({
                kind: "unknown",
                delaySeconds: Math.max(lostCallGiveUpSeconds - age, lostCallReadGapSeconds),
              } as const)
            : ({ kind: "failed", reason: "unavailable" } as const);
        }
      }
      const as = job.poster === "bot" ? yield* deps.identity(job) : undefined;
      const shared = yield* callAs(
        job,
        "files.completeUploadExternal",
        {
          sentText: text === "" ? null : text,
          threadTs,
          slackTs: null,
          reactionOn: null,
          sharesFiles: true,
          sentUsername: as?.username ?? null,
        },
        (token) =>
          slackApi.completeUpload(token, {
            files: files.map((file, index) => ({
              slackFileId: uploaded[index] ?? "",
              title: file.name,
            })),
            slackChannelId: linked.slackChannelId,
            threadTs,
            initialComment: text,
            ...(as === undefined ? {} : { as }),
          }),
        "post",
        linked,
      );
      if (Result.isFailure(shared)) {
        return shared.failure;
      }
      yield* deps.run(markSlackFilesShared(job));
      return yield* mapShared(job, linked, firstFileId);
    });

  /**
   * Uploads the job's next file (on the history queue): an address from
   * Slack, then its bytes from the file store, then its Slack id on the
   * job. Then the next file, or, after the `last`, the share from the live
   * queue, its attempt given back.
   */
  const uploadOne = (
    job: SlackJob,
    file: SlackJobFile,
    last: boolean,
  ): Effect.Effect<LaneOutcome, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const method = "files.getUploadURLExternal";
      const paused = yield* deps.run(slackPauseLeft(job.workspaceId, method));
      if (paused > 0) {
        return { kind: "retry", delaySeconds: paused, counted: false, nothingWent: true } as const;
      }
      const address = yield* deps
        .withJobToken(job, (token) =>
          slackApi.uploadUrl(token, { filename: file.name, length: file.size }),
        )
        .pipe(Effect.result);
      if (Result.isFailure(address)) {
        const failure = address.failure;
        if (
          Predicate.isTagged(failure, "DatabaseError") ||
          Predicate.isTagged(failure, "TimeoutError")
        ) {
          return yield* Effect.fail(failure);
        }
        return yield* outcomeOf(job, method, failure, "other");
      }
      if (Option.isNone(address.success)) {
        return { kind: "failed", reason: tokenFailure(job) } as const;
      }
      const { uploadUrl, slackFileId } = address.success.value;
      const body = yield* deps
        .readFile(job.workspaceId, file.fileId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (body === undefined) {
        // The store did not answer: tried again.
        return {
          kind: "retry",
          delaySeconds: backoffSeconds(job.attempts),
          counted: true,
        } as const;
      }
      if (Option.isNone(body)) {
        // Its bytes are gone (the message's files removed meanwhile).
        return { kind: "skipped" } as const;
      }
      const sent = yield* slackApi.sendUpload(uploadUrl, body.value, file.size).pipe(Effect.result);
      if (Result.isFailure(sent)) {
        return yield* outcomeOf(job, method, sent.failure, "other");
      }
      if (!(yield* deps.run(recordSlackUpload(job, slackFileId)))) {
        // The lease ended first: another consumer has the job now.
        return { kind: "retry", delaySeconds: 30, counted: false, nothingWent: true } as const;
      }
      // No message went: an upload alone shows nothing in Slack. Put off
      // for the live queue while the uploads go on, due for the share.
      return handOffTo(last ? "share" : "upload");
    });

  /** One post's work (see the top of this file). */
  const post = (
    job: SlackJob,
    linked: LinkedChannel,
    facts: SlackJobFacts,
    message: NonNullable<SlackJobFacts["message"]>,
    lane: Lane,
  ): Effect.Effect<LaneOutcome, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      if (facts.slackTs !== null) {
        // Slack's event for it came first and was taken for it.
        return { kind: "done" } as const;
      }
      // A post of files looks for its share with `files.info` instead (`postFiles`).
      if (job.state !== "queued" && job.slackFileIds.length === 0) {
        // A call of it may have gone: look first, and post again only once
        // its author asked (Try again), never by itself.
        const age =
          job.postingAt === null
            ? lostCallGiveUpSeconds
            : (Date.now() - job.postingAt.getTime()) / 1000;
        const lost = yield* findLostPost(job, linked);
        if (lost.kind === "outcome") {
          // A read not finished by five minutes ends the automatic wait: its
          // author decides (Try again goes on with the read).
          return lost.outcome.kind === "retry" && !job.authorRetried && age >= lostCallGiveUpSeconds
            ? ({ kind: "failed", reason: "unavailable" } as const)
            : lost.outcome;
        }
        // Mapped now, or the map took that `ts` for another message
        // meanwhile: then it is not this post's, and the read found none.
        const found =
          lost.kind === "found" &&
          (yield* deps.run(
            mapSlackPost(job, { slackChannelId: linked.slackChannelId, slackTs: lost.ts }),
          ));
        if (found) {
          return { kind: "done" } as const;
        }
        if (!job.authorRetried) {
          return age < lostCallGiveUpSeconds
            ? ({
                kind: "unknown",
                delaySeconds: Math.max(lostCallGiveUpSeconds - age, lostCallReadGapSeconds),
              } as const)
            : ({ kind: "failed", reason: "unavailable" } as const);
        }
      }
      if (message.deleted) {
        return { kind: "skipped" } as const;
      }
      let threadTs: string | null = null;
      if (message.parentMessageId !== null) {
        if (facts.parentTs === null) {
          return facts.parentPostOut
            ? ({
                kind: "retry",
                delaySeconds: parentWaitSeconds,
                counted: false,
                nothingWent: true,
              } as const)
            : ({ kind: "failed", reason: "no-thread" } as const);
        }
        threadTs = facts.parentTs;
      }
      const text = yield* slackTextOf(job, message);
      if (text.length > slackTextMaxLength) {
        return { kind: "failed", reason: "too-long" } as const;
      }
      if (message.files.length > 0) {
        return yield* postFiles(job, linked, message.files, text, threadTs, lane);
      }
      // Its files are gone: the line that names an agent is no message by itself.
      if (message.text.trim() === "" || text.trim() === "") {
        return { kind: "skipped" } as const;
      }
      // A bot post carries its author's Zeke name, and their picture.
      const as = job.poster === "bot" ? yield* deps.identity(job) : undefined;
      const posted = yield* callAs(
        job,
        "chat.postMessage",
        {
          sentText: text,
          threadTs,
          slackTs: null,
          reactionOn: null,
          sentUsername: as?.username ?? null,
        },
        (token) =>
          slackApi.postMessage(token, {
            slackChannelId: linked.slackChannelId,
            text,
            threadTs,
            replyBroadcast: message.alsoInChannel,
            ...(as === undefined ? {} : { as }),
          }),
        "post",
        linked,
      );
      if (Result.isFailure(posted)) {
        return posted.failure;
      }
      const mapped = yield* deps.run(
        mapSlackPost(job, { slackChannelId: linked.slackChannelId, slackTs: posted.success }),
      );
      if (!mapped) {
        yield* Effect.logWarning("A post to Slack was already known under another message.");
      }
      return { kind: "done" } as const;
    });

  /** One job's work, as Zeke holds its message now. */
  const work = (
    job: SlackJob,
    lane: Lane,
  ): Effect.Effect<LaneOutcome, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const linked = yield* deps.run(findSlackJobLink(job));
      if (linked === undefined) {
        // The channel stopped syncing on the way: its author is told.
        return { kind: "failed", reason: "link-off" } as const;
      }
      if (linked === "suppressed") {
        // Outbound mirroring on this all-Zeke DM was suppressed while the job waited:
        // settle quietly instead of showing a misleading "account" or "link-off" error.
        return { kind: "skipped" } as const;
      }
      if (linked.boundaryTs === null) {
        // The link's boundary is read right after it commits: until then
        // nothing goes, so every post lands above it and the history copy
        // (which takes what is at or before it) never copies it back.
        if (
          !job.authorRetried &&
          (Date.now() - job.createdAt.getTime()) / 1000 >= boundaryGiveUpSeconds
        ) {
          return { kind: "failed", reason: "unavailable" } as const;
        }
        // After Try again each wait counts, so it ends after the usual tries.
        return {
          kind: "retry",
          delaySeconds: boundaryWaitSeconds,
          counted: job.authorRetried,
          nothingWent: true,
        } as const;
      }
      const facts = yield* deps.run(readSlackJobFacts(job));
      const message = facts.message;
      if (message === null) {
        return { kind: "skipped" } as const;
      }
      if (job.kind === "post") {
        return yield* post(job, linked, facts, message, lane);
      }
      const ts = facts.slackTs;
      if (ts === null) {
        // Never in Slack (its post failed or was skipped): nothing to change there.
        return { kind: "skipped" } as const;
      }
      const target = { slackChannelId: linked.slackChannelId, ts };
      if (job.kind === "delete") {
        const deleted = yield* callAs(
          job,
          "chat.delete",
          { sentText: null, threadTs: null, slackTs: ts, reactionOn: null },
          (token) => slackApi.deleteMessage(token, target),
          "other",
          linked,
        );
        return Result.isFailure(deleted) ? deleted.failure : { kind: "done" };
      }
      if (message.deleted) {
        // Its delete is the next job; neither an edit nor a reaction of it goes.
        return { kind: "skipped" } as const;
      }
      if (job.kind === "edit") {
        const text = yield* slackTextOf(job, message);
        if (text.length > slackTextMaxLength) {
          return { kind: "failed", reason: "too-long" } as const;
        }
        const edited = yield* callAs(
          job,
          "chat.update",
          { sentText: null, threadTs: null, slackTs: ts, reactionOn: null },
          (token) => slackApi.updateMessage(token, { ...target, text }),
          "other",
          linked,
        );
        return Result.isFailure(edited) ? edited.failure : { kind: "done" };
      }
      // A custom emoji goes by its name: only one Slack knows is ever queued.
      const name =
        job.emoji === null
          ? null
          : (customEmojiNameOfReaction(job.emoji) ?? slackNameOfEmoji(job.emoji));
      if (name === null) {
        return { kind: "failed", reason: "refused" } as const;
      }
      const on = facts.reacted;
      const reacted = yield* callAs(
        job,
        on ? "reactions.add" : "reactions.remove",
        { sentText: null, threadTs: null, slackTs: ts, reactionOn: on },
        (token) => slackApi.setReaction(token, { ...target, name, on }),
        "other",
        linked,
      );
      return Result.isFailure(reacted) ? reacted.failure : { kind: "done" };
    });

  /**
   * Works one claimed job in `lane`, settles it, tells the room what its
   * settle stamped, frees the author's next post once a post ended, and
   * hands a post's uploads or share on. Never fails: a failure tries the
   * job again later, and a defect is logged as a fixed sentence. Answers
   * the outcome and the settle (`null` when it could not be saved).
   */
  const runJob = (job: SlackJob, lane: Lane) =>
    Effect.gen(function* () {
      const outcome = yield* work(job, lane).pipe(
        Effect.catch(() =>
          Effect.succeed<LaneOutcome>({
            kind: "retry",
            delaySeconds: backoffSeconds(job.attempts),
            counted: true,
          }),
        ),
        Effect.catchDefect(() =>
          Effect.logError("A write to Slack could not be made; it is tried again later.").pipe(
            Effect.as<LaneOutcome>({
              kind: "retry",
              delaySeconds: backoffSeconds(job.attempts),
              counted: true,
            }),
          ),
        ),
      );
      const settled = yield* deps
        .run(settleSlackJob(job, outcome))
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("A job to Slack could not be settled; the sweep finds it.").pipe(
              Effect.as(null),
            ),
          ),
        );
      if (settled?.state === "failed") {
        yield* Effect.logWarning("A write to Slack was given up; its author is told.");
      }
      // A failure, or the end of a write its author tried again, stamped
      // the message: the room tells the apps to read it.
      if (settled !== null && settled.change !== null && settled.visibility !== null) {
        yield* tellOf(
          tellSlackSyncChanged(
            {
              workspaceId: job.workspaceId,
              channelId: job.channelId,
              visibility: settled.visibility,
            },
            settled.change,
          ),
        );
      }
      // A post that ended frees the author's next post in the link, which
      // waited for it: it goes now, not at its queue message's next try.
      if (
        job.kind === "post" &&
        settled !== null &&
        (settled.state === "done" || settled.state === "skipped" || settled.state === "failed")
      ) {
        const next = yield* deps
          .run(nextWaitingSlackPost(job))
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
        if (next !== undefined) {
          yield* deps.enqueue([next]);
        }
      }
      // A post's uploads go on, or its share, once the settle let go of it.
      if (settled !== null && settled.state === "queued" && outcome.kind === "retry") {
        if (outcome.handOff === "upload") {
          yield* deps.enqueueUploads([job.id]);
        } else if (outcome.handOff === "share") {
          yield* deps.enqueue([job.id]);
        }
      }
      return { outcome, settled };
    });

  /**
   * Works the jobs `jobIds` (from one queue batch): claims those still to
   * do, works them oldest first, settles each, and answers when each queue
   * message should come back. Never fails: a failure tries the job again
   * later, and a defect is logged as a fixed sentence.
   */
  const take = (jobIds: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<OutboundResult>> =>
    Effect.gen(function* () {
      if (jobIds.length === 0) {
        return [];
      }
      const claimed = yield* deps
        .run(claimSlackJobs(jobIds))
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Jobs to Slack could not be read; the queue tries again.").pipe(
              Effect.as(null),
            ),
          ),
        );
      if (claimed === null) {
        return jobIds.map((jobId) => ({ jobId, retryInSeconds: 30 }));
      }
      const due = new Map<string, number | null>();
      let wrote = 0;
      // Preserve per-workspace send ordering while processing distinct
      // workspaces in the batch concurrently.
      const byWorkspace = new Map<string, Array<(typeof claimed)[number]>>();
      for (const job of claimed) {
        const list = byWorkspace.get(job.workspaceId);
        if (list === undefined) {
          byWorkspace.set(job.workspaceId, [job]);
        } else {
          list.push(job);
        }
      }
      yield* Effect.forEach(
        byWorkspace.values(),
        (jobs) =>
          Effect.gen(function* () {
            for (const job of jobs) {
              const { outcome, settled } = yield* runJob(job, "live");
              if (settled?.state === "done") {
                wrote += 1;
              }
              due.set(
                job.id,
                settled !== null &&
                  (settled.state === "queued" || settled.state === "unknown") &&
                  (outcome.kind === "retry" || outcome.kind === "unknown")
                  ? outcome.delaySeconds
                  : null,
              );
            }
          }),
        { concurrency: 5 },
      );
      if (wrote > 0) {
        yield* Effect.logInfo(`Zeke wrote ${wrote} changes to Slack.`);
      }
      const unclaimed = jobIds.filter((jobId) => !due.has(jobId));
      if (unclaimed.length > 0) {
        const waiting = yield* deps
          .run(slackJobsWaiting(unclaimed))
          .pipe(
            Effect.catch(() =>
              Effect.logWarning("Jobs to Slack could not be read; the queue tries again.").pipe(
                Effect.as(new Map(unclaimed.map((jobId) => [jobId, 30]))),
              ),
            ),
          );
        for (const [jobId, seconds] of waiting) {
          due.set(jobId, seconds);
        }
      }
      return jobIds.map((jobId) => ({ jobId, retryInSeconds: due.get(jobId) ?? null }));
    });

  /**
   * One step of a post's uploads, on the history queue (see the top):
   * claims post `jobId` for them (`claimSlackJobForUploads`), uploads its
   * next file, and answers what the queue does with the step: this
   * message again later (`retry`), or nothing more (`ended`: the next
   * upload was sent as a message of its own, the share went back to the
   * live queue, the post ended, or another consumer has it). Never
   * answers `next`: the step sends what follows itself (`runJob`). Never
   * fails.
   */
  const takeUploads = (jobId: string): Effect.Effect<FileStepResult> =>
    Effect.gen(function* () {
      const job = yield* deps.run(claimSlackJobForUploads(jobId)).pipe(
        Effect.map((claimed) => ({ kind: "claimed", claimed }) as const),
        Effect.catch(() =>
          Effect.logWarning("A post's uploads could not be read; the queue tries again.").pipe(
            Effect.as({ kind: "unread" } as const),
          ),
        ),
      );
      if (job.kind === "unread") {
        return { kind: "retry", seconds: 30 };
      }
      if (job.claimed === undefined) {
        return { kind: "ended" };
      }
      const { outcome, settled } = yield* runJob(job.claimed, "uploads");
      if (settled === null) {
        return { kind: "retry", seconds: 30 };
      }
      // The next upload was sent as a message of its own, and the share
      // to the live queue (`runJob`); a retry without either comes back.
      if (settled.state === "queued" && outcome.kind === "retry" && outcome.handOff === undefined) {
        return { kind: "retry", seconds: outcome.delaySeconds };
      }
      return { kind: "ended" };
    });

  return { take, takeUploads };
};
