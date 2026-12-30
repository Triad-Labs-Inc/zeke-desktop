import {
  type DocPresenceNow,
  type DocSessionState,
  docMaxUpdateBytes,
  docSendDelayMillis,
  docSnapshotDelayMillis,
} from "@zeke/doc-sync";
import { docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { openWithinMillis, reconnectDelayMillis } from "@zeke/shared/reconnectTimings";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { type DocPlace, openCacheDb } from "../src/lib/cacheDb.ts";
import type { Doc, DocLiveChecked } from "../src/lib/wire.ts";
import {
  discardClosedDocRescue,
  type DocSyncServices,
  openDocSync,
  phoneDocNotices,
  saveClosedDocRescue,
} from "../src/state/docSyncController.ts";
import { type FakeDocSocket, fakeDocSockets, helloFrame } from "./docFakes.ts";
import { acmeWorkspace, fakeAppActivity, fakeClock, nodeSqliteDriver, settle } from "./fakes.ts";

const serverOrigin = "https://work.zeke.so";
const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const copyId = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const place: DocPlace = { accountId: "ada", workspaceId: acmeWorkspace.id, docId };

const passed: ApiResult<DocLiveChecked> = {
  ok: true,
  value: { _tag: "DocLiveChecked", role: "edit", formatVersion: 1 },
};

const copyDoc: Doc = {
  _tag: "Doc",
  kind: "doc",
  spaceId: null,
  id: copyId,
  title: "Plans (copy)",
  ownerId: "adaUser01",
  ownerName: "Ada",
  isOwner: true,
  isShared: false,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
  formatVersion: 1,
  createdAt: "2026-12-12T10:00:00.000Z",
  updatedAt: "2026-12-12T10:00:00.000Z",
  editedAt: "2026-12-12T10:00:00.000Z",
};

type Cache = Awaited<ReturnType<typeof openCacheDb>>;

const refused = (): ApiResult<DocLiveChecked> => ({ ok: false, error: { kind: "unauthorized" } });

const noop = () => undefined;

/** A promise the test resolves when it chooses. */
const gate = () => {
  let open: () => void = noop;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
};

/** The editor: a Yjs copy that takes the sync's snapshots and updates, and makes edits. */
const fakeEditor = () => {
  let ydoc = new Y.Doc();
  const states: Array<DocSessionState> = [];
  let snapshots = 0;
  let people = 0;
  return {
    listener: {
      snapshot: (update: Uint8Array, state: DocSessionState) => {
        snapshots += 1;
        ydoc = new Y.Doc();
        Y.applyUpdate(ydoc, update);
        states.push(state);
      },
      update: (update: Uint8Array) => Y.applyUpdate(ydoc, update),
      state: (state: DocSessionState) => states.push(state),
      presence: (presence: DocPresenceNow) => {
        people = presence.people.length;
      },
      cursor: () => undefined,
    },
    text: () => ydoc.getText("t").toJSON(),
    /** Types `text` at the end; answers the edit's Yjs update. */
    type: (text: string) => {
      let edit: Uint8Array = new Uint8Array();
      const capture = (update: Uint8Array) => {
        edit = update;
      };
      ydoc.on("update", capture);
      ydoc.getText("t").insert(ydoc.getText("t").length, text);
      ydoc.off("update", capture);
      return edit;
    },
    state: () => states.at(-1),
    stateCount: () => states.length,
    snapshots: () => snapshots,
    /** How many people the editor shows in the doc now. */
    presenceCount: () => people,
  };
};

/** The doc's room: a Yjs copy that answers the phone's sync and stores its updates. */
const fakeRoom = (start = "") => {
  const ydoc = new Y.Doc();
  if (start !== "") {
    ydoc.getText("t").insert(0, start);
  }
  return {
    ydoc,
    /** Says hello to the socket, asks for what the phone has, and answers what it asks. */
    connect: async (socket: FakeDocSocket, role: "view" | "comment" | "edit" = "edit") => {
      socket.open();
      socket.receive(helloFrame(role));
      socket.receive({ kind: "SyncStep1", stateVector: Y.encodeStateVector(ydoc) });
      await settle();
    },
    /** Applies and acks every frame the phone sent since `from`; answers the next `from`. */
    take: async (socket: FakeDocSocket, from = 0) => {
      const frames = socket.sentFrames();
      for (const frame of frames.slice(from)) {
        if (frame?.kind === "SyncStep1") {
          socket.receive({
            kind: "SyncStep2",
            update: Y.encodeStateAsUpdate(ydoc, frame.stateVector),
          });
        } else if (frame?.kind === "SyncStep2") {
          Y.applyUpdate(ydoc, frame.update);
        } else if (frame?.kind === "Update") {
          Y.applyUpdate(ydoc, frame.update);
          socket.receive({ kind: "Ack", clientSeq: frame.clientSeq });
        }
      }
      await settle();
      return frames.length;
    },
    text: () => ydoc.getText("t").toJSON(),
  };
};

interface SetupOptions {
  readonly check?: () => ApiResult<DocLiveChecked>;
  readonly seed?: (cache: Cache) => Promise<void>;
  /** Stands between the sync and the real cache, to slow or watch a call. */
  readonly wrapCache?: (cache: Cache) => DocSyncServices["cache"];
  readonly tokenOf?: () => Promise<string | undefined>;
  readonly signal?: AbortSignal;
}

const setup = async (options: SetupOptions = {}) => {
  const clock = fakeClock();
  const sockets = fakeDocSockets({ autoPong: true });
  const activity = fakeAppActivity();
  const cache = await openCacheDb(nodeSqliteDriver());
  await options.seed?.(cache);
  const created: Array<string | undefined> = [];
  const events = { sessionEnded: 0, unsentChanged: 0 };
  let nextSession = 0;
  const services: DocSyncServices = {
    api: {
      checkDocLive: () => Promise.resolve(options.check?.() ?? passed),
      createDoc: (_token, _workspaceId, request) => {
        created.push(request?.title);
        return Promise.resolve({ ok: true, value: copyDoc });
      },
      deleteDoc: (_token, _workspaceId, id) =>
        Promise.resolve({ ok: true, value: { _tag: "DocDeleted", id } }),
    },
    cache: options.wrapCache?.(cache) ?? cache,
    openSocket: sockets.openSocket,
    appActivity: activity.activity,
    setTimer: clock.setTimer,
    random: () => 0.5,
    now: clock.now,
    newSessionId: () => {
      nextSession += 1;
      return `session-${String(nextSession)}`;
    },
  };
  const tokenOf = options.tokenOf ?? (() => Promise.resolve("session-secret"));
  /** Opens the doc (again) over the same services, for a new editor. */
  const open = async (editor = fakeEditor(), signal?: AbortSignal) => {
    const sync = await openDocSync({
      serverOrigin,
      ...place,
      tokenOf,
      services,
      listener: editor.listener,
      onSessionEnded: () => {
        events.sessionEnded += 1;
      },
      onUnsentChanged: () => {
        events.unsentChanged += 1;
      },
      ...(signal === undefined ? {} : { signal }),
    });
    return { editor, sync };
  };
  const { editor, sync } = await open(fakeEditor(), options.signal);
  await settle();
  const closedRescue = {
    serverOrigin,
    place,
    tokenOf,
    services,
    onUnsentChanged: () => {
      events.unsentChanged += 1;
    },
  };
  return { clock, sockets, activity, cache, editor, created, events, sync, open, closedRescue };
};

/** A cached snapshot holding `text`, and one unsent edit on top of it adding `more`. */
const seeded = (text: string, more?: string) => async (cache: Cache) => {
  const ydoc = new Y.Doc();
  ydoc.getText("t").insert(0, text);
  await cache.saveDocSnapshot(place, Y.encodeStateAsUpdate(ydoc), 1);
  if (more !== undefined) {
    const vector = Y.encodeStateVector(ydoc);
    ydoc.getText("t").insert(text.length, more);
    await cache.appendUnsentDocUpdate(place, Y.encodeStateAsUpdate(ydoc, vector), 2);
  }
};

/** The text of a cached snapshot. */
const textOf = (snapshot: Uint8Array | undefined) => {
  const ydoc = new Y.Doc();
  if (snapshot !== undefined) {
    Y.applyUpdate(ydoc, snapshot);
  }
  return ydoc.getText("t").toJSON();
};

/** Opens the rescue upload socket as its room does, and acks it. */
const ackUpload = (upload: FakeDocSocket) => {
  upload.open();
  upload.receive(helloFrame("edit"));
  upload.receive({ kind: "Ack", clientSeq: 1 });
};

const updatesSent = (socket: FakeDocSocket) =>
  socket.sentFrames().filter((frame) => frame?.kind === "Update");

describe("doc sync controller", () => {
  it("opens from the phone's copy at once, then sends its unsent edits until the room acks them", async () => {
    const context = await setup({ seed: seeded("Hello", " world") });
    expect(context.editor.text()).toBe("Hello world");
    expect(context.editor.state()).toMatchObject({ status: "connecting", unsentCount: 1 });

    const room = fakeRoom();
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);
    expect(room.text()).toBe("Hello world");
    expect(context.editor.state()).toMatchObject({ status: "live", unsentCount: 0, canEdit: true });
    expect((await context.cache.loadCachedDoc(place)).unsent).toEqual([]);
  });

  it("writes each edit to the cache, sends a burst as one frame, and saves the copy a moment later", async () => {
    const context = await setup();
    const room = fakeRoom("Notes");
    const socket = context.sockets.last();
    await room.connect(socket);
    let taken = await room.take(socket);
    expect(context.editor.text()).toBe("Notes");

    context.sync.applyLocalUpdate(context.editor.type(" one"));
    context.sync.applyLocalUpdate(context.editor.type(" two"));
    await settle();
    const unsent = (await context.cache.loadCachedDoc(place)).unsent;
    expect(unsent).toHaveLength(2);
    await context.clock.advance(docSendDelayMillis);
    const updates = updatesSent(socket);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ clientSeq: unsent[1]?.seq });

    taken = await room.take(socket, taken);
    expect(room.text()).toBe("Notes one two");
    expect((await context.cache.loadCachedDoc(place)).unsent).toEqual([]);

    await context.clock.advance(docSnapshotDelayMillis);
    const snapshot = (await context.cache.loadCachedDoc(place)).snapshot;
    expect(snapshot).toBeDefined();
    expect(textOf(snapshot)).toBe("Notes one two");
    expect(taken).toBeGreaterThan(0);
  });

  it("sends the edits made so far at once when asked, and says when the room has them", async () => {
    const context = await setup();
    const room = fakeRoom("Notes");
    const socket = context.sockets.last();
    await room.connect(socket);
    const taken = await room.take(socket);
    expect(await context.sync.flushPending(5_000)).toBe(true);

    context.sync.applyLocalUpdate(context.editor.type(" one"));
    const answers: Array<boolean> = [];
    void context.sync.flushPending(5_000).then((isSent) => answers.push(isSent));
    await settle();
    // Not after the usual moment, and not before the room said so.
    expect(updatesSent(socket)).toHaveLength(1);
    expect(answers).toEqual([]);
    // One written meanwhile is not waited for.
    context.sync.applyLocalUpdate(context.editor.type(" two"));
    await room.take(socket, taken);
    expect(room.text()).toBe("Notes one");
    expect(answers).toEqual([true]);

    // The room says nothing in time, and then the phone goes offline.
    void context.sync.flushPending(5_000).then((isSent) => answers.push(isSent));
    await settle();
    await context.clock.advance(5_000);
    expect(answers).toEqual([true, false]);
    socket.drop(1006);
    await settle();
    expect(await context.sync.flushPending(5_000)).toBe(false);
    expect((await context.cache.loadCachedDoc(place)).unsent).toHaveLength(1);
  });

  it("passes the room's edits to the editor", async () => {
    const context = await setup();
    const room = fakeRoom("A");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);
    const vector = Y.encodeStateVector(room.ydoc);
    room.ydoc.getText("t").insert(1, "B");
    socket.receive({
      kind: "Update",
      clientSeq: 0,
      update: Y.encodeStateAsUpdate(room.ydoc, vector),
    });
    await settle();
    expect(context.editor.text()).toBe("AB");
  });

  it("gives a reloaded editor the whole copy, with every edit queued before it", async () => {
    const context = await setup({ seed: seeded("A") });
    const room = fakeRoom("A");
    const socket = context.sockets.last();
    await room.connect(socket);
    context.sync.applyLocalUpdate(context.editor.type("B"));
    const copy = await context.sync.currentCopy();
    expect(textOf(copy.update)).toBe("AB");
    expect(copy.state.canEdit).toBe(true);
  });

  it("still takes edits after a save or a trip to the background found nothing queued", async () => {
    const context = await setup();
    const room = fakeRoom("Note");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);

    await context.sync.saveNow();
    context.sync.applyLocalUpdate(context.editor.type(" a"));
    await settle();
    expect((await context.cache.loadCachedDoc(place)).unsent).toHaveLength(1);
    await context.clock.advance(docSendDelayMillis);
    expect(updatesSent(socket)).toHaveLength(1);

    context.activity.set("background");
    await settle();
    context.activity.set("active");
    await settle();
    const again = context.sockets.last();
    expect(again).not.toBe(socket);
    await room.connect(again);
    await room.take(again);
    context.sync.applyLocalUpdate(context.editor.type(" b"));
    await settle();
    await context.clock.advance(docSendDelayMillis);
    await room.take(again);
    expect(room.text()).toBe("Note a b");
  });

  it("keeps unsent edits when access ends, and saves them as a new private doc", async () => {
    const context = await setup({ seed: seeded("Plans", " draft") });
    const socket = context.sockets.last();
    socket.open();
    socket.receive(helloFrame("edit"));
    await settle();
    expect(await context.sync.saveUnsentCopy("Plans")).toEqual({
      status: "error",
      message: phoneDocNotices.stillEditable,
    });

    socket.drop(docSyncCloseCodes.accessEnded);
    await settle();
    expect(context.editor.state()).toMatchObject({
      status: "access-ended",
      hasUnsentRescue: true,
      canEdit: false,
    });
    expect((await context.cache.loadCachedDoc(place)).unsent).toHaveLength(1);

    const answer = context.sync.saveUnsentCopy("Plans");
    // A second ask while the first runs shares it: one copy only.
    const again = context.sync.saveUnsentCopy("Plans");
    await settle();
    expect(context.created).toEqual(["Plans (copy)"]);
    const upload = context.sockets.last();
    expect(upload.url).toContain(copyId);
    upload.open();
    upload.receive(helloFrame("edit"));
    const sent = upload.sentFrames()[0];
    expect(sent?.kind).toBe("Update");
    expect(textOf(sent?.kind === "Update" ? sent.update : undefined)).toBe("Plans draft");
    upload.receive({ kind: "Ack", clientSeq: 1 });
    expect(await answer).toEqual({ status: "done", value: copyDoc });
    expect(await again).toEqual({ status: "done", value: copyDoc });
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    expect(context.editor.state()).toMatchObject({ hasUnsentRescue: false, unsentCount: 0 });
  });

  it("keeps an edit whose cache write was slow when access ends meanwhile, as a rescue", async () => {
    const slow = gate();
    let holdAppends = false;
    const context = await setup({
      wrapCache: (cache) => ({
        ...cache,
        appendUnsentDocUpdate: async (...args) => {
          if (holdAppends) {
            await slow.opened;
          }
          return cache.appendUnsentDocUpdate(...args);
        },
      }),
    });
    const room = fakeRoom("Brief");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);

    holdAppends = true;
    context.sync.applyLocalUpdate(context.editor.type(" late"));
    await settle();
    socket.drop(docSyncCloseCodes.accessEnded);
    await settle();
    // The end of access waits for the edit's write.
    expect(context.editor.state()).toMatchObject({ status: "live" });

    slow.open();
    await settle();
    expect(context.editor.state()).toMatchObject({
      status: "access-ended",
      hasUnsentRescue: true,
      unsentCount: 1,
    });
    const cached = await context.cache.loadCachedDoc(place);
    expect(cached.unsent).toHaveLength(1);
    expect(textOf(cached.snapshot)).toBe("Brief late");
  });

  it("keeps every edit queued behind a slow cache write when access ends meanwhile", async () => {
    const slow = gate();
    let holdAppends = false;
    const context = await setup({
      wrapCache: (cache) => ({
        ...cache,
        appendUnsentDocUpdate: async (...args) => {
          if (holdAppends) {
            await slow.opened;
          }
          return cache.appendUnsentDocUpdate(...args);
        },
      }),
    });
    const room = fakeRoom("Brief");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);
    const before = context.editor.snapshots();

    holdAppends = true;
    context.sync.applyLocalUpdate(context.editor.type(" one"));
    context.sync.applyLocalUpdate(context.editor.type(" two"));
    await settle();
    socket.drop(docSyncCloseCodes.accessEnded);
    await settle();
    expect(context.editor.state()).toMatchObject({ status: "live" });

    slow.open();
    await settle();
    // Both edits were typed before access ended: kept for the rescue, not given back.
    expect(context.editor.snapshots()).toBe(before);
    expect(context.editor.text()).toBe("Brief one two");
    expect(context.editor.state()).toMatchObject({
      status: "access-ended",
      hasUnsentRescue: true,
      unsentCount: 2,
    });
    const cached = await context.cache.loadCachedDoc(place);
    expect(cached.unsent).toHaveLength(2);
    expect(textOf(cached.snapshot)).toBe("Brief one two");
  });

  it("forgets the doc's copies when it is deleted with nothing unsent, and clears who is here", async () => {
    const context = await setup({ seed: seeded("Gone") });
    const socket = context.sockets.last();
    socket.open();
    socket.receive(helloFrame("edit"));
    socket.receive({
      kind: "Presence",
      people: [{ userId: "graceUser01", name: "Grace" }],
      cursorConnections: [],
    });
    await settle();
    expect(context.editor.presenceCount()).toBe(1);
    socket.drop(docSyncCloseCodes.docDeleted);
    await settle();
    expect(context.editor.presenceCount()).toBe(0);
    expect(context.editor.state()).toMatchObject({ status: "deleted", hasUnsentRescue: false });
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    expect(await context.sync.saveUnsentCopy("Gone")).toEqual({
      status: "error",
      message: phoneDocNotices.nothingToSave,
    });
  });

  it("discards unsent edits and starts again from the room's copy", async () => {
    const context = await setup({ seed: seeded("Mine", " only") });
    const first = context.sockets.last();
    first.open();
    first.receive(helloFrame("view"));
    await settle();
    expect(context.editor.state()).toMatchObject({ unsentConflict: "read-only" });
    await context.sync.discardUnsent();
    expect(context.editor.text()).toBe("");
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    expect(first.closedWith).toBe(1000);
    await settle();
    const room = fakeRoom("Theirs");
    const second = context.sockets.last();
    expect(second).not.toBe(first);
    await room.connect(second, "view");
    await room.take(second);
    expect(context.editor.text()).toBe("Theirs");
  });

  it("gives a viewer's edit back as the doc's copy, with the edits queued behind it", async () => {
    const context = await setup();
    const room = fakeRoom("Read");
    const socket = context.sockets.last();
    await room.connect(socket, "view");
    await room.take(socket);
    const before = context.editor.snapshots();

    context.sync.applyLocalUpdate(context.editor.type(" x"));
    context.sync.applyLocalUpdate(context.editor.type(" y"));
    await settle();
    // One copy back: the edit queued behind the refused one is dropped with it.
    expect(context.editor.snapshots()).toBe(before + 1);
    expect(context.editor.text()).toBe("Read");
    expect((await context.cache.loadCachedDoc(place)).unsent).toEqual([]);
    await context.clock.advance(docSendDelayMillis);
    expect(updatesSent(socket)).toEqual([]);
  });

  it("gives an edit too large for one frame back, with a notice", async () => {
    const context = await setup();
    const room = fakeRoom("Big");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);
    const before = context.editor.snapshots();

    context.sync.applyLocalUpdate(new Uint8Array(docMaxUpdateBytes + 1));
    context.sync.applyLocalUpdate(context.editor.type(" after"));
    await settle();
    expect(context.editor.snapshots()).toBe(before + 1);
    expect(context.editor.text()).toBe("Big");
    expect(context.editor.state()).toMatchObject({ problem: phoneDocNotices.editTooLarge });
    expect((await context.cache.loadCachedDoc(place)).unsent).toEqual([]);
    await context.clock.advance(docSendDelayMillis);
    expect(updatesSent(socket)).toEqual([]);

    // An edit made on the copy given back is kept.
    context.sync.applyLocalUpdate(context.editor.type(" again"));
    await settle();
    expect((await context.cache.loadCachedDoc(place)).unsent).toHaveLength(1);
    await context.clock.advance(docSendDelayMillis);
    await room.take(socket);
    expect(room.text()).toBe("Big again");
  });

  it("saves the copy and closes the socket in the background, and reconnects on return", async () => {
    const context = await setup();
    const room = fakeRoom("Pocket");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);
    context.activity.set("background");
    await settle();
    expect(socket.closedWith).toBe(1000);
    expect(context.editor.state()).toMatchObject({ status: "offline" });
    expect((await context.cache.loadCachedDoc(place)).snapshot).toBeDefined();
    context.activity.set("active");
    await settle();
    expect(context.sockets.sockets).toHaveLength(2);
    expect(context.editor.state()).toMatchObject({ status: "connecting" });
  });

  it("goes offline with a notice when the session ends, and reconnects once it is confirmed", async () => {
    let check: ApiResult<DocLiveChecked> = { ok: false, error: { kind: "unauthorized" } };
    const context = await setup({ check: () => check });
    await context.clock.advance(openWithinMillis);
    expect(context.events.sessionEnded).toBe(1);
    expect(context.editor.state()).toMatchObject({
      status: "offline",
      problem: phoneDocNotices.sessionEnded,
    });
    check = passed;
    // Not before the pause after a refused session.
    context.sync.reconnect();
    await settle();
    expect(context.sockets.sockets).toHaveLength(1);
    await context.clock.advance(reconnectDelayMillis(0, 0.5));
    expect(context.sockets.sockets).toHaveLength(2);
  });

  it("asks the account to check itself when there is no session token", async () => {
    const context = await setup({ tokenOf: () => Promise.resolve(undefined) });
    expect(context.sockets.sockets).toHaveLength(0);
    expect(context.events.sessionEnded).toBe(1);
    expect(context.editor.state()).toMatchObject({
      status: "offline",
      problem: phoneDocNotices.sessionEnded,
    });
  });

  it("writes the queued edits and the copy at a close, and clears who is here", async () => {
    const context = await setup({ seed: seeded("Close") });
    context.sync.applyLocalUpdate(new Uint8Array());
    const socket = context.sockets.last();
    socket.open();
    socket.receive(helloFrame("edit"));
    socket.receive({ kind: "SyncStep2", update: new Uint8Array([0, 0]) });
    socket.receive({
      kind: "Presence",
      people: [{ userId: "graceUser01", name: "Grace" }],
      cursorConnections: [],
    });
    await settle();
    expect(context.editor.presenceCount()).toBe(1);
    context.sync.applyLocalUpdate(context.editor.type(" me"));
    const closed = context.sync.close();
    // Asked again, the same close.
    expect(context.sync.close()).toBe(closed);
    await closed;
    expect(socket.closedWith).toBe(1000);
    expect(context.editor.state()).toMatchObject({ status: "closed" });
    expect(context.editor.presenceCount()).toBe(0);
    const cached = await context.cache.loadCachedDoc(place);
    expect(cached.unsent).toHaveLength(1);
    expect(textOf(cached.snapshot)).toBe("Close me");
    await context.clock.advance(60_000);
    expect(context.sockets.sockets).toHaveLength(1);
    expect(context.clock.pending()).toBe(0);
  });

  it("writes nothing back at a close that drops the copies, after the account's data went", async () => {
    const context = await setup({ seed: seeded("Mine") });
    const room = fakeRoom("Mine");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);
    context.sync.applyLocalUpdate(context.editor.type(" one"));
    await settle();

    await context.cache.clearAccountData(place.accountId);
    context.sync.applyLocalUpdate(context.editor.type(" two"));
    await context.sync.close({ keepCopies: false });
    await context.clock.advance(60_000);
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    expect(context.editor.state()).toMatchObject({ status: "closed" });
    expect(context.clock.pending()).toBe(0);
    expect(updatesSent(socket)).toEqual([]);
  });

  it("forgets the doc's copies at a close and forget", async () => {
    const context = await setup({ seed: seeded("Plans", " draft") });
    const before = context.events.unsentChanged;
    await context.sync.closeAndForget();
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    expect(context.events.unsentChanged).toBeGreaterThan(before);
    expect(context.editor.state()).toMatchObject({ status: "closed" });
  });

  it("opens a doc again only once its close wrote the copy", async () => {
    const slow = gate();
    let holdSnapshots = false;
    const context = await setup({
      wrapCache: (cache) => ({
        ...cache,
        saveDocSnapshot: async (...args) => {
          if (holdSnapshots) {
            await slow.opened;
          }
          return cache.saveDocSnapshot(...args);
        },
      }),
    });
    const room = fakeRoom("Theirs");
    const socket = context.sockets.last();
    await room.connect(socket);
    await room.take(socket);
    expect(context.editor.text()).toBe("Theirs");

    holdSnapshots = true;
    const closed = context.sync.close();
    let reopened = false;
    const reopening = context.open().then((answer) => {
      reopened = true;
      return answer;
    });
    await settle();
    expect(reopened).toBe(false);

    slow.open();
    await closed;
    const { editor } = await reopening;
    expect(editor.text()).toBe("Theirs");
  });

  it("starts nothing for a doc left before it opened", async () => {
    const left = new AbortController();
    left.abort();
    const before = await setup({ signal: left.signal });
    expect(before.sockets.sockets).toHaveLength(0);
    expect(before.editor.stateCount()).toBe(0);
    expect(before.sync.state()).toMatchObject({ status: "closed" });
    before.sync.applyLocalUpdate(before.editor.type("x"));
    before.sync.reconnect();
    await before.sync.close();
    await before.clock.advance(60_000);
    expect(before.sockets.sockets).toHaveLength(0);

    const leaving = new AbortController();
    const during = await setup({
      signal: leaving.signal,
      wrapCache: (cache) => ({
        ...cache,
        loadCachedDoc: (...args) => {
          leaving.abort();
          return cache.loadCachedDoc(...args);
        },
      }),
    });
    expect(during.sockets.sockets).toHaveLength(0);
    expect(during.editor.stateCount()).toBe(0);

    // Left while the last cache read (the doc's details) ran: checked again after it.
    const leavingLate = new AbortController();
    const late = await setup({
      signal: leavingLate.signal,
      seed: seeded("Kestrel"),
      wrapCache: (cache) => ({
        ...cache,
        loadCachedDocMeta: (...args) => {
          leavingLate.abort();
          return cache.loadCachedDocMeta(...args);
        },
      }),
    });
    expect(late.sockets.sockets).toHaveLength(0);
    expect(late.editor.snapshots()).toBe(0);
    expect(late.sync.state()).toMatchObject({ status: "closed" });
    // Nothing is written back either: the cache may be cleared next.
    await late.cache.clearAccountData(place.accountId);
    await late.sync.close();
    await late.clock.advance(60_000);
    expect(await late.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
  });

  it("starts no connection when asked to reconnect during or after a close", async () => {
    // A reconnect waiting out its pause is cancelled by the close.
    const waiting = await setup({ check: refused });
    await waiting.clock.advance(openWithinMillis);
    expect(waiting.events.sessionEnded).toBe(1);
    waiting.sync.reconnect();
    await settle();
    await waiting.sync.close();
    waiting.sync.reconnect();
    await waiting.clock.advance(120_000);
    expect(waiting.sockets.sockets).toHaveLength(1);
    expect(waiting.clock.pending()).toBe(0);

    // Past its pause, a reconnect asked while the close runs starts nothing either.
    const closing = await setup({ check: refused });
    await closing.clock.advance(openWithinMillis);
    await closing.clock.advance(reconnectDelayMillis(0, 0.5));
    const closed = closing.sync.close();
    closing.sync.reconnect();
    await closed;
    await closing.clock.advance(120_000);
    expect(closing.sockets.sockets).toHaveLength(1);
    expect(closing.clock.pending()).toBe(0);
  });

  it("cleans the cache once closed when the doc closes during a rescue's upload", async () => {
    const context = await setup({ seed: seeded("Plans", " draft") });
    const socket = context.sockets.last();
    socket.open();
    socket.receive(helloFrame("edit"));
    socket.drop(docSyncCloseCodes.accessEnded);
    await settle();

    const answer = context.sync.saveUnsentCopy("Plans");
    await settle();
    const upload = context.sockets.last();
    const closed = context.sync.close();
    await settle();
    ackUpload(upload);
    expect(await answer).toEqual({ status: "done", value: copyDoc });
    await closed;
    await settle();
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
  });

  it("saves a closed doc's unsent edits from the cache, keeping edits made during the upload", async () => {
    const context = await setup({ seed: seeded("Plans", " draft") });
    await context.sync.close();

    const answer = saveClosedDocRescue(context.closedRescue, "Plans");
    await settle();
    expect(context.created).toEqual(["Plans (copy)"]);
    const upload = context.sockets.last();
    upload.open();
    upload.receive(helloFrame("edit"));
    const sent = upload.sentFrames()[0];
    expect(textOf(sent?.kind === "Update" ? sent.update : undefined)).toBe("Plans draft");
    // An edit written while the copy uploads is not in it: it stays.
    const later = await context.cache.appendUnsentDocUpdate(place, Uint8Array.from([0, 0]), 3);
    upload.receive({ kind: "Ack", clientSeq: 1 });
    expect(await answer).toEqual({ status: "done", value: copyDoc });
    const cached = await context.cache.loadCachedDoc(place);
    expect(cached.unsent.map((each) => each.seq)).toEqual([later]);
    expect(cached.snapshot).toBeDefined();

    const before = context.events.unsentChanged;
    await discardClosedDocRescue(context.closedRescue);
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    expect(context.events.unsentChanged).toBe(before + 1);
    expect(await saveClosedDocRescue(context.closedRescue, "Plans")).toEqual({
      status: "error",
      message: phoneDocNotices.nothingToSave,
    });
  });

  it("forgets a closed doc's copies once its whole rescue is saved", async () => {
    const context = await setup({ seed: seeded("Plans", " draft") });
    await context.sync.close();
    const answer = saveClosedDocRescue(context.closedRescue, "Plans");
    await settle();
    ackUpload(context.sockets.last());
    expect(await answer).toEqual({ status: "done", value: copyDoc });
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
  });
});
