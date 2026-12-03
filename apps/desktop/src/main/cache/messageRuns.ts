import { isDroppedMessage, type Message, type MessagePage, type ThreadPage } from "@zeke/shared";
import { Brand } from "effect";

/**
 * The one rule for keeping a channel's messages as a run: a span of
 * positions `{ first, last }` within which the app holds every main-list
 * message (every message but the plain replies, which show only in their
 * thread). The messages on screen (`addMessages` in `messageLists.ts`) and
 * the local cache (`cacheDatabase.ts`) each keep one run per channel, with
 * its span stored beside it, and both decide with {@link joinRun} what a
 * new stretch of messages does to it, so neither can show messages from
 * two places in the history as one.
 *
 * A message's position is its place in the channel by time, fixed once
 * the server saves it (`messagePositions.ts` in `@zeke/db`): odd for the
 * channel's own messages, rising in the order they were sent, and even
 * for Slack's history copied into it, which lands among them by time,
 * below the link's place. Positions have gaps, wide ones: they are times,
 * not counts. So a run's span is stored, never read off its messages, and
 * a span says nothing of how many messages it holds; `last` can be past
 * the last message it holds (the plain replies after it, a message hidden
 * as deleted, or a page's `latestPosition`). Older main-list messages can
 * exist before a run whenever its `first` is past 1, unless a page said
 * nothing is older (then it claims from 1: see {@link MessageStretch}).
 *
 * Every stretch says which span it covers, and what it covers it for
 * ({@link MessageStretch}): the rows of a stretch must lie inside the
 * span it claims, and that is all that is checked of them.
 *
 * Positions and sequences are never mixed. A sequence is still each
 * message's number in the order the server saved it: the read state
 * (unread, the "NEW" line, mentions, a thread's "New"), the row's key in
 * the cache, and a thread page's cursor, as the server keeps them. Where
 * the two meet, each has its own type ({@link Position}, {@link Sequence}),
 * so the compiler refuses one where the other belongs: runs and spans,
 * thread knowledge and cursors, the latest positions heard
 * (`latestKnown.ts`), a notice's position, the run's `lastSequence`, the
 * typing marks. A message's own `position` and `sequence` stay the
 * wire's numbers, read through {@link positionOf} and {@link asSequence}.
 */

/** A message's place in its channel by time (`Message.position`): never a sequence. */
export type Position = number & Brand.Brand<"Position">;

/** A message's number in the order the server saved it (`Message.sequence`): never a position. */
export type Sequence = number & Brand.Brand<"Sequence">;

/** `value`, read from a position field (an answer's, a column's), as a position. */
export const asPosition = Brand.nominal<Position>();

/** `value`, read from a sequence field, as a sequence. */
export const asSequence = Brand.nominal<Sequence>();

/** `position` moved by `by`, still a position. */
export const positionPlus = (position: Position, by: number) => asPosition(position + by);

/**
 * A message read by position: every message of an answer by position
 * (`messagesByPositionPath` and the rest in `@zeke/shared`), and every
 * row of the cache, carries its position. A copy read another way (an
 * edit's, a delete's or a reaction's answer) has none, and only ever
 * stands for a message held already, whose position never changes.
 */
export type PlacedMessage = Message & { readonly position: number };

/** Whether `message` carries its position (see {@link PlacedMessage}). */
export const isPlaced = (message: Message): message is PlacedMessage =>
  message.position !== undefined;

/** The position of `message`. */
export const positionOf = (message: PlacedMessage): Position => asPosition(message.position);

/**
 * A page of the main list read by position: every message placed, and
 * the channel's largest position, read before the messages. An older
 * server answers no `latestPosition`; such a page never becomes one (the
 * load fails, in `ServerApi.ts`), so the two numberings never meet.
 */
export type PositionedPage = Omit<MessagePage, "messages" | "latestPosition"> & {
  readonly messages: ReadonlyArray<PlacedMessage>;
  readonly latestPosition: number;
};

/** A page of a thread read by position, as {@link PositionedPage}. */
export type PositionedThreadPage = Omit<ThreadPage, "parent" | "replies" | "latestPosition"> & {
  readonly parent: PlacedMessage;
  readonly replies: ReadonlyArray<PlacedMessage>;
  readonly latestPosition: number;
};

/**
 * `page` as a page by position, or `undefined` when it is not one: an
 * older server's answer, with no `latestPosition` or a message with no
 * position. Such a page fails its load (`ServerApi.ts`), which keeps the
 * run and the cache as they were.
 */
export const positionedPageOf = (page: MessagePage): PositionedPage | undefined => {
  const { latestPosition, messages } = page;
  return latestPosition === undefined || !messages.every(isPlaced)
    ? undefined
    : { ...page, messages, latestPosition };
};

/** `page` as a page of a thread by position, or `undefined`, as {@link positionedPageOf}. */
export const positionedThreadPageOf = (page: ThreadPage): PositionedThreadPage | undefined => {
  const { latestPosition, parent, replies } = page;
  return latestPosition === undefined || !isPlaced(parent) || !replies.every(isPlaced)
    ? undefined
    : { ...page, parent, replies, latestPosition };
};

/** The first and last position of a run, or of a stretch of messages. */
export interface PositionSpan {
  readonly first: Position;
  readonly last: Position;
}

/**
 * Messages read from the server, or the cache, with the span they cover,
 * and what kind of read they come from:
 *
 * - `page`: every main-list message in the span, and no plain reply. The
 *   newest page (`[its first message, latestPosition]`), a page before
 *   position `X` (`[its first message, X - 1]`), and a page of the cache.
 *   A page of the server that says nothing is older (`hasMore` false)
 *   claims from position 1, the channel's start: positions are times, so
 *   its first message's position never says so itself, and a run that
 *   starts at 1 knows no older message exists, offline too.
 * - `feed`: every message in the span, replies included, but the deleted
 *   ones hidden. A feed page after position `A`: `[A + 1, its last
 *   message]` while more follow, and `[A + 1, latestPosition]` once none
 *   do ({@link feedPageStretch}).
 * - `sent`: the answer to a send (`[p, p]`), the one message saved, so
 *   every message in its span too; but it says nothing of the messages
 *   around it, so it never stands for the channel's history alone (see
 *   {@link joinRun}).
 *
 * A stretch with no message claims nothing (`last < first`), and changes
 * no run.
 */
export interface MessageStretch {
  readonly span: PositionSpan;
  readonly kind: "page" | "feed" | "sent";
  readonly messages: ReadonlyArray<PlacedMessage>;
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
   * behind to catch up (`maxChangeCatchUpPages` in `changeCatchUp.ts`):
   * it replaces the run whatever it overlaps ({@link joinRun}).
   */
  readonly fresh?: boolean | undefined;
  /**
   * The channel's latest sequence when its largest position was the
   * span's `last`, read together (a page's `latestSequence` with its
   * `latestPosition`): set only when the span ends at that largest
   * position, and for a send's answer its own sequence. See
   * {@link lastSequenceAfter}.
   */
  readonly lastSequence?: Sequence | undefined;
  /**
   * The channel's latest sequence when the stretch was read, read before
   * its rows (a page's `latestSequence`), for {@link isLateSummary}. Set
   * for every page of the server (newest, before and feed), whatever its
   * span, unlike {@link lastSequence}, which a stretch carries only when
   * its span ends at the channel's largest position; never for a send's
   * answer (its summaries are as fresh as any) or a page of the cache
   * (whose parents keep their summaries forward already).
   */
  readonly readSequence?: Sequence | undefined;
}

/** Whether a message shows in the main list: every one but a plain reply. */
export const isMainListMessage = (message: Message) =>
  message.reply === null || message.reply.alsoInChannel;

const firstPositionOf = (messages: ReadonlyArray<PlacedMessage>, otherwise: Position) => {
  const first = messages[0];
  return first === undefined ? otherwise : positionOf(first);
};

/**
 * The stretch of the newest page: from its first message (from 1 when
 * nothing is older) to the channel's largest position. With `fresh`, it
 * replaces the run whatever it overlaps.
 */
export const newestPageStretch = (page: PositionedPage, fresh = false): MessageStretch => {
  const latest = asPosition(page.latestPosition);
  return {
    span: {
      first: page.hasMore ? firstPositionOf(page.messages, positionPlus(latest, 1)) : asPosition(1),
      last: latest,
    },
    kind: "page",
    messages: page.messages,
    latestChange: page.latestChange ?? 0,
    lastSequence: asSequence(page.latestSequence),
    readSequence: asSequence(page.latestSequence),
    ...(fresh ? { fresh } : {}),
  };
};

/**
 * The stretch of a page read before position `before`: from its first
 * message (from 1 when nothing is older) to `before - 1`.
 */
export const beforePageStretch = (page: PositionedPage, before: Position): MessageStretch => ({
  span: {
    first: page.hasMore ? firstPositionOf(page.messages, before) : asPosition(1),
    last: positionPlus(before, -1),
  },
  kind: "page",
  messages: page.messages,
  latestChange: page.latestChange ?? 0,
  readSequence: asSequence(page.latestSequence),
});

/**
 * The stretch of a feed page read after position `after`: from `after + 1`
 * to its last message while more follow (`hasMore`), else to the
 * channel's `latestPosition`, read before its rows, since it holds every
 * message shown up to there. So messages hidden at the channel's end
 * (deleted, with no reply left) still bring the run to the largest
 * position, and the next look, and the person's next send, start from
 * there.
 */
export const feedPageStretch = (page: PositionedPage, after: Position): MessageStretch => {
  const lastMessage = page.messages.at(-1);
  const lastHeld = lastMessage === undefined ? after : positionOf(lastMessage);
  const last = page.hasMore ? lastHeld : asPosition(Math.max(lastHeld, page.latestPosition));
  return {
    span: { first: positionPlus(after, 1), last },
    kind: "feed",
    messages: page.messages,
    latestChange: page.latestChange ?? 0,
    readSequence: asSequence(page.latestSequence),
    ...(page.hasMore || last !== page.latestPosition
      ? {}
      : { lastSequence: asSequence(page.latestSequence) }),
  };
};

/** The stretch of the answer to a send: the one message saved. */
export const sentStretch = (message: PlacedMessage): MessageStretch => ({
  span: { first: positionOf(message), last: positionOf(message) },
  kind: "sent",
  messages: [message],
  lastSequence: asSequence(message.sequence),
});

/**
 * The stretch of the answer to a send against `run`, whose `last` was the
 * channel's largest position when its latest sequence was `lastSequence`:
 * when the message took the very next sequence, it claims everything from
 * just past the run's end to its own position, so it joins the run. That
 * holds: every message saved after that read has a larger sequence, the
 * send took the next one, so none came between, and the channel's own
 * messages take positions in the order of their sequences. Slack's history
 * copied later lands below the link's place, inside the run, as late
 * inserts. Anything else between (someone's post, a history band
 * reserved, a try of the same send) breaks the next-sequence test, and
 * the answer is the one message ({@link sentStretch}), which waits for the
 * page after the run.
 */
export const sentStretchAfter = (
  run: PositionSpan | undefined,
  lastSequence: Sequence | undefined,
  message: PlacedMessage,
): MessageStretch =>
  run !== undefined &&
  lastSequence !== undefined &&
  message.sequence === lastSequence + 1 &&
  message.position > run.last
    ? {
        ...sentStretch(message),
        span: { first: positionPlus(run.last, 1), last: positionOf(message) },
      }
    : sentStretch(message);

/**
 * The latest sequence beside a run (`lastSequence` before, the run `run`
 * before) once `stretch` did `change` and the run is `after`: the
 * stretch's when the run now ends where the stretch ends and it knows one
 * (the larger, when the run ended there already); the one before when the
 * run's end did not move; else `undefined`, since the run's end moved some
 * other way and nothing says which sequence the channel had at it.
 */
export const lastSequenceAfter = (
  run: PositionSpan | undefined,
  lastSequence: Sequence | undefined,
  stretch: Pick<MessageStretch, "span" | "lastSequence">,
  change: RunChange,
  after: PositionSpan | undefined,
): Sequence | undefined => {
  if (after === undefined) {
    return undefined;
  }
  const kept = change !== "replace" && run?.last === after.last ? lastSequence : undefined;
  if (stretch.lastSequence !== undefined && after.last === stretch.span.last) {
    return kept === undefined
      ? stretch.lastSequence
      : asSequence(Math.max(kept, stretch.lastSequence));
  }
  return kept;
};

/** Whether `span` lies past `run` with a gap between them: it cannot join the run. */
export const liesPastRun = (run: PositionSpan, span: PositionSpan) => span.first > run.last + 1;

/**
 * `run`, unless there is none yet or `span` lies past it with a gap
 * ({@link liesPastRun}): then `undefined`, and a stretch of `span` cannot
 * join a run. A page then starts or replaces the run, and a send's answer
 * is left out ({@link joinRun}, `finishSavedSend` in `messageLists.ts`).
 */
export const runUnlessPast = (
  run: PositionSpan | undefined,
  span: PositionSpan,
): PositionSpan | undefined => (run === undefined || liesPastRun(run, span) ? undefined : run);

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
 * `finishSavedSend` in `messageLists.ts`). Positions are times, so a send
 * nearly always lies past the run's end with a gap: it waits for that
 * load.
 */
export type RunChange = "merge" | "replace" | "ignore";

export const joinRun = (
  run: PositionSpan | undefined,
  incoming: Pick<MessageStretch, "span" | "kind" | "fresh">,
): RunChange => {
  const { span } = incoming;
  if (incoming.fresh === true) {
    return "replace";
  }
  if (span.last < span.first) {
    return "ignore";
  }
  const reached = runUnlessPast(run, span);
  if (reached === undefined) {
    return incoming.kind === "sent" ? "ignore" : "replace";
  }
  if (span.last < reached.first - 1) {
    return "ignore";
  }
  if (incoming.kind === "page" && span.last > reached.last) {
    return "replace";
  }
  return "merge";
};

/**
 * The run after `change` (see {@link joinRun}) of `run` with the stretch
 * `incoming`: `run` itself when it does not grow.
 */
export const runAfter = (
  run: PositionSpan | undefined,
  incoming: PositionSpan,
  change: RunChange,
): PositionSpan | undefined => {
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
  return {
    first: asPosition(Math.min(run.first, incoming.first)),
    last: asPosition(Math.max(run.last, incoming.last)),
  };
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

/**
 * Late summaries: a reply whose parent the run does not hold (older than
 * the run) tells of the parent's summary all the same, and the app keeps
 * that summary while the run lasts (the state's `unheldSummaries`, the
 * cache's reply rows), up to {@link maxLateSummaries} of them. A copy of
 * the parent that arrives later, in a stretch read before that reply,
 * cannot know of it: the parent takes the kept summary, forward only, as
 * {@link isLateSummary} decides, the same in the state (`unheldSummaries.ts`)
 * and the cache (`write` in `cacheMessages.ts`). A copy read after it
 * keeps its own (the reply may have been deleted since), and a run
 * replaced forgets what it kept, as the cache's rows go with it.
 */

/** At most how many late summaries the app keeps for a run, or reads for a stretch. */
export const maxLateSummaries = 200;

/**
 * Whether a kept summary whose last reply is `lastReply` is newer than a
 * parent's copy in a stretch read when the channel's latest sequence was
 * `readSequence` (`MessageStretch.readSequence`): that reply was written
 * after the copy was read. Never for a stretch that does not say.
 */
export const isLateSummary = (lastReply: number, readSequence: Sequence | undefined): boolean =>
  readSequence !== undefined && lastReply > readSequence;

/** The messages of `stretch` in its channel and inside its span, by position, each once. */
export const messagesInSpan = (
  stretch: MessageStretch,
  channelId: string,
): ReadonlyArray<PlacedMessage> => {
  const byPosition = new Map<number, PlacedMessage>();
  for (const message of stretch.messages) {
    if (
      message.channelId === channelId &&
      message.position >= stretch.span.first &&
      message.position <= stretch.span.last
    ) {
      byPosition.set(message.position, message);
    }
  }
  return [...byPosition.values()].toSorted((left, right) => left.position - right.position);
};

/**
 * Threads: what the app knows of a thread is `[knownFrom, run.last]`, the
 * span in which it holds every reply of that thread, by position as the run
 * is (within a thread, positions and sequences are in the same order: the
 * server places a reply after its parent and its earlier replies). Only
 * `knownFrom` is kept (for the open thread in the state, on the parent's row
 * in the cache), so the knowledge lives as long as the run: a run replaced
 * takes it along, and a stretch that extends the run's `last` (it holds every
 * reply in its span) extends it too. A page of a thread, from the server or
 * the cache, claims a span ({@link threadPageClaim}), and so does a stretch
 * holding replies that joins the run; {@link knowledgeAfterThreadPage}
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
  readonly parent: PlacedMessage;
  readonly replies: ReadonlyArray<PlacedMessage>;
  readonly claim: PositionSpan | undefined;
  /** How fresh its messages are, as {@link MessageStretch.latestChange}. */
  readonly latestChange?: number | undefined;
}

/**
 * Where an older page of a thread starts: the first reply held. The
 * server pages a thread by sequence (`before`), as it keeps it; the span
 * the page claims ends just before the reply's position.
 */
export interface ThreadCursor {
  readonly sequence: Sequence;
  readonly position: Position;
}

/** The cursor of an older page before `reply` (see {@link ThreadCursor}). */
export const threadCursorOf = (reply: {
  readonly sequence: number;
  readonly position: number;
}): ThreadCursor => ({
  sequence: asSequence(reply.sequence),
  position: asPosition(reply.position),
});

/**
 * The span a page of a thread claims, `[f, l]`: `f` is its first reply's
 * position, or the parent's position + 1 when no older replies exist
 * (`hasMore` false); `l` is its `latestPosition` for the newest page, or
 * just before the cursor's reply for a page read before it.
 */
export const threadPageClaim = (
  page: PositionedThreadPage,
  before: ThreadCursor | undefined,
): PositionSpan => {
  const afterParent = positionPlus(positionOf(page.parent), 1);
  return {
    first: page.hasMore ? firstPositionOf(page.replies, afterParent) : afterParent,
    last:
      before === undefined ? asPosition(page.latestPosition) : positionPlus(before.position, -1),
  };
};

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
  knownFrom: Position | undefined,
  runLast: Position,
  claim: PositionSpan,
): Position | undefined => {
  if (claim.last >= runLast) {
    return asPosition(Math.min(knownFrom ?? claim.first, claim.first));
  }
  if (knownFrom !== undefined && knownFrom <= claim.last + 1) {
    return asPosition(Math.min(knownFrom, claim.first));
  }
  return undefined;
};

/**
 * The replies to `parentId` among `messages` that lie in the span the
 * thread is known for, `[from, to]` (`knownFrom` and the run's `last`),
 * by position: what a page or a stretch adds to a thread, the same in the
 * state and in the cache.
 */
export const repliesInSpan = (
  messages: ReadonlyArray<PlacedMessage>,
  parentId: string,
  span: PositionSpan,
): ReadonlyArray<PlacedMessage> =>
  messages
    .filter(
      (message) =>
        message.reply?.parentMessageId === parentId &&
        message.position >= span.first &&
        message.position <= span.last,
    )
    .toSorted((left, right) => left.position - right.position);

/**
 * Late inserts: a message can be written into a channel inside or below
 * the span the app already read. The Slack history copy does it
 * (`slackHistory.ts` in `@zeke/db`): a link to a channel that already has
 * messages copies Slack's history among them by time, each copied message
 * at an even position below the link's place, written later, newest
 * first, each stamped with a change of its own, so the catch-up of
 * changes (`?changedAfter=` by position) brings them. A run claims every
 * main-list message in its span, so a changed message the app does not
 * hold whose position lies inside the run can only be such a late insert:
 * it is added, in the state and in the cache alike, or the run would
 * claim a message it does not hold. So is a plain reply inside the span
 * its thread is known for (`[knownFrom, run.last]`). A main-list message
 * below the run tells only that older messages exist (the run's
 * `hasOlder`): the older pages bring it. Anything else (a plain reply of
 * a thread the app knows nothing of, a message past the run, a deleted
 * one, a copy read with no position) is left out; a deleted copy inside
 * the span is the cache's tombstone, a rule of its own (`applyChange` in
 * `cacheMessages.ts`).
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
  run: PositionSpan | undefined,
  message: Message,
  threadKnownFrom: Position | undefined,
): LateMessagePlace => {
  if (run === undefined || !isPlaced(message) || isDroppedMessage(message)) {
    return "ignore";
  }
  const position = positionOf(message);
  const inMainList = isMainListMessage(message);
  if (position < run.first) {
    return inMainList ? "older" : "ignore";
  }
  if (position > run.last) {
    return "ignore";
  }
  if (inMainList) {
    return "add";
  }
  return threadKnownFrom !== undefined && position >= threadKnownFrom ? "add" : "ignore";
};
