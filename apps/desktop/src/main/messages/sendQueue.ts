import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import {
  ChannelArchived,
  ChannelNotFound,
  ConversationPersonGone,
  FileNotFound,
  FileNotReady,
  formatCharacterCount,
  InvalidWorkspaceRequest,
  messageMaxLength,
  MessageNotFound,
  NotSignedIn,
  ReplyNotAllowed,
  type SendQueueStatus,
  type QueueFullView,
  type GoneUnsentView,
  type UnsentCount,
  type UnsentMessageView,
  type UnsentRepliesCount,
  SlackAccountNeeded,
  slackAccountNeededRefusal,
  SlackTextTooLong,
  slackTextTooLongMessage,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { isRememberedConversation, placeOfRememberedName } from "@zeke/shared/conversationTitles";
import {
  maxUnsentPerAccount,
  maxUnsentPerChannel,
  messagesCount,
} from "@zeke/shared/unsentMessages";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { isGone, type UnsentMessage, type UnsentProblem } from "../cache/unsentMessages.ts";
import type { ListOnScreen } from "../channels/Channels.ts";
import { type SendMessageFailure, ServerUnreachable } from "../ServerApi.ts";
import { fileViewOf } from "./messageViews.ts";

/**
 * The rules of sending what the person writes, as pure functions.
 * `Messages` runs them; the send queue itself (the messages waiting) is
 * kept by the local cache (`cache/unsentMessages.ts`), on the disk, so it
 * survives quitting.
 *
 * - A message the person sends joins the end of its account's queue at
 *   once, `waiting`, with a `clientMessageId` the main process makes, and
 *   shows in the list after the loaded messages. The window never gives an
 *   id. The main process owns its text from then until the server saves
 *   it, and never logs it.
 * - Each channel sends its waiting messages in the order written, one at a
 *   time: the next only once the one before is saved or not sent
 *   ({@link nextToSend}). Channels do not wait for each other.
 * - Every send carries the message's own `clientMessageId`, so the server
 *   saves it at most once: a send whose answer was lost, or that the app
 *   quit during, goes again with the same id and the server answers the
 *   message it saved. Once saved, it leaves the queue and enters the list
 *   through `addMessages`, at the place the server gave it, after what
 *   others wrote meanwhile.
 * - Every failure is classified in one place ({@link classifySendFailure}):
 *   no connection, a timeout, a 502, 503, 504 or 429 keeps the message
 *   waiting for as long as it takes; any other answer the app does not
 *   expect (a 500, a 413, a body it cannot read, a 403 or 400 without
 *   our server's tag, see `failureFor` in `serverApi/transport.ts`) counts against
 *   the message only while the server answers other calls
 *   ({@link unexpectedAnswerCounts}); while nothing else succeeds it is
 *   taken for the server being down. After {@link maxUnexpectedAnswers}
 *   that counted, it depends on the message's workspace (through that
 *   account; `sendPauses.ts` holds the rule): if another send there
 *   succeeded since this message's first counted answer, sends work and
 *   this message does not, so it is "Not sent" and the ones after it go;
 *   if none did, the send route is taken for broken while the rest of the
 *   server works, so sending pauses in the workspace: every message there
 *   keeps waiting, and the window shows one notice with Retry all. While
 *   paused, one message there is tried at a time, after a pause that
 *   grows (`pausedProbePause`); and each time any live connection of the
 *   account opens or passes a check (whatever its workspace), every
 *   paused workspace of the account tries one message once. A send there
 *   that succeeds ends the pause. So does Retry all, which sends them all
 *   again, each channel's first message counting as the person's (one the
 *   server still fails is "Not sent" at once, and the rest go). Try again
 *   on a message not sent there makes its channel the next try, in the
 *   channel's order, and only a success ends the pause. A message's count
 *   is not forgotten when a pause ends, so a route still broken pauses
 *   again after the channels' next tries. The answer to
 *   the person's Try again always counts, and makes the message "Not
 *   sent" again at once. A 401 keeps it waiting and
 *   hands the token to `Accounts` (see `TokenDoubts` in `tokenDoubts.ts`
 *   for when sending goes on by itself); a refusal (a 403, 400 or 404 with our
 *   server's tag) marks it "Not sent". A message "Not sent" offers Try
 *   again and Delete; one waiting offers Delete once a try of it failed
 *   and while none is out ({@link unsentRowsFor}), so the person can
 *   always let the ones after it go.
 * - After a failure that keeps messages waiting, the account counts as
 *   offline: one timer per account tries again after a pause that grows
 *   ({@link sendRetryPause}), and a try while offline sends one message of
 *   one channel first (a probe, {@link probeChannel}, a different channel
 *   each time), not one per channel. Whatever shows the server is reachable
 *   again (a send or a load that got an answer, the live connection opening
 *   or passing a check, the account confirmed again) sends the rest at
 *   once, and so does the window's focus or Try again.
 * - The queue has caps ({@link maxUnsentPerChannel},
 *   {@link maxUnsentPerAccount}) on the messages that can still be sent,
 *   so those stay bounded however long the computer is offline; the text
 *   box says so at a cap. Messages whose channel or workspace is gone for
 *   the person do not count ({@link isGone}): they wait in "Messages not
 *   sent" to be deleted, or come back to their channel if the person gets
 *   it back. So the queue in memory is bounded only by what the person
 *   wrote into channels that then went away, each of which counted toward
 *   a cap while it could still be sent; "Messages not sent" deletes them
 *   in batches (`goneDeleteBatch` in `@zeke/shared/unsentMessages`).
 *
 * The window sees two statuses: each message's (`UnsentMessageStatus`:
 * waiting, sending, not sent) and the channel's (`SendQueueStatus`: whether
 * the account can send now, for the line under the text box).
 */

// The caps live in `@zeke/shared/unsentMessages`. With at most
// `maxUnsentPerAccount` texts that can still be sent, of up to
// `messageMaxLength` each, per account, they stay at a few megabytes.

/** The first pause, in milliseconds, before trying again after a failure that keeps messages waiting. */
export const firstSendRetryPause = 2_000;

/** The longest pause, in milliseconds: the pause doubles after each failed try up to this. */
export const longestSendRetryPause = 60_000;

/** The pause before try number `failures + 1`, after `failures` failed tries in a row (at least 1). */
export const sendRetryPause = (failures: number) =>
  Math.min(firstSendRetryPause * 2 ** Math.max(0, failures - 1), longestSendRetryPause);

/**
 * How many answers the app does not expect one message may get, counted
 * as {@link unexpectedAnswerCounts} says, before it is "Not sent" or
 * sending pauses in its workspace (see the top of this file): a few,
 * since a server may fail for a moment, but not forever, or the one
 * message would hold up its channel with a try every couple of seconds.
 */
export const maxUnexpectedAnswers = 3;

/**
 * The channels of `accountId`'s `queue` in `workspaceId` with a message
 * still to send (waiting, and not one the server saved that waits only
 * to be shown: `saved`), each once, in the order of their first one:
 * where a paused workspace's try goes, and whether its notice shows.
 */
export const channelsWaitingIn = (
  queue: ReadonlyArray<UnsentMessage>,
  accountId: string,
  workspaceId: string,
  saved: ReadonlySet<string>,
): ReadonlyArray<ChannelKey> =>
  channelsWaiting(
    queue.filter(
      (entry) =>
        entry.accountId === accountId &&
        entry.workspaceId === workspaceId &&
        !saved.has(entry.clientMessageId),
    ),
  );

/**
 * How recent, in milliseconds, a success of another call with the
 * account's session must be to show that the server answers it: an
 * unexpected answer to a send then counts against the message
 * ({@link unexpectedAnswerCounts}), and the account does not count as
 * offline. Long enough to cover a few tries of one message
 * ({@link sendRetryPause}); short enough that an outage that starts a
 * while after the last success leaves messages waiting.
 */
export const recentSuccessWindow = 2 * 60_000;

/**
 * Whether a call with the account's current session succeeded within
 * {@link recentSuccessWindow} of `now` (both the clock's milliseconds;
 * `lastSuccessAt` is `undefined` when none did).
 */
export const succeededRecently = (lastSuccessAt: number | undefined, now: number) =>
  lastSuccessAt !== undefined && now - lastSuccessAt <= recentSuccessWindow;

/**
 * Whether an answer the app does not expect (a 500, say) to a message's
 * send counts against the message: only as a sign that this message is
 * the problem, that is, while the server answers other calls. So it counts
 * when another call with the account's current session succeeded recently
 * (`recentSuccess`, see {@link succeededRecently}), or since the message's
 * previous unexpected answer (`successesNow`, how many calls of the
 * session have succeeded this run, is past `previous.successesThen`).
 * And it always counts for a send the person asked for with Try again
 * (`byPerson`): they wait for its answer. Otherwise the server fails
 * everything, as in an outage, and the message keeps waiting like when
 * the server is down. A failure that keeps messages waiting (no
 * connection, a 503) forgets `previous`, so the count starts again.
 */
export const unexpectedAnswerCounts = (evidence: {
  readonly byPerson: boolean;
  readonly recentSuccess: boolean;
  readonly previous: { readonly successesThen: number } | undefined;
  readonly successesNow: number;
}) =>
  evidence.byPerson ||
  evidence.recentSuccess ||
  (evidence.previous !== undefined && evidence.successesNow > evidence.previous.successesThen);

/**
 * Whether one more message of `key` fits in its account's `queue`: `null`
 * when it does, else which cap stops it and how many messages that cap
 * counts. Messages of a channel that is gone for the person do not count.
 */
export const queueFull = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
): QueueFullView | null => {
  const counted = queue.filter((entry) => !isGone(entry));
  if (counted.length >= maxUnsentPerAccount) {
    return { scope: "account", count: counted.length };
  }
  const inChannel = counted.filter((entry) => isSameChannel(entry, key)).length;
  return inChannel >= maxUnsentPerChannel ? { scope: "channel", count: inChannel } : null;
};

/**
 * What a failed send means for the message (see the top of this file):
 *
 * - `keep-waiting`: the server could not be reached, or said it is busy;
 *   try again later, for as long as it takes.
 * - `unexpected`: an answer the app does not expect; try again later, but
 *   it counts against the message, and enough of them make it "Not sent"
 *   or pause sending in its workspace ({@link maxUnexpectedAnswers}).
 * - `sign-in`: 401; the message waits for the account's fate.
 * - `refused`: the server will not save it as it is; `gone` names what the
 *   404 said is gone for the person, whose other waiting messages are
 *   refused with it.
 */
export type SendFailureOutcome =
  | { readonly kind: "keep-waiting" }
  | { readonly kind: "unexpected" }
  | { readonly kind: "sign-in" }
  | {
      readonly kind: "refused";
      readonly problem: UnsentProblem;
      readonly gone: "channel" | "workspace" | undefined;
    };

/**
 * Every `ServerApi.sendMessage` failure, classified: the one place that
 * decides, by the failure alone. A one-to-one whose other person left has
 * its own refusal (`ConversationPersonGone`); a `WorkspaceActionNotAllowed`
 * is a channel the person must join to post in; a reply whose parent the
 * server does not find has its own (`MessageNotFound`), which says
 * nothing of the channel or the workspace, and so does a reply to a
 * message that cannot have a thread (`ReplyNotAllowed`). A message whose
 * files are no longer the person's uploads ready to send there
 * (`FileNotFound`, `FileNotReady`: in practice removed by the server's
 * sweep of uploads never sent, a day after they started) is `files-gone`.
 */
export const classifySendFailure = (failure: SendMessageFailure): SendFailureOutcome => {
  if (failure instanceof ServerUnreachable) {
    // `unavailable` is a 502, 503, 504 or 429 (see `ServerApi.ts`): the
    // server, or what stands in front of it, says to come back later.
    return failure.reason === "unexpected-answer"
      ? { kind: "unexpected" }
      : { kind: "keep-waiting" };
  }
  if (failure instanceof NotSignedIn) {
    return { kind: "sign-in" };
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return { kind: "refused", problem: "not-in-channel", gone: undefined };
  }
  if (failure instanceof ChannelArchived) {
    return { kind: "refused", problem: "archived", gone: undefined };
  }
  // A channel synced with Slack: the person is in it, so nothing reloads.
  if (failure instanceof SlackAccountNeeded) {
    return { kind: "refused", problem: "slack-account", gone: undefined };
  }
  if (failure instanceof SlackTextTooLong) {
    return { kind: "refused", problem: "slack-too-long", gone: undefined };
  }
  if (failure instanceof ConversationPersonGone) {
    return { kind: "refused", problem: "person-left", gone: undefined };
  }
  if (failure instanceof MessageNotFound) {
    return { kind: "refused", problem: "thread-gone", gone: undefined };
  }
  if (failure instanceof ReplyNotAllowed) {
    return { kind: "refused", problem: "cannot-reply", gone: undefined };
  }
  if (failure instanceof FileNotFound || failure instanceof FileNotReady) {
    return { kind: "refused", problem: "files-gone", gone: undefined };
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return { kind: "refused", problem: "invalid", gone: undefined };
  }
  if (failure instanceof ChannelNotFound) {
    return { kind: "refused", problem: "gone", gone: "channel" };
  }
  if (failure instanceof WorkspaceNotFound) {
    return { kind: "refused", problem: "gone", gone: "workspace" };
  }
  // `RequestNotEncoded` (a bug in the app), and the failures the send
  // route never answers (`MemberNotFound`, `ChannelNameTaken`).
  return { kind: "refused", problem: "not-done", gone: undefined };
};

/**
 * The message of `key` to send next: its first `waiting` one, in the order
 * written, unless one of the channel's messages is being sent (`sending`
 * holds their ids). Messages not sent before it do not hold it up, nor do
 * messages the server saved that wait only to be shown (`saved`, still in
 * the queue until a load brings them), which are never sent again.
 */
export const nextToSend = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
  sending: ReadonlySet<string>,
  saved: ReadonlySet<string> = new Set(),
): UnsentMessage | undefined => {
  const ofChannel = queue.filter(
    (entry) => isSameChannel(entry, key) && !saved.has(entry.clientMessageId),
  );
  if (ofChannel.some((entry) => sending.has(entry.clientMessageId))) {
    return undefined;
  }
  return ofChannel.find((entry) => entry.status === "waiting");
};

/** The channels of `queue` with a waiting message, each once, in the order of their first one. */
export const channelsWaiting = (queue: ReadonlyArray<UnsentMessage>): ReadonlyArray<ChannelKey> => {
  const channels: Array<ChannelKey> = [];
  for (const entry of queue) {
    if (entry.status === "waiting" && !channels.some((key) => isSameChannel(key, entry))) {
      channels.push({
        accountId: entry.accountId,
        workspaceId: entry.workspaceId,
        channelId: entry.channelId,
      });
    }
  }
  return channels;
};

/**
 * The channel a try while offline sends from: the `turn`-th of `waiting`,
 * going round, so one channel whose message keeps failing cannot keep the
 * others from ever being tried.
 */
export const probeChannel = (
  waiting: ReadonlyArray<ChannelKey>,
  turn: number,
): ChannelKey | undefined => waiting[turn % Math.max(1, waiting.length)];

/**
 * How many messages of `queue` in `workspaceId`, or in the channel
 * `channelId` of it, are not gone yet: what a 404 to a send makes gone.
 */
export const notGoneCountIn = (
  queue: ReadonlyArray<UnsentMessage>,
  workspaceId: string,
  channelId?: string,
) =>
  queue.filter(
    (entry) =>
      entry.workspaceId === workspaceId &&
      (channelId === undefined || entry.channelId === channelId) &&
      !isGone(entry),
  ).length;

/** Why a message was not sent, for people, on its row. */
export const problemSentences: Readonly<Record<UnsentProblem, string>> = {
  "not-in-channel": "Join this channel to post in it.",
  archived: "This channel is archived. Unarchive it to post in it.",
  invalid: `A message needs 1 to ${formatCharacterCount(messageMaxLength)} characters, not only spaces, and mentions at most ${maxMentionedPeople} people.`,
  gone: "You were not in this channel when Zeke tried to send it.",
  "was-gone": "You were not in this channel when Zeke tried to send it.",
  "not-done": "Zeke could not send it.",
  "person-left": "This person is no longer in the workspace.",
  "thread-gone": "The message this replies to is not in this channel.",
  "cannot-reply": "This message can't be replied to.",
  "files-gone": "Its files are no longer on the server. Add them again in a new message.",
  "slack-account": `${slackAccountNeededRefusal}, then try again.`,
  "slack-too-long": slackTextTooLongMessage,
};

/** Why `entry` was not sent, on its row: as `problemSentences`, in a conversation's words. */
const problemSentenceFor = (entry: UnsentMessage) => {
  const problem = entry.problem ?? "not-done";
  if (
    (problem === "gone" || problem === "was-gone") &&
    isRememberedConversation(entry.channelName)
  ) {
    return "You could not reach this conversation when Zeke tried to send it.";
  }
  return problemSentences[problem];
};

/**
 * The one notice when a channel or workspace turned out to be gone while
 * sending: how many messages were not sent, and where. The window offers
 * the "Messages not sent" dialog beside it, which says why; the channels'
 * own notice stays quiet then (see `refuseAllIn` in `messagesSender.ts`). `name`
 * is the channel's or the workspace's name as the message kept it, if any
 * (a conversation's is its title after a mark: `placeOfRememberedName`).
 */
export const goneNotice = (count: number, gone: "channel" | "workspace", name: string) => {
  const channelPlace = placeOfRememberedName(name);
  const where =
    gone === "channel"
      ? channelPlace === undefined
        ? "a channel you are no longer in"
        : isRememberedConversation(name)
          ? `the conversation with ${channelPlace}`
          : channelPlace
      : name === ""
        ? "a workspace you are no longer in"
        : name;
  return `${messagesCount(count)} you wrote in ${where} ${count === 1 ? "was" : "were"} not sent.`;
};

/**
 * Whether the person may delete the queued message `entry`: one not sent,
 * always; one waiting, once a try of it failed (`failed` holds their ids)
 * and none is out for it now (`sending`), so a message the server keeps
 * failing need not hold up its channel. Never one being sent: the server
 * may save it all the same.
 */
export const canDeleteUnsent = (
  entry: UnsentMessage,
  sending: ReadonlySet<string>,
  failed: ReadonlySet<string>,
) =>
  entry.status === "not-sent" ||
  (failed.has(entry.clientMessageId) && !sending.has(entry.clientMessageId));

/**
 * Whether the person may send the queued message `entry` again (Try
 * again): one not sent, unless its files are no longer on the server
 * (`files-gone`): they are not kept here to upload again, so every try
 * would be refused again, and it offers Delete only.
 */
export const canTryAgainUnsent = (entry: UnsentMessage) =>
  entry.status === "not-sent" && entry.problem !== "files-gone";

/** A queued message's files as the window gets them: missing for none. */
const filesView = (entry: UnsentMessage) =>
  entry.files === undefined || entry.files.length === 0
    ? {}
    : {
        files: entry.files.map(fileViewOf),
      };

/** A queued reply's thread as the window gets it; `null` for a message of the channel. */
const replyView = (entry: UnsentMessage) =>
  entry.reply === null
    ? null
    : {
        parentMessageId: entry.reply.parentMessageId,
        parentExcerpt: entry.reply.parentExcerpt,
        parentExcerptCut: entry.reply.parentExcerptCut,
        alsoInChannel: entry.reply.alsoInChannel,
      };

/**
 * The rows of the channel `key`'s unsent messages, replies included, in
 * the order written, as the window gets them. A gone message is left out:
 * it shows only in "Messages not sent" ({@link goneRowsOf}), even while
 * its channel is on screen again only to be viewed. `failed` holds the
 * ids of the messages a try of which failed this run
 * ({@link canDeleteUnsent}). `messagesForView` splits them between the
 * main list ({@link showsInMainList}) and the threads.
 */
export const unsentRowsFor = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
  sending: ReadonlySet<string>,
  failed: ReadonlySet<string>,
  authorName: string,
): ReadonlyArray<UnsentMessageView> =>
  queue
    .filter((entry) => isSameChannel(entry, key) && !isGone(entry))
    .map((entry) => ({
      clientMessageId: entry.clientMessageId,
      text: entry.text,
      status:
        entry.status === "not-sent"
          ? "not-sent"
          : sending.has(entry.clientMessageId)
            ? "sending"
            : "waiting",
      problem: entry.status === "not-sent" ? problemSentenceFor(entry) : null,
      canDelete: canDeleteUnsent(entry, sending, failed),
      canTryAgain: canTryAgainUnsent(entry),
      authorName,
      reply: replyView(entry),
      ...filesView(entry),
    }));

/** Whether an unsent message's row shows in the main list: all but the plain replies. */
export const showsInMainList = (row: UnsentMessageView) =>
  row.reply === null || row.reply.alsoInChannel;

/** How many unsent replies each thread of `rows` holds, in the order of its first one. */
export const unsentRepliesCountsOf = (
  rows: ReadonlyArray<UnsentMessageView>,
): ReadonlyArray<UnsentRepliesCount> => {
  const counts = new Map<string, { parentMessageId: string; waiting: number; notSent: number }>();
  for (const row of rows) {
    if (row.reply === null) {
      continue;
    }
    const { parentMessageId } = row.reply;
    const count = counts.get(parentMessageId) ?? { parentMessageId, waiting: 0, notSent: 0 };
    if (row.status === "not-sent") {
      count.notSent += 1;
    } else {
      count.waiting += 1;
    }
    counts.set(parentMessageId, count);
  }
  return [...counts.values()];
};

/**
 * Whether the account of the channel on screen can send now (see
 * `SendQueueStatus`): `unconfirmed` while its sign-in is being checked,
 * `offline` while it cannot reach the server, `reading` while its file
 * may hold unsent messages this run could not read yet, else `idle`.
 */
export const sendQueueStatusOf = (account: {
  readonly offline: boolean;
  readonly unconfirmed: boolean;
  readonly queueUnread: boolean;
}): SendQueueStatus => {
  if (account.unconfirmed) {
    return "unconfirmed";
  }
  if (account.offline) {
    return "offline";
  }
  return account.queueUnread ? "reading" : "idle";
};

/** How many unsent messages each channel holds, for every account (see `UnsentCount`). */
export const unsentCountsOf = (queue: ReadonlyArray<UnsentMessage>): ReadonlyArray<UnsentCount> => {
  const counts: Array<{
    accountId: string;
    workspaceId: string;
    channelId: string;
    waiting: number;
    notSent: number;
    gone: number;
  }> = [];
  for (const entry of queue) {
    let count = counts.find((candidate) => isSameChannel(candidate, entry));
    if (count === undefined) {
      count = {
        accountId: entry.accountId,
        workspaceId: entry.workspaceId,
        channelId: entry.channelId,
        waiting: 0,
        notSent: 0,
        gone: 0,
      };
      counts.push(count);
    }
    if (entry.status === "not-sent") {
      count.notSent += 1;
      if (isGone(entry)) {
        count.gone += 1;
      }
    } else {
      count.waiting += 1;
    }
  }
  return counts;
};

/**
 * Whether `entry` is a message refused in a conversation out of the list
 * on screen (`list`, from `Channels.listOnScreen`), in practice hidden: no
 * channel on screen shows it, so "Messages not sent" does, with Try again
 * and Delete. Decided from the list on screen alone, which the cache
 * holds offline too. Only a conversation's (its kept name says so,
 * `isRememberedConversation`): a channel out of the list whose messages
 * are not gone is a public one the person may still view, where they
 * show, with Join (`not-in-channel`, see `withChannelList`). A waiting
 * one is left out: it is sent by itself, which brings its conversation
 * back.
 */
export const isNotSentOutOfList = (entry: UnsentMessage, list: ListOnScreen | undefined) =>
  list !== undefined &&
  entry.status === "not-sent" &&
  !isGone(entry) &&
  isRememberedConversation(entry.channelName) &&
  entry.accountId === list.accountId &&
  entry.workspaceId === list.workspaceId &&
  !list.channelIds.includes(entry.channelId);

/** Whether the "Messages not sent" dialog says why a message it lists was not sent, and offers Try again. */
export interface NotSentListing {
  readonly saysWhy: boolean;
  readonly canTryAgain: boolean;
}

/**
 * Whether the "Messages not sent" dialog lists `entry`, and how: the one
 * rule for what the dialog shows and what its Delete and Try again may
 * act on (`Messages.deleteGone`, `Messages.retryUnsent`). `undefined`
 * for a message only its channel shows. It lists:
 *
 * - a message whose channel or workspace is gone for the person
 *   (`isGone`), with Delete only;
 * - a message refused for a reason a try would meet again: a reply whose
 *   thread cannot be replied to (`thread-gone`, `cannot-reply`), whose
 *   panel may be nowhere on screen, as the main list never shows a plain
 *   reply; and a message whose files are no longer on the server
 *   (`files-gone`, {@link canTryAgainUnsent}). It says why, with Delete
 *   only, since sending it again would be refused again;
 * - a message refused in a conversation out of the list on screen
 *   ({@link isNotSentOutOfList}), which says why and may be tried again.
 */
export const notSentListingOf = (
  entry: UnsentMessage,
  list: ListOnScreen | undefined,
): NotSentListing | undefined => {
  if (isGone(entry)) {
    return { saysWhy: false, canTryAgain: false };
  }
  if (
    entry.status === "not-sent" &&
    (entry.problem === "thread-gone" ||
      entry.problem === "cannot-reply" ||
      entry.problem === "files-gone")
  ) {
    return { saysWhy: true, canTryAgain: false };
  }
  if (isNotSentOutOfList(entry, list)) {
    return { saysWhy: true, canTryAgain: true };
  }
  return undefined;
};

/**
 * The messages of the accounts `shown` names that the "Messages not sent"
 * dialog lists ({@link notSentListingOf}), in the order written.
 */
export const goneRowsOf = (
  queue: ReadonlyArray<UnsentMessage>,
  shown: ReadonlySet<string>,
  list: ListOnScreen | undefined,
): ReadonlyArray<GoneUnsentView> =>
  queue.flatMap((entry) => {
    const listing = notSentListingOf(entry, list);
    if (!shown.has(entry.accountId) || listing === undefined) {
      return [];
    }
    return [
      {
        accountId: entry.accountId,
        workspaceId: entry.workspaceId,
        workspaceName: entry.workspaceName,
        channelId: entry.channelId,
        channelName: entry.channelName,
        clientMessageId: entry.clientMessageId,
        text: entry.text,
        problem: listing.saysWhy ? problemSentenceFor(entry) : null,
        canTryAgain: listing.canTryAgain,
        reply: replyView(entry),
        ...filesView(entry),
      },
    ];
  });
