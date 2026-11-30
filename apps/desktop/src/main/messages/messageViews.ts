import {
  excerptOf,
  type Message,
  MessageView,
  type MessageViewEncoded,
  ThreadSummaryView,
  type ThreadSummary,
} from "@zeke/shared";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";
import { Schema } from "effect";

/**
 * Messages as the window gets them, built once when they enter the state
 * (`addMessages` in `messageLists.ts`, `addThreadPage` in
 * `threadLists.ts`), so telling the window after a change copies nothing;
 * and the two ways a list of them changes: merged with newer ones, and
 * given a thread's newer summary or a seen position.
 *
 * A message changes after it is saved in two ways. Its author can edit it:
 * of two copies of one message, the one with the larger `change` is the
 * newer, wherever and whenever it arrived ({@link newerMessage}), and its
 * text, `editedAt` and mentions come with it. And its thread's summary
 * (the reply count, the last reply and the recent repliers on a parent)
 * and what the person has seen of the thread move apart from that. Of two summaries of one thread,
 * the one with the larger `lastReplySequence` is the newer, so a late
 * answer never puts back an older count; the person's seen position (and
 * whether they follow it) moves forward on its own, from whichever summary
 * says more, so an answer read before they opened the thread never brings
 * its "New" back. Whether a thread shows "New" (`hasNew`) is worked out
 * from the merged summary by `threadHasNewReplies`, the one rule, every
 * time a summary changes ({@link mergeSummaries}).
 */

const encodeMessageView = Schema.encodeSync(MessageView);
const encodeSummary = Schema.encodeSync(ThreadSummaryView);

/** A thread's summary as the window sees it, for the account `accountId` (its person's user id). */
const summaryViewOf = (summary: ThreadSummary, accountId: string): ThreadSummaryView => ({
  replyCount: summary.replyCount,
  lastReplyAt: summary.lastReplyAt,
  lastReplySequence: summary.lastReplySequence,
  recentRepliers: summary.recentRepliers,
  following: summary.following,
  lastSeenSequence: summary.lastSeenSequence,
  hasNew: threadHasNewReplies(summary, accountId),
});

/** {@link summaryViewOf}, encoded as the window gets it. */
const toSummaryView = (summary: ThreadSummary, accountId: string) =>
  encodeSummary(summaryViewOf(summary, accountId));

type SummaryViewEncoded = ReturnType<typeof toSummaryView>;

/**
 * One summary of a thread from two (see the top of this file): the
 * thread's state from the one with the larger `lastReplySequence`, and the
 * larger seen position and following of the two, with `hasNew` worked out
 * again. `known` itself when `incoming` says nothing it lacks, so callers
 * can tell "unchanged" by identity.
 */
export const mergeSummaries = (
  known: SummaryViewEncoded | null,
  incoming: SummaryViewEncoded | null,
  accountId: string,
): SummaryViewEncoded | null => {
  if (incoming === null) {
    return known;
  }
  if (known === null) {
    return incoming;
  }
  const base = incoming.lastReplySequence > known.lastReplySequence ? incoming : known;
  const following = known.following || incoming.following;
  const lastSeenSequence = Math.max(known.lastSeenSequence, incoming.lastSeenSequence);
  if (
    base === known &&
    following === known.following &&
    lastSeenSequence === known.lastSeenSequence
  ) {
    return known;
  }
  const merged = { ...base, following, lastSeenSequence };
  return { ...merged, hasNew: threadHasNewReplies(merged, accountId) };
};

/**
 * `summary` with the person's seen position moved forward to `sequence`
 * and the thread followed, as marking it seen does (the mark's answer,
 * the live notice, or a mark shown before its answer).
 */
export const summarySeenTo = (
  summary: SummaryViewEncoded,
  sequence: number,
  accountId: string,
): SummaryViewEncoded =>
  mergeSummaries(summary, { ...summary, following: true, lastSeenSequence: sequence }, accountId) ??
  summary;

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
    thread: message.thread === null ? null : summaryViewOf(message.thread, accountId),
    reply:
      message.reply === null
        ? null
        : {
            parentMessageId: message.reply.parentMessageId,
            parentSequence: message.reply.parentSequence,
            // A plain reply draws no excerpt, so it holds none: the
            // parent's text may be edited, and nothing keeps the earlier one.
            parentExcerpt: message.reply.alsoInChannel ? message.reply.parentExcerpt : "",
            parentExcerptCut: message.reply.alsoInChannel && message.reply.parentExcerptCut,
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
    editedAt: message.editedAt ?? null,
    change: message.change ?? 0,
    canEdit: message.author?.userId === accountId && message.event === null,
  });

/**
 * Of two copies of one message, the newer: `incoming` when its `change` is
 * larger (an edit), keeping the newer of the two thread summaries, which
 * moves apart (see the top of this file); else `known` itself, so callers
 * can tell "unchanged" by identity. Never the one that arrived later for
 * that alone. The one exception is a reply's excerpt of its parent's text,
 * which the reply's `change` does not count: `known` takes the excerpt
 * `incoming` was read with, as the cache's `insert` does (an excerpt read
 * before an edit of the parent is written again by the catch-up of
 * changes, which the page that brought it starts).
 */
export const newerMessage = (
  known: MessageViewEncoded,
  incoming: MessageViewEncoded,
  accountId: string,
): MessageViewEncoded => {
  if (incoming.change <= known.change) {
    return incoming.reply === null || known.reply === null
      ? known
      : withExcerptOf(known, incoming.reply);
  }
  const thread = mergeSummaries(incoming.thread, known.thread, accountId);
  return thread === incoming.thread ? incoming : { ...incoming, thread };
};

/** `message`, a reply, with the excerpt of `reply`; `message` itself when it has it already. */
const withExcerptOf = (
  message: MessageViewEncoded,
  reply: { readonly parentExcerpt: string; readonly parentExcerptCut: boolean },
): MessageViewEncoded =>
  message.reply === null ||
  (message.reply.parentExcerpt === reply.parentExcerpt &&
    message.reply.parentExcerptCut === reply.parentExcerptCut)
    ? message
    : {
        ...message,
        reply: {
          ...message.reply,
          parentExcerpt: reply.parentExcerpt,
          parentExcerptCut: reply.parentExcerptCut,
        },
      };

/**
 * A reply's mark with its parent's excerpt taken from `parentText`, the
 * parent's newer text after an edit; `message` itself when nothing changes.
 */
const withParentText = (message: MessageViewEncoded, parentText: string): MessageViewEncoded => {
  const { excerpt, cut } = excerptOf(parentText);
  return withExcerptOf(message, { parentExcerpt: excerpt, parentExcerptCut: cut });
};

/**
 * `messages`, ordered by sequence, with the newer copies `changed` holds
 * (messages read again after a change, by id: the answer to an edit, the
 * catch-up of changes), each taken by {@link newerMessage}; and each reply
 * shown in the main list whose parent is among them showing the parent's
 * newer text in its excerpt (a plain reply holds none:
 * {@link toMessageView}). Each changed message is found by its sequence; the replies'
 * excerpts take one walk of the list. The very same list when nothing
 * changes.
 */
export const withChangedMessages = (
  messages: ReadonlyArray<MessageViewEncoded>,
  changed: ReadonlyMap<string, MessageViewEncoded>,
  accountId: string,
): ReadonlyArray<MessageViewEncoded> => {
  if (changed.size === 0) {
    return messages;
  }
  let next: Array<MessageViewEncoded> | undefined;
  // The text each changed parent has now: the newer copy's, held or not.
  const texts = new Map<string, string>();
  for (const incoming of changed.values()) {
    const index = indexOfSequence(messages, incoming.sequence);
    const known = messages[index];
    const held = known?.id === incoming.id ? known : undefined;
    const newer = held === undefined ? incoming : newerMessage(held, incoming, accountId);
    if (incoming.reply === null && incoming.event === null) {
      texts.set(incoming.id, newer.text);
    }
    if (held !== undefined && newer !== held) {
      next ??= [...messages];
      next[index] = newer;
    }
  }
  if (texts.size > 0) {
    const list = next ?? messages;
    list.forEach((message, index) => {
      // Only a reply in the main list draws its excerpt.
      const text =
        message.reply === null || !message.reply.alsoInChannel
          ? undefined
          : texts.get(message.reply.parentMessageId);
      if (text === undefined) {
        return;
      }
      const updated = withParentText(message, text);
      if (updated !== message) {
        next ??= [...messages];
        next[index] = updated;
      }
    });
  }
  return next ?? messages;
};

/** A thread's newest summary that some messages tell of, with where its parent is. */
interface ToldSummary {
  readonly parentSequence: number;
  readonly summary: SummaryViewEncoded;
}

/** The newest summary of each thread that some messages tell of, by its parent's id. */
export type ThreadSummaries = ReadonlyMap<string, ToldSummary>;

/**
 * The newest summary of each thread `messages` tell of, for the account
 * `accountId`: a parent's own, and the one every reply carries of its
 * parent, merged ({@link mergeSummaries}).
 */
export const summariesIn = (
  messages: ReadonlyArray<Message>,
  accountId: string,
): ThreadSummaries => {
  const summaries = new Map<string, ToldSummary>();
  const note = (parentId: string, parentSequence: number, summary: ThreadSummary) => {
    const view = toSummaryView(summary, accountId);
    const merged = mergeSummaries(summaries.get(parentId)?.summary ?? null, view, accountId);
    if (merged !== null) {
      summaries.set(parentId, { parentSequence, summary: merged });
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

/** `message` merged with the summary `summaries` hold for it; `message` itself when that says nothing new. */
export const withNewerSummary = (
  message: MessageViewEncoded,
  summaries: ThreadSummaries,
  accountId: string,
): MessageViewEncoded => {
  const merged = mergeSummaries(
    message.thread,
    summaries.get(message.id)?.summary ?? null,
    accountId,
  );
  return merged === message.thread ? message : { ...message, thread: merged };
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
  accountId: string,
): ReadonlyArray<MessageViewEncoded> => {
  let next: Array<MessageViewEncoded> | undefined;
  for (const [parentId, { parentSequence, summary }] of summaries) {
    const index = indexOfSequence(messages, parentSequence);
    const parent = messages[index];
    if (parent?.id !== parentId) {
      continue;
    }
    const merged = mergeSummaries(parent.thread, summary, accountId);
    if (merged !== parent.thread) {
      next ??= [...messages];
      next[index] = { ...parent, thread: merged };
    }
  }
  return next ?? messages;
};

/**
 * `messages` with the person's seen position in the thread of
 * `parentMessageId` moved forward to `sequence` ({@link summarySeenTo}),
 * found by its id; the very same list when that changes nothing or the
 * parent has no summary here. A walk of the list, done only for a mark's
 * answer or a live notice, never per message.
 */
export const withThreadSeen = (
  messages: ReadonlyArray<MessageViewEncoded>,
  parentMessageId: string,
  sequence: number,
  accountId: string,
): ReadonlyArray<MessageViewEncoded> => {
  const index = messages.findIndex((message) => message.id === parentMessageId);
  const parent = messages[index];
  if (parent === undefined || parent.thread === null) {
    return messages;
  }
  const thread = summarySeenTo(parent.thread, sequence, accountId);
  if (thread === parent.thread) {
    return messages;
  }
  const next = [...messages];
  next[index] = { ...parent, thread };
  return next;
};

/**
 * `incoming`, ordered by sequence and about to replace `known`, with the
 * newer summary of each message `known` holds too, and the newer copy of
 * one `known` holds edited since (a larger `change`): `incoming` may have
 * been read before either. Each is looked up by its sequence, so the work
 * grows with `incoming`, a page, not with `known`.
 */
export const withSummariesKeptFrom = (
  incoming: ReadonlyArray<MessageViewEncoded>,
  known: ReadonlyArray<MessageViewEncoded>,
  accountId: string,
): ReadonlyArray<MessageViewEncoded> => {
  let next: Array<MessageViewEncoded> | undefined;
  incoming.forEach((message, index) => {
    const kept = known[indexOfSequence(known, message.sequence)];
    if (kept?.id !== message.id) {
      return;
    }
    const base = newerMessage(message, kept, accountId);
    const merged = mergeSummaries(base.thread, kept.thread, accountId);
    const result = merged === base.thread ? base : { ...base, thread: merged };
    if (result !== message) {
      next ??= [...incoming];
      next[index] = result;
    }
  });
  return next ?? incoming;
};

/**
 * Two lists ordered by sequence merged into one, each sequence once. For a
 * sequence in both, the newer copy is kept ({@link newerMessage}: the one
 * already loaded, unless the other was edited since); its summary is
 * brought up to date apart ({@link withNewerSummaries}).
 */
export const mergeBySequence = (
  loaded: ReadonlyArray<MessageViewEncoded>,
  incoming: ReadonlyArray<MessageViewEncoded>,
  accountId: string,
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
    if (fromLoaded.sequence === fromIncoming.sequence) {
      merged.push(
        fromLoaded.id === fromIncoming.id
          ? newerMessage(fromLoaded, fromIncoming, accountId)
          : fromLoaded,
      );
      left += 1;
      right += 1;
    } else if (fromLoaded.sequence < fromIncoming.sequence) {
      merged.push(fromLoaded);
      left += 1;
    } else {
      merged.push(fromIncoming);
      right += 1;
    }
  }
};
