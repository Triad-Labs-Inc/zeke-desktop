import type { Message, MessagePage, ThreadPage } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  beforePageStretch,
  changesKnownAfter,
  changesKnownAfterFeed,
  feedPageStretch,
  joinRun,
  knowledgeAfterThreadPage,
  liesPastRun,
  messagesInSpan,
  newestPageStretch,
  runAfter,
  sentStretch,
  summaryGoesWhole,
  threadPageClaim,
} from "../src/main/cache/messageRuns.ts";

const channelId = "20000000-0000-4000-8000-000000000001";

const message = (sequence: number): Message => ({
  _tag: "Message",
  id: `00000003-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
  channelId,
  sequence,
  clientMessageId: `00000004-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
  author: null,
  text: `Message ${sequence}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + sequence * 1000),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

const page = (sequences: ReadonlyArray<number>, latestSequence: number): MessagePage => ({
  _tag: "MessagePage",
  messages: sequences.map(message),
  latestSequence,
  hasMore: false,
});

const mainList = (first: number, last: number) => ({
  span: { first, last },
  kind: "page" as const,
});

const everything = (first: number, last: number) => ({
  span: { first, last },
  kind: "feed" as const,
});

describe("joinRun", () => {
  it("merges what overlaps or touches the run, replaces it after a gap, ignores before one", () => {
    const run = { first: 10, last: 20 };
    expect(joinRun(undefined, mainList(5, 6))).toBe("replace");
    expect(joinRun(run, everything(21, 25))).toBe("merge");
    expect(joinRun(run, mainList(5, 9))).toBe("merge");
    expect(joinRun(run, mainList(12, 14))).toBe("merge");
    expect(joinRun(run, everything(1, 30))).toBe("merge");
    expect(joinRun(run, everything(22, 25))).toBe("replace");
    expect(joinRun(run, mainList(1, 8))).toBe("ignore");
  });

  it("never extends the run's last by a stretch read without replies: it replaces the run", () => {
    const run = { first: 10, last: 20 };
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
    expect(joinRun({ first: 10, last: 20 }, everything(21, 20))).toBe("ignore");
  });
});

describe("the stretch of each page", () => {
  it("a newest page reaching past the run replaces it, from its first message to the latest", () => {
    const run = { first: 1, last: 40 };
    // Rows 41 to 59 are plain replies the page leaves out.
    const stretch = newestPageStretch(page([30, 35, 60], 75));
    expect(stretch.span).toEqual({ first: 30, last: 75 });
    expect(stretch.kind).toBe("page");
    const change = joinRun(run, stretch);
    expect(change).toBe("replace");
    expect(runAfter(run, stretch.span, change)).toEqual({ first: 30, last: 75 });
  });

  it("a before page merges, from its first message to the one before", () => {
    const run = { first: 30, last: 75 };
    const stretch = beforePageStretch(page([12, 20, 25], 75), 30);
    expect(stretch.span).toEqual({ first: 12, last: 29 });
    const change = joinRun(run, stretch);
    expect(change).toBe("merge");
    expect(runAfter(run, stretch.span, change)).toEqual({ first: 12, last: 75 });
  });

  it("a feed page extends the run's last, from after where it read to its last message while more follow", () => {
    const run = { first: 30, last: 75 };
    const stretch = feedPageStretch({ ...page([76, 77, 78], 90), hasMore: true }, 75);
    expect(stretch.span).toEqual({ first: 76, last: 78 });
    expect(stretch.kind).toBe("feed");
    const change = joinRun(run, stretch);
    expect(change).toBe("merge");
    expect(runAfter(run, stretch.span, change)).toEqual({ first: 30, last: 78 });
    // An empty feed page with nothing after where it read claims nothing.
    expect(joinRun(run, feedPageStretch(page([], 75), 75))).toBe("ignore");
  });

  it("a feed page with nothing more reaches the latest sequence, past messages hidden at the end", () => {
    const run = { first: 30, last: 75 };
    // 77 and 78 were deleted with no reply left: the page leaves them out.
    const stretch = feedPageStretch(page([76], 78), 75);
    expect(stretch.span).toEqual({ first: 76, last: 78 });
    expect(runAfter(run, stretch.span, joinRun(run, stretch))).toEqual({ first: 30, last: 78 });
    // Nothing but hidden messages after where it read: it still claims them.
    const hidden = feedPageStretch(page([], 78), 75);
    expect(hidden.span).toEqual({ first: 76, last: 78 });
    expect(runAfter(run, hidden.span, joinRun(run, hidden))).toEqual({ first: 30, last: 78 });
    // The person's next send then continues the run.
    expect(joinRun({ first: 30, last: 78 }, sentStretch(message(79)))).toBe("merge");
  });

  it("a send's answer merges where it touches the run, and never replaces or starts one", () => {
    const run = { first: 30, last: 75 };
    expect(joinRun(run, sentStretch(message(76)))).toBe("merge");
    expect(runAfter(run, { first: 76, last: 76 }, "merge")).toEqual({ first: 30, last: 76 });
    expect(joinRun(run, sentStretch(message(50)))).toBe("merge");
    expect(runAfter(run, { first: 50, last: 50 }, "merge")).toBe(run);
    // Past the run with a gap: left out, where a feed page would replace it.
    expect(liesPastRun(run, { first: 78, last: 78 })).toBe(true);
    expect(joinRun(run, sentStretch(message(78)))).toBe("ignore");
    expect(joinRun(run, everything(78, 78))).toBe("replace");
    // No run yet: left out, where a page would start one.
    expect(joinRun(undefined, sentStretch(message(5)))).toBe("ignore");
    expect(joinRun(undefined, mainList(5, 5))).toBe("replace");
  });

  it("tells a span past the run with a gap from one that touches it", () => {
    const run = { first: 30, last: 75 };
    expect(liesPastRun(run, { first: 76, last: 80 })).toBe(false);
    expect(liesPastRun(run, { first: 50, last: 80 })).toBe(false);
    expect(liesPastRun(run, { first: 77, last: 77 })).toBe(true);
  });

  it("keeps only the rows inside the span a stretch claims, each once, in order", () => {
    const stretch = {
      span: { first: 5, last: 8 },
      kind: "feed" as const,
      messages: [message(9), message(6), message(5), message(6), message(4)],
    };
    expect(messagesInSpan(stretch, channelId).map((entry) => entry.sequence)).toEqual([5, 6]);
    expect(messagesInSpan(stretch, "another")).toEqual([]);
  });
});

const threadPage = (
  parentSequence: number,
  replies: ReadonlyArray<number>,
  latestSequence: number,
  hasMore: boolean,
): ThreadPage => ({
  _tag: "ThreadPage",
  parent: message(parentSequence),
  replies: replies.map(message),
  latestSequence,
  hasMore,
});

describe("what a thread page does to what is known of a thread", () => {
  it("claims from its first reply, or the parent's next sequence when nothing is older", () => {
    expect(threadPageClaim(threadPage(10, [40, 50], 60, true), undefined)).toEqual({
      first: 40,
      last: 60,
    });
    expect(threadPageClaim(threadPage(10, [40, 50], 60, false), undefined)).toEqual({
      first: 11,
      last: 60,
    });
    // An older page ends just before where it read.
    expect(threadPageClaim(threadPage(10, [20, 30], 60, true), 40)).toEqual({
      first: 20,
      last: 39,
    });
  });

  it("a page that reaches the run's end sets what is known, the smaller first wins", () => {
    expect(knowledgeAfterThreadPage(undefined, 60, { first: 40, last: 60 })).toBe(40);
    expect(knowledgeAfterThreadPage(undefined, 60, { first: 40, last: 70 })).toBe(40);
    expect(knowledgeAfterThreadPage(30, 60, { first: 40, last: 65 })).toBe(30);
    expect(knowledgeAfterThreadPage(50, 60, { first: 40, last: 60 })).toBe(40);
  });

  it("a late or older page joins only what is known and touches; otherwise it is ignored", () => {
    // Touching what is known, from below.
    expect(knowledgeAfterThreadPage(40, 60, { first: 20, last: 39 })).toBe(20);
    expect(knowledgeAfterThreadPage(40, 60, { first: 20, last: 50 })).toBe(20);
    // A gap between it and what is known.
    expect(knowledgeAfterThreadPage(40, 60, { first: 20, last: 30 })).toBeUndefined();
    // Nothing known, and it does not reach the run's end (a late answer).
    expect(knowledgeAfterThreadPage(undefined, 60, { first: 20, last: 55 })).toBeUndefined();
  });

  it("a late page joins what the feed covered since the thread opened, with no reply in it", () => {
    // The thread opened with the run at 50; feed pages brought 51 to 70,
    // none a reply of it, so it is known from 51 (`threadAfterStretch`).
    const coveredByFeed = knowledgeAfterThreadPage(undefined, 60, { first: 51, last: 60 });
    expect(coveredByFeed).toBe(51);
    expect(knowledgeAfterThreadPage(coveredByFeed, 70, { first: 61, last: 70 })).toBe(51);
    // Its first page, read when the channel was at 55: it touches, and joins.
    expect(knowledgeAfterThreadPage(51, 70, { first: 11, last: 55 })).toBe(11);
    // One read at 50, as the thread opened, touches too.
    expect(knowledgeAfterThreadPage(51, 70, { first: 11, last: 50 })).toBe(11);
    // One read before that has a real gap: ignored, and asked again.
    expect(knowledgeAfterThreadPage(51, 70, { first: 11, last: 45 })).toBeUndefined();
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
    const newest: MessagePage = {
      _tag: "MessagePage",
      messages: [message(1), message(2)],
      latestSequence: 2,
      latestChange: 3,
      hasMore: false,
    };
    expect(newestPageStretch(newest).latestChange).toBe(3);
    expect(feedPageStretch(newest, 0).latestChange).toBe(3);
    expect(beforePageStretch(newest, 3).latestChange).toBe(3);
    expect(sentStretch(message(3)).latestChange).toBeUndefined();
    expect(joinRun({ first: 1, last: 2 }, newestPageStretch(newest))).toBe("merge");
    expect(joinRun({ first: 1, last: 2 }, newestPageStretch(newest, true))).toBe("replace");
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
