import {
  deckCommentTextRange,
  deckRootNames,
  deckToYjsUpdate,
  readDeckCommentAnchors,
  readDeckFromYDoc,
  writeDeckToYDoc,
} from "@zeke/doc-format/deck";
import { docYjsFragmentName } from "@zeke/doc-format";
import { docMaxEncodedBytes, type DocSyncFrame } from "@zeke/shared/docSyncProtocol";
import {
  defaultStudioSlideTheme,
  replaceSlideInDeck,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { DocKindCommentAnchor } from "../src/docs/docCommentAnchors.ts";
import { type DocCommentMarkRequest, docMaxCommentMarkBytes } from "../src/docs/docRoomCore.ts";
import { docId, type FakeSocket, frame, makeRoom, start, workspaceId } from "./testDocRoom.ts";

/**
 * Comments on a Space deck in the real `DocRoomCore`: the room writes only
 * a comment's anchor (its id, slide, object and text range) for a
 * commenter, who still cannot change the deck; the anchors sit outside
 * an editor's undo, follow the text an editor types at the same time,
 * and drop out when what they stand on is deleted. No comment text ever
 * reaches the room, its stored bytes or anyone connected.
 */

/** Text no comment anchor may hold: a comment's body lives in Postgres only. */
const commentText = "Is March final? Only commenters read this.";

const deck: StudioSlidesDeck = {
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: defaultStudioSlideTheme,
  slides: [
    {
      id: "slide-1",
      title: "Roadmap",
      elements: [
        {
          id: "title",
          kind: "text",
          x: 96,
          y: 40,
          width: 1088,
          height: 100,
          paragraphs: [{ runs: [{ text: "Ship in March" }] }],
        },
        {
          id: "badge",
          kind: "shape",
          shape: "rect",
          x: 40,
          y: 400,
          width: 200,
          height: 80,
          fill: "#5b6b8c",
        },
      ],
    },
    { id: "slide-2", elements: [] },
  ],
};

const commentIds = {
  slide: "aaaaaaaa-1111-4111-8111-111111111111",
  badge: "bbbbbbbb-2222-4222-8222-222222222222",
  text: "cccccccc-3333-4333-8333-333333333333",
} as const;

const titleOf = (ydoc: Y.Doc): Y.Text => {
  const slide = ydoc.getMap<Y.Map<Y.Map<Y.Map<unknown>>>>(deckRootNames.slides).get("slide-1");
  const text = slide?.get("elements")?.get("title")?.get("paragraphs");
  if (!(text instanceof Y.Text)) throw new Error("No title text.");
  return text;
};

/** The editor's `ydoc` with its title's first paragraph made `text`, as its editor writes it. */
const retitle = (ydoc: Y.Doc, text: string, origin?: unknown) => {
  const before = Y.encodeStateVector(ydoc);
  const read = readDeckFromYDoc(ydoc);
  const next = replaceSlideInDeck(read, "slide-1", (slide) => ({
    ...slide,
    elements: slide.elements.map((element) =>
      element.id === "title" && element.kind === "text"
        ? { ...element, paragraphs: [{ runs: [{ text }] }] }
        : element,
    ),
  }));
  ydoc.transact(() => writeDeckToYDoc(ydoc, next, read), origin);
  return Y.encodeStateAsUpdate(ydoc, before);
};

/** `ydoc` with `change` written, as its editor writes it; the update it made. */
const edit = (ydoc: Y.Doc, change: (deck: StudioSlidesDeck) => StudioSlidesDeck) => {
  const before = Y.encodeStateVector(ydoc);
  const read = readDeckFromYDoc(ydoc);
  writeDeckToYDoc(ydoc, change(read), read);
  return Y.encodeStateAsUpdate(ydoc, before);
};

/** Applies to `ydoc` every update the room relayed to `socket` from `from` on. */
const deliver = (socket: FakeSocket, ydoc: Y.Doc, from: number) => {
  for (const sent of socket.frames.slice(from)) {
    if (sent.kind === "Update" || sent.kind === "SyncStep2")
      Y.applyUpdate(ydoc, sent.update, "remote");
  }
  return socket.frames.length;
};

/** A deck room with an editor (holding the deck in `editorDoc`), a commenter and a viewer. */
const deckRoom = () => {
  const room = makeRoom();
  const editor = room.connect("edit", { kind: "slides" });
  const commenter = room.connect("comment", { kind: "slides" });
  const viewer = room.connect("view", { kind: "slides" });
  const editorDoc = new Y.Doc();
  Y.applyUpdate(editorDoc, deckToYjsUpdate(deck));
  let clientSeq = 0;
  let now = start + 1;
  const send = (socket: FakeSocket, update: Uint8Array) => {
    clientSeq += 1;
    now += 1;
    room.core.receive(socket, frame({ kind: "Update", clientSeq, update }), now);
  };
  send(editor, Y.encodeStateAsUpdate(editorDoc));
  const anchor = (commentId: string, at: DocKindCommentAnchor) => {
    now += 1;
    const request: DocCommentMarkRequest = { workspaceId, docId, commentId, anchor: at };
    return room.core.addCommentMark(request, now);
  };
  /** The room's stored deck, read into a fresh Y.Doc. */
  const stored = () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, room.storage.readSnapshot());
    return ydoc;
  };
  return { room, editor, commenter, viewer, editorDoc, send, anchor, stored };
};

const textOf = (ydoc: Y.Doc, commentId: string) => {
  const range = readDeckCommentAnchors(ydoc).get(commentId)?.range;
  return range === undefined || range === null
    ? null
    : titleOf(ydoc).toJSON().slice(range.from, range.to);
};

/** Every byte a socket received in updates, as text to search. */
const receivedBytes = (frames: ReadonlyArray<DocSyncFrame>) =>
  frames
    .flatMap((sent) => (sent.kind === "Update" || sent.kind === "SyncStep2" ? [sent.update] : []))
    .map((update) => Buffer.from(update).toString("latin1"))
    .join("");

describe("a deck room's comment anchors", () => {
  it("anchors a slide, an object and text while an editor types in the same box", () => {
    const { room, editor, commenter, editorDoc, send, anchor, stored } = deckRoom();
    // The editor types before seeing any anchor.
    const typedEarly = retitle(editorDoc, "Ship in early March");

    // The commenter's anchors are made against what the room holds.
    const roomDoc = stored();
    const range = deckCommentTextRange(titleOf(roomDoc), 8, 13);
    expect(titleOf(roomDoc).toJSON().slice(8, 13)).toBe("March");
    const seenBefore = editor.frames.length;
    const commenterSeen = commenter.frames.length;
    expect(anchor(commentIds.slide, { kind: "slide", slideId: "slide-1" })).toBe(true);
    expect(
      anchor(commentIds.badge, { kind: "slide", slideId: "slide-1", elementId: "badge" }),
    ).toBe(true);
    expect(
      anchor(commentIds.text, { kind: "slide", slideId: "slide-1", elementId: "title", range }),
    ).toBe(true);
    // Each anchor was relayed to everyone, the commenter included.
    expect(editor.frames.slice(seenBefore).map((sent) => sent.kind)).toEqual([
      "Update",
      "Update",
      "Update",
    ]);
    expect(commenter.frames.slice(commenterSeen).map((sent) => sent.kind)).toEqual([
      "Update",
      "Update",
      "Update",
    ]);

    send(editor, typedEarly);
    expect(editor.frames.at(-1)).toMatchObject({ kind: "Ack" });
    deliver(editor, editorDoc, seenBefore);
    // Typing inside the range, after the anchors arrived.
    send(editor, retitle(editorDoc, "Ship in early Ma-rch"));

    const final = stored();
    expect(titleOf(final).toJSON()).toBe(titleOf(editorDoc).toJSON());
    expect(textOf(final, commentIds.text)).toBe("Ma-rch");
    expect(textOf(editorDoc, commentIds.text)).toBe("Ma-rch");
    expect(readDeckCommentAnchors(final)).toEqual(readDeckCommentAnchors(editorDoc));
    expect(readDeckCommentAnchors(final).get(commentIds.slide)).toEqual({
      slideId: "slide-1",
      elementId: null,
      range: null,
    });
    expect(readDeckCommentAnchors(final).get(commentIds.badge)).toEqual({
      slideId: "slide-1",
      elementId: "badge",
      range: null,
    });
    // The deck itself reads as the editor wrote it.
    expect(readDeckFromYDoc(final)).toEqual(readDeckFromYDoc(editorDoc));
    expect(room.core.readSnapshot()?.lastEditedBy).toBe("user-edit");
  });

  it("still refuses the commenter's own change to the deck", () => {
    const { room, editor, commenter, send, anchor, stored } = deckRoom();
    expect(anchor(commentIds.slide, { kind: "slide", slideId: "slide-1" })).toBe(true);
    const rows = room.storage.totals().rows;
    const sneaky = stored();
    const before = Y.encodeStateVector(sneaky);
    retitle(sneaky, "Ship never");
    sneaky.getMap(deckRootNames.commentAnchors).set("forged", { slideId: "slide-2" });
    editor.frames.splice(0);
    send(commenter, Y.encodeStateAsUpdate(sneaky, before));
    expect(commenter.frames.at(-1)).toMatchObject({ kind: "Error", code: "read_only" });
    expect(room.storage.totals().rows).toBe(rows);
    expect(editor.frames).toEqual([]);
    expect([...readDeckCommentAnchors(stored()).keys()]).toEqual([commentIds.slide]);
  });

  it("keeps anchors through an editor's undo and redo", () => {
    const { editor, editorDoc, send, anchor, stored } = deckRoom();
    const tracked = Symbol("space deck edit");
    const undo = new Y.UndoManager(
      [
        editorDoc.getMap(deckRootNames.meta),
        editorDoc.getArray(deckRootNames.slideOrder),
        editorDoc.getMap(deckRootNames.slides),
      ],
      { trackedOrigins: new Set([tracked]), captureTimeout: Number.POSITIVE_INFINITY },
    );
    send(editor, retitle(editorDoc, "Ship in early March", tracked));
    undo.stopCapturing();
    send(
      editor,
      (() => {
        const before = Y.encodeStateVector(editorDoc);
        editorDoc.transact(() => {
          const read = readDeckFromYDoc(editorDoc);
          writeDeckToYDoc(
            editorDoc,
            replaceSlideInDeck(read, "slide-1", (slide) => ({
              ...slide,
              elements: slide.elements.filter((element) => element.id !== "badge"),
            })),
            read,
          );
        }, tracked);
        return Y.encodeStateAsUpdate(editorDoc, before);
      })(),
    );
    const seen = editor.frames.length;
    const roomDoc = stored();
    expect(
      anchor(commentIds.text, {
        kind: "slide",
        slideId: "slide-1",
        elementId: "title",
        range: deckCommentTextRange(titleOf(roomDoc), 14, 19),
      }),
    ).toBe(true);
    expect(anchor(commentIds.slide, { kind: "slide", slideId: "slide-1" })).toBe(true);
    deliver(editor, editorDoc, seen);
    expect(textOf(editorDoc, commentIds.text)).toBe("March");

    for (const step of [() => undo.undo(), () => undo.undo(), () => undo.redo()]) {
      const before = Y.encodeStateVector(editorDoc);
      expect(step()).not.toBeNull();
      send(editor, Y.encodeStateAsUpdate(editorDoc, before));
      expect(editor.frames.at(-1)).toMatchObject({ kind: "Ack" });
      const now = stored();
      expect([...now.getMap(deckRootNames.commentAnchors).keys()].toSorted()).toEqual(
        [commentIds.slide, commentIds.text].toSorted(),
      );
      expect(textOf(now, commentIds.text)).toBe("March");
    }
    undo.destroy();
  });

  it("drops the anchors of a deleted object, then of a deleted slide", () => {
    const { editor, editorDoc, send, anchor, stored } = deckRoom();
    expect(anchor(commentIds.slide, { kind: "slide", slideId: "slide-1" })).toBe(true);
    expect(
      anchor(commentIds.badge, { kind: "slide", slideId: "slide-1", elementId: "badge" }),
    ).toBe(true);
    deliver(editor, editorDoc, 0);
    send(
      editor,
      edit(editorDoc, (read) =>
        replaceSlideInDeck(read, "slide-1", (slide) => ({
          ...slide,
          elements: slide.elements.filter((element) => element.id !== "badge"),
        })),
      ),
    );
    expect([...readDeckCommentAnchors(stored()).keys()]).toEqual([commentIds.slide]);
    send(
      editor,
      edit(editorDoc, (read) => ({
        ...read,
        slides: read.slides.filter((slide) => slide.id !== "slide-1"),
      })),
    );
    expect(readDeckCommentAnchors(stored()).size).toBe(0);
    // The room anchors nothing on what is gone.
    expect(anchor(commentIds.text, { kind: "slide", slideId: "slide-1" })).toBe(false);
  });

  it("sends a viewer and stores no comment text, only where each comment stands", () => {
    const { room, viewer, editor, anchor, stored } = deckRoom();
    expect(anchor(commentIds.slide, { kind: "slide", slideId: "slide-1" })).toBe(true);
    expect(
      anchor(commentIds.text, {
        kind: "slide",
        slideId: "slide-1",
        elementId: "title",
        range: deckCommentTextRange(titleOf(stored()), 8, 13),
      }),
    ).toBe(true);
    // A viewer joining late syncs the whole deck, anchors included.
    const late = room.connect("view", { kind: "slides", userId: "late", sessionId: "s-late" });
    room.core.receive(
      late,
      frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(new Y.Doc()) }),
      start + 50,
    );
    expect(late.frames.map((sent) => sent.kind)).toContain("SyncStep2");
    const stores = Buffer.from(room.storage.readSnapshot()).toString("latin1");
    for (const bytes of [receivedBytes(viewer.frames), receivedBytes(late.frames), stores]) {
      expect(bytes).toContain(commentIds.text);
      expect(bytes).not.toContain(commentText);
      expect(bytes).not.toContain("Only commenters");
    }
    // The anchor's entry holds where it stands, and nothing else.
    const entries: Record<string, object> = stored().getMap(deckRootNames.commentAnchors).toJSON();
    expect(Object.keys(entries).toSorted()).toEqual([commentIds.slide, commentIds.text].toSorted());
    expect(entries[commentIds.slide]).toEqual({ slideId: "slide-1" });
    expect(Object.keys(entries[commentIds.text] ?? {}).toSorted()).toEqual([
      "elementId",
      "range",
      "slideId",
    ]);
    expect(editor.frames.filter((sent) => sent.kind === "Error")).toEqual([]);
  });

  it("stores and sends a text range's positions alone, never bytes sent after them", () => {
    const { room, viewer, anchor, stored } = deckRoom();
    const title = titleOf(stored());
    const range = deckCommentTextRange(title, 8, 13);
    const secret = new TextEncoder().encode("SECRET COMMENT BODY");
    const padded = (bytes: Uint8Array) => Uint8Array.from([...bytes, ...secret]);
    expect(
      anchor(commentIds.text, {
        kind: "slide",
        slideId: "slide-1",
        elementId: "title",
        range: { start: padded(range.start), end: padded(range.end) },
      }),
    ).toBe(true);
    const stores = Buffer.from(room.storage.readSnapshot()).toString("latin1");
    for (const bytes of [receivedBytes(viewer.frames), stores]) {
      expect(bytes).toContain(commentIds.text);
      expect(bytes).not.toContain("SECRET");
    }
    expect(textOf(stored(), commentIds.text)).toBe(title.toJSON().slice(8, 13));
  });

  it("refuses a request of another kind, and a prose room refuses a deck's", () => {
    const { room, anchor, stored } = deckRoom();
    const snapshot = room.storage.readSnapshot();
    const proseRange = deckCommentTextRange(titleOf(stored()), 0, 4);
    expect(
      room.core.addCommentMark(
        {
          workspaceId,
          docId,
          commentId: commentIds.text,
          anchorStart: proseRange.start,
          anchorEnd: proseRange.end,
        },
        start + 10,
      ),
    ).toBe(false);
    expect(anchor(commentIds.slide, { kind: "slide", slideId: "slide-missing" })).toBe(false);
    expect(anchor(commentIds.slide, { kind: "slide", slideId: "x".repeat(200) })).toBe(false);
    expect(room.storage.readSnapshot()).toEqual(snapshot);

    const prose = makeRoom();
    const proseEditor = prose.connect("edit", { kind: "doc" });
    const proseDoc = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    proseDoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);
    prose.core.receive(
      proseEditor,
      frame({ kind: "Update", clientSeq: 1, update: Y.encodeStateAsUpdate(proseDoc) }),
      start + 1,
    );
    const rows = prose.storage.totals().rows;
    expect(
      prose.core.addCommentMark(
        {
          workspaceId,
          docId,
          commentId: commentIds.slide,
          anchor: { kind: "slide", slideId: "slide-1" },
        },
        start + 2,
      ),
    ).toBe(false);
    expect(prose.storage.totals().rows).toBe(rows);
  });

  it("adds no anchor past the comment headroom, and the editor can still write", () => {
    expect(docMaxCommentMarkBytes).toBeLessThan(docMaxEncodedBytes);
    const room = makeRoom();
    const editor = room.connect("edit", { kind: "slides" });
    // A deck just under the headroom: long speaker notes, sized to the byte.
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, deckToYjsUpdate(deck));
    const slide = ydoc.getMap<Y.Map<unknown>>(deckRootNames.slides).get("slide-2");
    const notes = slide?.get("notes");
    if (!(notes instanceof Y.Text)) throw new Error("No notes.");
    notes.insert(0, "n".repeat(docMaxCommentMarkBytes - 2_000));
    const target = docMaxCommentMarkBytes - 4;
    for (let tries = 0; tries < 4; tries += 1) {
      const short = target - Y.encodeStateAsUpdate(ydoc).length;
      if (short > 0) notes.insert(notes.length, "m".repeat(short));
    }
    expect(room.storage.append(Y.encodeStateAsUpdate(ydoc), start + 1)).toEqual({ kind: "stored" });
    expect(room.storage.readSnapshot().length).toBeLessThanOrEqual(docMaxCommentMarkBytes);
    const snapshot = room.storage.readSnapshot();
    editor.frames.splice(0);

    const refused: DocCommentMarkRequest = {
      workspaceId,
      docId,
      commentId: commentIds.slide,
      anchor: { kind: "slide", slideId: "slide-1" },
    };
    expect(room.core.addCommentMark(refused, start + 2)).toBe(false);
    expect(room.storage.readSnapshot()).toEqual(snapshot);
    expect(editor.frames).toEqual([]);

    const before = Y.encodeStateVector(ydoc);
    notes.insert(0, "More notes. ");
    expect(room.storage.append(Y.encodeStateAsUpdate(ydoc, before), start + 3)).toEqual({
      kind: "stored",
    });
  });
});
