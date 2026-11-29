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
            parentExcerptCut: message.reply.parentExcerptCut,
            alsoInChannel: message.reply.alsoInChannel,
          },
    mentions:
      message.mentions === null
        ? null
        : {
            people: message.mentions.people.map((person) => ({
              userId: person.userId,
              name: person.name,
            })),
            channel: message.mentions.channel,
            here: message.mentions.here,
          },
    mentionsReader: message.mentionsReader,
  });

/** Whether `incoming` is a newer summary of a thread than `known` (see the top of this file). */
const isNewerSummary = (incoming: SummaryViewEncoded | null, known: SummaryViewEncoded | null) =>
  incoming !== null && (known === null || incoming.lastReplySequence > known.lastReplySequence);

/** A thread's newest summary that some messages tell of, with where its parent is. */
interface ToldSummary {
  readonly parentSequence: number;
  readonly summary: SummaryViewEncoded;
}

/** The newest summary of each thread that some messages tell of, by its parent's id. */
export type ThreadSummaries = ReadonlyMap<string, ToldSummary>;

/**
 * The newest summary of each thread `messages` tell of: a parent's own,
 * and the one every reply carries of its parent.
 */
export const summariesIn = (messages: ReadonlyArray<Message>): ThreadSummaries => {
  const summaries = new Map<string, ToldSummary>();
  const note = (parentId: string, parentSequence: number, summary: ThreadSummary) => {
    const view = toSummaryView(summary);
    if (isNewerSummary(view, summaries.get(parentId)?.summary ?? null)) {
      summaries.set(parentId, { parentSequence, summary: view });
    }
  };
  for (const message of messages) {
    if (message.thread !== null) {
      note(message.id, message.sequence, message.thread);
    }
    if (message.reply !== null) {
      note(message.reply.parentMessageId, message.reply.parentSequence, message.reply.thread);
    }
  }
  return summaries;
};

/** `message` with the summary `summaries` hold for it, when that is newer; else `message` itself. */
export const withNewerSummary = (
  message: MessageViewEncoded,
  summaries: ThreadSummaries,
): MessageViewEncoded => {
  const summary = summaries.get(message.id)?.summary ?? null;
  return isNewerSummary(summary, message.thread) ? { ...message, thread: summary } : message;
};

/** The index of the message at `sequence` in `messages`, ordered by sequence; -1 when none is. */
const indexOfSequence = (messages: ReadonlyArray<MessageViewEncoded>, sequence: number) => {
  let low = 0;
  let high = messages.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const found = messages[middle]?.sequence ?? sequence;
    if (found === sequence) {
      return middle;
    }
    if (found < sequence) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return -1;
};

/**
 * `messages`, ordered by sequence, with the newer summaries of `summaries`:
 * each parent is found by its sequence, so the work grows with the
 * summaries, not with the list. The very same list when none is newer.
 */
export const withNewerSummaries = (
  messages: ReadonlyArray<MessageViewEncoded>,
  summaries: ThreadSummaries,
): ReadonlyArray<MessageViewEncoded> => {
  let next: Array<MessageViewEncoded> | undefined;
  for (const [parentId, { parentSequence, summary }] of summaries) {
    const index = indexOfSequence(messages, parentSequence);
    const parent = messages[index];
    if (parent?.id === parentId && isNewerSummary(summary, parent.thread)) {
      next ??= [...messages];
      next[index] = { ...parent, thread: summary };
    }
  }
  return next ?? messages;
};

/**
 * `incoming`, ordered by sequence and about to replace `known`, with the
 * newer summary of each message `known` holds too: `incoming` may have
 * been read before that summary. Each is looked up by its sequence, so
 * the work grows with `incoming`, a page, not with `known`.
 */
export const withSummariesKeptFrom = (
  incoming: ReadonlyArray<MessageViewEncoded>,
  known: ReadonlyArray<MessageViewEncoded>,
): ReadonlyArray<MessageViewEncoded> => {
  let next: Array<MessageViewEncoded> | undefined;
  incoming.forEach((message, index) => {
    const kept = known[indexOfSequence(known, message.sequence)];
    if (kept?.id === message.id && isNewerSummary(kept.thread, message.thread)) {
      next ??= [...incoming];
      next[index] = { ...message, thread: kept.thread };
    }
  });
  return next ?? incoming;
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
