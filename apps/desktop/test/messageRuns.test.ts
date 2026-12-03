import type { Message, MessagePage, ThreadPage } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  asPosition,
  asSequence,
  beforePageStretch,
  changesKnownAfter,
  changesKnownAfterFeed,
  feedPageStretch,
  joinRun,
  knowledgeAfterThreadPage,
  lastSequenceAfter,
  lateMessagePlace,
  liesPastRun,
  messagesInSpan,
  newestPageStretch,
  type PlacedMessage,
  type PositionedPage,
  type PositionedThreadPage,
  positionedPageOf,
  positionedThreadPageOf,
  type PositionSpan,
  runAfter,
  runUnlessPast,
  sentStretch,
  sentStretchAfter,
  summaryGoesWhole,
  threadPageClaim,
} from "../src/main/cache/messageRuns.ts";
import { pageBelowRun } from "../src/main/messages/changeCatchUp.ts";

const channelId = "20000000-0000-4000-8000-000000000001";

/**
 * The message at `position`, with sequence `sequence`: the same number
 * unless a test says otherwise, since a channel's own messages take
 * positions in the order of their sequences. Copied history does not.
 */
const message = (position: number, sequence = position): PlacedMessage => ({
  _tag: "Message",
  id: `00000003-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
  channelId,
  sequence,
  position,
  clientMessageId: `00000004-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
  author: null,
  text: `Message ${sequence}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + position * 1000),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

const page = (positions: ReadonlyArray<number>, latestPosition: number): PositionedPage => ({
  _tag: "MessagePage",
  messages: positions.map((position) => message(position)),
  latestSequence: latestPosition,
  latestPosition,
  hasMore: false,
});

const span = (first: number, last: number): PositionSpan => ({
  first: asPosition(first),
  last: asPosition(last),
});

const at = (position: number) => asPosition(position);

const mainList = (first: number, last: number) => ({
  span: span(first, last),
  kind: "page" as const,
});

const everything = (first: number, last: number) => ({
  span: span(first, last),
  kind: "feed" as const,
});

/** {@link knowledgeAfterThreadPage} over plain numbers. */
const known = (knownFrom: number | undefined, runLast: number, claim: PositionSpan) =>
  knowledgeAfterThreadPage(knownFrom === undefined ? undefined : at(knownFrom), at(runLast), claim);

describe("joinRun", () => {
  it("merges what overlaps or touches the run, replaces it after a gap, ignores before one", () => {
    const run = span(10, 20);
    expect(joinRun(undefined, mainList(5, 6))).toBe("replace");
    expect(joinRun(run, everything(21, 25))).toBe("merge");
    expect(joinRun(run, mainList(5, 9))).toBe("merge");
    expect(joinRun(run, mainList(12, 14))).toBe("merge");
    expect(joinRun(run, everything(1, 30))).toBe("merge");
    expect(joinRun(run, everything(22, 25))).toBe("replace");
    expect(joinRun(run, mainList(1, 8))).toBe("ignore");
  });

  it("never extends the run's last by a stretch read without replies: it replaces the run", () => {
    const run = span(10, 20);
    // The newest page that reaches past the run, even overlapping it.
    expect(joinRun(run, mainList(15, 30))).toBe("replace");
    expect(joinRun(run, mainList(21, 30))).toBe("replace");
    // The same page up to where the run ends merges.
    expect(joinRun(run, mainList(15, 20))).toBe("merge");
    // A stretch that holds replies extends it.
    expect(joinRun(run, everything(15, 30))).toBe("merge");
  });

  it("changes nothing for a stretch that claims nothing", () => {
    expect(joinRun(undefined, mainList(1, 0))).toBe("ignore");
    expect(joinRun(span(10, 20), everything(21, 20))).toBe("ignore");
  });
});

describe("the stretch of each page", () => {
  it("a newest page reaching past the run replaces it, from its first message to the latest", () => {
    const run = span(1, 40);
    // Rows 41 to 59 are plain replies the page leaves out.
    const stretch = newestPageStretch({ ...page([30, 35, 60], 75), hasMore: true });
    expect(stretch.span).toEqual(span(30, 75));
    expect(stretch.kind).toBe("page");
    const change = joinRun(run, stretch);
    expect(change).toBe("replace");
    expect(runAfter(run, stretch.span, change)).toEqual(span(30, 75));
  });

  it("a before page merges, from its first message to the one before", () => {
    const run = span(30, 75);
    const stretch = beforePageStretch({ ...page([12, 20, 25], 75), hasMore: true }, at(30));
    expect(stretch.span).toEqual(span(12, 29));
    const change = joinRun(run, stretch);
    expect(change).toBe("merge");
    expect(runAfter(run, stretch.span, change)).toEqual(span(12, 75));
  });

  it("a page that says nothing is older claims from the channel's start, position 1", () => {
    // A position is a time: the first message's never says it is the first.
    expect(newestPageStretch(page([300, 500], 500)).span).toEqual(span(1, 500));
    expect(beforePageStretch(page([300, 500], 900), at(700)).span).toEqual(span(1, 699));
    // An empty channel claims nothing.
    expect(joinRun(undefined, newestPageStretch(page([], 0)))).toBe("ignore");
  });

  it("a feed page extends the run's last, from after where it read to its last message while more follow", () => {
    const run = span(30, 75);
    const stretch = feedPageStretch({ ...page([76, 77, 78], 90), hasMore: true }, at(75));
    expect(stretch.span).toEqual(span(76, 78));
    expect(stretch.kind).toBe("feed");
    const change = joinRun(run, stretch);
    expect(change).toBe("merge");
    expect(runAfter(run, stretch.span, change)).toEqual(span(30, 78));
    // An empty feed page with nothing after where it read claims nothing.
    expect(joinRun(run, feedPageStretch(page([], 75), at(75)))).toBe("ignore");
  });

  it("a feed page with nothing more reaches the largest position, past messages hidden at the end", () => {
    const run = span(30, 75);
    // 77 and 78 were deleted with no reply left: the page leaves them out.
    const stretch = feedPageStretch(page([76], 78), at(75));
    expect(stretch.span).toEqual(span(76, 78));
    expect(runAfter(run, stretch.span, joinRun(run, stretch))).toEqual(span(30, 78));
    // Nothing but hidden messages after where it read: it still claims them.
    const hidden = feedPageStretch(page([], 78), at(75));
    expect(hidden.span).toEqual(span(76, 78));
    expect(runAfter(run, hidden.span, joinRun(run, hidden))).toEqual(span(30, 78));
    // The person's next send then continues the run.
    expect(joinRun(span(30, 78), sentStretch(message(79)))).toBe("merge");
  });

  it("a send's answer merges where it touches the run, and never replaces or starts one", () => {
    const run = span(30, 75);
    expect(joinRun(run, sentStretch(message(76)))).toBe("merge");
    expect(runAfter(run, span(76, 76), "merge")).toEqual(span(30, 76));
    expect(joinRun(run, sentStretch(message(50)))).toBe("merge");
    expect(runAfter(run, span(50, 50), "merge")).toBe(run);
    // Past the run with a gap: left out, where a feed page would replace it.
    expect(liesPastRun(run, span(78, 78))).toBe(true);
    expect(joinRun(run, sentStretch(message(78)))).toBe("ignore");
    expect(joinRun(run, everything(78, 78))).toBe("replace");
    // No run yet: left out, where a page would start one.
    expect(joinRun(undefined, sentStretch(message(5)))).toBe("ignore");
    expect(joinRun(undefined, mainList(5, 5))).toBe("replace");
  });

  it("tells a span past the run with a gap from one that touches it", () => {
    const run = span(30, 75);
    expect(liesPastRun(run, span(76, 80))).toBe(false);
    expect(liesPastRun(run, span(50, 80))).toBe(false);
    expect(liesPastRun(run, span(77, 77))).toBe(true);
  });

  it("gives the run only when there is one and the span does not lie past it", () => {
    const run = span(30, 75);
    expect(runUnlessPast(undefined, span(5, 5))).toBeUndefined();
    expect(runUnlessPast(run, span(77, 80))).toBeUndefined();
    expect(runUnlessPast(run, span(76, 80))).toBe(run);
    expect(runUnlessPast(run, span(50, 60))).toBe(run);
    // Before the run, with a gap: not past it (`joinRun` ignores it).
    expect(runUnlessPast(run, span(1, 10))).toBe(run);
  });

  it("keeps only the rows inside the span a stretch claims, each once, in order", () => {
    const stretch = {
      span: span(5, 8),
      kind: "feed" as const,
      messages: [message(9), message(6), message(5), message(6), message(4)],
    };
    expect(messagesInSpan(stretch, channelId).map((entry) => entry.sequence)).toEqual([5, 6]);
    expect(messagesInSpan(stretch, "another")).toEqual([]);
  });
});

const threadPage = (
  parentPosition: number,
  replies: ReadonlyArray<number>,
  latestPosition: number,
  hasMore: boolean,
): PositionedThreadPage => ({
  _tag: "ThreadPage",
  parent: message(parentPosition),
  replies: replies.map((position) => message(position)),
  latestSequence: latestPosition,
  latestPosition,
  hasMore,
});

describe("what a thread page does to what is known of a thread", () => {
  it("claims from its first reply, or just past the parent's position when nothing is older", () => {
    expect(threadPageClaim(threadPage(10, [40, 50], 60, true), undefined)).toEqual({
      first: 40,
      last: 60,
    });
    expect(threadPageClaim(threadPage(10, [40, 50], 60, false), undefined)).toEqual({
      first: 11,
      last: 60,
    });
    // An older page ends just before where it read.
    expect(
      threadPageClaim(threadPage(10, [20, 30], 60, true), {
        sequence: asSequence(4),
        position: at(40),
      }),
    ).toEqual({
      first: 20,
      last: 39,
    });
  });

  it("a page that reaches the run's end sets what is known, the smaller first wins", () => {
    expect(known(undefined, 60, span(40, 60))).toBe(40);
    expect(known(undefined, 60, span(40, 70))).toBe(40);
    expect(known(30, 60, span(40, 65))).toBe(30);
    expect(known(50, 60, span(40, 60))).toBe(40);
  });

  it("a late or older page joins only what is known and touches; otherwise it is ignored", () => {
    // Touching what is known, from below.
    expect(known(40, 60, span(20, 39))).toBe(20);
    expect(known(40, 60, span(20, 50))).toBe(20);
    // A gap between it and what is known.
    expect(known(40, 60, span(20, 30))).toBeUndefined();
    // Nothing known, and it does not reach the run's end (a late answer).
    expect(known(undefined, 60, span(20, 55))).toBeUndefined();
  });

  it("a late page joins what the feed covered since the thread opened, with no reply in it", () => {
    // The thread opened with the run at 50; feed pages brought 51 to 70,
    // none a reply of it, so it is known from 51 (`threadAfterStretch`).
    const coveredByFeed = known(undefined, 60, span(51, 60));
    expect(coveredByFeed).toBe(51);
    expect(known(coveredByFeed, 70, span(61, 70))).toBe(51);
    // Its first page, read when the channel was at 55: it touches, and joins.
    expect(known(51, 70, span(11, 55))).toBe(11);
    // One read at 50, as the thread opened, touches too.
    expect(known(51, 70, span(11, 50))).toBe(11);
    // One read before that has a real gap: ignored, and asked again.
    expect(known(51, 70, span(11, 45))).toBeUndefined();
  });
});

/** A stretch read at `latestChange`, as far as what is known of changes cares. */
const readAt = (latestChange: number) => ({ latestChange });

describe("what a run knows of its changes", () => {
  it("starts at a stretch's latestChange when it starts or replaces the run", () => {
    expect(changesKnownAfter(undefined, "replace", readAt(7))).toBe(7);
    expect(changesKnownAfter(12, "replace", readAt(3))).toBe(3);
    // A server from before edits says nothing: 0.
    expect(changesKnownAfter(12, "replace", {})).toBe(0);
  });

  it("is lowered by a stretch merged that is older, never raised by one", () => {
    expect(changesKnownAfter(5, "merge", readAt(9))).toBe(5);
    expect(changesKnownAfter(5, "merge", readAt(2))).toBe(2);
    // A send's answer is as fresh as any: it lowers nothing.
    expect(changesKnownAfter(5, "merge", {})).toBe(5);
    expect(changesKnownAfter(5, "ignore", readAt(1))).toBe(5);
  });

  it("moves forward only by an answer that covers the changes from what is known", () => {
    // A page of changes after 4, up to 9.
    expect(changesKnownAfterFeed(4, 4, 9)).toBe(9);
    // Known further meanwhile (the person's own edit): the larger.
    expect(changesKnownAfterFeed(10, 4, 9)).toBe(10);
    // Lowered meanwhile by a page: stays, to be asked again from there.
    expect(changesKnownAfterFeed(2, 4, 9)).toBe(2);
    // An edit's answer, change 6: contiguous from 5 only.
    expect(changesKnownAfterFeed(5, 5, 6)).toBe(6);
    expect(changesKnownAfterFeed(4, 5, 6)).toBe(4);
  });

  it("is carried by the pages' stretches, and a fresh newest page replaces any run", () => {
    const newest: PositionedPage = {
      _tag: "MessagePage",
      messages: [message(1), message(2)],
      latestSequence: 2,
      latestPosition: 2,
      latestChange: 3,
      hasMore: false,
    };
    expect(newestPageStretch(newest).latestChange).toBe(3);
    expect(feedPageStretch(newest, at(0)).latestChange).toBe(3);
    expect(beforePageStretch(newest, at(3)).latestChange).toBe(3);
    expect(sentStretch(message(3)).latestChange).toBeUndefined();
    expect(joinRun(span(1, 2), newestPageStretch(newest))).toBe("merge");
    expect(joinRun(span(1, 2), newestPageStretch(newest, true))).toBe("replace");
  });
});

/** A message the Slack history copy wrote, at `position` (even) with sequence `sequence`. */
const copied = (position: number, sequence: number): PlacedMessage => ({
  ...message(position, sequence),
  copiedFromSlack: true,
});

describe("a run by position", () => {
  it("holds Slack's history copied among the channel's messages in order of time, not sequence", () => {
    // The channel's own at 101, 301 and 501 (sequences 1 to 3); history
    // copied after the link, with sequences above them, lands between.
    const stretch = feedPageStretch(
      {
        ...page([], 501),
        messages: [
          message(101, 1),
          copied(250, 41),
          message(301, 2),
          copied(200, 42),
          message(501, 3),
        ],
      },
      at(100),
    );
    expect(stretch.span).toEqual(span(101, 501));
    const inSpan = messagesInSpan(stretch, channelId);
    expect(inSpan.map((entry) => entry.position)).toEqual([101, 200, 250, 301, 501]);
    expect(inSpan.map((entry) => entry.sequence)).toEqual([1, 42, 41, 2, 3]);
  });

  it("leaves a send past the run's end out: a position is a time, so the gap may hold others' messages", () => {
    const run = span(101, 301);
    // The next position by time, far past the run's end.
    expect(joinRun(run, sentStretch(message(9_001, 3)))).toBe("ignore");
    // A feed page after the run takes it with whatever came between.
    expect(joinRun(run, everything(302, 9_001))).toBe("merge");
  });
});

describe("a send's answer with the next sequence", () => {
  const run = span(101, 301);
  // Read with the run's end: the channel's latest sequence was 7.
  const last = asSequence(7);

  it("joins the run from just past its end when it took the next sequence", () => {
    const stretch = sentStretchAfter(run, last, message(9_001, 8));
    expect(stretch.span).toEqual(span(302, 9_001));
    expect(joinRun(run, stretch)).toBe("merge");
    expect(runAfter(run, stretch.span, "merge")).toEqual(span(101, 9_001));
    expect(lastSequenceAfter(run, last, stretch, "merge", span(101, 9_001))).toBe(8);
  });

  it("waits for the page after the run when anything came between, or nothing is known", () => {
    // Someone posted between: sequence 9, not 8.
    expect(joinRun(run, sentStretchAfter(run, last, message(9_001, 9)))).toBe("ignore");
    expect(joinRun(run, sentStretchAfter(run, undefined, message(9_001, 8)))).toBe("ignore");
    expect(joinRun(undefined, sentStretchAfter(undefined, last, message(9_001, 8)))).toBe("ignore");
  });

  it("is known only while the run ends where it was read, and forgotten when the end moves otherwise", () => {
    const newest = newestPageStretch({ ...page([200, 301], 301), latestSequence: 7 });
    expect(newest.lastSequence).toBe(7);
    expect(lastSequenceAfter(undefined, undefined, newest, "replace", newest.span)).toBe(7);
    // A feed page that ends at its last message (more follow) knows none.
    const more = feedPageStretch({ ...page([350, 400], 900), hasMore: true }, at(301));
    expect(more.lastSequence).toBeUndefined();
    expect(lastSequenceAfter(run, last, more, "merge", span(101, 400))).toBeUndefined();
    // A feed page that reaches the largest position knows it.
    const done = feedPageStretch({ ...page([350], 400), latestSequence: 12 }, at(301));
    expect(lastSequenceAfter(run, last, done, "merge", span(101, 400))).toBe(12);
    // An older page leaves the end where it was: kept.
    const older = beforePageStretch({ ...page([50], 301), hasMore: true }, at(101));
    expect(lastSequenceAfter(run, last, older, "merge", span(50, 301))).toBe(7);
  });
});

/** A page as an older server answers it: with or without `latestPosition` and positions. */
const legacy = (latestPosition: number | undefined, positions: boolean): MessagePage => ({
  _tag: "MessagePage",
  messages: [message(101, 1), message(301, 2)].map((entry) => {
    if (positions) {
      return entry;
    }
    const { position: _position, ...bySequence } = entry;
    return bySequence;
  }),
  latestSequence: 2,
  ...(latestPosition === undefined ? {} : { latestPosition }),
  hasMore: false,
});

describe("a page from an older server", () => {
  it("is no page by position without latestPosition, or with a message that has no position", () => {
    expect(positionedPageOf(legacy(undefined, true))).toBeUndefined();
    expect(positionedPageOf(legacy(301, false))).toBeUndefined();
    expect(positionedPageOf(legacy(undefined, false))).toBeUndefined();
    expect(positionedPageOf(legacy(301, true))?.latestPosition).toBe(301);
  });

  it("nor is a thread's page", () => {
    const thread: ThreadPage = {
      _tag: "ThreadPage",
      parent: message(101, 1),
      replies: [message(301, 2)],
      latestSequence: 2,
      hasMore: false,
    };
    expect(positionedThreadPageOf(thread)).toBeUndefined();
    expect(positionedThreadPageOf({ ...thread, latestPosition: 301 })?.latestPosition).toBe(301);
    const { position: _position, ...parentBySequence } = message(101, 1);
    expect(
      positionedThreadPageOf({ ...thread, parent: parentBySequence, latestPosition: 301 }),
    ).toBeUndefined();
  });
});

/** A plain reply at `position` to the parent at 110. */
const plainReplyAt = (position: number, sequence: number): PlacedMessage => ({
  ...message(position, sequence),
  reply: {
    parentMessageId: message(110, 1).id,
    parentSequence: 1,
    parentPosition: 110,
    parentExcerpt: "",
    parentExcerptCut: false,
    alsoInChannel: false,
    thread: {
      replyCount: 1,
      lastReplyAt: DateTime.makeUnsafe(0),
      lastReplySequence: sequence,
      recentRepliers: [],
      following: false,
      lastSeenSequence: 0,
    },
  },
});

describe("late inserts by position", () => {
  const run = span(100, 300);
  it("adds a copied message inside the run, whatever its sequence, and says older ones exist below it", () => {
    expect(lateMessagePlace(run, copied(200, 900), undefined)).toBe("add");
    expect(lateMessagePlace(run, copied(50, 901), undefined)).toBe("older");
    expect(lateMessagePlace(run, copied(400, 902), undefined)).toBe("ignore");
    expect(lateMessagePlace(undefined, copied(200, 900), undefined)).toBe("ignore");
  });

  it("adds a plain reply only inside the span its thread is known for", () => {
    expect(lateMessagePlace(run, plainReplyAt(200, 903), at(150))).toBe("add");
    expect(lateMessagePlace(run, plainReplyAt(200, 903), at(250))).toBe("ignore");
    expect(lateMessagePlace(run, plainReplyAt(200, 903), undefined)).toBe("ignore");
  });

  it("never places a copy read with no position, or a deleted one", () => {
    const { position: _position, ...bySequence }: Message = copied(200, 900);
    expect(lateMessagePlace(run, bySequence, undefined)).toBe("ignore");
    expect(
      lateMessagePlace(run, { ...copied(200, 900), deletedAt: DateTime.makeUnsafe(0) }, undefined),
    ).toBe("ignore");
  });

  it("counts a page of changes as below the run only when every row is the copy's, below it by position", () => {
    expect(pageBelowRun(run, channelId, [copied(50, 900), copied(80, 901)])).toBe(true);
    expect(pageBelowRun(run, channelId, [copied(50, 900), copied(200, 901)])).toBe(false);
    expect(pageBelowRun(run, channelId, [copied(50, 900), message(60, 2)])).toBe(false);
    const { position: _position, ...bySequence }: Message = copied(50, 900);
    expect(pageBelowRun(run, channelId, [bySequence])).toBe(false);
    expect(pageBelowRun(undefined, channelId, [copied(50, 900)])).toBe(false);
  });
});

describe("Whether a parent's copy brings its thread's summary whole", () => {
  // [what is held, the copy, whether the held last reply is known deleted, the answer, why]
  const cases: ReadonlyArray<
    readonly [
      held: { change: number; lastReply: number | undefined },
      copy: { change: number; lastReply: number | undefined },
      heldLastReplyDeleted: boolean,
      whole: boolean,
      why: string,
    ]
  > = [
    // The held last reply known deleted: any changed copy naming another last reply.
    [
      { change: 3, lastReply: 9 },
      { change: 1, lastReply: 7 },
      true,
      true,
      "older change, another reply",
    ],
    [{ change: 3, lastReply: 9 }, { change: 5, lastReply: undefined }, true, true, "no reply left"],
    [
      { change: 3, lastReply: 9 },
      { change: 0, lastReply: 7 },
      true,
      false,
      "never changed: read before",
    ],
    [
      { change: 3, lastReply: 9 },
      { change: 5, lastReply: 9 },
      true,
      false,
      "still names the deleted one",
    ],
    // A held summary with no last reply: the deleted flag cannot apply.
    [
      { change: 3, lastReply: undefined },
      { change: 4, lastReply: 2 },
      true,
      true,
      "newer, held none",
    ],
    [
      { change: 3, lastReply: undefined },
      { change: 3, lastReply: 2 },
      true,
      false,
      "not newer, held none",
    ],
    // Otherwise only a newer copy that names no earlier last reply.
    [{ change: 3, lastReply: 9 }, { change: 4, lastReply: 9 }, false, true, "newer, same reply"],
    [{ change: 3, lastReply: 9 }, { change: 4, lastReply: 12 }, false, true, "newer, later reply"],
    [
      { change: 3, lastReply: 9 },
      { change: 4, lastReply: 7 },
      false,
      false,
      "newer, earlier reply",
    ],
    [
      { change: 3, lastReply: 9 },
      { change: 4, lastReply: undefined },
      false,
      false,
      "newer, no reply",
    ],
    [{ change: 3, lastReply: 9 }, { change: 3, lastReply: 12 }, false, false, "same change"],
    [{ change: 3, lastReply: 9 }, { change: 2, lastReply: 12 }, false, false, "older change"],
    [
      { change: 0, lastReply: undefined },
      { change: 1, lastReply: undefined },
      false,
      true,
      "newer, none either side",
    ],
  ];
  it.each(cases)("%o over %o, deleted %s: %s (%s)", (held, copy, deleted, whole) => {
    expect(summaryGoesWhole(held, copy, deleted)).toBe(whole);
  });
});
