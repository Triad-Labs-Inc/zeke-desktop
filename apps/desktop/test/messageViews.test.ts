import type { Message, ThreadSummary } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import { repliesInSpan } from "../src/main/cache/messageRuns.ts";
import {
  mergeSummaries,
  summariesIn,
  toMessageView,
  withNewerSummaries,
  withSummariesKeptFrom,
  withThreadSeen,
} from "../src/main/messages/messageViews.ts";

/** Threads' summaries on the messages as the window gets them (`messageViews.ts`). */

const uuid = (sequence: number) => `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
const at = (sequence: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + sequence * 1000);

const summary = (count: number, last: number): ThreadSummary => ({
  replyCount: count,
  lastReplyAt: at(last),
  lastReplySequence: last,
  recentRepliers: [],
  following: false,
  lastSeenSequence: 0,
});

const message = (sequence: number, thread: ThreadSummary | null = null): Message => ({
  _tag: "Message",
  id: uuid(sequence),
  channelId: "20000000-0000-4000-8000-000000000001",
  sequence,
  clientMessageId: uuid(sequence + 100_000),
  author: { _tag: "Person", userId: "grace", name: "Grace", image: null },
  text: `Message ${sequence}`,
  createdAt: at(sequence),
  event: null,
  thread,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

const reply = (sequence: number, parent: number, thread: ThreadSummary): Message => ({
  ...message(sequence),
  reply: {
    parentMessageId: uuid(parent),
    parentSequence: parent,
    parentExcerpt: `Message ${parent}`,
    parentExcerptCut: false,
    alsoInChannel: false,
    thread,
  },
});

const views = (messages: ReadonlyArray<Message>) =>
  messages.map((entry) => toMessageView(entry, "ada"));

const countsOf = (list: ReadonlyArray<{ readonly thread: { replyCount: number } | null }>) =>
  list.map((entry) => entry.thread?.replyCount ?? 0);

describe("withNewerSummaries", () => {
  // Every other message, so the list has gaps, as a main list does.
  const list = views(Array.from({ length: 200 }, (_, index) => message(index * 2 + 1)));

  it("finds each parent by its sequence and copies only when a summary is newer", () => {
    const told = summariesIn(
      [reply(500, 7, summary(2, 500)), reply(501, 399, summary(1, 501))],
      "ada",
    );
    const next = withNewerSummaries(list, told, "ada");
    expect(next).not.toBe(list);
    expect(next[3]?.thread?.replyCount).toBe(2);
    expect(next[199]?.thread?.replyCount).toBe(1);
    // Every other message is the very same object.
    expect(next.filter((entry, index) => entry === list[index])).toHaveLength(198);
    // An older summary, or one of a parent not loaded, changes nothing.
    expect(
      withNewerSummaries(next, summariesIn([reply(400, 7, summary(1, 400))], "ada"), "ada"),
    ).toBe(next);
    expect(
      withNewerSummaries(next, summariesIn([reply(600, 8, summary(1, 600))], "ada"), "ada"),
    ).toBe(next);
  });

  it("takes no summary for a message whose sequence matches but whose id does not", () => {
    const told = new Map(
      [...summariesIn([reply(500, 7, summary(2, 500))], "ada")].map(([, summaryTold]) => [
        "other",
        summaryTold,
      ]),
    );
    expect(withNewerSummaries(list, told, "ada")).toBe(list);
  });
});

describe("withSummariesKeptFrom", () => {
  it("keeps a newer summary the replaced list held, by sequence, and the page's when newer", () => {
    const known = views([message(1), message(2, summary(3, 9)), message(4, summary(1, 5))]);
    const incoming = views([message(2, summary(2, 8)), message(4, summary(2, 6)), message(10)]);
    expect(countsOf(withSummariesKeptFrom(incoming, known, "ada"))).toEqual([3, 2, 0]);
    const same = views([message(4, summary(1, 5)), message(10)]);
    expect(withSummariesKeptFrom(same, known, "ada")).toBe(same);
  });
});

/** Ada's question, at reply `last`, Grace's reply newest, seen up to `seen`. */
const followed = (last: number, seen: number, following = true): ThreadSummary => ({
  ...summary(1, last),
  recentRepliers: [{ userId: "grace", name: "Grace" }],
  following,
  lastSeenSequence: seen,
});
const threadOf = (thread: ThreadSummary) => views([message(7, thread)])[0]?.thread ?? null;

describe("a thread's seen position and New", () => {
  it("is New for a followed thread with someone else's reply past what was seen", () => {
    expect(threadOf(followed(9, 7))?.hasNew).toBe(true);
    expect(threadOf(followed(9, 9))?.hasNew).toBe(false);
    expect(threadOf(followed(9, 0, false))?.hasNew).toBe(false);
    expect(
      threadOf({ ...followed(9, 7), recentRepliers: [{ userId: "ada", name: "Ada" }] })?.hasNew,
    ).toBe(false);
  });

  it("moves the seen position forward on its own, whichever summary is newer", () => {
    const seenNewer = threadOf(followed(9, 9));
    const repliedLater = threadOf(followed(10, 7));
    // A newer reply, read before the person saw the thread: the reply
    // counts, the seen position stays.
    const merged = mergeSummaries(seenNewer, repliedLater, "ada");
    expect([merged?.lastReplySequence, merged?.lastSeenSequence, merged?.hasNew]).toEqual([
      10,
      9,
      true,
    ]);
    // An older answer brings nothing back, and changes nothing.
    expect(mergeSummaries(seenNewer, threadOf(followed(9, 3)), "ada")).toBe(seenNewer);
    // Following never goes back.
    expect(mergeSummaries(seenNewer, threadOf(followed(9, 0, false)), "ada")).toBe(seenNewer);
  });

  it("moves one parent's seen position by its id, and leaves the list alone otherwise", () => {
    const list = views([message(1), message(7, followed(9, 2)), message(11)]);
    const seen = withThreadSeen(list, uuid(7), 9, "ada");
    expect(seen[1]?.thread).toMatchObject({ lastSeenSequence: 9, hasNew: false, following: true });
    expect(seen[0]).toBe(list[0]);
    expect(withThreadSeen(seen, uuid(7), 4, "ada")).toBe(seen);
    expect(withThreadSeen(list, uuid(11), 9, "ada")).toBe(list);
  });
});

describe("repliesInSpan", () => {
  it("is the replies of one thread inside the span, in order of sequence", () => {
    const messages = [
      reply(9, 2, summary(3, 9)),
      message(5),
      reply(3, 2, summary(1, 3)),
      reply(4, 1, summary(1, 4)),
      reply(12, 2, summary(4, 12)),
    ];
    expect(
      repliesInSpan(messages, uuid(2), { first: 3, last: 10 }).map((entry) => entry.sequence),
    ).toEqual([3, 9]);
  });
});
