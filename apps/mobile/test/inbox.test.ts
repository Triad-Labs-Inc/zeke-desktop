import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import {
  inboxItemPath,
  inboxPillsOf,
  inboxReadTargetOf,
  inboxViewAfterPill,
  inboxRowOf,
  inboxTabAccessibilityLabel,
  maxRefreshPages,
  mergedInboxHead,
  withReadMarks,
} from "../src/lib/inboxModel.ts";
import { readInboxItem, type InboxDocComment, type InboxItem } from "../src/lib/wire.ts";
import { createInboxController } from "../src/state/inboxController.ts";
import { adaInAcme, fakeHub, workspaceSnapshot } from "./chatServer.ts";
import { uuidOf } from "./chatSamples.ts";
import { acmeWorkspace, ada, bram, noWait, scriptedFetch, settle } from "./fakes.ts";
import { generalChannel } from "./shellSamples.ts";

const serverOrigin = "https://work.zeke.so";
const inboxPath = `/api/workspaces/${acmeWorkspace.id}/inbox`;
const general = generalChannel.id;

/** Item `n`'s time: a minute older for each `n`, in UTC, so no time zone changes the order. */
const timeOf = (n: number) => new Date(Date.UTC(2026, 11, 9, 12, 0) - n * 60_000).toISOString();

const mention = (n: number, change: Record<string, unknown> = {}) => ({
  _tag: "InboxMention",
  itemKey: `mention:${uuidOf(n, 4)}`,
  activityAt: timeOf(n),
  isUnread: true,
  channelId: general,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  messageId: uuidOf(n, 4),
  sequence: n + 1,
  parentMessageId: null,
  mentionKind: "direct",
  author: { _tag: "Person", userId: bram.id, name: bram.name, image: null },
  slackAuthor: null,
  excerpt: `Hey <@${ada.id}> #${n}`,
  excerptCut: false,
  createdAt: timeOf(n),
  fileCount: 0,
  ...change,
});

const cursorAfter = (n: number) => ({
  activityAt: timeOf(n).replace("Z", "123Z"),
  itemKey: `mention:${uuidOf(n, 4)}`,
});

/** Page `index` (from 0) of `size` items, mentions numbered from `index * size + 1`. */
const page = (
  numbers: ReadonlyArray<number>,
  options: {
    readonly hasMore?: boolean;
    readonly unreadCount?: number;
    readonly read?: ReadonlyArray<number>;
  } = {},
) => {
  const last = numbers.at(-1);
  const hasMore = options.hasMore ?? false;
  return {
    _tag: "InboxPage",
    items: numbers.map((n) => mention(n, { isUnread: !(options.read ?? []).includes(n) })),
    hasMore,
    nextBefore: hasMore && last !== undefined ? cursorAfter(last) : null,
    unreadCount: options.unreadCount ?? numbers.length,
  };
};

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** A first page, of mentions and doc comments as the server sends them. */
type FirstPage = Omit<ReturnType<typeof page>, "items"> & {
  readonly items: ReadonlyArray<ReturnType<typeof mention> | InboxItem>;
};

const setup = async (first: FirstPage) => {
  const net = scriptedFetch(serverOrigin);
  const api = createApiClient({
    serverOrigin,
    scheme: "zeke-mobile",
    fetch: net.fetch,
    getRetries: 0,
    sleep: noWait,
  });
  const hub = fakeHub(workspaceSnapshot());
  const sessionEnded: Array<string> = [];
  const inbox = createInboxController({
    api,
    workspace: hub,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
  });
  const counts: Array<number> = [];
  inbox.subscribe(() => {
    const { unreadCount } = inbox.getSnapshot();
    if (counts.at(-1) !== unreadCount) {
      counts.push(unreadCount);
    }
  });
  inbox.start();
  hub.bind(adaInAcme);
  await settle();
  net.next(`GET ${inboxPath}`).answer(200, first);
  await settle();
  expect(inbox.getSnapshot().status).toBe("ready");
  return { net, hub, inbox, counts, sessionEnded };
};

/** The `n` each item was made from: the last part of its message id, in hexadecimal. */
const numbersOf = (items: ReadonlyArray<InboxItem>) =>
  items.map((item) => Number.parseInt(item.itemKey.split("-").at(-1) ?? "", 16));

const unreadNumbersOf = (items: ReadonlyArray<InboxItem>) =>
  numbersOf(items.filter(({ isUnread }) => isUnread));

/** Loads pages after the first until `pages` are loaded, answering each with ten items. */
const loadPages = async (
  context: Awaited<ReturnType<typeof setup>>,
  pages: number,
  total = pages * 10,
) => {
  for (let index = 1; index < pages; index += 1) {
    const loading = context.inbox.loadMore();
    await settle();
    const from = index * 10 + 1;
    context.net
      .next(`GET ${inboxPath}?beforeActivityAt=`)
      .answer(200, page(range(from, from + 9), { hasMore: from + 9 < total }));
    await loading;
  }
};

const item = (n: number, change: Record<string, unknown> = {}) => {
  const read = readInboxItem(mention(n, change));
  if (read === undefined) {
    throw new Error("Not an Inbox item.");
  }
  return read;
};

describe("inbox model", () => {
  it("joins a fresh first page above the older rows already loaded", () => {
    const loaded = [item(1), item(2), item(3), item(4)];
    const fresh = [item(0), item(1, { isUnread: false })];
    expect(numbersOf(mergedInboxHead(fresh, true, loaded))).toEqual([0, 1, 2, 3, 4]);
    expect(mergedInboxHead(fresh, true, loaded)[1]?.isUnread).toBe(false);
    // Without more pages, the fresh page is the whole list.
    expect(numbersOf(mergedInboxHead(fresh, false, loaded))).toEqual([0, 1]);
  });

  it("keeps items marked here read in an answer that predates the mark", () => {
    const items = [item(1), item(2)];
    expect(
      unreadNumbersOf(withReadMarks(items, new Set([items[0]?.itemKey ?? ""]), false)),
    ).toEqual([2]);
    expect(unreadNumbersOf(withReadMarks(items, new Set(), true))).toEqual([]);
  });

  it("marks a thread read up to the reply it showed, and opens a reply in its thread", () => {
    expect(inboxReadTargetOf(item(1))).toEqual({
      kind: "mention",
      channelId: general,
      messageId: uuidOf(1, 4),
    });
    expect(inboxItemPath(item(1))).toBe(`/channel/${general}`);
    expect(inboxItemPath(item(2, { parentMessageId: uuidOf(9, 4) }))).toBe(
      `/channel/${general}/thread/${uuidOf(9, 4)}`,
    );
  });

  it("names its rows plainly, and reads the tab's count as unread items", () => {
    const row = inboxRowOf(item(1), {
      viewerId: ada.id,
      now: Date.parse(timeOf(0)),
      nameOf: (userId) => (userId === ada.id ? ada.name : undefined),
    });
    expect(row).toMatchObject({
      headline: "Bram mentioned you",
      place: "#general",
      excerpt: "Hey @Ada #1",
      timeLabel: "1m",
      unread: true,
    });
    expect(row.accessibilityLabel).toBe("Bram mentioned you, in #general, Hey @Ada #1, 1m, unread");
    expect(inboxTabAccessibilityLabel(0)).toBe("Inbox");
    expect(inboxTabAccessibilityLabel(1)).toBe("Inbox, 1 unread");
    expect(inboxTabAccessibilityLabel(150)).toBe("Inbox, more than 99 unread");
    expect(inboxTabAccessibilityLabel(3)).not.toMatch(/mention/);
  });
});

const docCommentItem = (change: Record<string, unknown> = {}): InboxItem => {
  const value = readInboxItem({
    _tag: "InboxDocComment",
    itemKey: `doc_comment:${uuidOf(2, 8)}`,
    activityAt: timeOf(2),
    isUnread: true,
    docId: uuidOf(1, 8),
    docTitle: "Board update",
    commentId: uuidOf(2, 8),
    reason: "mention",
    author: { _tag: "Person", userId: bram.id, name: bram.name, image: null },
    quote: "Beta activation",
    excerpt: `<@${ada.id}> is this the 7-day number?`,
    excerptCut: false,
    replyCount: 0,
    ...change,
  });
  if (value === undefined) {
    throw new Error("A doc comment item expected.");
  }
  return value;
};

const docRowOf = (inboxItem: InboxItem) =>
  inboxRowOf(inboxItem, {
    viewerId: ada.id,
    now: Date.parse(timeOf(0)),
    nameOf: (userId) => (userId === ada.id ? ada.name : undefined),
  });

describe("doc comment rows", () => {
  it("say who and why, on which doc, with the quoted text above the comment (Paper M23)", () => {
    const row = docRowOf(docCommentItem());
    expect(row).toMatchObject({
      headline: "Bram mentioned you in a comment",
      place: "Board update",
      actor: { name: "Bram", tintKey: bram.id },
      action: "mentioned you in Board update",
      quote: "“Beta activation”",
      excerpt: "@Ada is this the 7-day number?",
      detail: null,
      timeLabel: "2m",
      unread: true,
    });
    expect(row.accessibilityLabel).toBe(
      "Bram mentioned you in a comment, in Board update, “Beta activation”, @Ada is this the 7-day number?, 2m, unread",
    );
    const replied = docRowOf(docCommentItem({ reason: "reply" }));
    expect(replied).toMatchObject({
      headline: "Bram replied to a comment",
      action: "replied on Board update",
    });
    const commented = docRowOf(docCommentItem({ reason: "comment" }));
    expect(commented).toMatchObject({
      headline: "Bram commented on your doc",
      action: "commented on Board update",
    });
    const untitled = docRowOf(docCommentItem({ docTitle: "", quote: "" }));
    expect(untitled).toMatchObject({ place: "Untitled", quote: null });
    // A message row has no quote, and names its author first.
    expect(docRowOf(item(1))).toMatchObject({
      quote: null,
      actor: { name: "Bram" },
      action: "in #general",
    });
  });

  it("name the author of the event they show, with its own reason", () => {
    // Under All, a plain reply after someone else's mention is shown as the reply.
    const reply = docRowOf(
      docCommentItem({
        reason: "reply",
        author: { _tag: "Person", userId: "coraUser03", name: "Cora", image: null },
        excerpt: "I can confirm too.",
      }),
    );
    expect(reply.headline).toBe("Cora replied to a comment");
    expect(reply.excerpt).toBe("I can confirm too.");
    expect(reply.headline).not.toMatch(/mentioned/);
    // Under Mentions, the mention is shown with its own author.
    const mentioned = docRowOf(
      docCommentItem({
        author: { _tag: "Person", userId: "eliUser04", name: "Eli", image: null },
        excerpt: `<@${ada.id}> please confirm.`,
      }),
    );
    expect(mentioned.headline).toBe("Eli mentioned you in a comment");
    expect(mentioned.excerpt).toBe("@Ada please confirm.");
  });

  it("open their doc at the comment, and are marked read by their doc and comment", () => {
    expect(inboxItemPath(docCommentItem())).toBe(`/doc/${uuidOf(1, 8)}?commentId=${uuidOf(2, 8)}`);
    expect(inboxReadTargetOf(docCommentItem())).toEqual({
      kind: "doc_comment",
      docId: uuidOf(1, 8),
      commentId: uuidOf(2, 8),
    });
  });
});

const linkItem = (change: Record<string, unknown> = {}): InboxItem => {
  const value = readInboxItem({
    _tag: "InboxDocPublicLink",
    itemKey: `doc_public_link:${uuidOf(1, 8)}`,
    activityAt: timeOf(2),
    isUnread: true,
    docId: uuidOf(1, 8),
    docTitle: "Board update",
    enabledBy: { _tag: "Person", userId: bram.id, name: bram.name, image: null },
    ...change,
  });
  if (value === undefined) {
    throw new Error("A doc public link item expected.");
  }
  return value;
};

describe("doc public link rows", () => {
  it("say who turned the link on, and on which doc", () => {
    const row = docRowOf(linkItem());
    expect(row).toMatchObject({
      headline: "Bram turned on a public link",
      place: "Board update",
      actor: { name: "Bram", tintKey: bram.id },
      action: "turned on a public link to Board update",
      quote: null,
      excerpt: "Anyone with the link can read this doc.",
      detail: null,
      timeLabel: "2m",
      unread: true,
    });
    expect(row.accessibilityLabel).toBe(
      "Bram turned on a public link, in Board update, Anyone with the link can read this doc., 2m, unread",
    );
    expect(docRowOf(linkItem({ docTitle: "" })).place).toBe("Untitled");
  });

  it("open their doc, and are marked read by their doc", () => {
    expect(inboxItemPath(linkItem())).toBe(`/doc/${uuidOf(1, 8)}`);
    expect(inboxReadTargetOf(linkItem())).toEqual({
      kind: "doc_public_link",
      docId: uuidOf(1, 8),
    });
  });
});

const savedReminder = (change: Record<string, unknown> = {}): InboxItem => {
  const { mentionKind: _mentionKind, ...message } = mention(1);
  const read = readInboxItem({
    ...message,
    _tag: "InboxSavedReminder",
    itemKey: `saved_reminder:${uuidOf(1, 4)}`,
    savedItemId: uuidOf(1, 7),
    excerpt: "Check the pricing page",
    docShared: null,
    ...change,
  });
  if (read === undefined) {
    throw new Error("Not a saved reminder.");
  }
  return read;
};

describe("saved reminder rows", () => {
  const context = { viewerId: ada.id, now: Date.parse(timeOf(0)), nameOf: () => undefined };

  it("say whose message, where, its words and that it is a reminder", () => {
    expect(inboxRowOf(savedReminder(), context)).toMatchObject({
      actor: { name: "Bram" },
      action: "in #general · Reminder",
      excerpt: "Check the pricing page",
      detail: null,
      accessibilityLabel:
        "Reminder about Bram's message, in #general, Check the pricing page, 1m, unread",
    });
    const card = savedReminder({
      excerpt: "",
      docShared: { docId: uuidOf(1, 9), title: "Launch plan", role: "view" },
      parentMessageId: uuidOf(9, 4),
    });
    expect(inboxRowOf(card, context)).toMatchObject({
      excerpt: "Shared a doc: Launch plan",
      detail: "In a thread",
    });
  });

  it("open at their message, however old, and are marked read by it", () => {
    expect(inboxItemPath(savedReminder())).toBe(`/channel/${general}?messageId=${uuidOf(1, 4)}`);
    expect(inboxItemPath(savedReminder({ parentMessageId: uuidOf(9, 4) }))).toBe(
      `/channel/${general}/thread/${uuidOf(9, 4)}?messageId=${uuidOf(1, 4)}&sequence=2`,
    );
    expect(inboxReadTargetOf(savedReminder())).toEqual({
      kind: "saved_reminder",
      channelId: general,
      messageId: uuidOf(1, 4),
      remindedAt: timeOf(1),
    });
  });
});

describe("inbox controller and saved reminders", () => {
  it("reads the Inbox again when a reminder fires, and lets one completed here go at once", async () => {
    const { net, inbox, hub } = await setup(page([2]));
    hub.emit({ _tag: "SavedItemsChanged", dueCount: 1, remindedItemId: uuidOf(1, 7) });
    await settle();
    net
      .next(`GET ${inboxPath}`)
      .answer(200, { ...page([2], { unreadCount: 2 }), items: [savedReminder(), mention(2)] });
    await settle();
    const [reminder] = inbox.getSnapshot().items;
    expect(reminder?.["_tag"]).toBe("InboxSavedReminder");
    expect(inbox.getSnapshot().unreadCount).toBe(2);

    // A read that started before the change answers after it.
    hub.emit({ _tag: "InboxChanged" });
    await settle();
    if (reminder !== undefined) {
      inbox.reminderSettled(reminder);
    }
    expect(numbersOf(inbox.getSnapshot().items)).toEqual([2]);
    expect(inbox.getSnapshot().unreadCount).toBe(1);
    net
      .next(`GET ${inboxPath}`)
      .answer(200, { ...page([2], { unreadCount: 2 }), items: [savedReminder(), mention(2)] });
    await settle();
    expect(numbersOf(inbox.getSnapshot().items)).toEqual([2]);
    expect(inbox.getSnapshot().unreadCount).toBe(1);
    // The list cannot be read again: what the server took stands all the same.
    net.next(`GET ${inboxPath}`).answer(503, {});
    await settle();
    expect(numbersOf(inbox.getSnapshot().items)).toEqual([2]);
    expect(inbox.getSnapshot().unreadCount).toBe(1);
  });

  it("keeps no row past the pages read again once something may be out of the person's reach", async () => {
    for (const notice of [
      { _tag: "ChannelsChanged" },
      { _tag: "SavedItemsChanged", dueCount: 0, remindedItemId: null },
      // A reply deleted, or one past what the channel keeps: it says no more than an edit does.
      { _tag: "MessagesChanged", channelId: general, change: 9 },
    ] as const) {
      const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 70 }));
      const { net, inbox, hub } = context;
      await loadPages(context, 7, 80);
      expect(inbox.getSnapshot().items).toHaveLength(70);
      hub.emit(notice);
      await settle();
      for (let index = 0; index < maxRefreshPages; index += 1) {
        const from = index * 10 + 1;
        net
          .next(`GET ${inboxPath}${index === 0 ? "" : "?beforeActivityAt="}`)
          .answer(200, page(range(from, from + 9), { hasMore: true }));
        await settle();
      }
      expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(1, 50));
      // The rest is one scroll away, read afresh from there.
      const more = inbox.loadMore();
      await settle();
      const next = net.next(`GET ${inboxPath}?beforeActivityAt=`);
      expect(next.request.url).toContain(encodeURIComponent(cursorAfter(50).itemKey));
      next.answer(200, page(range(51, 60), { hasMore: true }));
      await more;
      expect(inbox.getSnapshot().items).toHaveLength(60);
    }
  });
});

describe("a change that takes nothing away", () => {
  it("keeps the rows past the pages read again", async () => {
    for (const notice of [
      { _tag: "MessagesChanged", channelId: general, change: 9, reactionOnly: true },
      { _tag: "MessagesChanged", channelId: uuidOf(5, 2), change: 9 },
    ] as const) {
      const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 70 }));
      const { net, inbox, hub } = context;
      await loadPages(context, 7, 80);
      hub.emit(notice);
      await settle();
      for (let index = 0; index < maxRefreshPages; index += 1) {
        const from = index * 10 + 1;
        net
          .next(`GET ${inboxPath}${index === 0 ? "" : "?beforeActivityAt="}`)
          .answer(200, page(range(from, from + 9), { hasMore: true }));
        await settle();
      }
      expect(inbox.getSnapshot().items).toHaveLength(70);
    }
  });
});

describe("a tap on a row a moment old", () => {
  it("marks read the reminder the row showed, not one that fired since", async () => {
    const newer = savedReminder({ activityAt: timeOf(0) });
    const { net, inbox } = await setup({ ...page([2]), items: [newer, mention(2)] });
    void inbox.markRead(savedReminder());
    await settle();
    const { request } = net.next(`POST ${inboxPath}/read`);
    expect(JSON.parse(request.body ?? "{}")).toMatchObject({ remindedAt: timeOf(1) });
  });
});

describe("inbox controller", () => {
  it("lists, filters, shows unread only, loads older pages and badges the unread count", async () => {
    const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 12 }));
    const { net, inbox } = context;
    expect(inbox.getSnapshot()).toMatchObject({ unreadCount: 12, hasMore: true });
    await loadPages(context, 2, 20);
    expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(1, 20));
    expect(net.asked(`GET ${inboxPath}?beforeActivityAt=`)[0]?.url).toContain(
      `beforeItemKey=mention%3A${uuidOf(10, 4)}`,
    );

    inbox.setFilter("mentions");
    expect(inbox.getSnapshot()).toMatchObject({ items: [], status: "loading" });
    await settle();
    net.next(`GET ${inboxPath}?filter=mentions`).answer(200, page([3], { unreadCount: 12 }));
    await settle();
    inbox.setUnreadsOnly(true);
    await settle();
    net.next(`GET ${inboxPath}?filter=mentions&unreadsOnly=1`).answer(200, page([3]));
    await settle();
    expect(numbersOf(inbox.getSnapshot().items)).toEqual([3]);
  });

  it("never lets an older read's answer raise the badge again", async () => {
    const { net, inbox, counts } = await setup(page(range(1, 4), { unreadCount: 4 }));
    const [first, second, third] = inbox.getSnapshot().items;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("Three items expected.");
    }
    void inbox.markRead(first);
    void inbox.markRead(second);
    expect(inbox.getSnapshot().unreadCount).toBe(2);
    await settle();
    const [readFirst, readSecond] = net.held(`POST ${inboxPath}/read`);
    expect(readFirst?.body).toEqual({
      kind: "mention",
      channelId: general,
      messageId: uuidOf(1, 4),
      includeDocs: true,
      includePublicDocLinks: true,
      includeSavedReminders: true,
    });
    // The newer answer first, then the older one with the count before the second read.
    readSecond?.answer(200, {
      _tag: "InboxItemRead",
      kind: "mention",
      channelId: general,
      messageId: uuidOf(2, 4),
      unreadCount: 2,
    });
    await settle();
    readFirst?.answer(200, {
      _tag: "InboxItemRead",
      kind: "mention",
      channelId: general,
      messageId: uuidOf(1, 4),
      unreadCount: 3,
    });
    await settle();
    expect(inbox.getSnapshot().unreadCount).toBe(2);

    // Mark all read, and a read answered after it with an older count.
    void inbox.markRead(third);
    await settle();
    const readThird = net.next(`POST ${inboxPath}/read`);
    void inbox.markAllRead();
    expect(inbox.getSnapshot()).toMatchObject({ unreadCount: 0, markingAllRead: true });
    await settle();
    net.next(`POST ${inboxPath}/mark-all-read`).answer(200, {
      _tag: "InboxMarkedAllRead",
      markedAllReadAt: timeOf(0),
      unreadCount: 0,
    });
    await settle();
    readThird.answer(200, {
      _tag: "InboxItemRead",
      kind: "mention",
      channelId: general,
      messageId: uuidOf(3, 4),
      unreadCount: 1,
    });
    await settle();
    expect(inbox.getSnapshot().unreadCount).toBe(0);
    expect(unreadNumbersOf(inbox.getSnapshot().items)).toEqual([]);
    // From the first tap on, the badge only ever went down (0 before the first read).
    expect(counts).toEqual([0, 4, 3, 2, 1, 0]);
  });

  it("keeps a read in flight read through a list read that predates it, then reads once more", async () => {
    const { net, inbox, hub, counts } = await setup(page(range(1, 3), { unreadCount: 3 }));
    const first = inbox.getSnapshot().items[0];
    if (first === undefined) {
      throw new Error("An item expected.");
    }
    void inbox.markRead(first);
    await settle();
    const read = net.next(`POST ${inboxPath}/read`);
    hub.emit({ _tag: "InboxChanged" });
    await settle();
    // The list was read before the server saved the read.
    net.next(`GET ${inboxPath}`).answer(200, page(range(1, 3), { unreadCount: 3 }));
    await settle();
    expect(inbox.getSnapshot().unreadCount).toBe(2);
    expect(unreadNumbersOf(inbox.getSnapshot().items)).toEqual([2, 3]);
    read.answer(200, {
      _tag: "InboxItemRead",
      kind: "mention",
      channelId: general,
      messageId: uuidOf(1, 4),
      unreadCount: 2,
    });
    await settle();
    // Once every write is answered, one clean read.
    net.next(`GET ${inboxPath}`).answer(200, page(range(1, 3), { read: [1], unreadCount: 2 }));
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);
    expect(inbox.getSnapshot().unreadCount).toBe(2);
    expect(counts).toEqual([0, 3, 2]);
  });

  it("shows the item unread again when its read is refused", async () => {
    const { net, inbox } = await setup(page(range(1, 2), { unreadCount: 2 }));
    const first = inbox.getSnapshot().items[0];
    if (first === undefined) {
      throw new Error("An item expected.");
    }
    const marking = inbox.markRead(first);
    await settle();
    net.next(`POST ${inboxPath}/read`).answer(503, {});
    expect(await marking).toMatchObject({ ok: false });
    await settle();
    net.next(`GET ${inboxPath}`).answer(200, page(range(1, 2), { unreadCount: 2 }));
    await settle();
    expect(inbox.getSnapshot().unreadCount).toBe(2);
    expect(unreadNumbersOf(inbox.getSnapshot().items)).toEqual([1, 2]);
  });

  it("reads every loaded page again when something may have changed older items", async () => {
    const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 20 }));
    const { net, inbox, hub } = context;
    await loadPages(context, 2, 30);
    expect(unreadNumbersOf(inbox.getSnapshot().items)).toContain(15);

    // Item 15, on page 2, was read on another device.
    hub.emit({ _tag: "ThreadRead", channelId: general, parentMessageId: uuidOf(15, 4) });
    await settle();
    net
      .next(`GET ${inboxPath}`)
      .answer(200, page(range(1, 10), { hasMore: true, unreadCount: 19 }));
    await settle();
    net
      .next(`GET ${inboxPath}?beforeActivityAt=`)
      .answer(200, page(range(11, 20), { hasMore: true, read: [15] }));
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);
    expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(1, 20));
    expect(unreadNumbersOf(inbox.getSnapshot().items)).not.toContain(15);
    expect(inbox.getSnapshot().unreadCount).toBe(19);
  });

  it("keeps a page loadMore added while the pages were being read again", async () => {
    const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 40 }));
    const { net, inbox, hub } = context;
    await loadPages(context, 2, 40);

    hub.emit({ _tag: "InboxChanged" });
    await settle();
    const refreshFirst = net.next(`GET ${inboxPath}`);
    const loadingMore = inbox.loadMore();
    await settle();
    const thirdPage = net.next(`GET ${inboxPath}?beforeActivityAt=`);
    refreshFirst.answer(200, page(range(1, 10), { hasMore: true, unreadCount: 40 }));
    await settle();
    const refreshSecond = net
      .held(`GET ${inboxPath}?beforeActivityAt=`)
      .find((entry) => entry !== thirdPage);
    // loadMore lands while the refresh is still reading page 2.
    thirdPage.answer(200, page(range(21, 30), { hasMore: true }));
    await loadingMore;
    expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(1, 30));
    refreshSecond?.answer(200, page(range(11, 20), { hasMore: true }));
    await settle();
    // The refresh reads the page loadMore added too, instead of dropping its rows.
    net
      .next(`GET ${inboxPath}?beforeActivityAt=`)
      .answer(200, page(range(21, 30), { hasMore: true, read: [25] }));
    await settle();
    expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(1, 30));
    expect(unreadNumbersOf(inbox.getSnapshot().items)).not.toContain(25);
    // And the next page continues after page 3.
    const more = inbox.loadMore();
    await settle();
    expect(net.next(`GET ${inboxPath}?beforeActivityAt=`).request.url).toContain(
      `beforeItemKey=mention%3A${uuidOf(30, 4)}`,
    );
    void more;
  });

  it("reads at most five pages again and keeps the rows of deeper ones", async () => {
    const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 70 }));
    const { net, inbox, hub } = context;
    await loadPages(context, 6, 70);
    expect(inbox.getSnapshot().items).toHaveLength(60);
    hub.emit({ _tag: "MessageReacted", channelId: general });
    await settle();
    net
      .next(`GET ${inboxPath}`)
      .answer(200, page(range(1, 10), { hasMore: true, unreadCount: 70 }));
    for (let index = 1; index < maxRefreshPages; index += 1) {
      await settle();
      const from = index * 10 + 1;
      net
        .next(`GET ${inboxPath}?beforeActivityAt=`)
        .answer(200, page(range(from, from + 9), { hasMore: true }));
    }
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);
    expect(net.asked(`GET ${inboxPath}`)).toHaveLength(6 + maxRefreshPages);
    expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(1, 60));
    // Page 7 still continues after page 6.
    const more = inbox.loadMore();
    await settle();
    expect(net.next(`GET ${inboxPath}?beforeActivityAt=`).request.url).toContain(
      `beforeItemKey=mention%3A${uuidOf(60, 4)}`,
    );
    void more;
  });

  it("reads only the first page for a new mention, and keeps older pages below it", async () => {
    const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 20 }));
    const { net, inbox, hub } = context;
    await loadPages(context, 2, 30);
    hub.emit({
      _tag: "ChannelMessage",
      channelId: general,
      sequence: 99,
      authorUserId: bram.id,
      inMainList: true,
      isReply: false,
      mentions: { userIds: [ada.id], channel: false, here: false },
    });
    // A message by the person themself, or one that mentions someone else, is no item.
    hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 100, authorUserId: ada.id });
    await settle();
    net.next(`GET ${inboxPath}`).answer(200, page(range(0, 9), { hasMore: true, unreadCount: 21 }));
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);
    expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(0, 20));
    hub.emit({
      _tag: "ChannelMessage",
      channelId: general,
      sequence: 101,
      authorUserId: bram.id,
      inMainList: true,
      isReply: false,
      mentions: { userIds: ["graceUser03"], channel: false, here: false },
    });
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);
  });

  it("asks again for every page after a failed refresh, on reconnect, and on a new token", async () => {
    const context = await setup(page(range(1, 10), { hasMore: true, unreadCount: 20 }));
    const { net, inbox, hub } = context;
    await loadPages(context, 2, 30);
    hub.emit({ _tag: "InboxChanged" });
    await settle();
    net.next(`GET ${inboxPath}`).answer(503, {});
    await settle();
    expect(inbox.getSnapshot().problem).not.toBeNull();
    // A new mention after the failure still reads every page: the full refresh is kept.
    hub.emit({
      _tag: "ChannelMessage",
      channelId: general,
      sequence: 99,
      authorUserId: bram.id,
      isReply: true,
    });
    await settle();
    net.next(`GET ${inboxPath}`).answer(200, page(range(1, 10), { hasMore: true }));
    await settle();
    net
      .next(`GET ${inboxPath}?beforeActivityAt=`)
      .answer(200, page(range(11, 20), { hasMore: true }));
    await settle();
    expect(inbox.getSnapshot().problem).toBeNull();

    hub.setStatus("reconnecting");
    hub.setStatus("connected");
    await settle();
    net.next(`GET ${inboxPath}`).answer(200, page(range(1, 10), { hasMore: true }));
    await settle();
    net
      .next(`GET ${inboxPath}?beforeActivityAt=`)
      .answer(200, page(range(11, 20), { hasMore: true }));
    await settle();

    hub.bind({ ...adaInAcme, token: "ada-token-2" });
    await settle();
    const again = net.next(`GET ${inboxPath}`);
    expect(again.request.headers["authorization"]).toBe("Bearer ada-token-2");
    again.answer(200, page(range(1, 10), { hasMore: true }));
    await settle();
    net
      .next(`GET ${inboxPath}?beforeActivityAt=`)
      .answer(200, page(range(11, 20), { hasMore: true }));
    await settle();
    expect(numbersOf(inbox.getSnapshot().items)).toEqual(range(1, 20));
  });

  it("clears itself for another workspace and drops the old one's late answers", async () => {
    const { net, inbox, hub } = await setup(page(range(1, 3), { unreadCount: 3 }));
    const first = inbox.getSnapshot().items[0];
    if (first === undefined) {
      throw new Error("An item expected.");
    }
    void inbox.markRead(first);
    await settle();
    const lateRead = net.next(`POST ${inboxPath}/read`);
    hub.emit({ _tag: "InboxChanged" });
    await settle();
    const lateList = net.next(`GET ${inboxPath}`);
    const otherWorkspace = "1c7a9b0f-4d2e-4e6f-8b8c-2d3e4f5a6b7c";
    hub.bind({ ...adaInAcme, workspaceId: otherWorkspace });
    expect(inbox.getSnapshot()).toMatchObject({ items: [], unreadCount: 0, status: "loading" });
    lateList.answer(200, page(range(1, 3), { unreadCount: 3 }));
    lateRead.answer(200, {
      _tag: "InboxItemRead",
      kind: "mention",
      channelId: general,
      messageId: uuidOf(1, 4),
      unreadCount: 2,
    });
    await settle();
    expect(inbox.getSnapshot().unreadCount).toBe(0);
    net
      .next(`GET /api/workspaces/${otherWorkspace}/inbox`)
      .answer(200, page([], { unreadCount: 0 }));
    await settle();
    expect(inbox.getSnapshot()).toMatchObject({ items: [], unreadCount: 0, status: "ready" });
  });

  it("marks rows appended by an in-flight loadMore as read when markAllRead ran meanwhile", async () => {
    const { net, inbox } = await setup(page(range(1, 5), { hasMore: true, unreadCount: 10 }));
    const loadingMore = inbox.loadMore();
    await settle();
    const page2 = net.next(`GET ${inboxPath}?beforeActivityAt=`);

    const markingAll = inbox.markAllRead();
    await settle();
    net.next(`POST ${inboxPath}/mark-all-read`).answer(200, {
      _tag: "InboxMarkedAllRead",
      markedAllReadAt: "2026-04-12T10:00:00.000Z",
      unreadCount: 0,
    });
    expect(await markingAll).toEqual({ ok: true, value: undefined });

    // Older page 2 arrives with unread: true from before markAllRead finished.
    page2.answer(200, page(range(6, 10), { hasMore: false, unreadCount: 10 }));
    await loadingMore;
    expect(inbox.getSnapshot().unreadCount).toBe(0);
    expect(inbox.getSnapshot().items).toHaveLength(10);
    expect(inbox.getSnapshot().items.every((entry) => !entry.isUnread)).toBe(true);
  });
});

/** A doc comment item, as the server sends it, on the doc `docN`. */
const docComment = (n: number, docN: number): InboxDocComment => ({
  _tag: "InboxDocComment",
  itemKey: `doc_comment:${uuidOf(n, 8)}`,
  activityAt: timeOf(n),
  isUnread: true,
  docId: uuidOf(docN, 9),
  docTitle: "Board update",
  commentId: uuidOf(n, 8),
  reason: "comment",
  author: { _tag: "Person", userId: bram.id, name: bram.name, image: null },
  quote: "",
  excerpt: "Is this final?",
  excerptCut: false,
  replyCount: 0,
});

describe("inbox controller and docs", () => {
  it("reads every loaded page again when docs change, so comments of a doc lost go", async () => {
    const first = page(range(1, 9), { hasMore: true, unreadCount: 20 });
    const context = await setup({ ...first, items: [docComment(0, 1), ...first.items] });
    const { net, inbox, hub } = context;
    await loadPages(context, 2, 30);
    expect(inbox.getSnapshot().items.some((shown) => shown["_tag"] === "InboxDocComment")).toBe(
      true,
    );

    // The doc was unshared: its comment item is gone from the answer.
    hub.emit({ _tag: "DocsChanged" });
    await settle();
    net
      .next(`GET ${inboxPath}`)
      .answer(200, page(range(1, 10), { hasMore: true, unreadCount: 19 }));
    await settle();
    net
      .next(`GET ${inboxPath}?beforeActivityAt=`)
      .answer(200, page(range(11, 20), { hasMore: true }));
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);
    expect(inbox.getSnapshot().items.some((shown) => shown["_tag"] === "InboxDocComment")).toBe(
      false,
    );
    expect(inbox.getSnapshot().unreadCount).toBe(19);
  });

  it("reads the loaded pages again when the comments of a doc shown change, and only then", async () => {
    const first = page(range(1, 9), { hasMore: false, unreadCount: 10 });
    const { net, inbox, hub } = await setup({
      ...first,
      items: [docComment(0, 1), ...first.items],
    });

    // Another doc's comments: nothing shown is on it.
    hub.emit({ _tag: "DocCommentsChanged", docId: uuidOf(2, 9) });
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);

    hub.emit({ _tag: "DocCommentsChanged", docId: uuidOf(1, 9) });
    await settle();
    net.next(`GET ${inboxPath}`).answer(200, page(range(1, 9), { unreadCount: 9 }));
    await settle();
    expect(net.held(`GET ${inboxPath}`)).toHaveLength(0);
    expect(inbox.getSnapshot().items.some((shown) => shown["_tag"] === "InboxDocComment")).toBe(
      false,
    );
    expect(inbox.getSnapshot().unreadCount).toBe(9);
  });
});

const selectedOf = (pills: ReturnType<typeof inboxPillsOf>) =>
  pills.filter(({ selected }) => selected).map(({ key }) => key);

describe("the Inbox's pills", () => {
  it("lists All, Unread and each kind, with All on only while nothing narrows the list", () => {
    const pills = inboxPillsOf({ filter: "all", unreadsOnly: false });
    expect(pills.map(({ key, label }) => [key, label])).toEqual([
      ["all", "All"],
      ["unread", "Unread"],
      ["mentions", "Mentions"],
      ["threads", "Threads"],
      ["reactions", "Reactions"],
    ]);
    expect(selectedOf(pills)).toEqual(["all"]);
    expect(selectedOf(inboxPillsOf({ filter: "all", unreadsOnly: true }))).toEqual(["unread"]);
    expect(selectedOf(inboxPillsOf({ filter: "mentions", unreadsOnly: true }))).toEqual([
      "unread",
      "mentions",
    ]);
  });

  it("clears with All, switches Unread, and toggles a kind back to all", () => {
    const view = { filter: "threads", unreadsOnly: true } as const;
    expect(inboxViewAfterPill(view, "all")).toEqual({ filter: "all", unreadsOnly: false });
    expect(inboxViewAfterPill(view, "unread")).toEqual({ filter: "threads", unreadsOnly: false });
    expect(inboxViewAfterPill(view, "reactions")).toEqual({
      filter: "reactions",
      unreadsOnly: true,
    });
    expect(inboxViewAfterPill(view, "threads")).toEqual({ filter: "all", unreadsOnly: true });
  });
});
