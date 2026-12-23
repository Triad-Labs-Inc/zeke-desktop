// @vitest-environment jsdom
import { addWhiteboardItems, readWhiteboardFromYDoc } from "@zeke/doc-format/whiteboardEditing";
import { type DocBoardCursor, docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { reconnectDelayMillis } from "@zeke/shared/reconnectTimings";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { encodeBoardMessage } from "../src/lib/boardBridge.ts";
import { boardNoticeCopy } from "../src/state/docBoardLink.ts";
import { hello, phoneOf, rendered, roomOf, sticky, setUpBoardPage } from "./boardPhoneHarness.ts";
import { bram, settle } from "./fakes.ts";

setUpBoardPage();

const pointerAt = (x: number): DocBoardCursor => ({
  pointer: { x, y: 0 },
  itemIds: [],
  drag: null,
  stroke: null,
});

const textsIn = (ydoc: Y.Doc) =>
  readWhiteboardFromYDoc(ydoc)
    .items.flatMap((item) => ("text" in item ? [item.text] : []))
    .toSorted();

describe("a whiteboard on the phone", () => {
  it("opens live, sends what is drawn and typed, and shows what others do", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    expect(phone.link.view()).toMatchObject({ hasBoard: false, title: "Q1" });
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last());
    expect(phone.link.view()).toMatchObject({
      hasBoard: true,
      canEdit: true,
      status: { look: "clean", canEdit: true },
    });
    await phone.addSticky(200, 300, "Hi from the train");
    await phone.press("Done");
    await phone.sendSoon();
    await room.take();
    expect(textsIn(room.ydoc)).toContain("Hi from the train");
    await room.edit((ydoc) => addWhiteboardItems(ydoc, [sticky("b", 400, 400)]));
    expect(document.querySelector("[role=listbox]")?.getAttribute("aria-label")).toContain("3");
  });

  it("keeps offline edits over a restart, and sends them once back online", async () => {
    const device = await phoneOf();
    const room = roomOf([sticky("a")]);
    const first = await device.start();
    await room.connect(device.sockets.last());
    device.sockets.last().drop(1006);
    await settle();
    expect(first.link.view().pill).toBe("offline");
    expect(first.link.view().canEdit).toBe(true);
    await first.addSticky(200, 300, "Offline");
    await first.stop();
    expect(textsIn(room.ydoc)).toEqual([""]);

    const second = await device.start();
    expect(second.link.view().hasBoard).toBe(true);
    await second.addSticky(300, 500, "Again");
    await room.connect(device.sockets.last());
    await device.clock.advance(1_000);
    await room.take();
    expect(textsIn(room.ydoc)).toEqual(["", "Again", "Offline"]);
    expect((await device.cache.loadCachedDoc(device.place)).unsent).toEqual([]);
  });

  it("loses nothing when the OS ends the page while text is typed, and opens where it was", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last());
    phone.link.receive(
      encodeBoardMessage({ type: "place", place: { x: 1_000, y: 2_000, zoom: 0.5 } }),
    );
    await phone.addSticky(200, 300, "Half a sen");
    const before = phone.link.view().pageKey;
    await phone.endPage();
    expect(phone.link.view()).toMatchObject({ pageKey: before + 1, status: null, canEdit: true });
    // What happened meanwhile is on the new page too.
    await room.edit((ydoc) => addWhiteboardItems(ydoc, [sticky("b", 400, 400)]));
    phone.said.length = 0;
    await phone.load();
    expect(phone.link.view().status).not.toBeNull();
    expect(document.querySelector("[role=listbox]")?.getAttribute("aria-label")).toContain("3");
    // It opened where the last one stood: nothing moved, so nothing is said of it.
    expect(phone.said.some(({ type }) => type === "place")).toBe(false);
    await phone.sendSoon();
    await room.take();
    expect(textsIn(room.ydoc)).toEqual(["", "", "Half a sen"]);
  });

  it("keeps a stroke, and puts a drag back, when the app goes away in the middle", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last());
    await phone.press("Pen");
    phone.finger("pointerdown", 100, 100);
    phone.finger("pointermove", 160, 180);
    phone.link.command({ kind: "interrupt" });
    device.activity.set("background");
    await rendered();
    expect((await device.cache.loadCachedDoc(device.place)).unsent).toHaveLength(1);
    device.activity.set("active");
    phone.finger("pointermove", 300, 300);
    phone.finger("pointerup", 300, 300);
    await phone.sendSoon();
    // The connection went with the app, and is made anew.
    await room.connect(device.sockets.last());
    await phone.sendSoon();
    await room.take();
    expect(readWhiteboardFromYDoc(room.ydoc).items.map(({ type }) => type)).toEqual([
      "sticky",
      "pen",
    ]);
  });

  it.each(["view", "comment"] as const)("changes nothing for someone who may %s", async (role) => {
    const device = await phoneOf(role);
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last(), role);
    expect(phone.link.view()).toMatchObject({ canEdit: false, status: { canEdit: false } });
    expect(document.querySelector("[aria-label=Add]")).toBeNull();
    expect(document.querySelector("[role=toolbar]") === null).toBe(role === "view");
    phone.link.command({ kind: "look", look: "sketchy" });
    phone.finger("pointerdown", 195, 300);
    phone.finger("pointermove", 100, 300);
    phone.finger("pointerup", 100, 300);
    await rendered();
    expect(phone.said.some(({ type }) => type === "update")).toBe(false);
  });

  it("only shows a board of a newer format, and says why", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last(), "edit", 99);
    expect(phone.link.view()).toMatchObject({ canEdit: false, status: { canEdit: false } });
    expect(phone.link.view().notice?.text).toContain("newer format");
    expect(document.querySelector("[role=listbox]")?.getAttribute("aria-label")).toContain("1");
  });

  it("takes an edit back that may not be made any more, and what was made on top of it", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last());
    // An editor turned viewer: the room says so before the page knows.
    device.sockets.last().receive(hello("view"));
    const late = new Y.Doc();
    addWhiteboardItems(late, [sticky("late")]);
    const message = encodeBoardMessage({
      type: "update",
      copy: 2,
      update: Buffer.from(Y.encodeStateAsUpdate(late)).toString("base64"),
    });
    phone.link.receive(message);
    await rendered();
    phone.link.receive(message);
    phone.link.receive(message);
    await rendered();
    await phone.sendSoon();
    await room.take();
    expect(phone.link.view().canEdit).toBe(false);
    expect(room.ids()).toEqual(["a"]);
    expect(document.querySelector("[role=listbox]")?.getAttribute("aria-label")).toContain("1");
  });

  it("sends an edit once however often the page repeats it, and nothing of one not whole", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last());
    await phone.addSticky(200, 300, "Once");
    const sent = phone.said.filter((message) => message.type === "update");
    for (const message of sent) phone.link.receive(encodeBoardMessage(message));
    phone.link.receive('{"v":1,"type":"update","copy":1}');
    phone.link.receive("not a message");
    await phone.sendSoon();
    await room.take();
    expect(textsIn(room.ydoc)).toEqual(["", "Once"]);
  });

  it("shares where the person is and draws the others, but not once offline", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    const socket = device.sockets.last();
    await room.connect(socket);
    phone.finger("pointerdown", 195, 300);
    phone.finger("pointerup", 195, 300);
    await rendered();
    await settle();
    expect(room.cursors().some((cursor) => cursor?.pointer != null)).toBe(true);

    const bramAt = (x: number) =>
      socket.receive({
        kind: "RemoteCursor",
        connectionId: "bram-1",
        userId: bram.id,
        name: bram.name,
        anchor: null,
        head: null,
        board: pointerAt(x),
      });
    socket.receive({
      kind: "Presence",
      people: [{ userId: bram.id, name: bram.name }],
      cursorConnections: ["bram-1"],
    });
    let renders = 0;
    const stop = phone.link.subscribe(() => {
      renders += 1;
    });
    await settle();
    expect(phone.link.view().others).toHaveLength(1);
    renders = 0;
    for (const x of [1, 2, 3]) bramAt(x);
    await settle();
    // Pointers move many times a second: the screen around the board does not draw for them.
    expect(renders).toBe(0);
    stop();
    socket.drop(1006);
    await settle();
    expect(phone.link.view().others).toHaveLength(0);
  });

  it("drops the board the moment access ends, and offers what never left the phone", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last());
    device.sockets.last().drop(1006);
    await settle();
    await phone.addSticky(200, 300, "Mine");
    await device.clock.advance(reconnectDelayMillis(0, 0.5) + 1_000);
    device.sockets.last().open();
    device.sockets.last().drop(docSyncCloseCodes.docDeleted);
    await rendered();
    expect(phone.link.view().gone).toEqual({ why: "deleted", canRescue: true });
    expect(phone.link.view().canEdit).toBe(false);
  });

  it("says when the board is nearly full, and when its page failed", async () => {
    const device = await phoneOf();
    const phone = await device.start();
    const room = roomOf([sticky("a")]);
    await room.connect(device.sockets.last());
    const status = { look: "clean", canEdit: true, isNewerFormat: false } as const;
    phone.link.receive(
      encodeBoardMessage({ type: "status", status: { ...status, level: "nearly-full" } }),
    );
    expect(phone.link.view().notice?.text).toBe(boardNoticeCopy.nearlyFull);
    phone.link.receive(
      encodeBoardMessage({ type: "status", status: { ...status, level: "full" } }),
    );
    expect(phone.link.view().notice?.text).toBe(boardNoticeCopy.full);
    phone.link.receive(encodeBoardMessage({ type: "error", reason: "render" }));
    expect(phone.link.view().notice?.text).toBe(boardNoticeCopy.page);
  });
});
