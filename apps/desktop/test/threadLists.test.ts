import type { ThreadSummary } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  asPosition,
  feedPageStretch,
  type PlacedMessage,
  type PositionedPage,
  type PositionedThreadPage,
} from "../src/main/cache/messageRuns.ts";
import {
  addMessages,
  finishCatchUp,
  finishNewestLoad,
  finishSavedSend,
  followChannel,
  savedSendShown,
  startNewestLoad,
} from "../src/main/messages/messageLists.ts";
import { type MessagesState, noMessages } from "../src/main/messages/messagesState.ts";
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
  recentRepliers: [],
  following: false,
  lastSeenSequence: 0,
});

const message = (sequence: number, thread: ThreadSummary | null = null): PlacedMessage => ({
  _tag: "Message",
  id: uuid(sequence),
  channelId: general.channelId,
  sequence,
  position: sequence,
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

/** Reply `sequence` to message `parent`, its thread now `thread`. */
const reply = (sequence: number, parent: number, thread: ThreadSummary): PlacedMessage => ({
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

const page = (messages: ReadonlyArray<PlacedMessage>, latestSequence: number): PositionedPage => ({
  _tag: "MessagePage",
  messages,
  latestSequence,
  latestPosition: latestSequence,
  hasMore: false,
});

const threadPage = (
  parent: PlacedMessage,
  replies: ReadonlyArray<PlacedMessage>,
  latest: number,
  hasMore = false,
): PositionedThreadPage => ({
  _tag: "ThreadPage",
  parent,
  replies,
  latestSequence: latest,
  latestPosition: latest,
  hasMore,
});

/** The state an answer leaves, whatever load it starts. */
const stateOf = (step: readonly [unknown, MessagesState]) => step[1];

/** `general` loaded with messages 1 to 10, message 2 a parent of no reply yet. */
const loaded = (): MessagesState => {
  const [started, loading] = followChannel(noMessages, general, undefined);
  return stateOf(
    finishNewestLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      page: page(
        Array.from({ length: 10 }, (_, index) => message(index + 1)),
        10,
      ),
    }),
  );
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
    expect(parentExcerptOf(open)).toEqual({ parentExcerpt: "Message 2", parentExcerptCut: false });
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
    const state = stateOf(
      finishNewestLoad(loading, started?.load ?? 0, {
        kind: "loaded",
        page: page([message(1), long], 2),
      }),
    );
    const { parentExcerpt, parentExcerptCut } = parentExcerptOf(
      openThread(state, general, uuid(2)),
    );
    expect(Array.from(parentExcerpt)).toHaveLength(80);
    expect(parentExcerpt.endsWith("😀a")).toBe(true);
    expect(parentExcerptCut).toBe(true);
  });
});

describe("a thread's pages", () => {
  it("takes the server's page, and the parent's summary reaches the main list", () => {
    const { started, state } = opened();
    const answered = stateOf(
      finishThreadLoad(state, started, {
        kind: "loaded",
        page: threadPage(
          message(2, summary(2, 9)),
          [reply(4, 2, summary(2, 9)), reply(9, 2, summary(2, 9))],
          10,
        ),
      }),
    );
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
    expect(stateOf(finishThreadLoad(again, started, answer)).thread).toBe(again.thread);
    // Closed, then opened again: a new load number.
    const reopened = openThread(closeThread(state, general), general, uuid(2));
    expect(stateOf(finishThreadLoad(reopened, started, answer)).thread).toBe(reopened.thread);
    // Another channel on screen.
    const [, elsewhere] = followChannel(state, design, undefined);
    expect(stateOf(finishThreadLoad(elsewhere, started, answer)).thread).toBeUndefined();
  });

  it("joins a page read before the feed moved the run on, with no reply of it in the feed", () => {
    const { started, state } = opened();
    // The run moved on to 12 while the page was out, with no reply of this thread.
    const moved = stateOf(
      finishCatchUp(
        { ...state, channel: state.channel && { ...state.channel, catchUp: 99 } },
        { load: 99, after: asPosition(10) },
        { kind: "loaded", page: page([message(11), message(12)], 12) },
      ),
    );
    expect(moved.thread?.knownFrom).toBe(11);
    const [again, joined] = finishThreadLoad(moved, started, {
      kind: "loaded",
      page: threadPage(message(2, summary(1, 4)), [reply(4, 2, summary(1, 4))], 10),
    });
    expect(again).toBeUndefined();
    expect(joined.thread?.replies.map((entry) => entry.sequence)).toEqual([4]);
    expect(joined.thread?.knownFrom).toBe(3);
    expect(joined.thread?.stale).toBe(false);
  });

  it("ignores a page with a real gap before what the feed covered, and asks again", () => {
    const { started, state } = opened();
    // A page that says the channel was at 8, when the run was at 10 as the
    // thread opened: the replies of 9 and 10 are known to neither.
    const [again, late] = finishThreadLoad(state, started, {
      kind: "loaded",
      page: threadPage(message(2, summary(1, 4)), [reply(4, 2, summary(1, 4))], 8),
    });
    expect(late.thread?.replies).toEqual([]);
    expect(again?.before).toBeUndefined();
    expect(late.thread?.load).toBe(again?.load);
    expect(late.thread?.stale).toBe(false);
  });

  it("never lets an older summary replace a newer one", () => {
    const { started, state } = opened();
    const newer = stateOf(
      finishThreadLoad(state, started, {
        kind: "loaded",
        page: threadPage(message(2, summary(3, 9)), [], 10, true),
      }),
    );
    const summaries = summariesIn([message(2, summary(1, 4))], "ada");
    expect(withNewerSummaries(newer.channel?.messages ?? [], summaries, "ada")).toBe(
      newer.channel?.messages,
    );
    const [cachedLoad, loading] = startThreadLoad(newer);
    if (cachedLoad === undefined) throw new Error("No load");
    const fromCache = stateOf(
      addCachedThreadPage(loading, cachedLoad, {
        parent: message(2, summary(1, 4)),
        replies: [],
        claim: undefined,
      }),
    );
    expect(fromCache.thread?.parent?.thread?.replyCount).toBe(3);
    expect(fromCache.channel?.messages[1]?.thread?.replyCount).toBe(3);
  });

  it("pages older replies before the first known, and joins them", () => {
    const { started, state } = opened();
    const newest = stateOf(
      finishThreadLoad(state, started, {
        kind: "loaded",
        page: threadPage(
          message(2, summary(3, 9)),
          [reply(7, 2, summary(3, 9)), reply(9, 2, summary(3, 9))],
          10,
          true,
        ),
      }),
    );
    expect(newest.thread?.knownFrom).toBe(7);
    const [older, loading] = startOlderRepliesLoad(newest);
    // The server pages a thread by sequence: before the first reply held.
    expect(older?.before).toEqual({ sequence: 7, position: 7 });
    expect(loading.thread?.olderStatus).toBe("loading");
    if (older === undefined) throw new Error("No load");
    const joined = stateOf(
      finishThreadLoad(loading, older, {
        kind: "loaded",
        page: threadPage(message(2, summary(3, 9)), [reply(4, 2, summary(3, 9))], 10, false),
      }),
    );
    expect(joined.thread?.replies.map((entry) => entry.sequence)).toEqual([4, 7, 9]);
    expect(joined.thread?.knownFrom).toBe(3);
    expect(startOlderRepliesLoad(joined)[0]).toBeUndefined();
  });
});

describe("what the main list's stretches do to the open thread", () => {
  it("knows the thread from where a feed page read, even with no reply of it", () => {
    const { state } = opened();
    const fed = addMessages(
      state,
      general,
      feedPageStretch(page([message(11)], 11), asPosition(10)),
    );
    expect(fed.thread?.knownFrom).toBe(11);
    expect(fed.thread?.replies).toEqual([]);
  });

  it("adds a feed page's replies, known from where it read, with the parent's count", () => {
    const { state } = opened();
    const fed = addMessages(
      state,
      general,
      feedPageStretch(page([reply(11, 2, summary(1, 11)), message(12)], 12), asPosition(10)),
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
    const known = stateOf(
      finishThreadLoad(state, started, {
        kind: "loaded",
        page: threadPage(message(2, summary(1, 4)), [reply(4, 2, summary(1, 4))], 10),
      }),
    );
    // Far behind: the newest page, which leaves a gap after the run.
    const [newestLoad, loading] = startNewestLoad(known);
    // The answer that replaced the run starts the thread's newest page.
    const [again, replaced] = finishNewestLoad(loading, newestLoad?.load ?? 0, {
      kind: "loaded",
      page: page([message(600)], 700),
    });
    expect(replaced.thread?.replies).toEqual([]);
    expect(replaced.thread?.knownFrom).toBeUndefined();
    expect(again).toMatchObject({ parentMessageId: uuid(2), before: undefined });
    expect(replaced.thread?.load).toBe(again?.load);
    // Nothing else is started while that load is out.
    expect(startStaleThreadLoad(replaced)[0]).toBeUndefined();
  });

  it("asks for the thread once the newest page a send's answer started brings the run", () => {
    // The first load failed: no run, and the thread opened from a reply's mark.
    const [first, loading] = followChannel(noMessages, general, undefined);
    const failed = stateOf(finishNewestLoad(loading, first?.load ?? 0, { kind: "failed" }));
    const [threadLoad, withLoad] = startThreadLoad(openThread(failed, general, uuid(2)));
    const unknown = stateOf(
      finishThreadLoad(withLoad, threadLoad ?? opened().started, {
        kind: "loaded",
        page: threadPage(message(2, summary(1, 11)), [reply(11, 2, summary(1, 11))], 11),
      }),
    );
    // With no run to measure it by, the page waits to be asked again.
    expect(unknown.thread?.stale).toBe(true);
    const [step, saved] = finishSavedSend(unknown, {
      ...general,
      clientMessageId: uuid(100_011),
      message: reply(11, 2, summary(1, 11)),
      latestPosition: asPosition(11),
    });
    // It starts no run, so no thread load; the newest page does.
    expect(saved.channel?.run).toBeUndefined();
    if (step.kind !== "left-out" || step.load === undefined) throw new Error("No load");
    const [again, brought] = finishNewestLoad(saved, step.load.load, {
      kind: "loaded",
      page: page([message(1), message(2, summary(1, 11))], 11),
    });
    expect(brought.channel?.run).toEqual({ first: 1, last: 11 });
    expect(again).toMatchObject({ parentMessageId: uuid(2), before: undefined });
  });
});

/** Ada's reply 9 to message `parent`, saved: plain, or also sent to the channel. */
const savedReply = (alsoInChannel = false, parent = 2) => {
  const shown = reply(9, parent, summary(1, 9));
  return { key: general, message: { ...shown, reply: { ...shown.reply!, alsoInChannel } } };
};

describe("a saved reply waiting to be shown", () => {
  it("is shown once its open thread holds it, not when the run alone reaches it", () => {
    const { started, state } = opened();
    // The run (1 to 10) reaches it; the thread, still loading, does not hold it.
    expect(savedSendShown(state, savedReply())).toBe(false);
    // Also sent to the channel, the main list shows it.
    expect(savedSendShown(state, savedReply(true))).toBe(true);
    const held = stateOf(
      finishThreadLoad(state, started, {
        kind: "loaded",
        page: threadPage(message(2, summary(1, 9)), [reply(9, 2, summary(1, 9))], 10),
      }),
    );
    expect(savedSendShown(held, savedReply())).toBe(true);
    // Closed, it shows nowhere: nothing waits for it.
    expect(savedSendShown(closeThread(state, general), savedReply())).toBe(true);
  });

  it("is shown once its thread turns out not found, which never holds it", () => {
    // A thread whose parent the main list does not hold, so not found stays not found.
    const [started, state] = startThreadLoad(openThread(loaded(), general, uuid(0)));
    if (started === undefined) throw new Error("No load");
    expect(savedSendShown(state, savedReply(false, 0))).toBe(false);
    const notFound = stateOf(finishThreadLoad(state, started, { kind: "not-found" }));
    expect(notFound.thread?.status).toBe("not-found");
    expect(savedSendShown(notFound, savedReply(false, 0))).toBe(true);
  });

  it("waits while its thread's load failed, and the thread loads again at the channel's next answer (#118)", () => {
    const { started, state } = opened();
    const failed = stateOf(finishThreadLoad(state, started, { kind: "failed" }));
    expect(failed.thread?.status).toBe("unreachable");
    // Saved, so never sent again, and shown until the thread holds it.
    expect(savedSendShown(failed, savedReply())).toBe(false);
    // Left stale: the channel's next answer asks for the thread again.
    expect(failed.thread?.stale).toBe(true);
    const [again, loading] = startStaleThreadLoad(failed);
    expect(again).toMatchObject({ parentMessageId: uuid(2), before: undefined });
    const held = stateOf(
      finishThreadLoad(loading, again ?? started, {
        kind: "loaded",
        page: threadPage(message(2, summary(1, 9)), [reply(9, 2, summary(1, 9))], 10),
      }),
    );
    expect(held.thread?.stale).toBe(false);
    expect(savedSendShown(held, savedReply())).toBe(true);
  });

  it("waits in a thread not found while that thread loads again (#118)", () => {
    const [started, state] = startThreadLoad(openThread(loaded(), general, uuid(0)));
    if (started === undefined) throw new Error("No load");
    const notFound = stateOf(finishThreadLoad(state, started, { kind: "not-found" }));
    // Far behind: the newest page replaces the run, and the thread asks again.
    const [newestLoad, loading] = startNewestLoad(notFound);
    const [again, replaced] = finishNewestLoad(loading, newestLoad?.load ?? 0, {
      kind: "loaded",
      page: page([message(600)], 700),
    });
    if (again === undefined) throw new Error("No thread load");
    expect(replaced.thread?.status).toBe("not-found");
    // That load may bring the reply, which its send proves has a parent.
    expect(savedSendShown(replaced, savedReply(false, 0))).toBe(false);
    // Not found again: it never will.
    const stillMissing = stateOf(finishThreadLoad(replaced, again, { kind: "not-found" }));
    expect(savedSendShown(stillMissing, savedReply(false, 0))).toBe(true);
  });

  it("loads again a thread whose not-found answer was read before its run was replaced (#118)", () => {
    const [started, state] = startThreadLoad(openThread(loaded(), general, uuid(0)));
    if (started === undefined) throw new Error("No load");
    // The newest page replaces the run while the thread's load is out.
    const [newestLoad, loading] = startNewestLoad(state);
    const [none, replaced] = finishNewestLoad(loading, newestLoad?.load ?? 0, {
      kind: "loaded",
      page: page([message(600)], 700),
    });
    expect(none).toBeUndefined();
    expect(replaced.thread?.stale).toBe(true);
    // The load read before answers not found: the thread asks again at once.
    const [again, asking] = finishThreadLoad(replaced, started, { kind: "not-found" });
    expect(again).toMatchObject({ parentMessageId: uuid(0), before: undefined });
    expect(savedSendShown(asking, savedReply(false, 0))).toBe(false);
    // Not found again: nothing more starts, and the reply leaves the wait.
    const [more, missing] = finishThreadLoad(asking, again ?? started, { kind: "not-found" });
    expect(more).toBeUndefined();
    expect(savedSendShown(missing, savedReply(false, 0))).toBe(true);
  });

  it("waits while the run does not reach it, open thread or not", () => {
    const { state } = opened();
    const later = {
      key: general,
      message: { ...savedReply().message, position: asPosition(11) },
    };
    expect(savedSendShown(state, later)).toBe(false);
    expect(savedSendShown(closeThread(state, general), later)).toBe(false);
  });
});
