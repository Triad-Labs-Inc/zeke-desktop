import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import type { FollowedThread } from "./useFollowedThreads.ts";
import { threadExcerpt } from "./threads.ts";

/**
 * What the Threads view says about a followed thread, as pure functions:
 * where it is, who wrote its message and what it says, and its latest
 * reply.
 */

/** Where a thread is: a channel, by name, or a conversation, by its title. */
export type ThreadPlace =
  | {
      readonly kind: "channel";
      readonly name: string;
      readonly visibility: FollowedThread["channelVisibility"];
    }
  | { readonly kind: "conversation"; readonly title: string };

/** What says where a thread or an Inbox item is (`placeFields` on the server). */
export type PlaceFields = Pick<
  FollowedThread,
  "channelKind" | "channelName" | "channelVisibility" | "people" | "slackPeople"
>;

export function threadPlaceOf(thread: PlaceFields, viewerId: string): ThreadPlace {
  return thread.channelKind === "channel" && thread.channelName !== null
    ? { kind: "channel", name: thread.channelName, visibility: thread.channelVisibility }
    : { kind: "conversation", title: conversationTitleOf(thread, viewerId) };
}

/** "1 file", "3 files". */
export const filesWords = (count: number) => (count === 1 ? "1 file" : `${count} files`);

/** A message's name for its writer: "You", their name, or "Deleted account". */
export function writerOf(
  author: { readonly userId: string; readonly name: string } | null,
  slackAuthor: { readonly name: string } | null,
  viewerId: string,
): string {
  if (author !== null) {
    return author.userId === viewerId ? "You" : author.name;
  }
  return slackAuthor?.name ?? "Deleted account";
}

/**
 * What a message says on a card: the start of its text, or, sent with
 * files only, how many ("2 files"), read grey.
 */
export function messageLine(
  excerpt: { readonly parentExcerpt: string; readonly parentExcerptCut: boolean },
  fileCount: number,
): { readonly text: string; readonly quiet: boolean } {
  const text = threadExcerpt(excerpt);
  if (text !== "") {
    return { text, quiet: false };
  }
  return fileCount > 0
    ? { text: filesWords(fileCount), quiet: true }
    : { text: "Message", quiet: true };
}

/** The thread's message on its card: who wrote it, and what it says. */
export function threadParentLine(
  thread: Pick<
    FollowedThread,
    "parentAuthor" | "parentSlackAuthor" | "parentExcerpt" | "parentExcerptCut" | "parentFileCount"
  >,
  viewerId: string,
) {
  return {
    writer: writerOf(thread.parentAuthor, thread.parentSlackAuthor, viewerId),
    ...messageLine(thread, thread.parentFileCount),
  };
}

/** The thread's latest reply on its card, or `null` when none shows. */
export function threadLatestReplyLine(
  thread: Pick<FollowedThread, "latestReply">,
  viewerId: string,
) {
  const reply = thread.latestReply;
  if (reply === null) {
    return null;
  }
  return {
    writer: writerOf(reply.author, reply.slackAuthor, viewerId),
    ...messageLine(
      { parentExcerpt: reply.excerpt, parentExcerptCut: reply.excerptCut },
      reply.fileCount,
    ),
  };
}

/** Whether `thread` is the one picked, by its channel and its message. */
export const isThreadPicked = (
  thread: { readonly channelId: string; readonly parentMessageId: string },
  picked: { readonly channelId: string; readonly parentMessageId: string } | null,
): boolean =>
  picked !== null &&
  picked.channelId === thread.channelId &&
  picked.parentMessageId === thread.parentMessageId;
