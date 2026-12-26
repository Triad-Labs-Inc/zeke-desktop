import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  decodeYDocFromUpdate,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import {
  applyStudioDocOps,
  mergeDocState,
  type StudioDocOp,
  type StudioDocState,
  takeBackStudioDocChanges,
} from "../src/studioDocAgents.ts";
import {
  allBlocks,
  applied,
  Dice,
  docOf,
  jsonById,
  nodeOf,
  randomBlocks,
  runsOf,
  seenOf,
} from "./studioDocFixtures.ts";

const rounds = 60;

const markdownSamples = [
  "A new line.",
  "## New heading",
  "- first\n- second\n  - nested\n\n    more",
  "1. one\n2. two",
  "- [x] done\n- [ ] to do",
  "> said\n>\n> more",
  "```ts\nlet a = 1;\n```",
  "| A | B |\n| --- | :-: |\n| 1 | **2** |",
  "One\n\n---\n\nTwo with [a link](https://zeke.example)",
];

/** `markdown` with one of its words, or a line, changed. */
const reworded = (dice: Dice, markdown: string): string => {
  const words = [...markdown.matchAll(/\b(?!https|mailto|zeke)[a-z]{4,}\b/g)].filter(
    // Never in an address, nor in the line that stands for a picture.
    ({ index }) => !/(?:https?|mailto|zeke):\S*$|\($|!\[.*$/.test(markdown.slice(0, index)),
  );
  if (words.length === 0) return `${markdown}\n\nadded`;
  const { 0: word, index } = dice.pick(words);
  return `${markdown.slice(0, index)}${dice.pick(["it", "changed", "two words"])}${markdown.slice(index + word.length)}`;
};

const randomOps = (dice: Dice, doc: StudioDocState) => {
  const blocks = allBlocks(doc);
  const ops: Array<StudioDocOp> = [];
  const named = new Set<string>();
  for (let at = 0; at < blocks.length; at += 1) {
    const block = blocks[at]!;
    const chance = dice.next();
    if (chance < 0.12) {
      ops.push({ op: "insert_blocks", after: block.id, markdown: dice.pick(markdownSamples) });
    } else if (chance < 0.22) {
      ops.push({ op: "delete_blocks", blocks: [block.id] });
      named.add(block.id);
    } else if (chance < 0.5) {
      const run = blocks.slice(at, at + 1 + dice.below(3));
      const texts = run.map(({ id, markdown, isPart }) => {
        if (isPart || dice.chance(0.3)) return markdown;
        return dice.chance(0.15) ? `![](zeke:${id})` : reworded(dice, markdown);
      });
      if (dice.chance(0.3))
        texts.splice(dice.below(texts.length + 1), 0, dice.pick(markdownSamples));
      if (dice.chance(0.2)) texts.reverse();
      if (texts.some((text) => text.trim() !== "")) {
        ops.push({
          op: "replace_blocks",
          blocks: run.map(({ id }) => id),
          markdown: texts.join("\n\n"),
        });
        for (const { id } of run) named.add(id);
        at += run.length - 1;
      }
    } else if (chance < 0.55 && blocks.length > 1) {
      // The one moved must not be named by another operation: only what is behind us is settled.
      ops.push({ op: "insert_blocks", after: null, markdown: `![](zeke:${block.id})` });
      named.add(block.id);
    }
  }
  return { ops, named };
};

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

describe("A person typing while an agent changes the doc", { timeout: 20_000 }, () => {
  it("ends the same on both sides, without losing a word nobody deleted", () => {
    let rescues = 0;
    for (let seed = 0; seed < rounds; seed += 1) {
      const dice = new Dice(seed);
      let doc = docOf(randomBlocks(dice, 1, 8));
      const open = decodeYDocFromUpdate(doc.update);
      for (let turn = 0; turn < 3; turn += 1) {
        const typed = typeAway(dice, open, `p${seed}t${turn}s`);
        const { ops } = randomOps(dice, doc);
        const agents = `agent${seed}t${turn}`;
        const answer = applyStudioDocOps(
          doc,
          [...ops, { op: "insert_blocks", after: null, markdown: agents }],
          seenOf(doc),
        );
        if (!answer.ok) throw new Error(answer.problems[0]!.message);

        // The person's save reaches the doc the agent just changed; either side may merge first.
        const main = decodeYDocFromUpdate(answer.doc.update);
        const [first, second] = dice.chance(0.5) ? [main, open] : [open, main];
        rescues += mergeDocState(first, Y.encodeStateAsUpdate(second));
        expect(mergeDocState(second, Y.encodeStateAsUpdate(first))).toBe(0);
        const merged = readProseMirrorDocFromYDoc(main);
        expect(readProseMirrorDocFromYDoc(open).toJSON()).toEqual(merged.toJSON());
        const all = plainText(main);
        for (const word of [...typed, agents]) expect(all).toContain(word);
        doc = { ...doc, update: Y.encodeStateAsUpdate(main) };
        main.destroy();
      }
      open.destroy();
    }
    expect(rescues).toBeGreaterThan(5);
  });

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
