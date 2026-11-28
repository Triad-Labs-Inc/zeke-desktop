import type { Message, MessagePage, ThreadPage, ThreadSummary } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import { feedPageStretch } from "../src/main/cache/messageRuns.ts";
import {
  addMessages,
  finishCatchUp,
  finishNewestLoad,
  followChannel,
  type MessagesState,
  noMessages,
  startNewestLoad,
} from "../src/main/messages/messageLists.ts";
import { summariesIn, withNewerSummaries } from "../src/main/messages/messageViews.ts";
import {
  addCachedThreadPage,
  closeThread,
  finishThreadLoad,
  openThread,
  parentExcerptOf,
  startOlderRepliesLoad,
  startStaleThreadLoad,
  startThreadLoad,
} from "../src/main/messages/threadLists.ts";

/** The open thread's rules as pure functions (`threadLists.ts`, `openThread.ts`), case by case. */

const general = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  token: "token-1",
  accountChecking: false,
};
const design = { ...general, channelId: "20000000-0000-4000-8000-000000000002" };

const uuid = (sequence: number) => `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;

const at = (sequence: number) =>
  DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12, 0, 0) + sequence * 1000);

const summary = (count: number, last: number): ThreadSummary => ({
  replyCount: count,
  lastReplyAt: at(last),
  lastReplySequence: last,
});

const message = (sequence: number, thread: ThreadSummary | null = null): Message => ({
  _tag: "Message",
  id: uuid(sequence),
  channelId: general.channelId,
  sequence,
  clientMessageId: uuid(sequence + 100_000),
  author: { _tag: "Person", userId: "grace", name: "Grace", image: null },
  text: `Message ${sequence}`,
  createdAt: at(sequence),
  event: null,
  thread,
  reply: null,
});

/** Reply `sequence` to message `parent`, its thread now `thread`. */
const reply = (sequence: number, parent: number, thread: ThreadSummary): Message => ({
  ...message(sequence),
  reply: {
    parentMessageId: uuid(parent),
    parentSequence: parent,
    parentExcerpt: `Message ${parent}`,
    alsoInChannel: false,
    thread,
  },
});

const page = (messages: ReadonlyArray<Message>, latestSequence: number): MessagePage => ({
  _tag: "MessagePage",
  messages,
  latestSequence,
  hasMore: false,
});

const threadPage = (
  parent: Message,
  replies: ReadonlyArray<Message>,
  latestSequence: number,
  hasMore = false,
): ThreadPage => ({ _tag: "ThreadPage", parent, replies, latestSequence, hasMore });

/** `general` loaded with messages 1 to 10, message 2 a parent of no reply yet. */
const loaded = (): MessagesState => {
  const [started, loading] = followChannel(noMessages, general, undefined);
  return finishNewestLoad(loading, started?.load ?? 0, {
    kind: "loaded",
    page: page(
      Array.from({ length: 10 }, (_, index) => message(index + 1)),
      10,
    ),
  });
};

/** `loaded()` with message 2's thread open and its newest load started. */
const opened = () => {
  const [started, state] = startThreadLoad(openThread(loaded(), general, uuid(2)));
  if (started === undefined) throw new Error("No load");
  return { started, state };
};

describe("opening and closing", () => {
  it("opens with the parent the main list shows, and closes, in the channel on screen only", () => {
    const open = openThread(loaded(), general, uuid(2));
    expect(open.thread?.parent?.text).toBe("Message 2");
    expect(open.thread?.parentSequence).toBe(2);
    expect(open.thread?.status).toBe("loading");
    expect(parentExcerptOf(open)).toBe("Message 2");
    expect(openThread(open, general, uuid(2))).toBe(open);
    expect(openThread(loaded(), design, uuid(2)).thread).toBeUndefined();
    expect(closeThread(open, design)).toBe(open);
    expect(closeThread(open, general).thread).toBeUndefined();
    // Another channel closes it.
    expect(followChannel(open, design, undefined)[1].thread).toBeUndefined();
  });

  it("cuts the parent's excerpt by code points, never through a pair", () => {
    const long = { ...message(2), text: `${"😀".repeat(79)}abc` };
    const [started, loading] = followChannel(noMessages, general, undefined);
    const state = finishNewestLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      page: page([message(1), long], 2),
    });
    const excerpt = parentExcerptOf(openThread(state, general, uuid(2)));
    expect(Array.from(excerpt)).toHaveLength(80);
    expect(excerpt.endsWith("😀a")).toBe(true);
  });
});

describe("a thread's pages", () => {
  it("takes the server's page, and the parent's summary reaches the main list", () => {
    const { started, state } = opened();
    const answered = finishThreadLoad(state, started, {
      kind: "loaded",
      page: threadPage(
        message(2, summary(2, 9)),
        [reply(4, 2, summary(2, 9)), reply(9, 2, summary(2, 9))],
        10,
      ),
    });
    expect(answered.thread?.replies.map((entry) => entry.sequence)).toEqual([4, 9]);
    expect(answered.thread?.knownFrom).toBe(3);
    expect(answered.thread?.status).toBe("loaded");
    expect(answered.thread?.load).toBeUndefined();
    expect(answered.channel?.messages[1]?.thread?.replyCount).toBe(2);
  });

  it("drops a late answer: an older load, a thread closed, another channel", () => {
    const { started, state } = opened();
    const answer = {
      kind: "loaded" as const,
      page: threadPage(message(2, summary(1, 4)), [reply(4, 2, summary(1, 4))], 10),
    };
    // A newer load replaced it.
    const [, again] = startThreadLoad({
      ...state,
      thread: state.thread && { ...state.thread, load: undefined },
    });
    expect(finishThreadLoad(again, started, answer).thread).toBe(again.thread);
    // Closed, then opened again: a new load number.
    const reopened = openThread(closeThread(state, general), general, uuid(2));
    expect(finishThreadLoad(reopened, started, answer).thread).toBe(reopened.thread);
    // Another channel on screen.
    const [, elsewhere] = followChannel(state, design, undefined);
    expect(finishThreadLoad(elsewhere, started, answer).thread).toBeUndefined();
  });

  it("ignores a page read before the run reached further, with nothing known, and asks again", () => {
    const { started, state } = opened();
    // The run moved on to 12 while the page was out.
    const moved = finishCatchUp(
      { ...state, channel: state.channel && { ...state.channel, catchUp: 99 } },
      { load: 99, after: 10 },
      { kind: "loaded", page: page([message(11), message(12)], 12) },
    );
    const late = finishThreadLoad(moved, started, {
      kind: "loaded",
      page: threadPage(message(2, summary(1, 4)), [reply(4, 2, summary(1, 4))], 10),
    });
    expect(late.thread?.replies).toEqual([]);
    expect(late.thread?.stale).toBe(true);
    const [again] = startStaleThreadLoad(late);
    expect(again?.before).toBeUndefined();
  });

  it("never lets an older summary replace a newer one", () => {
    const { started, state } = opened();
    const newer = finishThreadLoad(state, started, {
      kind: "loaded",
      page: threadPage(message(2, summary(3, 9)), [], 10, true),
    });
    const summaries = summariesIn([message(2, summary(1, 4))]);
    expect(withNewerSummaries(newer.channel?.messages ?? [], summaries)).toBe(
      newer.channel?.messages,
    );
    const [cachedLoad, loading] = startThreadLoad(newer);
    if (cachedLoad === undefined) throw new Error("No load");
    const fromCache = addCachedThreadPage(loading, cachedLoad, {
      parent: message(2, summary(1, 4)),
      replies: [],
      claim: undefined,
    });
    expect(fromCache.thread?.parent?.thread?.replyCount).toBe(3);
    expect(fromCache.channel?.messages[1]?.thread?.replyCount).toBe(3);
  });

  it("pages older replies before the first known, and joins them", () => {
    const { started, state } = opened();
    const newest = finishThreadLoad(state, started, {
      kind: "loaded",
      page: threadPage(
        message(2, summary(3, 9)),
        [reply(7, 2, summary(3, 9)), reply(9, 2, summary(3, 9))],
        10,
        true,
      ),
    });
    expect(newest.thread?.knownFrom).toBe(7);
    const [older, loading] = startOlderRepliesLoad(newest);
    expect(older?.before).toBe(7);
    expect(loading.thread?.olderStatus).toBe("loading");
    if (older === undefined) throw new Error("No load");
    const joined = finishThreadLoad(loading, older, {
      kind: "loaded",
      page: threadPage(message(2, summary(3, 9)), [reply(4, 2, summary(3, 9))], 10, false),
    });
    expect(joined.thread?.replies.map((entry) => entry.sequence)).toEqual([4, 7, 9]);
    expect(joined.thread?.knownFrom).toBe(3);
    expect(startOlderRepliesLoad(joined)[0]).toBeUndefined();
  });
});

describe("what the main list's stretches do to the open thread", () => {
  it("adds a feed page's replies, known from where it read, with the parent's count", () => {
    const { state } = opened();
    const fed = addMessages(
      state,
      general,
      feedPageStretch(page([reply(11, 2, summary(1, 11)), message(12)], 12), 10),
    );
    expect(fed.thread?.replies.map((entry) => entry.sequence)).toEqual([11]);
    expect(fed.thread?.knownFrom).toBe(11);
    expect(fed.channel?.messages.map((entry) => entry.sequence)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12,
    ]);
    expect(fed.channel?.messages[1]?.thread?.replyCount).toBe(1);
  });

  it("forgets the replies when the run is replaced, and asks again", () => {
    const { started, state } = opened();
    const known = finishThreadLoad(state, started, {
      kind: "loaded",
      page: threadPage(message(2, summary(1, 4)), [reply(4, 2, summary(1, 4))], 10),
    });
    // Far behind: the newest page, which leaves a gap after the run.
    const [newestLoad, loading] = startNewestLoad(known);
    const replaced = finishNewestLoad(loading, newestLoad?.load ?? 0, {
      kind: "loaded",
      page: page([message(600)], 700),
    });
    expect(replaced.thread?.replies).toEqual([]);
    expect(replaced.thread?.knownFrom).toBeUndefined();
    expect(replaced.thread?.stale).toBe(true);
    expect(startStaleThreadLoad(replaced)[0]).toBeDefined();
  });
});
