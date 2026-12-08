import type { ChannelMessagesViewEncoded, MessagesViewEncoded, QueueFullView } from "@zeke/shared";
import { messagesCount } from "@zeke/shared/unsentMessages";

/**
 * What the window says about the send queue (the messages the main
 * process has not sent yet), as pure functions: the quiet line under the
 * text box, the counts that warnings before signing out or leaving use,
 * and the line at a cap of the queue.
 */

/**
 * The quiet line under the text box about the send queue, or `null` when
 * there is nothing to say: no line, rather than a line that says all is
 * well. A message being sent normally says nothing here; its row says
 * "Sending…".
 *
 * - `not-saved`: the messages could not be written on this computer yet
 *   (a full disk): quitting would lose them. Said first, since it is the
 *   one that can lose the person's writing. While Zeke has not read the
 *   unsent messages on this computer either (`reading`: the file is busy,
 *   or the cache folder cannot be used), nothing sends, so the line says
 *   that messages wait rather than that they will send.
 * - `offline`, `unconfirmed` or `reading`: messages wait, here or in the
 *   account's other channels, for the connection, for the sign-in to be
 *   confirmed, or for Zeke to read the older unsent messages on this
 *   computer. While it says the app is offline it stands in for the
 *   list's "some may be missing" line (see `channel-page.tsx`), so the
 *   page never says the same thing twice.
 */
export interface SendQueueLine {
  readonly kind: "not-saved" | "offline" | "unconfirmed" | "reading";
  readonly text: string;
}

export function sendQueueLine(
  channel: ChannelMessagesViewEncoded | undefined,
  counts: MessagesViewEncoded["unsentCounts"] | undefined,
): SendQueueLine | null {
  if (channel === undefined) {
    return null;
  }
  // Replies count too, each once, from its thread's count: the main
  // list's unsent rows also hold those sent with "Also send to".
  const here =
    channel.unsent.filter((row) => row.reply === null && row.status !== "not-sent").length +
    channel.unsentReplies.reduce((total, count) => total + count.waiting, 0);
  if (!channel.savedOnComputer && channel.sendQueueStatus === "reading") {
    return {
      kind: "not-saved",
      text: "Zeke cannot read or save unsent messages on this computer right now, so messages wait until it can. Keep Zeke open.",
    };
  }
  if (!channel.savedOnComputer) {
    return {
      kind: "not-saved",
      text: "Zeke could not save your unsent messages on this computer yet. Keep Zeke open until they send.",
    };
  }
  if (channel.sendQueueStatus === "idle") {
    return null;
  }
  const elsewhere = (counts ?? [])
    .filter(
      (count) =>
        count.accountId === channel.accountId &&
        !(count.workspaceId === channel.workspaceId && count.channelId === channel.channelId),
    )
    .reduce((total, count) => total + count.waiting, 0);
  const why = {
    offline: "You are offline.",
    unconfirmed: "Zeke is checking your sign-in.",
    reading: "Zeke is reading your unsent messages.",
  }[channel.sendQueueStatus];
  let waiting: string;
  if (here > 0 && elsewhere > 0) {
    const there = elsewhere === 1 ? "1 in another channel" : `${elsewhere} in other channels`;
    waiting = `${messagesCount(here)} here and ${there} are waiting to send.`;
  } else if (here > 0) {
    waiting = `${messagesCount(here)} ${here === 1 ? "is" : "are"} waiting to send.`;
  } else if (elsewhere > 0) {
    waiting =
      elsewhere === 1
        ? "1 message in another channel is waiting to send."
        : `${elsewhere} messages in other channels are waiting to send.`;
  } else {
    return null;
  }
  return { kind: channel.sendQueueStatus, text: `${why} ${waiting}` };
}

/**
 * How many unsent messages (waiting or not sent) the counts hold for an
 * account, or one workspace of it, or one channel: what signing out or
 * leaving would delete.
 */
export function unsentCountOf(
  counts: MessagesViewEncoded["unsentCounts"] | undefined,
  accountId: string,
  workspaceId?: string,
  channelId?: string,
): number {
  return (counts ?? [])
    .filter(
      (count) =>
        count.accountId === accountId &&
        (workspaceId === undefined || count.workspaceId === workspaceId) &&
        (channelId === undefined || count.channelId === channelId),
    )
    .reduce((total, count) => total + count.waiting + count.notSent, 0);
}

/**
 * How many messages of the account wait to be sent (not those refused):
 * what goes by itself once the account signs in again.
 */
export function waitingCountOf(
  counts: MessagesViewEncoded["unsentCounts"] | undefined,
  accountId: string,
): number {
  return (counts ?? [])
    .filter((count) => count.accountId === accountId)
    .reduce((total, count) => total + count.waiting, 0);
}

/** Whether signing out or removing `accountId` must ask first (unsent or unchecked messages). */
export function needsSignOutConfirm(
  view: MessagesViewEncoded | undefined,
  accountId: string,
): boolean {
  return (
    unsentCountOf(view?.unsentCounts, accountId) > 0 ||
    (view?.uncheckedAccounts.includes(accountId) ?? false)
  );
}

/** The sentence a warning shows before an action that deletes `count` unsent messages. */
export function unsentWarning(count: number, action: string): string {
  return `${messagesCount(count)} ${count === 1 ? "has" : "have"} not been sent. ${action} deletes ${count === 1 ? "it" : "them"}.`;
}

/**
 * The sentence a warning shows before an action that deletes an account's
 * unsent messages when Zeke could not read them from this computer (the
 * view's `uncheckedAccounts`): it cannot say how many there are, or that
 * there are none.
 */
export function uncheckedUnsentWarning(action: string): string {
  return `Zeke could not check for unsent messages. ${action} deletes any there are.`;
}

/**
 * The warning before leaving a channel or a workspace, which deletes the
 * `unsent` messages written there, or `null` when there is nothing to
 * warn of. When Zeke could not read the account's unsent messages
 * (`unchecked`), the count says nothing, so the warning says that instead.
 */
export function leaveUnsentWarning(unsent: number, unchecked: boolean): string | null {
  if (unchecked) {
    return uncheckedUnsentWarning("Leaving");
  }
  return unsent > 0 ? unsentWarning(unsent, "Leaving") : null;
}

/**
 * The line under the text box at a cap of the queue: why Send is off. A
 * conversation's cap is its channel's, said as "this conversation".
 */
export function queueFullLine(cap: QueueFullView, inConversation = false): string {
  return cap.scope === "channel"
    ? `${cap.count} messages in this ${inConversation ? "conversation" : "channel"} have not been sent yet. Wait for them to send, or delete some that were not sent.`
    : `${cap.count} of your messages have not been sent yet. Wait for them to send, or delete some that were not sent.`;
}
