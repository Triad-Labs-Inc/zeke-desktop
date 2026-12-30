import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { decodeYDocFromUpdate, docYjsFragmentName } from "../src/index.ts";
import {
  docUpdateClientIds,
  readDocBlockEditors,
  readDocStateVector,
  shownStudioDocChanges,
  type StudioDocState,
  takeBackStudioDocRun,
} from "../src/studioDocAgents.ts";
import { allBlocks, applied, docOf, list, markdownOf, textAt, words } from "./studioDocFixtures.ts";

const idsOf = (doc: StudioDocState) => allBlocks(doc).map(({ id }) => id);

/** `doc` after an edit in a copy of its own, and that copy's id. */
const editedBy = (doc: StudioDocState, edit: (fragment: Y.XmlFragment) => void) => {
  const ydoc = decodeYDocFromUpdate(doc.update);
  try {
    edit(ydoc.getXmlFragment(docYjsFragmentName));
    return { doc: { ...doc, update: Y.encodeStateAsUpdate(ydoc) }, clientId: ydoc.clientID };
  } finally {
    ydoc.destroy();
  }
};

describe("An agent's run as one change", () => {
  it("counts a block written twice once, and one added and then deleted not at all", () => {
    const doc = docOf([words("one"), words("two")]);
    const [one] = idsOf(doc);
    const first = applied(
      doc,
      { op: "replace_blocks", blocks: [one], markdown: "ONE" },
      { op: "insert_blocks", after: one, markdown: "extra" },
    );
    const second = applied(
      first.doc,
      { op: "replace_blocks", blocks: [one], markdown: "ONE!" },
      { op: "delete_blocks", blocks: [idsOf(first.doc)[1]] },
    );
    const { summary, marks } = shownStudioDocChanges([first.changes, second.changes]);
    expect(summary).toMatchObject({ added: 0, changed: 1, removed: 0, noun: "paragraph" });
    expect(marks).toMatchObject([{ kind: "changed", blockId: one }]);
  });

  it("says what came back and what stays, of a run with more text than one page too", () => {
    const long = "word ".repeat(3_000).trim();
    const doc = docOf(Array.from({ length: 4 }, () => words(long)));
    const ids = idsOf(doc);
    const { doc: after, changes } = applied(
      doc,
      ...ids.map((id, at) => ({ op: "replace_blocks", blocks: [id], markdown: `${long} ${at}` })),
      { op: "insert_blocks", after: ids[3], markdown: "new" },
    );
    const { doc: since } = editedBy(after, (fragment) => textAt(fragment, 3).insert(0, "Mine "));
    const back = takeBackStudioDocRun(since, [changes], []);
    expect(back).toMatchObject({ restored: 3, removed: 1, renaming: null });
    expect(back.kept).toMatchObject([{ reason: "edited", mark: { blockId: ids[3] } }]);
  });
});

describe("Who wrote in a block", () => {
  it("finds the copies that wrote there since, in nested blocks too", () => {
    const doc = docOf([words("one"), list([words("a")], [words("b")]), words("three")]);
    const [one = "", items = "", three = ""] = idsOf(doc);
    const since = readDocStateVector(Y.encodeStateVectorFromUpdate(doc.update))!;
    const ana = editedBy(doc, (fragment) => textAt(fragment, 1, 1, 0).insert(0, "more "));
    const ben = editedBy(ana.doc, (fragment) => textAt(fragment, 2).delete(0, 2));
    const editors = readDocBlockEditors(
      ben.doc.update,
      new Map([one, items, three, "gone.1"].map((id) => [id, since])),
    );
    expect([...editors.get(one)!]).toEqual([]);
    expect([...editors.get(items)!]).toEqual([ana.clientId]);
    // Yjs keeps nothing of who took words out.
    expect([...editors.get(three)!]).toEqual([]);
    expect(editors.has("gone.1")).toBe(false);
  });

  it("does not count a copy that only gave a block its id", () => {
    const doc = docOf([words("one")]);
    const [id = ""] = idsOf(doc);
    const since = readDocStateVector(Y.encodeStateVectorFromUpdate(doc.update))!;
    const ana = editedBy(doc, (fragment) => {
      const block = fragment.get(0);
      if (block instanceof Y.XmlElement) block.setAttribute("blockId", "given");
    });
    const ben = editedBy(ana.doc, (fragment) => textAt(fragment, 0).insert(0, "So "));
    const editorsOf = (each: StudioDocState) => [
      ...readDocBlockEditors(each.update, new Map([[id, since]])).get(id)!,
    ];
    expect(editorsOf(ana.doc)).toEqual([]);
    expect(editorsOf(ben.doc)).toEqual([ben.clientId]);
  });

  it("does not count what was there already, nor bytes that are no state vector", () => {
    const doc = docOf([words("one")]);
    const ana = editedBy(doc, (fragment) => textAt(fragment, 0).insert(0, "So "));
    const now = readDocStateVector(Y.encodeStateVectorFromUpdate(ana.doc.update))!;
    const [id = ""] = idsOf(ana.doc);
    expect([...readDocBlockEditors(ana.doc.update, new Map([[id, now]])).get(id)!]).toEqual([]);
    expect(docUpdateClientIds(ana.doc.update)).toContain(ana.clientId);
    expect(readDocStateVector(new Uint8Array([255, 255]))).toBeNull();
    expect(markdownOf(ana.doc)).toEqual(["So one"]);
  });
});
