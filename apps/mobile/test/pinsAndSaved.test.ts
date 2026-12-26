import { pinLimitRefusal } from "@zeke/shared/pinRules";
import { savedItemNotFoundRefusal } from "@zeke/shared/savedItemRules";
import { describe, expect, it } from "vitest";
import { metaKeys } from "../src/lib/cacheDb.ts";
import { readSavedItem, type SavedItem } from "../src/lib/wire.ts";
import { createChannelController } from "../src/state/channelController.ts";
import { createInboxController } from "../src/state/inboxController.ts";
import { createPinsController } from "../src/state/pinsController.ts";
import { createSavedItemsController } from "../src/state/savedItemsController.ts";
import { createThreadController } from "../src/state/threadController.ts";
import { adaInAcme, type ChatServer, chatServer, chatSetup, generalPath } from "./chatServer.ts";
import { localTime, uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  ada,
  designWorkspace,
  json,
  type RecordedRequest,
  settle,
} from "./fakes.ts";
import { pinnedItemBody, savedItemBody } from "./pinsAndSavedSamples.ts";
import { generalChannel, partnersChannel } from "./shellSamples.ts";

const general = generalChannel.id;
const workspacePath = `/api/workspaces/${acmeWorkspace.id}`;

/**
 * The pin and saved message routes beside the chat server's: a pin
 * stamps its message's change, as the server does; a save does not.
 */
const markServer = (server: ChatServer) => {
  let change = 1000;
  const pins: Array<Record<string, unknown>> = [];
  const saved = new Map<string, Record<string, unknown>>();
  const inProgress = () =>
    [...saved.values()].filter((item) => item["status"] === "in_progress").length;
  const state = { pinLimitReached: false, pinPageSize: 100 };
  const refusing = new Map<string, Response>();

  const answer = (request: RecordedRequest): Response | undefined => {
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname}`;
    const refusal = [...refusing.entries()].find(([prefix]) => key.startsWith(prefix));
    if (refusal !== undefined) {
      return refusal[1].clone();
    }
    const path = url.pathname.slice(workspacePath.length);
    if (!url.pathname.startsWith(workspacePath)) {
      return undefined;
    }
    const pinsList = /^\/channels\/([^/]+)\/pins$/.exec(path);
    if (pinsList !== null && request.method === "GET") {
      const cursor = url.searchParams.get("cursor");
      const start = cursor === null ? 0 : Number(cursor);
      const page = pins.slice(start, start + state.pinPageSize);
      const next =
        start + state.pinPageSize < pins.length ? String(start + state.pinPageSize) : null;
      return json(200, {
        _tag: "PinnedMessagesList",
        items: page,
        totalCount: pins.length,
        nextCursor: next,
      });
    }
    const mark = /^\/channels\/([^/]+)\/messages\/([^/]+)\/(pin|save)$/.exec(path);
    if (mark !== null) {
      const [, channelId = "", messageId = "", what] = mark;
      const message = server.find(channelId, messageId);
      if (message === undefined) {
        return json(404, { _tag: "MessageNotFound", message: "Not found." });
      }
      if (what === "pin") {
        if (request.method === "PUT" && state.pinLimitReached) {
          return json(409, { _tag: "PinLimitReached", message: pinLimitRefusal });
        }
        const pin =
          request.method === "PUT"
            ? { pinnedByUserId: ada.id, pinnedByName: "Ada", pinnedAt: localTime(12) }
            : null;
        server.touch(channelId, message, { pinned: pin });
        const at = pins.findIndex(({ id }) => id === messageId);
        if (pin === null && at !== -1) {
          pins.splice(at, 1);
        } else if (pin !== null && at === -1) {
          pins.unshift(pinnedItemBody(message.sequence, { id: messageId }));
        }
        return json(200, {
          _tag: "PinMessageResult",
          pinned: pin !== null,
          pinnedCount: pins.length,
          pin,
        });
      }
      // A save takes no change: only a page read again says it.
      const list = server.listOf(channelId);
      const index = list.findIndex(({ id }) => id === messageId);
      if (request.method === "PUT") {
        list[index] = { ...message, isSaved: true };
        const body: unknown = JSON.parse(request.body ?? "{}");
        const remindAt =
          typeof body === "object" && body !== null && "remindAt" in body ? body.remindAt : null;
        const item = savedItemBody(message.sequence, { messageId, remindAt });
        saved.set(item.id, item);
        return json(200, item);
      }
      const { isSaved: _isSaved, ...unsaved } = message;
      list[index] = { ...unsaved, id: message.id, sequence: message.sequence };
      for (const [id, item] of saved) {
        if (item["messageId"] === messageId) {
          saved.delete(id);
        }
      }
      return json(200, {
        _tag: "SavedItemsDueCount",
        dueCount: 0,
        inProgressCount: inProgress(),
      });
    }
    if (path === "/saved/due-count") {
      return json(200, {
        _tag: "SavedItemsDueCount",
        dueCount: 0,
        inProgressCount: inProgress(),
      });
    }
    if (path === "/inbox") {
      const items = [...saved.values()]
        .filter((item) => item["status"] === "in_progress" && item["remindedAt"] !== null)
        .map(({ id, remindedAt, text, messageCreatedAt, ...message }) => ({
          ...message,
          _tag: "InboxSavedReminder",
          itemKey: `saved_reminder:${String(message["messageId"])}`,
          activityAt: remindedAt,
          isUnread: true,
          savedItemId: id,
          excerpt: text,
          excerptCut: false,
          createdAt: messageCreatedAt,
        }));
      return json(200, {
        _tag: "InboxPage",
        items,
        hasMore: false,
        nextBefore: null,
        unreadCount: items.length,
      });
    }
    if (path === "/saved" && request.method === "GET") {
      const status = url.searchParams.get("status") ?? "in_progress";
      const remindersOnly = url.searchParams.get("remindersOnly") === "1";
      const limit = Number(url.searchParams.get("limit") ?? 30);
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      const all = [...saved.values()].filter(
        (item) => item["status"] === status && (!remindersOnly || item["remindAt"] !== null),
      );
      const page = all.slice(cursor, cursor + limit);
      return json(200, {
        _tag: "SavedItemsList",
        items: page,
        counts: {
          inProgress: inProgress(),
          archived: [...saved.values()].filter((item) => item["status"] === "archived").length,
          completed: [...saved.values()].filter((item) => item["status"] === "completed").length,
          due: 0,
        },
        nextCursor: cursor + limit < all.length ? String(cursor + limit) : null,
      });
    }
    const one = /^\/saved\/([^/]+)$/.exec(path);
    if (one !== null) {
      const id = one[1] ?? "";
      const item = saved.get(id);
      if (item === undefined) {
        return json(404, { _tag: "SavedItemNotFound", message: savedItemNotFoundRefusal });
      }
      if (request.method === "DELETE") {
        saved.delete(id);
        return json(200, {
          _tag: "SavedItemsDueCount",
          dueCount: 0,
          inProgressCount: inProgress(),
        });
      }
      const body: unknown = JSON.parse(request.body ?? "{}");
      const changes = typeof body === "object" && body !== null ? body : {};
      change += 1;
      const changed = {
        ...item,
        ...changes,
        // A new reminder, or none, has not fired.
        ...("remindAt" in changes ? { remindedAt: null } : {}),
        updatedAt: new Date(change * 60_000).toISOString(),
      };
      saved.set(id, changed);
      return json(200, changed);
    }
    return undefined;
  };

  return {
    answer,
    pins,
    saved,
    state,
    /** Saves message `sequence` of general for Ada, as another device would. */
    addSaved: (sequence: number, overrides: Record<string, unknown> = {}) => {
      const item = savedItemBody(sequence, overrides);
      saved.set(item.id, item);
      return item;
    },
    refuse: (prefix: string, response: Response) => {
      refusing.set(prefix, response);
    },
    allow: (prefix: string) => {
      refusing.delete(prefix);
    },
  };
};

const marksSetup = async () => {
  const server = chatServer();
  for (let index = 0; index < 3; index += 1) {
    server.add(general);
  }
  const marks = markServer(server);
  const late = new Map<string, Array<() => void>>();
  const setup = await chatSetup({
    server,
    routes: (request) => {
      const response = marks.answer(request);
      const { pathname } = new URL(request.url);
      const waiting = late.get(`${request.method} ${pathname}`);
      return response === undefined || waiting === undefined
        ? response
        : new Promise((resolve) => waiting.push(() => resolve(response)));
    },
  });
  return {
    ...setup,
    marks,
    /** Answers `route` from now on only once the function answered is called, with what was true when asked. */
    answerLate: (route: string) => {
      const waiting: Array<() => void> = [];
      late.set(route, waiting);
      return () => {
        late.delete(route);
        for (const answer of waiting) {
          answer();
        }
      };
    },
  };
};

const itemOf = (body: unknown): SavedItem => {
  const item = readSavedItem(body);
  if (item === undefined) {
    throw new Error("The sample is not a saved item.");
  }
  return item;
};

describe("pins in a conversation", () => {
  it("pins a message at once, then shows the server's pin and moves the channel's count", async () => {
    const setup = await marksSetup();
    const controller = createChannelController(setup.services, general);
    setup.hub.bind(adaInAcme);
    controller.start();
    await settle();
    const target = controller.getSnapshot().messages[1];
    if (target === undefined) {
      throw new Error("No message to pin.");
    }
    const pinning = controller.setPinned(target.id, true);
    // Shown at once, before the server answers.
    expect(controller.getSnapshot().messages[1]?.pinned).toMatchObject({ pinnedByUserId: ada.id });
    const done = await pinning;
    await settle();
    expect(done).toMatchObject({ ok: true, value: { pinned: true, pinnedCount: 1 } });
    expect(controller.getSnapshot().messages[1]?.pinned).toEqual({
      pinnedByUserId: ada.id,
      pinnedByName: "Ada",
      pinnedAt: localTime(12),
    });
    expect(setup.hub.events.pinnedCounts).toEqual([{ channelId: general, pinnedCount: 1 }]);
    // The pin reached the cache with the catch-up of the message's change.
    const cached = await setup.cache.getMessage(ada.id, target.id);
    expect(cached?.pinned).not.toBeNull();

    await controller.setPinned(target.id, false);
    await settle();
    expect(controller.getSnapshot().messages[1]).not.toHaveProperty("pinned");
    expect(setup.hub.events.pinnedCounts.at(-1)).toEqual({ channelId: general, pinnedCount: 0 });
  });

  it("takes a refused pin back and says why, calmly", async () => {
    const setup = await marksSetup();
    setup.marks.state.pinLimitReached = true;
    const controller = createChannelController(setup.services, general);
    setup.hub.bind(adaInAcme);
    controller.start();
    await settle();
    const target = controller.getSnapshot().messages[0];
    const done = await controller.setPinned(target?.id ?? "", true);
    expect(done).toEqual({ ok: false, problem: pinLimitRefusal });
    expect(controller.getSnapshot().messages[0]).not.toHaveProperty("pinned");
    expect(setup.hub.events.pinnedCounts).toEqual([]);
  });

  it("keeps a viewed public channel's count when the room says its pins changed", async () => {
    const setup = await marksSetup();
    setup.server.publicChannels.push({ ...partnersChannel, isInChannel: false, pinnedCount: 1 });
    const controller = createChannelController(setup.services, partnersChannel.id);
    setup.hub.bind(adaInAcme);
    controller.start();
    await settle();
    expect(controller.getSnapshot().viewedChannel?.pinnedCount).toBe(1);
    setup.hub.emit({ _tag: "PinsChanged", channelId: partnersChannel.id, pinnedCount: 2 });
    expect(controller.getSnapshot().viewedChannel?.pinnedCount).toBe(2);
  });
});

describe("the Pinned sheet", () => {
  it("reads every pin in one page, again when the channel's pins change", async () => {
    const setup = await marksSetup();
    const [first, second] = setup.server.listOf(general);
    setup.marks.pins.push(
      pinnedItemBody(2, { id: second?.id }),
      pinnedItemBody(1, { id: first?.id }),
    );
    const pins = createPinsController(setup.services, general);
    setup.hub.bind(adaInAcme);
    pins.start();
    await settle();
    expect(setup.asked(`GET ${generalPath}/pins?limit=100`)).toHaveLength(1);
    expect(pins.getSnapshot()).toMatchObject({ status: "ready", totalCount: 2, hasMore: false });
    expect(pins.getSnapshot().items.map(({ id }) => id)).toEqual([second?.id, first?.id]);
    expect(setup.hub.events.pinnedCounts).toEqual([{ channelId: general, pinnedCount: 2 }]);

    // Another channel's pins ask nothing; this one's read again.
    setup.hub.emit({ _tag: "PinsChanged", channelId: partnersChannel.id, pinnedCount: 4 });
    setup.marks.pins.splice(1, 1);
    setup.hub.emit({ _tag: "PinsChanged", channelId: general, pinnedCount: 1 });
    await settle();
    expect(setup.asked(`GET ${generalPath}/pins`)).toHaveLength(2);
    expect(pins.getSnapshot().items.map(({ id }) => id)).toEqual([second?.id]);

    // A save from any screen shows on its card at once.
    setup.services.savedMarks.publish({
      channelId: general,
      messageId: second?.id ?? "",
      isSaved: true,
    });
    expect(pins.getSnapshot().items[0]?.isSaved).toBe(true);

    // An unpin answered takes the card away.
    pins.unpinned(second?.id ?? "", 0);
    expect(pins.getSnapshot()).toMatchObject({ items: [], totalCount: 0 });
    pins.stop();
    expect(pins.getSnapshot().status).toBe("idle");
  });

  it("reaches pins past the first page, and offers Try again when they cannot load", async () => {
    const setup = await marksSetup();
    setup.marks.state.pinPageSize = 2;
    for (let sequence = 1; sequence <= 3; sequence += 1) {
      setup.marks.pins.push(pinnedItemBody(sequence));
    }
    const pins = createPinsController(setup.services, general);
    setup.hub.bind(adaInAcme);
    pins.start();
    await settle();
    expect(pins.getSnapshot()).toMatchObject({ hasMore: true });
    await pins.loadMore();
    expect(pins.getSnapshot().items).toHaveLength(3);
    expect(pins.getSnapshot().hasMore).toBe(false);

    const failing = await marksSetup();
    failing.marks.refuse(`GET ${generalPath}/pins`, json(503, {}));
    const broken = createPinsController(failing.services, general);
    failing.hub.bind(adaInAcme);
    broken.start();
    await settle();
    expect(broken.getSnapshot()).toMatchObject({ status: "error" });
    expect(broken.getSnapshot().problem).toMatch(/Try again/);
  });
});

describe("Saved messages", () => {
  it("reads the number on binding and after every change, the list only while it shows", async () => {
    const setup = await marksSetup();
    setup.marks.addSaved(1);
    setup.marks.addSaved(2);
    setup.marks.addSaved(3, { status: "completed" });
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ inProgressCount: 2, status: "idle" });
    expect(setup.asked(`GET ${workspacePath}/saved?`)).toHaveLength(0);

    // Saved on another device.
    setup.marks.addSaved(4, { remindAt: localTime(8), isDue: true });
    setup.hub.emit({ _tag: "SavedItemsChanged", dueCount: 1, remindedItemId: null });
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(3);
    expect(setup.asked(`GET ${workspacePath}/saved?`)).toHaveLength(0);

    const close = saved.open();
    await settle();
    expect(setup.asked(`GET ${workspacePath}/saved?limit=50`)).toHaveLength(1);
    expect(saved.getSnapshot()).toMatchObject({ status: "ready", hasMore: false });
    expect(saved.getSnapshot().items).toHaveLength(3);

    // Any change reads the list again, and the number with it.
    setup.marks.addSaved(5);
    setup.hub.emit({ _tag: "SavedItemsChanged", dueCount: 1, remindedItemId: uuidOf(1, 5) });
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ inProgressCount: 4, counts: { inProgress: 4 } });
    expect(saved.getSnapshot().items).toHaveLength(4);
    close();
  });

  it("counts one completed from the Inbox with no list open", async () => {
    const setup = await marksSetup();
    const item = setup.marks.addSaved(1);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(1);
    expect(await saved.updateItem(itemOf(item), { status: "completed" })).toMatchObject({
      ok: true,
    });
    // The server tells the person's own connections, this phone's too.
    setup.hub.emit({ _tag: "SavedItemsChanged", dueCount: 0, remindedItemId: null });
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(0);
  });

  it("reads again when something saved may be out of reach, never for a new message or a reaction", async () => {
    const setup = await marksSetup();
    setup.marks.addSaved(1);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    const close = saved.open();
    await settle();
    const counts = () => setup.asked(`GET ${workspacePath}/saved/due-count`).length;
    const before = counts();
    setup.hub.emit({ _tag: "ChannelMessage", channelId: general, sequence: 9 });
    setup.hub.emit({
      _tag: "MessagesChanged",
      channelId: general,
      change: 9,
      reactionOnly: true,
    });
    await settle();
    expect(counts()).toBe(before);

    // Its message was deleted: the words go, and the number.
    setup.marks.saved.clear();
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 10 });
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ items: [], inProgressCount: 0 });
    // With nothing saved, an edit asks nothing; a channel come back does.
    const after = counts();
    setup.hub.emit({ _tag: "MessagesChanged", channelId: general, change: 11 });
    await settle();
    expect(counts()).toBe(after);
    setup.marks.addSaved(2);
    setup.hub.emit({ _tag: "ChannelsChanged" });
    await settle();
    expect(saved.getSnapshot().items).toHaveLength(1);
    expect(saved.getSnapshot().inProgressCount).toBe(1);
    close();
  });

  it("keeps the newest number when an older answer comes last, in memory and in the cache", async () => {
    const setup = await marksSetup();
    setup.marks.addSaved(1);
    setup.marks.addSaved(2);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    await settle();
    const answerList = setup.answerLate(`GET ${workspacePath}/saved`);
    saved.open();
    await settle();
    // Saved on another device after the list was read, before its answer came.
    setup.marks.addSaved(3);
    setup.hub.emit({ _tag: "SavedItemsChanged", dueCount: 0, remindedItemId: null });
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(3);
    setup.marks.refuse(`GET ${workspacePath}/saved`, json(503, {}));
    answerList();
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ inProgressCount: 3, counts: { inProgress: 3 } });
    saved.stop();

    const next = createSavedItemsController(setup.services);
    next.start();
    setup.hub.bind(null);
    setup.hub.bind(adaInAcme);
    await settle();
    expect(next.getSnapshot().inProgressCount).toBe(3);
  });

  it("moves the number with what the server took, even if nothing can be read again", async () => {
    const setup = await marksSetup();
    const last = setup.marks.addSaved(1);
    const gone = setup.marks.addSaved(2);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    await settle();
    setup.marks.refuse(`GET ${workspacePath}/saved`, json(503, {}));
    setup.marks.saved.delete(gone.id);
    expect(await saved.updateItem(itemOf(gone), { status: "completed" })).toEqual({
      ok: false,
      problem: savedItemNotFoundRefusal,
    });
    expect(saved.getSnapshot().inProgressCount).toBe(1);
    // A snooze leaves it in progress.
    await saved.updateItem(itemOf(last), { remindAt: "2026-12-10T09:00:00Z" });
    expect(saved.getSnapshot().inProgressCount).toBe(1);
    await saved.updateItem(itemOf(last), { status: "completed" });
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(0);
  });

  it("never counts a change twice when a read that holds it answers first", async () => {
    const setup = await marksSetup();
    const first = setup.marks.addSaved(1);
    setup.marks.addSaved(2);
    setup.marks.addSaved(3);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    await settle();
    const answerChange = setup.answerLate(`PATCH ${workspacePath}/saved/${first.id}`);
    const changing = saved.updateItem(itemOf(first), { status: "completed" });
    await settle();
    // The room tells of it before the change's own answer comes.
    setup.hub.emit({ _tag: "SavedItemsChanged", dueCount: 0, remindedItemId: null });
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(2);
    answerChange();
    expect(await changing).toMatchObject({ ok: true });
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(2);
  });

  it("orders a removal's number by when it was asked, in memory and in the cache", async () => {
    for (const remove of ["removeItem", "unsaveMessage"] as const) {
      const setup = await marksSetup();
      const [message] = setup.server.listOf(general);
      if (message === undefined) {
        throw new Error("No message.");
      }
      const item = itemOf(setup.marks.addSaved(1, { messageId: message.id }));
      setup.marks.addSaved(2);
      const saved = createSavedItemsController(setup.services);
      saved.start();
      setup.hub.bind(adaInAcme);
      await settle();
      const answerRemoval = setup.answerLate(
        remove === "removeItem"
          ? `DELETE ${workspacePath}/saved/${item.id}`
          : `DELETE ${generalPath}/messages/${message.id}/save`,
      );
      const removing =
        remove === "removeItem"
          ? saved.removeItem(item)
          : saved.unsaveMessage({ channelId: general, messageId: message.id, wasSaved: true });
      await settle();
      // Two more were saved on another device after the removal, and read before its answer came.
      setup.marks.addSaved(3);
      setup.marks.addSaved(4);
      setup.hub.emit({ _tag: "SavedItemsChanged", dueCount: 0, remindedItemId: null });
      await settle();
      expect(saved.getSnapshot().inProgressCount).toBe(3);
      setup.marks.refuse(`GET ${workspacePath}/saved`, json(503, {}));
      answerRemoval();
      expect(await removing).toMatchObject({ ok: true });
      await settle();
      expect(saved.getSnapshot().inProgressCount).toBe(3);
      expect(await setup.cache.getMeta(ada.id, metaKeys.savedInProgress(acmeWorkspace.id))).toBe(
        "3",
      );
    }
  });

  it("reads the number again when one asked during a removal may have missed it", async () => {
    const setup = await marksSetup();
    const item = itemOf(setup.marks.addSaved(1));
    setup.marks.addSaved(2);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    await settle();
    const answerRemoval = setup.answerLate(`DELETE ${workspacePath}/saved/${item.id}`);
    const removing = saved.removeItem(item);
    await settle();
    // Counted before the server took the removal.
    setup.marks.saved.set(item.id, { ...item });
    await saved.refresh();
    expect(saved.getSnapshot().inProgressCount).toBe(2);
    setup.marks.saved.delete(item.id);
    answerRemoval();
    await removing;
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(1);
  });

  it("shows the last number offline from a new start, each workspace its own, until the server says", async () => {
    const setup = await marksSetup();
    setup.marks.addSaved(1);
    setup.marks.addSaved(2);
    const before = createSavedItemsController(setup.services);
    before.start();
    setup.hub.bind(adaInAcme);
    await settle();
    before.stop();

    setup.marks.refuse(`GET ${workspacePath}/saved/due-count`, json(503, {}));
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    await settle();
    expect(saved.getSnapshot().inProgressCount).toBe(0);
    setup.hub.bind(adaInAcme);
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ inProgressCount: 2, problem: null });

    // The server's word wins over the kept one, 0 too.
    setup.marks.saved.clear();
    setup.marks.allow(`GET ${workspacePath}/saved/due-count`);
    await saved.refresh();
    expect(saved.getSnapshot().inProgressCount).toBe(0);
  });

  it("asks each tab and the Reminders filter, and pages with the server's cursor", async () => {
    const setup = await marksSetup();
    for (let n = 1; n <= 52; n += 1) {
      setup.marks.addSaved(n, n <= 2 ? { remindAt: localTime(18) } : {});
    }
    setup.marks.addSaved(60, { status: "archived" });
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    saved.open();
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ hasMore: true });
    expect(saved.getSnapshot().items).toHaveLength(50);
    await saved.loadMore();
    expect(setup.asked(`GET ${workspacePath}/saved?limit=50&cursor=50`)).toHaveLength(1);
    expect(saved.getSnapshot().items).toHaveLength(52);
    expect(saved.getSnapshot().counts).toMatchObject({ inProgress: 52, archived: 1 });

    saved.setRemindersOnly(true);
    await settle();
    expect(setup.asked(`GET ${workspacePath}/saved?remindersOnly=1&limit=50`)).toHaveLength(1);
    expect(saved.getSnapshot().items).toHaveLength(2);
    saved.setRemindersOnly(false);
    saved.setFilter("archived");
    await settle();
    expect(setup.asked(`GET ${workspacePath}/saved?status=archived&limit=50`)).toHaveLength(1);
    expect(saved.getSnapshot().items.map(({ status }) => status)).toEqual(["archived"]);
  });

  it("saves a message at once on every screen and in the cache, and takes a refusal back", async () => {
    const setup = await marksSetup();
    const saved = createSavedItemsController(setup.services);
    const channel = createChannelController(setup.services, general);
    saved.start();
    setup.hub.bind(adaInAcme);
    channel.start();
    await settle();
    const message = channel.getSnapshot().messages[0];
    if (message === undefined) {
      throw new Error("No message to save.");
    }
    const target = { channelId: general, messageId: message.id, wasSaved: false };
    const saving = saved.saveMessage(target, "2026-12-10T09:00:00Z");
    expect(channel.getSnapshot().messages[0]?.isSaved).toBe(true);
    expect(await saving).toMatchObject({ ok: true, value: { remindAt: "2026-12-10T09:00:00Z" } });
    await settle();
    expect((await setup.cache.getMessage(ada.id, message.id))?.isSaved).toBe(true);

    setup.marks.refuse(
      `DELETE ${generalPath}/messages/${message.id}/save`,
      json(404, { _tag: "MessageNotFound", message: "Not found." }),
    );
    const refused = await saved.unsaveMessage({ ...target, wasSaved: true });
    expect(refused).toEqual({ ok: false, problem: "That message isn't available any more." });
    expect(channel.getSnapshot().messages[0]?.isSaved).toBe(true);
    channel.stop();
  });

  it("reads saves from another device into the open conversation and thread", async () => {
    const setup = await marksSetup();
    const parent = setup.server.listOf(general)[2];
    const reply = setup.server.add(general, { text: "Sure", parentId: parent?.id ?? "" });
    const channel = createChannelController(setup.services, general);
    const thread = createThreadController(setup.services, general, parent?.id ?? "");
    setup.hub.bind(adaInAcme);
    channel.start();
    thread.start();
    await settle();
    const asked = setup.asked(`GET ${generalPath}/messages?positions=1&limit=50`).length;
    // Another device saved the first message and the reply: nothing stamps a change.
    const [first] = setup.server.listOf(general);
    const list = setup.server.listOf(general);
    list[0] = { ...(first ?? list[0]!), isSaved: true };
    list[list.length - 1] = { ...reply, isSaved: true };
    setup.hub.emit({ _tag: "SavedItemsChanged", dueCount: 0, remindedItemId: null });
    await settle();
    expect(setup.asked(`GET ${generalPath}/messages?positions=1&limit=50`).length).toBe(asked + 1);
    expect(channel.getSnapshot().messages[0]?.isSaved).toBe(true);
    expect(thread.getSnapshot().replies[0]?.isSaved).toBe(true);
    // Nothing held is dropped by reading the page again.
    expect(channel.getSnapshot().messages).toHaveLength(3);
    channel.stop();
    thread.stop();
  });

  it("removes an item from the list with its channel closed: the cached message is unsaved", async () => {
    const setup = await marksSetup();
    const [first] = setup.server.listOf(general);
    if (first === undefined) {
      throw new Error("No message.");
    }
    // The channel was read once and closed: its row in the cache says saved.
    const channel = createChannelController(setup.services, general);
    setup.hub.bind(adaInAcme);
    channel.start();
    await settle();
    channel.stop();
    await setup.cache.setMessageSaved(ada.id, first.id, true);
    setup.marks.addSaved(1, { messageId: first.id });
    const saved = createSavedItemsController(setup.services);
    saved.start();
    saved.open();
    await settle();
    const item = saved.getSnapshot().items[0];
    if (item === undefined) {
      throw new Error("The list is empty.");
    }
    expect(await saved.removeItem(item)).toEqual({ ok: true, value: undefined });
    await settle();
    expect(saved.getSnapshot().items).toEqual([]);
    expect((await setup.cache.getMessage(ada.id, first.id))?.isSaved).toBe(false);
  });

  it("completes, archives, snoozes and clears an item; one gone leaves with a calm problem", async () => {
    const setup = await marksSetup();
    const due = setup.marks.addSaved(1, { remindAt: localTime(8), isDue: true });
    setup.marks.addSaved(2);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    saved.open();
    await settle();
    const [dueItem, other] = saved.getSnapshot().items;
    if (dueItem === undefined || other === undefined) {
      throw new Error("The list is missing items.");
    }
    await saved.updateItem(dueItem, { remindAt: "2026-12-09T15:00:00Z" });
    expect(saved.getSnapshot().items[0]?.remindAt).toBe("2026-12-09T15:00:00Z");
    expect(setup.requests.find((request) => request.method === "PATCH")?.body).toBe(
      '{"remindAt":"2026-12-09T15:00:00Z"}',
    );
    await saved.updateItem(dueItem, { remindAt: null });
    expect(saved.getSnapshot().items[0]?.remindAt).toBeNull();
    await saved.updateItem(dueItem, { status: "completed" });
    expect(saved.getSnapshot().items.map(({ id }) => id)).toEqual([other.id]);
    expect(setup.marks.saved.get(due.id)?.["status"]).toBe("completed");

    setup.marks.saved.delete(other.id);
    const gone = await saved.updateItem(other, { status: "archived" });
    expect(gone).toEqual({ ok: false, problem: savedItemNotFoundRefusal });
    expect(saved.getSnapshot()).toMatchObject({
      items: [],
      actionProblem: savedItemNotFoundRefusal,
    });
    saved.dismissProblem();
    expect(saved.getSnapshot().actionProblem).toBeNull();
    expect(itemOf(savedItemBody(1)).status).toBe("in_progress");
  });

  it("starts over in another workspace, never showing the last one's items", async () => {
    const setup = await marksSetup();
    setup.marks.addSaved(1);
    const saved = createSavedItemsController(setup.services);
    saved.start();
    setup.hub.bind(adaInAcme);
    saved.open();
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ inProgressCount: 1 });
    expect(saved.getSnapshot().items).toHaveLength(1);
    setup.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    expect(saved.getSnapshot()).toMatchObject({
      inProgressCount: 0,
      items: [],
      counts: null,
    });
    await settle();
    expect(saved.getSnapshot().items).toEqual([]);
  });

  it("clears SavedItemNotFound ghosts in removeItem, resets loadingMore on refresh failure, and ignores unpinned after stop", async () => {
    const setup = await marksSetup();
    for (let n = 1; n <= 52; n += 1) {
      setup.marks.addSaved(n);
    }
    const saved = createSavedItemsController(setup.services);
    const channel = createChannelController(setup.services, general);
    saved.start();
    setup.hub.bind(adaInAcme);
    channel.start();
    saved.open();
    await settle();

    // seekToMessage marks an already-loaded message as found without unmounting.
    const loadedMessage = channel.getSnapshot().messages[0];
    if (loadedMessage === undefined) {
      throw new Error("Expected loaded message.");
    }
    channel.seekToMessage(loadedMessage.id);
    expect(channel.getSnapshot().target).toEqual({
      messageId: loadedMessage.id,
      status: "found",
    });

    // removeItem on SavedItemNotFound clears the ghost card and unmarks isSaved.
    const [first] = saved.getSnapshot().items;
    if (first === undefined) {
      throw new Error("Expected saved item.");
    }
    const marksSeen: Array<{ readonly messageId: string; readonly isSaved: boolean }> = [];
    const unsub = setup.services.savedMarks.subscribe((m) =>
      marksSeen.push({ messageId: m.messageId, isSaved: m.isSaved }),
    );
    setup.marks.saved.delete(first.id);
    const removed = await saved.removeItem(first);
    expect(removed).toEqual({ ok: false, problem: savedItemNotFoundRefusal });
    expect(saved.getSnapshot().items.some(({ id }) => id === first.id)).toBe(false);
    expect(marksSeen).toContainEqual({ messageId: first.messageId, isSaved: false });
    unsub();

    // Refresh racing with loadMore resets loadingMore even if refresh fails.
    const morePromise = saved.loadMore();
    expect(saved.getSnapshot().loadingMore).toBe(true);
    setup.marks.refuse(`GET ${workspacePath}/saved`, json(503, {}));
    await saved.refresh();
    await morePromise;
    expect(saved.getSnapshot().loadingMore).toBe(false);

    // pinsController.unpinned after stop() is a safe no-op.
    const pins = createPinsController(setup.services, general);
    pins.start();
    await settle();
    pins.stop();
    pins.unpinned("m-1", 5);
    expect(pins.getSnapshot().totalCount).toBe(0);
    channel.stop();
  });
});

/** The Inbox and Saved as the session makes them, with message 1's reminder fired, unread, and no live connection. */
const inboxAndSaved = async () => {
  const setup = await marksSetup();
  const [message] = setup.server.listOf(general);
  if (message === undefined) {
    throw new Error("No message.");
  }
  const due = itemOf(
    setup.marks.addSaved(1, {
      messageId: message.id,
      remindAt: localTime(8),
      remindedAt: localTime(8),
      isDue: true,
    }),
  );
  const inbox = createInboxController(setup.services);
  const saved = createSavedItemsController({
    ...setup.services,
    reminderSettled: inbox.reminderSettled,
  });
  inbox.start();
  saved.start();
  setup.hub.bind(adaInAcme);
  setup.hub.setStatus("reconnecting");
  await settle();
  expect(inbox.getSnapshot()).toMatchObject({ unreadCount: 1, items: [{ savedItemId: due.id }] });
  return { ...setup, inbox, saved, due };
};
type InboxAndSaved = Awaited<ReturnType<typeof inboxAndSaved>>;

const targetOf = ({ due }: InboxAndSaved) => ({
  channelId: general,
  messageId: due.messageId,
  wasSaved: true,
});

const settlingChanges: ReadonlyArray<
  readonly [string, (context: InboxAndSaved) => Promise<{ readonly ok: boolean }>]
> = [
  ["completed", ({ saved, due }) => saved.updateItem(due, { status: "completed" })],
  ["archived", ({ saved, due }) => saved.updateItem(due, { status: "archived" })],
  ["snoozed", ({ saved, due }) => saved.updateItem(due, { remindAt: localTime(20) })],
  ["cleared of its reminder", ({ saved, due }) => saved.updateItem(due, { remindAt: null })],
  ["removed", ({ saved, due }) => saved.removeItem(due)],
  ["unsaved at its message", (context) => context.saved.unsaveMessage(targetOf(context))],
  [
    "saved again with a new reminder",
    (context) => context.saved.saveMessage(targetOf(context), localTime(20)),
  ],
];

describe("Saved messages and the Inbox", () => {
  it.each(settlingChanges)(
    "lets a due one %s go from the Inbox with no live connection",
    async (_, act) => {
      // With the Inbox read again, and with it out of reach.
      for (const inboxAnswers of [true, false]) {
        const context = await inboxAndSaved();
        if (!inboxAnswers) {
          context.marks.refuse(`GET ${workspacePath}/inbox`, json(503, {}));
        }
        expect(await act(context)).toMatchObject({ ok: true });
        expect(context.inbox.getSnapshot()).toMatchObject({ items: [], unreadCount: 0 });
        await settle();
        expect(context.inbox.getSnapshot()).toMatchObject({ items: [], unreadCount: 0 });
      }
    },
  );

  it("lets one the server no longer has go, and keeps one whose change was refused", async () => {
    const context = await inboxAndSaved();
    const { marks, inbox, saved, due } = context;
    marks.refuse(`PATCH ${workspacePath}/saved`, json(503, {}));
    expect(await saved.updateItem(due, { status: "completed" })).toMatchObject({ ok: false });
    await settle();
    expect(inbox.getSnapshot()).toMatchObject({ unreadCount: 1, items: [{ savedItemId: due.id }] });
    marks.allow(`PATCH ${workspacePath}/saved`);
    marks.saved.delete(due.id);
    marks.refuse(`GET ${workspacePath}/inbox`, json(503, {}));
    expect(await saved.updateItem(due, { status: "completed" })).toMatchObject({ ok: false });
    expect(inbox.getSnapshot()).toMatchObject({ items: [], unreadCount: 0 });
  });

  it("brings one reopened back, still due, with no live connection", async () => {
    const { inbox, saved, due } = await inboxAndSaved();
    await saved.updateItem(due, { status: "completed" });
    await settle();
    expect(inbox.getSnapshot().items).toEqual([]);
    await saved.updateItem(due, { status: "in_progress" });
    await settle();
    expect(inbox.getSnapshot()).toMatchObject({ unreadCount: 1, items: [{ savedItemId: due.id }] });
  });

  it("shows one completed in the Inbox as completed in Saved too", async () => {
    const { inbox, saved, due } = await inboxAndSaved();
    saved.open();
    await settle();
    expect(saved.getSnapshot()).toMatchObject({ inProgressCount: 1, items: [{ id: due.id }] });
    await saved.updateItem({ id: due.id, messageId: due.messageId }, { status: "completed" });
    expect(saved.getSnapshot()).toMatchObject({ inProgressCount: 0, items: [] });
    expect(inbox.getSnapshot()).toMatchObject({ items: [], unreadCount: 0 });
  });
});
