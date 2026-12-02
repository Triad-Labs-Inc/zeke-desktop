import type { ThreadSummary } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import { type PlacedMessage, type PositionedPage } from "../src/main/cache/messageRuns.ts";
import { finishNewestLoad, followChannel } from "../src/main/messages/messageLists.ts";
import { type MessagesState, noMessages } from "../src/main/messages/messagesState.ts";
import { finishThreadLoad, openThread, startThreadLoad } from "../src/main/messages/threadLists.ts";
import {
  settleThreadSeen,
  withThreadMarkAnswered,
  withThreadMarkFailed,
} from "../src/main/messages/threadSeen.ts";

/** Marking the open thread seen, as pure functions (`threadSeen.ts`), case by case. */

const general = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  token: "token-1",
  accountChecking: false,
};
const watched = {
  accountId: "ada",
  workspaceId: general.workspaceId,
  channelId: general.channelId,
};

const uuid = (sequence: number) => `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
const at = (sequence: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12) + sequence * 1000);

/** Message 2's thread at reply `last`, Grace's reply newest, as Ada reads it. */
const summary = (last: number, following: boolean, seen = 0): ThreadSummary => ({
  replyCount: 1,
  lastReplyAt: at(last),
  lastReplySequence: last,
  recentRepliers: [{ userId: "grace", name: "Grace" }],
  following,
  lastSeenSequence: seen,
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

const page = (messages: ReadonlyArray<PlacedMessage>, latestSequence: number): PositionedPage => ({
  _tag: "MessagePage",
  messages,
  latestSequence,
  latestPosition: latestSequence,
  hasMore: false,
});

/** `general` with messages 1 to 3, message 2's thread (`thread`) open and its page loaded. */
const openAndLoaded = (thread: ThreadSummary): MessagesState => {
  const [started, loading] = followChannel(noMessages, general, undefined);
  const loaded = finishNewestLoad(loading, started?.load ?? 0, {
    kind: "loaded",
    page: page([message(1), message(2, thread), message(3)], 3),
  })[1];
  const [threadLoad, threadLoading] = startThreadLoad(openThread(loaded, general, uuid(2)));
  if (threadLoad === undefined) throw new Error("No load");
  return finishThreadLoad(threadLoading, threadLoad, {
    kind: "loaded",
    page: {
      _tag: "ThreadPage",
      parent: message(2, thread),
      replies: [],
      latestSequence: 3,
      latestPosition: 3,
      hasMore: false,
    },
  })[1];
};

describe("settleThreadSeen", () => {
  it("marks a followed thread with replies not seen, while its channel is looked at", () => {
    const state = openAndLoaded(summary(3, true));
    const settled = settleThreadSeen(state, watched);
    expect(settled.mark).toEqual({ key: general, parentMessageId: uuid(2), sequence: 3 });
    // Shown at once, and not marked twice.
    expect(settleThreadSeen(settled.state, watched).mark).toBeUndefined();
    // Not looked at: nothing.
    expect(settleThreadSeen(state, undefined).mark).toBeUndefined();
  });

  it("never marks a thread the person does not follow: opening one follows nothing", () => {
    expect(settleThreadSeen(openAndLoaded(summary(3, false)), watched).mark).toBeUndefined();
  });

  it("waits while the thread's replies are to be asked again (stale)", () => {
    const state = openAndLoaded(summary(3, true));
    const stale = { ...state, thread: state.thread && { ...state.thread, stale: true } };
    expect(settleThreadSeen(stale, watched).mark).toBeUndefined();
  });

  it("blocks after an answer short of the mark, and after a failure, until another thread or trigger", () => {
    const state = openAndLoaded(summary(3, true));
    const { state: shown, mark } = settleThreadSeen(state, watched);
    if (mark === undefined) throw new Error("No mark");
    const short = withThreadMarkAnswered(shown, mark, 2);
    expect(settleThreadSeen(short, watched).mark).toBeUndefined();
    const failed = withThreadMarkFailed(shown, mark);
    expect(settleThreadSeen(failed, watched).mark).toBeUndefined();
  });

  it("takes a larger mark shown since away with a failed one: nothing shows seen the server lacks", () => {
    const state = openAndLoaded(summary(3, true));
    const first = settleThreadSeen(state, watched);
    if (first.mark === undefined) throw new Error("No mark");
    // A reply arrives while the first post is out: a second mark is shown.
    const later = {
      ...first.state,
      threadMarks: new Map(first.state.threadMarks).set(
        [...first.state.threadMarks.keys()][0] ?? "",
        { ...first.mark, sequence: 4 },
      ),
    };
    const failed = withThreadMarkFailed(later, first.mark);
    expect(failed.threadMarks.size).toBe(0);
  });
});
