import {
  copyLowerTs,
  type Database,
  type DatabaseError,
  failSlackHistoryCopy,
  giveUpSlackHistoryCopy,
  isDeterministicDatabaseError,
  markSlackHistoryWaiting,
  findSlackAuthors,
  findSlackHistoryCopy,
  findSlackPeopleNamed,
  isSlackTs,
  isSlackTsAfter,
  listSlackMessagesToPickUp,
  namedMaxPeople,
  type LinkedChannel,
  saveSlackHistoryStep,
  saveSlackPickedUp,
  startSlackHistoryCopy,
  type SlackAuthorRef,
  type SlackHistoryCopy,
  type SlackHistoryMessage,
  type SlackHistoryThread,
  type SlackPersonNamed,
  type UnstartedSlackHistoryCopy,
  type UntoldSlackHistoryRows,
} from "@zeke/db";
import { reactionOfSlackName, slackUserIdsIn } from "@zeke/shared/slackText";
import { Data, Effect, Option, Predicate, type Redacted, Schema } from "effect";
import type { TimeoutError } from "effect/Cause";
import { slackLinkPreviewsOf } from "../linkPreviews/slackUnfurls.ts";
import { Rooms } from "../Rooms.ts";
import { tellHistoryCopied, tellHistoryRepliesWritten } from "../tellRooms.ts";
import type { SlackApi, SlackCallFailure } from "./slackApi.ts";
import {
  backoffSeconds,
  hasInteractiveParts,
  newMessageSubtypes,
  RetryLater,
  slackClientMessageId,
  SlackMessage,
  slackPermalinkOf,
  slackFilesOf,
  slackTextOf,
  versionOf,
  zekeTextWithPeople,
} from "./slackInbound.ts";

/**
 * The history copy's steps: the history queue's consumer
 * (`slackHistoryQueue.ts`) hands each step one copy's id, and a step
 * copies one bounded piece of that linked channel's Slack history into
 * its Zeke channel, then hands the next step to the queue. The copy's
 * rules (its band of sequences, what a copied message is, why a step
 * saves only once) are the headers of `historyBand.ts` and
 * `slackHistory.ts` in `@zeke/db`.
 *
 * A step, newest first:
 *
 * 1. Replies still to read of threads whose parents the walk read
 *    (`threads`), up to {@link HistorySettings.repliesCallsPerStep} pages
 *    of `conversations.replies`, up to the link's time; a thread
 *    that has more keeps where it got to, for the next step. A reply at
 *    or before the boundary is copied into the band; one after it at the
 *    channel's next sequence, above the band, in order, as a copied
 *    message all the same (it counts and notifies for nobody).
 * 2. With none left, the next page of the main list
 *    (`conversations.history`, at most {@link HistorySettings.pageSize},
 *    before the oldest message read, down to `oldest_ts`). What is after
 *    the band's lower end (`copyLowerTs`) is copied, and its threads
 *    queued for the next steps; below it (a link made again), only the
 *    threads with replies since are queued, read from there on. A reply
 *    also sent to the channel (`thread_broadcast`) comes with its thread,
 *    at its own place; one whose parent is older than the walk reaches
 *    comes as a message of the main list.
 * 3. Everything read into Zeke's Markdown and its authors (`users.info`
 *    or `bots.info` for one Zeke has no row for), and saved in one
 *    transaction (`saveSlackHistoryStep`).
 * 4. Then: the live events the step released (an edit or a reaction of a
 *    message it wrote, every event about a thread it finished: the header
 *    of `slackHistory.ts` in `@zeke/db`) go to the live queue again; the
 *    rooms are told, at most once a minute and when the copy is done
 *    (`tellHistoryCopied`), and the workspace's Slack view once the copy
 *    is done; and the next step is queued.
 *
 * A link commits with no boundary and reads it right after, so a copy
 * starts in the step that first finds its link's boundary
 * (`startSlackHistoryCopy`), and copies in that same step. Until then each
 * step comes back after {@link boundaryWaitRetrySeconds}, for
 * {@link HistorySettings.boundaryWaitSeconds}; a boundary still not read
 * then (Slack asked to wait, or nobody could read the channel) is left to
 * the hourly sweep, which reads the boundary again and then sends the copy
 * again (`listStuckSlackHistoryCopies`). A copy never ends for want of a
 * boundary: an empty Slack channel's is `0.000000`, which ends it with
 * nothing copied.
 *
 * A copy whose link no longer receives messages (turned off, its
 * workspace disconnected, its Slack channel deleted, archived or gone)
 * ends at its next step, `failed`, writing nothing (`failSlackHistoryCopy`,
 * and the save's own check under the channel lock); linking the pair
 * again resumes it.
 *
 * Every Slack read uses the first connected token that can read the
 * channel (`readSlack` in `slackInbound.ts`): a revoked token marks its
 * account and the next is tried; nobody left who can read it makes the
 * copy wait (the Channels tab shows "Needs attention"), and the hourly
 * sweep sends it again. Slack's `Retry-After` pauses the method for every
 * consumer of the workspace (`slack_pauses`), and the step comes back
 * after it. A step that saved nothing new still moves the copy on.
 *
 * What a step costs: at most 1 + {@link HistorySettings.repliesCallsPerStep}
 * Tier 3 calls, one `users.info` or `bots.info` per author or reactor
 * Zeke has no row for (most were read with Slack's people), one
 * `chat.getPermalink` per app message with buttons, at most
 * {@link HistorySettings.permalinksPerStep}; and about twelve statements in
 * one transaction, whatever the number of messages.
 *
 * Logs are fixed sentences: never a text, a name or an id.
 */

/** What the queue does with a step's message. */
export type HistoryStepResult =
  /** Queue the next step. */
  | { readonly kind: "next" }
  /** Deliver this step again after `seconds`. */
  | { readonly kind: "retry"; readonly seconds: number }
  /**
   * Nothing more now: done, unlinked, saved by another delivery, or
   * waiting for a reader or its link's boundary (the hourly sweep sends it
   * again).
   */
  | { readonly kind: "ended" };

/**
 * The key a step remembers an author Zeke has no row for by (`bot B…` or
 * `user U…`), or `null` for one it already has, or none.
 */
const newAuthorKey = (
  botId: string | null,
  user: string | null,
  byBot: ReadonlyMap<string, unknown>,
  byUser: ReadonlyMap<string, unknown>,
): string | null => {
  if (botId !== null) {
    return byBot.has(botId) ? null : `bot ${botId}`;
  }
  if (user !== null && !byUser.has(user)) {
    return `user ${user}`;
  }
  return null;
};

/** How big a step is. */
export interface HistorySettings {
  /** How many messages of the main list a page asks for: Slack recommends no more than 200. */
  readonly pageSize: number;
  /** How many replies a page of a thread asks for. */
  readonly repliesPageSize: number;
  /** How many pages of replies a step reads at most. */
  readonly repliesCallsPerStep: number;
  /** How many permalinks (an app's message with buttons) a step reads at most. */
  readonly permalinksPerStep: number;
  /** How many reactors Zeke has no row for a step reads from Slack at most. */
  readonly reactorsReadPerStep: number;
  /** How many authors Zeke has no row for a step reads from Slack at most. */
  readonly authorsReadPerStep: number;
  /** How long a copy's answer that its public channel is not private in Slack holds. */
  readonly publicCheckSeconds: number;
  /** How long a copy's steps keep coming back for its link's boundary before the hourly sweep takes over. */
  readonly boundaryWaitSeconds: number;
  /** How many skipped messages of files alone one hourly pickup reads again at most. */
  readonly pickupPerRun: number;
}

/** How soon a copy waiting for its link's boundary looks again. */
export const boundaryWaitRetrySeconds = 30;

export const defaultHistorySettings: HistorySettings = {
  pageSize: 200,
  repliesPageSize: 200,
  repliesCallsPerStep: 5,
  permalinksPerStep: 10,
  reactorsReadPerStep: 20,
  authorsReadPerStep: 50,
  publicCheckSeconds: 60,
  boundaryWaitSeconds: 15 * 60,
  pickupPerRun: 20,
};

const optionalText = Schema.optional(Schema.NullOr(Schema.String));

/** A database write the copy can never make (Postgres refused its data): the copy is given up. */
export class CopyBroken extends Data.TaggedError("CopyBroken")<{}> {}

/**
 * What a failed query of the copy becomes: a statement Postgres refuses
 * for its data (classes 22 and 23, and 54000: `isDeterministicDatabaseError`) would
 * fail the same way every time, so the copy is given up (`CopyBroken`);
 * any other failure tries the step again later.
 */
export const copyQueryFailure = (error: DatabaseError | TimeoutError): CopyBroken | RetryLater =>
  Predicate.isTagged(error, "DatabaseError") && isDeterministicDatabaseError(error)
    ? new CopyBroken()
    : new RetryLater({ seconds: backoffSeconds(1) });

/**
 * A message object as the copy reads it: a live message's fields, with
 * its thread's counts and its reactions
 * (https://docs.slack.dev/reference/methods/conversations.history).
 */
const HistoryMessage = Schema.Struct({
  ...SlackMessage.fields,
  reply_count: Schema.optional(Schema.NullOr(Schema.Number)),
  latest_reply: optionalText,
});

type HistoryMessage = typeof HistoryMessage.Type;

const decodeHistoryMessage = Schema.decodeUnknownOption(HistoryMessage);

/** A Slack message the step will copy, and where. */
interface Planned {
  readonly message: HistoryMessage;
  /** The thread's parent for a reply, `null` for a message of the main list. */
  readonly threadTs: string | null;
  /** A reply after the boundary: written above the band (`SlackHistoryMessage.aboveBand`). */
  readonly aboveBand: boolean;
}

/** A raw message's Slack `ts`, read before any decoding, or `null`. */
const rawTsOf = (raw: unknown): string | null =>
  typeof raw === "object" &&
  raw !== null &&
  "ts" in raw &&
  typeof raw.ts === "string" &&
  isSlackTs(raw.ts)
    ? raw.ts
    : null;

/** The kinds of message the copy takes: as live, and a parent Slack shows as deleted. */
const isCopiedKind = (message: HistoryMessage) =>
  message.subtype === undefined ||
  message.subtype === null ||
  message.subtype === "tombstone" ||
  newMessageSubtypes.has(message.subtype);

export interface SlackHistoryDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  readonly rooms: Rooms["Service"];
  /** The live consumer's reads (`makeSlackInbound`): Slack, and Slack's people. */
  readonly reading: {
    readonly readSlack: <A>(
      linked: LinkedChannel,
      method: string,
      attempts: number,
      call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    ) => Effect.Effect<Option.Option<A>, RetryLater>;
    readonly authorOf: (
      linked: LinkedChannel,
      who: { readonly user: string | null; readonly botId: string | null },
      attempts: number,
    ) => Effect.Effect<SlackAuthorRef | undefined, RetryLater>;
    /** Whether Slack says the channel is not private now, for a public Zeke channel (else `true`). */
    readonly stillPublic: (linked: LinkedChannel) => Effect.Effect<boolean, RetryLater>;
    /** Turns off a link Zeke last read as a private Slack channel to a public Zeke channel. */
    readonly turnOffPublicLink: (linked: LinkedChannel) => Effect.Effect<void, RetryLater>;
  };
  /** Sends inbox rows to the live queue again (`SlackWork.enqueue`). */
  readonly enqueueLive: (rowIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Hands messages with Slack files to copy to the file copy (`SlackWork.enqueueSlackFiles`). */
  readonly enqueueFiles: (messageIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly settings: HistorySettings;
}

export const makeSlackHistory = (deps: SlackHistoryDeps) => {
  const { slackApi, reading, settings } = deps;

  /**
   * A query; a database failure tries the step again later, except one
   * Postgres refuses for its data (classes 22 and 23), which would fail
   * the same way every time: the copy is given up (`CopyBroken`).
   */
  const query = <A>(effect: Effect.Effect<A, DatabaseError, Database>) =>
    deps.run(effect).pipe(Effect.mapError(copyQueryFailure));

  /** When each copy last asked Slack whether its channel is private (`stillPublic`). */
  const checkedPublicAt = new Map<string, number>();

  /**
   * Whether the channel may be written into: a public Zeke channel asks
   * Slack (`conversations.info`) at most once a minute per copy, which
   * costs a call on the slow tier; a private one never does.
   */
  const stillPublic = (copyId: string, linked: LinkedChannel) =>
    Effect.gen(function* () {
      const now = Date.now();
      const last = checkedPublicAt.get(copyId);
      if (
        linked.channelVisibility !== "public" ||
        (last !== undefined && now - last < settings.publicCheckSeconds * 1000)
      ) {
        return true;
      }
      const answer = yield* reading.stillPublic(linked);
      if (answer) {
        checkedPublicAt.set(copyId, now);
      }
      return answer;
    });

  /**
   * Reads `threads`' replies, at most `calls` pages: the copy takes every
   * reply of every thread it copies up to the link's time
   * (`repliesUntil`), whatever its place against the boundary; a later one
   * has a live event, which writes it. A thread's pages follow Slack's
   * cursor (`response_metadata.next_cursor`), the documented way through
   * `conversations.replies`
   * (https://docs.slack.dev/reference/methods/conversations.replies),
   * each asking from the same `oldest`; a cursor Slack refuses
   * (`invalid_cursor`) starts the thread again. Answers the replies (those
   * after the boundary marked `aboveBand`, in their order) and the threads
   * left, each with its cursor. `None` when nobody could read the channel.
   */
  const readReplies = (
    linked: LinkedChannel,
    copy: SlackHistoryCopy,
    threads: ReadonlyArray<SlackHistoryThread>,
    calls: number,
  ) =>
    Effect.gen(function* () {
      const replies: Array<Planned> = [];
      const left: Array<SlackHistoryThread> = [];
      let used = 0;
      // Slack asked to wait after some threads were read (the slow tier
      // allows one call a minute): what was read is saved, the rest waits.
      let paused: RetryLater | null = null;
      for (const thread of threads) {
        if (used >= calls || paused !== null) {
          left.push(thread);
          continue;
        }
        used += 1;
        const attempt = yield* reading
          .readSlack(linked, "conversations.replies", 1, (token) =>
            slackApi
              .repliesPage(token, {
                slackChannelId: linked.slackChannelId,
                threadTs: thread.ts,
                // After where the thread's read starts (the parent, or where an
                // earlier link stopped), to the newest.
                oldest: thread.after ?? thread.ts,
                latest: null,
                limit: settings.repliesPageSize,
                cursor: thread.cursor ?? null,
              })
              .pipe(
                // A saved cursor Slack no longer takes: the thread is read
                // again from where its read starts (the map skips what was
                // copied).
                Effect.catchIf(
                  (failure) =>
                    (thread.cursor ?? null) !== null &&
                    Predicate.isTagged(failure, "SlackRefused") &&
                    failure.code === "invalid_cursor",
                  () => Effect.succeed("invalid-cursor" as const),
                ),
                // A thread Slack no longer has (its parent deleted, or no
                // thread at that `ts`): nothing more to read of it.
                Effect.catchIf(
                  (failure) =>
                    Predicate.isTagged(failure, "SlackRefused") &&
                    (failure.code === "thread_not_found" || failure.code === "message_not_found"),
                  () => Effect.succeed("thread-gone" as const),
                ),
              ),
          )
          .pipe(
            Effect.map((page) => ({ kind: "read", page }) as const),
            Effect.catchTag("RetryLater", (later) =>
              replies.length > 0 || used > 1
                ? Effect.succeed({ kind: "paused", later } as const)
                : Effect.fail(later),
            ),
          );
        if (attempt.kind === "paused") {
          paused = attempt.later;
          left.push(thread);
          continue;
        }
        const page = attempt.page;
        if (Option.isNone(page)) {
          return Option.none();
        }
        if (page.value === "invalid-cursor") {
          left.push({ ts: thread.ts, after: thread.after, cursor: null });
          continue;
        }
        if (page.value === "thread-gone") {
          continue;
        }
        const read: Array<HistoryMessage> = [];
        for (const raw of page.value.messages) {
          const decoded = decodeHistoryMessage(raw);
          if (Option.isNone(decoded)) {
            continue;
          }
          const message = decoded.value;
          if (
            message.ts === thread.ts ||
            (thread.after !== null && !isSlackTsAfter(message.ts, thread.after)) ||
            // Posted after the link: its live event writes it (see the top).
            isSlackTsAfter(message.ts, copy.repliesUntil) ||
            !isCopiedKind(message) ||
            message.subtype === "tombstone"
          ) {
            continue;
          }
          read.push(message);
        }
        read.sort((a, b) => (isSlackTsAfter(a.ts, b.ts) ? 1 : isSlackTsAfter(b.ts, a.ts) ? -1 : 0));
        for (const message of read) {
          replies.push({
            message,
            threadTs: thread.ts,
            aboveBand: isSlackTsAfter(message.ts, copy.boundaryTs),
          });
        }
        if (page.value.nextCursor !== null) {
          left.push({ ts: thread.ts, after: thread.after, cursor: page.value.nextCursor });
        }
      }
      return Option.some({ replies, left, paused });
    });

  /** The authors and reactors of `planned`, from our rows, then Slack for those Zeke has none for. */
  const peopleOf = (linked: LinkedChannel, planned: ReadonlyArray<Planned>) =>
    Effect.gen(function* () {
      const userIds = new Set<string>();
      const botIds = new Set<string>();
      for (const { message } of planned) {
        if (message.bot_id !== undefined && message.bot_id !== null) {
          botIds.add(message.bot_id);
        }
        if (message.user !== undefined && message.user !== null) {
          userIds.add(message.user);
        }
        for (const reaction of message.reactions ?? []) {
          for (const user of reaction.users ?? []) {
            userIds.add(user);
          }
        }
      }
      const found = yield* query(
        findSlackAuthors(linked, { slackUserIds: [...userIds], botIds: [...botIds] }),
      );
      const byUser = new Map(found.byUser);
      const byBot = new Map(found.byBot);
      // Each author and reactor Zeke has no row for is read from Slack once
      // a step (a miss is remembered), at most `authorsReadPerStep` authors.
      const tried = new Set<string>();
      let authorsRead = 0;
      for (const { message } of planned) {
        const botId = message.bot_id ?? null;
        const user = message.user ?? null;
        const key = newAuthorKey(botId, user, byBot, byUser);
        if (key === null || tried.has(key)) {
          continue;
        }
        if (authorsRead >= settings.authorsReadPerStep) {
          // More new authors than a step reads: the step comes back to
          // read the rest (those read are saved), never copying a message
          // without its author.
          return yield* new RetryLater({ seconds: 1 });
        }
        tried.add(key);
        authorsRead += 1;
        if (botId !== null) {
          const author = yield* reading.authorOf(linked, { user, botId }, 1);
          if (author !== undefined) {
            byBot.set(botId, author);
          }
        } else if (user !== null) {
          const author = yield* reading.authorOf(linked, { user, botId: null }, 1);
          if (author !== undefined) {
            byUser.set(user, author);
          }
        }
      }
      let reactorsRead = 0;
      for (const { message } of planned) {
        for (const reaction of message.reactions ?? []) {
          for (const user of reaction.users ?? []) {
            if (
              byUser.has(user) ||
              tried.has(`user ${user}`) ||
              reactorsRead >= settings.reactorsReadPerStep
            ) {
              continue;
            }
            tried.add(`user ${user}`);
            reactorsRead += 1;
            const reactor = yield* reading.authorOf(linked, { user, botId: null }, 1);
            if (reactor !== undefined) {
              byUser.set(user, reactor);
            }
          }
        }
      }
      return { byUser, byBot };
    });

  /** The step's messages read into what `saveSlackHistoryStep` writes. */
  const toCopied = (linked: LinkedChannel, planned: ReadonlyArray<Planned>) =>
    Effect.gen(function* () {
      const people = yield* peopleOf(linked, planned);
      const extracted = planned.map((item) => ({
        ...item,
        slackText: item.message.subtype === "tombstone" ? "" : slackTextOf(item.message),
      }));
      // Each person named once, looked up a hundred at a time (the most
      // `findSlackPeopleNamed` takes): a page names up to 200 messages' people.
      const namedIds = [
        ...new Set(extracted.flatMap(({ slackText }) => slackUserIdsIn(slackText))),
      ];
      const named: Array<SlackPersonNamed> = [];
      for (let start = 0; start < namedIds.length; start += namedMaxPeople) {
        named.push(
          ...(yield* query(
            findSlackPeopleNamed(linked, namedIds.slice(start, start + namedMaxPeople)),
          )),
        );
      }
      const copied: Array<SlackHistoryMessage> = [];
      const nothingShown: Array<string> = [];
      let permalinks = 0;
      let skipped = 0;
      for (const { message, threadTs, aboveBand, slackText } of extracted) {
        const hasReplies = (message.reply_count ?? 0) > 0;
        const clientMessageId = yield* slackClientMessageId(linked.slackChannelId, message.ts);
        if (message.subtype === "tombstone") {
          copied.push({
            ts: message.ts,
            threadTs: null,
            alsoInChannel: false,
            text: "",
            author: null,
            deleted: true,
            openInSlackUrl: null,
            clientMessageId,
            versionTs: message.ts,
            aboveBand: false,
            hasReplies,
            reactions: [],
            files: [],
            linkPreviews: null,
          });
          continue;
        }
        const botId = message.bot_id ?? null;
        const author =
          botId !== null
            ? people.byBot.get(botId)
            : message.user === undefined || message.user === null
              ? undefined
              : people.byUser.get(message.user);
        if (author === undefined) {
          // No author Zeke can read.
          skipped += 1;
          continue;
        }
        const text = zekeTextWithPeople(slackText, named);
        const files = slackFilesOf(message);
        if (text.trim() === "" && files.length === 0) {
          // Nothing to show: recorded as skipped in the map, as live does.
          nothingShown.push(message.ts);
          continue;
        }
        let openInSlackUrl: string | null = null;
        if (hasInteractiveParts(message) && permalinks < settings.permalinksPerStep) {
          permalinks += 1;
          const permalink = Option.getOrNull(
            yield* reading.readSlack(linked, "chat.getPermalink", 1, (token) =>
              slackApi.permalink(token, { slackChannelId: linked.slackChannelId, ts: message.ts }),
            ),
          );
          // Kept only as live keeps it: https on Slack's own hosts, not too long.
          openInSlackUrl = permalink === null ? null : slackPermalinkOf(permalink);
        }
        const reactions = (message.reactions ?? []).flatMap((reaction) => {
          const emoji = reactionOfSlackName(reaction.name);
          if (emoji === null) {
            return [];
          }
          return (reaction.users ?? []).flatMap((user) => {
            const reactor = people.byUser.get(user);
            return reactor === undefined ? [] : [{ emoji, reactor }];
          });
        });
        copied.push({
          ts: message.ts,
          threadTs,
          alsoInChannel: threadTs !== null && message.subtype === "thread_broadcast",
          text,
          author,
          deleted: false,
          openInSlackUrl,
          clientMessageId,
          versionTs: versionOf(message),
          aboveBand,
          hasReplies,
          reactions,
          files,
          linkPreviews: slackLinkPreviewsOf(message.attachments),
        });
      }
      if (skipped + nothingShown.length > 0) {
        yield* Effect.logInfo(
          `The Slack history copy skipped ${skipped + nothingShown.length} messages it cannot show.`,
        );
      }
      return { copied, nothingShown };
    });

  /**
   * Reads the next piece of the copy (see the top): `None` when nobody
   * could read the channel.
   */
  const readPiece = (linked: LinkedChannel, copy: SlackHistoryCopy) =>
    Effect.gen(function* () {
      if (copy.threads.length > 0 || copy.walkDone) {
        const read = yield* readReplies(linked, copy, copy.threads, settings.repliesCallsPerStep);
        return Option.map(read, ({ replies, left, paused }) => ({
          paused,
          planned: replies,
          walkTs: copy.walkTs,
          walkDone: copy.walkDone,
          threads: left,
          done: copy.walkDone && left.length === 0,
        }));
      }
      // The band takes what is after `lower`; the walk reads on down to
      // `oldestTs` (below `fromTs` too, after a link made again), for the
      // threads of earlier messages that have replies posted since.
      const lower = copyLowerTs(copy);
      const page = yield* reading.readSlack(linked, "conversations.history", 1, (token) =>
        slackApi.historyPage(token, {
          slackChannelId: linked.slackChannelId,
          latest: copy.walkTs ?? copy.boundaryTs,
          inclusive: copy.walkTs === null,
          oldest: copy.oldestTs,
          limit: settings.pageSize,
        }),
      );
      if (Option.isNone(page)) {
        return Option.none();
      }
      const planned: Array<Planned> = [];
      const threads: Array<SlackHistoryThread> = [];
      let walkTs = copy.walkTs;
      let undecodable = 0;
      for (const raw of page.value.messages) {
        // The walk moves on by the raw `ts`, whether the message decodes or
        // not, so a page that does not decode is never read again forever.
        const rawTs = rawTsOf(raw);
        const inRange =
          rawTs !== null &&
          !isSlackTsAfter(rawTs, copy.boundaryTs) &&
          isSlackTsAfter(rawTs, copy.oldestTs);
        if (inRange && (walkTs === null || isSlackTsAfter(walkTs, rawTs))) {
          walkTs = rawTs;
        }
        const decoded = decodeHistoryMessage(raw);
        if (Option.isNone(decoded)) {
          undecodable += 1;
          continue;
        }
        const message = decoded.value;
        if (!inRange) {
          continue;
        }
        if (!isCopiedKind(message)) {
          continue;
        }
        const threadTs = message.thread_ts ?? null;
        if (threadTs !== null && threadTs !== message.ts) {
          // A reply also sent to the channel: it comes with its thread,
          // unless its parent is older than the walk reaches.
          if (!isSlackTsAfter(threadTs, copy.oldestTs) && isSlackTsAfter(message.ts, lower)) {
            planned.push({ message, threadTs: null, aboveBand: false });
          }
          continue;
        }
        const hasReplies = (message.reply_count ?? 0) > 0;
        if (isSlackTsAfter(message.ts, lower)) {
          planned.push({ message, threadTs: null, aboveBand: false });
          if (hasReplies) {
            threads.push({ ts: message.ts, after: null });
          }
        } else if (
          hasReplies &&
          (message.latest_reply === undefined ||
            message.latest_reply === null ||
            isSlackTsAfter(message.latest_reply, lower))
        ) {
          // An earlier link's message (at or before `fromTs`) whose thread
          // has replies since: read from where that link stopped.
          threads.push({ ts: message.ts, after: lower });
        }
      }
      if (undecodable > 0) {
        yield* Effect.logWarning(
          `The Slack history copy could not read ${undecodable} messages of a page; it went past them.`,
        );
      }
      const walkDone = !page.value.hasMore;
      // The threads are read from the next step on, once their parents are
      // saved: a reply after the boundary is written above the band under
      // a parent already in Zeke.
      return Option.some({
        paused: null,
        planned,
        walkTs,
        walkDone,
        threads,
        done: walkDone && threads.length === 0,
      });
    });

  /**
   * A copy ended because its link no longer receives: the rows it wrote
   * since its last telling are told now, and the workspace's Slack view.
   */
  const closed = (workspaceId: string, untold: UntoldSlackHistoryRows | null) =>
    Effect.gen(function* () {
      if (untold !== null) {
        yield* tellHistoryCopied(untold.place, {
          change: untold.change,
          lowestSequence: untold.lowestSequence,
        }).pipe(Effect.provideService(Rooms, deps.rooms));
      }
      yield* deps.rooms.tell(workspaceId, { kind: "SlackChanged" });
      yield* Effect.logInfo("A Slack history copy stopped: its link no longer receives.");
    });

  /** Sends the live events a step woke to the live queue again. */
  const sendWoken = (woken: ReadonlyArray<string>) =>
    woken.length === 0 ? Effect.void : deps.enqueueLive(woken);

  /**
   * A copy not started yet: starts it once its link has a boundary, or
   * waits for one (see the top). `started` lets the step go on to copy.
   */
  const start = (
    linked: LinkedChannel,
    copy: UnstartedSlackHistoryCopy,
  ): Effect.Effect<HistoryStepResult | { readonly kind: "started" }, RetryLater | CopyBroken> =>
    Effect.gen(function* () {
      if (linked.boundaryTs === null) {
        // The window says why it does not move yet (`starting`).
        yield* query(markSlackHistoryWaiting(copy.id, "starting"));
        if (copy.waitedSeconds < settings.boundaryWaitSeconds) {
          return { kind: "retry", seconds: boundaryWaitRetrySeconds } as const;
        }
        yield* Effect.logInfo("A Slack history copy waits for its channel's newest message.");
        return { kind: "ended" } as const;
      }
      const started = yield* query(startSlackHistoryCopy(linked, copy.id));
      if (started.kind === "started") {
        return { kind: "started" } as const;
      }
      if (started.kind === "closed") {
        yield* closed(linked.workspaceId, started.untold);
      }
      if (started.kind === "changed") {
        return { kind: "retry", seconds: 1 } as const;
      }
      if (started.kind === "done") {
        yield* sendWoken(started.woken);
        yield* tellHistoryCopied(started.place, { change: null, lowestSequence: null }).pipe(
          Effect.provideService(Rooms, deps.rooms),
        );
        yield* deps.rooms.tell(linked.workspaceId, { kind: "SlackChanged" });
        yield* Effect.logInfo("A Slack history copy had nothing to copy.");
      }
      return { kind: "ended" } as const;
    });

  /** One step of copy `copyId` (see the top). Never fails: a failure tries it again later. */
  const step = (copyId: string): Effect.Effect<HistoryStepResult> =>
    Effect.gen(function* () {
      let found = yield* query(findSlackHistoryCopy(copyId));
      if (found?.kind === "closed") {
        const failed = yield* query(failSlackHistoryCopy(copyId, found.failure));
        if (failed.ended && failed.untold !== null) {
          yield* closed(failed.untold.place.workspaceId, failed.untold);
        } else if (failed.ended) {
          yield* Effect.logInfo("A Slack history copy stopped: its link no longer receives.");
        }
        return { kind: "ended" } as const;
      }
      if (found?.kind === "archived") {
        // Archived, or not seen by the last read: the copy waits for it.
        yield* query(markSlackHistoryWaiting(copyId, "archived"));
        yield* Effect.logInfo(
          "A Slack history copy waits: its Slack channel is archived or cannot be seen.",
        );
        return { kind: "ended" } as const;
      }
      if (
        found !== undefined &&
        found.linked.slackChannelPrivate &&
        found.linked.channelVisibility === "public"
      ) {
        // A private Slack channel is only for its people: never copied into
        // a public channel. Turning the link off stops this copy too.
        yield* reading.turnOffPublicLink(found.linked);
        return { kind: "ended" } as const;
      }
      if (found?.kind === "unstarted") {
        const started = yield* start(found.linked, found.copy);
        if (started.kind !== "started") {
          return started;
        }
        found = yield* query(findSlackHistoryCopy(copyId));
      }
      if (found === undefined || found.kind !== "started") {
        return { kind: "ended" } as const;
      }
      const { copy, linked } = found;
      const piece = yield* readPiece(linked, copy);
      if (Option.isNone(piece)) {
        yield* query(markSlackHistoryWaiting(copyId, "no-reader"));
        yield* Effect.logWarning(
          "A Slack history copy waits: nobody connected can read its channel.",
        );
        return { kind: "ended" } as const;
      }
      // Slack is asked whether the channel is private now before anything
      // read from it goes into a public channel, as live does for a
      // message it reads; a private one turns the link off.
      if (!(yield* stillPublic(copyId, linked))) {
        return { kind: "ended" } as const;
      }
      const { copied: messages, nothingShown } = yield* toCopied(linked, piece.value.planned);
      const saved = yield* query(
        saveSlackHistoryStep(linked, {
          copyId,
          version: copy.version,
          messages,
          skipped: nothingShown,
          walkTs: piece.value.walkTs,
          walkDone: piece.value.walkDone,
          threads: piece.value.threads,
          done: piece.value.done,
        }),
      );
      if (saved.kind === "closed") {
        yield* closed(linked.workspaceId, saved.untold);
      }
      if (saved.kind === "changed") {
        return { kind: "retry", seconds: 1 } as const;
      }
      if (saved.kind !== "saved") {
        return { kind: "ended" } as const;
      }
      yield* sendWoken(saved.woken);
      // Its files are copied a step at a time on this same queue, after it.
      yield* deps.enqueueFiles(saved.filesQueued);
      if (saved.aboveBandSequence !== null) {
        // Replies above the band: apps read them as new messages, which
        // count for nobody and notify nobody (no facts in the notice).
        yield* tellHistoryRepliesWritten(
          saved.place,
          saved.aboveBandSequence,
          saved.aboveBandPosition,
        ).pipe(Effect.provideService(Rooms, deps.rooms));
      }
      if (saved.tell) {
        yield* tellHistoryCopied(saved.place, {
          change: saved.change,
          lowestSequence: saved.lowestMainSequence,
        }).pipe(Effect.provideService(Rooms, deps.rooms));
      }
      if (saved.done) {
        yield* deps.rooms.tell(linked.workspaceId, { kind: "SlackChanged" });
        yield* Effect.logInfo("A Slack history copy is done.");
        return { kind: "ended" } as const;
      }
      if (piece.value.paused !== null) {
        // Slack asked to wait mid-step: what was read is saved, and the
        // step comes back after the wait.
        yield* query(markSlackHistoryWaiting(copyId, "rate-limited"));
        return { kind: "retry", seconds: piece.value.paused.seconds } as const;
      }
      return { kind: "next" } as const;
    }).pipe(
      Effect.catchTag("RetryLater", (later) =>
        (later.rateLimited === true
          ? query(markSlackHistoryWaiting(copyId, "rate-limited")).pipe(
              Effect.catch(() => Effect.void),
            )
          : Effect.void
        ).pipe(Effect.as<HistoryStepResult>({ kind: "retry", seconds: later.seconds })),
      ),
      Effect.catchTag("CopyBroken", () =>
        Effect.gen(function* () {
          const ended = yield* deps
            .run(giveUpSlackHistoryCopy(copyId))
            .pipe(Effect.orElseSucceed(() => false));
          if (ended) {
            yield* Effect.logError(
              "A Slack history copy was given up: the database refused what Slack sent.",
            );
          }
          return { kind: "ended" } as const;
        }),
      ),
      Effect.catchDefect(() =>
        Effect.logError("A Slack history step failed; it is tried again later.").pipe(
          Effect.as<HistoryStepResult>({ kind: "retry", seconds: backoffSeconds(1) }),
        ),
      ),
      // A copy no queue message carries any more (done, stopped, failed or
      // waiting) asks Slack afresh when it next steps.
      Effect.tap((result) =>
        result.kind === "ended" ? Effect.sync(() => checkedPublicAt.delete(copyId)) : Effect.void,
      ),
    );

  /**
   * The pickup of messages of files alone a Worker from before files
   * skipped (`listSlackMessagesToPickUp` in `@zeke/db`), from the hourly
   * sweep: each is read again from Slack (`conversations.history`, then
   * `conversations.replies` for a reply), with its thread's replies when
   * it has some (one page of `conversations.replies`: the replies Zeke
   * settled as replies to a message it did not carry come back with it),
   * and written as the history copy writes, never notifying anyone
   * (`saveSlackPickedUp`); its files then go to the file copy. At most
   * {@link HistorySettings.pickupPerRun} a run, so at most twice that many
   * Tier 3 reads, plus the authors Zeke has no row for; a link nobody can
   * read waits for the next run. Never fails.
   */
  const pickUp = (onlyWorkspaceIds: ReadonlyArray<string> | undefined) =>
    Effect.gen(function* () {
      const groups = yield* query(
        listSlackMessagesToPickUp({
          limit: settings.pickupPerRun,
          ...(onlyWorkspaceIds === undefined ? {} : { onlyWorkspaceIds }),
        }),
      );
      let written = 0;
      for (const { linked, tses } of groups) {
        if (linked.slackChannelPrivate && linked.channelVisibility === "public") {
          yield* reading.turnOffPublicLink(linked);
          continue;
        }
        if (!(yield* reading.stillPublic(linked))) {
          continue;
        }
        const planned: Array<Planned> = [];
        const empty: Array<string> = [];
        let readable = true;
        for (const ts of tses) {
          const found = yield* readOne(linked, ts);
          if (found === "unreadable") {
            readable = false;
            break;
          }
          if (found === undefined) {
            // Slack shows nothing at that `ts` any more: nothing to write.
            empty.push(ts);
            continue;
          }
          const threadTs =
            found.thread_ts !== undefined && found.thread_ts !== null && found.thread_ts !== ts
              ? found.thread_ts
              : null;
          planned.push({ message: found, threadTs, aboveBand: false });
          if (threadTs === null && (found.reply_count ?? 0) > 0) {
            const replies = yield* reading.readSlack(linked, "conversations.replies", 1, (token) =>
              slackApi.repliesPage(token, {
                slackChannelId: linked.slackChannelId,
                threadTs: ts,
                oldest: ts,
                latest: null,
                limit: settings.repliesPageSize,
                cursor: null,
              }),
            );
            for (const raw of Option.match(replies, {
              onNone: () => [],
              onSome: (page) => page.messages,
            })) {
              const reply = decodeHistoryMessage(raw);
              if (
                Option.isSome(reply) &&
                reply.value.ts !== ts &&
                isCopiedKind(reply.value) &&
                reply.value.subtype !== "tombstone"
              ) {
                planned.push({ message: reply.value, threadTs: ts, aboveBand: false });
              }
            }
          }
        }
        if (!readable && planned.length === 0 && empty.length === 0) {
          continue;
        }
        const { copied, nothingShown } = yield* toCopied(linked, planned);
        const saved = yield* query(
          saveSlackPickedUp(linked, {
            messages: copied,
            empty: [...empty, ...nothingShown.filter((ts) => tses.includes(ts))],
            tried: tses,
          }),
        );
        if (saved.kind !== "saved") {
          continue;
        }
        written += saved.copied;
        yield* deps.enqueueFiles(saved.filesQueued);
        if (saved.aboveBandSequence !== null) {
          yield* tellHistoryRepliesWritten(
            saved.place,
            saved.aboveBandSequence,
            saved.aboveBandPosition,
          ).pipe(Effect.provideService(Rooms, deps.rooms));
        }
        if (saved.change !== null) {
          yield* tellHistoryCopied(saved.place, {
            change: saved.change,
            lowestSequence: saved.lowestMainSequence,
          }).pipe(Effect.provideService(Rooms, deps.rooms));
        }
      }
      if (written > 0) {
        yield* Effect.logInfo(`The Slack pickup wrote ${written} skipped messages.`);
      }
    }).pipe(
      Effect.catchTag("RetryLater", () =>
        Effect.logInfo("The Slack pickup stopped; the next run goes on."),
      ),
      Effect.catchTag("CopyBroken", () =>
        Effect.logWarning("The Slack pickup's write was refused; the next run tries again."),
      ),
      Effect.catchDefect(() =>
        Effect.logError("The Slack pickup failed; the next run tries again."),
      ),
    );

  /**
   * One Slack message by its `ts`, a reply too (see `liveMessageAt` in
   * `slackInbound.ts`): `undefined` when Slack shows none there,
   * `unreadable` when nobody could read the channel.
   */
  const readOne = (linked: LinkedChannel, ts: string) =>
    Effect.gen(function* () {
      const inChannel = yield* reading.readSlack(linked, "conversations.history", 1, (token) =>
        slackApi.messageAt(token, { slackChannelId: linked.slackChannelId, ts }),
      );
      if (Option.isNone(inChannel)) {
        return "unreadable" as const;
      }
      const decoded = decodeHistoryMessage(inChannel.value);
      if (Option.isSome(decoded)) {
        return decoded.value;
      }
      const inThread = yield* reading.readSlack(linked, "conversations.replies", 1, (token) =>
        slackApi.messageAt(token, { slackChannelId: linked.slackChannelId, ts, threadTs: ts }),
      );
      if (Option.isNone(inThread)) {
        return "unreadable" as const;
      }
      return Option.getOrUndefined(decodeHistoryMessage(inThread.value));
    });

  return { step, pickUp };
};
