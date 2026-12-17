import { commentMarkAttrKey, docYjsFragmentName } from "@zeke/doc-format";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { projectionMaxWaitMs } from "../src/docs/docProjectionSchedule.ts";
import { type DocCommentMarkRequest, docMaxCommentMarkBytes } from "../src/docs/docRoomCore.ts";
import { docId, frame, makeRoom, start, workspaceId } from "./testDocRoom.ts";

/**
 * The doc room marking a comment's text for a commenter: only the mark's
 * formatting is stored and relayed, never a rewrite, and the commenter
 * still cannot send an update of their own.
 */

/** An editor's doc: a paragraph of known text and an element no schema knows. */
const editorDoc = () => {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment(docYjsFragmentName);
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  const mystery = new Y.XmlElement("mysteryWidget");
  doc.transact(() => {
    fragment.insert(0, [paragraph, mystery]);
    paragraph.setAttribute("blockId", "b-1");
    paragraph.insert(0, [text]);
    text.insert(0, "Ship on March 3");
    mystery.setAttribute("payload", "keep me");
  });
  return { doc, text, mystery };
};

const anchorEnd = (text: Y.XmlText, index: number) =>
  Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, index));

/** A room holding the editor's doc, with an editor, a commenter and a viewer connected. */
const roomWithDoc = () => {
  const room = makeRoom();
  const editor = room.connect("edit");
  const commenter = room.connect("comment");
  const viewer = room.connect("view");
  const written = editorDoc();
  room.core.receive(
    editor,
    frame({ kind: "Update", clientSeq: 1, update: Y.encodeStateAsUpdate(written.doc) }),
    start + 1,
  );
  for (const socket of [editor, commenter, viewer]) {
    socket.frames.splice(0);
  }
  return { room, editor, commenter, viewer, ...written };
};

const request = (
  text: Y.XmlText,
  from: number,
  to: number,
  changes: Partial<DocCommentMarkRequest> = {},
): DocCommentMarkRequest => ({
  workspaceId,
  docId,
  commentId: "c-1",
  anchorStart: anchorEnd(text, from),
  anchorEnd: anchorEnd(text, to),
  ...changes,
});

/** The room's stored doc, read into a fresh Y.Doc. */
const storedDoc = (room: ReturnType<typeof makeRoom>) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, room.storage.readSnapshot());
  return doc;
};

describe("a doc room's comment mark", () => {
  it("stores and relays only the mark to everyone, and still refuses the commenter's own update", () => {
    const { room, editor, commenter, viewer, doc, text } = roomWithDoc();
    const rowsBefore = room.storage.totals().rows;
    const editorBefore = room.core.readSnapshot()?.lastEditedBy;

    expect(room.core.addCommentMark(request(text, 8, 15), start + 2)).toBe(true);

    expect(room.storage.totals().rows).toBe(rowsBefore + 1);
    // A comment's mark is no edit: who made the latest edit stays.
    expect(room.core.readSnapshot()?.lastEditedBy).toBe(editorBefore);
    expect(editorBefore).not.toBeNull();
    for (const socket of [editor, commenter, viewer]) {
      expect(socket.frames.map((sent) => sent.kind)).toEqual(["Update"]);
    }
    const relayed = commenter.frames[0];
    if (relayed?.kind !== "Update") {
      throw new Error("The room relayed no update.");
    }
    // The editor's own doc takes the relayed update and reads the mark.
    Y.applyUpdate(doc, relayed.update);
    const mark = { [commentMarkAttrKey("c-1")]: { commentId: "c-1" } };
    expect(text.toDelta()).toEqual([
      { insert: "Ship on " },
      { insert: "March 3", attributes: mark },
    ]);
    const stored = storedDoc(room).getXmlFragment(docYjsFragmentName);
    expect(stored.toJSON()).toBe(doc.getXmlFragment(docYjsFragmentName).toJSON());

    // The commenter's own change is still refused, never stored or relayed.
    const sneaky = new Y.Doc();
    Y.applyUpdate(sneaky, room.storage.readSnapshot());
    const before = Y.encodeStateVector(sneaky);
    const sneakyParagraph = sneaky.getXmlFragment(docYjsFragmentName).get(0);
    const sneakyText = sneakyParagraph instanceof Y.XmlElement ? sneakyParagraph.get(0) : undefined;
    if (!(sneakyText instanceof Y.XmlText)) {
      throw new Error("The stored doc has no paragraph text.");
    }
    sneakyText.insert(0, "Not ");
    const rowsAfterMark = room.storage.totals().rows;
    editor.frames.splice(0);
    room.core.receive(
      commenter,
      frame({ kind: "Update", clientSeq: 4, update: Y.encodeStateAsUpdate(sneaky, before) }),
      start + 3,
    );
    expect(commenter.frames.at(-1)).toMatchObject({ kind: "Error", code: "read_only" });
    expect(room.storage.totals().rows).toBe(rowsAfterMark);
    expect(editor.frames).toEqual([]);
  });

  it("leaves content the schema does not know untouched", () => {
    const { room, text, mystery } = roomWithDoc();
    expect(room.core.addCommentMark(request(text, 0, 4), start + 2)).toBe(true);
    const stored = storedDoc(room).getXmlFragment(docYjsFragmentName);
    expect(stored.length).toBe(2);
    expect(stored.get(1)?.toJSON()).toBe(mystery.toJSON());
    const paragraph = stored.get(0);
    expect(paragraph instanceof Y.XmlElement && paragraph.getAttribute("blockId")).toBe("b-1");
  });

  it("changes nothing for an anchor it cannot use, another doc, or a deleted doc", () => {
    const { room, editor, text } = roomWithDoc();
    const snapshot = room.storage.readSnapshot();
    const refused: Array<DocCommentMarkRequest> = [
      request(text, 4, 4),
      request(text, 8, 2),
      request(text, 0, 4, { anchorStart: new Uint8Array([255, 255, 1]) }),
      request(text, 0, 4, { anchorStart: new Uint8Array() }),
      request(text, 0, 4, { docId: "33333333-3333-4333-8333-333333333333" }),
      request(text, 0, 4, { workspaceId: "44444444-4444-4444-8444-444444444444" }),
    ];
    for (const each of refused) {
      expect(room.core.addCommentMark(each, start + 2)).toBe(false);
    }
    expect(room.storage.readSnapshot()).toEqual(snapshot);
    expect(editor.frames).toEqual([]);

    room.core.docDeleted();
    expect(room.core.addCommentMark(request(text, 0, 4), start + 3)).toBe(false);
  });

  it("refuses a room that never held a doc", () => {
    const room = makeRoom();
    const { text } = editorDoc();
    expect(room.core.addCommentMark(request(text, 0, 4), start)).toBe(false);
    expect(room.storage.totals().rows).toBe(0);
  });

  it("owes no projection and leaves the doc's edit time alone", () => {
    const { room, text } = roomWithDoc();
    const due = room.core.takeProjection(start + 1 + projectionMaxWaitMs);
    if (due === null) {
      throw new Error("The editor's update owed no projection.");
    }
    room.core.projectionDone(due, true, start + 1 + projectionMaxWaitMs);
    const editedAt = room.storage.readMeta()?.updatedAt;
    const projection = room.storage.projection();

    const markedAt = start + 2 * projectionMaxWaitMs;
    expect(room.core.addCommentMark(request(text, 0, 4), markedAt)).toBe(true);

    expect(room.storage.readMeta()?.updatedAt).toBe(editedAt);
    expect(room.storage.projection()).toEqual(projection);
    expect(room.core.takeProjection(markedAt + 10 * projectionMaxWaitMs)).toBeNull();
  });

  it("adds no mark past the comment headroom, and editors can still write", () => {
    expect(docMaxCommentMarkBytes).toBeLessThan(docMaxEncodedBytes);
    const room = makeRoom();
    const editor = room.connect("edit");
    // A doc just under the headroom: one long paragraph, sized to the byte.
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    doc.transact(() => {
      doc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);
      paragraph.insert(0, [text]);
      text.insert(0, "x".repeat(docMaxCommentMarkBytes - 100));
    });
    const target = docMaxCommentMarkBytes - 4;
    for (let tries = 0; tries < 4; tries += 1) {
      const short = target - Y.encodeStateAsUpdate(doc).length;
      if (short > 0) {
        text.insert(text.length, "y".repeat(short));
      }
    }
    expect(room.storage.append(Y.encodeStateAsUpdate(doc), start + 1)).toEqual({
      kind: "stored",
    });
    expect(room.storage.readSnapshot().length).toBeLessThanOrEqual(docMaxCommentMarkBytes);
    const snapshot = room.storage.readSnapshot();
    editor.frames.splice(0);

    expect(room.core.addCommentMark(request(text, 0, 4), start + 2)).toBe(false);
    expect(room.storage.readSnapshot()).toEqual(snapshot);
    expect(editor.frames).toEqual([]);

    // The editor still has the last 15% of the limit to write in.
    const before = Y.encodeStateVector(doc);
    text.insert(0, "More text. ");
    expect(room.storage.append(Y.encodeStateAsUpdate(doc, before), start + 3)).toEqual({
      kind: "stored",
    });
  });
});
