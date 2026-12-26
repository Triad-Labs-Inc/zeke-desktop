import { describe, expect, it } from "vitest";
import { restoreDraftPicks, toSentText } from "../src/lib/mentionPicker.ts";
import { createChannelController } from "../src/state/channelController.ts";
import { uploadPauseMillis } from "../src/state/draftBook.ts";
import { createThreadController } from "../src/state/threadController.ts";
import { switchedProblem, type WorkspaceBinding } from "../src/state/workspaceController.ts";
import { adaInAcme, chatServer, sentBody, workspaceSnapshot } from "./chatServer.ts";
import { cachedDraft, localTime, seedDraft, storedDrafts, uuidOf } from "./chatSamples.ts";
import {
  deleting,
  draftsPath,
  general,
  idOnServer,
  listed,
  listing,
  mortalStore,
  newStore,
  onServer,
  openPhone,
  saving,
  sending,
} from "./draftPhone.ts";
import { acmeWorkspace, ada, bram, designWorkspace, json, settle } from "./fakes.ts";
import { designChannel, generalChannel } from "./shellSamples.ts";

/** What can happen to a draft while something else is on its way: no words are lost, none come back. */

const inDesign: WorkspaceBinding = { ...adaInAcme, workspaceId: designWorkspace.id };
const asBram: WorkspaceBinding = { ...adaInAcme, accountId: bram.id, token: "bram-token" };

/** Opens `there` and then Acme again, as Ada. */
const thereAndBack = (phone: Awaited<ReturnType<typeof openPhone>>, there = inDesign) => {
  phone.hub.bind(there);
  phone.hub.bind(adaInAcme);
  phone.hub.setStatus("offline");
  phone.hub.setStatus("connected");
};

describe("drafts across a switch", () => {
  it.each([
    ["workspace", inDesign],
    ["account", asBram],
  ])(
    "saves newer words after an older save still on its way, across a switch of %s",
    async (_name, there) => {
      const server = chatServer();
      const phone = await openPhone(server);
      server.hold(saving);
      phone.type("Old words");
      phone.chat.draftBox.leave();
      await settle();
      thereAndBack(phone, there);
      await settle();
      const chat = phone.open();
      expect(chat.draftBox.getSnapshot().text).toBe("Old words");
      chat.draftBox.type("Newer words", []);
      chat.draftBox.leave();
      await settle();
      expect(phone.asked(saving)).toHaveLength(1);
      server.release(saving);
      await settle();
      expect(onServer(server)).toEqual(["Newer words"]);
      expect(chat.draftBox.getSnapshot().text).toBe("Newer words");
      expect(await phone.stored()).toBe("Newer words");
    },
  );

  it("puts newer words back over an older save that arrives after its time was up", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("One");
    const id = idOnServer(server);
    server.refuse(saving, json(503, {}));
    await phone.write("One, two");
    server.allow(saving);
    await phone.write("One, two, three");
    phone.chat.draftBox.leave();
    await phone.elsewhere(id, "One, two");
    expect(phone.text()).toBe("One, two, three");
    expect(onServer(server)).toEqual(["One, two, three"]);
  });

  it("shows the last words on a switch there and back, however slow the store", async () => {
    const server = chatServer();
    const store = await mortalStore();
    const phone = await openPhone(server, store.cache);
    await phone.write("Old");
    store.hold();
    phone.type("New");
    thereAndBack(phone);
    expect(phone.text()).toBe("New");
    store.release();
    await settle();
    expect(phone.text()).toBe("New");
    expect(onServer(server)).toEqual(["New"]);

    // The store itself answers behind the writes that wait.
    store.hold();
    phone.type("Newest");
    phone.activity.set("background");
    const reading = storedDrafts(store.cache, ada.id, acmeWorkspace.id);
    store.release();
    expect(await reading).toMatchObject([{ text: "Newest" }]);
  });

  it("keeps words typed while a message is put in line, whenever the workspace changes then", async () => {
    for (let steps = 0; steps < 30; steps += 1) {
      const server = chatServer();
      const store = await mortalStore();
      const phone = await openPhone(server, store.cache);
      await phone.write("First");
      const sent = phone.send();
      for (let step = 0; step < steps; step += 1) {
        await Promise.resolve();
      }
      phone.type("First, and more");
      phone.hub.bind(inDesign);
      const { ok } = await sent;
      await settle();
      expect(await phone.stored()).toBe("First, and more");
      phone.hub.bind(adaInAcme);
      await settle();
      expect(listed(phone)).toEqual(["First, and more"]);
      expect(server.listOf(general).map(({ text }) => text)).toEqual(ok ? ["First"] : []);
      expect(onServer(server)).toEqual(["First, and more"]);
      const again = await openPhone(server, await store.reopen());
      expect(listed(again)).toEqual(["First, and more"]);
    }
  });

  it("sends nothing from a closed chat or thread under the account open now", async () => {
    const server = chatServer();
    const parent = server.add(general, { text: "Plan?" });
    const phone = await openPhone(server);
    const thread = createThreadController(phone.services, general, parent.id);
    thread.start();
    await settle();
    phone.hub.bind(asBram);
    await settle();
    const refused = { ok: false, problem: switchedProblem };
    expect(await phone.chat.send("From Ada")).toEqual(refused);
    expect(await thread.reply("From Ada", false)).toEqual(refused);
    await settle();
    expect(phone.asked(sending)).toEqual([]);
    expect(await phone.cache.listQueuedMessages(bram.id)).toEqual([]);
  });

  it("reads the list when the next room connects, not only when this one does again", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.hub.bind(inDesign);
    phone.hub.bind(adaInAcme);
    await settle();
    // Written elsewhere while this phone's new room was still connecting: no notice of it.
    server.saveDraft({ id: uuidOf(3, 4), channelId: general, text: "Missed" });
    phone.hub.setStatus("connected");
    await settle();
    expect(listed(phone)).toEqual(["Missed"]);
  });
});

describe("drafts and an app that dies", () => {
  it("keeps the draft when its message could not be put in line, at whatever step the app dies", async () => {
    for (let steps = 0; steps < 12; steps += 1) {
      const server = chatServer();
      const store = await mortalStore();
      const failing = {
        ...store.cache,
        enqueueMessage: () => Promise.reject(new Error("disk full")),
      };
      const phone = await openPhone(server, failing);
      await phone.write("Important");
      const sent = phone.send();
      for (let step = 0; step < steps; step += 1) {
        await Promise.resolve();
      }
      store.die();
      void sent;
      await settle();
      const again = await openPhone(server, await store.reopen());
      expect(listed(again)).toEqual(["Important"]);
      expect(onServer(server)).toEqual(["Important"]);
    }
  });

  it("has a sent message's words once, at whatever step the app dies", async () => {
    for (let steps = 0; steps < 40; steps += 1) {
      const server = chatServer();
      const store = await mortalStore();
      const phone = await openPhone(server, store.cache);
      await phone.write("Once");
      server.hold(sending);
      void phone.send();
      for (let step = 0; step < steps; step += 1) {
        await Promise.resolve();
      }
      store.die();
      await settle();
      server.release(sending);
      await settle();
      const again = await openPhone(server, await store.reopen());
      const words = [...server.listOf(general).map(({ text }) => String(text)), ...listed(again)];
      expect(words).toEqual(["Once"]);
      expect(onServer(server)).toEqual(listed(again));
    }
  });

  it("saves nothing the store did not note first, and then names it with the send", async () => {
    const server = chatServer();
    const store = await mortalStore();
    let isFull = true;
    const phone = await openPhone(server, {
      ...store.cache,
      writeDrafts: (...change) =>
        isFull ? Promise.reject(new Error("disk full")) : store.cache.writeDrafts(...change),
    });
    await phone.write("Hello");
    expect(phone.asked(saving)).toEqual([]);
    expect(phone.text()).toBe("Hello");
    isFull = false;
    await phone.write("Hello you");
    expect(onServer(server)).toEqual(["Hello you"]);
    expect(await phone.stored()).toBe("Hello you");
    const id = idOnServer(server);
    await phone.send();
    await settle();
    expect(sentBody(phone.asked(sending)[0]?.body)).toMatchObject({ draftId: id });
    expect(onServer(server)).toEqual([]);
  });

  it("writes to the store again by itself after a write that failed", async () => {
    const store = await mortalStore();
    let isFull = true;
    const phone = await openPhone(chatServer(), {
      ...store.cache,
      writeDrafts: (...change) =>
        isFull ? Promise.reject(new Error("disk full")) : store.cache.writeDrafts(...change),
    });
    await phone.write("Hello");
    expect(await phone.stored()).toBeUndefined();
    isFull = false;
    phone.timers.pass(60_000);
    await settle();
    expect(await phone.stored()).toBe("Hello");
  });

  it("adds text shared offline to the computer's draft, also after a restart", async () => {
    const server = chatServer();
    server.setOffline(true);
    const cache = await newStore();
    const phone = await openPhone(server, cache);
    phone.chat.draftBox.addShared("https://example.com");
    phone.chat.draftBox.leave();
    await settle();
    server.setOffline(false);
    server.saveDraft({ id: uuidOf(3, 4), channelId: general, text: "From the computer" });
    const again = await openPhone(server, cache);
    expect(again.text()).toBe("From the computer\nhttps://example.com");
    expect(onServer(server)).toEqual(["From the computer\nhttps://example.com"]);
  });
});

describe("drafts and what the person saw", () => {
  it.each([
    ["another draft", uuidOf(9, 4)],
    ["newer words of the same draft", uuidOf(1, 4)],
  ])("sends what was confirmed, and keeps %s that came meanwhile", async (_name, id) => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "@channel Lunch" });
    const phone = await openPhone(server);
    // The question about @channel is open: this is what it asks about.
    const written = phone.chat.draftBox.getSnapshot();
    await phone.elsewhere(id, "Something else");
    expect((await phone.chat.send("<!channel> Lunch", [], written)).ok).toBe(true);
    await settle();
    expect(phone.asked(sending).map(({ body }) => sentBody(body))).toMatchObject([
      { text: "<!channel> Lunch" },
    ]);
    expect(phone.text()).toBe("Something else");
    expect(onServer(server)).toEqual(["Something else"]);
    expect(await phone.stored()).toBe("Something else");
  });

  it.each([
    ["another draft", uuidOf(9, 4)],
    ["newer words of the same draft", uuidOf(1, 4)],
  ])("deletes the row that was shown, never %s that came meanwhile", async (_name, id) => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "Shown" });
    const phone = await openPhone(server);
    const [row] = phone.drafts.getSnapshot().drafts;
    await phone.elsewhere(id, "Not shown yet");
    if (row !== undefined) {
      phone.drafts.remove(row);
    }
    await settle();
    expect(listed(phone)).toEqual(["Not shown yet"]);
    expect(onServer(server)).toEqual(["Not shown yet"]);
  });

  it("does not fill a box the person just emptied, until they leave it", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.chat.draftBox.focus();
    await phone.write("Hm");
    await phone.write("");
    await phone.elsewhere(uuidOf(9, 4), "Theirs");
    expect(phone.text()).toBe("");
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe("Theirs");
  });

  it("minds the cursor in one opening of a box though another opening closes", async () => {
    const server = chatServer();
    server.saveDraft({ id: uuidOf(1, 4), channelId: general, text: "Mine" });
    const phone = await openPhone(server);
    const over = createChannelController(phone.services, general);
    over.start();
    await settle();
    phone.chat.draftBox.focus();
    over.draftBox.focus();
    over.draftBox.leave();
    await phone.elsewhere(uuidOf(1, 4), "Changed");
    expect(phone.text()).toBe("Mine");
    phone.chat.draftBox.leave();
    await settle();
    expect(phone.text()).toBe("Changed");
  });

  it("lets a draft from elsewhere into a box that holds only spaces", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    phone.type("   ");
    phone.chat.draftBox.leave();
    await phone.elsewhere(uuidOf(9, 4), "Theirs");
    expect(phone.text()).toBe("Theirs");
    expect(listed(phone)).toEqual(["Theirs"]);
  });

  it("mentions the names an older app left in a draft, and nobody typed by hand since", async () => {
    const cache = await newStore();
    const older = cachedDraft("Hey @Lin", { channelId: general, picked: null });
    await seedDraft(cache, ada.id, acmeWorkspace.id, older);
    const phone = await openPhone(chatServer(), cache);
    const people = [
      { userId: "S1", name: "Lin" },
      { userId: bram.id, name: "Bram" },
    ];
    phone.type("Hey @Lin and @Bram");
    const { restored, text, picked } = phone.chat.draftBox.getSnapshot();
    const sent = toSentText(text, restoreDraftPicks(restored, text, picked, people), true);
    expect(sent).toBe("Hey <@S1> and @Bram");
  });
});

describe("drafts and an unclear server", () => {
  it.each([429, 500, 418])(
    "keeps a deletion the server answered %i, and tries again",
    async (status) => {
      const server = chatServer();
      const phone = await openPhone(server);
      await phone.write("Delete me");
      server.refuse(deleting, json(status, {}));
      phone.removeRow();
      await settle();
      expect(onServer(server)).toEqual(["Delete me"]);
      expect((await phone.cache.loadDrafts(ada.id, acmeWorkspace.id)).ended).toHaveLength(1);
      server.allow(deleting);
      phone.timers.pass(60_000);
      await settle();
      expect(onServer(server)).toEqual([]);
      expect((await phone.cache.loadDrafts(ada.id, acmeWorkspace.id)).ended).toEqual([]);
    },
  );

  it("has a message wait for a delete under way in its box, and for one that waits", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("First thought");
    server.hold(deleting);
    await phone.write("");
    phone.type("Second thought");
    await phone.send();
    await settle();
    expect(phone.asked(deleting)).toHaveLength(1);
    expect(phone.asked(sending)).toEqual([]);
    server.release(deleting);
    await settle();
    const order = phone.requests
      .map(({ method, url }) => `${method} ${new URL(url).pathname}`)
      .filter((each) => each.startsWith(deleting) || each.startsWith(sending));
    expect(order.map((each) => each.split(" ")[0])).toEqual(["DELETE", "POST"]);
    expect(onServer(server)).toEqual([]);
  });

  it("heeds the newest of two notices heard during a save, in whatever order", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Mine");
    const id = idOnServer(server);
    server.holdAnswer(saving);
    phone.type("Mine, longer");
    phone.chat.draftBox.leave();
    await settle();
    const own = server.liveDrafts()[0]?.updatedAt ?? "";
    const later = server.saveDraft({ id, channelId: general, text: "Theirs" })?.updatedAt ?? "";
    for (const updatedAt of [later, own]) {
      phone.hub.emit({ _tag: "MessageDraftChanged", draftId: id, updatedAt });
    }
    server.releaseAnswer(saving);
    await settle();
    expect(phone.text()).toBe("Theirs");
  });

  it("reads what it heard of during a save that failed", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    await phone.write("Mine");
    const id = idOnServer(server);
    server.hold(saving);
    phone.type("Mine, longer");
    phone.chat.draftBox.leave();
    await settle();
    server.endDraft(id);
    server.saveDraft({ id: uuidOf(9, 4), channelId: general, text: "Theirs" });
    phone.hub.emit({ _tag: "MessageDraftChanged", draftId: id, updatedAt: localTime(15) });
    server.refuse(saving, json(503, {}));
    server.release(saving);
    await settle();
    const asked = phone.asked(listing).length;
    server.allow(saving);
    phone.timers.pass(60_000);
    await settle();
    expect(phone.asked(listing).length).toBeGreaterThan(asked);
  });

  it("saves a draft the server had no room for, once a send made room", async () => {
    const server = chatServer();
    const phone = await openPhone(
      server,
      undefined,
      workspaceSnapshot({ channels: [{ ...generalChannel }, { ...designChannel }] }),
    );
    await phone.write("Will be sent");
    const inOther = `PUT /api/workspaces/${acmeWorkspace.id}/channels/${designChannel.id}/drafts/`;
    server.refuse(inOther, json(409, { _tag: "MessageDraftLimitReached", message: "Full." }));
    const other = phone.open(designChannel.id);
    await settle();
    other.draftBox.type("No room", []);
    other.draftBox.leave();
    await settle();
    expect(phone.drafts.getSnapshot().problem).not.toBeNull();
    server.allow(inOther);
    await phone.send();
    await settle();
    expect(onServer(server)).toEqual(["No room"]);
    expect(phone.drafts.getSnapshot().problem).toBeNull();
  });

  it("waits a pause between two tries while the server cannot answer", async () => {
    const server = chatServer();
    const phone = await openPhone(server);
    server.refuse(`GET ${draftsPath}`, json(503, {}));
    phone.hub.emit({ _tag: "ChannelsChanged" });
    await settle();
    const asked = phone.asked(listing).length;
    phone.timers.pass(uploadPauseMillis);
    await settle();
    expect(phone.asked(listing)).toHaveLength(asked);
  });
});
