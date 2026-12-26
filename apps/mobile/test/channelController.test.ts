import { describe, expect, it } from "vitest";
import { type ChannelController, createChannelController } from "../src/state/channelController.ts";
import { chatPageSize, maxSeekPages } from "../src/state/chatServices.ts";
import { createSendQueue } from "../src/state/sendQueue.ts";
import {
  adaInAcme,
  chatServer,
  chatSetup,
  generalPath,
  sentBody,
  workspaceSnapshot,
} from "./chatServer.ts";
import { adaAuthor, cachedDraft, messageBody, seedDraft, uuidOf } from "./chatSamples.ts";
import { acmeWorkspace, ada, designWorkspace, json, settle } from "./fakes.ts";
import { generalChannel, partnersChannel } from "./shellSamples.ts";

const general = generalChannel.id;

const texts = (controller: ChannelController) =>
  controller.getSnapshot().messages.map(({ text }) => text);

/** A server whose general holds `count` messages by Bram. */
const serverWith = (count: number) => {
  const server = chatServer();
  for (let index = 0; index < count; index += 1) {
    server.add(general);
  }
  return server;
};

const open = async (
  setup: Awaited<ReturnType<typeof chatSetup>>,
  channelId: string = general,
  targetMessageId: string | null = null,
) => {
  const controller = createChannelController(setup.services, channelId, { targetMessageId });
  setup.hub.bind(adaInAcme);
  controller.start();
  await settle();
  return controller;
};

/** The id of the message with `sequence` on `server`. */
const idOf = (server: ReturnType<typeof chatServer>, sequence: number) => {
  const message = server.listOf(general).find((each) => each.sequence === sequence);
  if (message === undefined) {
    throw new Error(`The server has no message ${sequence}.`);
  }
  return message.id;
};

describe("channel controller", () => {
  it("opens from the cache at once, then shows the server's newest page by position", async () => {
    const server = serverWith(3);
    const setup = await chatSetup({ server });
    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
    await setup.cache.saveMessages(place, [
      {
        messageId: messageBody(1).id,
        sequence: 1,
        position: 1,
        parentMessageId: null,
        payload: JSON.stringify(messageBody(1, { text: "Cached first" })),
      },
    ]);
    await seedDraft(
      setup.cache,
      ada.id,
      acmeWorkspace.id,
      cachedDraft("Half a thought", { channelId: general }),
    );
    server.hold("GET");
    const controller = await open(setup);
    expect(controller.getSnapshot()).toMatchObject({ status: "ready" });
    expect(controller.draftBox.getSnapshot().text).toBe("Half a thought");
    expect(texts(controller)).toEqual(["Cached first"]);

    server.release("GET");
    await settle();
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Message 3"]);
    expect(setup.asked(`GET ${generalPath}/messages?positions=1&limit=50`)).toHaveLength(1);
    // What the server said is what the cache holds now.
    const cached = await setup.cache.listMessages(place, { limit: 10 });
    expect(cached.map(({ sequence }) => sequence)).toEqual([3, 2, 1]);
  });

  it("reads older pages by position, without duplicates, until there are none", async () => {
    const server = serverWith(120);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    expect(controller.getSnapshot()).toMatchObject({ hasOlder: true });
    expect(controller.getSnapshot().messages).toHaveLength(50);
    const oldest = controller.getSnapshot().messages[0]?.position;

    await controller.loadOlder();
    expect(
      setup.asked(`GET ${generalPath}/messages?positions=1&beforePosition=${oldest}&limit=50`),
    ).toHaveLength(1);
    expect(controller.getSnapshot().messages).toHaveLength(100);
    await controller.loadOlder();
    const sequences = controller.getSnapshot().messages.map(({ sequence }) => sequence);
    expect(sequences).toHaveLength(120);
    expect(new Set(sequences).size).toBe(120);
    expect(sequences[0]).toBe(1);
    expect(controller.getSnapshot().hasOlder).toBe(false);
  });

  it("brings new messages and replies after the newest one held when the room says so", async () => {
    const server = serverWith(2);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    const parent = server.add(general, { text: "Lunch?" });
    server.add(general, { text: "Sure", parentId: parent.id });
    server.add(general, { text: "Also here", parentId: parent.id, alsoInChannel: true });
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 5 });
    await settle();

    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Lunch?", "Also here"]);
    const shownParent = controller.getSnapshot().messages.find(({ id }) => id === parent.id);
    expect(shownParent?.thread).toMatchObject({ replyCount: 2, lastReplySequence: 5 });
    expect(
      setup.asked(`GET ${generalPath}/messages?positions=1&afterPosition=3&limit=50`),
    ).toHaveLength(1);
    // Another channel's notice asks nothing.
    setup.hub.emit({ _tag: "ChannelMessage", channelId: partnersChannel.id, sequence: 1 });
    await settle();
    expect(setup.asked(`GET ${generalPath}/messages?positions=1&afterPosition`)).toHaveLength(1);
  });

  it("applies edits, deletes and reactions from the change catch-up", async () => {
    const server = serverWith(3);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    const [first, second, third] = server.listOf(general);
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("The server has no messages.");
    }
    server.touch(general, first, {
      text: "Message 1, edited",
      editedAt: "2026-12-09T12:00:00.000Z",
    });
    server.remove(general, second.id);
    server.touch(general, third, {
      reactions: [{ emoji: "👍", count: 2, reacted: false, people: [] }],
    });
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 3 });
    await settle();

    expect(texts(controller)).toEqual(["Message 1, edited", "Message 3"]);
    expect(controller.getSnapshot().messages[1]?.reactions).toEqual([
      { emoji: "👍", count: 2, reacted: false, people: [] },
    ]);
    expect(setup.asked(`GET ${generalPath}/messages?positions=1&changedAfter=0`)).toHaveLength(1);
    const cached = await setup.cache.getMessage(ada.id, second.id);
    expect(cached).toBeUndefined();
  });

  it("queues a message offline, then sends it once when the room connects again", async () => {
    const server = serverWith(1);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    server.setOffline(true);
    setup.hub.setStatus("reconnecting");

    const sent = await controller.send("Hello from the train");
    expect(sent.ok).toBe(true);
    await settle();
    expect(controller.getSnapshot().unsent).toMatchObject([
      { body: "Hello from the train", status: "queued", parentMessageId: null },
    ]);
    expect(controller.draftBox.getSnapshot().text).toBe("");
    const queued = await setup.cache.listQueuedMessages(ada.id);
    expect(queued).toHaveLength(1);
    const clientMessageId = queued[0]?.clientMessageId;

    server.setOffline(false);
    setup.hub.setStatus("connected");
    await settle();
    expect(controller.getSnapshot().unsent).toEqual([]);
    expect(texts(controller)).toEqual(["Message 1", "Hello from the train"]);
    expect(await setup.cache.listQueuedMessages(ada.id)).toEqual([]);
    const posts = setup.asked(`POST ${generalPath}/messages`);
    expect(posts.map(({ body }) => sentBody(body)["clientMessageId"])).toEqual([
      clientMessageId,
      clientMessageId,
    ]);
    expect(
      server.listOf(general).filter(({ text }) => text === "Hello from the train"),
    ).toHaveLength(1);
  });

  it("sends a message whose answer was lost again with its id, and the server saves it once", async () => {
    const server = serverWith(0);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    server.loseNextSendAnswer();
    await controller.send("Only once");
    await settle();
    expect(controller.getSnapshot().unsent).toMatchObject([{ status: "queued" }]);

    setup.hub.setStatus("offline");
    setup.hub.setStatus("connected");
    await settle();
    expect(server.listOf(general).map(({ text }) => text)).toEqual(["Only once"]);
    expect(texts(controller)).toEqual(["Only once"]);
    expect(controller.getSnapshot().unsent).toEqual([]);
  });

  it("marks a refused message Not sent, with Retry keeping its id and Discard forgetting it", async () => {
    const setup = await chatSetup({ server: serverWith(0) });
    const controller = await open(setup);
    setup.server.refuse(
      `POST ${generalPath}/messages`,
      json(403, {
        _tag: "ChannelArchived",
        message: "This channel is archived.",
      }),
    );
    await controller.send("First try");
    await settle();
    expect(controller.getSnapshot().unsent).toMatchObject([
      { status: "failed", error: "This channel is archived, so nothing new can be posted." },
    ]);
    const id = controller.getSnapshot().unsent[0]?.clientMessageId ?? "";

    setup.server.allow(`POST ${generalPath}/messages`);
    await controller.retryUnsent(id);
    await settle();
    expect(texts(controller)).toEqual(["First try"]);
    expect(setup.server.listOf(general)[0]?.["clientMessageId"]).toBe(id);

    setup.server.refuse(
      `POST ${generalPath}/messages`,
      json(403, { _tag: "ChannelArchived", message: "x" }),
    );
    await controller.send("Second");
    await settle();
    const second = controller.getSnapshot().unsent[0]?.clientMessageId ?? "";
    await controller.discardUnsent(second);
    expect(controller.getSnapshot().unsent).toEqual([]);
    expect(await setup.cache.listQueuedMessages(ada.id)).toEqual([]);
  });

  it("keeps the draft in the cache, and a new screen opens with it", async () => {
    const setup = await chatSetup({ server: serverWith(0) });
    const controller = await open(setup);
    controller.draftBox.type("Remember the milk", []);
    controller.stop();

    const again = await open(setup);
    expect(again.draftBox.getSnapshot().text).toBe("Remember the milk");
  });

  it("shows a reaction at once, takes it back when refused, and keeps the server's answer", async () => {
    const setup = await chatSetup({ server: serverWith(1) });
    const controller = await open(setup);
    const id = controller.getSnapshot().messages[0]?.id ?? "";
    setup.server.hold(`PUT ${generalPath}/messages/${id}/reactions`);
    const pending = controller.toggleReaction(id, "🎉");
    expect(controller.getSnapshot().messages[0]?.reactions).toEqual([
      { emoji: "🎉", count: 1, reacted: true, people: [] },
    ]);
    setup.server.refuse(
      `PUT ${generalPath}/messages/${id}/reactions`,
      json(429, {
        _tag: "ReactingTooFast",
        message: "Slow down.",
      }),
    );
    setup.server.release(`PUT ${generalPath}/messages/${id}/reactions`);
    const refused = await pending;
    expect(refused).toEqual({
      ok: false,
      problem: "You're reacting too fast. Try again in a moment.",
    });
    expect(controller.getSnapshot().messages[0]?.reactions).toEqual([]);

    setup.server.allow(`PUT ${generalPath}/messages/${id}/reactions`);
    expect((await controller.toggleReaction(id, "🎉")).ok).toBe(true);
    expect(controller.getSnapshot().messages[0]).toMatchObject({
      reactions: [{ emoji: "🎉", count: 1, reacted: true }],
      change: 1,
    });
    expect(
      setup.asked(
        `PUT ${generalPath}/messages/${id}/reactions/${encodeURIComponent("🎉")}?positions=1`,
      ),
    ).toHaveLength(2);
  });

  it("marks the channel read on open, and unread from a message without marking it read again", async () => {
    const server = serverWith(4);
    const setup = await chatSetup({
      server,
      snapshot: workspaceSnapshot({
        readState: new Map([
          [
            general,
            {
              latestSequence: 4,
              lastReadSequence: 2,
              unreadCount: 2,
              mentionCount: 0,
              activityAt: null,
            },
          ],
        ]),
      }),
    });
    const controller = await open(setup);
    expect(controller.getSnapshot().unreadAfterSequence).toBe(2);
    expect(setup.asked(`POST ${generalPath}/read`).map(({ body }) => body)).toEqual([
      '{"sequence":4}',
    ]);
    expect(setup.hub.events.reads).toEqual([{ channelId: general, lastReadSequence: 4 }]);

    const third = controller.getSnapshot().messages[2]?.id ?? "";
    expect((await controller.markUnreadFrom(third)).ok).toBe(true);
    expect(controller.getSnapshot().unreadAfterSequence).toBe(2);
    expect(setup.hub.events.unreads).toEqual([{ channelId: general, lastReadSequence: 2 }]);
    server.add(general);
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 5 });
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);
  });

  it("offers Join for a public channel the person only views, then joins it", async () => {
    const server = chatServer();
    server.add(partnersChannel.id);
    server.publicChannels.push({ ...partnersChannel, isInChannel: false, isCreator: false });
    const setup = await chatSetup({ server });
    const controller = await open(setup, partnersChannel.id);
    expect(controller.getSnapshot().viewedChannel).toMatchObject({ isInChannel: false });
    expect(setup.asked("POST").filter(({ url }) => url.endsWith("/read"))).toEqual([]);
    expect(setup.hub.events.viewing).toEqual([partnersChannel.id]);

    expect((await controller.join()).ok).toBe(true);
    expect(controller.getSnapshot().viewedChannel).toMatchObject({ isInChannel: true });
    expect(setup.hub.events.refreshes).toBe(1);
    expect(setup.asked("POST").filter(({ url }) => url.endsWith("/read"))).toHaveLength(1);
  });

  it("tells the room it types, at most every three seconds, and that it stopped on send", async () => {
    const setup = await chatSetup({ server: serverWith(0) });
    const controller = await open(setup);
    controller.draftBox.type("H", []);
    controller.draftBox.type("He", []);
    setup.advance(3000);
    controller.draftBox.type("Hey", []);
    await controller.send("Hey");
    expect(setup.hub.events.sent).toEqual([
      { _tag: "Typing", channelId: general, typing: true },
      { _tag: "Typing", channelId: general, typing: true },
      { _tag: "Typing", channelId: general, typing: false },
    ]);
  });

  it("drops an answer from before a rebind, and closes for another workspace or account", async () => {
    const server = serverWith(2);
    const setup = await chatSetup({ server });
    server.hold("GET");
    const controller = await open(setup);
    // The token changed (signed in again) while the first page was on its way.
    setup.hub.bind({ ...adaInAcme, token: "ada-token-2" });
    server.add(general, { text: "Newer" });
    server.release("GET");
    await settle();
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Newer"]);

    setup.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    await settle();
    expect(controller.getSnapshot()).toMatchObject({ status: "closed", messages: [], unsent: [] });
    // Back in Acme it stays closed: the screen goes back.
    setup.hub.bind(adaInAcme);
    await settle();
    expect(controller.getSnapshot().status).toBe("closed");

    const other = await chatSetup({ server: serverWith(1) });
    const bramChannel = createChannelController(other.services, general);
    other.hub.bind(adaInAcme);
    bramChannel.start();
    await settle();
    other.hub.bind({ accountId: "bramUser02", workspaceId: acmeWorkspace.id, token: "bram-token" });
    await settle();
    expect(bramChannel.getSnapshot()).toMatchObject({ status: "closed", messages: [] });
  });

  it("says a channel the person can no longer see is gone", async () => {
    const setup = await chatSetup({ server: serverWith(0) });
    setup.server.refuse(
      `GET ${generalPath}/messages`,
      json(404, {
        _tag: "ChannelNotFound",
        message: "Not found.",
      }),
    );
    const controller = await open(setup);
    expect(controller.getSnapshot().status).toBe("gone");
  });

  it("loads the channel's people and searches Slack's when it has more", async () => {
    const setup = await chatSetup({ server: serverWith(0) });
    setup.server.channelMembers.set(general, {
      _tag: "ChannelMemberList",
      members: [
        {
          _tag: "ChannelMember",
          userId: "bramUser02",
          name: "Bram",
          email: "bram@acme.example",
          image: null,
          role: "member",
          joinedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      slackPeople: [{ id: "S1", name: "Lin", external: true, company: "Globex", inChannel: true }],
      slackPeopleHasMore: true,
    });
    const controller = await open(setup);
    expect(controller.getSnapshot().people).toMatchObject({
      members: [{ userId: "bramUser02" }],
      slackPeople: [{ id: "S1", company: "Globex" }],
      slackPeopleHasMore: true,
    });
    await controller.searchSlackPeople("Ki");
    expect(controller.getSnapshot().slackSearch).toMatchObject([
      { id: "slack-found", name: "Found Ki" },
    ]);
    await controller.searchSlackPeople("  ");
    expect(controller.getSnapshot().slackSearch).toEqual([]);
  });

  it("edits and deletes a message through the server's answers", async () => {
    const server = chatServer();
    server.add(general, { author: adaAuthor, text: "Typo heer" });
    server.add(general, { author: adaAuthor, text: "Delete me" });
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    const [first, second] = controller.getSnapshot().messages;
    expect((await controller.editMessage(first?.id ?? "", "Typo here")).ok).toBe(true);
    expect((await controller.deleteMessage(second?.id ?? "")).ok).toBe(true);
    expect(texts(controller)).toEqual(["Typo here"]);
    const edit = setup.asked(`PATCH ${generalPath}/messages/${first?.id ?? ""}?positions=1`)[0];
    expect(JSON.parse(edit?.body ?? "{}")).toMatchObject({ text: "Typo here" });
    expect(await controller.deleteMessage(second?.id ?? "")).toEqual({
      ok: false,
      problem: "That message isn't available any more.",
    });
  });

  it("keeps messages added by catch-up or send when an older newest-page answer arrives late", async () => {
    const server = serverWith(3);
    const setup = await chatSetup({ server });
    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
    const controller = await open(setup);
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Message 3"]);

    // Hold a refresh's newest-page response (built with messages 1..3),
    // not catch-up's afterPosition query.
    server.holdAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    const refreshing = controller.refresh();
    await settle();

    // While the refresh page is still in flight, a new message arrives and catch-up delivers it.
    server.add(general, { text: "Fresh" });
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 4 });
    await settle();
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Message 3", "Fresh"]);

    // Now the stale newest-page answer arrives: Fresh must stay both on screen and in SQLite.
    server.releaseAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    await refreshing;
    await settle();
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Message 3", "Fresh"]);
    const cached = await setup.cache.listMessages(place, { limit: 10 });
    expect(cached.map(({ sequence }) => sequence)).toEqual([4, 3, 2, 1]);
  });

  it("baselines and syncs changes after opening from cache offline and reconnecting", async () => {
    const server = serverWith(2);
    const setup = await chatSetup({ server });
    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
    await setup.cache.saveMessages(
      place,
      [1, 2].map((sequence) => {
        const body = messageBody(sequence);
        return {
          messageId: body.id,
          sequence,
          position: Number(body["position"]),
          parentMessageId: null,
          payload: JSON.stringify(body),
        };
      }),
    );

    server.setOffline(true);
    setup.hub.setStatus("offline");
    const controller = await open(setup);
    expect(texts(controller)).toEqual(["Message 1", "Message 2"]);

    server.setOffline(false);
    setup.hub.setStatus("connected");
    await settle();

    const first = server.listOf(general)[0];
    if (first !== undefined) {
      server.touch(general, first, { text: "Edited after reconnect" });
    }
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 1 });
    await settle();
    expect(texts(controller)).toEqual(["Edited after reconnect", "Message 2"]);
  });

  it("catches up all pages when more than 50 messages arrive, even after sending a message", async () => {
    const server = serverWith(3);
    const setup = await chatSetup({ server });
    const controller = await open(setup);

    // 65 messages arrive on the server while we have only seen through position 5 (seq 3).
    for (let i = 0; i < 65; i += 1) {
      server.add(general);
    }
    // Sending our own message must not jump the catch-up cursor past the 65 unseen messages.
    await controller.send("My message");
    await settle();
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 69 });
    await settle();

    expect(controller.getSnapshot().messages).toHaveLength(69);
    expect(texts(controller)[3]).toBe("Message 4");
    expect(texts(controller)[67]).toBe("Message 68");
    expect(texts(controller)[68]).toBe("My message");
  });

  it("does not skip an earlier message edit after a local reaction raises change", async () => {
    const server = serverWith(2);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    const [first, second] = controller.getSnapshot().messages;
    // Server records an edit to message 1 (change 1) before we react to message 2 (change 2).
    const firstOnServer = server.find(general, first?.id ?? "");
    if (firstOnServer !== undefined) {
      server.touch(general, firstOnServer, { text: "Edited first" });
    }
    expect((await controller.toggleReaction(second?.id ?? "", "👍")).ok).toBe(true);
    // Notice arrives for message changes: change 1 must still be fetched.
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 2 });
    await settle();
    expect(controller.getSnapshot().messages[0]?.text).toBe("Edited first");
  });

  it("keeps edited cache rows and drops deleted messages when a delayed older page arrives", async () => {
    const server = serverWith(60);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    // Hold the older-page response built before message 5 is edited and message 6 is deleted.
    server.holdAnswer(`GET ${generalPath}/messages?positions=1&beforePosition=`);
    const loading = controller.loadOlder();
    await settle();

    const msg5 = server.listOf(general)[4];
    const msg6 = server.listOf(general)[5];
    if (msg5 !== undefined) {
      server.touch(general, msg5, { text: "Edited five" });
    }
    if (msg6 !== undefined) {
      server.remove(general, msg6.id);
    }
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 2 });
    await settle();

    server.releaseAnswer(`GET ${generalPath}/messages?positions=1&beforePosition=`);
    await loading;
    await settle();

    const bySeq = new Map(controller.getSnapshot().messages.map((m) => [m.sequence, m]));
    expect(bySeq.get(5)?.text).toBe("Edited five");
    expect(bySeq.get(6)).toBeUndefined();
    const cachedFive = await setup.cache.getMessage(ada.id, msg5?.id ?? "");
    expect(JSON.parse(cachedFive?.payload ?? "{}")).toMatchObject({ text: "Edited five" });
    expect(await setup.cache.getMessage(ada.id, msg6?.id ?? "")).toBeUndefined();
  });

  it("does not mark new messages read while unfocused, then marks them read when focus returns", async () => {
    const server = serverWith(2);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);

    controller.setFocused(false);
    server.add(general, { text: "Arrived while in thread" });
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 3 });
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);

    controller.setFocused(true);
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`).map(({ body }) => body)).toEqual([
      '{"sequence":2}',
      '{"sequence":3}',
    ]);
  });

  it("does not mark messages read behind the Docs tab, then marks them read on Messages", async () => {
    const server = serverWith(2);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);

    controller.setMessagesVisible(false);
    server.add(general, { text: "Arrived while on Docs" });
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 3 });
    await settle();
    expect(texts(controller).at(-1)).toBe("Arrived while on Docs");
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);

    // Leaving and coming back to the screen while still on Docs marks nothing either.
    controller.setFocused(false);
    controller.setFocused(true);
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);

    controller.setMessagesVisible(true);
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`).map(({ body }) => body)).toEqual([
      '{"sequence":2}',
      '{"sequence":3}',
    ]);
    expect(setup.hub.events.reads.at(-1)).toEqual({ channelId: general, lastReadSequence: 3 });
  });

  it("waits for focus when Messages shows again under a thread", async () => {
    const server = serverWith(2);
    const setup = await chatSetup({ server });
    const controller = await open(setup);

    controller.setMessagesVisible(false);
    controller.setFocused(false);
    server.add(general);
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 3 });
    await settle();
    controller.setMessagesVisible(true);
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);

    controller.setFocused(true);
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`).map(({ body }) => body)).toEqual([
      '{"sequence":2}',
      '{"sequence":3}',
    ]);
  });

  it("keeps a channel marked unread when Messages shows again after Docs", async () => {
    const server = serverWith(3);
    const setup = await chatSetup({ server });
    const controller = await open(setup);
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);

    const second = controller.getSnapshot().messages[1]?.id ?? "";
    expect((await controller.markUnreadFrom(second)).ok).toBe(true);
    controller.setMessagesVisible(false);
    server.add(general);
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 4 });
    await settle();
    controller.setMessagesVisible(true);
    await settle();
    expect(setup.asked(`POST ${generalPath}/read`)).toHaveLength(1);
  });

  it("refuses to send and keeps the draft when the queue cannot be saved to SQLite", async () => {
    const server = serverWith(0);
    const setup = await chatSetup({ server });
    const failingCache = {
      ...setup.cache,
      enqueueMessage: () => Promise.reject(new Error("disk full")),
    };
    const queue = createSendQueue({
      api: setup.services.api,
      cache: () => failingCache,
      now: setup.services.now,
      newId: setup.services.newId,
      setTimer: setup.services.setTimer,
      onSessionEnded: setup.services.onSessionEnded,
    });
    setup.hub.attach(queue);
    const controller = createChannelController(
      { ...setup.services, queue, cache: () => failingCache },
      general,
    );
    setup.hub.bind(adaInAcme);
    controller.start();
    await settle();

    controller.draftBox.type("Important note", []);
    const result = await controller.send("Important note");
    expect(result.ok).toBe(false);
    expect(controller.draftBox.getSnapshot().text).toBe("Important note");
    expect(controller.getSnapshot().unsent).toEqual([]);

    // Without any SQLite cache at all, online sending sends directly and clears draft only once delivered,
    // while offline sending fails and keeps the draft rather than losing it in memory.
    const memoryQueue = createSendQueue({
      api: setup.services.api,
      cache: () => null,
      now: setup.services.now,
      newId: setup.services.newId,
      setTimer: setup.services.setTimer,
      onSessionEnded: setup.services.onSessionEnded,
    });
    setup.hub.attach(memoryQueue);
    const online = createChannelController(
      { ...setup.services, queue: memoryQueue, cache: () => null },
      general,
    );
    online.start();
    await settle();
    expect((await online.send("Sent without cache")).ok).toBe(true);
    await settle();
    expect(texts(online)).toEqual(["Sent without cache"]);

    server.setOffline(true);
    online.draftBox.type("Keep me offline", []);
    const offlineSend = await online.send("Keep me offline");
    expect(offlineSend.ok).toBe(false);
    expect(online.draftBox.getSnapshot().text).toBe("Keep me offline");
    expect(online.getSnapshot().unsent).toEqual([]);
  });

  it("does not scan changedAfter=0 before loadLatest baselines, and still caches plain replies", async () => {
    const server = serverWith(2);
    const parent = server.listOf(general)[0];
    const setup = await chatSetup({ server });
    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
    await setup.cache.saveMessages(place, [
      {
        messageId: messageBody(1).id,
        sequence: 1,
        position: Number(messageBody(1)["position"]),
        parentMessageId: null,
        payload: JSON.stringify(messageBody(1)),
      },
    ]);
    server.holdAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    const controller = await open(setup);
    // A notice arriving before loadLatest completes must not query changedAfter=0.
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 1 });
    await settle();
    expect(setup.asked(`GET ${generalPath}/messages?positions=1&changedAfter=0`)).toEqual([]);

    server.releaseAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    await settle();

    // A plain reply arriving via catch-up stays out of the main list but is saved to SQLite.
    const reply = server.add(general, { text: "Thread reply", parentId: parent?.id ?? "" });
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: reply.sequence });
    await settle();
    expect(texts(controller)).toEqual(["Message 1", "Message 2"]);
    const cachedReplies = await setup.cache.listReplies(place, parent?.id ?? "");
    expect(cachedReplies.map(({ messageId }) => messageId)).toEqual([reply.id]);
  });

  it("fetches MessagesChanged notices that arrive while the initial page is still loading", async () => {
    const server = serverWith(2);
    const first = server.listOf(general)[0];
    if (first === undefined) {
      throw new Error("Expected first message");
    }
    const setup = await chatSetup({ server });
    server.holdAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    const controller = createChannelController(setup.services, general);
    setup.hub.bind(adaInAcme);
    controller.start();
    await settle();

    // Server already built page 1; before the phone receives it, message 1 is edited and MessagesChanged arrives.
    server.touch(general, first, {
      text: "Edited during open",
      editedAt: "2026-12-09T12:00:00.000Z",
    });
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 1 });
    await settle();

    server.releaseAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    await settle();
    expect(controller.getSnapshot().messages.find(({ id }) => id === first.id)?.text).toBe(
      "Edited during open",
    );
  });

  describe("opened at a message", () => {
    const olderPages = `GET ${generalPath}/messages?positions=1&beforePosition=`;

    it("reads older pages back to a message beyond the newest page, and finds it", async () => {
      const server = serverWith(160);
      const setup = await chatSetup({ server });
      const target = idOf(server, 20);
      const controller = await open(setup, general, target);

      expect(controller.getSnapshot().target).toEqual({ messageId: target, status: "found" });
      // The newest page held 111–160; two older pages reach 11–110, which holds 20.
      expect(setup.asked(olderPages)).toHaveLength(2);
      const sequences = controller.getSnapshot().messages.map(({ sequence }) => sequence);
      expect(sequences).toHaveLength(150);
      expect(sequences[0]).toBe(11);
      expect(new Set(sequences).size).toBe(150);
      expect(controller.getSnapshot()).toMatchObject({ hasOlder: true, loadingOlder: false });
      // The pages it read are the ones scrolling reads: contiguous in the cache, and the next
      // older page carries on from the oldest one held.
      const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
      const cached = await setup.cache.listMessages(place, { limit: 500 });
      expect(cached.map(({ sequence }) => sequence)).toEqual(sequences.toReversed());
      await controller.loadOlder();
      expect(controller.getSnapshot().messages).toHaveLength(160);
      expect(controller.getSnapshot().hasOlder).toBe(false);
    });

    it("finds a message on the newest page without reading older ones", async () => {
      const server = serverWith(60);
      const setup = await chatSetup({ server });
      const target = idOf(server, 55);
      const controller = await open(setup, general, target);
      expect(controller.getSnapshot().target).toEqual({ messageId: target, status: "found" });
      expect(setup.asked(olderPages)).toHaveLength(0);
    });

    it("says a deleted or unknown message is missing once every older page was read", async () => {
      const server = serverWith(120);
      const deleted = idOf(server, 5);
      server.remove(general, deleted);
      const setup = await chatSetup({ server });
      const controller = await open(setup, general, deleted);
      expect(controller.getSnapshot().target).toEqual({ messageId: deleted, status: "missing" });
      expect(controller.getSnapshot().messages).toHaveLength(119);
      expect(controller.getSnapshot().hasOlder).toBe(false);
      expect(setup.asked(olderPages)).toHaveLength(2);

      const unknown = await open(
        await chatSetup({ server: serverWith(10) }),
        general,
        uuidOf(9, 9),
      );
      expect(unknown.getSnapshot().target?.status).toBe("missing");
    });

    it("stops after a bounded number of older pages when the message is further back", async () => {
      const server = serverWith(chatPageSize * (maxSeekPages + 2));
      const setup = await chatSetup({ server });
      const target = idOf(server, 1);
      const controller = await open(setup, general, target);
      expect(controller.getSnapshot().target).toEqual({ messageId: target, status: "far" });
      expect(setup.asked(olderPages)).toHaveLength(maxSeekPages);
      expect(controller.getSnapshot()).toMatchObject({ hasOlder: true, loadingOlder: false });
    });

    it("stops when an older page fails, and Try again carries on to the message", async () => {
      const server = serverWith(120);
      const setup = await chatSetup({ server });
      const target = idOf(server, 10);
      server.refuse(olderPages, json(500, {}));
      const controller = await open(setup, general, target);
      expect(controller.getSnapshot().target).toEqual({ messageId: target, status: "failed" });
      expect(controller.getSnapshot().problem).not.toBeNull();

      server.allow(olderPages);
      await controller.refresh();
      await settle();
      expect(controller.getSnapshot().target).toEqual({ messageId: target, status: "found" });
      expect(controller.getSnapshot().problem).toBeNull();
    });

    it("drops an older page that arrives after the workspace changed, and never caches it", async () => {
      const server = serverWith(160);
      const setup = await chatSetup({ server });
      const target = idOf(server, 20);
      server.hold(olderPages);
      const controller = await open(setup, general, target);
      expect(controller.getSnapshot()).toMatchObject({
        loadingOlder: true,
        target: { messageId: target, status: "seeking" },
      });

      setup.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
      server.release(olderPages);
      await settle();
      expect(controller.getSnapshot()).toMatchObject({
        status: "closed",
        messages: [],
        target: null,
      });
      const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: general };
      expect(await setup.cache.listMessages(place, { limit: 500 })).toHaveLength(50);
    });

    it("starts the search again after a rebind to the same workspace, and still finds it", async () => {
      const server = serverWith(160);
      const setup = await chatSetup({ server });
      const target = idOf(server, 20);
      server.hold(olderPages);
      const controller = await open(setup, general, target);
      setup.hub.bind({ ...adaInAcme, token: "ada-token-2" });
      await settle();
      server.release(olderPages);
      await settle();
      expect(controller.getSnapshot().target).toEqual({ messageId: target, status: "found" });
      const sequences = controller.getSnapshot().messages.map(({ sequence }) => sequence);
      expect(new Set(sequences).size).toBe(sequences.length);
      expect(sequences).toContain(20);
    });
  });
});
