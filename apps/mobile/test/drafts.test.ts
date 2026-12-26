import { DatabaseSync } from "node:sqlite";
import { maxMessageDrafts, messageDraftLimitRefusal } from "@zeke/shared/messageDraftRules";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CacheDb, openCacheDb } from "../src/lib/cacheDb.ts";
import { draftRowOf, sendableDrafts } from "../src/lib/draftsModel.ts";
import type { SetTimer } from "../src/lib/liveRoom.ts";
import { createChannelController } from "../src/state/channelController.ts";
import { uploadPauseMillis } from "../src/state/draftsController.ts";
import { createThreadController } from "../src/state/threadController.ts";
import { sidebarInputOf } from "../src/state/workspaceController.ts";
import {
  adaInAcme,
  type ChatServer,
  chatServer,
  chatSetup,
  generalPath,
  sentBody,
  workspaceSnapshot,
} from "./chatServer.ts";
import { cachedDraft, storedDraftText, uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  ada,
  bram,
  designWorkspace,
  json,
  nodeSqliteDriver,
  settle,
} from "./fakes.ts";
import { bramDm, generalChannel, partnersChannel } from "./shellSamples.ts";

const general = generalChannel.id;
const place = { accountId: ada.id, workspaceId: acmeWorkspace.id };
const generalBox = { channelId: general, parentMessageId: null };
const draftsPath = `/api/workspaces/${acmeWorkspace.id}/drafts`;
const listing = `GET ${draftsPath}`;
const saving = `PUT ${generalPath}/drafts/`;
const deleting = `DELETE ${draftsPath}/`;
const sending = `POST ${generalPath}/messages`;

/** Timers that run only when the test says so much time passed. */
const manualTimers = () => {
  let now = 0;
  let timers: ReadonlyArray<{ readonly at: number; readonly run: () => void }> = [];
  const setTimer: SetTimer = (run, ms) => {
    const timer = { at: now + ms, run };
    timers = [...timers, timer];
    return () => {
      timers = timers.filter((each) => each !== timer);
    };
  };
  return {
    setTimer,
    pass: (ms: number) => {
      now += ms;
      const due = timers.filter(({ at }) => at <= now);
      timers = timers.filter(({ at }) => at > now);
      for (const { run } of due) {
        run();
      }
    },
  };
};

type Phone = Awaited<ReturnType<typeof openPhone>>;

/** A phone on `server` with its own store (or `cache`, after the app was closed), in Acme as Ada. */
const openPhone = async (server: ChatServer, cache?: CacheDb) => {
  const timers = manualTimers();
  const setup = await chatSetup({
    server,
    setTimer: timers.setTimer,
    ...(cache === undefined ? {} : { cache }),
  });
  const open = (channelId: string = general) => {
    const controller = createChannelController(setup.services, channelId);
    controller.start();
    return controller;
  };
  setup.hub.bind(adaInAcme);
  await settle();
  const chat = open();
  await settle();
  return {
    ...setup,
    timers,
    chat,
    open,
    text: () => chat.draftBox.getSnapshot().text,
    stored: () => storedDraftText(setup.cache, { ...place, ...generalBox }),
    type: (text: string) => chat.draftBox.type(text, []),
    /** Types, then stops for long enough to save it. */
    write: async (text: string) => {
      chat.draftBox.type(text, []);
      timers.pass(uploadPauseMillis);
      await settle();
    },
    /** What happens to a draft on another device, told as the room tells it. */
    elsewhere: async (id: string, text: string | null, channelId: string = general) => {
      const saved = text === null ? null : server.saveDraft({ id, channelId, text });
      if (text === null) {
        server.endDraft(id);
      }
      setup.hub.emit({
        _tag: "MessageDraftChanged",
        draftId: id,
        updatedAt: saved?.updatedAt ?? null,
      });
      await settle();
    },
  };
};

const onServer = (server: ChatServer) => server.liveDrafts().map(({ text }) => text);

const idOnServer = (server: ChatServer) => server.liveDrafts()[0]?.id ?? "";

const listed = (phone: Phone) => phone.drafts.getSnapshot().drafts.map(({ text }) => text);

const newStore = () => openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:")));

describe("drafts, written here", () => {
  it("asks the server nothing while keys come, and saves once typing pauses", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    const asked = phone.requests.length;
    for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
      phone.type(text);
      phone.timers.pass(300);
      phone.advance(300);
    }
    await settle();
    expect(phone.requests).toHaveLength(asked);
    expect(phone.text()).toBe("Hello");
    expect(await phone.stored()).toBe("Hello");

    phone.timers.pass(uploadPauseMillis);
    await settle();
    expect(phone.asked(saving).map((request) => sentBody(request.body))).toEqual([
      { text: "Hello" },
    ]);
    expect(onServer(server)).toEqual(["Hello"]);

    await phone.write("Hello Bram");
    expect(onServer(server)).toEqual(["Hello Bram"]);
    const ids = phone.asked(saving).map(({ url }) => url);
    expect(new Set(ids).size).toBe(1);
  });

  it("saves at once when the box is left and when the app goes to the background", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.chat.draftBox.focus();
    phone.type("Left");
    phone.chat.draftBox.leave();
    await settle();
    expect(onServer(server)).toEqual(["Left"]);
    phone.type("Left for home");
    phone.activity.set("background");
    await settle();
    expect(onServer(server)).toEqual(["Left for home"]);
    expect(await phone.stored()).toBe("Left for home");
  });

  it("keeps the people picked, and gives them to another device", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    const picked = [
      { userId: bram.id, name: "Bram" },
      { userId: "slack-lin", name: "Lin", slack: true },
      { userId: "gone", name: "Nobody" },
    ];
    phone.chat.draftBox.type("Ask @Bram and @Lin", picked);
    phone.chat.draftBox.leave();
    await settle();
    const other = await openPhone(server);
    expect(other.chat.draftBox.getSnapshot()).toMatchObject({
      text: "Ask @Bram and @Lin",
      picked: picked.slice(0, 2),
    });
  });

  it("deletes the draft of an emptied box, and what is typed next is a new one", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Never mind");
    const first = idOnServer(server);
    await phone.write("  ");
    expect(onServer(server)).toEqual([]);
    expect(await phone.stored()).toBeUndefined();
    expect(phone.text()).toBe("  ");
    await phone.write("Actually");
    expect(onServer(server)).toEqual(["Actually"]);
    expect(idOnServer(server)).not.toBe(first);
  });

  it("sends up what an older app kept, with an id of its own", async () => {
    const server = chatServer();
    const cache = await newStore();
    await cache.saveDraft(
      ada.id,
      acmeWorkspace.id,
      cachedDraft("From before", { channelId: general, picked: null }),
    );
    const phone = await openPhone(server, cache);
    expect(phone.chat.draftBox.getSnapshot()).toMatchObject({ text: "From before", picked: null });
    expect(onServer(server)).toEqual(["From before"]);
    const [kept] = await cache.listDrafts(ada.id, acmeWorkspace.id);
    expect(kept).toMatchObject({ draftId: idOnServer(server), isChanged: false });
  });

  it("keeps everything on the phone, and says nothing, with a server from before drafts", async () => {
    const server = chatServer();
    server.keepNoDrafts();
    const phone = await openPhone(server);
    await phone.write("Only here");
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.asked(saving)).toEqual([]);
    expect(phone.drafts.getSnapshot()).toMatchObject({
      drafts: [{ text: "Only here" }],
      problem: null,
    });
    const asked = phone.asked(listing).length;
    await phone.write("Only here, still");
    expect(phone.asked(listing)).toHaveLength(asked);
    expect(await phone.stored()).toBe("Only here, still");

    expect((await phone.chat.send("Only here, still")).ok).toBe(true);
    await settle();
    expect(sentBody(phone.asked(sending)[0]?.body)).not.toHaveProperty("draftId");
    expect(phone.text()).toBe("");
    const again = await openPhone(server, phone.cache);
    expect(listed(again)).toEqual([]);
  });

  it("keeps refused words here, without asking again and again, and says when there are too many", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.refuse(saving, json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." }));
    await phone.write("Not here");
    await phone.write("Not here either");
    expect(phone.asked(saving)).toHaveLength(1);
    expect(phone.drafts.getSnapshot()).toMatchObject({
      drafts: [{ text: "Not here either" }],
      problem: null,
    });
    // The person may write there again.
    server.allow(saving);
    phone.hub.emit({ _tag: "ChannelsChanged" });
    await settle();
    expect(onServer(server)).toEqual(["Not here either"]);

    server.refuse(saving, json(409, { _tag: "MessageDraftLimitReached", message: "Too many." }));
    await phone.write("One too many");
    expect(phone.drafts.getSnapshot().problem).toBe(messageDraftLimitRefusal);
    expect(messageDraftLimitRefusal).toContain(String(maxMessageDrafts));
    expect(await phone.stored()).toBe("One too many");
  });

  it("takes a new id for a draft whose id the server knows in another box", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    const answer = json(400, { _tag: "InvalidWorkspaceRequest", message: "Another box." });
    server.refuse(saving, answer);
    await phone.write("Mine");
    expect(phone.asked(saving)).toHaveLength(2);
    expect(new Set(phone.asked(saving).map(({ url }) => url)).size).toBe(2);
  });
});

describe("drafts, changed elsewhere", () => {
  it("shows what was written on the computer, and lets it go when it is sent there", async () => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "From the computer" });
    const phone = await openPhone(server);
    expect(phone.text()).toBe("From the computer");
    expect(listed(phone)).toEqual(["From the computer"]);
    expect(phone.asked(saving)).toEqual([]);
    await phone.elsewhere(uuidOf(1, 4), "From the computer, longer");
    expect(phone.text()).toBe("From the computer, longer");
    await phone.elsewhere(uuidOf(1, 4), null);
    expect(phone.text()).toBe("");
    expect(listed(phone)).toEqual([]);
    expect(await phone.stored()).toBeUndefined();
  });

  it("never changes the box the cursor is in, and catches up once it is left", async () => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "One" });
    const phone = await openPhone(server);
    phone.chat.draftBox.focus();
    await phone.elsewhere(uuidOf(1, 4), "Two");
    expect(phone.text()).toBe("One");
    await phone.elsewhere(uuidOf(2, 4), "Three");
    expect(phone.text()).toBe("One");
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe("Three");
    expect(phone.asked(saving)).toEqual([]);

    phone.chat.draftBox.focus();
    await phone.elsewhere(uuidOf(2, 4), null);
    expect(phone.text()).toBe("Three");
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe("");
  });

  it("keeps words typed on in a draft sent elsewhere, as a new draft", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.chat.draftBox.focus();
    await phone.write("Lunch?");
    const first = idOnServer(server);
    phone.type("Lunch? At noon");
    await phone.elsewhere(first, null);
    expect(phone.text()).toBe("Lunch? At noon");
    phone.timers.pass(uploadPauseMillis);
    await settle();
    expect(onServer(server)).toEqual(["Lunch? At noon"]);
    expect(idOnServer(server)).not.toBe(first);

    // Not told of the end, but answered it.
    const second = idOnServer(server);
    server.endDraft(second);
    await phone.write("Lunch? At one");
    expect(phone.text()).toBe("Lunch? At one");
    expect(onServer(server)).toEqual(["Lunch? At one"]);
    expect(idOnServer(server)).not.toBe(second);
  });

  it("lets go of a draft sent elsewhere while this phone was offline", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    const id = idOnServer(server);
    phone.hub.setStatus("offline");
    server.setOffline(true);
    phone.type("Hello again");
    phone.chat.draftBox.leave();
    await settle();
    server.setOffline(false);
    server.endDraft(id);
    phone.hub.setStatus("connected");
    await settle();
    expect(phone.text()).toBe("");
    expect(onServer(server)).toEqual([]);
  });

  it("keeps other words begun offline in the same box", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.hub.setStatus("offline");
    server.setOffline(true);
    await phone.write("Mine");
    server.saveDraft({ id: uuidOf(5, 4), channelId: general, text: "Theirs" });
    server.endDraft(uuidOf(5, 4));
    server.setOffline(false);
    phone.hub.setStatus("connected");
    await settle();
    expect(phone.text()).toBe("Mine");
    expect(onServer(server)).toEqual(["Mine"]);
  });

  it("reads the list before it saves anything, each time it connects", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.hub.setStatus("offline");
    server.setOffline(true);
    await phone.write("Offline");
    server.setOffline(false);
    const before = phone.requests.length;
    phone.hub.setStatus("connected");
    await settle();
    const drafts = phone.requests
      .slice(before)
      .filter(({ url }) => url.includes("/drafts"))
      .map(({ method }) => method);
    expect(drafts).toEqual(["GET", "PUT"]);
  });

  it("does not read the list again for its own saves", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    const asked = phone.asked(listing).length;
    server.holdAnswer(saving);
    phone.type("Mine");
    phone.chat.draftBox.leave();
    await settle();
    const [saved] = server.liveDrafts();
    const notice = {
      _tag: "MessageDraftChanged",
      draftId: saved?.id ?? "",
      updatedAt: saved?.updatedAt ?? "",
    } as const;
    phone.hub.emit(notice);
    server.releaseAnswer(saving);
    await settle();
    phone.hub.emit(notice);
    await settle();
    expect(phone.asked(listing)).toHaveLength(asked);
  });
});

describe("drafts and sending", () => {
  it("empties the box and ends the draft with its send", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    const id = idOnServer(server);
    expect((await phone.chat.send("Hello")).ok).toBe(true);
    await settle();
    expect(sentBody(phone.asked(sending)[0]?.body)).toMatchObject({ text: "Hello", draftId: id });
    expect(phone.text()).toBe("");
    expect(onServer(server)).toEqual([]);
    expect(await phone.stored()).toBeUndefined();
  });

  it("never brings a draft back that was sent offline, also after the app was killed", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    const id = idOnServer(server);
    server.setOffline(true);
    phone.hub.setStatus("offline");
    await phone.chat.send("Hello");
    await settle();
    expect(listed(phone)).toEqual([]);

    // Killed: only its store is left. The server still lists the draft, and the send is refused for now.
    server.setOffline(false);
    server.hold(sending);
    const again = await openPhone(server, phone.cache);
    expect(onServer(server)).toEqual(["Hello"]);
    expect(again.text()).toBe("");
    expect(listed(again)).toEqual([]);

    // A new draft in that box waits for the message before it.
    await again.write("Next");
    expect(again.asked(saving)).toEqual([]);
    server.release(sending);
    await settle();
    expect(sentBody(again.asked(sending)[0]?.body)).toMatchObject({ draftId: id });
    expect(onServer(server)).toEqual(["Next"]);
    expect(again.text()).toBe("Next");
  });

  it("sends after a save already on its way, and drops that save's answer", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.hold(saving);
    phone.type("Quick");
    phone.chat.draftBox.leave();
    await settle();
    await phone.chat.send("Quick");
    await settle();
    expect(phone.asked(sending)).toEqual([]);
    server.release(saving);
    await settle();
    expect(phone.asked(sending)).toHaveLength(1);
    expect(sentBody(phone.asked(sending)[0]?.body)).toHaveProperty("draftId");
    expect(onServer(server)).toEqual([]);
    expect(phone.text()).toBe("");
    expect(await phone.stored()).toBeUndefined();
  });

  it("does not show a list asked for before the send", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    server.holdAnswer(listing);
    phone.hub.emit({ _tag: "ChannelsChanged" });
    await settle();
    await phone.chat.send("Hello");
    await settle();
    server.releaseAnswer(listing);
    await settle();
    expect(phone.text()).toBe("");
    expect(listed(phone)).toEqual([]);
  });

  it("keeps what is typed while a message is put in line, as a new draft", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("First");
    const id = idOnServer(server);
    const sent = phone.chat.send("First");
    phone.type("First and more");
    await sent;
    phone.timers.pass(uploadPauseMillis);
    await settle();
    expect(phone.text()).toBe("First and more");
    expect(onServer(server)).toEqual(["First and more"]);
    expect(idOnServer(server)).not.toBe(id);
  });

  it("keeps the words of a message that could not be put in line, under a new id", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    const id = idOnServer(server);
    const long = "x".repeat(10_001);
    expect((await phone.chat.send(long)).ok).toBe(false);
    await settle();
    expect(phone.text()).toBe("Hello");
    expect(onServer(server)).toEqual(["Hello"]);
    expect(idOnServer(server)).not.toBe(id);
  });

  it("deletes the draft with an unsent message that is given up", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    server.refuse(sending, json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." }));
    await phone.chat.send("Hello");
    await settle();
    expect(onServer(server)).toEqual(["Hello"]);
    expect(phone.text()).toBe("");
    await phone.chat.discardUnsent(phone.queue.getSnapshot().entries[0]?.clientMessageId ?? "");
    await settle();
    expect(phone.asked(deleting)).toHaveLength(1);
    expect(onServer(server)).toEqual([]);
    expect(await phone.cache.listEndedDrafts(ada.id, acmeWorkspace.id)).toEqual([]);
  });

  it("keeps the words once when the workspace changes while a message is put in line", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    const sent = phone.chat.send("Hello");
    phone.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    await sent;
    await settle();
    const waiting = await phone.cache.listQueuedMessages(ada.id);
    const stored = await phone.stored();
    expect([...waiting.map(({ body }) => body), stored].filter(Boolean)).toEqual(["Hello"]);
    phone.hub.bind(adaInAcme);
    await settle();
    expect([
      ...phone.asked(sending).map(({ body }) => sentBody(body)["text"]),
      ...listed(phone),
    ]).toEqual(["Hello"]);
  });

  it("keeps a thread's reply apart from the channel's own draft", async () => {
    const server = chatServer();
    const parent = server.add(general, { text: "Plan?" });
    const phone = await openPhone(server);
    await phone.write("In the channel");
    const thread = createThreadController(phone.services, general, parent.id);
    thread.start();
    await settle();
    expect(thread.draftBox.getSnapshot().text).toBe("");
    thread.draftBox.type("In the thread", []);
    thread.draftBox.leave();
    await settle();
    expect(phone.text()).toBe("In the channel");
    expect(server.liveDrafts().map(({ text, parentMessageId }) => [text, parentMessageId])).toEqual(
      [
        ["In the thread", parent.id],
        ["In the channel", null],
      ],
    );
    expect((await thread.reply("In the thread", false)).ok).toBe(true);
    await settle();
    expect(onServer(server)).toEqual(["In the channel"]);
    expect(phone.text()).toBe("In the channel");
  });

  it("leaves the draft alone while a sent message is edited", async () => {
    const server = chatServer();
    const mine = server.add(general, { text: "Sent" });
    const phone = await openPhone(server);
    await phone.write("My draft");
    const saves = phone.asked(saving).length;
    expect((await phone.chat.editMessage(mine.id, "Sent, edited")).ok).toBe(true);
    await settle();
    expect(phone.text()).toBe("My draft");
    expect(phone.asked(saving)).toHaveLength(saves);
    expect(onServer(server)).toEqual(["My draft"]);
  });
});

describe("drafts, deleted from the list", () => {
  it("goes at once, here and on the server, and stays gone after a restart offline", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    server.setOffline(true);
    phone.drafts.remove(generalBox);
    expect(phone.text()).toBe("");
    expect(listed(phone)).toEqual([]);
    await settle();
    expect(onServer(server)).toEqual(["Hello"]);

    server.setOffline(false);
    server.hold(deleting);
    const again = await openPhone(server, phone.cache);
    expect(listed(again)).toEqual([]);
    server.release(deleting);
    await settle();
    expect(onServer(server)).toEqual([]);
    expect(await again.cache.listEndedDrafts(ada.id, acmeWorkspace.id)).toEqual([]);
  });

  it("tells the server nothing of a draft it never had", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.setOffline(true);
    phone.type("Never left");
    phone.drafts.remove(generalBox);
    server.setOffline(false);
    phone.hub.setStatus("offline");
    phone.hub.setStatus("connected");
    await settle();
    expect(phone.asked(deleting)).toEqual([]);
    expect(listed(phone)).toEqual([]);
  });
});

describe("drafts and places", () => {
  it("keeps the last keys when the chat, the workspace or the account changes", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.type("Half a th");
    phone.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    await settle();
    expect(phone.text()).toBe("");
    expect(listed(phone)).toEqual([]);
    // A key that still comes from the old screen goes nowhere.
    phone.type("Half a thou");
    await settle();
    expect(listed(phone)).toEqual([]);
    expect(await phone.cache.listDrafts(ada.id, designWorkspace.id)).toEqual([]);
    expect(await phone.stored()).toBe("Half a th");

    phone.hub.bind(adaInAcme);
    await settle();
    const reopened = phone.open();
    expect(reopened.draftBox.getSnapshot().text).toBe("Half a th");
    expect(onServer(server)).toEqual(["Half a th"]);
  });

  it("shows each account its own words in the same channel", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Ada's");
    phone.hub.bind({ ...adaInAcme, accountId: bram.id, token: "bram-token" });
    await settle();
    expect(phone.text()).toBe("");
    const bramsChat = phone.open();
    await settle();
    expect(bramsChat.draftBox.getSnapshot()).toMatchObject({ ready: true, text: "" });
    expect(listed(phone)).toEqual([]);
    bramsChat.draftBox.type("Bram's", []);
    bramsChat.draftBox.leave();
    await settle();
    expect(server.liveDrafts(bram.id).map(({ text }) => text)).toEqual(["Bram's"]);
    expect(onServer(server)).toEqual(["Ada's"]);
    expect(await phone.stored()).toBe("Ada's");
  });

  it("drops an answer that comes after the account changed", async () => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "Ada's" });
    const phone = await openPhone(server);
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "Ada's, longer" });
    server.holdAnswer(listing);
    phone.hub.emit({ _tag: "ChannelsChanged" });
    await settle();
    phone.hub.bind({ ...adaInAcme, accountId: bram.id, token: "bram-token" });
    server.releaseAnswer(listing);
    await settle();
    expect(listed(phone)).toEqual([]);
    expect(await phone.cache.listDrafts(bram.id, acmeWorkspace.id)).toEqual([]);
  });

  it("keeps the words of a new sign-in token's screen", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.hub.bind(null);
    phone.type("Between two");
    phone.hub.bind({ ...adaInAcme, token: "ada-token-2" });
    await settle();
    expect(phone.text()).toBe("Between two");
    phone.chat.draftBox.leave();
    await settle();
    expect(onServer(server)).toEqual(["Between two"]);
  });

  it("holds nothing of a closed account once its rows are gone", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.type("Secret");
    phone.hub.bind(null);
    await phone.cache.clearAccountData(ada.id);
    phone.drafts.forgetClosed();
    phone.type("Secret too");
    phone.timers.pass(uploadPauseMillis);
    await settle();
    expect(await phone.stored()).toBeUndefined();
    phone.hub.bind(adaInAcme);
    await settle();
    expect(listed(phone)).toEqual([]);
    expect(phone.open().draftBox.getSnapshot().text).toBe("");
  });

  it("keeps the words when the connection goes halfway through a save", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.hold(saving);
    phone.type("Halfway");
    phone.chat.draftBox.leave();
    await settle();
    server.setOffline(true);
    server.refuse(saving, json(503, {}));
    server.release(saving);
    await settle();
    expect(phone.text()).toBe("Halfway");
    server.allow(saving);
    server.setOffline(false);
    const again = await openPhone(server, phone.cache);
    expect(again.text()).toBe("Halfway");
    expect(onServer(server)).toEqual(["Halfway"]);
  });

  it("tries again by itself when the server could not answer for a while", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.refuse(saving, json(503, {}));
    await phone.write("Busy server");
    expect(phone.asked(saving)).toHaveLength(1);
    server.allow(saving);
    phone.timers.pass(60_000);
    await settle();
    expect(onServer(server)).toEqual(["Busy server"]);
    phone.timers.pass(60_000);
    await settle();
    expect(phone.asked(saving)).toHaveLength(2);
  });

  it("does not take a draft for changed when its answer was lost and it was sent elsewhere", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.holdAnswer(saving);
    phone.type("Lost answer");
    phone.chat.draftBox.leave();
    await settle();
    // Killed before the answer; the draft is sent from the computer.
    server.endDraft(idOnServer(server));
    server.releaseAnswer(saving);
    const cache = await newStore();
    for (const draft of await phone.cache.listDrafts(ada.id, acmeWorkspace.id)) {
      await cache.saveDraft(ada.id, acmeWorkspace.id, {
        ...draft,
        serverUpdatedAt: null,
        isChanged: true,
      });
    }
    const again = await openPhone(server, cache);
    expect(again.text()).toBe("");
    expect(onServer(server)).toEqual([]);
  });
});

describe("drafts and shared text", () => {
  it("goes after what the box holds, also after words that arrive from the computer later", async () => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "From the computer" });
    server.hold(listing);
    const phone = await openPhone(server);
    phone.chat.draftBox.addShared("https://example.com");
    expect(phone.text()).toBe("https://example.com");
    server.release(listing);
    await settle();
    expect(phone.text()).toBe("From the computer\nhttps://example.com");
    phone.chat.draftBox.leave();
    await settle();
    expect(onServer(server)).toEqual(["From the computer\nhttps://example.com"]);
  });

  it("goes after a newer copy of the same draft, and outlives one sent elsewhere", async () => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "One" });
    const first = await openPhone(server);
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "One, two" });
    server.hold(listing);
    const phone = await openPhone(server, first.cache);
    expect(phone.text()).toBe("One");
    phone.chat.draftBox.addShared("Shared");
    server.release(listing);
    await settle();
    expect(phone.text()).toBe("One, two\nShared");
    phone.chat.draftBox.leave();
    await settle();

    server.hold(listing);
    const last = await openPhone(server, phone.cache);
    last.chat.draftBox.addShared("Shared again");
    server.endDraft(uuidOf(1, 4));
    server.release(listing);
    await settle();
    expect(last.text()).toBe("Shared again");
    last.chat.draftBox.leave();
    await settle();
    expect(onServer(server)).toEqual(["Shared again"]);
  });

  it("goes after words typed here", async () => {
    const phone = await openPhone(chatServer());
    phone.type("See this:");
    phone.chat.draftBox.addShared("https://example.com");
    expect(phone.text()).toBe("See this:\nhttps://example.com");
  });
});

describe("drafts and logs", () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(
    (method) => [method, vi.fn<() => void>()] as const,
  );
  beforeEach(() => {
    for (const [method, spy] of spies) {
      vi.spyOn(console, method).mockImplementation(spy);
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it("logs nothing and rejects nothing when the store, the server and the send all fail", async () => {
    const cache = await newStore();
    const broken: CacheDb = {
      ...cache,
      saveDraft: () => Promise.reject(new Error("disk full")),
      deleteDraft: () => Promise.reject(new Error("disk full")),
      addEndedDraft: () => Promise.reject(new Error("disk full")),
      enqueueMessage: () => Promise.reject(new Error("disk full")),
    };
    const server = chatServer();
    server.refuse(saving, json(500, {}));
    const phone = await openPhone(server, broken);
    await phone.write("Secret words");
    const result = await phone.chat.send("Secret words");
    phone.drafts.remove(generalBox);
    await settle();
    expect(JSON.stringify(result)).not.toContain("Secret");
    for (const [, spy] of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});

describe("the Drafts list", () => {
  const now = Date.parse("2026-12-26T10:00:00Z");
  const row = (change: { channelId: string; parentMessageId?: string | null; text?: string }) => ({
    parentMessageId: null,
    text: "Pricing page\nlooks good",
    updatedAt: now - 5 * 60_000,
    ...change,
  });

  it("holds every box, newest first", async () => {
    const phone = await openPhone(chatServer());
    phone.type("Older");
    phone.advance(60_000);
    phone.open(partnersChannel.id).draftBox.type("Newer", []);
    phone.activity.set("background");
    expect(listed(phone)).toEqual(["Newer", "Older"]);
  });

  it("says where, when and the words, that it is a reply, and its files only while they are there", () => {
    const places = sidebarInputOf(workspaceSnapshot({ conversations: [bramDm] }));
    expect(draftRowOf(row({ channelId: general }), places, { now, fileCount: 0 })).toMatchObject({
      kind: "channel",
      title: generalChannel.name,
      note: null,
      time: "5m",
      words: "Pricing page looks good",
      files: null,
      accessibilityLabel: "Draft in general channel, Pricing page looks good, 5m",
    });
    expect(
      draftRowOf(row({ channelId: bramDm.id, parentMessageId: uuidOf(3) }), places, {
        now,
        fileCount: 2,
      }),
    ).toMatchObject({ kind: "dm", note: "In a thread", files: "2 files attached" });
  });

  it("leaves out places the person cannot write in now", () => {
    const places = sidebarInputOf(
      workspaceSnapshot({
        channels: [{ ...generalChannel }, { ...partnersChannel, isInChannel: false }],
      }),
    );
    const drafts = [general, partnersChannel.id, uuidOf(77)].map((channelId) => row({ channelId }));
    expect(sendableDrafts(drafts, places)).toEqual([drafts[0]]);
  });
});
