import {
  type Message,
  MessageView,
  type MessageViewEncoded,
  ThreadSummaryView,
  type ThreadSummary,
} from "@zeke/shared";
import { Schema } from "effect";

/**
 * Messages as the window gets them, built once when they enter the state
 * (`addMessages` in `messageLists.ts`, `addThreadPage` in
 * `threadLists.ts`), so telling the window after a change copies nothing;
 * and the two ways a list of them changes: merged with newer ones, and
 * given a thread's newer summary.
 *
 * A message never changes once saved, except its thread's summary (the
 * reply count and last reply on a parent). Of two summaries of one
 * thread, the one with the larger `lastReplySequence` is the newer, so a
 * late answer never puts back an older count.
 */

const encodeMessageView = Schema.encodeSync(MessageView);
const encodeSummary = Schema.encodeSync(ThreadSummaryView);

/** A thread's summary as the window gets it. */
const toSummaryView = (summary: ThreadSummary) =>
  encodeSummary({
    replyCount: summary.replyCount,
    lastReplyAt: summary.lastReplyAt,
    lastReplySequence: summary.lastReplySequence,
  });

type SummaryViewEncoded = ReturnType<typeof toSummaryView>;

/**
 * A message as the window gets it, from the account `accountId`'s point of
 * view. The author's picture is left out: the window cannot load it.
 */
export const toMessageView = (message: Message, accountId: string): MessageViewEncoded =>
  encodeMessageView({
    id: message.id,
    sequence: message.sequence,
    author:
      message.author === null ? null : { userId: message.author.userId, name: message.author.name },
    isOwn: message.author?.userId === accountId,
    text: message.text,
    sentAt: message.createdAt,
    event:
      message.event === null
        ? null
        : {
            people: message.event.people.map((person) => ({
              userId: person.userId,
              name: person.name,
            })),
            sharedHistory: message.event.sharedHistory,
          },
    thread: message.thread,
    reply:
      message.reply === null
        ? null
        : {
            parentMessageId: message.reply.parentMessageId,
            parentSequence: message.reply.parentSequence,
            parentExcerpt: message.reply.parentExcerpt,
            alsoInChannel: message.reply.alsoInChannel,
          },
  });

/** Whether `incoming` is a newer summary of a thread than `known` (see the top of this file). */
const isNewerSummary = (incoming: SummaryViewEncoded | null, known: SummaryViewEncoded | null) =>
  incoming !== null && (known === null || incoming.lastReplySequence > known.lastReplySequence);

/** The newest summary of each thread that `messages` tell of, by its parent's id. */
export type ThreadSummaries = ReadonlyMap<string, SummaryViewEncoded>;

/**
 * The newest summary of each thread `messages` tell of: a parent's own,
 * and the one every reply carries of its parent.
 */
export const summariesIn = (messages: ReadonlyArray<Message>): ThreadSummaries => {
  const summaries = new Map<string, SummaryViewEncoded>();
  const note = (parentId: string, summary: ThreadSummary) => {
    const view = toSummaryView(summary);
    if (isNewerSummary(view, summaries.get(parentId) ?? null)) {
      summaries.set(parentId, view);
    }
  };
  for (const message of messages) {
    if (message.thread !== null) {
      note(message.id, message.thread);
    }
    if (message.reply !== null) {
      note(message.reply.parentMessageId, message.reply.thread);
    }
  }
  return summaries;
};

/** `message` with the summary `summaries` hold for it, when that is newer; else `message` itself. */
export const withNewerSummary = (
  message: MessageViewEncoded,
  summaries: ThreadSummaries,
): MessageViewEncoded => {
  const summary = summaries.get(message.id) ?? null;
  return isNewerSummary(summary, message.thread) ? { ...message, thread: summary } : message;
};

/**
 * `messages` with the newer summaries of `summaries`, in one pass; the
 * very same list when none is newer, so an unchanged list is not copied.
 */
export const withNewerSummaries = (
  messages: ReadonlyArray<MessageViewEncoded>,
  summaries: ThreadSummaries,
): ReadonlyArray<MessageViewEncoded> => {
  if (summaries.size === 0) {
    return messages;
  }
  let changed = false;
  const next = messages.map((message) => {
    const updated = withNewerSummary(message, summaries);
    changed ||= updated !== message;
    return updated;
  });
  return changed ? next : messages;
};

/**
 * Two lists ordered by sequence merged into one, each sequence once. For a
 * sequence in both, the one already loaded is kept: a message never
 * changes once saved, and its summary is brought up to date apart
 * ({@link withNewerSummaries}).
 */
export const mergeBySequence = (
  loaded: ReadonlyArray<MessageViewEncoded>,
  incoming: ReadonlyArray<MessageViewEncoded>,
): ReadonlyArray<MessageViewEncoded> => {
  const loadedFirst = loaded[0]?.sequence ?? 0;
  const loadedLast = loaded.at(-1)?.sequence ?? 0;
  const incomingFirst = incoming[0]?.sequence ?? 0;
  const incomingLast = incoming.at(-1)?.sequence ?? 0;
  // The common cases, without walking the whole list: a page that only
  // adds newer messages, or only older ones.
  if (incoming.length === 0) {
    return loaded;
  }
  if (incomingFirst > loadedLast) {
    return [...loaded, ...incoming];
  }
  if (incomingLast < loadedFirst) {
    return [...incoming, ...loaded];
  }
  const merged: Array<MessageViewEncoded> = [];
  let left = 0;
  let right = 0;
  for (;;) {
    const fromLoaded = loaded[left];
    const fromIncoming = incoming[right];
    if (fromLoaded === undefined) {
      return [...merged, ...incoming.slice(right)];
    }
    if (fromIncoming === undefined) {
      return [...merged, ...loaded.slice(left)];
    }
    if (fromLoaded.sequence <= fromIncoming.sequence) {
      merged.push(fromLoaded);
      left += 1;
      if (fromLoaded.sequence === fromIncoming.sequence) {
        right += 1;
      }
    } else {
      merged.push(fromIncoming);
      right += 1;
    }
  }
};
