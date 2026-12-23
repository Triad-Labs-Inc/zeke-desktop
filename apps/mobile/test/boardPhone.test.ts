// @vitest-environment jsdom
import {
  addWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardFromYDoc,
} from "@zeke/doc-format/whiteboardEditing";
import { type DocBoardCursor, docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { reconnectDelayMillis } from "@zeke/shared/reconnectTimings";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import * as Y from "yjs";
import { startBoardHost } from "../editor-web/src/boardHost.tsx";
import type { ApiResult } from "../src/lib/apiClient.ts";
import {
  type BoardToNativeMessage,
  encodeBoardMessage,
  readBoardToNative,
} from "../src/lib/boardBridge.ts";
import { openCacheDb, type SqliteDriver } from "../src/lib/cacheDb.ts";
import type { Doc, DocLiveChecked } from "../src/lib/wire.ts";
import { boardNoticeCopy, createDocBoardLink } from "../src/state/docBoardLink.ts";
import { type DocSync, openDocSync } from "../src/state/docSyncController.ts";
import { type FakeDocSocket, fakeDocSockets, helloFrame } from "./docFakes.ts";
import { docIdOf, docOf } from "./docsSamples.ts";
import {
  acmeWorkspace,
  ada,
  bram,
  fakeAppActivity,
  fakeClock,
  nodeSqliteDriver,
  settle,
} from "./fakes.ts";

// The board's real page and its screen's link, over the doc's real sync and
// the phone's real cache: only the WebView between them, and the room, are made up.

const docId = docIdOf(1);
const spaceId = docIdOf(90);

beforeAll(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
  for (const [side, length] of [
    ["clientWidth", 390],
    ["clientHeight", 736],
  ] as const) {
    Object.defineProperty(HTMLElement.prototype, side, { configurable: true, value: length });
  }
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load: () => Promise.resolve([]) },
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  // React looks for it to run what it scheduled inside `act`; nothing here does.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const closing: Array<() => void> = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
  document.body.replaceChildren();
});

const sticky = (id: string, x = 100, y = 100, text = ""): NewWhiteboardItem => ({
  id,
  type: "sticky",
  box: [x, y, 100, 100],
  color: "yellow",
  text,
});

/** React renders in a task of its own. */
const rendered = async () => {
  await settle();
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  await settle();
};

/** The phone's database. Node's gives bytes of its own `Uint8Array`, and jsdom's page has another. */
const pageDriver = (): SqliteDriver => {
  const driver = nodeSqliteDriver();
  return {
    ...driver,
    all: async (sql, params) =>
      (await driver.all(sql, params)).map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [
            name,
            ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
              : value,
          ]),
        ),
      ),
  };
};

type Role = "view" | "comment" | "edit";

const hello = (role: Role, formatVersion = newestDocFormatVersionOf("whiteboard")) => {
  const frame = helloFrame(role);
  return frame.kind === "Hello" ? { ...frame, formatVersion } : frame;
};

/** The board's room. */
const roomOf = (items: ReadonlyArray<NewWhiteboardItem>) => {
  const ydoc = new Y.Doc();
  addWhiteboardItems(ydoc, items);
  let taken = 0;
  let socket: FakeDocSocket | null = null;
  /** Takes in, and acks, all the phone sent since. */
  const take = async () => {
    const frames = socket?.sentFrames() ?? [];
    for (const frame of frames.slice(taken)) {
      if (frame?.kind === "SyncStep1") {
        socket?.receive({
          kind: "SyncStep2",
          update: Y.encodeStateAsUpdate(ydoc, frame.stateVector),
        });
      } else if (frame?.kind === "SyncStep2") {
        Y.applyUpdate(ydoc, frame.update);
      } else if (frame?.kind === "Update") {
        Y.applyUpdate(ydoc, frame.update);
        socket?.receive({ kind: "Ack", clientSeq: frame.clientSeq });
      }
    }
    taken = frames.length;
    await rendered();
  };
  return {
    ydoc,
    take,
    connect: async (next: FakeDocSocket, role: Role = "edit", formatVersion?: number) => {
      socket = next;
      taken = 0;
      next.open();
      next.receive(hello(role, formatVersion));
      next.receive({ kind: "SyncStep1", stateVector: Y.encodeStateVector(ydoc) });
      await settle();
      await take();
    },
    /** Someone else's edit. */
    edit: async (write: (ydoc: Y.Doc) => void) => {
      const before = Y.encodeStateVector(ydoc);
      write(ydoc);
      socket?.receive({
        kind: "Update",
        clientSeq: 0,
        update: Y.encodeStateAsUpdate(ydoc, before),
      });
      await rendered();
    },
    ids: () => readWhiteboardFromYDoc(ydoc).items.map(({ id }) => id),
    boxOf: (id: string) => {
      const item = readWhiteboardFromYDoc(ydoc).items.find((each) => each.id === id);
      return item === undefined || item.type === "arrow" ? undefined : item.box;
    },
    cursors: () =>
      (socket?.sentFrames() ?? []).flatMap((frame) =>
        frame?.kind === "Cursor" ? [frame.board ?? null] : [],
      ),
  };
};

/** A phone with one cache, which the app opens the board on as often as it is started. */
const phoneOf = async (role: Role = "edit") => {
  const clock = fakeClock();
  const sockets = fakeDocSockets({ autoPong: true });
  const activity = fakeAppActivity();
  const cache = await openCacheDb(pageDriver());
  const listed: Doc = docOf(1, { kind: "whiteboard", spaceId, role, title: "Q1" });
  const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, docId };
  await cache.saveCachedDocMeta(place, listed);
  const checked: ApiResult<DocLiveChecked> = {
    ok: true,
    value: { _tag: "DocLiveChecked", role, formatVersion: 1 },
  };
  let session = 0;

  const start = async () => {
    let page: ReturnType<typeof startBoardHost> | null = null;
    let sync: DocSync | null = null;
    const said: Array<BoardToNativeMessage> = [];
    const asked: Array<string> = [];
    const link = createDocBoardLink({
      docId,
      docs: {
        openDoc: async ({ kind, listener, signal }) => {
          sync = await openDocSync({
            serverOrigin: "https://work.zeke.so",
            ...place,
            ...(kind === undefined ? {} : { kind }),
            tokenOf: () => Promise.resolve("session-secret"),
            listener,
            ...(signal === undefined ? {} : { signal }),
            services: {
              api: {
                checkDocLive: () => Promise.resolve(checked),
                createDoc: () => Promise.resolve({ ok: true, value: docOf(2) }),
                deleteDoc: (_token, _workspaceId, id) =>
                  Promise.resolve({ ok: true, value: { _tag: "DocDeleted", id } }),
              },
              cache,
              openSocket: sockets.openSocket,
              appActivity: activity.activity,
              setTimer: clock.setTimer,
              random: () => 0.5,
              now: clock.now,
              newSessionId: () => {
                session += 1;
                return `session-${session}`;
              },
            },
          });
          return sync;
        },
        listedDoc: () => Promise.resolve(listed),
        viewerId: () => ada.id,
        docDetails: () => Promise.resolve({ ok: false, problem: "Offline." }),
        renameDoc: () => Promise.resolve({ ok: false, problem: "Offline." }),
        onDocsChanged: () => () => undefined,
        media: {
          imageDataUrl: (_docId, id) => {
            asked.push(id);
            return Promise.resolve(null);
          },
        },
      },
      post: (text) => page?.receive(text),
      theme: "dark",
      insets: { bottom: 34, left: 0, right: 0 },
      setTimer: clock.setTimer,
    });
    const load = () => {
      const container = document.createElement("div");
      document.body.append(container);
      page = startBoardHost({
        container,
        post: (text) => {
          const message = readBoardToNative(text);
          if (message !== undefined) said.push(message);
          link.receive(text);
        },
      });
    };
    const stop = link.start();
    load();
    await rendered();

    const finger = (type: string, x: number, y: number) => {
      surface().dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 3,
          pointerType: "touch",
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    };
    let isStopped = false;
    const phone = {
      link,
      said,
      asked,
      finger,
      button,
      surface,
      press: async (name: string) => {
        button(name)?.click();
        await rendered();
      },
      /** Taps the board with the sticky tool, and types. */
      addSticky: async (x: number, y: number, text: string) => {
        await phone.press("Sticky");
        finger("pointerdown", x, y);
        finger("pointerup", x, y);
        await rendered();
        await phone.type(text);
      },
      type: async (text: string) => {
        const field = document.querySelector("textarea")!;
        field.value += text;
        field.dispatchEvent(new Event("input"));
        await rendered();
      },
      sendSoon: () => clock.advance(1_000),
      /** The OS ends the page's process: nothing of it runs any more, and it says nothing. */
      endPage: async () => {
        page = null;
        document.body.replaceChildren();
        link.pageEnded();
        await rendered();
      },
      load: async () => {
        load();
        await rendered();
      },
      stop: async () => {
        if (isStopped) return;
        isStopped = true;
        stop();
        page = null;
        document.body.replaceChildren();
        await settle();
      },
    };
    closing.push(() => void phone.stop());
    return phone;
  };
  return { clock, sockets, activity, cache, place, start };
};

const surface = () => document.querySelector<HTMLElement>(".zeke-board-surface")!;

const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === name,
  );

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
    expect(document.querySelector("[role=toolbar]")).toBeNull();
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
