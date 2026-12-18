import {
  deckFromYjsUpdate,
  deckToYjsUpdate,
  readDeckFromYDoc,
  writeDeckToYDoc,
} from "@zeke/doc-format/deckEditing";
import {
  defaultStudioSlideTheme,
  replaceSlideInDeck,
  type StudioSlideElement,
  type StudioSlidesDeck,
  type StudioSlideTextParagraph,
} from "@zeke/shared/studioSlides";
import { docSyncCloseCodes, encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
// The client's own sync, as the desktop runs it: the server does not depend
// on `@zeke/doc-sync`, so this test reads its source (it imports only
// `@zeke/shared` and `yjs`).
import { makeDocRescueUpload } from "../../../packages/doc-sync/src/docRescue.ts";
import { type DocStep, makeDocSession } from "../../../packages/doc-sync/src/docSession.ts";
import { docId, type FakeSocket, makeRoom, start, workspaceId } from "./testDocRoom.ts";

/**
 * Two people editing one Space deck (#434) through the real `DocRoomCore`
 * and storage, each a real client session (`makeDocSession` of
 * `@zeke/doc-sync`, as the desktop's `DocSync.ts` drives it) with its
 * window's copy edited by the deck's Yjs writer (`writeDeckToYDoc`, as
 * the Slides editor's session writes it): simultaneous edits, one person
 * offline then reconnecting, and a cold open from this computer's copy.
 * Once synced, both windows and the room read the same deck. A role
 * lowered with edits not yet sent, and access removed while open, end as
 * the desktop ends them (#450): the refused edits dropped and the copy
 * started again from the room's, or kept to save as a new private deck.
 */

const baseDeck: StudioSlidesDeck = {
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: defaultStudioSlideTheme,
  slides: [
    {
      id: "slide-1",
      title: "Kickoff",
      elements: [
        {
          id: "title",
          kind: "text",
          x: 96,
          y: 260,
          width: 1088,
          height: 160,
          paragraphs: [{ runs: [{ text: "Launch plan" }] }],
          fontSize: 48,
        },
        {
          id: "badge",
          kind: "shape",
          shape: "roundRect",
          x: 40,
          y: 40,
          width: 200,
          height: 80,
          fill: "#5b6b8c",
        },
      ],
    },
    { id: "slide-2", elements: [] },
  ],
};

/** Marks what the room sent on a window's copy, so it is never sent back. */
const fromRoom = "room";
/** Marks an edit of the window's own. */
const fromEditor = "editor";

/** A deck room seeded with `baseDeck`, as a new deck's create seeds it. */
const deckRoom = () => {
  const room = makeRoom();
  const base = deckToYjsUpdate(baseDeck);
  expect(
    room.core.seedSnapshot(
      { workspaceId, docId, formatVersion: 1, update: base, kind: "slides" },
      start,
    ),
  ).toBe(true);
  let now = start + 1;
  const tick = () => {
    now += 1;
    return now;
  };

  interface Client {
    readonly name: string;
    readonly session: ReturnType<typeof makeDocSession>;
    /** The window's copy (`useDocSession`'s), which the editor writes; a new one after a reset. */
    window: Y.Doc;
    /** The window's edits main has not taken yet. */
    readonly outbox: Array<Uint8Array>;
    socket: FakeSocket | null;
    seen: number;
  }

  /** A new window's copy of `bytes`, whose own edits go to `client.outbox`. */
  const windowOf = (client: Pick<Client, "outbox">, bytes: Uint8Array) => {
    const window = new Y.Doc();
    Y.applyUpdate(window, bytes, fromRoom);
    window.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromRoom) client.outbox.push(update);
    });
    return window;
  };

  /**
   * Does what a step says, as `DocSync.ts` does: frames to the room, an
   * update to the window; refused edits dropped (`dropRefusedEdits`): a
   * new window's copy, asked of the room again on the same connection.
   */
  const follow = (client: Client, step: DocStep) => {
    if (step.forward !== undefined) Y.applyUpdate(client.window, step.forward, fromRoom);
    const socket = client.socket;
    if (socket !== null) {
      for (const bytes of step.frames) room.core.receive(socket, bytes, tick());
    }
    if (step.dropRefused && client.session.dropsRefusedEdits()) {
      client.outbox.splice(0);
      client.window = windowOf(client, client.session.reset());
      follow(client, client.session.opened());
    }
  };

  /** A person's client: this computer's copy (`snapshot`) opens at once, before any connection. */
  const open = (name: string, snapshot: Uint8Array | undefined): Client => {
    const session = makeDocSession({
      sessionId: `session-${name}`,
      accountId: name,
      workspaceId,
      docId,
      snapshot,
      unsent: [],
      listed: { role: "edit", formatVersion: 1 },
      kind: "slides",
    });
    const outbox: Array<Uint8Array> = [];
    const window = windowOf({ outbox }, session.encode());
    return { name, session, window, outbox, socket: null, seen: 0 };
  };

  /** Delivers what the room sent each connected client, until nobody has anything new. */
  const pump = (clients: ReadonlyArray<Client>) => {
    for (let round = 0; round < 50; round += 1) {
      let moved = false;
      for (const client of clients) {
        const socket = client.socket;
        if (socket === null) continue;
        const fresh = socket.frames.slice(client.seen);
        client.seen = socket.frames.length;
        for (const frame of fresh) {
          moved = true;
          follow(client, client.session.receive(encodeDocSyncFrame(frame)));
        }
      }
      if (!moved) return;
    }
    throw new Error("The room and its clients never settled.");
  };

  /** Connects `client` to the room, as a new try of `DocSync.ts` does. */
  const connect = (client: Client, everyone: ReadonlyArray<Client>) => {
    follow(client, client.session.connecting());
    client.socket = room.connect("edit", {
      userId: client.name,
      sessionId: `session-${client.name}`,
      kind: "slides",
      now: tick(),
    });
    client.seen = 0;
    follow(client, client.session.opened());
    pump(everyone);
  };

  /** The connection drops: the room hears its socket close, the session waits offline. */
  const disconnect = (client: Client) => {
    const socket = client.socket;
    if (socket === null) return;
    socket.close(1006, "gone");
    room.core.socketClosed(socket, tick());
    client.socket = null;
    follow(client, client.session.offline());
  };

  /** Edits the window's deck as the Slides editor does: read, change, write what differs. */
  const edit = (client: Client, change: (deck: StudioSlidesDeck) => StudioSlidesDeck) => {
    const before = readDeckFromYDoc(client.window);
    client.window.transact(
      () => writeDeckToYDoc(client.window, change(before), before),
      fromEditor,
    );
  };

  /** Main takes the window's edits (`applyLocalUpdate`), not sent yet (its short send delay). */
  const queue = (client: Client) => {
    for (const update of client.outbox.splice(0)) {
      expect(client.session.applyLocal(update)).toBe("applied");
      follow(client, client.session.addPending(update, undefined));
    }
  };

  /** Main takes the window's edits (`applyLocalUpdate`), and sends them when it may. */
  const take = (client: Client) => {
    queue(client);
    follow(client, client.session.flush());
  };

  /** A write changed `client`'s role (`null`: access removed), as the Worker tells the room. */
  const roleChanged = (client: Client, role: "view" | "comment" | null) => {
    room.core.accessChanged(
      { readAtMicros: start + 1_000_000, roles: [{ userId: client.name, role }] },
      tick(),
    );
  };

  const roomDeck = () => {
    const snapshot = room.core.readSnapshot();
    if (snapshot === null) throw new Error("The room holds no snapshot.");
    return deckFromYjsUpdate(snapshot.update);
  };

  /** Every window's deck and the room's, which must all be the same; answers it. */
  const converged = (clients: ReadonlyArray<Client>) => {
    pump(clients);
    const deck = roomDeck();
    for (const client of clients) {
      expect(readDeckFromYDoc(client.window)).toEqual(deck);
      expect(client.session.state().unsentCount).toBe(0);
    }
    return deck;
  };

  return {
    room,
    base,
    open,
    connect,
    disconnect,
    edit,
    queue,
    take,
    pump,
    converged,
    roomDeck,
    roleChanged,
  };
};

/** `deck` with `change` made to the element `elementId` of slide 1. */
const onElement =
  (elementId: string, change: (element: StudioSlideElement) => StudioSlideElement) =>
  (deck: StudioSlidesDeck) =>
    replaceSlideInDeck(deck, "slide-1", (slide) => ({
      ...slide,
      elements: slide.elements.map((element) =>
        element.id === elementId ? change(element) : element,
      ),
    }));

const typed = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>) =>
  onElement("title", (element) => (element.kind === "text" ? { ...element, paragraphs } : element));

const slideOf = (deck: StudioSlidesDeck, slideId: string) =>
  deck.slides.find((slide) => slide.id === slideId);

const textOf = (deck: StudioSlidesDeck) => {
  const title = slideOf(deck, "slide-1")?.elements.find((element) => element.id === "title");
  return title?.kind === "text"
    ? title.paragraphs.map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    : [];
};

describe("a Space deck through the room, with real client sessions", () => {
  it("merges two people's simultaneous edits: typing in one box, moving and adding slides", () => {
    const { base, open, connect, edit, take, converged } = deckRoom();
    const ada = open("ada", base);
    const bram = open("bram", base);
    connect(ada, [ada, bram]);
    connect(bram, [ada, bram]);
    expect(ada.session.state()).toMatchObject({ status: "live", synced: true, canEdit: true });
    expect(bram.session.state()).toMatchObject({ status: "live", synced: true, canEdit: true });

    // Each edits before seeing the other's edit.
    edit(ada, typed([{ runs: [{ text: "Launch plan for 2027" }] }]));
    edit(
      ada,
      onElement("badge", (element) => ({ ...element, x: 600 })),
    );
    edit(bram, typed([{ runs: [{ text: "Our Launch plan" }] }]));
    edit(
      bram,
      onElement("badge", (element) => ({ ...element, rotation: 30 })),
    );
    edit(bram, (deck) => ({
      ...deck,
      slides: [...deck.slides, { id: "slide-bram", title: "Bram's", elements: [] }],
    }));
    take(ada);
    take(bram);

    const deck = converged([ada, bram]);
    expect(textOf(deck)).toEqual(["Our Launch plan for 2027"]);
    expect(slideOf(deck, "slide-1")?.elements[1]).toMatchObject({ x: 600, rotation: 30 });
    expect(deck.slides.map((slide) => slide.id)).toEqual(["slide-1", "slide-2", "slide-bram"]);
  });

  it("keeps offline edits on the computer and sends them on reconnect, both sides kept", () => {
    const { base, open, connect, disconnect, edit, take, pump, converged } = deckRoom();
    const ada = open("ada", base);
    const bram = open("bram", base);
    connect(ada, [ada, bram]);
    connect(bram, [ada, bram]);

    disconnect(ada);
    expect(ada.session.state().status).toBe("offline");
    edit(ada, typed([{ runs: [{ text: "Launch plan, draft" }] }]));
    edit(ada, (deck) => ({
      ...deck,
      slides: [...deck.slides, { id: "slide-ada", title: "Offline", elements: [] }],
    }));
    take(ada);
    // Queued here: the room has none of it yet.
    expect(ada.session.state().unsentCount).toBe(2);

    edit(
      bram,
      onElement("badge", (element) => ({ ...element, y: 300 })),
    );
    edit(bram, (deck) => ({ ...deck, slides: [deck.slides[1]!, deck.slides[0]!] }));
    take(bram);
    pump([bram]);

    connect(ada, [ada, bram]);
    const deck = converged([ada, bram]);
    expect(textOf(deck)).toEqual(["Launch plan, draft"]);
    expect(slideOf(deck, "slide-1")?.elements[1]).toMatchObject({ y: 300 });
    // Bram's move and Ada's new slide both kept; their order is Yjs's, the same everywhere.
    expect(deck.slides.map((slide) => slide.id).toSorted()).toEqual(
      ["slide-1", "slide-2", "slide-ada"].toSorted(),
    );
    expect(deck.slides.indexOf(slideOf(deck, "slide-2")!)).toBeLessThan(
      deck.slides.indexOf(slideOf(deck, "slide-1")!),
    );
  });

  it("opens cold from this computer's copy without the room, then syncs once connected", () => {
    const { base, open, connect, edit, take, converged } = deckRoom();
    const bram = open("bram", base);
    connect(bram, [bram]);
    // Ada had the deck before; Bram edits since.
    const adaCached = Y.encodeStateAsUpdate(bram.window);
    edit(bram, typed([{ runs: [{ text: "Launch plan v2" }] }]));
    take(bram);

    const ada = open("ada", adaCached);
    // Before any connection: the cached deck, editable, nothing waits for the room.
    expect(ada.session.state()).toMatchObject({
      status: "connecting",
      synced: false,
      canEdit: true,
    });
    expect(readDeckFromYDoc(ada.window)).toEqual(baseDeck);
    edit(
      ada,
      onElement("badge", (element) => ({ ...element, x: 900 })),
    );
    take(ada);
    expect(ada.session.state().unsentCount).toBe(1);

    connect(ada, [ada, bram]);
    expect(ada.session.state().synced).toBe(true);
    const deck = converged([ada, bram]);
    expect(textOf(deck)).toEqual(["Launch plan v2"]);
    expect(slideOf(deck, "slide-1")?.elements[1]).toMatchObject({ x: 900 });
  });

  it("drops an editor's unsent edits once their role is lowered, and starts their copy again from the room's", () => {
    const { open, connect, edit, queue, pump, roomDeck, roleChanged, base } = deckRoom();
    const ada = open("ada", base);
    const bram = open("bram", base);
    connect(ada, [ada, bram]);
    connect(bram, [ada, bram]);
    // Ada types and moves a box; main holds the edits for its short send delay.
    edit(ada, typed([{ runs: [{ text: "Launch plan, Ada's draft" }] }]));
    edit(
      ada,
      onElement("badge", (element) => ({ ...element, x: 700 })),
    );
    queue(ada);
    expect(ada.session.state().unsentCount).toBe(2);
    const shownBefore = ada.window;

    roleChanged(ada, "comment");
    pump([ada, bram]);
    // Never a conflict to rescue: the edits go, and the copy is the room's again.
    expect(ada.session.state()).toMatchObject({
      status: "live",
      role: "comment",
      canEdit: false,
      synced: true,
      unsentCount: 0,
      unsentConflict: null,
      hasUnsentRescue: false,
    });
    expect(ada.window).not.toBe(shownBefore);
    expect(readDeckFromYDoc(ada.window)).toEqual(baseDeck);
    expect(roomDeck()).toEqual(baseDeck);
    expect(readDeckFromYDoc(bram.window)).toEqual(baseDeck);
    // Nothing more is sent, and an edit made now is refused here, never written.
    pump([ada, bram]);
    expect(ada.session.flush().frames).toEqual([]);
    edit(ada, typed([{ runs: [{ text: "Too late" }] }]));
    const [late] = ada.outbox.splice(0);
    expect(ada.session.applyLocal(late!)).toBe("refused");
    expect(roomDeck()).toEqual(baseDeck);
  });

  it("refuses an edit sent just after the role is lowered, never storing it, and ignores that late refusal", () => {
    const { open, connect, edit, take, pump, roomDeck, roleChanged, base } = deckRoom();
    const ada = open("ada", base);
    connect(ada, [ada]);
    // The role goes down in the room before Ada's window hears it, and her edit goes out.
    roleChanged(ada, "view");
    edit(ada, typed([{ runs: [{ text: "Sent too late" }] }]));
    take(ada);
    expect(ada.socket?.frames.map((frame) => frame.kind)).toContain("Error");
    // The lowered role drops the edit first; the room's refusal of it after changes nothing.
    pump([ada]);
    expect(ada.session.state()).toMatchObject({
      role: "view",
      canEdit: false,
      synced: true,
      unsentCount: 0,
      problem: null,
      unsentConflict: null,
    });
    expect(readDeckFromYDoc(ada.window)).toEqual(baseDeck);
    expect(roomDeck()).toEqual(baseDeck);
  });

  it("keeps an editor's unsent edits for a rescue when access is removed while open, and saves them as a new private deck", () => {
    const { open, connect, edit, queue, roomDeck, roleChanged, base } = deckRoom();
    const ada = open("ada", base);
    connect(ada, [ada]);
    edit(ada, typed([{ runs: [{ text: "Launch plan, rescued" }] }]));
    edit(ada, (deck) => ({
      ...deck,
      slides: [...deck.slides, { id: "slide-ada", title: "Kept", elements: [] }],
    }));
    queue(ada);
    roleChanged(ada, null);
    expect(ada.socket?.closedWith?.code).toBe(docSyncCloseCodes.accessEnded);
    // As `DocSync.ts` ends it: the edits kept, never dropped.
    expect(ada.session.end("access-ended")).toBe(true);
    expect(ada.session.state()).toMatchObject({
      status: "access-ended",
      hasUnsentRescue: true,
      unsentCount: 2,
    });
    expect(ada.session.dropsRefusedEdits()).toBe(false);
    expect(roomDeck()).toEqual(baseDeck);

    // Save as a new private deck (`docRescue.ts`): a new, empty deck's room takes the copy.
    const copyId = "33333333-3333-4333-8333-333333333333";
    const copyRoom = makeRoom({ docId: copyId });
    const socket = copyRoom.connect("edit", {
      userId: "ada",
      sessionId: "session-ada-copy",
      kind: "slides",
      now: start + 500,
    });
    const upload = makeDocRescueUpload(ada.session.encode());
    let outcome: "done" | "failed" | null = null;
    for (let seen = 0; outcome === null && seen < socket.frames.length; seen += 1) {
      const step = upload.receive(encodeDocSyncFrame(socket.frames[seen]!));
      if (step.kind === "send") copyRoom.core.receive(socket, step.frame, start + 501 + seen);
      else if (step.kind === "done" || step.kind === "failed") outcome = step.kind;
    }
    expect(outcome).toBe("done");
    const copied = copyRoom.core.readSnapshot();
    if (copied === null) throw new Error("The copy's room holds nothing.");
    const deck = deckFromYjsUpdate(copied.update);
    expect(textOf(deck)).toEqual(["Launch plan, rescued"]);
    expect(deck.slides.map((slide) => slide.id)).toEqual(["slide-1", "slide-2", "slide-ada"]);
  });
});
