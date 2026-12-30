import { docYjsFragmentName } from "@zeke/doc-format";
import { readStudioDocBlocks } from "@zeke/doc-format/studioDocAgents";
import * as Y from "yjs";
import type { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { type FakeSocket, frame } from "./testDocRoom.ts";

/** What the tests of agents' changes to a doc share: open copies of it, and reading it as an agent. */

export type RoomCore = ReturnType<typeof makeDocRoomCore>;

const paragraph = (text: string) => {
  const element = new Y.XmlElement("paragraph");
  element.insert(0, [new Y.XmlText(text)]);
  return element;
};

/** Someone's open copy of a doc on `socket`: what they do is sent when they `send`. */
export const openCopy = (core: RoomCore, socket: FakeSocket, now: () => number) => {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment(docYjsFragmentName);
  const waiting: Array<Uint8Array> = [];
  let read = 0;
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "room") waiting.push(update);
  });
  const textAt = (at: number): Y.XmlText => {
    const block = fragment.get(at);
    const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
    if (!(text instanceof Y.XmlText)) throw new Error(`There is no text at ${at}.`);
    return text;
  };
  const copy = {
    clientId: doc.clientID,
    /** Takes in what the room sent since the last time. */
    receive: () => {
      for (const sent of socket.frames.slice(read)) {
        if (sent.kind === "SyncStep2" || sent.kind === "Update") {
          Y.applyUpdate(doc, sent.update, "room");
        }
      }
      read = socket.frames.length;
    },
    send: () => {
      for (const update of waiting.splice(0)) {
        core.receive(socket, frame({ kind: "Update", clientSeq: 1, update }), now());
      }
    },
    write: (...texts: ReadonlyArray<string>) => {
      doc.transact(() => fragment.insert(fragment.length, texts.map(paragraph)));
      copy.send();
    },
    textAt,
    texts: () =>
      fragment.toArray().map((block) => {
        const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
        return text instanceof Y.XmlText ? text.toJSON() : "";
      }),
  };
  core.receive(socket, frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(doc) }), now());
  copy.receive();
  return copy;
};

/** What an agent read of the doc, as a request says it, and the ids of its blocks. */
export const readAs = (title: string, update: Uint8Array) => {
  const first = readStudioDocBlocks({ title, update });
  const blocks = [...first.blocks];
  for (let page = 2; page <= first.pages; page += 1) {
    blocks.push(...readStudioDocBlocks({ title, update }, { page }).blocks);
  }
  return {
    ids: blocks.map(({ id }) => id),
    texts: blocks.map(({ markdown }) => markdown),
    title,
    blocks: blocks.map(({ id, mark }) => ({ id, mark: mark ?? "" })),
    stateVector: Y.encodeStateVectorFromUpdate(update),
  };
};
