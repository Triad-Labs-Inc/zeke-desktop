import { updateYFragment } from "@tiptap/y-tiptap";
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { canJoin, canSplit, Transform } from "@tiptap/pm/transform";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  docUpdateContains,
  docUpdateReadingAs,
  mergeDocStates,
  mergeIntoOpenDoc,
} from "../src/docMerge.ts";
import { rescuedPlaceOf } from "../src/docMergeRescue.ts";
import { charactersOf, itemOf, placeBeside } from "../src/docMergeRuns.ts";
import { RepairIds } from "./docMergeRepairs.ts";
import {
  buildDocSchema,
  decodeYDocFromUpdate,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";

/**
 * Merging two states of a doc that were edited apart: both read the same
 * afterwards, no word is lost that nobody deleted, and what comes out always
 * fits the doc schema.
 */

const schema = buildDocSchema();
const fragmentOf = (ydoc: Y.Doc) => ydoc.getXmlFragment(docYjsFragmentName);
const read = (ydoc: Y.Doc) => readProseMirrorDocFromYDoc(ydoc, schema);
const stateOf = (ydoc: Y.Doc) => Y.encodeStateAsUpdate(ydoc);

/** Writes `node` into `ydoc` as an editor does: only what is different. */
const write = (ydoc: Y.Doc, node: ProseMirrorNode) => {
  updateYFragment(ydoc, fragmentOf(ydoc), node, { mapping: new Map(), isOMark: new Map() });
};

const paragraph = (text: string) => ({
  type: "paragraph",
  content: text === "" ? [] : [{ type: "text", text }],
});
const item = (...content: ReadonlyArray<unknown>) => ({ type: "listItem", content });
const named = (text: string) => ({ ...paragraph(text), attrs: { blockId: text } });
const docOf = (...content: ReadonlyArray<unknown>) => schema.nodeFromJSON({ type: "doc", content });

const docWith = (node: ProseMirrorNode) => {
  const ydoc = new Y.Doc();
  write(ydoc, node);
  return ydoc;
};

/** Two copies of the same doc, as two editors open it. */
const twoCopies = (...content: ReadonlyArray<unknown>) => {
  const state = stateOf(docWith(docOf(...content)));
  return [decodeYDocFromUpdate(state), decodeYDocFromUpdate(state)] as const;
};

/** The place in `node` right after the text `words`. */
const after = (node: ProseMirrorNode, words: string): number => {
  let found = -1;
  node.descendants((child, position) => {
    const at = child.isText ? (child.text ?? "").indexOf(words) : -1;
    if (at >= 0) found = position + at + words.length;
    return found < 0;
  });
  if (found < 0) throw new Error(`"${words}" is not in the doc.`);
  return found;
};

const edit = (ydoc: Y.Doc, change: (tr: Transform) => void) => {
  const tr = new Transform(read(ydoc));
  change(tr);
  tr.doc.check();
  write(ydoc, tr.doc);
};

const blocksOf = (ydoc: Y.Doc) => {
  const blocks: Array<string> = [];
  read(ydoc).descendants((node) => {
    if (node.isTextblock) blocks.push(`${node.type.name}: ${node.textContent}`);
    return true;
  });
  return blocks;
};

/** Merges each into the other, as Main and an open editor do. */
const settle = (first: Y.Doc, second: Y.Doc) => {
  const isRepaired = mergeIntoOpenDoc(first, stateOf(second), "merge");
  mergeIntoOpenDoc(second, stateOf(first), "merge");
  expect(read(second).toJSON()).toEqual(read(first).toJSON());
  return isRepaired;
};

const picture = { type: "docImage", attrs: { imageId: "image-1", blockId: "p", caption: "" } };

const caption = (tr: Transform, words: string) => {
  tr.doc.forEach((node, position) => {
    if (node.type.name === "docImage") tr.setNodeAttribute(position, "caption", words);
  });
};

const captionsOf = (ydoc: Y.Doc) => {
  const captions: Array<unknown> = [];
  read(ydoc).forEach((node) => {
    if (node.type.name === "docImage") captions.push(node.attrs["caption"]);
  });
  return captions;
};

/** The doc after someone else deleted the second block, and two copies of that. */
const damaged = (second: unknown, change: (writer: Y.Doc) => void) => {
  const start = stateOf(docWith(docOf(paragraph("One"), second, paragraph("End"))));
  const writer = decodeYDocFromUpdate(start);
  const file = decodeYDocFromUpdate(start);
  const open = decodeYDocFromUpdate(start);
  change(writer);
  for (const copy of [file, open]) {
    edit(copy, (tr) => tr.delete(5, 5 + tr.doc.child(1).nodeSize));
  }
  return { writer, file, open };
};

describe("Merging two states of a doc", () => {
  it("keeps what both sides wrote, in one paragraph and in one list", () => {
    const [mine, theirs] = twoCopies(paragraph("Ship on Monday"), {
      type: "bulletList",
      content: [item(paragraph("Pack")), item(paragraph("Send"))],
    });
    edit(mine, (tr) => tr.insert(after(tr.doc, "Monday"), schema.text(" at noon")));
    edit(theirs, (tr) => {
      tr.insert(after(tr.doc, "Ship"), schema.text(" it"));
      tr.insert(after(tr.doc, "Pack") + 2, schema.nodeFromJSON(item(paragraph("Label"))));
    });
    expect(settle(mine, theirs)).toBe(false);
    expect(blocksOf(mine)).toEqual([
      "paragraph: Ship it on Monday at noon",
      "paragraph: Pack",
      "paragraph: Label",
      "paragraph: Send",
    ]);
  });

  it("changes nothing when it merges the same state again", () => {
    const [mine, theirs] = twoCopies(paragraph("One"));
    edit(theirs, (tr) => tr.insert(after(tr.doc, "One"), schema.text(" two")));
    const { state } = mergeDocStates(stateOf(mine), stateOf(theirs));
    expect(mergeDocStates(state, stateOf(theirs)).state).toBe(state);
    expect(mergeDocStates(state, stateOf(mine)).state).toBe(state);
  });

  it("brings back, with their marks, words written in a paragraph the other side deleted", () => {
    for (const isDeleterFirst of [true, false]) {
      const [writer, deleter] = twoCopies(paragraph("Keep"), paragraph("Old"), paragraph("End"));
      edit(writer, (tr) => {
        tr.insert(after(tr.doc, "Old"), schema.text(" but new", [schema.mark("bold")]));
      });
      edit(deleter, (tr) => {
        const end = after(tr.doc, "Old") + 1;
        tr.delete(end - "Old".length - 2, end);
      });
      const [first, second] = isDeleterFirst ? [deleter, writer] : [writer, deleter];
      expect(settle(first, second)).toBe(true);
      expect(blocksOf(first)).toEqual(["paragraph: Keep", "paragraph:  but new", "paragraph: End"]);
      expect(
        read(first)
          .child(1)
          .firstChild?.marks.map((mark) => mark.type.name),
      ).toEqual(["bold"]);
      // Whoever merges next finds them there, and adds no second copy.
      expect(docUpdateContains(stateOf(first), stateOf(second))).toBe(true);
    }
  });

  it("brings back words written in a paragraph the other side made a heading", () => {
    const [writer, other] = twoCopies(paragraph("Plan"), paragraph("End"));
    edit(writer, (tr) => tr.insert(after(tr.doc, "Plan"), schema.text(" for May")));
    edit(other, (tr) => tr.setBlockType(1, 1, schema.nodes["heading"]!, { level: 1 }));
    settle(other, writer);
    expect(blocksOf(other)).toEqual(["heading: Plan", "paragraph:  for May", "paragraph: End"]);
  });

  it("brings back a picture added to a quote the other side deleted", () => {
    const [writer, deleter] = twoCopies(
      { type: "blockquote", content: [paragraph("Quoted")] },
      paragraph("End"),
    );
    edit(writer, (tr) => {
      const image = schema.node("docImage", { imageId: "image-1", caption: "A chart" });
      tr.insert(after(tr.doc, "Quoted") + 1, image);
    });
    edit(deleter, (tr) => tr.delete(0, tr.doc.child(0).nodeSize));
    settle(deleter, writer);
    expect(read(deleter).child(0).toJSON()).toMatchObject({
      type: "docImage",
      attrs: { imageId: "image-1", caption: "A chart" },
    });
  });

  it("brings back words beside a line break in a paragraph the other side deleted", () => {
    const broken = {
      type: "paragraph",
      content: [{ type: "text", text: "Old" }, { type: "hardBreak" }],
    };
    const [writer, deleter] = twoCopies(broken, paragraph("End"));
    edit(writer, (tr) => tr.insert(after(tr.doc, "Old"), schema.text(" but new")));
    edit(deleter, (tr) => tr.delete(0, tr.doc.child(0).nodeSize));
    settle(deleter, writer);
    expect(blocksOf(deleter)).toContain("paragraph:  but new");
  });

  describe("words typed on a picture", () => {
    it("come back as a paragraph when the other side deleted it", () => {
      const [writer, deleter] = twoCopies(paragraph("Top"), picture, paragraph("End"));
      edit(writer, (tr) => caption(tr, "Sales by region"));
      edit(deleter, (tr) => tr.delete(5, 6));
      settle(deleter, writer);
      expect(blocksOf(deleter)).toEqual([
        "paragraph: Top",
        "paragraph: Sales by region",
        "paragraph: End",
      ]);
    });

    it("come back when a restore took it away", () => {
      const ydoc = docWith(docOf(paragraph("Top"), paragraph("End")));
      const earlier = stateOf(ydoc);
      edit(ydoc, (tr) => tr.insert(5, schema.nodeFromJSON(picture)));
      const saved = stateOf(ydoc);
      edit(ydoc, (tr) => caption(tr, "Sales by region"));
      mergeIntoOpenDoc(ydoc, docUpdateReadingAs(saved, earlier), "merge");
      expect(blocksOf(ydoc)).toEqual([
        "paragraph: Top",
        "paragraph: Sales by region",
        "paragraph: End",
      ]);
    });

    it("follow it when the other side moved it", () => {
      const [writer, mover] = twoCopies(paragraph("Top"), picture, paragraph("End"));
      edit(writer, (tr) => caption(tr, "Sales by region"));
      edit(mover, (tr) => {
        const moved = tr.doc.child(1);
        tr.delete(5, 6).insert(tr.doc.content.size, moved);
      });
      settle(mover, writer);
      expect(blocksOf(mover)).toEqual(["paragraph: Top", "paragraph: End"]);
      expect(captionsOf(mover)).toEqual(["Sales by region"]);
    });

    it("stand below it when the other side wrote others", () => {
      const [mine, theirs] = twoCopies(picture, paragraph("End"));
      edit(mine, (tr) => caption(tr, "Sales by region"));
      edit(theirs, (tr) => caption(tr, "Figures for May"));
      settle(mine, theirs);
      expect(
        [...captionsOf(mine), ...blocksOf(mine)]
          .join()
          .split(/,(?:paragraph: )?/)
          .toSorted(),
      ).toEqual(["End", "Figures for May", "Sales by region"]);
    });
  });

  describe("the same damage found by two copies", () => {
    it("is repaired once, words and pictures alike", () => {
      for (const isNeighbourThere of [false, true]) {
        const { writer, file, open } = damaged(
          { type: "blockquote", content: [paragraph("Old")] },
          (ydoc) =>
            edit(ydoc, (tr) => {
              tr.insert(after(tr.doc, "Old") + 1, schema.node("docImage", { imageId: "new" }));
              tr.insert(after(tr.doc, "Old"), schema.text(" words"));
            }),
        );
        // What stands next to it may differ, and the repair with it.
        if (isNeighbourThere) {
          edit(file, (tr) => tr.insert(5, schema.nodeFromJSON(paragraph("Beside"))));
        }
        mergeIntoOpenDoc(file, stateOf(writer), "merge");
        mergeIntoOpenDoc(open, stateOf(writer), "merge");
        settle(file, open);
        expect(blocksOf(file).filter((block) => block.includes("words"))).toHaveLength(1);
        expect(
          fragmentOf(file)
            .toJSON()
            .match(/docimage/gi),
        ).toHaveLength(2);
      }
    });

    it("stays repaired once when the person typed on before the answer", () => {
      const { writer: person, file } = damaged(paragraph("Old"), (ydoc) =>
        edit(ydoc, (tr) => tr.insert(after(tr.doc, "Old"), schema.text(" meet at noo"))),
      );
      const agents = stateOf(file);
      const sent = stateOf(person);
      // The editor hears of the agent's change and the file gets the person's, at the same time.
      const answer = mergeDocStates(agents, sent).state;
      edit(person, (tr) => tr.insert(after(tr.doc, "noo"), schema.text("n on Friday")));
      mergeIntoOpenDoc(person, agents, "merge");
      mergeIntoOpenDoc(person, answer, "merge");
      expect(blocksOf(person)).toEqual([
        "paragraph: One",
        "paragraph:  meet at noon on Friday",
        "paragraph: End",
      ]);
      expect(blocksOf(decodeYDocFromUpdate(mergeDocStates(answer, stateOf(person)).state))).toEqual(
        blocksOf(person),
      );
    });

    it("is left alone when the person deleted the words before the answer", () => {
      const { writer: person, file } = damaged(paragraph("Old"), (ydoc) =>
        edit(ydoc, (tr) => tr.insert(after(tr.doc, "Old"), schema.text(" typo and more"))),
      );
      const answer = mergeDocStates(stateOf(file), stateOf(person)).state;
      edit(person, (tr) => {
        const end = after(tr.doc, " typo");
        tr.delete(end - " typo".length, end);
      });
      mergeIntoOpenDoc(person, answer, "merge");
      expect(blocksOf(person)).toEqual([
        "paragraph: One",
        "paragraph:  and more",
        "paragraph: End",
      ]);
      edit(person, (tr) => tr.delete(5, 5 + tr.doc.child(1).nodeSize));
      const { state } = mergeDocStates(answer, stateOf(person));
      expect(blocksOf(decodeYDocFromUpdate(state))).toEqual(["paragraph: One", "paragraph: End"]);
    });

    it("is taken back by a last save that says nothing but that the words were deleted", () => {
      const { writer: person, file } = damaged(paragraph("Old"), (ydoc) =>
        edit(ydoc, (tr) => tr.insert(after(tr.doc, "Old"), schema.text(" typo"))),
      );
      const answer = mergeDocStates(stateOf(file), stateOf(person)).state;
      expect(blocksOf(decodeYDocFromUpdate(answer))).toContain("paragraph:  typo");
      // The person deletes the very block that is gone from the file, and closes the doc.
      edit(person, (tr) => tr.delete(5, 5 + tr.doc.child(1).nodeSize));
      const { state } = mergeDocStates(answer, stateOf(person));
      expect(blocksOf(decodeYDocFromUpdate(state))).toEqual(["paragraph: One", "paragraph: End"]);
      // An older save of theirs that comes after it brings nothing back.
      expect(mergeDocStates(state, answer).state).toBe(state);
    });
  });

  it("keeps typing on in a run that was joined to the other side's in its paragraph", () => {
    const [person, theirs] = twoCopies(paragraph(""));
    edit(person, (tr) => tr.insert(1, schema.text("mine")));
    edit(theirs, (tr) => tr.insert(1, schema.text("theirs")));
    const { state } = mergeDocStates(stateOf(theirs), stateOf(person));
    edit(person, (tr) => tr.insert(after(tr.doc, "mine"), schema.text(" too")));
    mergeIntoOpenDoc(person, state, "merge");
    expect(blocksOf(person)).toHaveLength(1);
    expect(blocksOf(person)[0]).toContain("mine too");
  });

  describe("a person and an agent who typed in the same blank line", () => {
    /** What the person does between their save and its answer, and what the line then says. */
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly change: (tr: Transform) => void;
      readonly persons: ReadonlyArray<string>;
    }> = [
      { name: "nothing", change: () => undefined, persons: ["typo words"] },
      {
        name: "types on",
        change: (tr) => tr.insert(11, schema.text(" too")),
        persons: ["typo words too"],
      },
      { name: "deletes a word", change: (tr) => tr.delete(1, 6), persons: ["words"] },
      { name: "deletes all", change: (tr) => tr.delete(1, 11), persons: [""] },
      {
        name: "writes one over",
        change: (tr) => tr.replaceWith(1, 5, schema.text("right")),
        persons: ["right words"],
      },
      { name: "splits the line", change: (tr) => tr.split(5), persons: ["typo", " words"] },
      {
        name: "makes it a heading",
        change: (tr) => tr.setBlockType(1, 1, schema.nodes["heading"]!, { level: 1 }),
        persons: ["typo words", ""],
      },
    ];

    for (const { name, change, persons } of cases) {
      it(`have each word once, when the person ${name} before the answer`, () => {
        const start = stateOf(docWith(docOf(paragraph(""))));
        // Which of the two runs comes first goes by their client ids.
        for (const [mine, theirs] of [
          [10, 20],
          [20, 10],
        ] as const) {
          const [person, agent] = [decodeYDocFromUpdate(start), decodeYDocFromUpdate(start)];
          [person.clientID, agent.clientID] = [mine, theirs];
          edit(person, (tr) => tr.insert(1, schema.text("typo words")));
          edit(agent, (tr) => tr.insert(1, schema.text("AGENT", [schema.mark("bold")])));
          const answer = mergeDocStates(stateOf(agent), stateOf(person)).state;
          edit(person, change);
          mergeIntoOpenDoc(person, answer, "merge");
          const { state } = mergeDocStates(answer, stateOf(person));
          mergeIntoOpenDoc(person, state, "merge");
          const lines = blocksOf(person).map((line) => line.replace(/^\w+: /, ""));
          expect(lines.map((line) => line.replace("AGENT", ""))).toEqual(persons);
          expect(lines.join("|").match(/AGENT/g)).toHaveLength(1);
          expect(read(decodeYDocFromUpdate(state)).toJSON()).toEqual(read(person).toJSON());
        }
      });
    }
  });

  it("leaves no empty list, item or doc behind when each side deleted the other half", () => {
    const [mine, theirs] = twoCopies({
      type: "bulletList",
      content: [item(paragraph("A")), item(paragraph("B"))],
    });
    const itemSize = read(mine).child(0).child(0).nodeSize;
    edit(mine, (tr) => tr.delete(1, 1 + itemSize));
    edit(theirs, (tr) => tr.delete(1 + itemSize, 1 + 2 * itemSize));
    settle(mine, theirs);
    expect(blocksOf(mine)).toEqual(["paragraph: "]);
    expect(read(mine).childCount).toBe(1);
  });

  it("keeps the first words each side typed in the same empty paragraph", () => {
    const [mine, theirs] = twoCopies(paragraph(""));
    edit(mine, (tr) => tr.insert(1, schema.text("Mine")));
    edit(theirs, (tr) => tr.insert(1, schema.text("Theirs")));
    settle(mine, theirs);
    expect(blocksOf(mine)).toHaveLength(1);
    expect(blocksOf(mine)[0]).toMatch(/Mine.*Theirs|Theirs.*Mine/);
  });

  it("keeps inline code readable when the other side made the same words bold", () => {
    const [mine, theirs] = twoCopies(paragraph("run it"));
    edit(mine, (tr) => tr.addMark(1, 4, schema.mark("code")));
    edit(theirs, (tr) => tr.addMark(1, 7, schema.mark("bold")));
    settle(mine, theirs);
    const marks = (index: number) =>
      read(mine)
        .child(0)
        .child(index)
        .marks.map((mark) => mark.type.name);
    expect([marks(0), marks(1)]).toEqual([["code"], ["bold"]]);
  });

  it("leaves the person's undo history to their own edits", () => {
    const [mine, theirs] = twoCopies(paragraph("One"));
    const typing = "typing";
    const undo = new Y.UndoManager(fragmentOf(mine), { trackedOrigins: new Set([typing]) });
    mine.transact(() => {
      const block = fragmentOf(mine).get(0);
      const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
      if (text instanceof Y.XmlText) text.insert(3, " mine");
    }, typing);
    edit(theirs, (tr) => tr.insert(1, schema.text("Theirs ")));
    mergeIntoOpenDoc(mine, stateOf(theirs), "saved elsewhere");
    expect(blocksOf(mine)).toEqual(["paragraph: Theirs One mine"]);
    undo.undo();
    expect(blocksOf(mine)).toEqual(["paragraph: Theirs One"]);
  });
});

describe("On a phone, whose engine stops at ES2022", () => {
  it("rescues, finds a place among the rescued words and restores", () => {
    const start = [paragraph("Top"), paragraph("Old"), paragraph("End")];
    const [mine, theirs] = twoCopies(...start);
    const earlier = stateOf(mine);
    edit(mine, (tr) => tr.insert(after(tr.doc, "Old"), schema.text(" words")));
    const typed = stateOf(mine);
    const text = fragmentOf(mine).get(1);
    const run = text instanceof Y.XmlElement ? text.get(0) : null;
    if (!(run instanceof Y.XmlText)) throw new Error("The paragraph holds no text.");
    edit(theirs, (tr) => tr.delete(tr.doc.child(0).nodeSize, after(tr.doc, "Old") + 1));

    for (const name of [
      "toSorted",
      "toReversed",
      "toSpliced",
      "findLast",
      "findLastIndex",
    ] as const) {
      vi.spyOn(Array.prototype, name).mockImplementation(() => {
        throw new TypeError(`${name} is not a function`);
      });
    }
    let index: number | undefined;
    let beside: number | undefined;
    let restored: Uint8Array;
    try {
      const place = { text: itemOf(run)!.id, index: run.length };
      const ids = charactersOf(run).map(({ id }) => id);
      beside = placeBeside([run], ids.slice(0, 3), ids.slice(3))?.index;
      mergeIntoOpenDoc(mine, stateOf(theirs), "theirs");
      index = rescuedPlaceOf(mine, typed, place)?.index;
      restored = docUpdateReadingAs(stateOf(mine), earlier);
    } finally {
      vi.restoreAllMocks();
    }
    expect(blocksOf(mine)).toEqual(["paragraph: Top", "paragraph:  words", "paragraph: End"]);
    expect([beside, index]).toEqual([3, " words".length]);
    expect(blocksOf(decodeYDocFromUpdate(restored))).toEqual([
      "paragraph: Top",
      "paragraph: Old",
      "paragraph: End",
    ]);
  });
});

describe("docUpdateReadingAs", () => {
  it("goes back to an earlier state as an edit on top of the current one", () => {
    const ydoc = docWith(docOf(paragraph("First"), paragraph("Gone later")));
    const earlier = stateOf(ydoc);
    write(ydoc, docOf(paragraph("First, reworded"), paragraph("Added")));
    const current = stateOf(ydoc);
    const restored = docUpdateReadingAs(current, earlier);
    expect(read(decodeYDocFromUpdate(restored)).toJSON()).toEqual(
      read(decodeYDocFromUpdate(earlier)).toJSON(),
    );
    expect(docUpdateContains(restored, current)).toBe(true);
    // The earlier bytes themselves are older, not newer.
    expect(docUpdateContains(earlier, current)).toBe(false);
  });

  it("changes each block where it is, so unsaved words stay in their own", () => {
    for (const withIds of [true, false]) {
      const make = withIds ? named : paragraph;
      const names = ["Alpha", "Beta", "Gamma", "Delta"];
      const ydoc = docWith(docOf(...names.map(make)));
      const earlier = stateOf(ydoc);
      // A block goes and the last one changes, so that the count alone says nothing.
      edit(ydoc, (tr) => {
        tr.insert(after(tr.doc, "Delta"), schema.text(" ray"));
        tr.delete(0, tr.doc.child(0).nodeSize);
      });
      const saved = stateOf(ydoc);
      edit(ydoc, (tr) => tr.insert(after(tr.doc, "Beta"), schema.text(" unsaved")));
      mergeIntoOpenDoc(ydoc, docUpdateReadingAs(saved, earlier), "merge");
      expect(blocksOf(ydoc)).toEqual([
        "paragraph: Alpha",
        "paragraph: Beta unsaved",
        "paragraph: Gamma",
        "paragraph: Delta",
      ]);
    }
  });

  it("notices a state that only lacks a deletion", () => {
    const ydoc = docWith(docOf(paragraph("Some words")));
    const earlier = stateOf(ydoc);
    edit(ydoc, (tr) => tr.delete(1, 5));
    expect(docUpdateContains(earlier, stateOf(ydoc))).toBe(false);
    expect(docUpdateContains(stateOf(ydoc), earlier)).toBe(true);
  });
});

/** What `node` holds, but for the marks of a line break, which Yjs has no place for. */
const shownOf = (node: ProseMirrorNode): unknown =>
  JSON.parse(
    JSON.stringify(node.toJSON(), function (this: unknown, name, value: unknown) {
      return name === "marks" && Reflect.get(Object(this), "type") === "hardBreak"
        ? undefined
        : value;
    }),
  );

/** The same numbers for the same seed, so a failure can be run again. */
const randomOf = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
};

type Random = ReturnType<typeof randomOf>;
/** How often each word stands in `node`: one that both sides moved stands there twice. */
const wordsOf = (node: ProseMirrorNode) => {
  const words = new Map<string, number>();
  let text = node.textBetween(0, node.content.size, "");
  node.descendants(({ attrs }) => {
    if (typeof attrs["caption"] === "string") text += attrs["caption"];
  });
  for (const word of text.replace(/\s/g, "")) words.set(word, (words.get(word) ?? 0) + 1);
  return words;
};

/** One edit a person or an agent could make. `newWord` gives a character no other edit ever used. */
const randomEdit = (node: ProseMirrorNode, random: Random, newWord: () => string) => {
  const tr = new Transform(node);
  const places: Array<number> = [];
  node.descendants((child, position) => {
    if (child.isTextblock) {
      for (let at = 0; at <= child.content.size; at += 1) places.push(position + 1 + at);
    }
    return true;
  });
  if (places.length === 0) {
    return tr.insert(0, schema.nodeFromJSON(paragraph(newWord()))).doc;
  }
  const place = places[random(places.length)]!;
  const $place = node.resolve(place);
  const block = $place.blockRange();
  const isCode = $place.parent.type.name === "codeBlock";
  switch (random(15)) {
    case 0: {
      const depth = $place.parent.type.name === "paragraph" && $place.depth > 1 ? 2 : 1;
      if (canSplit(node, place, depth)) tr.split(place, depth);
      break;
    }
    case 1: {
      const from = $place.before();
      const { nodeBefore, nodeAfter } = node.resolve(from);
      if (canJoin(node, from) && nodeBefore?.type === nodeAfter?.type) tr.join(from);
      break;
    }
    case 2:
      tr.deleteRange(place, places[random(places.length)]!);
      break;
    case 3: {
      const depth = 1 + random($place.depth);
      tr.deleteRange($place.before(depth), $place.after(depth));
      break;
    }
    case 4: {
      const type = ["paragraph", "heading", "codeBlock"][random(3)]!;
      tr.setBlockType(place, place, schema.nodes[type]!, type === "heading" ? { level: 2 } : null);
      break;
    }
    case 5: {
      if (block === null || $place.depth > 4 || $place.node(-1).type.spec["tableRole"]) break;
      const wrapped = ["bulletList", "taskList", "blockquote"][random(3)]!;
      const inner = $place.parent.type.name === "paragraph" ? $place.parent : null;
      if (inner === null) break;
      const held =
        wrapped === "blockquote"
          ? inner
          : schema.node(wrapped === "bulletList" ? "listItem" : "taskItem", null, inner);
      const replacement = Fragment.from(schema.node(wrapped, null, held));
      if (node.resolve($place.before()).parent.type.name === "doc") {
        tr.replaceWith($place.before(), $place.after(), replacement);
      }
      break;
    }
    case 6: {
      const end = Math.min($place.end(), place + 1 + random(4));
      const mark = schema.mark(["bold", "italic", "code"][random(3)]!);
      if (!isCode && end > place) tr.addMark(place, end, mark);
      break;
    }
    case 7: {
      if (node.childCount > 8) break;
      const cell = () => schema.node("tableCell", null, schema.nodes["paragraph"]!.create());
      const row = () => schema.node("tableRow", null, [cell(), cell()]);
      tr.insert($place.after(1), schema.node("table", null, [row(), row()]));
      break;
    }
    case 8:
      if (!isCode) tr.insert(place, schema.node("hardBreak"));
      break;
    case 9:
      tr.insert(
        $place.after(1),
        schema.node("docImage", { imageId: `image-${random(1_000_000)}` }),
      );
      break;
    case 10:
      node.descendants(({ type, attrs }, position) => {
        if (type.name !== "docImage" || random(3) === 0) return;
        tr.setNodeAttribute(position, "caption", `${String(attrs["caption"] ?? "")}${newWord()}`);
      });
      break;
    default:
      tr.insert(place, schema.text(newWord()));
  }
  tr.doc.check();
  return tr.doc;
};

/**
 * Three editors of one file: they edit, save, hear of each other, close and go back to
 * earlier states in an order `seed` decides. Answers the words lost that nobody deleted.
 */
const run = (seed: number): ReadonlyArray<string> => {
  const random = randomOf(seed);
  let nextWord = 0x4e00;
  const everTyped = new Set<string>();
  const everDeleted = new Set<string>();
  const newWord = () => {
    const word = String.fromCodePoint((nextWord += 1));
    everTyped.add(word);
    return word;
  };

  /** The file, as Main holds it: every save is merged into it. */
  let saved = stateOf(
    docWith(
      docOf(paragraph(newWord() + newWord()), paragraph(""), paragraph(newWord()), {
        type: "bulletList",
        content: [
          item(paragraph(newWord())),
          item(paragraph(newWord()), { type: "bulletList", content: [item(paragraph(""))] }),
        ],
      }),
    ),
  );
  const earlier = [saved];
  const ids = new RepairIds();
  const save = (update: Uint8Array) => {
    saved = mergeDocStates(saved, update).state;
    earlier.push(saved);
    // Never a doc the schema refuses.
    const file = decodeYDocFromUpdate(saved);
    read(file);
    ids.look(file);
  };
  const noteDeleted = (before: ProseMirrorNode, now: ProseMirrorNode) => {
    const left = wordsOf(now);
    for (const [word, count] of wordsOf(before)) {
      if ((left.get(word) ?? 0) < count) everDeleted.add(word);
    }
  };

  const editors = [0, 1, 2].map(() => ({ ydoc: decodeYDocFromUpdate(saved) }));
  /** Saves on their way, or held for a workspace, that arrive in any order. */
  const sent: Array<Uint8Array> = [];

  for (let step = 0; step < 60; step += 1) {
    const editor = editors[random(editors.length)]!;
    switch (random(8)) {
      case 0:
      case 1:
        sent.push(stateOf(editor.ydoc));
        break;
      case 2:
        if (sent.length > 0) save(sent.splice(random(sent.length), 1)[0]!);
        break;
      case 3:
        mergeIntoOpenDoc(editor.ydoc, saved, "merge");
        ids.look(editor.ydoc);
        read(editor.ydoc);
        break;
      case 4: {
        // It closes with its edits on their way and opens again as the file is now.
        sent.push(stateOf(editor.ydoc));
        editor.ydoc = decodeYDocFromUpdate(saved);
        break;
      }
      case 5:
        if (random(4) === 0) {
          const before = read(decodeYDocFromUpdate(saved));
          save(docUpdateReadingAs(saved, earlier[random(earlier.length)]!));
          noteDeleted(before, read(decodeYDocFromUpdate(saved)));
        }
        break;
      default: {
        const before = read(editor.ydoc);
        const now = randomEdit(before, random, newWord);
        noteDeleted(before, now);
        write(editor.ydoc, now);
        // A merge must leave the open doc fit to be written in.
        expect(shownOf(read(editor.ydoc))).toEqual(shownOf(now));
      }
    }
  }
  while (sent.length > 0) save(sent.splice(random(sent.length), 1)[0]!);
  // All save and hear of each other until nobody has anything to say: soon, or
  // two editors would save back and forth for ever.
  let rounds = 0;
  for (let isSettled = false; !isSettled; rounds += 1) {
    const before = saved;
    isSettled = true;
    for (const { ydoc } of editors) {
      save(stateOf(ydoc));
      // What an editor had to repair it saves again.
      if (mergeIntoOpenDoc(ydoc, saved, "merge")) isSettled = false;
    }
    if (saved !== before) isSettled = false;
  }
  expect(rounds).toBeLessThan(5);
  const text = read(decodeYDocFromUpdate(saved));
  for (const { ydoc } of editors) expect(read(ydoc).toJSON()).toEqual(text.toJSON());
  expect([...ids.clashes]).toEqual([]);
  const kept = wordsOf(text);
  return [...everTyped].filter((word) => !everDeleted.has(word) && !kept.has(word));
};

describe("Random edits on every side, saved in any order", () => {
  it("ends the same everywhere, fits the schema, and loses no word nobody deleted", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      try {
        expect(run(seed)).toEqual([]);
      } catch (error) {
        throw new Error(`Seed ${seed} failed`, { cause: error });
      }
    }
  }, 60_000);
});
