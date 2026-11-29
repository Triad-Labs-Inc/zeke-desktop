import type { Message, ThreadSummary } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import { repliesInSpan } from "../src/main/cache/messageRuns.ts";
import {
  summariesIn,
  toMessageView,
  withNewerSummaries,
  withSummariesKeptFrom,
} from "../src/main/messages/messageViews.ts";

/** Threads' summaries on the messages as the window gets them (`messageViews.ts`). */

const uuid = (sequence: number) => `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
const at = (sequence: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + sequence * 1000);

const summary = (count: number, last: number): ThreadSummary => ({
  replyCount: count,
  lastReplyAt: at(last),
  lastReplySequence: last,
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
    const told = summariesIn([reply(500, 7, summary(2, 500)), reply(501, 399, summary(1, 501))]);
    const next = withNewerSummaries(list, told);
    expect(next).not.toBe(list);
    expect(next[3]?.thread?.replyCount).toBe(2);
    expect(next[199]?.thread?.replyCount).toBe(1);
    // Every other message is the very same object.
    expect(next.filter((entry, index) => entry === list[index])).toHaveLength(198);
    // An older summary, or one of a parent not loaded, changes nothing.
    expect(withNewerSummaries(next, summariesIn([reply(400, 7, summary(1, 400))]))).toBe(next);
    expect(withNewerSummaries(next, summariesIn([reply(600, 8, summary(1, 600))]))).toBe(next);
  });

  it("takes no summary for a message whose sequence matches but whose id does not", () => {
    const told = new Map(
      [...summariesIn([reply(500, 7, summary(2, 500))])].map(([, summaryTold]) => [
        "other",
        summaryTold,
      ]),
    );
    expect(withNewerSummaries(list, told)).toBe(list);
  });
});

describe("withSummariesKeptFrom", () => {
  it("keeps a newer summary the replaced list held, by sequence, and the page's when newer", () => {
    const known = views([message(1), message(2, summary(3, 9)), message(4, summary(1, 5))]);
    const incoming = views([message(2, summary(2, 8)), message(4, summary(2, 6)), message(10)]);
    expect(countsOf(withSummariesKeptFrom(incoming, known))).toEqual([3, 2, 0]);
    const same = views([message(4, summary(1, 5)), message(10)]);
    expect(withSummariesKeptFrom(same, known)).toBe(same);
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
