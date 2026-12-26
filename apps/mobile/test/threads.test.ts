import { describe, expect, it } from "vitest";
import { chatPageSize, maxSeekPages } from "../src/state/chatServices.ts";
import { createThreadController } from "../src/state/threadController.ts";
import { createThreadsController } from "../src/state/threadsController.ts";
import { adaInAcme, chatServer, chatSetup, generalPath } from "./chatServer.ts";
import {
  adaAuthor,
  cachedDraft,
  localTime,
  seedDraft,
  storedDraftText,
  uuidOf,
} from "./chatSamples.ts";
import { acmeWorkspace, ada, bram, json, settle } from "./fakes.ts";
import { generalChannel, groupConversation } from "./shellSamples.ts";

const general = generalChannel.id;
const threadsPath = `/api/workspaces/${acmeWorkspace.id}/threads`;

const followedThread = (n: number, change: Record<string, unknown> = {}) => ({
  channelId: general,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  parentMessageId: uuidOf(n, 3),
  parentSequence: n,
  parentAuthor: { _tag: "Person", userId: bram.id, name: bram.name, image: null },
  parentSlackAuthor: null,
  parentExcerpt: `Parent ${n}`,
  parentExcerptCut: false,
  parentCreatedAt: localTime(9, n),
  parentFileCount: 0,
  replyCount: 2,
  lastReplyAt: localTime(10, n),
  lastReplySequence: n + 2,
  lastSeenSequence: n + 1,
  recentRepliers: [{ userId: bram.id, name: bram.name }],
  latestReply: {
    messageId: uuidOf(n + 2, 3),
    sequence: n + 2,
    author: { _tag: "Person", userId: bram.id, name: bram.name, image: null },
    slackAuthor: null,
    excerpt: `Reply to <@${ada.id}>`,
    excerptCut: false,
    createdAt: localTime(10, n),
    fileCount: 0,
  },
  following: true,
  hasNew: true,
  ...change,
});

const list = (threads: ReadonlyArray<Record<string, unknown>>, hasUnread: boolean) => ({
  _tag: "FollowedThreadList",
  threads,
  hasMore: false,
  hasUnread,
  nextBefore: null,
});

describe("threads list", () => {
  it("lists followed threads, filters to unreads, and reads again when a reply arrives", async () => {
    const server = chatServer();
    server.threadsLists.set(
      "all",
      list([followedThread(1), followedThread(5, { hasNew: false })], true),
    );
    server.threadsLists.set("unreads", list([followedThread(1)], true));
    const setup = await chatSetup({ server });
    const threads = createThreadsController(setup.services);
    setup.hub.bind(adaInAcme);
    threads.start();
    await settle();
    expect(threads.getSnapshot()).toMatchObject({ status: "ready", hasUnread: true });
    expect(threads.getSnapshot().threads.map(({ parentExcerpt }) => parentExcerpt)).toEqual([
      "Parent 1",
      "Parent 5",
    ]);

    threads.setUnreadsOnly(true);
    await settle();
    expect(threads.getSnapshot().threads.map(({ parentExcerpt }) => parentExcerpt)).toEqual([
      "Parent 1",
    ]);
    expect(setup.asked(`GET ${threadsPath}?unreadsOnly=1`)).toHaveLength(1);

    const before = setup.asked(`GET ${threadsPath}`).length;
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 9, isReply: false });
    await settle();
    expect(setup.asked(`GET ${threadsPath}`)).toHaveLength(before);
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 10, isReply: true });
    setup.hub.emit({ _tag: "ThreadRead", channelId: general, parentMessageId: uuidOf(1, 3) });
    await settle();
    expect(setup.asked(`GET ${threadsPath}`).length).toBeGreaterThan(before);

    expect(threads.getSnapshot().hasUnread).toBe(true);
    threads.markOpened(uuidOf(1, 3));
    expect(threads.getSnapshot().threads[0]?.hasNew).toBe(false);
    // Every page is loaded and nothing else has news: Home's Threads dot goes at once.
    expect(threads.getSnapshot().hasUnread).toBe(false);
  });

  it("clears itself for another workspace and drops the old one's late answer", async () => {
    const server = chatServer();
    server.threadsLists.set("all", list([followedThread(1)], true));
    const setup = await chatSetup({ server });
    const threads = createThreadsController(setup.services);
    server.hold("GET");
    setup.hub.bind(adaInAcme);
    threads.start();
    await settle();
    setup.hub.bind({ ...adaInAcme, workspaceId: groupConversation.id });
    server.release("GET");
    await settle();
    expect(threads.getSnapshot().threads).toEqual([]);
  });

  it("preserves loaded older pages on live refresh and drops an overlapping loadMore after pull-to-refresh", async () => {
    const server = chatServer();
    const t4 = followedThread(4, { lastReplyAt: localTime(10, 40) });
    const t3 = followedThread(3, { lastReplyAt: localTime(10, 30) });
    const t2 = followedThread(2, { lastReplyAt: localTime(10, 20) });
    const t1 = followedThread(1, { lastReplyAt: localTime(10, 10) });
    const cursor1 = { lastReplyAt: localTime(10, 30), parentMessageId: uuidOf(3, 3) };
    const cursor2 = { lastReplyAt: localTime(10, 10), parentMessageId: uuidOf(1, 3) };
    server.threadsLists.set("all", {
      _tag: "FollowedThreadList",
      threads: [t4, t3],
      hasMore: true,
      hasUnread: true,
      nextBefore: cursor1,
    });
    server.threadsLists.set(`all:${uuidOf(3, 3)}`, {
      _tag: "FollowedThreadList",
      threads: [t2, t1],
      hasMore: true,
      hasUnread: true,
      nextBefore: cursor2,
    });
    const setup = await chatSetup({ server });
    const threads = createThreadsController(setup.services);
    setup.hub.bind(adaInAcme);
    threads.start();
    await settle();
    await threads.loadMore();
    expect(threads.getSnapshot().threads.map(({ parentExcerpt }) => parentExcerpt)).toEqual([
      "Parent 4",
      "Parent 3",
      "Parent 2",
      "Parent 1",
    ]);

    // A live reply moves Parent 2 to the top; older loaded pages stay intact.
    const t2Updated = followedThread(2, { lastReplyAt: localTime(10, 50), replyCount: 3 });
    server.threadsLists.set("all", {
      _tag: "FollowedThreadList",
      threads: [t2Updated, t4],
      hasMore: true,
      hasUnread: true,
      nextBefore: { lastReplyAt: localTime(10, 40), parentMessageId: uuidOf(4, 3) },
    });
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 99, isReply: true });
    await settle();
    expect(threads.getSnapshot().threads.map(({ parentExcerpt }) => parentExcerpt)).toEqual([
      "Parent 2",
      "Parent 4",
      "Parent 3",
      "Parent 1",
    ]);

    // An overlapping loadMore started before an explicit refresh is discarded.
    const t0 = followedThread(0, { lastReplyAt: localTime(10, 0) });
    server.threadsLists.set(`all:${uuidOf(1, 3)}`, {
      _tag: "FollowedThreadList",
      threads: [t0],
      hasMore: false,
      hasUnread: true,
      nextBefore: null,
    });
    server.holdAnswer(`GET ${threadsPath}?beforeLastReplyAt=`);
    const paging = threads.loadMore();
    await settle();
    await threads.refresh();
    server.releaseAnswer(`GET ${threadsPath}?beforeLastReplyAt=`);
    await paging;
    await settle();
    expect(threads.getSnapshot().threads.map(({ parentExcerpt }) => parentExcerpt)).toEqual([
      "Parent 2",
      "Parent 4",
    ]);
    expect(threads.getSnapshot().loadingMore).toBe(false);
  });

  it("refreshes loaded older pages when a thread on page 2 is read or unfollowed on another device", async () => {
    const server = chatServer();
    const t4 = followedThread(4, { lastReplyAt: localTime(10, 40) });
    const t3 = followedThread(3, { lastReplyAt: localTime(10, 30) });
    const t2 = followedThread(2, { lastReplyAt: localTime(10, 20), hasNew: true });
    const t1 = followedThread(1, { lastReplyAt: localTime(10, 10), hasNew: true });
    const cursor1 = { lastReplyAt: localTime(10, 30), parentMessageId: uuidOf(3, 3) };
    server.threadsLists.set("all", {
      _tag: "FollowedThreadList",
      threads: [t4, t3],
      hasMore: true,
      hasUnread: true,
      nextBefore: cursor1,
    });
    server.threadsLists.set(`all:${uuidOf(3, 3)}`, {
      _tag: "FollowedThreadList",
      threads: [t2, t1],
      hasMore: false,
      hasUnread: true,
      nextBefore: null,
    });
    const setup = await chatSetup({ server });
    const threads = createThreadsController(setup.services);
    setup.hub.bind(adaInAcme);
    threads.start();
    await settle();
    await threads.loadMore();
    expect(threads.getSnapshot().threads).toHaveLength(4);

    // Another device reads Parent 2 and unfollows Parent 1 on page 2.
    server.threadsLists.set(`all:${uuidOf(3, 3)}`, {
      _tag: "FollowedThreadList",
      threads: [followedThread(2, { lastReplyAt: localTime(10, 20), hasNew: false })],
      hasMore: false,
      hasUnread: true,
      nextBefore: null,
    });
    setup.hub.emit({ _tag: "ThreadFollow", channelId: general, parentMessageId: uuidOf(1, 3) });
    await settle();

    expect(threads.getSnapshot().threads.map(({ parentExcerpt }) => parentExcerpt)).toEqual([
      "Parent 4",
      "Parent 3",
      "Parent 2",
    ]);
    expect(
      threads.getSnapshot().threads.find(({ parentMessageId }) => parentMessageId === uuidOf(2, 3))
        ?.hasNew,
    ).toBe(false);
  });
});

/** A server with a parent by Bram and two replies, the first by Ada. */
const threadServer = () => {
  const server = chatServer();
  const parent = server.add(general, { text: "Plan for Friday?" });
  server.add(general, { text: "Picnic", parentId: parent.id, author: adaAuthor });
  server.add(general, { text: "Rain says no", parentId: parent.id });
  return { server, parent };
};

const openThread = async (
  setup: Awaited<ReturnType<typeof chatSetup>>,
  parentMessageId: string,
) => {
  const thread = createThreadController(setup.services, general, parentMessageId);
  setup.hub.bind(adaInAcme);
  thread.start();
  await settle();
  return thread;
};

/** A thread under one parent with `count` replies by Bram: reply `n` has sequence `n + 1`. */
const longThread = (count: number) => {
  const server = chatServer();
  const parent = server.add(general, { text: "Long thread" });
  const replies = Array.from({ length: count }, (_, index) =>
    server.add(general, { text: `Reply ${index + 1}`, parentId: parent.id }),
  );
  return { server, parent, replies };
};

const olderPagesOf = (parentId: string) =>
  `GET ${generalPath}/messages/${parentId}/replies?positions=1&before=`;

const openAt = async (
  setup: Awaited<ReturnType<typeof chatSetup>>,
  parentMessageId: string,
  targetMessageId: string,
  targetSequence: number | null,
) => {
  const thread = createThreadController(setup.services, general, parentMessageId, {
    targetMessageId,
    targetSequence,
  });
  setup.hub.bind(adaInAcme);
  thread.start();
  await settle();
  return thread;
};

const replyAt = (replies: ReadonlyArray<{ id: string; sequence: number }>, n: number) => {
  const reply = replies[n - 1];
  if (reply === undefined) {
    throw new Error(`The thread has no reply ${n}.`);
  }
  return reply;
};

describe("thread controller", () => {
  it("loads the parent and replies, and marks the newest reply seen", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    expect(thread.getSnapshot()).toMatchObject({ status: "ready", following: false });
    expect(thread.getSnapshot().parent?.text).toBe("Plan for Friday?");
    expect(thread.getSnapshot().replies.map(({ text }) => text)).toEqual([
      "Picnic",
      "Rain says no",
    ]);
    const seen = setup.asked(`POST ${generalPath}/messages/${parent.id}/thread-read`);
    expect(seen.map(({ body }) => body)).toEqual(['{"sequence":3}']);
    expect(thread.getSnapshot().parent?.thread?.lastSeenSequence).toBe(3);
  });

  it("sends a reply, also to the channel, through the queue with its parent", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    thread.draftBox.type("Indoor games", []);
    const written = thread.draftBox.getSnapshot();
    expect((await thread.reply("Indoor games", true, [], written)).ok).toBe(true);
    await settle();
    const post = setup.asked(`POST ${generalPath}/messages?positions=1`)[0];
    expect(JSON.parse(post?.body ?? "{}")).toMatchObject({
      text: "Indoor games",
      parentMessageId: parent.id,
      alsoInChannel: true,
    });
    expect(thread.getSnapshot().replies.map(({ text }) => text)).toEqual([
      "Picnic",
      "Rain says no",
      "Indoor games",
    ]);
    expect(thread.getSnapshot().parent?.thread?.replyCount).toBe(3);
    expect(thread.draftBox.getSnapshot().text).toBe("");
    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
    expect(
      await storedDraftText(setup.cache, { ...place, parentMessageId: parent.id }),
    ).toBeUndefined();
  });

  it("queues a reply offline with its parent, and shows it as waiting", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    server.setOffline(true);
    setup.hub.setStatus("offline");
    await thread.reply("Later", false);
    await settle();
    expect(thread.getSnapshot().unsent).toMatchObject([
      { body: "Later", parentMessageId: parent.id, broadcastToChannel: false, status: "queued" },
    ]);
    server.setOffline(false);
    setup.hub.setStatus("connected");
    await settle();
    expect(thread.getSnapshot().unsent).toEqual([]);
    expect(thread.getSnapshot().replies.at(-1)?.text).toBe("Later");
  });

  it("follows and unfollows, and puts the button back when refused", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    expect((await thread.toggleFollow()).ok).toBe(true);
    expect(thread.getSnapshot().following).toBe(true);
    const follow = setup.asked(`PUT ${generalPath}/threads/${parent.id}/follow`);
    expect(follow.map(({ body }) => body)).toEqual(['{"following":true}']);

    server.refuse(
      `PUT ${generalPath}/threads/${parent.id}/follow`,
      json(404, {
        _tag: "MessageNotFound",
        message: "Not found.",
      }),
    );
    const refused = await thread.toggleFollow();
    expect(refused.ok).toBe(false);
    expect(thread.getSnapshot().following).toBe(true);
  });

  it("keeps a thread whose parent was deleted readable, as a tombstone with its replies", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    server.remove(general, parent.id);
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 1 });
    await settle();
    expect(thread.getSnapshot().status).toBe("ready");
    expect(thread.getSnapshot().parent).toMatchObject({ text: "", deletedAt: localTime(11) });
    expect(thread.getSnapshot().replies.map(({ text }) => text)).toEqual([
      "Picnic",
      "Rain says no",
    ]);
    expect(thread.getSnapshot().rescuedDraft).toBeNull();
  });

  it("rescues the draft when the thread goes, and forgets it once dismissed", async () => {
    const server = chatServer();
    const parent = server.add(general, { text: "Short-lived" });
    const reply = server.add(general, { text: "Only reply", parentId: parent.id });
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    thread.draftBox.type("A long answer I typed", []);

    server.remove(general, parent.id);
    server.remove(general, reply.id);
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 3 });
    await settle();
    expect(thread.getSnapshot()).toMatchObject({
      status: "gone",
      rescuedDraft: "A long answer I typed",
    });
    expect((await thread.reply("Too late", false)).ok).toBe(false);

    thread.dismissRescue();
    await settle();
    expect(thread.getSnapshot().rescuedDraft).toBeNull();
    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
    expect(
      await storedDraftText(setup.cache, { ...place, parentMessageId: parent.id }),
    ).toBeUndefined();
  });

  it("promotes a late debounced draft flush into rescuedDraft once the thread is gone", async () => {
    const server = chatServer();
    const parent = server.add(general, { text: "Short-lived" });
    const reply = server.add(general, { text: "Only reply", parentId: parent.id });
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    thread.draftBox.type("A long answer", []);

    server.remove(general, parent.id);
    server.remove(general, reply.id);
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 3 });
    await settle();
    expect(thread.getSnapshot()).toMatchObject({
      status: "gone",
      rescuedDraft: "A long answer",
    });

    const sentBefore = setup.hub.events.sent.length;
    setup.advance(4000);
    thread.draftBox.type("A long answer I finished typing", []);
    expect(thread.getSnapshot()).toMatchObject({
      status: "gone",
      rescuedDraft: "A long answer I finished typing",
    });
    expect(setup.hub.events.sent).toHaveLength(sentBefore);
    thread.draftBox.leave();
    await settle();

    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
    expect(await storedDraftText(setup.cache, { ...place, parentMessageId: parent.id })).toBe(
      "A long answer I finished typing",
    );

    thread.dismissRescue();
    await settle();
    expect(thread.getSnapshot().rescuedDraft).toBeNull();
    expect(
      await storedDraftText(setup.cache, { ...place, parentMessageId: parent.id }),
    ).toBeUndefined();
  });

  it("rescues the draft when the thread is already gone on open", async () => {
    const server = chatServer();
    const parent = server.add(general, { text: "Gone" });
    server.remove(general, parent.id);
    const setup = await chatSetup({ server });
    await seedDraft(
      setup.cache,
      ada.id,
      acmeWorkspace.id,
      cachedDraft("Saved earlier", { channelId: general, parentMessageId: parent.id }),
    );
    const thread = await openThread(setup, parent.id);
    expect(thread.getSnapshot()).toMatchObject({ status: "gone", rescuedDraft: "Saved earlier" });
  });

  it("reacts to and edits a reply", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    const mine = thread.getSnapshot().replies[0]?.id ?? "";
    expect((await thread.toggleReaction(mine, "👀")).ok).toBe(true);
    expect(thread.getSnapshot().replies[0]?.reactions).toMatchObject([
      { emoji: "👀", reacted: true },
    ]);
    expect((await thread.editMessage(mine, "Picnic, maybe")).ok).toBe(true);
    expect(thread.getSnapshot().replies[0]?.text).toBe("Picnic, maybe");
  });

  it("keeps a reply sent while an older thread page answer is still in flight, and ignores non-reply channel notices", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    const repliesBefore = setup.asked(`GET ${generalPath}/threads/${parent.id}/replies`).length;

    // A main-channel message (isReply: false) does not re-fetch the thread.
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 99, isReply: false });
    await settle();
    expect(setup.asked(`GET ${generalPath}/threads/${parent.id}/replies`)).toHaveLength(
      repliesBefore,
    );

    // Hold a refresh answer built before our new reply, send the reply, then deliver the stale answer.
    server.holdAnswer(`GET ${generalPath}/threads/${parent.id}/replies`);
    const refreshing = thread.refresh();
    await settle();
    await thread.reply("Just sent", false);
    await settle();
    expect(thread.getSnapshot().replies.map(({ text }) => text)).toEqual([
      "Picnic",
      "Rain says no",
      "Just sent",
    ]);

    server.releaseAnswer(`GET ${generalPath}/threads/${parent.id}/replies`);
    await refreshing;
    await settle();
    expect(thread.getSnapshot().replies.map(({ text }) => text)).toEqual([
      "Picnic",
      "Rain says no",
      "Just sent",
    ]);
  });

  it("removes a reply deleted by another person even though the server clears its reply field, and lowers the parent count", async () => {
    const { server, parent } = threadServer();
    const setup = await chatSetup({ server });
    const thread = await openThread(setup, parent.id);
    const secondReply = thread.getSnapshot().replies[1];
    expect(thread.getSnapshot().parent?.thread).toMatchObject({
      replyCount: 2,
      lastReplySequence: 3,
    });

    server.remove(general, secondReply?.id ?? "");
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 2 });
    await settle();

    expect(thread.getSnapshot().replies.map(({ text }) => text)).toEqual(["Picnic"]);
    expect(thread.getSnapshot().parent?.thread).toMatchObject({
      replyCount: 1,
      lastReplySequence: 2,
    });
  });

  it("fetches MessagesChanged notices that arrive while the initial thread page is still loading", async () => {
    const { server, parent } = threadServer();
    const firstReply = server.listOf(general).find((m) => m["text"] === "Picnic");
    if (firstReply === undefined) {
      throw new Error("Expected first reply");
    }
    const setup = await chatSetup({ server });
    server.holdAnswer(`GET ${generalPath}/threads/${parent.id}/replies`);
    const thread = createThreadController(setup.services, general, parent.id);
    setup.hub.bind(adaInAcme);
    thread.start();
    await settle();

    // Server already built the initial page; before it arrives, the reply is edited and MessagesChanged fires.
    server.touch(general, firstReply, { text: "Picnic moved indoors", editedAt: localTime(12) });
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 1 });
    await settle();

    server.releaseAnswer(`GET ${generalPath}/threads/${parent.id}/replies`);
    await settle();
    expect(thread.getSnapshot().replies.map(({ text }) => text)).toEqual([
      "Picnic moved indoors",
      "Rain says no",
    ]);
  });

  describe("opened at a reply", () => {
    it("reads older replies back to a reply beyond the newest page, and finds it", async () => {
      const { server, parent, replies } = longThread(130);
      const setup = await chatSetup({ server });
      const target = replyAt(replies, 10);
      const thread = await openAt(setup, parent.id, target.id, target.sequence);

      expect(thread.getSnapshot().target).toEqual({ messageId: target.id, status: "found" });
      // The newest page held replies 81–130; two older pages reach 1–80, which holds 10.
      expect(setup.asked(olderPagesOf(parent.id))).toHaveLength(2);
      const texts = thread.getSnapshot().replies.map(({ text }) => text);
      expect(texts).toHaveLength(130);
      expect(new Set(texts).size).toBe(130);
      expect(texts[0]).toBe("Reply 1");
      expect(thread.getSnapshot()).toMatchObject({ hasOlder: false, loadingOlder: false });
    });

    it("says a deleted reply is missing as soon as the replies held reach back past it", async () => {
      const { server, parent, replies } = longThread(130);
      const target = replyAt(replies, 100);
      server.remove(general, target.id);
      const setup = await chatSetup({ server });
      const thread = await openAt(setup, parent.id, target.id, target.sequence);
      expect(thread.getSnapshot().target).toEqual({ messageId: target.id, status: "missing" });
      expect(setup.asked(olderPagesOf(parent.id))).toHaveLength(0);
    });

    it("reads every page for a reply it has no sequence for, then says it is missing", async () => {
      const { server, parent } = longThread(70);
      const setup = await chatSetup({ server });
      const thread = await openAt(setup, parent.id, uuidOf(9, 9), null);
      expect(thread.getSnapshot().target).toEqual({ messageId: uuidOf(9, 9), status: "missing" });
      expect(setup.asked(olderPagesOf(parent.id))).toHaveLength(1);
      expect(thread.getSnapshot().replies).toHaveLength(70);
    });

    it("says the reply is missing when the whole thread is gone", async () => {
      const { server, parent, replies } = longThread(3);
      const target = replyAt(replies, 2);
      server.remove(general, parent.id);
      for (const reply of replies) {
        server.remove(general, reply.id);
      }
      const setup = await chatSetup({ server });
      const thread = await openAt(setup, parent.id, target.id, target.sequence);
      expect(thread.getSnapshot()).toMatchObject({
        status: "gone",
        target: { messageId: target.id, status: "missing" },
      });
    });

    it("stops after a bounded number of older pages when the reply is further back", async () => {
      const { server, parent, replies } = longThread(chatPageSize * (maxSeekPages + 2));
      const setup = await chatSetup({ server });
      const target = replyAt(replies, 1);
      const thread = await openAt(setup, parent.id, target.id, target.sequence);
      expect(thread.getSnapshot().target).toEqual({ messageId: target.id, status: "far" });
      expect(setup.asked(olderPagesOf(parent.id))).toHaveLength(maxSeekPages);
    });

    it("drops older replies that arrive after the workspace changed", async () => {
      const { server, parent, replies } = longThread(130);
      const setup = await chatSetup({ server });
      const target = replyAt(replies, 10);
      server.hold(olderPagesOf(parent.id));
      const thread = await openAt(setup, parent.id, target.id, target.sequence);
      expect(thread.getSnapshot()).toMatchObject({
        loadingOlder: true,
        target: { messageId: target.id, status: "seeking" },
      });

      setup.hub.bind({ ...adaInAcme, workspaceId: acmeWorkspace.id, accountId: bram.id });
      server.release(olderPagesOf(parent.id));
      await settle();
      expect(thread.getSnapshot()).toMatchObject({
        status: "closed",
        replies: [],
        parent: null,
        target: null,
      });
      const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
      expect(await setup.cache.listReplies(place, parent.id)).toHaveLength(50);
    });
  });
});
