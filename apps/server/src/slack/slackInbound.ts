import {
  claimSlackInboxRows,
  type Database,
  type DatabaseError,
  deleteSlackMessage,
  editSlackMessage,
  findLinkedChannel,
  findSlackAuthor,
  findSlackMessages,
  findSlackPeopleNamed,
  isSlackTs,
  type LinkedChannel,
  listSlackChannelReaders,
  pauseSlackMethod,
  saveSlackApp,
  saveSlackPersonFromEvent,
  sendSlackMessage,
  setSlackReaction,
  settleSlackInboxRow,
  type SlackAuthorRef,
  type SlackChannelReader,
  type SlackInboxOutcome,
  slackInboxRowsWaiting,
  slackPauseLeft,
} from "@zeke/db";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { emojiOfSlackName, slackTextToZeke, slackUserIdsIn } from "@zeke/shared/slackText";
import { Effect, Option, Predicate, type Redacted, Result, Schema } from "effect";
import type { TimeoutError } from "effect/Cause";
import { Rooms } from "../Rooms.ts";
import {
  tellChannelMessage,
  tellMessageDeleted,
  tellMessageEdited,
  tellReactionChanged,
  tellSlackChanged,
} from "../tellRooms.ts";
import { type SlackApi, type SlackCallFailure } from "./slackApi.ts";
import { grantsEmails } from "./slackOAuth.ts";
import { toPersonInput } from "./slackUsers.ts";

/**
 * The live queue's consumer: reads the Slack events the events address
 * stored (`slack_inbox`, `slackInbox.ts` in `@zeke/db`) and writes them
 * into the linked Zeke channels (`slackMessages.ts`). Nothing here ever
 * writes to Slack.
 *
 * Order: the queue gives this Worker one batch at a time (concurrency 1),
 * and a batch's rows are worked in the order Slack's events happened
 * (`event_time`, then arrival), one after another, so live messages keep
 * the order they arrived in. A row tried again later (Slack's rate limit,
 * a reply waiting for its parent) can land after a later event.
 *
 * What each event becomes, for an active link (`findLinkedChannel`):
 *
 * - Any event, while the link's boundary is not read yet (the link
 *   commits first, then the server reads Slack's newest message): held,
 *   tried again later without counting an attempt, never dropped and
 *   never written, until the boundary says whether it is history's (at or
 *   before it) or live sync's (after it); `failed` once a day old
 *   (`slackInboxHoldHours`).
 * - `message` (none, `thread_broadcast`, `me_message`, `file_share`'s
 *   text, `bot_message`): a new message, unless its `ts` is at or before
 *   the link's boundary (the history copy's) or the map knows it. Its
 *   author is found in `slack_people`, or read once from Slack
 *   (`users.info`, with `team.info` for another company's name;
 *   `bots.info` for an app) and saved. A reply is judged by its parent's
 *   `ts`, never its own: a parent after the boundary that Zeke lacks is
 *   read from Slack and saved first; one at or before it is history's,
 *   and the reply is held (like an event waiting for its boundary) until
 *   the history copy brings the parent.
 *   Files are not carried yet: a message of files alone is skipped. An
 *   app's message with buttons or menus keeps its Slack permalink.
 * - `message_changed`: the edit, only when Slack's own text changed
 *   (`previous_message`; a reply added, a preview or the language
 *   detected is no edit); an edit of a message Zeke does not have, after
 *   the boundary, saves the message as it is now. A change whose text
 *   reads as Zeke has it writes nothing.
 * - `message_deleted`: the delete; one Zeke never saw is recorded, so a
 *   late copy is skipped.
 * - `reaction_added` and `reaction_removed`: the reactor's reaction, a
 *   standard emoji only (a custom one is skipped). An added reaction on a
 *   message Zeke does not have, after the boundary, saves the message
 *   first, a reply too (`liveMessageAt`); a reaction taken back from one
 *   Zeke does not have changes nothing. A new emoji on a
 *   message that carries `maxReactionsPerMessage` different ones already
 *   is not kept: Slack allows more, Zeke shows that many at most, and
 *   Zeke's own reactions count Slack's toward the same limit.
 *
 * Every Slack read uses a connected account's token that may read the
 * channel (`listSlackChannelReaders`): a token Slack says is revoked marks
 * that account revoked and the next one is tried. Slack's `Retry-After`
 * is saved per workspace and method (`slack_pauses`), so every consumer
 * waits it out, and the row is tried again after it.
 *
 * Logs are fixed sentences: never a text, a name or an id.
 */

/** What the consumer answers for each queue message it was given. */
export interface InboxResult {
  readonly rowId: string;
  /** Seconds until the row is due again, or `null` when it is settled (or not this run's). */
  readonly retryInSeconds: number | null;
}

/** Try the row again in `seconds`. */
class RetryLater extends Schema.TaggedError<RetryLater>()("RetryLater", {
  seconds: Schema.Number,
}) {}

/**
 * The link's boundary is not read yet (it is read after the link commits):
 * the row is held, its attempt not counted, until the boundary says
 * whether its message is history's or live sync's.
 */
class HeldForBoundary extends Schema.TaggedError<HeldForBoundary>()("HeldForBoundary", {}) {}

/**
 * A reply whose thread is history's (its parent is at or before the
 * boundary) and whose parent is not in Zeke yet: held like an event
 * waiting for its boundary (its attempts not counted, `failed` once a day
 * old), until the history copy brings the parent. This is the hook the
 * history copy uses: it copies every reply of the threads it copies, so a
 * held reply it copied is found in the map and writes nothing.
 */
class HeldForHistory extends Schema.TaggedError<HeldForHistory>()("HeldForHistory", {}) {}

/**
 * How long until a held row is tried again: soon while the boundary's
 * first read may still be under way, then every quarter of an hour (the
 * hourly sweep reads a failed boundary again).
 */
export const holdSeconds = (receivedAt: Date, now: Date) =>
  now.getTime() - receivedAt.getTime() < 10 * 60 * 1000 ? 60 : 15 * 60;

/** The backoff of a row's `attempts`-th try: 30 seconds, doubling, at most an hour. */
const backoffSeconds = (attempts: number) => Math.min(30 * 2 ** Math.max(attempts - 1, 0), 3600);

/** The namespace of the names `client_message_id` takes for messages from Slack. */
const slackMessageNamespace = "c32acdb5-2379-4a93-9bfc-dd929d64d9a5";

/**
 * A version 5 UUID (RFC 9562): SHA-1 of the namespace's bytes and the
 * name, so the same Slack message always gets the same id.
 */
export const uuidV5 = (namespace: string, name: string) =>
  Effect.promise(async () => {
    const space = Uint8Array.from(
      namespace
        .replaceAll("-", "")
        .match(/../g)
        ?.map((pair) => Number.parseInt(pair, 16)) ?? [],
    );
    const named = new TextEncoder().encode(name);
    const input = new Uint8Array(space.length + named.length);
    input.set(space);
    input.set(named, space.length);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).slice(0, 16);
    hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
    hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  });

/** The `client_message_id` of Slack message `ts` in Slack channel `slackChannelId`. */
export const slackClientMessageId = (slackChannelId: string, ts: string) =>
  uuidV5(slackMessageNamespace, `slack:${slackChannelId}:${ts}`);

/** Whether Slack `ts` `a` is after `b`: whole seconds, then the fraction, as numbers. */
export const isTsAfter = (a: string, b: string) => {
  const [aSeconds = "0", aFraction = ""] = a.split(".");
  const [bSeconds = "0", bFraction = ""] = b.split(".");
  if (aSeconds.length !== bSeconds.length) {
    return aSeconds.length > bSeconds.length;
  }
  if (aSeconds !== bSeconds) {
    return aSeconds > bSeconds;
  }
  const width = Math.max(aFraction.length, bFraction.length);
  return aFraction.padEnd(width, "0") > bFraction.padEnd(width, "0");
};

/**
 * Whether `ts` is live sync's: after the link's boundary (all of it for an
 * empty channel, whose boundary is `0.000000`). A link with no boundary yet
 * never reaches here: its events are held (`linkedOf`).
 */
const isLive = (linked: LinkedChannel, ts: string) =>
  linked.boundaryTs !== null && isTsAfter(ts, linked.boundaryTs);

/**
 * The thread `message` replies in (its parent's `ts`), or `null` for a
 * message of the channel itself.
 */
const threadOf = (message: SlackMessage) =>
  message.thread_ts !== undefined &&
  message.thread_ts !== null &&
  message.thread_ts !== message.ts &&
  isSlackTs(message.thread_ts)
    ? message.thread_ts
    : null;

/**
 * Whether `message` is live sync's: a reply by its parent's `ts`, never its
 * own (the boundary is the channel's newest message, and a thread's reply
 * written after it can belong to an older thread, which is history's),
 * any other message by its own.
 */
const isLiveMessage = (linked: LinkedChannel, message: SlackMessage) =>
  isLive(linked, threadOf(message) ?? message.ts);

const optionalText = Schema.optional(Schema.NullOr(Schema.String));

/** A message object, with what is read of it (https://docs.slack.dev/reference/events/message). */
const SlackMessage = Schema.Struct({
  type: Schema.optional(Schema.String),
  subtype: optionalText,
  ts: Schema.String,
  text: optionalText,
  user: optionalText,
  bot_id: optionalText,
  thread_ts: optionalText,
  blocks: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  attachments: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});

type SlackMessage = typeof SlackMessage.Type;

const decodeMessage = Schema.decodeUnknownOption(SlackMessage);

const MessageEvent = Schema.Struct({
  type: Schema.Literal("message"),
  subtype: optionalText,
  channel: Schema.String,
  channel_type: optionalText,
  ts: Schema.optional(Schema.String),
  message: Schema.optional(Schema.Unknown),
  previous_message: Schema.optional(Schema.Unknown),
  deleted_ts: optionalText,
});

const ReactionEvent = Schema.Struct({
  type: Schema.Literals(["reaction_added", "reaction_removed"]),
  user: Schema.String,
  reaction: Schema.String,
  item: Schema.Struct({ type: Schema.String, channel: optionalText, ts: optionalText }),
});

const Envelope = Schema.Struct({ team_id: Schema.String, event: Schema.Unknown });

const decodeEnvelope = Schema.decodeUnknownOption(Envelope);
const decodeMessageEvent = Schema.decodeUnknownOption(MessageEvent);
const decodeReactionEvent = Schema.decodeUnknownOption(ReactionEvent);

/** The message subtypes that are a new message (`file_share`: its text; its files come later). */
const newMessageSubtypes = new Set(["thread_broadcast", "me_message", "file_share", "bot_message"]);

const hasActions = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "actions" in value &&
  Array.isArray(value.actions) &&
  value.actions.length > 0;

/** Interactive elements that only work in Slack (https://docs.slack.dev/reference/block-kit/blocks). */
const interactiveTypes = new Set([
  "button",
  "static_select",
  "external_select",
  "users_select",
  "conversations_select",
  "channels_select",
  "multi_static_select",
  "multi_external_select",
  "multi_users_select",
  "multi_conversations_select",
  "multi_channels_select",
  "overflow",
  "datepicker",
  "timepicker",
  "checkboxes",
  "radio_buttons",
]);

/**
 * Whether the message has buttons or menus, which do not work in Zeke: an
 * `actions` block, a block's interactive `accessory`, or a legacy
 * attachment's `actions`.
 */
export const hasInteractiveParts = (message: SlackMessage) =>
  (message.blocks ?? []).some(
    (block) =>
      typeof block === "object" &&
      block !== null &&
      (("type" in block && block.type === "actions") ||
        ("accessory" in block &&
          typeof block.accessory === "object" &&
          block.accessory !== null &&
          "type" in block.accessory &&
          typeof block.accessory.type === "string" &&
          interactiveTypes.has(block.accessory.type))),
  ) || (message.attachments ?? []).some(hasActions);

/** The text of an attachment Slack gives every client that cannot draw it. */
const attachmentText = (attachment: unknown) => {
  if (typeof attachment !== "object" || attachment === null) {
    return "";
  }
  for (const key of ["fallback", "text", "pretext"] as const) {
    if (key in attachment) {
      const value: unknown = Reflect.get(attachment, key);
      if (typeof value === "string" && value.trim() !== "") {
        return value;
      }
    }
  }
  return "";
};

/**
 * `url` when it is a Slack address (`https:`, on `slack.com` or one of
 * its subdomains, as `chat.getPermalink` answers,
 * https://docs.slack.dev/reference/methods/chat.getPermalink), else
 * `null`: "Open in Slack" opens Slack and nothing else, whatever a
 * Slack answer held.
 */
export const slackPermalinkOf = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      (host === "slack.com" || host.endsWith(".slack.com"))
      ? parsed.href
      : null;
  } catch {
    return null;
  }
};

/** A message's Slack text: its `text`, else its first attachment's fallback. */
const slackTextOf = (message: SlackMessage) => {
  const text = message.text ?? "";
  if (text.trim() !== "") {
    return text;
  }
  return attachmentText(message.attachments?.[0]);
};

export interface SlackInboundDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  /**
   * Runs `call` with the reader's stored token (`Slack`'s `withStoredToken`):
   * a token that does not decrypt, or that Slack answers is dead, marks that
   * account and fails with `SlackTokenRevoked`.
   */
  readonly withReaderToken: <A>(
    workspaceId: string,
    reader: SlackChannelReader,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<A, SlackCallFailure>;
  readonly rooms: Rooms["Service"];
  /**
   * Slack's channel event `madePrivate` for the channel (`Slack`'s
   * `channelChanged`, its link to a public Zeke channel turned off), with
   * the workspace's room told.
   */
  readonly channelMadePrivate: (
    teamId: string,
    slackChannelId: string,
    /** The stored event's `event_time`, in seconds. */
    eventTime: number,
  ) => Effect.Effect<void, unknown>;
}

export const makeSlackInbound = (deps: SlackInboundDeps) => {
  const { slackApi, rooms } = deps;

  /** A query; a database failure tries the row again later. */
  const query = <A>(effect: Effect.Effect<A, DatabaseError, Database>, attempts: number) =>
    deps
      .run(effect)
      .pipe(Effect.mapError(() => new RetryLater({ seconds: backoffSeconds(attempts) })));

  /**
   * A Slack read with the first token of the linked channel that answers:
   * `None` when nobody could read it (no reader, or each refused).
   */
  const readSlack = <A>(
    linked: LinkedChannel,
    method: string,
    attempts: number,
    call: (
      token: Redacted.Redacted,
      reader: SlackChannelReader,
    ) => Effect.Effect<A, SlackCallFailure>,
  ): Effect.Effect<Option.Option<A>, RetryLater> =>
    Effect.gen(function* () {
      const paused = yield* query(slackPauseLeft(linked.workspaceId, method), attempts);
      if (paused > 0) {
        return yield* new RetryLater({ seconds: paused });
      }
      const readers = yield* query(listSlackChannelReaders(linked), attempts);
      for (const reader of readers) {
        const answer = yield* deps
          .withReaderToken(linked.workspaceId, reader, (token) => call(token, reader))
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          return Option.some(answer.success);
        }
        const failure = answer.failure;
        if (Predicate.isTagged(failure, "SlackRateLimited")) {
          yield* query(
            pauseSlackMethod(linked.workspaceId, method, failure.retryAfterSeconds),
            attempts,
          );
          yield* Effect.logWarning("A Slack read was rate limited; the event waits.");
          return yield* new RetryLater({ seconds: failure.retryAfterSeconds });
        }
        if (Predicate.isTagged(failure, "SlackUnavailable")) {
          return yield* new RetryLater({ seconds: backoffSeconds(attempts) });
        }
        // A dead or unreadable token was marked by `withReaderToken`; any
        // other refusal tries the next reader.
      }
      return Option.none<A>();
    });

  /** The Slack author of `message` (or a reactor's id), read from Slack and saved when new. */
  const authorOf = (
    linked: LinkedChannel,
    who: { readonly user: string | null; readonly botId: string | null },
    attempts: number,
  ): Effect.Effect<SlackAuthorRef | undefined, RetryLater> =>
    Effect.gen(function* () {
      if (who.botId !== null) {
        const found = yield* query(findSlackAuthor(linked, { botId: who.botId }), attempts);
        if (found !== undefined) {
          return found;
        }
        const botId = who.botId;
        const bot = yield* readSlack(linked, "bots.info", attempts, (token) =>
          slackApi.botInfo(token, botId),
        );
        if (Option.isSome(bot)) {
          return yield* query(
            saveSlackApp(linked, {
              botId: bot.value.botId,
              appId: bot.value.appId,
              slackUserId: bot.value.slackUserId,
              name: bot.value.name ?? "Slack app",
              imageUrl: bot.value.imageUrl,
            }),
            attempts,
          );
        }
        // An app Slack would not describe: its bot's own user, if any, below.
      }
      if (who.user === null) {
        return undefined;
      }
      const slackUserId = who.user;
      const found = yield* query(findSlackAuthor(linked, { slackUserId }), attempts);
      if (found !== undefined) {
        return found;
      }
      // Its email counts only when the token that read it may see emails.
      const user = yield* readSlack(linked, "users.info", attempts, (token, reader) =>
        slackApi
          .userInfo(token, slackUserId)
          .pipe(Effect.map((value) => ({ value, emailsReadable: grantsEmails(reader.scopes) }))),
      );
      const person = Option.flatMap(user, ({ value, emailsReadable }) =>
        toPersonInput(value, linked.teamId, emailsReadable),
      );
      if (Option.isNone(person)) {
        return undefined;
      }
      let input = person.value;
      if (input.isExternal && input.companyName === null && input.slackTeamId !== null) {
        const teamId = input.slackTeamId;
        const company = yield* readSlack(linked, "team.info", attempts, (token) =>
          slackApi.teamName(token, teamId),
        );
        input = { ...input, companyName: Option.getOrNull(company) };
      }
      const saved = yield* query(
        saveSlackPersonFromEvent({ teamId: linked.teamId, person: input }),
        attempts,
      );
      // A person new to the People tab, or matched now: the apps reload it.
      // No link changed.
      if (saved?.shownChanged === true) {
        yield* tellOf(tellSlackChanged(saved.workspaceId, false));
      }
      return yield* query(findSlackAuthor(linked, { slackUserId }), attempts);
    });

  /** Slack's text as Zeke Markdown, with the people it names read from our rows. */
  const zekeTextOf = (linked: LinkedChannel, slackText: string, attempts: number) =>
    Effect.gen(function* () {
      const named = yield* query(findSlackPeopleNamed(linked, slackUserIdsIn(slackText)), attempts);
      const people = new Map(named.map((person) => [person.slackUserId, person]));
      return slackTextToZeke(slackText, {
        person: (slackUserId) => {
          const person = people.get(slackUserId);
          if (person === undefined) {
            return undefined;
          }
          return person.matchedUserId === null
            ? { kind: "name", name: person.name }
            : { kind: "member", userId: person.matchedUserId };
        },
      });
    });

  /** Who the room says is online, only for a text with `<!here>`. */
  const onlineFor = (linked: LinkedChannel, text: string) =>
    mentionClaimsOf(text).here ? rooms.onlineUsers(linked.workspaceId) : Effect.succeed([]);

  const tellOf = <A, E>(effect: Effect.Effect<A, E, Rooms>) =>
    effect.pipe(Effect.provideService(Rooms, rooms));

  /**
   * A reply whose parent is not in Zeke: a live parent is read from Slack
   * and saved, then the reply (a parent read already is tried again
   * later); a parent at or before the boundary is history's, and the
   * reply is held for the history copy ({@link HeldForHistory}).
   */
  const waitForParent = (
    linked: LinkedChannel,
    message: SlackMessage,
    threadTs: string | null,
    attempts: number,
    parentFetched: boolean,
  ): Effect.Effect<void, RetryLater | HeldForHistory> =>
    Effect.gen(function* () {
      if (threadTs !== null && !isLive(linked, threadTs)) {
        return yield* new HeldForHistory();
      }
      if (threadTs === null || parentFetched) {
        return yield* new RetryLater({ seconds: backoffSeconds(attempts) });
      }
      const parent = yield* readSlack(linked, "conversations.history", attempts, (token) =>
        slackApi.messageAt(token, { slackChannelId: linked.slackChannelId, ts: threadTs }),
      );
      const decoded = Option.flatMap(parent, decodeMessage);
      if (Option.isNone(decoded)) {
        return yield* Effect.logInfo(
          "A Slack reply's thread could not be read; the reply is skipped.",
        );
      }
      yield* create(linked, decoded.value, attempts, true);
      return yield* create(linked, message, attempts, true);
    });

  /**
   * Saves `message` of the linked channel as a new Zeke message (see the
   * top of this file). `parentFetched` is set once a missing parent was
   * read and saved, so a reply never fetches twice.
   */
  const create = (
    linked: LinkedChannel,
    message: SlackMessage,
    attempts: number,
    parentFetched = false,
  ): Effect.Effect<void, RetryLater | HeldForHistory> =>
    Effect.gen(function* () {
      if (!isSlackTs(message.ts)) {
        return;
      }
      const threadTs = threadOf(message);
      // A message of the channel at or before the boundary is the history
      // copy's. A reply is never judged by its own `ts`: one in an older
      // thread is saved now when its parent is in Zeke, else held for the
      // history copy (`waitForParent`).
      if (threadTs === null && !isLive(linked, message.ts)) {
        return;
      }
      const author = yield* authorOf(
        linked,
        { user: message.user ?? null, botId: message.bot_id ?? null },
        attempts,
      );
      if (author === undefined) {
        yield* Effect.logInfo("A Slack message with no author Zeke can read was skipped.");
        return;
      }
      const text = yield* zekeTextOf(linked, slackTextOf(message), attempts);
      if (text.trim() === "") {
        // A message of files alone: files come in a later layer.
        return;
      }
      const openInSlackUrl = hasInteractiveParts(message)
        ? Option.getOrNull(
            yield* readSlack(linked, "chat.getPermalink", attempts, (token) =>
              slackApi.permalink(token, { slackChannelId: linked.slackChannelId, ts: message.ts }),
            ),
          )
        : null;
      const outcome = yield* query(
        sendSlackMessage(linked, {
          slackTs: message.ts,
          clientMessageId: yield* slackClientMessageId(linked.slackChannelId, message.ts),
          text,
          author,
          threadTs,
          alsoInChannel: message.subtype === "thread_broadcast",
          openInSlackUrl: openInSlackUrl === null ? null : slackPermalinkOf(openInSlackUrl),
          onlineUserIds: yield* onlineFor(linked, text),
        }),
        attempts,
      );
      switch (outcome.kind) {
        case "sent":
          yield* tellOf(tellChannelMessage(outcome.place, outcome.sent));
          return;
        case "parent-missing":
          yield* waitForParent(linked, message, threadTs, attempts, parentFetched);
          return;
        default:
          return;
      }
    });

  const remove = (linked: LinkedChannel, ts: string, attempts: number) =>
    Effect.gen(function* () {
      const outcome = yield* query(deleteSlackMessage(linked, { slackTs: ts }), attempts);
      if (outcome.kind === "deleted") {
        yield* tellOf(tellMessageDeleted(outcome.place, outcome.deleted));
      }
    });

  /**
   * Slack's `message_changed`. It also comes for changes that are not an
   * edit (a reply added to the thread, a link's preview, the language
   * detected): only a change of Slack's own text is an edit, never one
   * the conversion makes because a person named was matched since. A
   * change that is no edit only saves a live message the map does not
   * hold (one read without a lock, never the channel's).
   */
  const edit = (
    linked: LinkedChannel,
    message: SlackMessage,
    previous: Option.Option<SlackMessage>,
    attempts: number,
  ) =>
    Effect.gen(function* () {
      if (message.subtype === "tombstone") {
        yield* remove(linked, message.ts, attempts);
        return;
      }
      if (Option.isSome(previous) && slackTextOf(previous.value) === slackTextOf(message)) {
        if (!isSlackTs(message.ts) || !isLiveMessage(linked, message)) {
          return;
        }
        const mapped = yield* query(findSlackMessages(linked, [message.ts]), attempts);
        if (mapped.length === 0) {
          yield* create(linked, message, attempts);
        }
        return;
      }
      const text = yield* zekeTextOf(linked, slackTextOf(message), attempts);
      if (text.trim() === "") {
        return;
      }
      const outcome = yield* query(
        editSlackMessage(linked, {
          slackTs: message.ts,
          text,
          onlineUserIds: yield* onlineFor(linked, text),
        }),
        attempts,
      );
      if (outcome.kind === "edited") {
        yield* tellOf(tellMessageEdited(outcome.place, outcome.edited));
      } else if (outcome.kind === "unmapped" && isLiveMessage(linked, message)) {
        yield* create(linked, message, attempts);
      }
    });

  /**
   * The Slack message `ts` of the linked channel, read from Slack, for an
   * event about a message Zeke never saw (a reaction carries only the
   * message's `ts`, https://docs.slack.dev/reference/events/reaction_added).
   * `conversations.history` holds the channel's messages, not the replies
   * of threads; a `ts` it does not answer is read with
   * `conversations.replies`, whose `ts` may be "a message in the thread"
   * (https://docs.slack.dev/reference/methods/conversations.replies): the
   * answer is that thread, from `ts` on, and the message is found in it by
   * its `ts`, with its `thread_ts`. At most two reads.
   */
  const liveMessageAt = (linked: LinkedChannel, ts: string, attempts: number) =>
    Effect.gen(function* () {
      const inChannel = yield* readSlack(linked, "conversations.history", attempts, (token) =>
        slackApi.messageAt(token, { slackChannelId: linked.slackChannelId, ts }),
      );
      const decoded = Option.flatMap(inChannel, decodeMessage);
      if (Option.isSome(decoded) || Option.isNone(inChannel)) {
        return decoded;
      }
      const inThread = yield* readSlack(linked, "conversations.replies", attempts, (token) =>
        slackApi.messageAt(token, { slackChannelId: linked.slackChannelId, ts, threadTs: ts }),
      );
      return Option.flatMap(inThread, decodeMessage);
    });

  /** The active link of the Slack channel, or none; held while its boundary is not read. */
  const linkedOf = (
    teamId: string,
    slackChannelId: string,
    attempts: number,
  ): Effect.Effect<LinkedChannel | undefined, RetryLater | HeldForBoundary> =>
    Effect.gen(function* () {
      const linked = yield* query(findLinkedChannel({ teamId, slackChannelId }), attempts);
      if (linked !== undefined && linked.boundaryTs === null) {
        return yield* new HeldForBoundary();
      }
      return linked;
    });

  const onMessage = (teamId: string, event: unknown, attempts: number, eventTime: number) =>
    Effect.gen(function* () {
      const decoded = decodeMessageEvent(event);
      if (Option.isNone(decoded)) {
        return;
      }
      const { subtype, channel } = decoded.value;
      const linked = yield* linkedOf(teamId, channel, attempts);
      if (linked === undefined) {
        return;
      }
      // `message.groups` delivers a private channel's messages
      // (https://docs.slack.dev/reference/events/message.groups): a Slack
      // channel made private while linked to a public Zeke channel, whose
      // `channel_convert_to_private` was missed. Its link is turned off,
      // as that event's would be, and nothing is copied. The Zeke
      // channel's visibility is the one `findLinkedChannel` read.
      if (decoded.value.channel_type === "group" && linked.channelVisibility === "public") {
        yield* deps
          .channelMadePrivate(teamId, channel, eventTime)
          .pipe(Effect.mapError(() => new RetryLater({ seconds: backoffSeconds(attempts) })));
        yield* Effect.logInfo(
          "A private Slack channel's message turned off its link to a public channel.",
        );
        return;
      }
      if (subtype === undefined || subtype === null || newMessageSubtypes.has(subtype)) {
        const message = decodeMessage(event);
        if (Option.isSome(message)) {
          yield* create(linked, message.value, attempts);
        }
        return;
      }
      if (subtype === "message_changed") {
        const message = decodeMessage(decoded.value.message);
        if (Option.isSome(message)) {
          const previous =
            decoded.value.previous_message === undefined
              ? Option.none()
              : decodeMessage(decoded.value.previous_message);
          yield* edit(linked, message.value, previous, attempts);
        }
        return;
      }
      if (subtype === "message_deleted") {
        const ts = decoded.value.deleted_ts;
        if (ts !== undefined && ts !== null && isSlackTs(ts)) {
          yield* remove(linked, ts, attempts);
        }
      }
      // Every other subtype (joins, topics, a thread's `message_replied`) is not a message.
    });

  const onReaction = (teamId: string, event: unknown, attempts: number) =>
    Effect.gen(function* () {
      const decoded = decodeReactionEvent(event);
      if (Option.isNone(decoded)) {
        return;
      }
      const { item, reaction, user, type } = decoded.value;
      const channel = item.channel;
      const ts = item.ts;
      if (item.type !== "message" || channel === undefined || channel === null) {
        return;
      }
      if (ts === undefined || ts === null || !isSlackTs(ts)) {
        return;
      }
      const emoji = emojiOfSlackName(reaction);
      if (emoji === null) {
        yield* Effect.logInfo("A Slack reaction with a custom emoji was skipped.");
        return;
      }
      const linked = yield* linkedOf(teamId, channel, attempts);
      if (linked === undefined) {
        return;
      }
      const reactor = yield* authorOf(linked, { user, botId: null }, attempts);
      if (reactor === undefined) {
        return;
      }
      const on = type === "reaction_added";
      const react = query(setSlackReaction(linked, { slackTs: ts, emoji, on, reactor }), attempts);
      let outcome = yield* react;
      // A reaction carries only the message's own `ts`. One at or before the
      // boundary is history's whatever it is (a reply's parent is older
      // still); a later one is read, and `create` judges a reply by its parent.
      if (outcome.kind === "unmapped" && on && isLive(linked, ts)) {
        const found = yield* liveMessageAt(linked, ts, attempts);
        if (Option.isSome(found)) {
          yield* create(linked, found.value, attempts);
          outcome = yield* react;
        }
      }
      if (outcome.kind === "full") {
        yield* Effect.logInfo("A Slack reaction past Zeke's limit of emoji was not kept.");
      }
      if (outcome.kind === "changed") {
        yield* tellOf(
          tellReactionChanged({ ...outcome.place, userId: outcome.reactorUserId }, outcome.change, {
            emoji,
            added: on,
            message: outcome.message,
          }),
        );
      }
    });

  /** One stored event's work. */
  const handle = (row: {
    readonly eventType: string;
    readonly payload: unknown;
    readonly attempts: number;
    readonly eventTime: number;
  }) =>
    Effect.gen(function* () {
      const envelope = decodeEnvelope(row.payload);
      if (Option.isNone(envelope)) {
        return;
      }
      const { team_id: teamId, event } = envelope.value;
      if (row.eventType === "message") {
        yield* onMessage(teamId, event, row.attempts, row.eventTime);
      } else if (row.eventType === "reaction_added" || row.eventType === "reaction_removed") {
        yield* onReaction(teamId, event, row.attempts);
      }
    });

  /**
   * Works the stored events `rowIds` (one queue batch): claims those still
   * to do, works them in order, settles each, and answers when each queue
   * message should come back. Never fails: a failure tries the row again
   * later, and a defect is logged as a fixed sentence.
   */
  const take = (rowIds: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<InboxResult>> =>
    Effect.gen(function* () {
      const claimed = yield* deps
        .run(claimSlackInboxRows(rowIds))
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("The Slack inbox could not be read; the queue tries again.").pipe(
              Effect.as(null),
            ),
          ),
        );
      if (claimed === null) {
        return rowIds.map((rowId) => ({ rowId, retryInSeconds: 30 }));
      }
      const due = new Map<string, number | null>();
      for (const row of claimed) {
        const outcome: SlackInboxOutcome = yield* handle(row).pipe(
          Effect.as<SlackInboxOutcome>({ kind: "done" }),
          Effect.catchTag("RetryLater", (later) =>
            Effect.succeed<SlackInboxOutcome>({ kind: "retry", delaySeconds: later.seconds }),
          ),
          Effect.catchTags({
            HeldForBoundary: () =>
              Effect.sync((): SlackInboxOutcome => ({
                kind: "hold",
                delaySeconds: holdSeconds(row.receivedAt, new Date()),
              })),
            HeldForHistory: () =>
              Effect.sync((): SlackInboxOutcome => ({
                kind: "hold",
                delaySeconds: holdSeconds(row.receivedAt, new Date()),
              })),
          }),
          Effect.catchDefect(() =>
            Effect.logError("A Slack event could not be handled; it is tried again later.").pipe(
              Effect.as<SlackInboxOutcome>({
                kind: "retry",
                delaySeconds: backoffSeconds(row.attempts),
              }),
            ),
          ),
        );
        const dueAgain = yield* deps
          .run(settleSlackInboxRow(row.id, outcome))
          .pipe(
            Effect.catch(() =>
              Effect.logWarning("A Slack event could not be settled; the sweep finds it.").pipe(
                Effect.as(false),
              ),
            ),
          );
        due.set(row.id, dueAgain && outcome.kind !== "done" ? outcome.delaySeconds : null);
      }
      if (claimed.length > 0) {
        yield* Effect.logInfo(`The Slack inbox took ${claimed.length} events.`);
      }
      // A row still to do that was not claimed (leased by a batch that
      // crashed, or not due yet) keeps its message until it can be.
      const unclaimed = rowIds.filter((rowId) => !due.has(rowId));
      if (unclaimed.length > 0) {
        const waiting = yield* deps
          .run(slackInboxRowsWaiting(unclaimed))
          .pipe(
            Effect.catch(() =>
              Effect.logWarning("The Slack inbox could not be read; the queue tries again.").pipe(
                Effect.as(new Map(unclaimed.map((rowId) => [rowId, 30]))),
              ),
            ),
          );
        for (const [rowId, seconds] of waiting) {
          due.set(rowId, seconds);
        }
      }
      return rowIds.map((rowId) => ({ rowId, retryInSeconds: due.get(rowId) ?? null }));
    });

  return { take };
};
