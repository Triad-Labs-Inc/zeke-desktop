import {
  type Database,
  type DatabaseError,
  findSlackAuthors,
  findSlackHistoryCopy,
  findSlackPeopleNamed,
  isTsAfterTs,
  type LinkedChannel,
  saveSlackHistoryStep,
  tsJustAfter,
  type SlackAuthorRef,
  type SlackHistoryCopy,
  type SlackHistoryMessage,
  type SlackHistoryThread,
  wakeSlackRepliesWaitingFor,
} from "@zeke/db";
import { emojiOfSlackName, slackTextToZeke, slackUserIdsIn } from "@zeke/shared/slackText";
import { Effect, Option, type Redacted, Schema } from "effect";
import type { TimeoutError } from "effect/Cause";
import { Rooms } from "../Rooms.ts";
import { tellHistoryCopied } from "../tellRooms.ts";
import type { SlackApi, SlackCallFailure } from "./slackApi.ts";
import {
  backoffSeconds,
  hasInteractiveParts,
  newMessageSubtypes,
  RetryLater,
  slackClientMessageId,
  slackTextOf,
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
 * 1. Replies still to copy of threads copied before (`threads`), up to
 *    {@link HistorySettings.repliesCallsPerStep} pages of
 *    `conversations.replies`; a thread that has more keeps where it got
 *    to, for the next step.
 * 2. With none left, the next page of the main list
 *    (`conversations.history`, at most {@link HistorySettings.pageSize},
 *    before the oldest message copied, after where the copy stops), then
 *    the replies of its threads, within what is left of the replies'
 *    pages. A reply also sent to the channel (`thread_broadcast`) comes
 *    with its thread, at its own place; one whose parent is older than
 *    the copy reaches comes as a message of the main list.
 * 3. Everything read into Zeke's Markdown and its authors (`users.info`
 *    or `bots.info` for one Zeke has no row for), and saved in one
 *    transaction (`saveSlackHistoryStep`).
 * 4. Then: the live replies waiting for a parent the step wrote go to the
 *    live queue again; the rooms are told, at most once a minute
 *    (`tellHistoryCopied`), and the workspace's Slack view once the copy is
 *    done; and the next step is queued.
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
  /** Nothing more now: done, unlinked, saved by another delivery, or waiting for a reader. */
  | { readonly kind: "ended" };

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
}

export const defaultHistorySettings: HistorySettings = {
  pageSize: 200,
  repliesPageSize: 200,
  repliesCallsPerStep: 5,
  permalinksPerStep: 10,
  reactorsReadPerStep: 20,
};

const optionalText = Schema.optional(Schema.NullOr(Schema.String));

/** A message object as the copy reads it (https://docs.slack.dev/reference/events/message). */
const HistoryMessage = Schema.Struct({
  subtype: optionalText,
  ts: Schema.String,
  text: optionalText,
  user: optionalText,
  bot_id: optionalText,
  thread_ts: optionalText,
  reply_count: Schema.optional(Schema.NullOr(Schema.Number)),
  blocks: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  attachments: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  reactions: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          users: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
        }),
      ),
    ),
  ),
});

type HistoryMessage = typeof HistoryMessage.Type;

const decodeHistoryMessage = Schema.decodeUnknownOption(HistoryMessage);

/** A Slack message the step will copy, and where. */
interface Planned {
  readonly message: HistoryMessage;
  /** The thread's parent for a reply, `null` for a message of the main list. */
  readonly threadTs: string | null;
}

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
  };
  /** Sends inbox rows to the live queue again (`SlackWork.enqueue`). */
  readonly enqueueLive: (rowIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly settings: HistorySettings;
}

export const makeSlackHistory = (deps: SlackHistoryDeps) => {
  const { slackApi, reading, settings } = deps;

  /** A query; a database failure tries the step again later. */
  const query = <A>(effect: Effect.Effect<A, DatabaseError, Database>) =>
    deps.run(effect).pipe(Effect.mapError(() => new RetryLater({ seconds: backoffSeconds(1) })));

  /** Where the copy stops: the later of where it started from and 180 days back. */
  const lowerOf = (copy: SlackHistoryCopy) =>
    copy.fromTs !== null && isTsAfterTs(copy.fromTs, copy.oldestTs) ? copy.fromTs : copy.oldestTs;


  /**
   * Reads `threads`' replies, at most `calls` pages; answers the replies
   * read and the threads left, each with the last reply copied. `None`
   * when nobody could read the channel.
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
      for (const thread of threads) {
        if (used >= calls) {
          left.push(thread);
          continue;
        }
        used += 1;
        const page = yield* reading.readSlack(linked, "conversations.replies", 1, (token) =>
          slackApi.repliesPage(token, {
            slackChannelId: linked.slackChannelId,
            threadTs: thread.ts,
            // Both ends left out: after the last reply copied (or the
            // parent), and up to the boundary itself.
            oldest: thread.after ?? thread.ts,
            latest: tsJustAfter(copy.boundaryTs),
            limit: settings.repliesPageSize,
            cursor: null,
          }),
        );
        if (Option.isNone(page)) {
          return Option.none();
        }
        let last = thread.after;
        for (const raw of page.value.messages) {
          const decoded = decodeHistoryMessage(raw);
          if (Option.isNone(decoded)) {
            continue;
          }
          const message = decoded.value;
          if (
            message.ts === thread.ts ||
            (thread.after !== null && !isTsAfterTs(message.ts, thread.after)) ||
            isTsAfterTs(message.ts, copy.boundaryTs)
          ) {
            continue;
          }
          if (last === null || isTsAfterTs(message.ts, last)) {
            last = message.ts;
          }
          if (isCopiedKind(message) && message.subtype !== "tombstone") {
            replies.push({ message, threadTs: thread.ts });
          }
        }
        if (page.value.hasMore && last !== null && last !== thread.after) {
          left.push({ ts: thread.ts, after: last });
        }
      }
      return Option.some({ replies, left, used });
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
      const authorIds = new Set<string>();
      for (const { message } of planned) {
        const botId = message.bot_id ?? null;
        const user = message.user ?? null;
        if (botId !== null && !byBot.has(botId)) {
          const author = yield* reading.authorOf(linked, { user, botId }, 1);
          if (author !== undefined) {
            byBot.set(botId, author);
          }
        } else if (botId === null && user !== null && !byUser.has(user)) {
          const author = yield* reading.authorOf(linked, { user, botId: null }, 1);
          if (author !== undefined) {
            byUser.set(user, author);
          }
        }
        if (user !== null) {
          authorIds.add(user);
        }
      }
      let reactorsRead = 0;
      for (const { message } of planned) {
        for (const reaction of message.reactions ?? []) {
          for (const user of reaction.users ?? []) {
            if (byUser.has(user) || reactorsRead >= settings.reactorsReadPerStep) {
              continue;
            }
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
      const named = yield* query(
        findSlackPeopleNamed(
          linked,
          planned.flatMap(({ message }) => slackUserIdsIn(slackTextOf(message))),
        ),
      );
      const namedBy = new Map(named.map((person) => [person.slackUserId, person]));
      const textOf = (message: HistoryMessage) =>
        slackTextToZeke(slackTextOf(message), {
          person: (slackUserId) => {
            const person = namedBy.get(slackUserId);
            if (person === undefined) {
              return undefined;
            }
            return person.matchedUserId === null
              ? { kind: "name", name: person.name }
              : { kind: "member", userId: person.matchedUserId };
          },
        });
      const copied: Array<SlackHistoryMessage> = [];
      let permalinks = 0;
      let skipped = 0;
      for (const { message, threadTs } of planned) {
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
            reactions: [],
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
        const text = textOf(message);
        if (author === undefined || text.trim() === "") {
          // No author Zeke can read, or a message of files alone (files come later).
          skipped += 1;
          continue;
        }
        let openInSlackUrl: string | null = null;
        if (hasInteractiveParts(message) && permalinks < settings.permalinksPerStep) {
          permalinks += 1;
          openInSlackUrl = Option.getOrNull(
            yield* reading.readSlack(linked, "chat.getPermalink", 1, (token) =>
              slackApi.permalink(token, { slackChannelId: linked.slackChannelId, ts: message.ts }),
            ),
          );
        }
        const reactions = (message.reactions ?? []).flatMap((reaction) => {
          const emoji = emojiOfSlackName(reaction.name);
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
          reactions,
        });
      }
      if (skipped > 0) {
        yield* Effect.logInfo(`The Slack history copy skipped ${skipped} messages it cannot show.`);
      }
      return copied;
    });

  /**
   * Reads the next piece of the copy (see the top): `None` when nobody
   * could read the channel.
   */
  const readPiece = (linked: LinkedChannel, copy: SlackHistoryCopy) =>
    Effect.gen(function* () {
      if (copy.threads.length > 0 || copy.walkDone) {
        const read = yield* readReplies(linked, copy, copy.threads, settings.repliesCallsPerStep);
        return Option.map(read, ({ replies, left }) => ({
          planned: replies,
          walkTs: copy.walkTs,
          walkDone: copy.walkDone,
          threads: left,
          done: copy.walkDone && left.length === 0,
        }));
      }
      const lower = lowerOf(copy);
      const page = yield* reading.readSlack(linked, "conversations.history", 1, (token) =>
        slackApi.historyPage(token, {
          slackChannelId: linked.slackChannelId,
          latest: copy.walkTs ?? copy.boundaryTs,
          inclusive: copy.walkTs === null,
          oldest: lower,
          limit: settings.pageSize,
        }),
      );
      if (Option.isNone(page)) {
        return Option.none();
      }
      const planned: Array<Planned> = [];
      const threads: Array<SlackHistoryThread> = [];
      let walkTs = copy.walkTs;
      for (const raw of page.value.messages) {
        const decoded = decodeHistoryMessage(raw);
        if (Option.isNone(decoded)) {
          continue;
        }
        const message = decoded.value;
        if (isTsAfterTs(message.ts, copy.boundaryTs) || !isTsAfterTs(message.ts, lower)) {
          continue;
        }
        if (walkTs === null || isTsAfterTs(walkTs, message.ts)) {
          walkTs = message.ts;
        }
        if (!isCopiedKind(message)) {
          continue;
        }
        const threadTs = message.thread_ts ?? null;
        if (threadTs !== null && threadTs !== message.ts) {
          // A reply also sent to the channel: it comes with its thread,
          // unless its parent is older than the copy reaches.
          if (!isTsAfterTs(threadTs, lower)) {
            planned.push({ message, threadTs: null });
          }
          continue;
        }
        planned.push({ message, threadTs: null });
        if ((message.reply_count ?? 0) > 0) {
          threads.push({ ts: message.ts, after: null });
        }
      }
      const walkDone = !page.value.hasMore;
      const read = yield* readReplies(linked, copy, threads, settings.repliesCallsPerStep - 1);
      if (Option.isNone(read)) {
        return Option.none();
      }
      return Option.some({
        planned: [...planned, ...read.value.replies],
        walkTs,
        walkDone,
        threads: read.value.left,
        done: walkDone && read.value.left.length === 0,
      });
    });

  /** One step of copy `copyId` (see the top). Never fails: a failure tries it again later. */
  const step = (copyId: string): Effect.Effect<HistoryStepResult> =>
    Effect.gen(function* () {
      const found = yield* query(findSlackHistoryCopy(copyId));
      if (found === undefined) {
        return { kind: "ended" } as const;
      }
      const { copy, linked } = found;
      const piece = yield* readPiece(linked, copy);
      if (Option.isNone(piece)) {
        yield* Effect.logWarning(
          "A Slack history copy waits: nobody connected can read its channel.",
        );
        return { kind: "ended" } as const;
      }
      const messages = yield* toCopied(linked, piece.value.planned);
      const saved = yield* query(
        saveSlackHistoryStep(linked, {
          copyId,
          version: copy.version,
          messages,
          walkTs: piece.value.walkTs,
          walkDone: piece.value.walkDone,
          threads: piece.value.threads,
          done: piece.value.done,
        }),
      );
      if (saved.kind !== "saved") {
        return { kind: "ended" } as const;
      }
      if (saved.parentTses.length > 0) {
        const woken = yield* deps
          .run(
            wakeSlackRepliesWaitingFor({
              workspaceId: linked.workspaceId,
              slackChannelId: linked.slackChannelId,
              parentTses: saved.parentTses,
            }),
          )
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        yield* deps.enqueueLive(woken);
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
      return { kind: "next" } as const;
    }).pipe(
      Effect.catchTag("RetryLater", (later) =>
        Effect.succeed<HistoryStepResult>({ kind: "retry", seconds: later.seconds }),
      ),
      Effect.catchDefect(() =>
        Effect.logError("A Slack history step failed; it is tried again later.").pipe(
          Effect.as<HistoryStepResult>({ kind: "retry", seconds: backoffSeconds(1) }),
        ),
      ),
    );

  return { step };
};
