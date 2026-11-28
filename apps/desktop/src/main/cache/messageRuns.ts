import type { Message, MessagePage, ThreadPage } from "@zeke/shared";

/**
 * The one rule for keeping a channel's messages as a run: a span of
 * sequences `{ first, last }` within which the app holds every main-list
 * message (every message but the plain replies, which show only in their
 * thread). The messages on screen (`addMessages` in `messageLists.ts`) and
 * the local cache (`cacheDatabase.ts`) each keep one run per channel, with
 * its span stored beside it, and both decide with {@link joinRun} what a
 * new stretch of messages does to it, so neither can show messages from
 * two places in the history as one.
 *
 * Sequences start at 1 and grow by one with each message, replies
 * included, with no gaps (the server gives them out under a lock; see
 * `sendMessage` in `packages/db/src/messages.ts`). The main list leaves
 * the plain replies out, so its messages have gaps in their sequences:
 * that is why a run's span is stored, not read off its messages, and why
 * `last` can be past the last main-list message. Sequence 1 is always a
 * main-list message (a reply needs a parent before it), so older
 * main-list messages exist before a run exactly when its `first` is past 1.
 *
 * Every stretch says which span it covers, and what it covers it for
 * ({@link MessageStretch}): the rows of a stretch must lie inside the
 * span it claims, and that is all that is checked of them (the density
 * checks of a run with no gap went with the gaps the main list now has).
 */

/** The first and last sequence of a run, or of a stretch of messages. */
export interface SequenceSpan {
  readonly first: number;
  readonly last: number;
}

/**
 * Messages read from the server, or the cache, with the span they cover,
 * and what kind of read they come from:
 *
 * - `page`: every main-list message in the span, and no plain reply. The
 *   newest page (`[its first message, latestSequence]`), a `before X` page
 *   (`[its first message, X - 1]`), and a page of the cache.
 * - `feed`: every message in the span, replies included. A feed page
 *   `after A` (`[A + 1, its last message]`).
 * - `sent`: the answer to a send (`[s, s]`), the one message saved, so
 *   every message in its span too; but it says nothing of the messages
 *   around it, so it never stands for the channel's history alone (see
 *   {@link joinRun}).
 *
 * A stretch with no message claims nothing (`last < first`), and changes
 * no run.
 */
export interface MessageStretch {
  readonly span: SequenceSpan;
  readonly kind: "page" | "feed" | "sent";
  readonly messages: ReadonlyArray<Message>;
}

/** Whether a message shows in the main list: every one but a plain reply. */
export const isMainListMessage = (message: Message) =>
  message.reply === null || message.reply.alsoInChannel;

const firstSequenceOf = (messages: ReadonlyArray<Message>, otherwise: number) =>
  messages[0]?.sequence ?? otherwise;

/** The stretch of the newest page: from its first message to the channel's latest sequence. */
export const newestPageStretch = (page: MessagePage): MessageStretch => ({
  span: {
    first: firstSequenceOf(page.messages, page.latestSequence + 1),
    last: page.latestSequence,
  },
  kind: "page",
  messages: page.messages,
});

/** The stretch of a page read before sequence `before`: from its first message to `before - 1`. */
export const beforePageStretch = (page: MessagePage, before: number): MessageStretch => ({
  span: { first: firstSequenceOf(page.messages, before), last: before - 1 },
  kind: "page",
  messages: page.messages,
});

/** The stretch of a feed page read after sequence `after`: from `after + 1` to its last message. */
export const feedPageStretch = (page: MessagePage, after: number): MessageStretch => ({
  span: { first: after + 1, last: page.messages.at(-1)?.sequence ?? after },
  kind: "feed",
  messages: page.messages,
});

/** The stretch of the answer to a send: the one message saved. */
export const sentStretch = (message: Message): MessageStretch => ({
  span: { first: message.sequence, last: message.sequence },
  kind: "sent",
  messages: [message],
});

/** Whether `span` lies past `run` with a gap between them: it cannot join the run. */
export const liesPastRun = (run: SequenceSpan, span: SequenceSpan) => span.first > run.last + 1;

/**
 * What a stretch of messages does to a run:
 *
 * - `merge`: it overlaps the run or touches either end, so together they
 *   are still one run.
 * - `replace`: it is all newer, with a gap after the run
 *   ({@link liesPastRun}), so it becomes the run, and the old one is
 *   dropped. The newest messages matter most, and the gap cannot be shown
 *   as if it were not there. Also a page read without replies that
 *   reaches past the run's `last`: merging it would claim the app holds
 *   the replies between the run's `last` and the page's, and it does not.
 *   So only a stretch that holds replies (a feed page, a send's answer)
 *   extends a run's `last`.
 * - `ignore`: it is all older, with a gap before the run, so it is left
 *   out; or it claims nothing.
 *
 * With no run yet, a page or a feed page starts one (`replace`).
 *
 * A send's answer never replaces a run, and never starts one: one message
 * is not the channel's history, and a run of it alone would read as the
 * channel's newest messages while the history before it is missing. So it
 * merges where it touches the run and is otherwise left out (`ignore`);
 * the load that follows it brings it with what came before it (see
 * `finishSavedSend` in `messageLists.ts`).
 */
export type RunChange = "merge" | "replace" | "ignore";

export const joinRun = (
  run: SequenceSpan | undefined,
  incoming: Pick<MessageStretch, "span" | "kind">,
): RunChange => {
  const { span } = incoming;
  if (span.last < span.first) {
    return "ignore";
  }
  if (run === undefined || liesPastRun(run, span)) {
    return incoming.kind === "sent" ? "ignore" : "replace";
  }
  if (span.last < run.first - 1) {
    return "ignore";
  }
  if (incoming.kind === "page" && span.last > run.last) {
    return "replace";
  }
  return "merge";
};

/**
 * The run after `change` (see {@link joinRun}) of `run` with the stretch
 * `incoming`: `run` itself when it does not grow.
 */
export const runAfter = (
  run: SequenceSpan | undefined,
  incoming: SequenceSpan,
  change: RunChange,
): SequenceSpan | undefined => {
  if (change === "replace") {
    return incoming;
  }
  if (
    change === "ignore" ||
    run === undefined ||
    (incoming.first >= run.first && incoming.last <= run.last)
  ) {
    return run;
  }
  return { first: Math.min(run.first, incoming.first), last: Math.max(run.last, incoming.last) };
};

/** The messages of `stretch` in its channel and inside its span, by sequence, each once. */
export const messagesInSpan = (
  stretch: MessageStretch,
  channelId: string,
): ReadonlyArray<Message> => {
  const bySequence = new Map<number, Message>();
  for (const message of stretch.messages) {
    if (
      message.channelId === channelId &&
      message.sequence >= stretch.span.first &&
      message.sequence <= stretch.span.last
    ) {
      bySequence.set(message.sequence, message);
    }
  }
  return [...bySequence.values()].toSorted((left, right) => left.sequence - right.sequence);
};

/**
 * Threads: what the app knows of a thread is `[knownFrom, run.last]`, the
 * span in which it holds every reply of that thread. Only `knownFrom` is
 * kept (for the open thread in the state, on the parent's row in the
 * cache), so the knowledge lives as long as the run: a run replaced takes
 * it along, and a stretch that extends the run's `last` (it holds every
 * reply in its span) extends it too. A page of a thread, from the server
 * or the cache, claims a span ({@link threadPageClaim}), and so does a
 * stretch holding replies that joins the run; {@link knowledgeAfterThreadPage}
 * decides, the same in the state and in the cache, what either does.
 *
 * Which threads a stretch holding replies is applied to differs, and only
 * that: the open thread takes every one that joins the run, with or
 * without its replies, so its knowledge starts where the feed started
 * covering it (a page of it read meanwhile then joins, however much the
 * channel moved on: see `threadAfterStretch` in `openThread.ts`); the
 * cache takes it only for the threads whose replies it carries, since
 * every parent of a run is too many rows to touch per page. A thread the
 * cache knows nothing of then misses a late page of it, which loses
 * nothing: the cache holds no page waiting for it, and the next page that
 * reaches the run's end, or a reply in the feed, sets it.
 */

/**
 * A page of a thread, from the server or the cache: its parent, its
 * replies, and the span it claims (`threadPageClaim`, or the cache's
 * own). `claim` is `undefined` for a parent alone, with nothing known of
 * its replies (the cache holds the parent, but not the thread).
 */
export interface ThreadStretch {
  readonly parent: Message;
  readonly replies: ReadonlyArray<Message>;
  readonly claim: SequenceSpan | undefined;
}

/**
 * The span a page of a thread claims, `[f, l]`: `f` is its first reply's
 * sequence, or the parent's sequence + 1 when no older replies exist
 * (`hasMore` false); `l` is its `latestSequence` for the newest page, or
 * `before - 1` for a page read before `before`.
 */
export const threadPageClaim = (page: ThreadPage, before: number | undefined): SequenceSpan => ({
  first: page.hasMore
    ? firstSequenceOf(page.replies, page.parent.sequence + 1)
    : page.parent.sequence + 1,
  last: before === undefined ? page.latestSequence : before - 1,
});

/**
 * What a page of a thread claiming `claim` does to `knownFrom`, with the
 * channel's run ending at `runLast`. The page's replies past `runLast`
 * are never kept (the feed brings them, with the rest of the channel):
 *
 * - it reaches the run's end: `knownFrom` is the smaller of the two;
 * - it ends earlier (a late answer, or an older page): it joins only what
 *   is known and touches (`knownFrom <= claim.last + 1`); for the open
 *   thread, what the feed covered since it opened counts as known, so a
 *   page read before the channel moved on still joins;
 * - otherwise, with nothing known or a gap between, `undefined`: the page
 *   is ignored, and the thread asked again.
 */
export const knowledgeAfterThreadPage = (
  knownFrom: number | undefined,
  runLast: number,
  claim: SequenceSpan,
): number | undefined => {
  if (claim.last >= runLast) {
    return Math.min(knownFrom ?? claim.first, claim.first);
  }
  if (knownFrom !== undefined && knownFrom <= claim.last + 1) {
    return Math.min(knownFrom, claim.first);
  }
  return undefined;
};

/**
 * The replies to `parentId` among `messages` that lie in the span the
 * thread is known for, `[from, to]` (`knownFrom` and the run's `last`),
 * by sequence: what a page or a stretch adds to a thread, the same in the
 * state and in the cache.
 */
export const repliesInSpan = (
  messages: ReadonlyArray<Message>,
  parentId: string,
  span: SequenceSpan,
): ReadonlyArray<Message> =>
  messages
    .filter(
      (message) =>
        message.reply?.parentMessageId === parentId &&
        message.sequence >= span.first &&
        message.sequence <= span.last,
    )
    .toSorted((left, right) => left.sequence - right.sequence);
