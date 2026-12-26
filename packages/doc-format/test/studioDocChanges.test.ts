import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { decodeYDocFromUpdate } from "../src/index.ts";
import {
  mergeDocState,
  type StudioDocChanges,
  type StudioDocState,
  takeBackStudioDocChanges,
} from "../src/studioDocAgents.ts";
import {
  allBlocks,
  applied,
  docOf,
  edited,
  list,
  markdownOf,
  nodeOf,
  paragraph,
  picture,
  schema,
  text,
  textAt,
  words,
} from "./studioDocFixtures.ts";

const idsOf = (doc: StudioDocState) => allBlocks(doc).map(({ id }) => id);

/** `doc` changed on two sides at once, then merged on the first and sent back to the second. */
const mergedBoth = (doc: StudioDocState, one: StudioDocState, two: StudioDocState) => {
  const [first, second] = [decodeYDocFromUpdate(one.update), decodeYDocFromUpdate(two.update)];
  const rescued = mergeDocState(first, Y.encodeStateAsUpdate(second));
  expect(mergeDocState(second, Y.encodeStateAsUpdate(first))).toBe(0);
  const [a, b] = [first, second].map((ydoc) => ({ ...doc, update: Y.encodeStateAsUpdate(ydoc) }));
  expect(nodeOf(a!).toJSON()).toEqual(nodeOf(b!).toJSON());
  return { doc: a!, rescued };
};

describe("Taking back what an agent changed", () => {
  it("puts back only the blocks nobody edited since, and tells which it left", () => {
    const doc = docOf([words("one"), words("two"), words("three"), words("four")]);
    const [one, two, three] = idsOf(doc);
    const { doc: after, changes } = applied(
      doc,
      { op: "replace_blocks", blocks: [one], markdown: "ONE" },
      { op: "replace_blocks", blocks: [two], markdown: "## TWO" },
      { op: "delete_blocks", blocks: [three] },
      { op: "set_title", title: "Mine" },
    );
    const since = edited(after, (fragment) => textAt(fragment, 0).insert(3, " more"));
    const back = takeBackStudioDocChanges(since, [changes]);
    expect(markdownOf(back.doc)).toEqual(["ONE more", "two", "three", "four"]);
    expect(back).toMatchObject({ restored: 2, keepsTitle: false, doc: { title: "Plan" } });
    expect(back.kept).toMatchObject([{ kind: "changed", id: one }]);
    const [kept] = back.kept;
    expect(kept?.kind === "changed" && schema.nodeFromJSON(kept.before).textContent).toBe("one");
    // The change alone brings an open copy there too.
    const open = decodeYDocFromUpdate(since.update);
    Y.applyUpdate(open, back.change);
    expect(markdownOf({ title: "", update: Y.encodeStateAsUpdate(open) })).toEqual(
      markdownOf(back.doc),
    );
    expect(takeBackStudioDocChanges({ ...since, title: "Theirs" }, [changes])).toMatchObject({
      keepsTitle: true,
      doc: { title: "Theirs" },
    });
  });

  it("counts a comment on the agent's words as an edit, so none is lost", () => {
    const doc = docOf([words("one")]);
    const { doc: after, changes } = applied(doc, {
      op: "replace_blocks",
      blocks: idsOf(doc),
      markdown: "said",
    });
    const since = edited(after, (fragment) =>
      textAt(fragment, 0).format(0, 4, { "comment--AAAAAAAA": { commentId: "c" } }),
    );
    expect(takeBackStudioDocChanges(since, [changes])).toMatchObject({ restored: 0, kept: [{}] });
  });

  it("puts a deleted block back beside whichever neighbour is left", () => {
    const doc = docOf([words("one"), words("two"), words("three"), words("four")]);
    const [, two, three] = idsOf(doc);
    const { doc: after, changes } = applied(doc, { op: "delete_blocks", blocks: [two, three] });
    const back = (edit: (fragment: Y.XmlFragment) => void) =>
      markdownOf(takeBackStudioDocChanges(edited(after, edit), [changes]).doc);
    expect(back(() => {})).toEqual(["one", "two", "three", "four"]);
    expect(back((fragment) => fragment.delete(0, 1))).toEqual(["two", "three", "four"]);
    expect(back((fragment) => fragment.delete(0, 2))).toEqual(["two", "three"]);
  });

  it("takes several calls back together, through blocks that were made anew", () => {
    const doc = docOf([words("one"), words("two")]);
    const calls: Array<StudioDocChanges> = [];
    let now = doc;
    const change = (at: number, markdown: string) => {
      const answer = applied(now, { op: "replace_blocks", blocks: [idsOf(now)[at]], markdown });
      now = answer.doc;
      calls.push(answer.changes);
    };
    change(1, "## two");
    change(1, "- two");
    change(1, "- two\n- three");
    const gone = applied(now, { op: "delete_blocks", blocks: [idsOf(now)[1]] });
    const back = takeBackStudioDocChanges(gone.doc, [...calls, gone.changes]);
    expect(nodeOf(back.doc).toJSON()).toEqual(nodeOf(doc).toJSON());
    expect(back).toMatchObject({ restored: 4, kept: [] });
  });

  it("writes into the same block while several calls about it are taken back", () => {
    const doc = docOf([words("one"), list([words("a")], [words("b")])]);
    const ids = idsOf(doc);
    const first = applied(doc, { op: "replace_blocks", blocks: ids, markdown: "two\n\n- a\n- c" });
    const second = applied(first.doc, {
      op: "replace_blocks",
      blocks: ids,
      markdown: "six\n\n- a\n- d",
    });
    const back = takeBackStudioDocChanges(second.doc, [first.changes, second.changes]);
    expect(nodeOf(back.doc).toJSON()).toEqual(nodeOf(doc).toJSON());
    expect(idsOf(back.doc)).toEqual(ids);
    // Someone typing there at that moment loses nothing, and nothing must be put back for it.
    const typing = edited(second.doc, (fragment) => {
      textAt(fragment, 0).insert(3, " typed");
      textAt(fragment, 1, 1, 0).insert(1, " too");
    });
    const { doc: both, rescued } = mergedBoth(doc, back.doc, typing);
    expect(rescued).toBe(0);
    // Which comes first of two things written at one spot is up to Yjs.
    const [one, items] = markdownOf(both);
    for (const word of ["one", "typed"]) expect(one).toContain(word);
    for (const word of ["- a\n- ", "b", "too"]) expect(items).toContain(word);
  });

  it("never loses a picture that went from one block to another, one of them edited since", () => {
    const doc = docOf([list([words("item"), picture("map")]), words("two")]);
    const [items] = allBlocks(doc);
    const { doc: after, changes } = applied(doc, {
      op: "replace_blocks",
      blocks: [items!.id],
      markdown: `- item changed\n\n![](zeke:${items!.parts[0]!.id})`,
    });
    const since = edited(after, (fragment) => {
      textAt(fragment, 0, 0, 0).insert(0, "my ");
    });
    const back = takeBackStudioDocChanges(since, [changes]);
    expect(back.kept).toHaveLength(2);
    expect(nodeOf(back.doc).child(1).attrs["alt"]).toBe("map");
    expect(nodeOf(takeBackStudioDocChanges(after, [changes]).doc).toJSON()).toEqual(
      nodeOf(doc).toJSON(),
    );
  });
});

describe("Merging two states of a doc", () => {
  it("keeps both people's words in one paragraph, and puts nothing back", () => {
    const doc = docOf([words("The plan is good")]);
    const { doc: agents } = applied(doc, {
      op: "replace_blocks",
      blocks: idsOf(doc),
      markdown: "The budget is good",
    });
    const persons = edited(doc, (fragment) => textAt(fragment, 0).insert(16, " enough"));
    const { doc: both, rescued } = mergedBoth(doc, agents, persons);
    expect(markdownOf(both)).toEqual(["The budget is good enough"]);
    expect(rescued).toBe(0);
  });

  it("puts a block back that one side deleted or turned into another while the other typed in it", () => {
    const doc = docOf([words("one"), words("two"), list([words("a")], [words("b")]), words("end")]);
    const [, two, items] = idsOf(doc);
    const { doc: agents } = applied(
      doc,
      { op: "replace_blocks", blocks: [two], markdown: "## Two" },
      { op: "replace_blocks", blocks: [items], markdown: "- a" },
    );
    const persons = edited(doc, (fragment) => {
      textAt(fragment, 1).insert(3, " typed");
      textAt(fragment, 2, 1, 0).insert(1, " too");
    });
    for (const [first, second] of [
      [agents, persons],
      [persons, agents],
    ] as const) {
      const { doc: both, rescued } = mergedBoth(doc, first, second);
      expect(rescued).toBe(2);
      const all = markdownOf(both);
      expect(all.toSorted()).toEqual(["## Two", "- a", "b too", "end", "one", "two typed"]);
      expect(all.indexOf("two typed")).toBeLessThan(all.indexOf("end"));
    }
  });

  it("puts back what the agent wrote where the person deleted the block, and what is deleted stays so", () => {
    const doc = docOf([words("one"), words("two")]);
    const { doc: agents } = applied(doc, {
      op: "replace_blocks",
      blocks: [idsOf(doc)[0]],
      markdown: "one and news",
    });
    const persons = edited(doc, (fragment) => fragment.delete(0, 2));
    const { doc: both, rescued } = mergedBoth(doc, agents, persons);
    expect(rescued).toBe(1);
    expect(markdownOf(both)).toEqual(["one and news"]);
  });

  it("puts back words typed in one part of a block of which only that part went", () => {
    const doc = docOf([
      paragraph(text("a"), { type: "hardBreak" }, text("b"), { type: "hardBreak" }, text("c")),
    ]);
    const { doc: agents } = applied(doc, {
      op: "replace_blocks",
      blocks: idsOf(doc),
      markdown: "a",
    });
    const persons = edited(doc, (fragment) => textAt(fragment, 0, 4).insert(1, " typed"));
    expect(markdownOf(mergedBoth(doc, agents, persons).doc).join("\n")).toContain("c typed");
  });

  it("merges a large doc quickly", () => {
    const doc = docOf(
      Array.from({ length: 8_000 }, (_, at) => words(`Paragraph ${at} of a report`)),
    );
    const persons = edited(doc, (fragment) => textAt(fragment, 4_000).insert(0, "typed "));
    const agents = edited(doc, (fragment) => fragment.delete(4_000, 1));
    const ydoc = decodeYDocFromUpdate(agents.update);
    const started = performance.now();
    expect(mergeDocState(ydoc, persons.update)).toBe(1);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
