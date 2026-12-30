import {
  addWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardFromYDoc,
} from "@zeke/doc-format/whiteboardEditing";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import * as Y from "yjs";
import { startBoardHost } from "../editor-web/src/boardHost.tsx";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { type BoardToNativeMessage, readBoardToNative } from "../src/lib/boardBridge.ts";
import { openCacheDb, type SqliteDriver } from "../src/lib/cacheDb.ts";
import type { Doc, DocLiveChecked } from "../src/lib/wire.ts";
import { type BoardScreenRequest, createDocBoardLink } from "../src/state/docBoardLink.ts";
import { createDocServices } from "../src/state/docServices.ts";
import { type DocSync, openDocSync } from "../src/state/docSyncController.ts";
import { fakeBoardServer, fakeDocsList } from "./boardServerFakes.ts";
import { type FakeDocSocket, fakeDocSockets, helloFrame } from "./docFakes.ts";
import { docIdOf, docOf } from "./docsSamples.ts";
import {
  acmeWorkspace,
  ada,
  fakeAppActivity,
  fakeClock,
  nodeSqliteDriver,
  settle,
} from "./fakes.ts";

// The board's real page and its screen's link, over the doc's real sync and
// the phone's real cache: only the WebView between them, and the room, are made up.

export const docId = docIdOf(1);
export const spaceId = docIdOf(90);

const closing: Array<() => void> = [];

/** What a page needs that jsdom lacks, and an empty page after each test. */
export const setUpBoardPage = () => {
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

  afterEach(() => {
    for (const close of closing.splice(0)) close();
    document.body.replaceChildren();
  });
};

export const sticky = (id: string, x = 100, y = 100, text = ""): NewWhiteboardItem => ({
  id,
  type: "sticky",
  box: [x, y, 100, 100],
  color: "yellow",
  text,
});

const realTimeout = setTimeout;

/** React renders in a task of its own, whatever a test does with time. */
export const rendered = async () => {
  await settle();
  await new Promise((resolve) => {
    realTimeout(resolve, 20);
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

export type Role = "view" | "comment" | "edit";

export const hello = (role: Role, formatVersion = newestDocFormatVersionOf("whiteboard")) => {
  const frame = helloFrame(role);
  return frame.kind === "Hello" ? { ...frame, formatVersion } : frame;
};

/** The board's room. */
export const roomOf = (items: ReadonlyArray<NewWhiteboardItem>) => {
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
export const phoneOf = async (role: Role = "edit", server = fakeBoardServer()) => {
  const clock = fakeClock();
  const sockets = fakeDocSockets({ autoPong: true });
  const activity = fakeAppActivity();
  const driver = pageDriver();
  const cache = await openCacheDb(driver);
  /** Every row of every table, as text. */
  const cached = async () => {
    const tables = await driver.all("SELECT name FROM sqlite_master WHERE type = 'table'", []);
    const rows = await Promise.all(
      tables.map(({ name }) => driver.all(`SELECT * FROM "${String(name)}"`, [])),
    );
    return JSON.stringify(rows.flat(), (_key, value: unknown) =>
      value instanceof Uint8Array ? new TextDecoder().decode(value) : value,
    );
  };
  const listed: Doc = docOf(1, { kind: "whiteboard", spaceId, role, title: "Q1" });
  const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, docId };
  await cache.saveCachedDocMeta(place, listed);
  const checked: ApiResult<DocLiveChecked> = {
    ok: true,
    value: { _tag: "DocLiveChecked", role, formatVersion: 1 },
  };
  let session = 0;
  const services = createDocServices({
    serverOrigin: "https://work.zeke.so",
    api: server.api,
    cache: () => cache,
    openSocket: sockets.openSocket,
    appActivity: activity.activity,
    setTimer: clock.setTimer,
    random: () => 0.5,
    now: clock.now,
    newId: () => "id",
    onSessionEnded: () => undefined,
  });
  const here = { accountId: ada.id, workspaceId: acmeWorkspace.id, token: "session-secret" };
  services.bind(here);
  const docsList = fakeDocsList();

  const start = async () => {
    let page: ReturnType<typeof startBoardHost> | null = null;
    let sync: DocSync | null = null;
    const said: Array<BoardToNativeMessage> = [];
    const asked: Array<string> = [];
    const requests: Array<BoardScreenRequest> = [];
    /** Every message the page got: all of the board's content that left the phone's own side. */
    const posted: Array<string> = [];
    const link = createDocBoardLink({
      docId,
      viewId: "board",
      docsList,
      onRequest: (request) => requests.push(request),
      docs: {
        ...services,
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
          ...services.media,
          imageDataUrl: (_docId, id) => {
            asked.push(id);
            return Promise.resolve(null);
          },
        },
      },
      post: (text) => {
        if (page !== null) posted.push(text);
        page?.receive(text);
      },
      theme: "dark",
      insets: { bottom: 34, left: 0, right: 0 },
      setTimer: clock.setTimer,
      now: clock.now,
    });
    const hear = (text: string) => {
      const message = readBoardToNative(text);
      if (message !== undefined) said.push(message);
      link.receive(text);
    };
    /** What the page said that is still on its way over the bridge, while a test holds it up. */
    let onItsWay: Array<string> | null = null;
    let pageAlive = false;
    const disposePage = () => {
      pageAlive = false;
      onItsWay = null;
      const current = page;
      page = null;
      current?.destroy();
      document.body.replaceChildren();
    };
    const load = () => {
      disposePage();
      const container = document.createElement("div");
      document.body.append(container);
      // As from a WebView, nothing arrives before the page can be answered.
      const early: Array<string> = [];
      let isUp = false;
      let thisPageAlive = true;
      pageAlive = true;
      const started = startBoardHost({
        container,
        post: (text) => {
          if (!thisPageAlive || !pageAlive) return;
          if (!isUp) early.push(text);
          else if (onItsWay === null) hear(text);
          else onItsWay.push(text);
        },
      });
      page = {
        receive: started.receive,
        destroy: () => {
          thisPageAlive = false;
          started.destroy();
        },
      };
      isUp = true;
      for (const text of early) hear(text);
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
      posted,
      requests,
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
      /** What the page says from now on stays on its way, until it arrives in the same order. */
      holdBridge: () => {
        onItsWay = [];
      },
      letThrough: async () => {
        const texts = onItsWay ?? [];
        onItsWay = null;
        for (const text of texts) hear(text);
        await rendered();
      },
      /** The OS ends the page's process: nothing of it runs any more, and it says nothing. */
      endPage: async () => {
        disposePage();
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
        disposePage();
        await settle();
      },
    };
    closing.push(() => void phone.stop());
    return phone;
  };
  return {
    clock,
    sockets,
    activity,
    cache,
    cached,
    place,
    start,
    server,
    services,
    docsList,
    here,
  };
};

export const surface = () => document.querySelector<HTMLElement>(".zeke-board-surface")!;

export const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === name,
  );
