import { describe, expect, it } from "vitest";
import type { WorkspaceBinding } from "../src/state/workspaceController.ts";
import { uploadPauseMillis } from "../src/state/draftBook.ts";
import { readAgainMillis } from "../src/state/readStored.ts";
import {
  adaInAcme,
  type ChatServer,
  chatServer,
  sentBody,
  workspaceSnapshot,
} from "./chatServer.ts";
import { cachedDraft, seedDraft, uuidOf } from "./chatSamples.ts";
import {
  deleting,
  general,
  idOnServer,
  listed,
  listing,
  mortalStore,
  newStore,
  onServer,
  openPhone,
  type Phone,
  saving,
  sending,
} from "./draftPhone.ts";
import { acmeWorkspace, ada, designWorkspace, json, settle } from "./fakes.ts";
import { designChannel, generalChannel } from "./shellSamples.ts";

/** What the phone's store, the server and other devices do at bad moments: the words stay, once. */

const inDesign: WorkspaceBinding = { ...adaInAcme, workspaceId: designWorkspace.id };
const diskFull = () => Promise.reject(new Error("disk full"));
const savingInDesign = `PUT /api/workspaces/${acmeWorkspace.id}/channels/${designChannel.id}/drafts/`;

/** A phone in Acme with two channels. */
const withTwoChannels = async (server: ChatServer) => {
  const channels = [{ ...generalChannel }, { ...designChannel }];
  const phone = await openPhone(server, undefined, workspaceSnapshot({ channels }));
  const other = phone.open(designChannel.id);
  await settle();
  return { phone, other };
};

/** The requests about drafts and messages since `before`, by method. */
const methodsSince = (phone: Phone, before: number) =>
  phone.requests
    .slice(before)
    .filter(({ method, url }) => url.includes("/drafts") || method === "POST")
    .map(({ method }) => method);

describe("the phone's store", () => {
  it("counts as read only once it was: nothing is typed over or saved before", async () => {
    const server = chatServer();
    const cache = await newStore();
    await seedDraft(cache, ada.id, acmeWorkspace.id, cachedDraft("Kept", { channelId: general }));
    let isBroken = true;
    const phone = await openPhone(server, {
      ...cache,
      loadDrafts: (...of) => (isBroken ? diskFull() : cache.loadDrafts(...of)),
    });
    expect(phone.chat.draftBox.getSnapshot().ready).toBe(false);
    phone.type("Typed too soon");
    phone.timers.pass(readAgainMillis);
    await settle();
    expect(phone.chat.draftBox.getSnapshot().ready).toBe(false);
    expect(phone.asked(saving)).toEqual([]);
    isBroken = false;
    phone.timers.pass(readAgainMillis);
    await settle();
    expect(phone.chat.draftBox.getSnapshot()).toMatchObject({ ready: true, text: "Kept" });
    expect(onServer(server)).toEqual(["Kept"]);
  });

  it("has the messages in line go once it can be read, and drafts of their box after them", async () => {
    const server = chatServer();
    const cache = await newStore();
    const first = await openPhone(server, cache);
    server.setOffline(true);
    first.hub.setStatus("offline");
    first.type("First");
    await first.send();
    first.type("Second");
    first.chat.draftBox.leave();
    await settle();
    server.setOffline(false);
    let isBroken = true;
    const phone = await openPhone(server, {
      ...cache,
      listQueuedMessages: (...of) => (isBroken ? diskFull() : cache.listQueuedMessages(...of)),
    });
    expect(phone.queue.getSnapshot().entries).toEqual([]);
    expect(phone.asked(saving)).toEqual([]);
    isBroken = false;
    phone.timers.pass(readAgainMillis);
    await settle();
    expect(server.listOf(general).map(({ text }) => text)).toEqual(["First"]);
    expect(onServer(server)).toEqual(["Second"]);
  });

  it("keeps a message on screen, and unsent, that it could not forget", async () => {
    const server = chatServer();
    const cache = await newStore();
    let isBroken = true;
    const phone = await openPhone(server, {
      ...cache,
      discardQueuedMessage: (...of) => (isBroken ? diskFull() : cache.discardQueuedMessage(...of)),
    });
    await phone.write("Not that");
    server.setOffline(true);
    phone.hub.setStatus("offline");
    await phone.send();
    await settle();
    const id = phone.queue.getSnapshot().entries[0]?.clientMessageId ?? "";
    await phone.chat.discardUnsent(id);
    expect(phone.queue.getSnapshot().entries).toMatchObject([
      { status: "failed", error: "Couldn't discard this message. Try again." },
    ]);
    server.setOffline(false);
    phone.hub.setStatus("connected");
    await settle();
    expect(server.listOf(general)).toEqual([]);

    // What was typed since is saved only after the server knows that draft is over.
    phone.hub.setStatus("offline");
    phone.type("Rather this");
    isBroken = false;
    const before = phone.requests.length;
    await phone.chat.discardUnsent(id);
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.queue.getSnapshot().entries).toEqual([]);
    expect(methodsSince(phone, before)).toEqual(["DELETE", "PUT"]);
    expect(onServer(server)).toEqual(["Rather this"]);
  });
});

describe("text shared into a draft", () => {
  const url = "https://example.com";

  /** A phone that shows "Plan" from the computer, with `url` shared after it, and no save taken yet. */
  const withShare = async (server: ChatServer) => {
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "Plan" });
    const cache = await newStore();
    const phone = await openPhone(server, cache);
    server.refuse(saving, json(503, {}));
    phone.chat.draftBox.addShared(url);
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe(`Plan\n${url}`);
    return { phone, cache };
  };

  it("is joined once to newer words, however often the list is read before a save is taken", async () => {
    const server = chatServer();
    const { phone, cache } = await withShare(server);
    await phone.elsewhere(uuidOf(1, 4), "Plan B");
    expect(phone.text()).toBe(`Plan B\n${url}`);
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "Plan C" });
    const again = await openPhone(server, cache);
    expect(again.text()).toBe(`Plan C\n${url}`);
    // Taken, but the answer was lost.
    await again.elsewhere(uuidOf(1, 4), `Plan C\n${url}`);
    expect(again.text()).toBe(`Plan C\n${url}`);
    server.allow(saving);
    await again.elsewhere(uuidOf(1, 4), "Plan D");
    expect(again.text()).toBe("Plan D");
  });

  it("is not joined again when it was saved, unanswered, and the computer wrote on after it", async () => {
    const server = chatServer();
    const { phone } = await withShare(server);
    const text = `Plan\n${url} is the one`;
    await phone.elsewhere(uuidOf(1, 4), text);
    expect(phone.text()).toBe(text);
  });

  it.each(["told", "not told"])(
    "stays alone when its draft is sent elsewhere, %s of it",
    async (how) => {
      const server = chatServer();
      const { phone } = await withShare(server);
      if (how === "told") {
        await phone.elsewhere(uuidOf(1, 4), null);
      } else {
        server.endDraft(uuidOf(1, 4));
      }
      server.allow(saving);
      phone.hub.setStatus("offline");
      phone.hub.setStatus("connected");
      await settle();
      expect(phone.text()).toBe(url);
      expect(onServer(server)).toEqual([url]);
      expect(idOnServer(server)).not.toBe(uuidOf(1, 4));
    },
  );

  it("does not go out again with words sent elsewhere that only the cursor keeps on screen", async () => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "Sent there" });
    const phone = await openPhone(server);
    phone.chat.draftBox.focus();
    await phone.elsewhere(uuidOf(1, 4), null);
    phone.chat.draftBox.addShared(url);
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe(url);
    expect(onServer(server)).toEqual([url]);
  });
});

describe("a draft that ends elsewhere", () => {
  it.each([true, false])(
    "is gone though its save was on its way, unless more was typed (%s)",
    async (isTypedOn) => {
      const server = chatServer();
      const phone = await openPhone(server);
      phone.chat.draftBox.focus();
      server.holdAnswer(saving);
      await phone.write("Lunch?");
      await phone.elsewhere(idOnServer(server), null);
      if (isTypedOn) {
        phone.type("Lunch? At noon");
      }
      server.releaseAnswer(saving);
      await settle();
      phone.chat.draftBox.leave();
      await settle();
      expect(phone.text()).toBe(isTypedOn ? "Lunch? At noon" : "");
      expect(onServer(server)).toEqual(isTypedOn ? ["Lunch? At noon"] : []);
    },
  );

  it("gives its box to the one begun there since, though it was changed here offline", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Lunch?");
    const id = idOnServer(server);
    phone.hub.setStatus("offline");
    server.setOffline(true);
    phone.type("Lunch? At noon");
    phone.chat.draftBox.leave();
    await settle();
    server.endDraft(id);
    server.saveDraft({ id: uuidOf(9, 4), channelId: general, text: "Newer" });
    server.setOffline(false);
    phone.hub.setStatus("connected");
    await settle();
    expect(phone.text()).toBe("Newer");
    expect(onServer(server)).toEqual(["Newer"]);
  });

  it.each([false, true])(
    "leaves the box with the person, offline and in the store too, unless they typed on (%s)",
    async (isTypedOn) => {
      const server = chatServer();
      const cache = await newStore();
      const phone = await openPhone(server, cache);
      await phone.write("Sent there");
      phone.chat.draftBox.leave();
      phone.chat.draftBox.focus();
      await phone.elsewhere(idOnServer(server), null);
      expect(phone.text()).toBe("Sent there");
      expect(await phone.stored()).toBeUndefined();
      phone.hub.setStatus("offline");
      server.setOffline(true);
      if (isTypedOn) {
        phone.type("Sent there, and more");
      }
      phone.chat.draftBox.leave();
      await settle();
      const kept = isTypedOn ? "Sent there, and more" : "";
      expect(phone.text()).toBe(kept);
      expect((await openPhone(server, cache)).text()).toBe(kept);
    },
  );

  it.each([true, false])(
    "can still be sent from the box it stands in, and is kept if that fails (%s)",
    async (isSent) => {
      const server = chatServer();
      const cache = await newStore();
      const phone = await openPhone(
        server,
        isSent ? cache : { ...cache, enqueueMessage: diskFull },
      );
      await phone.write("Twice then");
      await phone.elsewhere(idOnServer(server), null);
      expect((await phone.send()).ok).toBe(isSent);
      phone.chat.draftBox.leave();
      await settle();
      expect(phone.text()).toBe(isSent ? "" : "Twice then");
      expect(server.listOf(general)).toHaveLength(isSent ? 1 : 0);
      expect(onServer(server)).toEqual(isSent ? [] : ["Twice then"]);
    },
  );

  it("makes room for one the server had none for", async () => {
    const server = chatServer();
    const { phone, other } = await withTwoChannels(server);
    await phone.write("Sent from the computer");
    server.refuse(
      savingInDesign,
      json(409, { _tag: "MessageDraftLimitReached", message: "Full." }),
    );
    other.draftBox.type("No room", []);
    other.draftBox.leave();
    await settle();
    expect(phone.drafts.getSnapshot().problem).not.toBeNull();
    server.allow(savingInDesign);
    await phone.elsewhere(idOnServer(server), null);
    expect(onServer(server)).toEqual(["No room"]);
    expect(phone.drafts.getSnapshot().problem).toBeNull();
  });
});

describe("a box in use", () => {
  it("saves the person picked here over the same words with another person", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Ask @Sam");
    const id = idOnServer(server);
    server.refuse(saving, json(503, {}));
    const here = [{ userId: "sam-here", name: "Sam" }];
    phone.chat.draftBox.type("Ask @Sam", here);
    phone.chat.draftBox.leave();
    await settle();
    const there = [{ userId: "sam-there", name: "Sam" }];
    server.saveDraft({ id, channelId: general, text: "Ask @Sam", picked: there });
    server.allow(saving);
    phone.hub.emit({ _tag: "ChannelsChanged" });
    await settle();
    expect(phone.chat.draftBox.getSnapshot().picked).toEqual(here);
    expect(server.liveDrafts()[0]?.picked).toEqual(here);
  });

  it("takes over another draft once it is left empty, though its own words were not saved yet", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.chat.draftBox.focus();
    phone.type("Hm");
    await phone.elsewhere(uuidOf(9, 4), "Theirs");
    expect(phone.text()).toBe("Hm");
    phone.type("");
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe("Theirs");
    expect(onServer(server)).toEqual(["Theirs"]);
  });

  it("keeps the same short word typed again while the first is put in line", async () => {
    const server = chatServer();
    const store = await mortalStore();
    const phone = await openPhone(server, store.cache);
    await phone.write("ok");
    store.hold();
    const sent = phone.send();
    phone.type("");
    phone.type("ok");
    store.release();
    expect((await sent).ok).toBe(true);
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe("ok");
    expect(server.listOf(general).map(({ text }) => text)).toEqual(["ok"]);
    expect(onServer(server)).toEqual(["ok"]);
  });

  it.each(["", "Something else"])(
    "keeps what it holds (%j) when the message before could not be put in line",
    async (now) => {
      const server = chatServer();
      const cache = await newStore();
      const phone = await openPhone(server, { ...cache, enqueueMessage: diskFull });
      await phone.write("Hello");
      const sent = phone.send();
      phone.type(now);
      expect((await sent).ok).toBe(false);
      phone.chat.draftBox.leave();
      await settle();
      expect(phone.text()).toBe(now);
      expect(onServer(server)).toEqual(now === "" ? [] : [now]);
      expect(await phone.stored()).toBe(now === "" ? undefined : now);
    },
  );
});

describe("the order of requests", () => {
  it("sends a message again that failed after the connection came back", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.hold(sending);
    phone.type("Once");
    await phone.send();
    await settle();
    phone.hub.setStatus("reconnecting");
    phone.hub.setStatus("connected");
    server.loseNextSendAnswer();
    server.release(sending);
    await settle();
    expect(phone.asked(sending)).toHaveLength(2);
    expect(server.listOf(general).map(({ text }) => text)).toEqual(["Once"]);
    expect(phone.queue.getSnapshot().entries).toEqual([]);
  });

  it("reads the list before it saves, once the app is back in front", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    phone.activity.set("background");
    await settle();
    server.endDraft(idOnServer(server));
    const before = phone.requests.length;
    phone.activity.set("active");
    phone.type("Hello again");
    phone.chat.draftBox.leave();
    await settle();
    expect(methodsSince(phone, before)[0]).toBe("GET");
  });

  it("saves the other boxes though one box's save fails", async () => {
    const server = chatServer();
    const { phone, other } = await withTwoChannels(server);
    server.refuse(saving, json(503, {}));
    phone.type("Fails");
    other.draftBox.type("Goes", []);
    phone.chat.draftBox.leave();
    other.draftBox.leave();
    await settle();
    expect(onServer(server)).toEqual(["Goes"]);
    server.allow(saving);
    phone.timers.pass(60_000);
    await settle();
    expect(onServer(server).toSorted()).toEqual(["Fails", "Goes"]);
  });

  it("lets a save that waited for something else wait for the pause in typing too", async () => {
    const server = chatServer();
    const store = await mortalStore();
    const phone = await openPhone(server, store.cache);
    store.hold();
    phone.type("One");
    phone.chat.draftBox.leave();
    await settle();
    phone.type("One, t");
    store.release();
    await settle();
    expect(phone.asked(saving)).toEqual([]);
    phone.type("One, two");
    phone.timers.pass(uploadPauseMillis);
    await settle();
    expect(phone.asked(saving).map(({ body }) => sentBody(body))).toEqual([{ text: "One, two" }]);
  });
});

describe("another workspace", () => {
  it("gets the messages in line there once it connects, though the one before was connected", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.refuse(sending, json(503, {}));
    phone.type("Waits");
    await phone.send();
    await settle();
    phone.hub.bind(inDesign);
    phone.hub.bind(adaInAcme);
    await settle();
    expect(server.listOf(general)).toEqual([]);
    server.allow(sending);
    phone.hub.setStatus("connected");
    await settle();
    expect(server.listOf(general).map(({ text }) => text)).toEqual(["Waits"]);
  });

  it("sends the last keys of the one it leaves, but no draft before the message of its box", async () => {
    const server = chatServer();
    const { phone, other } = await withTwoChannels(server);
    server.refuse(sending, json(503, {}));
    phone.type("Waits");
    await phone.send();
    await settle();
    phone.type("After it");
    other.draftBox.type("Last keys", []);
    phone.hub.bind(inDesign);
    await settle();
    expect(onServer(server)).toEqual(["Last keys"]);
    server.allow(sending);
    phone.hub.bind(adaInAcme);
    await settle();
    expect(onServer(server).toSorted()).toEqual(["After it", "Last keys"]);
  });

  it("lets go of what a closed one held in memory, and of the app, when the session ends", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Hello");
    phone.hub.bind(null);
    await settle();
    // Only the store has it now.
    const [kept] = (await phone.cache.loadDrafts(ada.id, acmeWorkspace.id)).drafts;
    await seedDraft(phone.cache, ada.id, acmeWorkspace.id, {
      ...(kept ?? cachedDraft("", { channelId: general })),
      text: "Hello from the store",
      isChanged: true,
    });
    phone.hub.bind(adaInAcme);
    await settle();
    expect(listed(phone)).toEqual(["Hello from the store"]);

    phone.type("Last words");
    phone.drafts.stop();
    await settle();
    const asked = phone.asked(listing).length + phone.asked(deleting).length;
    phone.activity.set("background");
    phone.activity.set("active");
    phone.hub.setStatus("connected");
    phone.timers.pass(60_000);
    await settle();
    expect(phone.asked(listing).length + phone.asked(deleting).length).toBe(asked);
    expect(listed(phone)).toEqual([]);
  });
});
