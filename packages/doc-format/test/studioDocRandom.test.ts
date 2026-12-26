import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  decodeYDocFromUpdate,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import { type StudioDocState, takeBackStudioDocChanges } from "../src/studioDocAgents.ts";
import {
  applied,
  Dice,
  docOf,
  jsonById,
  nodeOf,
  randomBlocks,
  randomOps,
  runsOf,
} from "./studioDocFixtures.ts";

const rounds = 60;

const contentOf = (doc: StudioDocState) => JSON.stringify(nodeOf(doc).toJSON());

const blockIdsIn = (doc: StudioDocState) => {
  const ids: Array<string> = [];
  nodeOf(doc).descendants((node) => {
    const id: unknown = node.attrs["blockId"];
    if (typeof id === "string") ids.push(id);
  });
  return ids;
};

const partsIn = (doc: StudioDocState) => {
  const found: Array<string> = [];
  nodeOf(doc).descendants((node) => {
    if (node.type.name === "docImage") found.push(JSON.stringify(node.toJSON()));
  });
  return found.toSorted();
};

describe("Random docs and operations", { timeout: 20_000 }, () => {
  it("leaves every block nobody named as it was, to the letter", () => {
    let applications = 0;
    for (let seed = 0; seed < rounds; seed += 1) {
      const dice = new Dice(seed);
      const doc = docOf(randomBlocks(dice, 2, 10));
      const { ops, named } = randomOps(dice, doc);
      if (ops.length === 0) continue;
      const { doc: after, change, changes } = applied(doc, ...ops);
      applications += 1;
      const was = jsonById(doc);
      const is = jsonById(after);
      const stayed = [...was.keys()].filter((id) => !named.has(id));
      expect([...is.keys()].filter((id) => stayed.includes(id))).toEqual(stayed);
      for (const id of stayed) expect(is.get(id)).toBe(was.get(id));
      // The record names just what differs.
      const told = new Set(changes.blocks.flatMap((each) => ("id" in each ? [each.id] : [])));
      expect([...is].filter(([id, json]) => !told.has(id) && json !== was.get(id))).toEqual([]);
      // The small update makes the same doc of the old one.
      const merged = decodeYDocFromUpdate(doc.update);
      Y.applyUpdate(merged, change);
      expect(readProseMirrorDocFromYDoc(merged).toJSON()).toEqual(nodeOf(after).toJSON());
      nodeOf(after).check();
      expect(new Set(blockIdsIn(after)).size).toBe(blockIdsIn(after).length);
      merged.destroy();
    }
    expect(applications).toBeGreaterThan(rounds / 2);
  });

  it("never loses or changes a picture that no operation deletes", () => {
    for (let seed = 0; seed < rounds; seed += 1) {
      const dice = new Dice(seed);
      const doc = docOf(randomBlocks(dice, 2, 8));
      const ops = randomOps(dice, doc).ops.filter(({ op }) => op !== "delete_blocks");
      if (ops.length === 0) continue;
      expect(partsIn(applied(doc, ...ops).doc)).toEqual(partsIn(doc));
    }
  });

  it("takes everything back when nobody edited since, over several calls", () => {
    for (let seed = 0; seed < rounds; seed += 1) {
      const dice = new Dice(seed);
      const doc = docOf(randomBlocks(dice, 1, 8));
      let now = doc;
      const calls = [];
      for (let call = 0; call < 3; call += 1) {
        const { ops } = randomOps(dice, now);
        if (ops.length === 0) continue;
        const answer = applied(now, ...ops, { op: "set_title", title: `Title ${call}` });
        calls.push(structuredClone(answer.changes));
        now = answer.doc;
      }
      const back = takeBackStudioDocChanges(now, calls);
      expect(back.kept).toEqual([]);
      expect(back.doc.title).toBe(doc.title);
      expect(contentOf(back.doc)).toBe(contentOf(doc));
    }
  });
});

const textsOf = (ydoc: Y.Doc): Array<Y.XmlText> => {
  const texts: Array<Y.XmlText> = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText) texts.push(child);
      else if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(ydoc.getXmlFragment(docYjsFragmentName));
  return texts;
};

const plainText = (ydoc: Y.Doc) =>
  textsOf(ydoc)
    .map((each) =>
      runsOf(each)
        .map((run) => run.text)
        .join(""),
    )
    .join("\n");

/** A person's edits on their open doc. Answers the words typed that are still there. */
const typeAway = (dice: Dice, ydoc: Y.Doc, name: string): ReadonlySet<string> => {
  const typed = new Set<string>();
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  for (let step = 0; step < 1 + dice.below(5); step += 1) {
    const word = `${name}${step}x`;
    const texts = textsOf(ydoc);
    const chance = dice.next();
    if (chance < 0.7 && texts.length > 0) {
      const into = dice.pick(texts);
      into.insert(dice.below(into.length + 1), word);
      typed.add(word);
    } else if (chance < 0.85) {
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText(word)]);
      fragment.insert(dice.below(fragment.length + 1), [paragraph]);
      typed.add(word);
    } else if (fragment.length > 1) {
      fragment.delete(dice.below(fragment.length), 1);
    }
  }
  const left = plainText(ydoc);
  return new Set([...typed].filter((word) => left.includes(word)));
};

describe("A person typing after an agent changed the doc", { timeout: 20_000 }, () => {
  it("keeps what someone wrote since when the agent's changes are taken back", () => {
    let kept = 0;
    for (let seed = 0; seed < rounds; seed += 1) {
      const dice = new Dice(seed);
      const doc = docOf(randomBlocks(dice, 2, 8));
      const { ops } = randomOps(dice, doc);
      if (ops.length === 0) continue;
      const { doc: after, changes } = applied(doc, ...ops);
      const open = decodeYDocFromUpdate(after.update);
      const typed = typeAway(dice, open, `p${seed}s`);
      const pictures = partsIn({ ...after, update: Y.encodeStateAsUpdate(open) });
      const back = takeBackStudioDocChanges({ ...after, update: Y.encodeStateAsUpdate(open) }, [
        changes,
      ]);
      kept += back.kept.length;
      expect(back.restored + back.kept.length).toBeLessThanOrEqual(changes.blocks.length);
      nodeOf(back.doc).check();
      const ydoc = decodeYDocFromUpdate(back.doc.update);
      const all = plainText(ydoc);
      for (const word of typed) expect(all).toContain(word);
      const left = partsIn(back.doc);
      for (const picture of pictures) expect(left).toContain(picture);
      expect(new Set(left).size).toBe(left.length);
      ydoc.destroy();
      open.destroy();
    }
    expect(kept).toBeGreaterThan(5);
  });
});
