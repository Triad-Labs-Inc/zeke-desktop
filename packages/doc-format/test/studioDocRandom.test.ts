import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  decodeYDocFromUpdate,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import {
  applyStudioDocOps,
  renameStudioDocChanges,
  type StudioDocChanges,
  type StudioDocOp,
  type StudioDocState,
  takeBackStudioDocChanges,
} from "../src/studioDocAgents.ts";
import {
  allBlocks,
  applied,
  Dice,
  docOf,
  edited,
  jsonById,
  nodeOf,
  list,
  paragraph,
  picture,
  randomBlocks,
  randomOps,
  runsOf,
  seenOf,
  text,
} from "./studioDocFixtures.ts";

const rawRounds = process.env["ZEKE_DOC_ROUNDS"];
const parsedRounds = Number(rawRounds);
const rounds =
  rawRounds !== undefined && rawRounds !== "" && Number.isInteger(parsedRounds) && parsedRounds >= 1
    ? parsedRounds
    : 20;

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

  it("puts a picture where its own line stands, in whatever Markdown, or refuses", () => {
    const doc = docOf([paragraph(text("one")), picture("map"), paragraph(text("end"))]);
    const line = allBlocks(doc)[1]!.markdown;
    const around =
      "text;- item;  - inner;1. one;10. ten;> quote;> - in;- [ ] task;-;- ```;  ```;```;~~~;| A | B |;| --- | --- |;| 1 | 2 |;---;===;;;# head;    code;<div>;<!--;[a]: https://zeke.example;[a];`open;**bold;\\;  more".split(
        ";",
      );
    const before = [
      "",
      "",
      "",
      " ",
      "   ",
      "    ",
      "      ",
      "\t",
      "> ",
      "- ",
      "  - ",
      "1. ",
      "| ",
    ];
    let placed = 0;
    for (let seed = 0; seed < rounds * 10; seed += 1) {
      const dice = new Dice(seed);
      const lines = dice.list(0, 5, () => dice.pick(around));
      const start = dice.pick(before);
      lines.splice(dice.below(lines.length + 1), 0, `${start}${line}`);
      const markdown = lines.join("\n");
      const ops = [{ op: "insert_blocks", after: null, markdown }];
      const answer = applyStudioDocOps(doc, ops, seenOf(doc));
      if (!answer.ok) continue;
      expect(partsIn(answer.doc)).toEqual(partsIn(doc));
      const isPlaced = answer.changes.blocks.some(({ kind }) => kind !== "added");
      let isCode = false;
      let isOutside = false;
      let atTop = 0;
      nodeOf(answer.doc).descendants((node, _at, parent) => {
        if (node.type.name === "docImage" && parent?.type.name === "doc") atTop += 1;
        if (!node.isText || !node.text!.includes("zeke:")) return;
        const inCode =
          parent?.type.name === "codeBlock" || node.marks.some(({ type }) => type.name === "code");
        if (inCode) isCode = true;
        else isOutside = true;
      });
      expect({ markdown, isCode, isOutside }).toEqual({
        markdown,
        isCode: !isPlaced,
        isOutside: false,
      });
      if (!isPlaced) continue;
      placed += 1;
      // Not moved in, it is in no list or quote above it.
      expect({ markdown, isIn: start === "" && atTop === 0 }).toEqual({ markdown, isIn: false });
    }
    expect(placed).toBeGreaterThan(rounds);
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

const textsOf = (within: Y.XmlFragment): Array<Y.XmlText> => {
  const texts: Array<Y.XmlText> = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText) texts.push(child);
      else if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(within);
  return texts;
};

const plainText = (ydoc: Y.Doc) =>
  textsOf(ydoc.getXmlFragment(docYjsFragmentName))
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
    const texts = textsOf(fragment);
    const chance = dice.next();
    if (chance < 0.7 && texts.length > 0) {
      const into = dice.pick(texts);
      into.insert(dice.below(into.length + 1), word);
      typed.add(word);
    } else if (chance < 0.85) {
      const added = new Y.XmlElement("paragraph");
      added.insert(0, [new Y.XmlText(word)]);
      fragment.insert(dice.below(fragment.length + 1), [added]);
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
      for (const each of pictures) expect(left).toContain(each);
      expect(new Set(left).size).toBe(left.length);
      ydoc.destroy();
      open.destroy();
    }
    expect(kept).toBeGreaterThan(5);
  });
});

const people = "the launch budget plan team is still open for may in june small to ideas and".split(
  " ",
);
/** The sentences of a doc written with few words, so that each word and most pairs stand in many. */
const sentenceOf = (dice: Dice) => `${dice.list(4, 12, () => dice.pick(people)).join(" ")}.`;

/** What an agent does with whole sentences: it splits, joins, swaps, moves, deletes and turns into headings. */
const sentenceOps = (dice: Dice, doc: StudioDocState): Array<StudioDocOp> => {
  const blocks = allBlocks(doc);
  const ops: Array<StudioDocOp> = [];
  for (let at = 0; at < blocks.length;) {
    const run = blocks.slice(at, at + 1 + dice.below(3));
    at += run.length;
    const ids = run.map(({ id }) => id);
    const texts = run.map(({ markdown }) =>
      markdown.replace(/^#+ |^- /gm, "").replaceAll("\n", " "),
    );
    // An earlier call may have deleted all there was.
    if (texts.every((each) => each === "")) continue;
    const sentences = texts.join(" ").split(/(?<=\.) /);
    const replace = (markdown: string) => ops.push({ op: "replace_blocks", blocks: ids, markdown });
    switch (dice.below(9)) {
      case 0:
        replace(sentences.join("\n\n"));
        break;
      case 1:
        replace(sentences.join(" "));
        break;
      case 2:
        replace(`- ${sentences.join("\n- ")}`);
        break;
      case 3:
        replace(sentences.toReversed().join("\n\n"));
        break;
      case 4:
        replace(texts.map((each) => `## ${each}`).join("\n\n"));
        break;
      case 5:
        ops.push({ op: "delete_blocks", blocks: ids });
        break;
      case 6:
        ops.push({ op: "insert_blocks", after: ids[0]!, markdown: sentenceOf(dice) });
        break;
      case 7:
        if (blocks.length > 1) {
          ops.push({ op: "insert_blocks", after: null, markdown: `![](zeke:${ids[0]})` });
        }
        break;
      default:
    }
  }
  return ops;
};

const blockTextsOf = (doc: StudioDocState): ReadonlyArray<string> => {
  const texts: Array<string> = [];
  nodeOf(doc).descendants((node) => {
    if (node.isTextblock) texts.push(node.textContent);
  });
  return texts;
};

/** A doc of sentences, and what one to three calls of an agent made of it. */
const story = (seed: number) => {
  const dice = new Dice(seed);
  const texts = dice.list(3, 7, () => dice.list(1, 3, () => sentenceOf(dice)).join(" "));
  const doc = docOf(texts.map((each) => paragraph(text(each))));
  let now = doc;
  const calls: Array<StudioDocChanges> = [];
  for (let call = 0; call < 1 + dice.below(3); call += 1) {
    const ops = sentenceOps(dice, now);
    if (ops.length === 0) continue;
    const answer = applied(now, ...ops);
    calls.push(answer.changes);
    now = answer.doc;
  }
  return { dice, texts, now, calls };
};

/** What some runs, whose calls came in turns, made of a doc by deleting, moving and adding whole blocks. */
const turns = (seed: number, runCount: number) => {
  const dice = new Dice(seed);
  const texts = Array.from({ length: 4 + dice.below(6) }, (_, at) => `Paragraph ${at}`);
  let now = docOf(texts.map((each) => paragraph(text(each))));
  const runs = Array.from({ length: runCount }, (): Array<StudioDocChanges> => []);
  const callCount = runCount + dice.below(4);
  let moves = 0;
  for (let call = 0; call < callCount; call += 1) {
    const ops: Array<StudioDocOp> = [];
    for (const { id, markdown } of allBlocks(now)) {
      const isTheirs = markdown.startsWith("Paragraph");
      const chance = dice.next();
      if (chance < 0.3 && isTheirs) ops.push({ op: "delete_blocks", blocks: [id] });
      else if (chance < 0.4) {
        ops.push({ op: "insert_blocks", after: id, markdown: `New ${call} ${ops.length}` });
      } else if (chance < 0.47 && isTheirs && call === callCount - 1) {
        // One that is moved and then deleted would rightly stay.
        moves += 1;
        ops.push({ op: "insert_blocks", after: null, markdown: `![](zeke:${id})` });
      }
    }
    if (ops.length === 0) continue;
    const answer = applied(now, ...ops);
    runs[call < runCount ? call : dice.below(runCount)]!.push(answer.changes);
    now = answer.doc;
  }
  return { dice, texts, now, runs, moves };
};

describe("Taking back several runs in any order", { timeout: 20_000 }, () => {
  it.each([2, 3])("puts all blocks of %s runs back in their order", (runCount) => {
    const wrong: Array<number> = [];
    for (let seed = 0; seed < rounds * 10; seed += 1) {
      const { dice, texts, now, runs, moves } = turns(seed, runCount);
      let doc = now;
      const left = [...runs.keys()];
      while (left.length > 0) {
        const [run] = left.splice(dice.below(left.length), 1);
        const others = runs.filter((_, at) => at !== run);
        const back = takeBackStudioDocChanges(doc, runs[run!]!, others);
        expect({ seed, kept: back.kept }).toEqual({ seed, kept: [] });
        doc = back.doc;
        for (const at of left) {
          runs[at] = [...renameStudioDocChanges(runs[at]!, back.renamed, back.places)];
        }
        if (moves > 0) continue;
        // What is back stands in its order among the rest at once.
        const there = blockTextsOf(doc).filter((each) => texts.includes(each));
        if (there.join() !== texts.filter((each) => there.includes(each)).join()) wrong.push(seed);
      }
      // A doc that ran empty on the way got an empty paragraph.
      if (
        blockTextsOf(doc)
          .filter((each) => each !== "")
          .join() !== texts.join()
      ) {
        wrong.push(seed);
      }
    }
    expect([...new Set(wrong)]).toEqual([]);
  });
});

describe("Taking back what an agent did with whole sentences", { timeout: 20_000 }, () => {
  it("loses no sentence of the person's, whatever they edited or deleted since", () => {
    let kept = 0;
    for (let seed = 0; seed < rounds * 5; seed += 1) {
      const { dice, texts, now, calls } = story(seed);
      const since = edited(now, (fragment) => {
        for (let step = 0; step < 1 + dice.below(3); step += 1) {
          const at = dice.below(fragment.length);
          if (fragment.length > 1 && dice.chance(0.25)) {
            fragment.delete(at, 1);
            continue;
          }
          const block = fragment.get(at);
          const own = block instanceof Y.XmlElement ? textsOf(block) : [];
          const into = own.length === 0 ? undefined : dice.pick(own);
          into?.insert(
            dice.chance(0.5) ? 0 : into.length,
            dice.pick([" Or later.", " My words. "]),
          );
        }
      });
      const sentences = texts.flatMap((each) => each.split(/(?<=\.) /));
      const before = blockTextsOf(since);
      const back = takeBackStudioDocChanges(since, calls);
      const after = blockTextsOf(back.doc);
      const lost = sentences.filter(
        (sentence) =>
          before.some((each) => each.includes(sentence)) &&
          !after.some((each) => each.includes(sentence)),
      );
      expect({ seed, lost }).toEqual({ seed, lost: [] });
      kept += back.kept.length;
    }
    expect(kept).toBeGreaterThan(rounds);
  });

  it("takes runs back one by one, the newest first, each on its own record", () => {
    for (let seed = 0; seed < rounds * 5; seed += 1) {
      const { texts, now, calls } = story(seed);
      let doc = now;
      let records: ReadonlyArray<StudioDocChanges> = calls;
      while (records.length > 0) {
        const back = takeBackStudioDocChanges(doc, records.slice(-1));
        expect({ seed, kept: back.kept }).toEqual({ seed, kept: [] });
        doc = back.doc;
        records = renameStudioDocChanges(records.slice(0, -1), back.renamed);
      }
      expect({ seed, texts: blockTextsOf(doc) }).toEqual({ seed, texts });
    }
  });

  it("puts every block back in its order around what the person added", () => {
    for (let seed = 0; seed < rounds * 5; seed += 1) {
      const { dice, texts, now, calls } = story(seed);
      const since = edited(now, (fragment) => {
        for (let step = 0; step < dice.below(4); step += 1) {
          const added = new Y.XmlElement("paragraph");
          added.insert(0, [new Y.XmlText("Mine")]);
          fragment.insert(dice.below(fragment.length + 1), [added]);
        }
      });
      const back = takeBackStudioDocChanges(since, calls);
      expect(back.kept).toEqual([]);
      const left = blockTextsOf(back.doc).filter((each) => each !== "Mine");
      expect({ seed, left }).toEqual({ seed, left: texts });
    }
  });

  it("loses and doubles no picture that went from block to block along with sentences", () => {
    let kept = 0;
    for (let seed = 0; seed < rounds * 4; seed += 1) {
      const dice = new Dice(seed);
      let count = 0;
      const sentence = () => `${sentenceOf(dice).slice(0, -1)} ${(count += 1)}.`;
      const blocks = dice.list(3, 6, () => {
        const block = dice.below(3);
        if (block === 0) return picture(`${(count += 1)}`);
        const said = paragraph(text(`${sentence()} ${sentence()}`));
        return block === 1 ? said : list([said, picture(`${(count += 1)}`)]);
      });
      const doc = docOf([paragraph(text(sentence())), ...blocks]);
      const [first, ...others] = allBlocks(doc);
      // Every sentence and picture goes to any of the blocks.
      const pieces = others.flatMap(({ markdown, parts, isPart }) => [
        ...parts.map(({ id }) => `![](zeke:${id})`),
        ...(isPart ? [] : (markdown.match(/[a-z][a-z ]+ \d+\./g) ?? [])),
      ]);
      const texts = others.map(() => "New here.");
      for (const piece of pieces) {
        const into = dice.below(texts.length);
        const isAlone = piece.startsWith("!") || texts[into]!.endsWith(")") || dice.chance(0.5);
        texts[into] += isAlone ? `\n\n> ${piece}` : ` ${piece}`;
      }
      const { doc: now, changes } = applied(
        doc,
        { op: "insert_blocks", after: first!.id, markdown: sentence() },
        ...others.map(({ id }, at) => ({
          op: "replace_blocks",
          blocks: [id],
          markdown: texts[at],
        })),
      );
      const since = edited(now, (fragment) => {
        dice.pick(textsOf(fragment)).insert(0, "Mine. ");
      });
      const back = takeBackStudioDocChanges(since, [changes]);
      kept += back.kept.length;
      expect({ seed, pictures: partsIn(back.doc) }).toEqual({ seed, pictures: partsIn(doc) });
      const [was, is] = [blockTextsOf(doc).join("\n"), blockTextsOf(back.doc).join("\n")];
      const lost = (was.match(/[a-z][a-z ]+ \d+\./g) ?? []).filter((each) => !is.includes(each));
      expect({ seed, lost }).toEqual({ seed, lost: [] });
    }
    expect(kept).toBeGreaterThan(rounds);
  });
});
