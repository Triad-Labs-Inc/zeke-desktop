import {
  claimSlackInboxRows,
  type Database,
  type DatabaseError,
  deleteSlackMessage,
  dropSlackFiles,
  editSlackMessage,
  findLinkedChannel,
  findSlackAuthor,
  findSlackMessages,
  findSlackPeopleNamed,
  adoptSlackPost,
  isDeterministicDatabaseError,
  isSlackEditEcho,
  isSlackReactionEcho,
  listSlackPostsOut,
  isSlackTs,
  isSlackTsAfter,
  type LinkedChannel,
  type SlackPersonNamed,
  listSlackChannelReaders,
  holdSlackEventForHistory,
  pauseSlackMethod,
  recordSkippedSlackMessage,
  saveSlackApp,
  saveSlackExpiredParent,
  saveSlackPersonFromEvent,
  saveUnreadSlackPerson,
  markSlackPersonReadTried,
  findSlackBotReader,
  slackChannelHasConnectedMember,
  slackHistoryReadsThread,
  slackLiveReadWaiting,
  noteSlackLiveReadWaiting,
  clearSlackLiveReadWaiting,
  sendSlackMessage,
  setSlackLinkPreviews,
  setSlackReaction,
  settleSlackInboxRow,
  type SlackAuthorRef,
  type SlackChannelReader,
  type SlackFileInput,
  type FileObjects,
  type SlackInboxOutcome,
  type SlackReactionOutcome,
  type SlackLinkChanged,
  type SlackPersonGone,
  slackInboxRowsWaiting,
  slackPauseLeft,
} from "@zeke/db";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { slackFileLinkOf } from "@zeke/shared/slackFiles";
import { reactionOfSlackName, slackTextToZeke, slackUserIdsIn } from "@zeke/shared/slackText";
import { Data, Effect, Option, Predicate, type Redacted, Result, Schema } from "effect";
import type { TimeoutError } from "effect/Cause";
import { slackLinkPreviewsOf } from "../linkPreviews/slackUnfurls.ts";
import { type LinkPreviews, pagesToReadOf } from "../LinkPreviews.ts";
import { Rooms } from "../Rooms.ts";
import {
  tellChannelMessage,
  tellMessageDeleted,
  tellLinkPreviewsChanged,
  tellMessageEdited,
  tellReactionChanged,
  tellSlackChanged,
  tellSlackSyncChanged,
} from "../tellRooms.ts";
import {
  type SlackApi,
  type SlackCallFailure,
  type SlackRateLimited,
  type SlackUnavailable,
} from "./slackApi.ts";
import type { ReadAsBot } from "./slackBotReads.ts";
import { grantsEmails } from "./slackOAuth.ts";
import { toPersonInput } from "./slackUsers.ts";
import { isZekeSyncPost, senderOf, showsSentName } from "./zekeSyncPosts.ts";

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
 * - Any event of a link whose Slack channel Zeke last read as private
 *   while its Zeke channel is public: the link is turned off (as Slack's
 *   `channel_convert_to_private` would) and nothing is copied.
 * - Any event, while the link's boundary is not read yet (the link
 *   commits first, then the server reads Slack's newest message): held,
 *   tried again later without counting an attempt, never dropped and
 *   never written, until the boundary says whether it is history's (at or
 *   before it) or live sync's (after it); `failed` once a day old
 *   (`slackInboxHoldHours`). This hold (`HeldForBoundary`) is a different
 *   mechanism from the history copy's (`HeldForHistory`, below): it keeps
 *   no hold row, only a later try.
 * - `message` (none, `thread_broadcast`, `me_message`, `file_share`'s
 *   text, `bot_message`): a new message, unless its `ts` is at or before
 *   the link's boundary (the history copy's) or the map knows it. Its
 *   author is found in `slack_people`, or read once from Slack
 *   (`users.info`, with `team.info` for another company's name;
 *   `bots.info` for an app) and saved. Whether a reply is history's or
 *   live sync's is judged by its parent's `ts`, never its own: a parent
 *   after the boundary that Zeke lacks is read from Slack and saved
 *   first; one at or before it is history's. The history copy takes every
 *   reply of a history thread, whatever its time (those after the
 *   boundary above the band, in order), so while a running
 *   copy has still to read the thread, the reply waits for it
 *   (`HeldForHistory`, `thread`) and is then found in the map or, posted
 *   since, saved after the copied replies. One whose parent no copy will
 *   write is dropped, with a fixed log line: its parent is older than the
 *   copy reaches.
 *   "Keep messages" (`messageRetention.ts` in `@zeke/db`) is decided in
 *   `sendSlackMessage`, under the channel's lock, for every path that
 *   writes a message: one older than the channel keeps is never written
 *   or notified (`expired`, a fixed log line). A reply is kept by its own
 *   age: under a parent the sweep hid, which shows again as "This message
 *   was deleted." (a quiet notice); and under a parent Zeke never held
 *   that is older than the cutoff, written first as a tombstone with no
 *   body (`parent-expired`, `saveSlackExpiredParent`), never read from
 *   Slack.
 *   A message's Slack files (`files`, also for `file_share`) are written
 *   with it as rows for the file copy (`slackFilesOf`, `slackFiles.ts`),
 *   which copies them on the history queue, so this queue never waits for
 *   bytes; a message of files alone is written with an empty text. One
 *   with nothing to show (no text and no file) is recorded as skipped in
 *   the map (`recordSkippedSlackMessage`), and a reply to it is settled at
 *   once. An app's message with buttons or menus keeps its Slack
 *   permalink.
 * - `message_changed`: the edit, only when Slack's own text changed
 *   (`previous_message`; a reply added, a preview or the language
 *   detected is no edit), and only when its version (`edited.ts`) is later
 *   than the one Zeke holds, so a retried older edit never writes over a
 *   newer one; an edit with no version is read again from Slack. An edit
 *   of a top-level message Zeke does not have, at or before the boundary,
 *   waits for the copy to write it (`message`: the copy may have read it
 *   before the edit), and is dropped once no copy will; any other saves
 *   the message as it is now (a reply of a history thread waiting for the
 *   thread first). A change whose text reads as Zeke has it writes
 *   nothing.
 * - `message_changed` that leaves out a file the message had, or shows it
 *   as a tombstone (a file deleted in Slack): the file leaves the Zeke
 *   message (`dropSlackFiles`), its copy's bytes deleted.
 * - `message_deleted`: the delete, with its files; one Zeke never saw is
 *   recorded, so a late copy is skipped.
 * - `reaction_added` and `reaction_removed`: the reactor's reaction, a
 *   standard emoji only (a custom one is skipped), only when its
 *   `event_ts` is later than the last event applied to that reaction; one
 *   whose order cannot be known (no `event_ts`, or the same one the other
 *   way) takes what Slack holds now, read again. A reaction, added or
 *   taken back, on a message Zeke does not have: at or before the
 *   boundary it waits for the copy to write it, as an edit does; after
 *   it, the message is read (`liveMessageAt`) and saved as it is now, a
 *   reply too (which may first wait for its thread, taking the reaction
 *   with it, so an add and a removal keep their order), with every
 *   reaction Slack shows on it now, each keyed by its Slack person
 *   (`reactionsShown`). Any message read from Slack, not delivered by its
 *   own event (a reaction's, a reply's parent, an edit read again), goes
 *   into a public Zeke channel only once Slack says the channel is public
 *   (`conversations.info`, asked once per event in `create`: a read does
 *   not say, and a missed `channel_convert_to_private` must never copy a
 *   private channel's text). A new emoji on a
 *   message that carries `maxReactionsPerMessage` different ones already
 *   is not kept: Slack allows more, Zeke shows that many at most, and
 *   Zeke's own reactions count Slack's toward the same limit.
 *
 * A database failure tries the row again later, except a statement
 * Postgres refuses for its data (a constraint, a NUL in a text), which
 * would fail the same way: the row is `failed` at once.
 *
 * With `SLACK_BOT=off`, a message event that came through the bot's
 * authorization alone (every one of the stored payload's
 * `authorizations` `is_bot`) is skipped when its linked channel is
 * private and nobody connected is in it (the Channels tab's
 * `no-member`): after a rollback Slack may still deliver such a channel's
 * messages through a bot left in it, and before the bot nothing came
 * from it. A delivery that names a person, names nobody, or whose
 * `authorizations` do not read, is worked as before.
 *
 * Every Slack read uses a connected account's token that may read the
 * channel (`listSlackChannelReaders`): a token Slack says is revoked marks
 * that account revoked and the next one is tried. A channel's or a
 * thread's messages are read as the Zeke Sync bot first where it is in
 * the linked channel (`SLACK_BOT=on`, `slackBotReads.ts`). Slack's
 * `Retry-After` is saved per workspace and method (`slack_pauses`), so
 * every consumer waits it out, and the row is tried again after it.
 *
 * Logs are fixed sentences: never a text, a name or an id.
 */

/** A reaction that changed something, with its emoji, for the room. */
interface SlackReactionChanged {
  readonly emoji: string;
  readonly outcome: Extract<SlackReactionOutcome, { readonly kind: "changed" }>;
}

/** What the consumer answers for each queue message it was given. */
export interface InboxResult {
  readonly rowId: string;
  /** Seconds until the row is due again, or `null` when it is settled (or not this run's). */
  readonly retryInSeconds: number | null;
}

/** Try the row (or the history step) again in `seconds`. */
export class RetryLater extends Schema.TaggedError<RetryLater>()("RetryLater", {
  seconds: Schema.Number,
  /** Slack asked to wait (`Retry-After`, or the method's pause): the history copy says so. */
  rateLimited: Schema.optional(Schema.Boolean),
}) {}

/**
 * The methods a live read and the history copy share on Slack's slow tier
 * (1 call a minute for a non-Marketplace app,
 * https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps):
 * a live read waiting on one is noted (`noteSlackLiveReadWaiting`), and
 * the copy steps aside for it.
 */
const sharedReadMethods = new Set(["conversations.history", "conversations.replies"]);

/**
 * The methods the Zeke Sync bot reads first in a linked channel it is in
 * (`slackBotReads.ts`): a channel's and a thread's messages
 * (`channels:history`, `groups:history`) and their authors (`users.info`,
 * `bots.info`: `users:read`, never `users:read.email`, so a person read by
 * the bot never tells Zeke an email). The others keep people's tokens:
 * `team.info` (no `team:read`), `conversations.info`,
 * `chat.getPermalink` and the file copy's reads.
 */
const botReadMethods = new Set([...sharedReadMethods, "users.info", "bots.info"]);

/** Slack's rate limit or Slack out of reach: a read waits, whatever the token. */
export const isWait = (failure: unknown): failure is SlackRateLimited | SlackUnavailable =>
  Predicate.isTagged(failure, "SlackRateLimited") ||
  Predicate.isTagged(failure, "SlackUnavailable");

/**
 * The link's boundary is not read yet (it is read after the link commits):
 * the row is held, its attempt not counted, until the boundary says
 * whether its message is history's or live sync's.
 */
class HeldForBoundary extends Schema.TaggedError<HeldForBoundary>()("HeldForBoundary", {}) {}

/**
/** The row's work would fail the same way every time: it is `failed` now. */
class GiveUp extends Schema.TaggedError<GiveUp>()("GiveUp", {}) {}

/**
 * How long until a held row is tried again: soon while the boundary's
 * first read may still be under way, then every quarter of an hour (the
 * hourly sweep reads a failed boundary again).
 */
export const holdSeconds = (receivedAt: Date, now: Date) =>
  now.getTime() - receivedAt.getTime() < 10 * 60 * 1000 ? 60 : 15 * 60;

/**
 * The event waits for the history copy (`holdSlackEventForHistory`), in
 * one of two ways (`kind`): `message`, the copy is to write Slack message
 * `heldTs` and has not yet (an edit or a reaction of a message at or
 * before the boundary: the copy may read it before the change); `thread`,
 * the copy has still to read every reply of the thread of parent
 * `heldTs` (a history thread: its parent is at or before the boundary),
 * and every event about a reply of it (the reply, its edit, a reaction)
 * waits until it has. The copy takes every reply of every thread it
 * copies, those after the boundary above the band in their order, so a
 * reply it took is found in the map and writes nothing; one
 * posted after it read the thread is written then, after them.
 */
class HeldForHistory extends Data.TaggedError("HeldForHistory")<{
  readonly linked: LinkedChannel;
  readonly heldTs: string;
  readonly kind: "message" | "thread";
}> {}

/** Fails with `hold` when `held`: the event waits for the history copy. */
const holdWhen = (held: boolean, hold: HeldForHistory): Effect.Effect<void, HeldForHistory> =>
  held ? Effect.fail(hold) : Effect.void;

/** The backoff of a row's `attempts`-th try: 30 seconds, doubling, at most an hour. */
export const backoffSeconds = (attempts: number) =>
  Math.min(30 * 2 ** Math.max(attempts - 1, 0), 3600);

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
export const isTsAfter = isSlackTsAfter;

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

/** A reaction on a message as Slack's reads give it (https://docs.slack.dev/reference/objects/message-object). */
const SlackMessageReaction = Schema.Struct({
  name: Schema.String,
  users: Schema.optional(Schema.Array(Schema.String)),
  count: Schema.optional(Schema.Number),
});

/** A message object, with what is read of it (https://docs.slack.dev/reference/events/message). */
export const SlackMessage = Schema.Struct({
  type: Schema.optional(Schema.String),
  subtype: optionalText,
  ts: Schema.String,
  text: optionalText,
  user: optionalText,
  bot_id: optionalText,
  /** The app that posted it, beside `bot_id`: the Zeke Sync bot's own posts carry ours. */
  app_id: optionalText,
  /** The name a bot post was given (`chat:write.customize`). */
  username: optionalText,
  thread_ts: optionalText,
  /** Who edited it last and when: `ts` is the version of its text. */
  edited: Schema.optional(Schema.NullOr(Schema.Struct({ ts: optionalText, user: optionalText }))),
  reactions: Schema.optional(Schema.NullOr(Schema.Array(SlackMessageReaction))),
  blocks: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  attachments: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  /** Its files, each decoded on its own (`slackFilesOf`). */
  files: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});

export type SlackMessage = typeof SlackMessage.Type;

/**
 * A file of a message as Slack's events and reads give it, with what is
 * read of it (https://docs.slack.dev/reference/objects/file-object). In a
 * Slack Connect channel an event gives only `{ id, mode: "file_access",
 * file_access: "check_file_info" }`
 * (https://docs.slack.dev/reference/events/message/file_share): the copy
 * asks `files.info` for every file anyway.
 */
const SlackMessageFile = Schema.Struct({
  id: Schema.String,
  name: optionalText,
  title: optionalText,
  size: Schema.optional(Schema.NullOr(Schema.Number)),
  mode: optionalText,
  is_external: Schema.optional(Schema.NullOr(Schema.Boolean)),
  is_hidden_by_limit: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.Boolean]))),
  permalink: optionalText,
  file_access: optionalText,
});

const decodeMessageFile = Schema.decodeUnknownOption(SlackMessageFile);

/** The file modes whose bytes Slack holds (https://docs.slack.dev/reference/objects/file-object). */
const hostedModes = new Set(["hosted", "snippet", "post"]);

/** A file Slack shows as deleted: no file any more. */
const isDeletedFile = (file: typeof SlackMessageFile.Type) => file.mode === "tombstone";

/**
 * `message`'s Slack files as the map writes them (`insertSlackFiles`), in
 * order: each to copy, unless Slack does not hold its bytes for Zeke (a
 * remote file, `external`; one hidden past a plan's limit), which stays
 * in Slack. A file Slack shows as deleted is left out. The copy reads
 * every file again with `files.info` before it copies one.
 */
export const slackFilesOf = (message: SlackMessage): ReadonlyArray<SlackFileInput> =>
  (message.files ?? []).flatMap((raw): ReadonlyArray<SlackFileInput> => {
    const decoded = decodeMessageFile(raw);
    if (Option.isNone(decoded) || isDeletedFile(decoded.value)) {
      return [];
    }
    const file = decoded.value;
    const checkInfo = file.file_access === "check_file_info";
    const hidden =
      file.mode === "hidden_by_limit" ||
      (file.is_hidden_by_limit !== undefined &&
        file.is_hidden_by_limit !== null &&
        file.is_hidden_by_limit !== 0 &&
        file.is_hidden_by_limit !== false);
    const hosted =
      checkInfo ||
      (file.is_external !== true &&
        (file.mode === undefined || file.mode === null || hostedModes.has(file.mode)));
    return [
      {
        slackFileId: file.id,
        name: file.name ?? file.title ?? "file",
        size: file.size ?? null,
        link: file.permalink ?? null,
        stays: hidden || !hosted ? "not-hosted" : null,
      },
    ];
  });

/** The ids of `message`'s files that are still there (not shown as deleted). */
const keptSlackFileIds = (message: SlackMessage): ReadonlyArray<string> =>
  (message.files ?? []).flatMap((raw) => {
    const decoded = decodeMessageFile(raw);
    return Option.isNone(decoded) || isDeletedFile(decoded.value) ? [] : [decoded.value.id];
  });

/** Every file id `message` names, deleted ones too: Slack's event of a post carries them. */
const slackFileIdsOf = (message: SlackMessage): ReadonlyArray<string> =>
  (message.files ?? []).flatMap((raw) => {
    const decoded = decodeMessageFile(raw);
    return Option.isNone(decoded) ? [] : [decoded.value.id];
  });

const decodeMessage = Schema.decodeUnknownOption(SlackMessage);

/** Whether `message` is a post of the workspace's own Zeke Sync bot (`isZekeSyncPost`). */
const isOurs = (linked: LinkedChannel, message: SlackMessage) =>
  isZekeSyncPost(linked.zekeSyncBot, senderOf(message));

/**
 * A Slack text read into Zeke's Markdown (`slackText.ts`), each person it
 * names written as a mention of the member matched to them, else as a
 * mention of their Slack person (which counts for nobody: `mentions.ts` in
 * `@zeke/db`), from `named` (the people it names, read from our rows);
 * anyone else by the name Slack's token carries. Live messages, the
 * history copy and the pickup read texts the same way.
 */
export const zekeTextWithPeople = (
  slackText: string,
  named: ReadonlyArray<SlackPersonNamed>,
): string => {
  const people = new Map(named.map((person) => [person.slackUserId, person]));
  // Postgres refuses a NUL in a text: Slack's text never keeps one, nor a lone surrogate.
  return slackTextToZeke(slackText.replaceAll("\u0000", "").toWellFormed(), {
    person: (slackUserId) => {
      const person = people.get(slackUserId);
      if (person === undefined) {
        return undefined;
      }
      return person.matchedUserId === null
        ? { kind: "slack-person", id: person.id, name: person.name }
        : { kind: "member", userId: person.matchedUserId };
    },
  });
};

/**
 * A Zeke text as two are compared to know Slack's event of a post for the
 * one Zeke sent (`slackOutbound.ts`): both are read back from Slack's text
 * the same way, and emoji's variation selectors and the edges' spaces,
 * which Slack may change, do not count.
 */
export const comparableText = (text: string) =>
  text.normalize("NFC").replaceAll("\uFE0F", "").replaceAll("\uFE0E", "").trim();

/**
 * A Slack text read back as Zeke would hold it, comparable with another:
 * the one rule of "this Slack text is the one Zeke sent", for an event of
 * a post (`ownPost`) and for the lost call's read (`slackOutbound.ts`).
 * Both sides read through the converter with the same people, so Slack's
 * own rewriting (a link as `<url>`, an emoji as `:name:`) does not count.
 */
export const comparableSlackText = (
  slackText: string,
  named: ReadonlyArray<SlackPersonNamed>,
): string => comparableText(zekeTextWithPeople(slackText, named));

/** How long an event waits for the answer of a post of the same Slack user whose call is out. */
const echoWaitSeconds = 5;

/** How long after a post's call started its event may still be waiting for its answer. */
const echoWindowSeconds = 60;

/** The Slack version of `message`'s text: when it was edited last, else its own `ts`. */
const editedTsOf = (message: SlackMessage) => {
  const edited = message.edited?.ts;
  return edited !== undefined && edited !== null && isSlackTs(edited) ? edited : null;
};

/** A message's text version, for the order of edits: `edited.ts`, else its `ts`. */
export const versionOf = (message: SlackMessage) => editedTsOf(message) ?? message.ts;

/**
 * Whether Slack's `message` shows `slackUserId`'s reaction `name` now, as
 * read: a reaction whose `users` Slack cut short (fewer than `count`) and
 * that does not list them answers `undefined`, not known.
 */
const showsReaction = (message: SlackMessage, name: string, slackUserId: string) => {
  const reaction = (message.reactions ?? []).find((entry) => entry.name === name);
  if (reaction === undefined) {
    return false;
  }
  const users = reaction.users ?? [];
  if (users.includes(slackUserId)) {
    return true;
  }
  return reaction.count !== undefined && reaction.count > users.length ? undefined : false;
};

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
  event_ts: optionalText,
});

const Envelope = Schema.Struct({ team_id: Schema.String, event: Schema.Unknown });

const decodeEnvelope = Schema.decodeUnknownOption(Envelope);

/**
 * The installations a delivery came through: one of those who see it
 * (https://docs.slack.dev/apis/events-api/), a bot's with `is_bot`. Read
 * on its own, so a shape Zeke does not expect never drops the event.
 */
const Authorizations = Schema.Struct({
  authorizations: Schema.Array(Schema.Struct({ is_bot: Schema.optional(Schema.Boolean) })),
});

const decodeAuthorizations = Schema.decodeUnknownOption(Authorizations);

/**
 * Whether a stored delivery came through the bot's authorization alone:
 * at least one authorization, each a bot's. Any other shape, none
 * included, is not.
 */
const throughBotOnlyOf = (payload: unknown) =>
  Option.match(decodeAuthorizations(payload), {
    onNone: () => false,
    onSome: ({ authorizations }) =>
      authorizations.length > 0 && authorizations.every((entry) => entry.is_bot === true),
  });
const decodeMessageEvent = Schema.decodeUnknownOption(MessageEvent);
const decodeReactionEvent = Schema.decodeUnknownOption(ReactionEvent);

/** The message subtypes that are a new message (`file_share`: its text and its files). */
export const newMessageSubtypes = new Set([
  "thread_broadcast",
  "me_message",
  "file_share",
  "bot_message",
]);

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
 * Slack answer held, and an address too long to keep is dropped.
 */
export const slackPermalinkOf = (url: string): string | null => slackFileLinkOf(url);

/** A message's Slack text: its `text`, else its first attachment's fallback. */
export const slackTextOf = (message: SlackMessage) => {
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
  /** A read as the Zeke Sync bot, first, in a linked channel it is in (`slackBotReads.ts`). */
  readonly readAsBot: ReadAsBot;
  /**
   * `SLACK_BOT=on`. Off, a message delivered through the bot alone, of a
   * private linked channel nobody connected is in, is skipped, as before
   * the bot.
   */
  readonly botOn: boolean;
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
  /** Hands messages with Slack files to copy to the file copy (`SlackWork.enqueueSlackFiles`). */
  readonly enqueueFiles: (messageIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Deletes the bytes of files a write marked `removing`, then their rows,
   * in the background (`removeFilesInBackground`'s work). Never fails.
   */
  readonly removeFiles: (objects: ReadonlyArray<FileObjects>) => Effect.Effect<void>;
  /** Reads a message's pages for its link previews (`LinkPreviews.readPages`). */
  readonly linkPreviews: LinkPreviews["Service"];
}

/**
 * Where a message being saved came from: its own event, which says
 * whether its channel is private (`channel_type`), or a read of Slack (a
 * reaction's message, a reply's parent, an edit read again), which does
 * not. `eventTime` is the stored event's. `checkedPublic` is shared by the
 * saves one event makes, so Slack is asked about the channel at most once.
 */
interface Origin {
  readonly eventTime: number;
  readonly readFromSlack: boolean;
  readonly checkedPublic: { done: boolean };
}

const fromEvent = (eventTime: number): Origin => ({
  eventTime,
  readFromSlack: false,
  checkedPublic: { done: false },
});

/** The same event's origin, for a message read from Slack. */
const readOf = (origin: Origin): Origin => ({ ...origin, readFromSlack: true });

/** How long the copy steps aside for a live read waiting on the same method. */
const liveReadYieldSeconds = 60;

/**
 * For the history copy (`slackHistory.ts`), whose step is tried again
 * whole: work that would fail the same way every time (`GiveUp`) waits an
 * hour instead of failing a row.
 */
const forCopy = <A>(effect: Effect.Effect<A, RetryLater | GiveUp>) =>
  effect.pipe(Effect.catchTag("GiveUp", () => Effect.fail(new RetryLater({ seconds: 3600 }))));

export const makeSlackInbound = (deps: SlackInboundDeps) => {
  const { slackApi, rooms } = deps;

  /**
   * A query; a failure tries the row again later (a link changed under the
   * write too: it is found again), except a statement Postgres refuses for
   * its data, which gives the row up.
   */
  const query = <A>(
    effect: Effect.Effect<A, DatabaseError | SlackLinkChanged | SlackPersonGone, Database>,
    attempts: number,
  ): Effect.Effect<A, RetryLater | GiveUp> =>
    deps
      .run(effect)
      .pipe(
        Effect.mapError((error) =>
          Predicate.isTagged(error, "DatabaseError") && isDeterministicDatabaseError(error)
            ? new GiveUp()
            : new RetryLater({ seconds: backoffSeconds(attempts) }),
        ),
      );

  /**
   * A Slack read with the first token of the linked channel that answers:
   * `None` when nobody could read it (no reader, or each refused). For
   * the methods the bot reads ({@link botReadMethods}), the Zeke Sync bot
   * goes first where it is in the channel (`readAsBot`, `SLACK_BOT=on`
   * only), after the same pause and live-read checks, and people's tokens
   * read only when it does not; `reader` is `null` for the bot.
   */
  const readSlack = <A>(
    linked: LinkedChannel,
    method: string,
    attempts: number,
    call: (
      token: Redacted.Redacted,
      reader: SlackChannelReader | null,
    ) => Effect.Effect<A, SlackCallFailure>,
    byCopy = false,
  ): Effect.Effect<Option.Option<A>, RetryLater | GiveUp> =>
    Effect.gen(function* () {
      // Live reads win the slow tier: a live read that has to wait notes
      // it, and the copy does not spend the method's call while one does.
      const shared = sharedReadMethods.has(method);
      const liveWaits = shared && !byCopy;
      if (
        shared &&
        byCopy &&
        (yield* query(slackLiveReadWaiting(linked.workspaceId, method), attempts))
      ) {
        return yield* new RetryLater({ seconds: liveReadYieldSeconds, rateLimited: true });
      }
      const paused = yield* query(slackPauseLeft(linked.workspaceId, method), attempts);
      if (paused > 0) {
        if (liveWaits) {
          yield* query(noteSlackLiveReadWaiting(linked.workspaceId, method), attempts);
        }
        return yield* new RetryLater({ seconds: paused, rateLimited: true });
      }
      const answered = (value: A) =>
        Effect.gen(function* () {
          if (liveWaits) {
            yield* query(clearSlackLiveReadWaiting(linked.workspaceId, method), attempts);
          }
          return Option.some(value);
        });
      // Slack's limit is per app, workspace and method, whatever the token:
      // a rate limit or Slack out of reach waits, never tries another token.
      const waitFor = (failure: SlackRateLimited | SlackUnavailable) =>
        Effect.gen(function* () {
          if (Predicate.isTagged(failure, "SlackUnavailable")) {
            return yield* new RetryLater({ seconds: backoffSeconds(attempts) });
          }
          yield* query(
            pauseSlackMethod(linked.workspaceId, method, failure.retryAfterSeconds),
            attempts,
          );
          if (liveWaits) {
            yield* query(noteSlackLiveReadWaiting(linked.workspaceId, method), attempts);
          }
          yield* Effect.logWarning("A Slack read was rate limited; the event waits.");
          return yield* new RetryLater({ seconds: failure.retryAfterSeconds, rateLimited: true });
        });
      if (!linked.isDm && botReadMethods.has(method)) {
        const asBot = yield* deps
          .readAsBot(linked, method, (token) => call(token, null))
          .pipe(Effect.result);
        if (Result.isSuccess(asBot) && Option.isSome(asBot.success)) {
          return yield* answered(asBot.success.value);
        }
        if (Result.isFailure(asBot) && isWait(asBot.failure)) {
          return yield* waitFor(asBot.failure);
        }
        // The bot does not read it, or Slack refused it: people's tokens
        // read, as before the bot.
      }
      const readers = yield* query(listSlackChannelReaders(linked), attempts);
      for (const reader of readers) {
        const answer = yield* deps
          .withReaderToken(linked.workspaceId, reader, (token) => call(token, reader))
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          return yield* answered(answer.success);
        }
        const failure = answer.failure;
        if (isWait(failure)) {
          return yield* waitFor(failure);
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
  ): Effect.Effect<SlackAuthorRef | undefined, RetryLater | GiveUp> =>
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
      // A person kept while not read yet is read again, at most hourly.
      if (found !== undefined && found.rereadDue !== true) {
        return found;
      }
      // Its email counts only when the token that read it may see emails.
      const user = yield* readSlack(linked, "users.info", attempts, (token, reader) =>
        slackApi.userInfo(token, slackUserId).pipe(
          Effect.map((value) => ({
            value,
            byBot: reader === null,
            emailsReadable: reader !== null && grantsEmails(reader.scopes),
          })),
        ),
      );
      // Read by the bot (no `users:read.email`): it tells no email, never a
      // new one and never none, so a stored email and its match stay.
      const person = Option.flatMap(user, ({ value, byBot, emailsReadable }) =>
        toPersonInput(value, linked.teamId, emailsReadable, { tellsNoEmail: byBot }),
      );
      if (Option.isNone(person)) {
        if (found !== undefined) {
          // Still unread: kept as it is, and asked again an hour later.
          yield* query(markSlackPersonReadTried(linked, slackUserId), attempts);
        }
        return found;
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

  /**
   * With `SLACK_BOT=on`, a message whose author nobody could read is never
   * dropped (the bot may be all a private channel has): a Slack user is
   * kept as a person Zeke has not read yet (`saveUnreadSlackPerson`, named
   * "Slack user"), whom a later read names and the authors' pass then
   * names and matches on their messages. An app known only by its bot id
   * is tried again later, as a database failure is, only when nobody
   * could ask Slack about it (neither the bot nor a person may read the
   * channel): no read fills an app in by its bot id, and one Slack
   * refused is skipped, as before. With `SLACK_BOT=off`, `undefined`: the
   * message is skipped, as before the bot.
   */
  const unreadAuthorOf = (
    linked: LinkedChannel,
    message: SlackMessage,
    attempts: number,
  ): Effect.Effect<SlackAuthorRef | undefined, RetryLater | GiveUp> =>
    Effect.gen(function* () {
      if (!deps.botOn) {
        return undefined;
      }
      const slackUserId = message.user ?? null;
      if (slackUserId === null) {
        if ((message.bot_id ?? null) === null) {
          return undefined;
        }
        const someoneAsked =
          (!linked.isDm &&
            (yield* query(
              findSlackBotReader({
                workspaceId: linked.workspaceId,
                slackChannelId: linked.slackChannelId,
              }),
              attempts,
            )) !== undefined) ||
          (yield* query(listSlackChannelReaders(linked), attempts)).length > 0;
        if (someoneAsked) {
          return undefined;
        }
        yield* Effect.logInfo("A Slack app's message waits until someone can read the app.");
        return yield* new RetryLater({ seconds: backoffSeconds(attempts) });
      }
      yield* query(saveUnreadSlackPerson(linked, slackUserId), attempts);
      yield* Effect.logInfo("A Slack message's author could not be read; kept as a Slack user.");
      return yield* query(findSlackAuthor(linked, { slackUserId }), attempts);
    });

  /** Slack's text as Zeke Markdown, with the people it names read from our rows. */
  const zekeTextOf = (linked: LinkedChannel, slackText: string, attempts: number) =>
    Effect.gen(function* () {
      const named = yield* query(findSlackPeopleNamed(linked, slackUserIdsIn(slackText)), attempts);
      return zekeTextWithPeople(slackText, named);
    });

  /** Who the room says is online, only for a text with `<!here>`. */
  const onlineFor = (linked: LinkedChannel, text: string) =>
    mentionClaimsOf(text).here ? rooms.onlineUsers(linked.workspaceId) : Effect.succeed([]);

  const tellOf = <A, E>(effect: Effect.Effect<A, E, Rooms>) =>
    effect.pipe(Effect.provideService(Rooms, rooms));

  /**
   * A reply in a history thread (its parent at or before the boundary)
   * waits while a running copy has still to read every reply of that
   * thread ({@link HeldForHistory}, `thread`); otherwise it goes on.
   */
  const holdForThread = (
    linked: LinkedChannel,
    threadTs: string,
    attempts: number,
  ): Effect.Effect<void, RetryLater | HeldForHistory | GiveUp> =>
    Effect.gen(function* () {
      const reads = yield* query(slackHistoryReadsThread(linked, threadTs), attempts);
      yield* holdWhen(reads, new HeldForHistory({ linked, heldTs: threadTs, kind: "thread" }));
    });

  /**
   * A reply whose parent is not in Zeke: a live parent is read from Slack
   * and saved, then the reply (a parent read already is tried again
   * later); a parent at or before the boundary is history's, and no
   * copy will bring it any more (`create` held the reply while one would):
   * the reply is dropped. A parent older than the channel keeps never
   * comes here: `sendSlackMessage` answers `parent-expired` first
   * ({@link holdParentWithNoBody}).
   */
  const waitForParent = (
    linked: LinkedChannel,
    message: SlackMessage,
    threadTs: string | null,
    attempts: number,
    origin: Origin,
    parentFetched: boolean,
  ): Effect.Effect<void, RetryLater | HeldForHistory | GiveUp> =>
    Effect.gen(function* () {
      if (threadTs !== null && !parentFetched && !isLive(linked, threadTs)) {
        return yield* Effect.logInfo(
          "A Slack reply whose thread is older than the copied history was skipped.",
        );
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
      yield* create(linked, decoded.value, attempts, readOf(origin), true);
      return yield* create(linked, message, attempts, origin, true);
    });

  /**
   * A reply kept by its own age whose parent Zeke does not hold and is
   * older than the channel keeps (`parent-expired`): the parent is written
   * as a tombstone with no body at its place (`saveSlackExpiredParent`,
   * nothing read from Slack), then the reply again, which shows the
   * parent as "This message was deleted.". Once only: a second
   * `parent-expired` after that is tried again later.
   */
  const holdParentWithNoBody = (
    linked: LinkedChannel,
    message: SlackMessage,
    threadTs: string | null,
    attempts: number,
    origin: Origin,
    parentFetched: boolean,
  ): Effect.Effect<void, RetryLater | HeldForHistory | GiveUp> =>
    Effect.gen(function* () {
      if (threadTs === null || parentFetched) {
        return yield* new RetryLater({ seconds: backoffSeconds(attempts) });
      }
      const saved = yield* query(saveSlackExpiredParent(linked, threadTs), attempts);
      if (saved.kind === "unlinked") {
        return yield* Effect.void;
      }
      if (saved.kind === "changed") {
        return yield* new RetryLater({ seconds: backoffSeconds(attempts) });
      }
      return yield* create(linked, message, attempts, origin, true);
    });

  /**
   * Whether Slack's new message is one Zeke posted as its author
   * (`slack/slackOutbound.ts`) whose answer is not mapped yet: a post of
   * that Slack user in this channel whose call is out (`posting`, or
   * `unknown` once its answer was lost, `failed` once given up while it
   * may have gone). The first such post of the same
   * thread whose text reads back as this message's is adopted: the map
   * takes the event's `ts` for that Zeke message, the job is done, and
   * nothing more is written (`adopted`). Otherwise, while a call of theirs
   * started at most {@link echoWindowSeconds} ago, the event waits a few
   * seconds for its answer, which maps the `ts` and makes it a no-op;
   * after that it is their own message (`none`). One index range,
   * usually empty, for every new message of a person.
   */
  const ownPost = (
    linked: LinkedChannel,
    message: SlackMessage,
    threadTs: string | null,
    attempts: number,
    sender: { readonly slackUserId: string; readonly poster: "person" | "bot" },
  ): Effect.Effect<"adopted" | "none", RetryLater | GiveUp> =>
    Effect.gen(function* () {
      const out = (yield* query(listSlackPostsOut(linked, sender.slackUserId), attempts)).filter(
        (post) => post.poster === sender.poster,
      );
      if (out.length === 0) {
        return "none";
      }
      const mapped = yield* query(findSlackMessages(linked, [message.ts]), attempts);
      if (mapped.some((row) => !row.skipped)) {
        return "none";
      }
      const shownText = slackTextOf(message);
      const shown = comparableSlackText(
        shownText,
        yield* query(findSlackPeopleNamed(linked, slackUserIdsIn(shownText)), attempts),
      );
      const fileIds = slackFileIdsOf(message);
      const shownBy = senderOf(message);
      for (const post of out) {
        if (post.threadTs !== threadTs) {
          continue;
        }
        // A bot post is one author's by the name it carried, when Slack shows it.
        if (post.poster === "bot" && !showsSentName(post.sentUsername, shownBy)) {
          continue;
        }
        // A post of files is known by its files, which Slack's event carries
        // (its answer named no message); one of text alone by its text.
        if (post.slackFileIds.length > 0) {
          if (!fileIds.some((fileId) => post.slackFileIds.includes(fileId))) {
            continue;
          }
        } else {
          if (post.sentText === null) {
            continue;
          }
          const sent = comparableSlackText(
            post.sentText,
            yield* query(findSlackPeopleNamed(linked, slackUserIdsIn(post.sentText)), attempts),
          );
          if (sent !== shown) {
            continue;
          }
        }
        const adopted = yield* query(
          adoptSlackPost(linked, { jobId: post.id, slackTs: message.ts }),
          attempts,
        );
        if (adopted.adopted) {
          // A post its author saw as "Not sent to Slack" did reach Slack.
          if (adopted.change !== null) {
            yield* tellOf(
              tellSlackSyncChanged(
                {
                  workspaceId: linked.workspaceId,
                  channelId: linked.channelId,
                  visibility: linked.channelVisibility,
                },
                adopted.change,
              ),
            );
          }
          return "adopted";
        }
      }
      // Only a call that may still be out is waited for: never a failed
      // post, nor a post of files Slack shared (its call was answered).
      if (
        out.some(
          (post) =>
            post.state !== "failed" &&
            post.state !== "done" &&
            !post.filesShared &&
            post.ageSeconds <= echoWindowSeconds,
        )
      ) {
        return yield* new RetryLater({ seconds: echoWaitSeconds });
      }
      return "none";
    });

  /**
   * Saves `message` of the linked channel as a new Zeke message (see the
   * top of this file). `parentFetched` is set once a missing parent was
   * read and saved, so a reply never fetches twice. A message read from
   * Slack (`origin.readFromSlack`), whose channel may have turned private
   * unseen, goes into a public Zeke channel only once Slack says the
   * channel is public ({@link stillPublic}), whichever path read it.
   */
  const create = (
    linked: LinkedChannel,
    message: SlackMessage,
    attempts: number,
    origin: Origin,
    parentFetched = false,
  ): Effect.Effect<void, RetryLater | HeldForHistory | GiveUp> =>
    Effect.gen(function* () {
      if (!isSlackTs(message.ts)) {
        return;
      }
      const threadTs = threadOf(message);
      // A message of the channel at or before the boundary is the history
      // copy's. A reply at or before it is the copy's while a copy that
      // reads its thread runs: it waits for the copy to write it. Any
      // other reply is saved once its parent is in Zeke, judged by the
      // parent's `ts` (`waitForParent`).
      if (threadTs === null && !isLive(linked, message.ts)) {
        return;
      }
      if (threadTs !== null && !isLive(linked, threadTs)) {
        yield* holdForThread(linked, threadTs, attempts);
      }
      // The Zeke Sync bot's own post is never a new message: it is the
      // post of a Zeke message, adopted by its job when its answer is not
      // back, else known already (or dropped: never written twice).
      if (isOurs(linked, message)) {
        const known = yield* query(findSlackMessages(linked, [message.ts]), attempts);
        if (known.some((row) => !row.skipped)) {
          return;
        }
        const botUserId = linked.zekeSyncBot?.botUserId ?? null;
        const adopted =
          botUserId !== null &&
          (yield* ownPost(linked, message, threadTs, attempts, {
            slackUserId: botUserId,
            poster: "bot",
          })) === "adopted";
        if (!adopted) {
          yield* Effect.logInfo("A Slack message Zeke Sync posted was not saved as a new message.");
        }
        return;
      }
      if (origin.readFromSlack && !(yield* stillPublic(linked, attempts, origin))) {
        return;
      }
      const author =
        (yield* authorOf(
          linked,
          { user: message.user ?? null, botId: message.bot_id ?? null },
          attempts,
        )) ?? (yield* unreadAuthorOf(linked, message, attempts));
      if (author === undefined) {
        yield* Effect.logInfo("A Slack message with no author Zeke can read was skipped.");
        return;
      }
      const text = yield* zekeTextOf(linked, slackTextOf(message), attempts);
      const files = slackFilesOf(message);
      if (text.trim() === "" && files.length === 0) {
        // Nothing to show: the map remembers it, so a reply to it settles
        // at once, and an edit that gives it text saves it.
        yield* query(recordSkippedSlackMessage(linked, { slackTs: message.ts }), attempts);
        return;
      }
      const user = message.user ?? null;
      if (
        user !== null &&
        (message.bot_id ?? null) === null &&
        (yield* ownPost(linked, message, threadTs, attempts, {
          slackUserId: user,
          poster: "person",
        })) === "adopted"
      ) {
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
          versionTs: versionOf(message),
          clientMessageId: yield* slackClientMessageId(linked.slackChannelId, message.ts),
          text,
          author,
          threadTs,
          alsoInChannel: message.subtype === "thread_broadcast",
          openInSlackUrl: openInSlackUrl === null ? null : slackPermalinkOf(openInSlackUrl),
          onlineUserIds: yield* onlineFor(linked, text),
          files,
          linkPreviews: slackLinkPreviewsOf(message.attachments),
        }),
        attempts,
      );
      switch (outcome.kind) {
        case "sent":
          yield* tellOf(tellChannelMessage(outcome.place, outcome.sent));
          if (outcome.parentShownChange !== null) {
            // Its parent, a hidden tombstone until this reply, shows again.
            yield* tellOf(tellSlackSyncChanged(outcome.place, outcome.parentShownChange));
          }
          if (outcome.filesQueued) {
            yield* deps.enqueueFiles([outcome.sent.message.id]);
          }
          return;
        case "parent-missing":
          yield* waitForParent(linked, message, threadTs, attempts, origin, parentFetched);
          return;
        case "parent-expired":
          yield* holdParentWithNoBody(linked, message, threadTs, attempts, origin, parentFetched);
          return;
        case "parent-skipped":
          yield* Effect.logInfo("A Slack reply to a message Zeke did not carry was skipped.");
          return;
        case "parent-refused":
          yield* Effect.logInfo(
            "A Slack reply to a message deleted before Zeke saw it was skipped.",
          );
          return;
        case "expired":
          // Older than the channel keeps (`messageRetention.ts` in `@zeke/db`):
          // the sweep would delete it, so it is never written or notified.
          yield* Effect.logInfo("A Slack message older than its channel keeps was skipped.");
          return;
        default:
          return;
      }
    });

  /**
   * A `message_changed` whose files changed (a file deleted in Slack: it
   * is left out, or shown as a tombstone): the files the message no longer
   * carries leave its Zeke message (`dropSlackFiles`), their copies' bytes
   * deleted after. Nothing when the event does not show the message's
   * files at all, or shows the same files as before (most changes).
   */
  const syncFiles = (
    linked: LinkedChannel,
    message: SlackMessage,
    previous: Option.Option<SlackMessage>,
    attempts: number,
  ) =>
    Effect.gen(function* () {
      // Only an event that shows the message's files can say one left: a
      // change without `files` (a text edit, a thread's count) drops nothing.
      if (!isSlackTs(message.ts) || message.files === undefined || message.files === null) {
        return;
      }
      const kept = keptSlackFileIds(message);
      const before = Option.match(previous, {
        onNone: () => undefined,
        onSome: (value) => keptSlackFileIds(value),
      });
      if (
        before !== undefined &&
        before.length === kept.length &&
        before.every((fileId, index) => kept[index] === fileId)
      ) {
        return;
      }
      const dropped = yield* query(
        dropSlackFiles(linked, { slackTs: message.ts, keep: kept }),
        attempts,
      );
      if (dropped.kind === "dropped") {
        yield* deps.removeFiles(dropped.removed);
        yield* tellOf(tellSlackSyncChanged(dropped.place, dropped.change));
      }
    });

  const remove = (linked: LinkedChannel, ts: string, attempts: number) =>
    Effect.gen(function* () {
      const outcome = yield* query(deleteSlackMessage(linked, { slackTs: ts }), attempts);
      if (outcome.kind === "deleted") {
        yield* deps.removeFiles(outcome.deleted.removedFiles);
        yield* tellOf(tellMessageDeleted(outcome.place, outcome.deleted));
      }
    });

  /**
   * The Slack message `ts` of the linked channel, read from Slack, for an
   * event about a message Zeke never saw (a reaction carries only the
   * message's `ts`, https://docs.slack.dev/reference/events/reaction_added),
   * or one whose order must be read again.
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

  /**
   * A `message_changed` that keeps the text: how Slack adds a link's
   * unfurl, or takes one away. Only a change that shows attachments, now
   * or before, can say so; the one write of Slack's unfurls after a
   * message is saved (`setSlackLinkPreviews`, which takes them only for
   * a message from Slack) then tells the room quietly.
   */
  const syncUnfurls = (
    linked: LinkedChannel,
    message: SlackMessage,
    previous: Option.Option<SlackMessage>,
    attempts: number,
  ) =>
    Effect.gen(function* () {
      const showedBefore = Option.match(previous, {
        onNone: () => false,
        onSome: (value) => (value.attachments ?? null) !== null,
      });
      if (!isSlackTs(message.ts) || ((message.attachments ?? null) === null && !showedBefore)) {
        return;
      }
      const unfurled = yield* query(
        setSlackLinkPreviews(linked, {
          slackTs: message.ts,
          linkPreviews: slackLinkPreviewsOf(message.attachments),
        }),
        attempts,
      );
      if (unfurled.kind === "changed") {
        yield* tellOf(tellLinkPreviewsChanged(unfurled.place, unfurled.change));
      }
    });

  /**
   * Slack's `message_changed`. It also comes for changes that are not an
   * edit (a reply added to the thread, a link's preview, the language
   * detected): only a change of Slack's own text is an edit, never one
   * the conversion makes because a person named was matched since. A
   * change that is no edit only saves a live message the map does not
   * hold (one read without a lock, never the channel's). An edit applies
   * only when its version (`edited.ts`) is later than Zeke's; one that
   * carries none is read again from Slack, whose version then decides.
   */
  const edit = (
    linked: LinkedChannel,
    message: SlackMessage,
    previous: Option.Option<SlackMessage>,
    attempts: number,
    origin: Origin,
  ): Effect.Effect<void, RetryLater | HeldForHistory | GiveUp> =>
    Effect.gen(function* () {
      if (message.subtype === "tombstone") {
        yield* remove(linked, message.ts, attempts);
        return;
      }
      // A change of a post Zeke made through the Zeke Sync bot (the map
      // says so) is Zeke's edit, or Slack's own change of it: Zeke holds
      // the text and files already.
      if (isOurs(linked, message) && isSlackTs(message.ts)) {
        const mapped = yield* query(findSlackMessages(linked, [message.ts]), attempts);
        if (mapped.some((row) => row.postedByBot)) {
          return;
        }
      }
      yield* syncFiles(linked, message, previous, attempts);
      if (Option.isSome(previous) && slackTextOf(previous.value) === slackTextOf(message)) {
        if (!isSlackTs(message.ts)) {
          return;
        }
        // How Slack adds a link's unfurl, or takes one away: only a change
        // that shows attachments, now or before, can say so.
        yield* syncUnfurls(linked, message, previous, attempts);
        if (!isLiveMessage(linked, message)) {
          return;
        }
        const mapped = yield* query(findSlackMessages(linked, [message.ts]), attempts);
        if (mapped.every((row) => row.skipped)) {
          yield* create(linked, message, attempts, origin);
        }
        return;
      }
      if (!isSlackTs(message.ts)) {
        return;
      }
      if (editedTsOf(message) === null) {
        // Which edit this is cannot be known: Slack's text now decides.
        const now = yield* liveMessageAt(linked, message.ts, attempts);
        if (Option.isNone(now) || editedTsOf(now.value) === null) {
          yield* Effect.logInfo("A Slack edit with no version could not be read again; skipped.");
          return;
        }
        yield* edit(linked, now.value, Option.none(), attempts, readOf(origin));
        return;
      }
      const editor = message.edited?.user ?? message.user ?? null;
      const editedTs = editedTsOf(message);
      if (
        editor !== null &&
        editedTs !== null &&
        (yield* query(
          isSlackEditEcho(linked, { slackTs: message.ts, slackUserId: editor, editedTs }),
          attempts,
        ))
      ) {
        // Slack's event of an edit Zeke made there: its version is noted, nothing more.
        return;
      }
      const text = yield* zekeTextOf(linked, slackTextOf(message), attempts);
      if (text.trim() === "") {
        return;
      }
      const outcome = yield* query(
        editSlackMessage(linked, {
          slackTs: message.ts,
          versionTs: versionOf(message),
          text,
          onlineUserIds: yield* onlineFor(linked, text),
          linkPreviews: slackLinkPreviewsOf(message.attachments),
        }),
        attempts,
      );
      if (outcome.kind === "edited") {
        yield* tellOf(tellMessageEdited(outcome.place, outcome.edited));
        if (outcome.readsPages) {
          // A message written in Zeke keeps Zeke's previews: their pages
          // are read after this event, in the background, as a write's
          // are (`LinkPreviews.ts`), so a slow page never holds up the
          // live queue's one lane.
          yield* rooms.inBackground(
            deps.linkPreviews.readPages(
              pagesToReadOf(outcome.place, outcome.edited.message),
              rooms,
            ),
          );
        }
      } else if (outcome.kind === "unchanged") {
        // The text reads as Zeke has it: only the unfurls may have changed.
        yield* syncUnfurls(linked, message, previous, attempts);
      } else if (outcome.kind === "unmapped") {
        // A message of the channel at or before the boundary is the copy's
        // to write; a reply goes through `create`, which holds it for its
        // thread while the copy reads it.
        yield* holdWhen(
          threadOf(message) === null && !isLive(linked, message.ts),
          new HeldForHistory({ linked, heldTs: message.ts, kind: "message" }),
        );
        yield* create(linked, message, attempts, origin);
      }
    });

  /**
   * The active link of the Slack channel, or none; held while its boundary
   * is not read. A link whose Slack channel Zeke last read as private
   * while its Zeke channel is public is turned off (Slack's `madePrivate`
   * for the channel) and answers none: nothing is copied into it.
   */
  const linkedOf = (
    teamId: string,
    slackChannelId: string,
    attempts: number,
    eventTime: number,
  ): Effect.Effect<LinkedChannel | undefined, RetryLater | HeldForBoundary | GiveUp> =>
    Effect.gen(function* () {
      const linked = yield* query(findLinkedChannel({ teamId, slackChannelId }), attempts);
      if (linked === undefined) {
        return undefined;
      }
      if (linked.slackChannelPrivate && linked.channelVisibility === "public") {
        yield* turnOffPublicLink(teamId, slackChannelId, attempts, eventTime);
        return undefined;
      }
      if (linked.boundaryTs === null) {
        return yield* new HeldForBoundary();
      }
      return linked;
    });

  /** Turns off a private Slack channel's link to a public Zeke channel (`channelMadePrivate`). */
  const turnOffPublicLink = (
    teamId: string,
    slackChannelId: string,
    attempts: number,
    eventTime: number,
  ) =>
    Effect.gen(function* () {
      yield* deps
        .channelMadePrivate(teamId, slackChannelId, eventTime)
        .pipe(Effect.mapError(() => new RetryLater({ seconds: backoffSeconds(attempts) })));
      yield* Effect.logInfo(
        "A private Slack channel's event turned off its link to a public channel.",
      );
    });

  /**
   * Before a message read from Slack (not delivered by its own event,
   * which says whether its channel is private) goes into a public Zeke
   * channel: whether Slack says the channel is private now. A private one
   * turns the link off; one nobody can ask about copies nothing either.
   * Answers whether the message may be copied.
   */
  const stillPublic = (linked: LinkedChannel, attempts: number, origin: Origin) =>
    Effect.gen(function* () {
      if (linked.channelVisibility !== "public" || origin.checkedPublic.done) {
        return true;
      }
      const { eventTime } = origin;
      const info = yield* readSlack(linked, "conversations.info", attempts, (token) =>
        slackApi.channelInfo(token, linked.slackChannelId),
      );
      if (Option.isNone(info)) {
        yield* Effect.logInfo("A Slack channel's privacy could not be read; nothing was copied.");
        return false;
      }
      if (info.value.isPrivate) {
        yield* turnOffPublicLink(linked.teamId, linked.slackChannelId, attempts, eventTime);
        return false;
      }
      origin.checkedPublic.done = true;
      return true;
    });

  const onMessage = (
    teamId: string,
    event: unknown,
    attempts: number,
    eventTime: number,
    throughBotOnly: boolean,
  ) =>
    Effect.gen(function* () {
      const decoded = decodeMessageEvent(event);
      if (Option.isNone(decoded)) {
        return;
      }
      const { subtype, channel } = decoded.value;
      const linked = yield* linkedOf(teamId, channel, attempts, eventTime);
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
        yield* turnOffPublicLink(teamId, channel, attempts, eventTime);
        return;
      }
      // With `SLACK_BOT=off`, a delivery through the bot alone, of a
      // private channel with nobody connected in it, is skipped, as
      // before the bot: after a rollback Slack may still deliver its messages
      // through a bot left in it. Slack names one installation of those
      // who see a message, so a public channel's, or one people are
      // known to be in, is worked as before whoever is named.
      if (
        !deps.botOn &&
        throughBotOnly &&
        linked.slackChannelPrivate &&
        !(yield* query(
          slackChannelHasConnectedMember({
            workspaceId: linked.workspaceId,
            slackChannelId: linked.slackChannelId,
          }),
          attempts,
        ))
      ) {
        yield* Effect.logInfo(
          "A message delivered through Zeke Sync alone, with the bot off, was skipped.",
        );
        return;
      }
      if (subtype === undefined || subtype === null || newMessageSubtypes.has(subtype)) {
        const message = decodeMessage(event);
        if (Option.isSome(message)) {
          yield* create(linked, message.value, attempts, fromEvent(eventTime));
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
          yield* edit(linked, message.value, previous, attempts, fromEvent(eventTime));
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

  const onReaction = (teamId: string, event: unknown, attempts: number, eventTime: number) =>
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
      const emoji = reactionOfSlackName(reaction);
      if (emoji === null) {
        yield* Effect.logInfo("A Slack reaction whose emoji Zeke cannot keep was skipped.");
        return;
      }
      const linked = yield* linkedOf(teamId, channel, attempts, eventTime);
      if (linked === undefined) {
        return;
      }
      const reactor = yield* authorOf(linked, { user, botId: null }, attempts);
      if (reactor === undefined) {
        return;
      }
      const on = type === "reaction_added";
      const rawEventTs = decoded.value.event_ts;
      const eventTs =
        rawEventTs !== undefined && rawEventTs !== null && isSlackTs(rawEventTs)
          ? rawEventTs
          : null;
      const react = (input: { readonly on: boolean; readonly readFromSlack: boolean }) =>
        query(
          setSlackReaction(linked, {
            slackTs: ts,
            emoji,
            on: input.on,
            reactor,
            eventTs,
            readFromSlack: input.readFromSlack,
          }),
          attempts,
        );
      /** What Slack's `message` shows of the reaction now, written whatever came before. */
      const reactAsShown = (message: SlackMessage) => {
        const shown = showsReaction(message, reaction, user);
        return react({ on: shown ?? on, readFromSlack: shown !== undefined });
      };
      /** The reaction as Slack holds it now, read again. */
      const reactAsSlackHolds = Effect.gen(function* () {
        const now = yield* liveMessageAt(linked, ts, attempts);
        if (Option.isNone(now)) {
          yield* Effect.logInfo("A Slack reaction's message could not be read again; skipped.");
          return { kind: "unchanged" } as const;
        }
        return yield* reactAsShown(now.value);
      });
      if (
        yield* query(
          isSlackReactionEcho(linked, { slackTs: ts, slackUserId: user, emoji, on, eventTs }),
          attempts,
        )
      ) {
        // Slack's event of a reaction Zeke set there: already so in Zeke.
        return;
      }
      // With no `event_ts`, which came last cannot be known.
      let outcome =
        eventTs === null ? yield* reactAsSlackHolds : yield* react({ on, readFromSlack: false });
      if (outcome.kind === "unknown-order") {
        outcome = yield* reactAsSlackHolds;
      }
      let othersChanged: SlackReactionChanged | undefined;
      // A reaction carries only the message's own `ts`: a message at or
      // before the boundary is the copy's to write (a reply's parent is
      // older still), and the reaction waits for it. A later one is read
      // and saved as it is now, whether the reaction was added or taken
      // back, and `create` judges a reply by its parent (a reply that
      // waits for its thread takes this event with it, so an add and a
      // removal keep their order).
      yield* holdWhen(
        outcome.kind === "unmapped" && !isLive(linked, ts),
        new HeldForHistory({ linked, heldTs: ts, kind: "message" }),
      );
      if (outcome.kind === "unmapped") {
        const found = yield* liveMessageAt(linked, ts, attempts);
        if (Option.isSome(found)) {
          // `create` asks Slack whether the channel is private first.
          yield* create(linked, found.value, attempts, readOf(fromEvent(eventTime)));
          // The reactions Slack holds now, everyone's (the event's own last).
          othersChanged = yield* reactionsShown(linked, found.value, ts, eventTs, attempts, {
            name: reaction,
            user,
          });
          outcome = yield* reactAsShown(found.value);
        }
      }
      if (outcome.kind === "full") {
        yield* Effect.logInfo("A Slack reaction past Zeke's limit of emoji was not kept.");
      }
      if (outcome.kind === "changed") {
        yield* tellOf(
          tellReactionChanged({ ...outcome.place, userId: outcome.reactorUserId }, outcome.change, {
            emoji,
            added: outcome.added,
            message: outcome.message,
          }),
        );
      } else if (othersChanged !== undefined) {
        // The event's own reaction changed nothing: the apps still read the others.
        yield* tellOf(
          tellReactionChanged(
            { ...othersChanged.outcome.place, userId: othersChanged.outcome.reactorUserId },
            othersChanged.outcome.change,
            {
              emoji: othersChanged.emoji,
              added: othersChanged.outcome.added,
              message: othersChanged.outcome.message,
            },
          ),
        );
      }
    });

  /**
   * For a message Zeke just saved from a read of Slack: every reaction it
   * shows, written as Slack holds it (`readFromSlack`, with the event's
   * `event_ts` as what it covers), keyed by each Slack person as any
   * reaction is, but `except` (the event's own, written after). A custom
   * emoji, and a person Zeke cannot read, are skipped. Answers the last
   * reaction that changed something, for the room. At most
   * `maxReactionsPerMessage` emoji show on a message, and Slack lists only
   * some of a reaction's people.
   */
  const reactionsShown = (
    linked: LinkedChannel,
    message: SlackMessage,
    ts: string,
    eventTs: string | null,
    attempts: number,
    except: { readonly name: string; readonly user: string },
  ) =>
    Effect.gen(function* () {
      let changed: SlackReactionChanged | undefined;
      for (const shown of message.reactions ?? []) {
        const emoji = reactionOfSlackName(shown.name);
        if (emoji === null) {
          continue;
        }
        for (const user of shown.users ?? []) {
          if (shown.name === except.name && user === except.user) {
            continue;
          }
          const reactor = yield* authorOf(linked, { user, botId: null }, attempts);
          if (reactor === undefined) {
            continue;
          }
          const outcome = yield* query(
            setSlackReaction(linked, {
              slackTs: ts,
              emoji,
              on: true,
              reactor,
              eventTs,
              readFromSlack: true,
            }),
            attempts,
          );
          if (outcome.kind === "changed") {
            changed = { emoji, outcome };
          }
        }
      }
      return changed;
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
        yield* onMessage(teamId, event, row.attempts, row.eventTime, throughBotOnlyOf(row.payload));
      } else if (row.eventType === "reaction_added" || row.eventType === "reaction_removed") {
        yield* onReaction(teamId, event, row.attempts, row.eventTime);
      }
    });

  /**
   * Holds a row for the history copy (`HeldForHistory`), or settles it as
   * what the hold found: nothing left to wait for (the row is worked again
   * in a second), no copy that will write its message (the event is
   * dropped), or too many held already (tried again later, as an event
   * waiting for its boundary is: its tries not counted, `failed` a day
   * old; never dropped).
   */
  const holdRow = (
    row: { readonly id: string; readonly attempts: number; readonly receivedAt: Date },
    hold: HeldForHistory,
  ) =>
    query(
      holdSlackEventForHistory(hold.linked, {
        inboxId: row.id,
        heldTs: hold.heldTs,
        kind: hold.kind,
      }),
      row.attempts,
    ).pipe(
      Effect.flatMap((held): Effect.Effect<SlackInboxOutcome | "held"> => {
        if (held === "held") {
          return Effect.succeed("held");
        }
        if (held === "ready") {
          return Effect.succeed({ kind: "retry", delaySeconds: 1 });
        }
        if (held === "full") {
          return Effect.logWarning(
            "A Slack event waits: too many events are held for the history copy.",
          ).pipe(
            Effect.as<SlackInboxOutcome>({
              kind: "hold",
              delaySeconds: holdSeconds(row.receivedAt, new Date()),
            }),
          );
        }
        // `not-copying`: no copy will write its message; the event is dropped.
        return Effect.logInfo(
          "A Slack event waited for a message no history copy will write; it was dropped.",
        ).pipe(Effect.as<SlackInboxOutcome>({ kind: "done" }));
      }),
      Effect.catchTag("RetryLater", (later) =>
        Effect.succeed<SlackInboxOutcome | "held">({
          kind: "retry",
          delaySeconds: later.seconds,
        }),
      ),
    );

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
        const handled = yield* handle(row).pipe(
          Effect.as<SlackInboxOutcome | "held">({ kind: "done" }),
          Effect.catchTag("HeldForHistory", (hold) => holdRow(row, hold)),
          Effect.catchTag("RetryLater", (later) =>
            Effect.succeed<SlackInboxOutcome>({ kind: "retry", delaySeconds: later.seconds }),
          ),
          Effect.catchTags({
            HeldForBoundary: () =>
              Effect.sync((): SlackInboxOutcome => ({
                kind: "hold",
                delaySeconds: holdSeconds(row.receivedAt, new Date()),
              })),
            GiveUp: () => Effect.succeed<SlackInboxOutcome>({ kind: "failed" }),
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
        if (handled === "held") {
          // The row waits for the history copy, which sends it again.
          due.set(row.id, null);
          continue;
        }
        const outcome = handled;
        const settled = yield* deps
          .run(settleSlackInboxRow(row.id, outcome))
          .pipe(
            Effect.catch(() =>
              Effect.logWarning("A Slack event could not be settled; the sweep finds it.").pipe(
                Effect.as("done" as const),
              ),
            ),
          );
        if (settled === "failed") {
          yield* Effect.logWarning("A Slack event was given up; its row is marked failed.");
        }
        due.set(
          row.id,
          settled === "queued" && outcome.kind !== "done" && outcome.kind !== "failed"
            ? outcome.delaySeconds
            : null,
        );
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

  /**
   * The history copy reads Slack and Slack's people the same way as live
   * events: the first token of the channel that answers, Slack's pauses, a
   * revoked token marked and the next tried.
   */
  const reading = {
    readSlack: <A>(
      linked: LinkedChannel,
      method: string,
      attempts: number,
      call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    ) => forCopy(readSlack(linked, method, attempts, call, true)),
    authorOf: (
      linked: LinkedChannel,
      who: { readonly user: string | null; readonly botId: string | null },
      attempts: number,
    ) => forCopy(authorOf(linked, who, attempts)),
    /**
     * Before the copy writes into a public Zeke channel: whether Slack
     * says the channel is private now (`stillPublic`, which turns the link
     * off when it is). The copy reads Slack with a token, not from an
     * event that says the channel's kind.
     */
    stillPublic: (linked: LinkedChannel) =>
      forCopy(stillPublic(linked, 1, readOf(fromEvent(Math.floor(Date.now() / 1000))))),
    /** A link Zeke last read as private to a public Zeke channel: turned off, as live does. */
    turnOffPublicLink: (linked: LinkedChannel) =>
      forCopy(
        turnOffPublicLink(linked.teamId, linked.slackChannelId, 1, Math.floor(Date.now() / 1000)),
      ),
  };

  return { take, reading };
};
