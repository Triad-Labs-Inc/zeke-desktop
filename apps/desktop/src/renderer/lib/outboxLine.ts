import type { ChannelMessagesViewEncoded, MessagesViewEncoded } from "@zeke/shared";

/**
 * The quiet line by the text box about sending, as a pure function: what
 * waits, and why. It counts the channel on screen ("here"), and the
 * account's other channels, whose messages wait for the same connection.
 * `null` when there is nothing to say: no line, rather than a line that
 * says all is well.
 *
 * While it says the app is offline it stands in for the list's "some may
 * be missing" line (see `channel-page.tsx`), so the page never says the
 * same thing twice.
 */
export function outboxLine(
  channel: ChannelMessagesViewEncoded | undefined,
  counts: MessagesViewEncoded["unsentCounts"] | undefined,
): string | null {
  if (channel === undefined) {
    return null;
  }
  const here = channel.unsent.filter((row) => row.status !== "not-sent").length;
  if (channel.outbox === "sending") {
    return `Sending ${messagesCount(here)}…`;
  }
  if (channel.outbox !== "offline") {
    return null;
  }
  const elsewhere = (counts ?? [])
    .filter(
      (count) =>
        count.accountId === channel.accountId &&
        !(count.workspaceId === channel.workspaceId && count.channelId === channel.channelId),
    )
    .reduce((total, count) => total + count.waiting, 0);
  if (here > 0 && elsewhere > 0) {
    return `You are offline. ${messagesCount(here)} here and ${elsewhere} in other channels are waiting to send.`;
  }
  if (here > 0) {
    return `You are offline. ${messagesCount(here)} ${here === 1 ? "is" : "are"} waiting to send.`;
  }
  if (elsewhere > 0) {
    return elsewhere === 1
      ? "You are offline. 1 message in another channel is waiting to send."
      : `You are offline. ${elsewhere} messages in other channels are waiting to send.`;
  }
  return null;
}

/** "1 message", "2 messages". */
export function messagesCount(count: number): string {
  return count === 1 ? "1 message" : `${count} messages`;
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

/** The sentence a warning shows before an action that deletes `count` unsent messages. */
export function unsentWarning(count: number, action: string): string {
  return `${messagesCount(count)} ${count === 1 ? "has" : "have"} not been sent. ${action} deletes ${count === 1 ? "it" : "them"}.`;
}
