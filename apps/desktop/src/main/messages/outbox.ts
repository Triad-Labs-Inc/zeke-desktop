import {
  ChannelNotFound,
  formatCharacterCount,
  InvalidWorkspaceRequest,
  messageMaxLength,
  NotSignedIn,
  type OutboxStatus,
  type UnsentCount,
  type UnsentMessageView,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { maxUnsentPerAccount, maxUnsentPerChannel } from "@zeke/shared/unsentMessages";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import type { UnsentMessage, UnsentProblem } from "../cache/unsentMessages.ts";
import { type ChannelsCallFailure, ServerUnreachable } from "../ServerApi.ts";

/**
 * The rules of sending what the person writes, as pure functions.
 * `Messages` runs them; the queue itself is kept by the local cache
 * (`cache/unsentMessages.ts`), on the disk, so it survives quitting.
 *
 * - A message the person sends joins the end of its account's queue at
 *   once, `waiting`, with a `clientMessageId` the main process makes, and
 *   shows in the list after the loaded messages. The window never gives an
 *   id. The main process owns its text from then until the server saves
 *   it, and never logs it.
 * - Each channel sends its waiting messages in the order written, one at a
 *   time: the next only once the one before is saved or refused
 *   ({@link nextToSend}). Channels do not wait for each other.
 * - Every send carries the message's own `clientMessageId`, so the server
 *   saves it at most once: a send whose answer was lost, or that the app
 *   quit during, goes again with the same id and the server answers the
 *   message it saved. Once saved, it leaves the queue and enters the list
 *   through `addMessages`, at the place the server gave it, after what
 *   others wrote meanwhile.
 * - Every failure is classified in one place ({@link classifySendFailure}):
 *   no connection, a timeout, a 503 or any other unexpected answer keeps
 *   the message waiting; a 401 keeps it waiting too, and hands the token to
 *   `Accounts`; a refusal (403, 400, 404) marks it `not-sent`, with Retry
 *   and Delete, and the messages after it still go.
 * - After a failure that keeps messages waiting, the account counts as
 *   offline: one timer per account tries again after a pause that grows
 *   ({@link sendRetryPause}), and a try while offline sends one message of
 *   one channel first (a probe), not one per channel. Whatever shows the
 *   server is reachable again (a send or a load that got an answer, the
 *   live connection opening or passing a check) sends the rest at once,
 *   and so does the window's focus or Try again.
 * - The queue has caps ({@link maxUnsentPerChannel},
 *   {@link maxUnsentPerAccount}), so the memory it holds stays bounded
 *   however long the computer is offline; the text box says so at a cap.
 */

// The caps live in `@zeke/shared/unsentMessages`, where the window reads
// them too: the text box stops sending at a cap and says why. With at most
// `maxUnsentPerAccount` texts of up to `messageMaxLength` per account, the
// queue held in memory stays at a few megabytes.

/** The first pause, in milliseconds, before trying again after a failure that keeps messages waiting. */
export const firstSendRetryPause = 2_000;

/** The longest pause, in milliseconds: the pause doubles after each failed try up to this. */
export const longestSendRetryPause = 60_000;

/** The pause before try number `failures + 1`, after `failures` failed tries in a row (at least 1). */
export const sendRetryPause = (failures: number) =>
  Math.min(firstSendRetryPause * 2 ** Math.max(0, failures - 1), longestSendRetryPause);

/** Why a message cannot join the queue now, if it cannot. */
export type QueueFull = "channel" | "account";

/** Whether one more message of `key` fits in its account's `queue`. */
export const queueFull = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
): QueueFull | undefined => {
  if (queue.length >= maxUnsentPerAccount) {
    return "account";
  }
  return queue.filter((entry) => isSameChannel(entry, key)).length >= maxUnsentPerChannel
    ? "channel"
    : undefined;
};

/**
 * What a failed send means for the message (see the top of this file):
 *
 * - `keep-waiting`: the server did not answer usefully; try again later.
 * - `sign-in`: 401; the message waits for the account's fate.
 * - `refused`: the server will not save it as it is; `gone` names what the
 *   404 said is gone for the person, whose other waiting messages are
 *   refused with it.
 */
export type SendFailureOutcome =
  | { readonly kind: "keep-waiting" }
  | { readonly kind: "sign-in" }
  | {
      readonly kind: "refused";
      readonly problem: UnsentProblem;
      readonly gone: "channel" | "workspace" | undefined;
    };

/** Every `ServerApi.sendMessage` failure, classified: the one place that decides. */
export const classifySendFailure = (failure: ChannelsCallFailure): SendFailureOutcome => {
  if (failure instanceof ServerUnreachable) {
    // No connection, a timeout, a 503, or an answer the app did not expect
    // (a 500, a proxy's page): none says the message was refused.
    return { kind: "keep-waiting" };
  }
  if (failure instanceof NotSignedIn) {
    return { kind: "sign-in" };
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return { kind: "refused", problem: "not-in-channel", gone: undefined };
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
 * holds their ids). Messages refused before it do not hold it up.
 */
export const nextToSend = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
  sending: ReadonlySet<string>,
): UnsentMessage | undefined => {
  const ofChannel = queue.filter((entry) => isSameChannel(entry, key));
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

/** The waiting messages of `queue` in `workspaceId`, or in the channel `channelId` of it. */
export const waitingIn = (
  queue: ReadonlyArray<UnsentMessage>,
  workspaceId: string,
  channelId?: string,
) =>
  queue.filter(
    (entry) =>
      entry.status === "waiting" &&
      entry.workspaceId === workspaceId &&
      (channelId === undefined || entry.channelId === channelId),
  );

/** Why a message was not sent, for people, on its row. */
export const problemSentences: Readonly<Record<UnsentProblem, string>> = {
  "not-in-channel": "Join this channel to post in it.",
  invalid: `A message needs 1 to ${formatCharacterCount(messageMaxLength)} characters, and not only spaces.`,
  gone: "You were not in this channel when Zeke tried to send it.",
  "not-done": "Zeke could not send it.",
};

/**
 * The quiet notice when a channel or workspace turned out to be gone while
 * sending: how many messages were kept as not sent. The channels' own
 * notice ("You are no longer in …") says which.
 */
export const goneNotice = (count: number, gone: "channel" | "workspace") =>
  `${count === 1 ? "1 message" : `${count} messages`} could not be sent because you are no longer in that ${gone}.`;

/** The rows of the channel `key`'s unsent messages, in the order written, as the window gets them. */
export const unsentRowsFor = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
  sending: ReadonlySet<string>,
  authorName: string,
): ReadonlyArray<UnsentMessageView> =>
  queue
    .filter((entry) => isSameChannel(entry, key))
    .map((entry) => ({
      clientMessageId: entry.clientMessageId,
      text: entry.text,
      status:
        entry.status === "not-sent"
          ? "not-sent"
          : sending.has(entry.clientMessageId)
            ? "sending"
            : "waiting",
      problem: entry.status === "not-sent" ? problemSentences[entry.problem ?? "not-done"] : null,
      authorName,
    }));

/**
 * Where sending stands for the channel `key` (see `OutboxStatus`):
 * `offline` while its account cannot reach the server (`accountOffline`),
 * `sending` while one of its messages is out, else `idle`.
 */
export const outboxStatusOf = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
  sending: ReadonlySet<string>,
  accountOffline: boolean,
): OutboxStatus => {
  if (accountOffline) {
    return "offline";
  }
  return queue.some((entry) => isSameChannel(entry, key) && sending.has(entry.clientMessageId))
    ? "sending"
    : "idle";
};

/** How many unsent messages each channel holds, for every account (see `UnsentCount`). */
export const unsentCountsOf = (queue: ReadonlyArray<UnsentMessage>): ReadonlyArray<UnsentCount> => {
  const counts: Array<{
    accountId: string;
    workspaceId: string;
    channelId: string;
    waiting: number;
    notSent: number;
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
      };
      counts.push(count);
    }
    if (entry.status === "not-sent") {
      count.notSent += 1;
    } else {
      count.waiting += 1;
    }
  }
  return counts;
};
