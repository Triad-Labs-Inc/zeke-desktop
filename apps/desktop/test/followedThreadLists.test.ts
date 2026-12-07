import { FollowedThreadItem, FollowedThreadList } from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  startFirstPage,
  startMore,
  threadsFor,
  withFirstPage,
  withFirstPageFailed,
  withMoreFailed,
  withMorePage,
  withThreadFollow,
  withThreadRead,
  withUnreadsOnly,
} from "../src/main/threads/followedThreadLists.ts";

/*
 * The followed threads' list as pure functions (`followedThreadLists.ts`):
 * loads numbered so late answers change nothing, a list kept while it is
 * read again, older pages joined without doubles, the Unreads switch, and
 * what a thread read or (un)followed does at once.
 */

/** A UUID, as ids are, from a small number. */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const general = uuid(1);
const m = (n: number) => uuid(100 + n);
const ada = "u-ada";
const grace = { userId: "u-grace", name: "Grace Hopper" };

const thread = (
  parentMessageId: string,
  extra: Partial<typeof FollowedThreadItem.Encoded> = {},
): FollowedThreadItem =>
  Schema.decodeUnknownSync(FollowedThreadItem)({
    channelId: general,
    channelKind: "channel",
    channelName: "general",
    channelVisibility: "public",
    people: [],
    slackPeople: [],
    parentMessageId,
    parentSequence: 1,
    parentAuthor: { _tag: "Person", ...grace, image: null },
    parentSlackAuthor: null,
    parentExcerpt: "Shall we?",
    parentExcerptCut: false,
    parentCreatedAt: "2026-11-25T10:00:00.000Z",
    parentFileCount: 0,
    replyCount: 2,
    lastReplyAt: "2026-11-25T11:00:00.000Z",
    lastReplySequence: 12,
    lastSeenSequence: 10,
    following: true,
    hasNew: true,
    recentRepliers: [grace],
    latestReply: null,
    ...extra,
  });

const page = (
  threads: ReadonlyArray<FollowedThreadItem>,
  extra: Partial<Omit<FollowedThreadList, "_tag" | "threads">> = {},
): FollowedThreadList =>
  FollowedThreadList.make({
    threads: [...threads],
    hasMore: false,
    hasUnread: threads.some((each) => each.hasNew),
    nextBefore: null,
    ...extra,
  });

const cursor = { lastReplyAt: "2026-11-25T09:00:00.000Z", parentMessageId: m(2) };
const empty = threadsFor(ada, "w-engine");

/** `empty` with `threads` loaded, by load 1. */
const loadedWith = (
  threads: ReadonlyArray<FollowedThreadItem>,
  extra: Partial<Omit<FollowedThreadList, "_tag" | "threads">> = {},
) => {
  const [, loading] = startFirstPage(empty, 0);
  return withFirstPage(loading, 1, page(threads, extra));
};

describe("The first page", () => {
  it("loads, and a list shown stays while it is read again, asking for as many as shown", () => {
    const [started, loading] = startFirstPage(empty, 0);
    expect(started).toEqual({
      accountId: ada,
      workspaceId: "w-engine",
      load: 1,
      unreadsOnly: false,
      limit: 30,
      before: undefined,
    });
    expect(loading.status).toBe("loading");
    const loaded = withFirstPage(loading, 1, page([thread(m(1))]));
    expect(loaded.status).toBe("loaded");
    expect(loaded.items.map((item) => item.parentMessageId)).toEqual([m(1)]);
    expect(loaded.hasUnread).toBe(true);

    const many = withFirstPage(
      loading,
      1,
      page(Array.from({ length: 45 }, (_, index) => thread(m(index)))),
    );
    const [again, refreshing] = startFirstPage(many, 1);
    expect(again.limit).toBe(45);
    expect(refreshing.status).toBe("loaded");
    expect(refreshing.items).toHaveLength(45);
  });

  it("changes nothing with a late answer, and fails quietly over a list shown", () => {
    const [, first] = startFirstPage(empty, 0);
    const [, second] = startFirstPage(first, 1);
    expect(withFirstPage(second, 1, page([thread(m(1))]))).toBe(second);
    const failed = withFirstPageFailed(second, 2, "Zeke could not load your threads.");
    expect(failed.status).toBe("error");
    expect(failed.error).toBe("Zeke could not load your threads.");

    const loaded = loadedWith([thread(m(1))]);
    const [, refreshing] = startFirstPage(loaded, 1);
    expect(withFirstPageFailed(refreshing, 2, "No")).toBe(refreshing);
  });
});

describe("Show older threads", () => {
  it("asks for the page after the last shown, once, and joins it without doubles", () => {
    const loaded = loadedWith([thread(m(1)), thread(m(2))], {
      hasMore: true,
      nextBefore: cursor,
    });
    const [more, loadingMore] = startMore(loaded, 1);
    expect(more?.before).toEqual(cursor);
    expect(more?.limit).toBe(30);
    expect(loadingMore.loadingMore).toBe(true);
    expect(startMore(loadingMore, 2)[0]).toBeUndefined();

    const joined = withMorePage(loadingMore, 2, page([thread(m(2)), thread(m(3))]));
    expect(joined.items.map((item) => item.parentMessageId)).toEqual([m(1), m(2), m(3)]);
    expect(joined.hasMore).toBe(false);
    expect(joined.loadingMore).toBe(false);
    expect(startMore(joined, 2)[0]).toBeUndefined();
  });

  it("brings the button back with why when the page could not be read", () => {
    const loaded = loadedWith([thread(m(1))], { hasMore: true, nextBefore: cursor });
    const [, loadingMore] = startMore(loaded, 1);
    const failed = withMoreFailed(loadingMore, 2, "Zeke could not load more threads.");
    expect(failed.loadingMore).toBe(false);
    expect(failed.error).toBe("Zeke could not load more threads.");
    expect(failed.items).toHaveLength(1);
  });
});

describe("The Unreads switch", () => {
  it("starts the list over with the filter, keeping the dot", () => {
    const loaded = loadedWith([thread(m(1))]);
    const unreads = withUnreadsOnly(loaded, true);
    expect(unreads.unreadsOnly).toBe(true);
    expect(unreads.items).toEqual([]);
    expect(unreads.status).toBe("idle");
    expect(unreads.hasUnread).toBe(true);
    expect(withUnreadsOnly(unreads, true)).toBe(unreads);
    const [started] = startFirstPage(unreads, 1);
    expect(started.unreadsOnly).toBe(true);
  });

  it("never shows a first page asked for before it was switched", () => {
    const [stale, loading] = startFirstPage(empty, 0);
    const unreads = withUnreadsOnly(loading, true);
    expect(withFirstPage(unreads, stale.load, page([thread(m(1), { hasNew: false })]))).toBe(
      unreads,
    );
    expect(withFirstPageFailed(unreads, stale.load, "No")).toBe(unreads);
    const [fresh, reloading] = startFirstPage(unreads, stale.load);
    const loaded = withFirstPage(reloading, fresh.load, page([thread(m(2))]));
    expect(loaded.items.map((item) => item.parentMessageId)).toEqual([m(2)]);
  });
});

describe("What the room says", () => {
  it("moves a thread's seen position on a read, and its New and the dot follow", () => {
    const loaded = loadedWith([
      thread(m(1)),
      thread(m(2), { hasNew: false, lastSeenSequence: 12 }),
    ]);
    const read = withThreadRead(loaded, general, m(1), 12);
    expect(read.reload).toBe(false);
    expect(read.state.items[0]?.lastSeenSequence).toBe(12);
    expect(read.state.items[0]?.hasNew).toBe(false);
    expect(read.state.hasUnread).toBe(false);
    // Never back.
    expect(withThreadRead(read.state, general, m(1), 11).state).toBe(read.state);
  });

  it("reads the list again when older threads not held may still have news", () => {
    const loaded = loadedWith([thread(m(1))], { hasMore: true, nextBefore: cursor });
    const read = withThreadRead(loaded, general, m(1), 12);
    expect(read.reload).toBe(true);
    expect(read.state.hasUnread).toBe(true);
  });

  it("takes an unfollowed thread out at once, and reads the list again for a follow", () => {
    const loaded = loadedWith([thread(m(1)), thread(m(2), { hasNew: false })]);
    const unfollowed = withThreadFollow(loaded, general, m(1), false);
    expect(unfollowed.state.items.map((item) => item.parentMessageId)).toEqual([m(2)]);
    expect(unfollowed.state.hasUnread).toBe(false);
    expect(unfollowed.reload).toBe(false);
    expect(withThreadFollow(loaded, uuid(2), m(1), false).state).toBe(loaded);
    expect(withThreadFollow(loaded, general, m(9), true)).toEqual({
      state: loaded,
      reload: true,
    });
  });
});
