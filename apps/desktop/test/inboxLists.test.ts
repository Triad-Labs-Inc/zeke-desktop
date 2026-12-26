import { InboxItem, InboxPage } from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  inboxFor,
  type InboxState,
  noticeChangesInbox,
  startFirstPage,
  startMarkAll,
  startMore,
  withFilter,
  withFirstPage,
  withFirstPageFailed,
  withItemMarked,
  withItemReadAnswered,
  withItemReadFailed,
  withMarkAllAnswered,
  withMarkAllFailed,
  withMoreFailed,
  withMorePage,
  withReminderSettled,
  withUnreadsOnly,
} from "../src/main/inbox/inboxLists.ts";
import {
  inboxUuid,
  mentionItem,
  reactionItem,
  savedReminderItem,
  threadItem,
} from "./inboxFakes.ts";

/*
 * The Inbox as pure functions (`inboxLists.ts`): loads numbered so late
 * answers change nothing, a list kept while it is read again, older pages
 * joined without doubles, the filter and the Unreads switch, marks shown
 * at once and put back when the server refuses, and which live notices
 * read it again.
 */

const ada = "u-ada";
const engine = "w-engine";
const general = inboxUuid(1);
const decodeItem = Schema.decodeSync(InboxItem);
const decodePage = Schema.decodeSync(InboxPage);

const mention = decodeItem(mentionItem(inboxUuid(10), general));
const thread = decodeItem(threadItem(inboxUuid(20), general));
const reaction = decodeItem(reactionItem(inboxUuid(30), general, { isUnread: false }));

const page = (
  items: ReadonlyArray<InboxItem>,
  extra: { hasMore?: boolean; unreadCount?: number } = {},
): InboxPage =>
  decodePage({
    _tag: "InboxPage",
    items: items.map((item) => Schema.encodeSync(InboxItem)(item)),
    hasMore: extra.hasMore ?? false,
    nextBefore:
      extra.hasMore === true && items.length > 0
        ? { activityAt: "2026-12-07T08:00:00.000000Z", itemKey: items.at(-1)?.itemKey ?? "" }
        : null,
    unreadCount: extra.unreadCount ?? items.filter((item) => item.isUnread).length,
  });

/** The Inbox loaded with `items`, as after its first answer. */
const loaded = (items: ReadonlyArray<InboxItem>, extra: { hasMore?: boolean } = {}) => {
  const [started, loading] = startFirstPage(inboxFor(ada, engine), 0);
  return withFirstPage(loading, started.load, page(items, extra));
};

const unreadKeys = (state: InboxState) =>
  state.items.filter((item) => item.isUnread).map((item) => item.itemKey);

describe("Loading the Inbox", () => {
  it("shows loading, then the first page, and ignores a late answer", () => {
    const [first, loading] = startFirstPage(inboxFor(ada, engine), 0);
    expect(loading.status).toBe("loading");
    expect(first).toMatchObject({ query: { filter: "all", unreadsOnly: false }, limit: 30 });
    const [second, again] = startFirstPage(loading, first.load);
    const shown = withFirstPage(again, second.load, page([mention, thread]));
    expect(shown.status).toBe("loaded");
    expect(shown.unreadCount).toBe(2);
    expect(withFirstPage(shown, first.load, page([]))).toBe(shown);
  });

  it("keeps a list shown while it is read again, and says nothing when that fails", () => {
    const shown = loaded([mention, thread]);
    const [again, reloading] = startFirstPage(shown, 5);
    expect(reloading.status).toBe("loaded");
    expect(reloading.items).toHaveLength(2);
    const failed = withFirstPageFailed(reloading, again.load, "No.");
    expect(failed.items).toHaveLength(2);
    expect(failed.error).toBeNull();
  });

  it("says why when the first page fails with nothing shown", () => {
    const [first, loading] = startFirstPage(inboxFor(ada, engine), 0);
    const failed = withFirstPageFailed(loading, first.load, "Zeke could not load your Inbox.");
    expect(failed).toMatchObject({ status: "error", error: "Zeke could not load your Inbox." });
  });

  it("appends an older page without showing an item twice", () => {
    const shown = loaded([mention, thread], { hasMore: true });
    const [more, loadingMore] = startMore(shown, 9);
    expect(more?.before?.itemKey).toBe(thread.itemKey);
    expect(loadingMore.loadingMore).toBe(true);
    const joined = withMorePage(loadingMore, more?.load ?? 0, page([thread, reaction]));
    expect(joined.items.map((item) => item.itemKey)).toEqual([
      mention.itemKey,
      thread.itemKey,
      reaction.itemKey,
    ]);
    expect(joined.loadingMore).toBe(false);
  });

  it("brings the older button back with why when the older page fails", () => {
    const [more, loadingMore] = startMore(loaded([mention], { hasMore: true }), 3);
    const failed = withMoreFailed(loadingMore, more?.load ?? 0, "Not now.");
    expect(failed).toMatchObject({ loadingMore: false, error: "Not now." });
    expect(startMore(failed, 4)[0]).toBeDefined();
  });

  it("starts over for another filter or the Unreads switch, keeping the badge's count", () => {
    const shown = loaded([mention, thread]);
    const mentions = withFilter(shown, "mentions");
    expect(mentions).toMatchObject({
      query: { filter: "mentions" },
      status: "idle",
      unreadCount: 2,
    });
    expect(mentions.items).toEqual([]);
    expect(withFilter(mentions, "mentions")).toBe(mentions);
    const unreads = withUnreadsOnly(mentions, true);
    expect(unreads).toMatchObject({
      query: { filter: "mentions", unreadsOnly: true },
      unreadCount: 2,
    });
    expect(startFirstPage(unreads, 0)[0]).toMatchObject({
      query: { filter: "mentions", unreadsOnly: true },
    });
  });
});

describe("Marking read", () => {
  it("marks one item read at once, and takes the server's count once it answers", () => {
    const marked = withItemMarked(loaded([mention, thread]), mention.itemKey);
    expect(marked.marked).toBe(true);
    expect(unreadKeys(marked.state)).toEqual([thread.itemKey]);
    expect(marked.state.unreadCount).toBe(1);
    const answered = withItemReadAnswered(marked.state, mention.itemKey, 4, marked.markId);
    expect(answered.staleCount).toBe(false);
    expect(answered.state.unreadCount).toBe(4);
    expect(answered.state.pendingReads.size).toBe(0);
  });

  it("never moves the count back for marks that answer out of order, and reads it again", () => {
    const shown = loaded([mention, thread]);
    const first = withItemMarked(shown, mention.itemKey);
    const second = withItemMarked(first.state, thread.itemKey);
    expect(second.state.unreadCount).toBe(0);
    // The second answers first, with both marks counted: the first is still out.
    const secondAnswered = withItemReadAnswered(second.state, thread.itemKey, 0, second.markId);
    expect(secondAnswered).toMatchObject({ staleCount: false, state: { unreadCount: 0 } });
    // The first answers last, with the count from before the second.
    const firstAnswered = withItemReadAnswered(
      secondAnswered.state,
      mention.itemKey,
      1,
      first.markId,
    );
    expect(firstAnswered.staleCount).toBe(true);
    expect(firstAnswered.state.unreadCount).toBe(0);
    expect(firstAnswered.state.pendingReads.size).toBe(0);
  });

  it("keeps a newer page's count over a mark that answers after it", () => {
    const marked = withItemMarked(loaded([mention, thread]), mention.itemKey);
    const [again, reloading] = startFirstPage(marked.state, 7);
    // Someone mentioned Ada meanwhile: the page counts the mark, and one more.
    const reloaded = withFirstPage(
      reloading,
      again.load,
      page([mention, thread], { unreadCount: 2 }),
    );
    const answered = withItemReadAnswered(reloaded, mention.itemKey, 1, marked.markId);
    expect(answered.staleCount).toBe(true);
    expect(answered.state.unreadCount).toBe(reloaded.unreadCount);

    const marking = startMarkAll(answered.state);
    if (marking === undefined) throw new Error("Nothing to mark");
    const [later, loadingLater] = startFirstPage(marking.state, 8);
    const newer = withFirstPage(loadingLater, later.load, page([mention], { unreadCount: 0 }));
    const allAnswered = withMarkAllAnswered(newer, 3, marking.markId);
    expect(allAnswered).toMatchObject({ staleCount: true, state: { unreadCount: 0 } });
    expect(allAnswered.state.markAll).toBeNull();
  });

  it("keeps an item read while a page arrives before the mark answers", () => {
    const marked = withItemMarked(loaded([mention, thread]), mention.itemKey).state;
    const [again, reloading] = startFirstPage(marked, 7);
    const shown = withFirstPage(reloading, again.load, page([mention, thread]));
    expect(unreadKeys(shown)).toEqual([thread.itemKey]);
    expect(shown.unreadCount).toBe(1);
  });

  it("puts an item back unread when the server refuses, with why", () => {
    const marked = withItemMarked(loaded([mention, thread]), mention.itemKey).state;
    const failed = withItemReadFailed(marked, mention.itemKey, "Zeke could not mark that.");
    expect(unreadKeys(failed)).toEqual([mention.itemKey, thread.itemKey]);
    expect(failed.unreadCount).toBe(2);
    expect(failed.error).toBe("Zeke could not mark that.");
  });

  it("changes nothing on screen for an item already read, but still asks", () => {
    const shown = loaded([mention, reaction]);
    const marked = withItemMarked(shown, reaction.itemKey);
    expect(marked.marked).toBe(false);
    expect(marked.state.unreadCount).toBe(1);
    const failed = withItemReadFailed(marked.state, reaction.itemKey, "No.");
    expect(unreadKeys(failed)).toEqual([mention.itemKey]);
    expect(failed.unreadCount).toBe(1);
  });

  it("marks everything read at once, and puts it back when the server refuses", () => {
    const shown = loaded([mention, thread, reaction]);
    const started = startMarkAll(shown);
    expect(started).toBeDefined();
    if (started === undefined) return;
    const marking = started.state;
    expect(unreadKeys(marking)).toEqual([]);
    expect(marking.unreadCount).toBe(0);
    expect(startMarkAll(marking)).toBeUndefined();

    const failed = withMarkAllFailed(marking, "Zeke could not mark everything as read.");
    expect(unreadKeys(failed)).toEqual([mention.itemKey, thread.itemKey]);
    expect(failed.unreadCount).toBe(2);
    expect(failed.markAll).toBeNull();

    const again = startMarkAll(failed);
    if (again === undefined) throw new Error("Nothing to mark");
    const done = withMarkAllAnswered(again.state, 0, again.markId);
    expect(done).toMatchObject({ staleCount: false, state: { unreadCount: 0, markAll: null } });
  });

  it("offers no Mark all read with nothing unread", () => {
    expect(startMarkAll(loaded([reaction]))).toBeUndefined();
  });
});

describe("A reminder completed or snoozed here", () => {
  const encoded = savedReminderItem(inboxUuid(40), general);
  const reminder = decodeItem(encoded);
  const { savedItemId, messageId } = encoded;
  const settle = (state: InboxState) => withReminderSettled(state, { savedItemId });

  it("goes at once, off the count, and a load already out never brings it back", () => {
    const listed = loaded([reminder, mention]);
    const [reload, reloading] = startFirstPage(listed, listed.load);
    const settled = settle(reloading);
    expect(settled.items).toEqual([mention]);
    expect(settled).toMatchObject({ unreadCount: 1, loadingFirst: false });
    expect(withFirstPage(settled, reload.load, page([reminder, mention]))).toBe(settled);
    // The message's own id finds it too.
    expect(withReminderSettled(reloading, { messageId })).toEqual(settled);
    // One not listed changes nothing, and one read already is on no count.
    expect(settle(settled)).toBe(settled);
    expect(settle(withItemMarked(listed, reminder.itemKey).state).unreadCount).toBe(1);
  });
});

describe("What the room says", () => {
  const shown = loaded([mention, thread]);
  const read = loaded([reaction]);
  const says = noticeChangesInbox;
  const elsewhere = inboxUuid(99);

  it("reads the Inbox again for mentions and replies (including shared replies), not ordinary messages or own", () => {
    const mentions = { userIds: [ada], channel: false, here: false };
    expect(
      says(shown, {
        _tag: "ChannelMessage",
        channelId: elsewhere,
        sequence: 3,
        authorUserId: "u-grace",
        inMainList: true,
        mentions,
      }),
    ).toBe(true);
    expect(
      says(shown, {
        _tag: "ChannelMessage",
        channelId: elsewhere,
        sequence: 3,
        authorUserId: "u-grace",
        inMainList: false,
        isReply: true,
      }),
    ).toBe(true);
    // A reply sent to the channel too ("Also send to") carries `isReply: true`.
    expect(
      says(shown, {
        _tag: "ChannelMessage",
        channelId: elsewhere,
        sequence: 3,
        authorUserId: "u-grace",
        inMainList: true,
        isReply: true,
      }),
    ).toBe(true);
    // An ordinary channel message naming nobody does not reload the Inbox.
    expect(
      says(shown, {
        _tag: "ChannelMessage",
        channelId: elsewhere,
        sequence: 3,
        authorUserId: "u-grace",
        inMainList: true,
      }),
    ).toBe(false);
    expect(
      says(shown, {
        _tag: "ChannelMessage",
        channelId: elsewhere,
        sequence: 3,
        authorUserId: ada,
        inMainList: false,
        isReply: true,
        mentions,
      }),
    ).toBe(false);
    expect(says(shown, { _tag: "ChannelMessage", channelId: elsewhere, sequence: 3 })).toBe(false);
  });

  it("reads it again for a change that matters, not for a reaction elsewhere", () => {
    expect(says(shown, { _tag: "MessagesChanged", channelId: general, change: 2 })).toBe(true);
    expect(
      says(shown, { _tag: "MessagesChanged", channelId: elsewhere, change: 2, reactionOnly: true }),
    ).toBe(false);
    expect(
      says(shown, {
        _tag: "MessagesChanged",
        channelId: elsewhere,
        change: 2,
        countsChanged: true,
      }),
    ).toBe(true);
  });

  it("reads it again for a reaction, a mark elsewhere, a mute, and every catch-up", () => {
    expect(
      says(shown, {
        _tag: "MessageReacted",
        channelId: general,
        messageId: inboxUuid(30),
        sequence: 1,
        emoji: "👍",
        reactorUserId: "u-grace",
        change: 3,
      }),
    ).toBe(true);
    expect(says(shown, { _tag: "InboxChanged" })).toBe(true);
    expect(says(shown, { _tag: "SavedItemsChanged", dueCount: 1, remindedItemId: null })).toBe(
      true,
    );
    expect(
      says(shown, { _tag: "ChannelNotifyChanged", channelId: general, setting: "nothing" }),
    ).toBe(true);
    expect(says(shown, "caught-up")).toBe(true);
    expect(says(shown, { _tag: "CustomEmojiChanged" })).toBe(false);
  });

  it("reads it again for a channel or thread read only while something is unread", () => {
    const channelRead = { _tag: "ChannelRead", channelId: general, lastReadSequence: 9 } as const;
    expect(says(shown, channelRead)).toBe(true);
    expect(says(read, channelRead)).toBe(false);
  });
});
