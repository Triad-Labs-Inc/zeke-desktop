import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { isRepairClient, writeRepair } from "../src/docMergeClients.ts";
import { decodeYDocFromUpdate, docYjsFragmentName } from "../src/index.ts";

/** A doc of one paragraph, "One two". */
const start = () => {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);
  paragraph.insert(0, [new Y.XmlText("One two")]);
  return Y.encodeStateAsUpdate(ydoc);
};

const textOf = (ydoc: Y.Doc) => {
  const paragraph = ydoc.getXmlFragment(docYjsFragmentName).get(0);
  const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error("No text run there.");
  return text;
};

const repairsIn = (ydoc: Y.Doc) => [...ydoc.store.clients.keys()].filter(isRepairClient);

const insertBold = (text: Y.XmlText) => text.insert(3, "!", { bold: {} });

describe("writeRepair", () => {
  const state = start();
  const repaired = (write: (text: Y.XmlText) => void) => {
    const ydoc = decodeYDocFromUpdate(state);
    writeRepair(ydoc, () => write(textOf(ydoc)));
    return ydoc;
  };

  it("writes the same repair under the same id, so two copies that made it have it once", () => {
    const [first, second] = [repaired(insertBold), repaired(insertBold)];
    expect(repairsIn(first)).toHaveLength(1);
    expect(repairsIn(first)).toEqual(repairsIn(second));
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    expect(textOf(first).toJSON()).toBe("One<bold>!</bold> two");
  });

  it("writes one that differs in anything under another id", () => {
    const writes: ReadonlyArray<(text: Y.XmlText) => void> = [
      (text) => text.insert(3, "!"),
      (text) => text.insert(3, "?"),
      (text) => text.insert(3, "!!"),
      (text) => text.insert(3, "!", { bold: {} }),
      (text) => text.insert(3, "!", { italic: {} }),
      (text) => text.insert(4, "!"),
      (text) => text.insert(0, "!"),
      (text) => {
        text.insert(3, "!");
        text.setAttribute("copied", "a");
      },
      (text) => {
        text.insert(3, "!");
        text.setAttribute("copied", "b");
      },
    ];
    const ids = writes.flatMap((write) => repairsIn(repaired(write)));
    expect(new Set(ids).size).toBe(writes.length);
  });

  it("writes it under another id once the first was taken away", () => {
    const ydoc = decodeYDocFromUpdate(state);
    for (let time = 0; time < 2; time += 1) {
      writeRepair(ydoc, () => textOf(ydoc).insert(3, "!"));
      textOf(ydoc).delete(3, 1);
    }
    expect(repairsIn(ydoc)).toHaveLength(2);
  });

  it("leaves the doc whole: what is written next, and what another copy reads, builds on it", () => {
    const ydoc = repaired((text) => text.insert(3, "!"));
    const { clientID } = ydoc;
    textOf(ydoc).insert(4, "?");
    expect(ydoc.store.clients.has(clientID)).toBe(true);
    const other = decodeYDocFromUpdate(Y.encodeStateAsUpdate(ydoc));
    expect(textOf(other).toJSON()).toBe("One!? two");
    expect(other.store.pendingStructs).toBeNull();
  });
});
