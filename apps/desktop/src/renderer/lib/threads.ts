import type { ChannelMessagesViewEncoded, LiveViewEncoded } from "@zeke/shared";
import { shortWhen } from "./messageGroups.ts";

/**
 * What the window says about threads, as pure functions: the line under a
 * message with replies, the start of the message a reply answers, and who
 * is typing in one thread.
 */

/** "1 reply", "3 replies". */
export function repliesCount(count: number): string {
  return count === 1 ? "1 reply" : `${count} replies`;
}

/**
 * The start of the message a reply answers, as one line of plain text:
 * whitespace collapsed, and "…" at the end when the parent's text is
 * longer than the excerpt (`parentExcerptCut`, which the server and the
 * main process decide). Someone else wrote it: it is drawn as text, never
 * as Markdown or HTML.
 */
export function threadExcerpt(reply: {
  readonly parentExcerpt: string;
  readonly parentExcerptCut: boolean;
}): string {
  const collapsed = reply.parentExcerpt.replaceAll(/\s+/g, " ").trim();
  return reply.parentExcerptCut && collapsed !== "" ? `${collapsed}…` : collapsed;
}

/**
 * `words` followed by the start of the message a reply answers, as
 * {@link threadExcerpt} gives it: "replied to a thread: Shall we ship…",
 * or `words` alone when there is no excerpt (the message was not on this
 * computer when the reply was written).
 */
export function withExcerpt(words: string, excerpt: string): string {
  return excerpt === "" ? words : `${words}: ${excerpt}`;
}

/** What the line under a message with replies, or with unsent replies, says. */
export interface ThreadLineWords {
  /** "3 replies", or `null` before the first reply is saved. */
  readonly replies: string | null;
  /** "Last reply 14:05", `null` exactly when `replies` is. */
  readonly lastReply: string | null;
  /** "1 reply waiting to send", or `null`. */
  readonly waiting: string | null;
  /** "1 reply not sent", or `null`. */
  readonly notSent: string | null;
}

/**
 * The words of the line under a message: its saved replies with the time
 * of the last one (`shortWhen`, so one on another day reads "Last reply
 * yesterday at 14:05" or "Last reply 23 Nov"), and the person's replies
 * there that the server has not saved yet. `null` when there is nothing
 * to say, and no line.
 */
export function threadLineWords(
  thread: {
    readonly replyCount: number;
    readonly lastReplyAt: string | null;
    readonly waiting: number;
    readonly notSent: number;
  },
  now: Date = new Date(),
): ThreadLineWords | null {
  const hasReplies = thread.replyCount > 0 && thread.lastReplyAt !== null;
  const replies = hasReplies ? repliesCount(thread.replyCount) : null;
  const lastReply =
    hasReplies && thread.lastReplyAt !== null
      ? `Last reply ${shortWhen(thread.lastReplyAt, now)}`
      : null;
  const waiting = thread.waiting > 0 ? `${repliesCount(thread.waiting)} waiting to send` : null;
  const notSent = thread.notSent > 0 ? `${repliesCount(thread.notSent)} not sent` : null;
  return replies === null && waiting === null && notSent === null
    ? null
    : { replies, lastReply, waiting, notSent };
}

/** The person's unsent replies of each thread of the channel, by the thread's message. */
export function unsentRepliesByThread(
  counts: ChannelMessagesViewEncoded["unsentReplies"],
): ReadonlyMap<string, { readonly waiting: number; readonly notSent: number }> {
  return new Map(counts.map((count) => [count.parentMessageId, count]));
}

/**
 * Who is typing in the thread of `parentMessageId`, in the order they
 * started; none for any other thread, whatever it names.
 */
export function threadTypers(
  typing: NonNullable<NonNullable<LiveViewEncoded["workspace"]>["typing"]>,
  parentMessageId: string,
): ReadonlyArray<string> {
  return typing.threads.find((entry) => entry.parentMessageId === parentMessageId)?.userIds ?? [];
}
