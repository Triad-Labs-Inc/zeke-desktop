import {
  decodeDocSyncFrame,
  docSyncProtocolVersion,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import { assert, describe, it } from "vitest";
import * as Y from "yjs";
import { docRescueUploadSeq, isRescueCopyTooLarge, makeDocRescueUpload } from "../src/docRescue.ts";
import { docMaxUpdateBytes } from "../src/docSyncRules.ts";

const hello = (role: "view" | "comment" | "edit") =>
  encodeDocSyncFrame({
    kind: "Hello",
    protocolVersion: docSyncProtocolVersion,
    role,
    formatVersion: 1,
    maxDocBytes: 1_500_000,
  });

const ack = (clientSeq: number) => encodeDocSyncFrame({ kind: "Ack", clientSeq });

const refusal = encodeDocSyncFrame({ kind: "Error", code: "read_only", message: "No." });

const copy = () => {
  const ydoc = new Y.Doc();
  ydoc.getText("t").insert(0, "Rescued");
  return Y.encodeStateAsUpdate(ydoc);
};

describe("makeDocRescueUpload", () => {
  it("sends the whole copy as one Update once the room says edit, and is done at its Ack", () => {
    const update = copy();
    const upload = makeDocRescueUpload(update);
    const sent = upload.receive(hello("edit"));
    if (sent.kind !== "send") throw new Error("Nothing sent");
    assert.deepStrictEqual(decodeDocSyncFrame(sent.frame), {
      kind: "Update",
      clientSeq: docRescueUploadSeq,
      update,
    });
    const syncStep1 = encodeDocSyncFrame({
      kind: "SyncStep1",
      stateVector: Y.encodeStateVector(new Y.Doc()),
    });
    assert.deepStrictEqual(upload.receive(syncStep1), { kind: "wait" });
    assert.deepStrictEqual(upload.receive(ack(docRescueUploadSeq)), { kind: "done" });
  });

  it("sends once, however many times the room says hello", () => {
    const upload = makeDocRescueUpload(copy());
    assert.strictEqual(upload.receive(hello("edit")).kind, "send");
    assert.deepStrictEqual(upload.receive(hello("edit")), { kind: "wait" });
  });

  it("waits past an Ack for another frame, and past what it cannot read", () => {
    const upload = makeDocRescueUpload(copy());
    upload.receive(hello("edit"));
    assert.deepStrictEqual(upload.receive(ack(docRescueUploadSeq + 1)), { kind: "wait" });
    assert.deepStrictEqual(upload.receive(Uint8Array.from([255])), { kind: "wait" });
  });

  it("fails when the person may not edit the new doc", () => {
    assert.deepStrictEqual(makeDocRescueUpload(copy()).receive(hello("view")), {
      kind: "failed",
    });
    assert.deepStrictEqual(makeDocRescueUpload(copy()).receive(hello("comment")), {
      kind: "failed",
    });
  });

  it("fails at the room's error", () => {
    const upload = makeDocRescueUpload(copy());
    upload.receive(hello("edit"));
    assert.deepStrictEqual(upload.receive(refusal), { kind: "failed" });
  });

  it("waits past an Ack that came before the update was sent", () => {
    const upload = makeDocRescueUpload(copy());
    assert.deepStrictEqual(upload.receive(ack(docRescueUploadSeq)), { kind: "wait" });
    assert.strictEqual(upload.receive(hello("edit")).kind, "send");
    assert.deepStrictEqual(upload.receive(ack(docRescueUploadSeq)), { kind: "done" });
  });

  it("stays done whatever the room sends after the Ack", () => {
    const upload = makeDocRescueUpload(copy());
    upload.receive(hello("edit"));
    upload.receive(ack(docRescueUploadSeq));
    assert.deepStrictEqual(upload.receive(refusal), { kind: "done" });
    assert.deepStrictEqual(upload.receive(hello("edit")), { kind: "done" });
  });

  it("stays failed whatever the room sends after a refusal", () => {
    const upload = makeDocRescueUpload(copy());
    assert.deepStrictEqual(upload.receive(hello("view")), { kind: "failed" });
    assert.deepStrictEqual(upload.receive(hello("edit")), { kind: "failed" });
    assert.deepStrictEqual(upload.receive(ack(docRescueUploadSeq)), { kind: "failed" });
  });
});

describe("isRescueCopyTooLarge", () => {
  it("refuses a copy larger than one Update frame may carry", () => {
    assert.isTrue(isRescueCopyTooLarge(new Uint8Array(docMaxUpdateBytes + 1)));
    assert.isFalse(isRescueCopyTooLarge(new Uint8Array(docMaxUpdateBytes)));
  });
});
