import { isDroppedMessage, type Message, type MessagePage, type ThreadPage } from "@zeke/shared";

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
 * the plain replies out, so its messages have gaps in their sequences,
 * and every page leaves out the deleted messages it hides
 * (`isDroppedMessage`), so even a feed page has gaps, at sequence 1 too:
 * that is why a run's span is stored, not read off its messages, and why
 * `last` can be past the last message it holds. Older main-list messages
 * can exist before a run only when its `first` is past 1, but need not: a
 * channel whose first messages are hidden that way opens from the cache
 * with `hasOlder` true, and the one older page it then asks for comes
 * back empty and sets it false.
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
 * - `feed`: every message in the span, replies included, but the deleted
 *   ones hidden. A feed page `after A`: `[A + 1, its last message]` while
 *   more follow, and `[A + 1, latestSequence]` once none do
 *   ({@link feedPageStretch}).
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
  /**
   * How fresh its messages are: every one holds every change of the
   * channel up to this change number (a page's `latestChange`, read before
   * its rows; the cache's `changes_known` for a page of the cache). Missing
   * for a send's answer, the one message just saved, which is as fresh as
   * any, and from a server from before edits (read as 0). See
   * {@link changesKnownAfter}.
   */
  readonly latestChange?: number | undefined;
  /**
   * The newest page loaded in place of a run whose changes are too far
   * behind to catch up (`maxChangeCatchUpDistance` in `messageLists.ts`):
   * it replaces the run whatever it overlaps ({@link joinRun}).
   */
  readonly fresh?: boolean | undefined;
}

/** Whether a message shows in the main list: every one but a plain reply. */
export const isMainListMessage = (message: Message) =>
  message.reply === null || message.reply.alsoInChannel;

const firstSequenceOf = (messages: ReadonlyArray<Message>, otherwise: number) =>
  messages[0]?.sequence ?? otherwise;

/**
 * The stretch of the newest page: from its first message to the channel's
 * latest sequence. With `fresh`, it replaces the run whatever it overlaps.
 */
export const newestPageStretch = (page: MessagePage, fresh = false): MessageStretch => ({
  span: {
    first: firstSequenceOf(page.messages, page.latestSequence + 1),
    last: page.latestSequence,
  },
  kind: "page",
  messages: page.messages,
  latestChange: page.latestChange ?? 0,
  ...(fresh ? { fresh } : {}),
});

/** The stretch of a page read before sequence `before`: from its first message to `before - 1`. */
export const beforePageStretch = (page: MessagePage, before: number): MessageStretch => ({
  span: { first: firstSequenceOf(page.messages, before), last: before - 1 },
  kind: "page",
  messages: page.messages,
  latestChange: page.latestChange ?? 0,
});

/**
 * The stretch of a feed page read after sequence `after`: from `after + 1`
 * to its last message while more follow (`hasMore`), else to the
 * channel's `latestSequence`, read before its rows, since it holds every
 * message shown up to there. So messages hidden at the channel's end
 * (deleted, with no reply left) still bring the run to the latest
 * sequence, and the next look, and the person's next send, start from
 * there.
 */
export const feedPageStretch = (page: MessagePage, after: number): MessageStretch => {
  const lastHeld = page.messages.at(-1)?.sequence ?? after;
  return {
    span: {
      first: after + 1,
      last: page.hasMore ? lastHeld : Math.max(lastHeld, page.latestSequence),
    },
    kind: "feed",
    messages: page.messages,
    latestChange: page.latestChange ?? 0,
  };
};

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
  incoming: Pick<MessageStretch, "span" | "kind" | "fresh">,
): RunChange => {
  const { span } = incoming;
  if (incoming.fresh === true) {
    return "replace";
  }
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

/**
 * Changes: besides its span, a run knows how far the channel's changes to
 * existing messages (edits today; `Message.change`) are known for what it
 * holds: "changes known through N", every change numbered up to N is in
 * its rows, kept beside the run (`changesKnown` in the state, the
 * `changes_known` column of the cache's channel row). Of two copies of a
 * message, the one with the larger `change` is the newer, wherever it
 * comes from (`newerMessage` in `messageViews.ts`, the cache's `insert`).
 *
 * Only two things move it forward: the catch-up of changes
 * (`messagesChangedAfterPath`) and the answer to the person's own edit,
 * each covering the changes after a number it read from
 * ({@link changesKnownAfterFeed}). A page cannot: its rows are fresh up to
 * its `latestChange`, but the rows of the run it did not carry are not.
 * So a run started or replaced by a stretch is known up to that stretch's
 * `latestChange`, and a stretch merged into a run lowers what is known to
 * its own `latestChange` when that is lower (a page read before a change
 * the run already took holds rows that may have missed it). Lowering only
 * costs a catch-up that asks again from there; never lowering would lose
 * the change of a row the page brought. {@link changesKnownAfter} decides
 * it, the same in the state and in the cache.
 */

/**
 * What is known of the changes of a run, `known`, after `stretch` did
 * `change` to the run (see {@link joinRun}): see the paragraph above.
 */
export const changesKnownAfter = (
  known: number | undefined,
  change: RunChange,
  stretch: Pick<MessageStretch, "latestChange">,
): number | undefined => {
  if (change === "replace") {
    return stretch.latestChange ?? 0;
  }
  if (change === "ignore" || stretch.latestChange === undefined) {
    return known;
  }
  return Math.min(known ?? 0, stretch.latestChange);
};

/**
 * What is known of a run's changes, `known`, after an answer that holds
 * every change after `from` up to `reached` (a page of the catch-up of
 * changes; or the answer to an edit, the change `c` alone: from `c - 1` to
 * `c`): when what was known reaches `from`, it reaches `reached` now;
 * otherwise (it was lowered meanwhile, by a page) it stays, and the
 * catch-up asks again from there.
 */
export const changesKnownAfterFeed = (known: number, from: number, reached: number): number =>
  known >= from ? Math.max(known, reached) : known;

/**
 * Thread summaries: a parent's summary (its reply count, last reply and
 * recent repliers) moves forward only, to a larger `lastReplySequence`,
 * so a late answer never puts an older count back. A parent's `change`
 * does not count replies (an edit or a delete of the parent, or a delete
 * of one of its replies, stamps it; a new reply does not), so a copy with
 * a larger `change` may still be older than a reply read since. A summary
 * goes back only when a reply was deleted, which the app sees from the
 * last reply it holds being deleted ({@link summaryGoesWhole}). The state
 * (`newerMessage` in `messageViews.ts`) and the cache (`applyChange` and
 * `insert` in `cacheMessages.ts`) decide it with the same rule.
 */

/** What a parent's copy says of its thread: its `change` (0 for never) and its last reply, if any. */
export interface SummaryStamp {
  readonly change: number;
  readonly lastReply: number | undefined;
}

/**
 * Whether a parent's `copy` brings its thread's summary whole, back as
 * much as forward, over the one `held`:
 *
 * - when the reply `held` names last is known to be deleted
 *   (`heldLastReplyDeleted`: dropped in the state, a tombstone in the
 *   cache), from any copy that names another last reply, whatever its
 *   change, but one never changed: a parent whose reply was deleted has a
 *   change, so a copy with none was read before any such delete;
 * - otherwise only from a newer copy (a larger `change`) that names no
 *   earlier last reply: the same one, with a count a delete of another
 *   reply lowered, or a later one.
 *
 * Every other copy only moves the summary held forward.
 */
export const summaryGoesWhole = (
  held: SummaryStamp,
  copy: SummaryStamp,
  heldLastReplyDeleted: boolean,
): boolean => {
  if (held.lastReply !== undefined && heldLastReplyDeleted) {
    return copy.change > 0 && copy.lastReply !== held.lastReply;
  }
  return (
    copy.change > held.change &&
    (held.lastReply === undefined || (copy.lastReply ?? 0) >= held.lastReply)
  );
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
  /** How fresh its messages are, as {@link MessageStretch.latestChange}. */
  readonly latestChange?: number | undefined;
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

/**
 * Late inserts: a message can be written into a channel below its latest
 * sequence after the app read that part. The Slack history copy does it
 * (`historyBand.ts` in `@zeke/db`): a link reserves a band of sequences
 * below everything live, and copied messages fill it in later, newest
 * first, each stamped with a change of its own, so the catch-up of
 * changes (`?changedAfter=`) brings them. A run claims every main-list
 * message in its span, so a changed message the app does not hold whose
 * sequence lies inside the run can only be such a late insert: it is
 * added, in the state and in the cache alike, or the run would claim a
 * message it does not hold. So is a plain reply inside the span its
 * thread is known for (`[knownFrom, run.last]`). A main-list message below
 * the run tells only that older messages exist (the run's `hasOlder`):
 * the older pages bring it. Anything else (a plain reply of a thread the
 * app knows nothing of, a message past the run, a deleted one) is left
 * out, as before; a deleted copy inside the span is the cache's
 * tombstone, a rule of its own (`applyChange` in `cacheMessages.ts`).
 *
 * {@link lateMessagePlace} decides it, the same in the state
 * (`withChangedMessagesIn` in `changeCatchUp.ts`) and the cache
 * (`applyChange`).
 */

/** What a changed message the app does not hold does to its run: see the paragraph above. */
export type LateMessagePlace = "add" | "older" | "ignore";

/**
 * Where `message`, changed and not held, goes against `run`, with its
 * thread known from `threadKnownFrom` (`undefined` when the app knows
 * nothing of it, or for a main-list message).
 */
export const lateMessagePlace = (
  run: SequenceSpan | undefined,
  message: Message,
  threadKnownFrom: number | undefined,
): LateMessagePlace => {
  if (run === undefined || isDroppedMessage(message)) {
    return "ignore";
  }
  const inMainList = isMainListMessage(message);
  if (message.sequence < run.first) {
    return inMainList ? "older" : "ignore";
  }
  if (message.sequence > run.last) {
    return "ignore";
  }
  if (inMainList) {
    return "add";
  }
  return threadKnownFrom !== undefined && message.sequence >= threadKnownFrom ? "add" : "ignore";
};
