import {
  deckFormatVersionKey,
  deckFromYjsUpdate,
  deckRootNames,
  deckToYjsUpdate,
  readDeckFromYDoc,
  writeDeckToYDoc,
} from "@zeke/doc-format/deck";
import { docKindFormatVersions } from "@zeke/shared/docRules";
import {
  replaceSlideInDeck,
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
  type StudioSlideTextParagraph,
} from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { compactAfterRows, makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { type FakeSocket, frame, makeRoom, start } from "./testDocRoom.ts";

/**
 * A Space deck (`deckYjsLayout.ts` in `@zeke/doc-format`) edited by many
 * people at once on the real `DocRoomCore` and storage: every client sends
 * its own plain Yjs update before seeing anyone else's, the room relays
 * them, and every client and the room end with the same deck.
 */

const baseDeck: StudioSlidesDeck = {
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: {
    background: "#ffffff",
    surface: "#f7f6f3",
    foreground: "#37352f",
    mutedForeground: "#72716e",
    accent: "#5b6b8c",
    border: "#e9e9e7",
    sansFont: "Geist, system-ui, sans-serif",
    serifFont: "Georgia, ui-serif, serif",
    monoFont: "Geist Mono, ui-monospace, monospace",
  },
  slides: [
    {
      id: "slide-1",
      title: "Kickoff",
      notes: "Welcome everyone.",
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

interface Client {
  readonly socket: FakeSocket;
  readonly doc: Y.Doc;
  clientSeq: number;
  seen: number;
}

/** A slides room with `count` editors, each holding the base deck. */
const deckRoom = (count: number) => {
  const room = makeRoom();
  const base = deckToYjsUpdate(baseDeck);
  const clients: Array<Client> = Array.from({ length: count }, (_, index) => {
    const socket = room.connect("edit", {
      userId: `user-${index}`,
      sessionId: `session-${index}`,
      kind: "slides",
    });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, base);
    return { socket, doc, clientSeq: 0, seen: 0 };
  });
  let now = start + 1;
  room.core.receive(clients[0]!.socket, frame({ kind: "Update", clientSeq: 0, update: base }), now);

  /** Sends what `change` made of `client`'s deck, as its editor would, unless `offline`. */
  const edit = (client: Client, change: (deck: StudioSlidesDeck) => StudioSlidesDeck) => {
    const before = Y.encodeStateVector(client.doc);
    const deck = readDeckFromYDoc(client.doc);
    writeDeckToYDoc(client.doc, change(deck), deck);
    return Y.encodeStateAsUpdate(client.doc, before);
  };

  /** Sends `update` from `client` to the room, which acknowledges it. */
  const send = (client: Client, update: Uint8Array) => {
    client.clientSeq += 1;
    now += 1;
    room.core.receive(
      client.socket,
      frame({ kind: "Update", clientSeq: client.clientSeq, update }),
      now,
    );
    expect(client.socket.frames.at(-1)).toEqual({ kind: "Ack", clientSeq: client.clientSeq });
  };

  /** Applies every update the room relayed to each client since it last looked. */
  const deliver = () => {
    for (const client of clients) {
      for (const sent of client.socket.frames.slice(client.seen)) {
        if (sent.kind === "Update") Y.applyUpdate(client.doc, sent.update);
      }
      client.seen = client.socket.frames.length;
    }
  };

  const roomDeck = () => {
    const snapshot = room.core.readSnapshot();
    if (snapshot === null) throw new Error("The room holds no snapshot.");
    return deckFromYjsUpdate(snapshot.update);
  };

  /** Every client's deck and the room's, which must all be the same. */
  const converged = () => {
    deliver();
    const fromRoom = roomDeck();
    for (const client of clients) {
      expect(readDeckFromYDoc(client.doc)).toEqual(fromRoom);
    }
    return fromRoom;
  };

  /** The client at `index`. */
  const client = (index: number): Client => {
    const found = clients[index];
    if (found === undefined) throw new Error(`No client ${index}.`);
    return found;
  };

  return { room, client, edit, send, deliver, converged };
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

const onSlides =
  (change: (slides: ReadonlyArray<StudioSlide>) => ReadonlyArray<StudioSlide>) =>
  (deck: StudioSlidesDeck) => ({ ...deck, slides: change(deck.slides) });

describe("a Space deck's room", () => {
  it("keeps every edit of people at once: different properties of one element and typing in one text box", () => {
    const { client, edit, send, converged } = deckRoom(6);
    // Nobody sees anyone else's edit before sending their own.
    send(
      client(0),
      edit(
        client(0),
        onElement("badge", (element) => ({ ...element, x: 600, y: 300 })),
      ),
    );
    send(
      client(1),
      edit(
        client(1),
        onElement("badge", (element) => ({ ...element, rotation: 30 })),
      ),
    );
    send(
      client(2),
      edit(
        client(2),
        onElement("badge", (element) =>
          element.kind === "shape" ? { ...element, fill: "#c2603f" } : element,
        ),
      ),
    );
    send(client(3), edit(client(3), typed([{ runs: [{ text: "Our launch plan" }] }])));
    send(
      client(4),
      edit(
        client(4),
        typed([{ runs: [{ text: "Launch plan" }, { text: " for 2027", bold: true }] }]),
      ),
    );
    send(
      client(5),
      edit(
        client(5),
        onSlides((slides) =>
          slides.map((slide) =>
            slide.id === "slide-2" ? { ...slide, notes: "Ask for questions." } : slide,
          ),
        ),
      ),
    );

    const deck = converged();
    const [first, second] = deck.slides;
    expect(first?.elements[1]).toMatchObject({ x: 600, y: 300, rotation: 30, fill: "#c2603f" });
    expect(first?.elements[0]).toMatchObject({
      paragraphs: [{ runs: [{ text: "Our launch plan" }, { text: " for 2027", bold: true }] }],
    });
    expect(second?.notes).toBe("Ask for questions.");
  });

  it("ends every client with the same value when two set one property at once", () => {
    const { client, edit, send, converged } = deckRoom(3);
    send(
      client(0),
      edit(
        client(0),
        onElement("badge", (element) => ({ ...element, x: 1 })),
      ),
    );
    send(
      client(1),
      edit(
        client(1),
        onElement("badge", (element) => ({ ...element, x: 2 })),
      ),
    );
    expect([1, 2]).toContain(converged().slides[0]?.elements[1]?.x);
  });

  it("sends an edit made offline on reconnect, keeping both sides' edits", () => {
    const { client, edit, send, deliver, converged } = deckRoom(2);
    const [ada, bram] = [client(0), client(1)];
    // Ada is offline: her edits queue on her computer.
    const queued = [
      edit(ada, typed([{ runs: [{ text: "Launch plan, draft" }] }])),
      edit(
        ada,
        onSlides((slides) => [...slides, { id: "ada-slide", title: "Offline", elements: [] }]),
      ),
    ];
    send(
      bram,
      edit(
        bram,
        onSlides((slides) => [slides[1]!, slides[0]!]),
      ),
    );
    send(bram, edit(bram, typed([{ runs: [{ text: "Launch plan" }], bullet: true }])));
    // Back online, her queue goes out as it is, then she catches up.
    for (const update of queued) send(ada, update);
    deliver();
    const deck = converged();
    // Ada's new slide and Bram's moved one both went after slide 2: Yjs orders them alike everywhere.
    const ids = deck.slides.map((slide) => slide.id);
    expect(ids[0]).toBe("slide-2");
    expect(ids.toSorted()).toEqual(["ada-slide", "slide-1", "slide-2"]);
    expect(deck.slides.find((slide) => slide.id === "slide-1")?.elements[0]).toMatchObject({
      paragraphs: [{ runs: [{ text: "Launch plan, draft" }], bullet: true }],
    });
  });

  it("compacts, then reopens cold with the same deck", () => {
    const { room, client, edit, send, deliver, converged } = deckRoom(2);
    const [ada, bram] = [client(0), client(1)];
    // Each moves the badge in turn, seeing the other's move first.
    for (let step = 1; step <= compactAfterRows; step += 1) {
      const mover = step % 2 === 0 ? ada : bram;
      send(
        mover,
        edit(
          mover,
          onElement("badge", (element) => ({ ...element, x: step })),
        ),
      );
      deliver();
    }
    send(ada, edit(ada, typed([{ runs: [{ text: "Final title" }] }])));
    const deck = converged();
    // The base and the first 49 edits were compacted into one row; two came after.
    expect(room.storage.totals().rows).toBe(3);

    const cold = makeDocRoomStorage(room.sql);
    const reopened = makeDocRoomCore({ storage: cold, sockets: () => [] });
    const snapshot = reopened.readSnapshot();
    expect(snapshot?.kind).toBe("slides");
    expect(deckFromYjsUpdate(snapshot?.update ?? new Uint8Array())).toEqual(deck);
    expect(deck.slides[0]?.elements[1]?.x).toBe(compactAfterRows);
    expect(deck.slides[0]?.elements[0]).toMatchObject({
      paragraphs: [{ runs: [{ text: "Final title" }] }],
    });
  });

  it("refuses an update announcing a deck format it does not know, keeping its stored one", () => {
    const { room, client } = deckRoom(1);
    const stored = room.storage.readMeta()?.formatVersion;
    expect(stored).toBe(docKindFormatVersions.slides);
    for (const [clientSeq, version] of [
      [1, docKindFormatVersions.slides + 1],
      [2, 2 ** 53 - 1],
    ] as const) {
      const doc = new Y.Doc();
      doc.getMap(deckRootNames.meta).set(deckFormatVersionKey(version), true);
      room.core.receive(
        client(0).socket,
        frame({ kind: "Update", clientSeq, update: Y.encodeStateAsUpdate(doc) }),
        start + 10 + clientSeq,
      );
      expect(client(0).socket.frames.at(-1)).toMatchObject({
        kind: "Error",
        code: "invalid_frame",
        clientSeq,
      });
    }
    expect(room.storage.readMeta()?.formatVersion).toBe(stored);
    const snapshot = room.core.readSnapshot();
    expect(deckFromYjsUpdate(snapshot?.update ?? new Uint8Array())).toEqual(baseDeck);
  });
});
