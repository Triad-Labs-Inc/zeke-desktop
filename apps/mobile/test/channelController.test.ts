import { describe, expect, it } from "vitest";
import { type ChannelController, createChannelController } from "../src/state/channelController.ts";
import {
  adaInAcme,
  chatServer,
  chatSetup,
  generalPath,
  sentBody,
  workspaceSnapshot,
} from "./chatServer.ts";
import { adaAuthor, messageBody } from "./chatSamples.ts";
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

const open = async (setup: Awaited<ReturnType<typeof chatSetup>>, channelId: string = general) => {
  const controller = createChannelController(setup.services, channelId);
  setup.hub.bind(adaInAcme);
  controller.start();
  await settle();
  return controller;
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
    await setup.cache.saveDraft({ ...place, parentMessageId: null }, "Half a thought", 1);
    server.hold("GET");
    const controller = await open(setup);
    expect(controller.getSnapshot()).toMatchObject({ status: "ready", draft: "Half a thought" });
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
    expect(controller.getSnapshot().draft).toBe("");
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
    await controller.saveDraft("Remember the milk");
    controller.stop();

    const again = await open(setup);
    expect(again.getSnapshot().draft).toBe("Remember the milk");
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
    await controller.saveDraft("H");
    await controller.saveDraft("He");
    setup.advance(3000);
    await controller.saveDraft("Hey");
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
    await setup.cache.saveMessages(
      place,
      [1, 2, 3].map((sequence) => {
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
    // Hold only the initial newest-page response (after it is built with messages 1..3),
    // not catch-up's afterPosition query.
    server.holdAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    const controller = await open(setup);
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Message 3"]);

    // While the initial page is still in flight, a new message arrives and catch-up delivers it.
    server.add(general, { text: "Fresh" });
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 4 });
    await settle();
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Message 3", "Fresh"]);

    // Now the stale newest-page answer arrives: Fresh must stay both on screen and in SQLite.
    server.releaseAnswer(`GET ${generalPath}/messages?positions=1&limit=50`);
    await settle();
    expect(texts(controller)).toEqual(["Message 1", "Message 2", "Message 3", "Fresh"]);
    const cached = await setup.cache.listMessages(place, { limit: 10 });
    expect(cached.map(({ sequence }) => sequence)).toEqual([4, 3, 2, 1]);
  });
});
