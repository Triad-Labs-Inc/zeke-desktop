import { describe, expect, it } from "vitest";
import { apiPaths, type InboxPageOptions } from "../src/lib/apiClient.ts";
import {
  chatPathOf,
  inboxAccessibilityLabel,
  inboxEmptyCopy,
  inboxReadRequestOf,
  inboxRowOf,
  inboxTargetOf,
  reactorNames,
} from "../src/lib/inboxModel.ts";
import { readInboxItem } from "../src/lib/wire.ts";
import { createInboxController, touchesInbox } from "../src/state/inboxController.ts";
import { uuidOf } from "./chatSamples.ts";
import { acmeWorkspace, ada, bram, designWorkspace, fakeClock, json, settle } from "./fakes.ts";
import {
  inboxPage,
  inboxPath,
  inboxSetup,
  mentionItem,
  reactionItem,
  threadItem,
} from "./inboxSamples.ts";
import { generalChannel } from "./shellSamples.ts";

/** The query after `inbox?` for a page asked with `options`, as the fake server keys it. */
const queryOf = (options: InboxPageOptions) =>
  apiPaths.inbox(acmeWorkspace.id, options).slice(inboxPath.length + 1);

const keysOf = (items: ReadonlyArray<{ readonly itemKey: string }>) =>
  items.map(({ itemKey }) => itemKey);

const item = (body: Record<string, unknown>) => {
  const read = readInboxItem(body);
  if (read === undefined) {
    throw new Error("The sample does not read as an Inbox item.");
  }
  return read;
};

const started = (setup: ReturnType<typeof inboxSetup>) => {
  const inbox = createInboxController({
    api: setup.api,
    workspace: setup.hub,
    onSessionEnded: setup.onSessionEnded,
  });
  inbox.start();
  return inbox;
};

const cursorOf = (entry: Record<string, unknown>) => ({
  activityAt: String(entry["activityAt"]),
  itemKey: String(entry["itemKey"]),
});

describe("inbox", () => {
  it("loads on bind with the whole Inbox's unread count, and switches filters and unreads", async () => {
    const setup = inboxSetup();
    setup.server.pages.set("", inboxPage([mentionItem(3), threadItem(2), reactionItem(1)], 3));
    setup.server.pages.set(queryOf({ filter: "mentions" }), inboxPage([mentionItem(3)], 3));
    setup.server.pages.set(
      queryOf({ filter: "mentions", unreadsOnly: true }),
      inboxPage([mentionItem(3)], 3),
    );
    const inbox = started(setup);
    expect(inbox.getSnapshot().status).toBe("idle");
    setup.hub.bind(setup.binding);
    expect(inbox.getSnapshot().status).toBe("loading");
    await settle();
    expect(inbox.getSnapshot()).toMatchObject({ status: "ready", unreadCount: 3, problem: null });
    expect(keysOf(inbox.getSnapshot().items)).toEqual([
      `mention:${uuidOf(3, 5)}`,
      `thread:${uuidOf(2, 6)}`,
      `reaction:${uuidOf(1, 7)}`,
    ]);

    inbox.setFilter("mentions");
    expect(inbox.getSnapshot()).toMatchObject({ status: "loading", items: [] });
    await settle();
    expect(keysOf(inbox.getSnapshot().items)).toEqual([`mention:${uuidOf(3, 5)}`]);
    expect(setup.asked(`GET ${inboxPath}?filter=mentions`)).toHaveLength(1);

    inbox.setUnreadsOnly(true);
    await settle();
    expect(setup.asked(`GET ${inboxPath}?filter=mentions&unreadsOnly=1`)).toHaveLength(1);
    expect(inbox.getSnapshot()).toMatchObject({ filter: "mentions", unreadsOnly: true });
  });

  it("pages on, keeps older pages through a live refresh, and drops a stale page", async () => {
    const setup = inboxSetup();
    const firstCursor = cursorOf(mentionItem(4));
    setup.server.pages.set(
      "",
      inboxPage([mentionItem(6), mentionItem(5), mentionItem(4)], 6, firstCursor),
    );
    const secondQuery = queryOf({ before: firstCursor });
    setup.server.pages.set(secondQuery, inboxPage([mentionItem(3), mentionItem(2)], 6));
    const inbox = started(setup);
    setup.hub.bind(setup.binding);
    await settle();
    expect(inbox.getSnapshot().hasMore).toBe(true);
    await inbox.loadMore();
    expect(setup.asked(`GET ${inboxPath}?${secondQuery}`)).toHaveLength(1);
    expect(inbox.getSnapshot().items).toHaveLength(5);
    expect(inbox.getSnapshot().hasMore).toBe(false);

    // A new mention arrives: the first page moves on, the older ones stay.
    setup.server.pages.set(
      "",
      inboxPage([mentionItem(7), mentionItem(6), mentionItem(5)], 7, cursorOf(mentionItem(5))),
    );
    setup.hub.emit({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 7,
      authorUserId: bram.id,
      mentions: { userIds: [ada.id], channel: false, here: false },
    });
    await settle();
    expect(inbox.getSnapshot().items.map(({ itemKey }) => itemKey)).toEqual([
      String(mentionItem(7)["itemKey"]),
      String(mentionItem(6)["itemKey"]),
      String(mentionItem(5)["itemKey"]),
      String(mentionItem(4)["itemKey"]),
      String(mentionItem(3)["itemKey"]),
      String(mentionItem(2)["itemKey"]),
    ]);
    expect(inbox.getSnapshot().unreadCount).toBe(7);

    // Another device reads an item on page 2: InboxChanged refreshes loaded pages so older unread marks update.
    const cursor5 = cursorOf(mentionItem(5));
    setup.server.pages.set(
      queryOf({ before: cursor5 }),
      inboxPage([mentionItem(4), mentionItem(3), mentionItem(2, { isUnread: false })], 6),
    );
    setup.server.pages.set(
      "",
      inboxPage([mentionItem(7), mentionItem(6), mentionItem(5)], 6, cursor5),
    );
    setup.hub.emit({ _tag: "InboxChanged" });
    await settle();
    const olderTwo = inbox
      .getSnapshot()
      .items.find(({ itemKey }) => itemKey === String(mentionItem(2)["itemKey"]));
    expect(olderTwo?.isUnread).toBe(false);
    expect(inbox.getSnapshot().unreadCount).toBe(6);

    // A page asked while only page 1 was held is dropped if a live refresh moved nextBefore first.
    const movedSetup = inboxSetup();
    const oldCursor = cursorOf(mentionItem(4));
    const newCursor = cursorOf(mentionItem(6));
    movedSetup.server.pages.set(
      "",
      inboxPage([mentionItem(6), mentionItem(5), mentionItem(4)], 3, oldCursor),
    );
    const oldSecondQuery = queryOf({ before: oldCursor });
    movedSetup.server.pages.set(oldSecondQuery, inboxPage([mentionItem(3), mentionItem(2)], 3));
    const movedInbox = started(movedSetup);
    movedSetup.hub.bind(movedSetup.binding);
    await settle();

    movedSetup.server.hold(`GET ${inboxPath}?${oldSecondQuery}`);
    const overlapping = movedInbox.loadMore();
    await settle();
    movedSetup.server.pages.set(
      "",
      inboxPage([mentionItem(8), mentionItem(7), mentionItem(6)], 5, newCursor),
    );
    movedSetup.hub.emit({ _tag: "InboxChanged" });
    await settle();
    movedSetup.server.release(`GET ${inboxPath}?${oldSecondQuery}`);
    await overlapping;
    await settle();
    // Stale page after oldCursor must not append behind [8, 7, 6] (which would skip 5 and 4).
    expect(movedInbox.getSnapshot().items.map(({ itemKey }) => itemKey)).toEqual([
      String(mentionItem(8)["itemKey"]),
      String(mentionItem(7)["itemKey"]),
      String(mentionItem(6)["itemKey"]),
    ]);
    expect(movedInbox.getSnapshot().loadingMore).toBe(false);

    // A page asked before a filter switch never lands in the new list.
    setup.server.pages.set("", inboxPage([mentionItem(9)], 1, firstCursor));
    await inbox.refresh();
    setup.server.hold(`GET ${inboxPath}?${secondQuery}`);
    const late = inbox.loadMore();
    await settle();
    expect(inbox.getSnapshot().loadingMore).toBe(true);
    inbox.setFilter("threads");
    setup.server.release(`GET ${inboxPath}?${secondQuery}`);
    await late;
    await settle();
    expect(inbox.getSnapshot()).toMatchObject({ filter: "threads", loadingMore: false, items: [] });
  });

  it("keeps newly loaded rows when loadMore finishes while a multi-page live refresh is running", async () => {
    const setup = inboxSetup();
    const cursor5 = cursorOf(mentionItem(5));
    const cursor3 = cursorOf(mentionItem(3));
    const page2Query = queryOf({ before: cursor5 });
    const page3Query = queryOf({ before: cursor3 });
    setup.server.pages.set("", inboxPage([mentionItem(6), mentionItem(5)], 6, cursor5));
    setup.server.pages.set(page2Query, inboxPage([mentionItem(4), mentionItem(3)], 6, cursor3));
    setup.server.pages.set(page3Query, inboxPage([mentionItem(2), mentionItem(1)], 6));
    const inbox = started(setup);
    setup.hub.bind(setup.binding);
    await settle();
    await inbox.loadMore();
    expect(inbox.getSnapshot().items).toHaveLength(4);

    // Start a multi-page live refresh (InboxChanged) and pause on page 2.
    setup.server.hold(`GET ${inboxPath}?${page2Query}`);
    setup.hub.emit({ _tag: "InboxChanged" });
    await settle();

    // While the refresh is waiting on page 2, the user scrolls and loads page 3.
    await inbox.loadMore();
    expect(inbox.getSnapshot().items).toHaveLength(6);

    // Release page 2 of the refresh: the refresh dynamically includes page 3 so rows 2 and 1 stay visible.
    setup.server.release(`GET ${inboxPath}?${page2Query}`);
    await settle();
    expect(inbox.getSnapshot().items.map(({ itemKey }) => itemKey)).toEqual([
      String(mentionItem(6)["itemKey"]),
      String(mentionItem(5)["itemKey"]),
      String(mentionItem(4)["itemKey"]),
      String(mentionItem(3)["itemKey"]),
      String(mentionItem(2)["itemKey"]),
      String(mentionItem(1)["itemKey"]),
    ]);
    expect(inbox.getSnapshot().hasMore).toBe(false);
  });

  it("marks one item read at once, sends a thread's last reply, and rolls back a refusal", async () => {
    const setup = inboxSetup();
    setup.server.setUnreadCount(2);
    setup.server.pages.set("", inboxPage([threadItem(2), mentionItem(1)], 2));
    const inbox = started(setup);
    setup.hub.bind(setup.binding);
    await settle();
    const thread = inbox.getSnapshot().items[0];
    expect(thread?.["_tag"]).toBe("InboxThread");

    const marking = inbox.markRead(thread?.itemKey ?? "");
    expect(inbox.getSnapshot().items[0]?.isUnread).toBe(false);
    expect(inbox.getSnapshot().unreadCount).toBe(1);
    expect(await marking).toEqual({ ok: true, value: undefined });
    const [read] = setup.asked(`POST ${inboxPath}/read`);
    expect(JSON.parse(read?.body ?? "{}")).toEqual({
      kind: "thread",
      channelId: generalChannel.id,
      messageId: uuidOf(2, 6),
      lastReplySequence: 9,
    });
    expect(inbox.getSnapshot().unreadCount).toBe(1);

    setup.server.refuse(`POST ${inboxPath}/read`, json(503, {}));
    const mention = inbox.getSnapshot().items[1];
    const refused = await inbox.markRead(mention?.itemKey ?? "");
    expect(refused.ok ? null : refused.problem).toMatch(/available/);
    expect(inbox.getSnapshot().items[1]?.isUnread).toBe(true);
    expect(inbox.getSnapshot().unreadCount).toBe(1);
    // An item already read is not sent again.
    await inbox.markRead(thread?.itemKey ?? "");
    expect(setup.asked(`POST ${inboxPath}/read`)).toHaveLength(2);
  });

  it("keeps an item read while its mark is in flight, even through a refresh", async () => {
    const setup = inboxSetup();
    setup.server.setUnreadCount(1);
    setup.server.pages.set("", inboxPage([mentionItem(1)], 1));
    const inbox = started(setup);
    setup.hub.bind(setup.binding);
    await settle();
    setup.server.hold(`POST ${inboxPath}/read`);
    const marking = inbox.markRead(inbox.getSnapshot().items[0]?.itemKey ?? "");
    setup.hub.emit({ _tag: "InboxChanged" });
    await settle();
    expect(inbox.getSnapshot().items[0]?.isUnread).toBe(false);
    expect(inbox.getSnapshot().unreadCount).toBe(0);
    setup.server.release(`POST ${inboxPath}/read`);
    await marking;
    expect(inbox.getSnapshot().unreadCount).toBe(0);
  });

  it("marks everything read, and puts the list back when the server refuses", async () => {
    const setup = inboxSetup();
    setup.server.setUnreadCount(2);
    setup.server.pages.set("", inboxPage([mentionItem(2), reactionItem(1)], 2));
    const inbox = started(setup);
    setup.hub.bind(setup.binding);
    await settle();

    setup.server.refuse(`POST ${inboxPath}/mark-all-read`, json(500, {}));
    const refused = inbox.markAllRead();
    expect(inbox.getSnapshot()).toMatchObject({ markingAll: true, unreadCount: 0 });
    expect(inbox.getSnapshot().items.every(({ isUnread }) => !isUnread)).toBe(true);
    expect(await refused).toMatchObject({ ok: false });
    expect(inbox.getSnapshot()).toMatchObject({ markingAll: false, unreadCount: 2 });
    expect(inbox.getSnapshot().items.every(({ isUnread }) => isUnread)).toBe(true);

    setup.server.allow(`POST ${inboxPath}/mark-all-read`);
    expect(await inbox.markAllRead()).toEqual({ ok: true, value: undefined });
    expect(inbox.getSnapshot()).toMatchObject({ markingAll: false, unreadCount: 0 });
  });

  it("reads again on the notices that change it, gathered into one read, and after a reconnect", async () => {
    const setup = inboxSetup();
    const clock = fakeClock();
    setup.server.pages.set("", inboxPage([], 0));
    const inbox = createInboxController({
      api: setup.api,
      workspace: setup.hub,
      onSessionEnded: setup.onSessionEnded,
      setTimer: clock.setTimer,
      refreshDelayMs: 300,
    });
    inbox.start();
    setup.hub.bind(setup.binding);
    await settle();
    const reads = () => setup.asked(`GET ${inboxPath}`).length;
    expect(reads()).toBe(1);

    const channelId = generalChannel.id;
    setup.hub.emit({ _tag: "ChannelMessage", channelId, sequence: 4, authorUserId: ada.id });
    setup.hub.emit({
      _tag: "ChannelMessage",
      channelId,
      sequence: 5,
      authorUserId: bram.id,
      isReply: false,
    });
    await clock.advance(300);
    expect(reads()).toBe(1);

    setup.server.pages.set("", inboxPage([mentionItem(1)], 1));
    setup.hub.emit({
      _tag: "ChannelMessage",
      channelId,
      sequence: 6,
      authorUserId: bram.id,
      isReply: false,
      mentions: { userIds: [ada.id], channel: false, here: false },
    });
    setup.hub.emit({ _tag: "ChannelRead", channelId, lastReadSequence: 6 });
    setup.hub.emit({ _tag: "ChannelNotifyChanged", channelId, setting: "nothing" });
    await clock.advance(299);
    expect(reads()).toBe(1);
    await clock.advance(1);
    expect(reads()).toBe(2);
    expect(inbox.getSnapshot().unreadCount).toBe(1);

    setup.hub.setStatus("reconnecting");
    setup.hub.setStatus("connected");
    await settle();
    expect(reads()).toBe(3);
  });

  it("never shows one workspace's or account's Inbox in another", async () => {
    const setup = inboxSetup();
    setup.server.pages.set("", inboxPage([mentionItem(1)], 4));
    setup.server.hold(`GET ${inboxPath}`);
    const inbox = started(setup);
    setup.hub.bind(setup.binding);
    await settle();
    // Bram signs in elsewhere before Ada's Inbox answers.
    setup.hub.bind({ accountId: bram.id, workspaceId: designWorkspace.id, token: "bram-token" });
    setup.server.release(`GET ${inboxPath}`);
    await settle();
    expect(inbox.getSnapshot()).toMatchObject({ items: [], unreadCount: 0 });

    setup.hub.bind(setup.binding);
    await settle();
    expect(inbox.getSnapshot().unreadCount).toBe(4);
    setup.hub.bind(null);
    expect(inbox.getSnapshot()).toMatchObject({ status: "idle", items: [], unreadCount: 0 });
  });

  it("reports a dead session and shows a problem it can try again", async () => {
    const setup = inboxSetup();
    setup.server.refuse(`GET ${inboxPath}`, json(401, {}));
    const inbox = started(setup);
    setup.hub.bind(setup.binding);
    await settle();
    expect(setup.sessionEnded).toEqual([ada.id]);
    expect(inbox.getSnapshot().problem).toMatch(/Sign in again/);
    setup.server.allow(`GET ${inboxPath}`);
    await inbox.refresh();
    expect(inbox.getSnapshot().problem).toBeNull();
  });
});

const nameOf = (userId: string) => (userId === ada.id ? ada.name : undefined);

describe("inbox model", () => {
  it("says who did what, where, and reads tokens as names", () => {
    const mention = inboxRowOf(item(mentionItem(1)), ada.id, nameOf);
    expect(mention).toMatchObject({
      kind: "mention",
      unread: true,
      place: "#general",
      headline: "Bram mentioned you",
      excerpt: "Hi @Ada, look at 1",
      context: null,
    });
    expect(inboxRowOf(item(mentionItem(1, { mentionKind: "here" })), ada.id, nameOf).headline).toBe(
      "Bram mentioned @here",
    );
    expect(inboxRowOf(item(threadItem(2)), ada.id, nameOf)).toMatchObject({
      headline: "Bram replied",
      excerpt: "Sounds good",
      context: "Ada: Plan 2",
    });
    const reaction = inboxRowOf(item(reactionItem(3)), ada.id, nameOf);
    expect(reaction).toMatchObject({
      headline: "Bram and Grace reacted to your message",
      emojis: "🎉 2  👍 1",
      excerpt: "Shipped it",
    });
    expect(inboxAccessibilityLabel(reaction, "5m")).toBe(
      "Unread. Bram and Grace reacted to your message in #general. 🎉 2  👍 1. Shipped it. 5m",
    );
    const dm = inboxRowOf(
      item(
        mentionItem(4, {
          channelKind: "conversation",
          channelName: null,
          channelVisibility: "private",
          people: [
            { userId: ada.id, name: ada.name, image: null, isInWorkspace: true },
            { userId: bram.id, name: bram.name, image: null, isInWorkspace: true },
          ],
          isUnread: false,
        }),
      ),
      ada.id,
      nameOf,
    );
    expect(dm).toMatchObject({ place: "Bram", unread: false });
  });

  it("names reactors calmly", () => {
    expect(reactorNames([], 1)).toBe("Someone");
    expect(reactorNames(["Bram"], 1)).toBe("Bram");
    expect(reactorNames(["Bram"], 2)).toBe("Bram and 1 other");
    expect(reactorNames(["Bram", "Grace"], 2)).toBe("Bram and Grace");
    expect(reactorNames(["Bram", "Grace", "Ada"], 5)).toBe("Bram, Grace and 3 others");
  });

  it("opens a thread for a thread or a reply, and the channel otherwise", () => {
    expect(chatPathOf(inboxTargetOf(item(threadItem(2))))).toBe(
      `/channel/${generalChannel.id}/thread/${uuidOf(2, 6)}`,
    );
    expect(chatPathOf(inboxTargetOf(item(mentionItem(1, { parentMessageId: uuidOf(9, 1) }))))).toBe(
      `/channel/${generalChannel.id}/thread/${uuidOf(9, 1)}`,
    );
    expect(chatPathOf(inboxTargetOf(item(reactionItem(3))))).toBe(`/channel/${generalChannel.id}`);
    expect(inboxReadRequestOf(item(reactionItem(3)))).toEqual({
      kind: "reaction",
      channelId: generalChannel.id,
      messageId: uuidOf(3, 7),
    });
  });

  it("has a calm empty Inbox for every filter", () => {
    expect(inboxEmptyCopy("all", false).title).toBe("Your Inbox is empty");
    expect(inboxEmptyCopy("reactions", false).title).toBe("No reactions yet");
    expect(inboxEmptyCopy("threads", true)).toEqual({
      title: "You're all caught up",
      body: "Nothing unread in Threads.",
    });
  });

  it("looks again only for notices that can change the Inbox", () => {
    const channelId = generalChannel.id;
    expect(
      touchesInbox(
        { _tag: "ChannelMessage", channelId, sequence: 1, authorUserId: ada.id },
        ada.id,
      ),
    ).toBe(false);
    expect(
      touchesInbox(
        { _tag: "ChannelMessage", channelId, sequence: 1, authorUserId: bram.id, isReply: true },
        ada.id,
      ),
    ).toBe(true);
    expect(touchesInbox({ _tag: "MessageReacted", channelId }, ada.id)).toBe(true);
    expect(touchesInbox({ _tag: "Typing", channelId, userId: bram.id, typing: true }, ada.id)).toBe(
      false,
    );
  });
});
