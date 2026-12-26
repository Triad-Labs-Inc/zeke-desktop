import { type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { canSplit, Transform } from "@tiptap/pm/transform";
import { updateYFragment } from "@tiptap/y-tiptap";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { docUpdateContains, mergeDocStates, mergeIntoOpenDoc } from "../src/docMerge.ts";
import {
  decodeYDocFromUpdate,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import {
  applyStudioDocOps,
  type StudioDocChanges,
  type StudioDocSeen,
  takeBackStudioDocChanges,
} from "../src/studioDocAgents.ts";
import { Dice, docOf, randomBlocks, randomOps, schema, seenOf } from "./studioDocFixtures.ts";

/**
 * One private doc as the app has it: Main merges every change into the state
 * its file holds (`changeDoc`), an agent changes it by block from what it
 * read, maybe a while ago, and a person types in an editor that hears of all
 * that late. Every word typed is one character no other has, so none can be
 * split or mistaken.
 */

const firstWord = 0x4e00;
const lastWord = firstWord + 2_000;
const wordsIn = (node: ProseMirrorNode): ReadonlySet<string> =>
  new Set(
    Array.from(node.textBetween(0, node.content.size, "")).filter((word) => {
      const code = word.codePointAt(0)!;
      return code >= firstWord && code < lastWord;
    }),
  );
const readState = (state: Uint8Array): ProseMirrorNode => {
  const ydoc = decodeYDocFromUpdate(state);
  try {
    return readProseMirrorDocFromYDoc(ydoc, schema);
  } finally {
    ydoc.destroy();
  }
};

/** Where a caret can stand in `block`, which starts at `start`. */
const caretsIn = (block: ProseMirrorNode, start: number): ReadonlyArray<number> => {
  if (!block.isTextblock) {
    const inside: Array<number> = [];
    block.forEach((child, offset) => {
      inside.push(...caretsIn(child, start + 1 + offset));
    });
    return inside;
  }
  const { size } = block.content;
  // No caret stands in the middle of an emoji.
  return Array.from({ length: size + 1 }, (_, at) => at)
    .filter((at) => !/^[\uDC00-\uDFFF]/.test(block.textBetween(at, Math.min(at + 1, size))))
    .map((at) => start + 1 + at);
};

/** What `run` came across, to tell that it went where it should. */
interface Tally {
  changed: number;
  refused: number;
  repaired: number;
  takenBack: number;
  kept: number;
}

/** Runs one story and answers the words it lost that nobody deleted. */
const run = (seed: number, tally: Tally): ReadonlyArray<string> => {
  const dice = new Dice(seed);
  const title = "Plan";
  let saved = docOf(randomBlocks(dice, 1, 7), title).update;
  const open = decodeYDocFromUpdate(saved);
  const typed = new Set<string>();
  const deleted = new Set<string>();
  let nextWord = firstWord;

  // The agent's side: what it read, and what its run did.
  let read = { title, update: saved };
  let seen: StudioDocSeen = seenOf(read);
  let calls: Array<StudioDocChanges> = [];
  /** Where the agent last changed something: the person types there more often than elsewhere. */
  let spots: ReadonlyArray<number> = [];

  const save = (update: Uint8Array) => {
    const merged = mergeDocStates(saved, update);
    if (merged.repaired) tally.repaired += 1;
    saved = merged.state;
    readState(saved);
  };
  const hear = () => {
    if (mergeIntoOpenDoc(open, saved, "saved elsewhere")) tally.repaired += 1;
    readProseMirrorDocFromYDoc(open, schema);
  };
  const noteDeleted = (before: ProseMirrorNode, now: ProseMirrorNode) => {
    const left = wordsIn(now);
    for (const word of wordsIn(before)) if (!left.has(word)) deleted.add(word);
  };

  const type = () => {
    const before = readProseMirrorDocFromYDoc(open, schema);
    const tr = new Transform(before);
    const wanted =
      spots.length > 0 && dice.chance(0.7)
        ? dice.pick(spots) + dice.pick([-1, 0, 0, 0, 1])
        : dice.below(before.childCount);
    const top = Math.min(Math.max(0, wanted), before.childCount - 1);
    const places = caretsIn(before.child(top), before.resolve(0).posAtIndex(top));
    if (places.length === 0) return;
    const place = dice.pick(places);
    const chance = dice.next();
    const $place = before.resolve(place);
    if (chance < 0.75) {
      const word = String.fromCodePoint(nextWord);
      nextWord += 1;
      typed.add(word);
      tr.insert(place, schema.text(word));
    } else if (chance < 0.82) {
      if (canSplit(before, place)) tr.split(place);
    } else if (chance < 0.88) {
      tr.setBlockType(place, place, schema.nodes["heading"]!, { level: 2 });
    } else if (chance < 0.94) {
      tr.deleteRange(place, dice.pick(places));
    } else {
      tr.deleteRange($place.before(1), $place.after(1));
    }
    tr.doc.check();
    noteDeleted(before, tr.doc);
    updateYFragment(open, open.getXmlFragment(docYjsFragmentName), tr.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  };

  const agentReads = () => {
    read = { title, update: saved };
    seen = seenOf(read);
  };
  const agentChanges = () => {
    const { ops } = randomOps(dice, read);
    if (ops.length === 0) return;
    const now = { title, update: saved };
    let answer = applyStudioDocOps(now, ops, seen);
    if (!answer.ok) {
      // It read the doc before the person's last save: it is told, and works from what is there now.
      const codes = new Set(answer.problems.map(({ code }) => code));
      expect([...codes].filter((code) => code !== "version_conflict")).toEqual(
        codes.has("not_found") ? ["not_found"] : [],
      );
      expect(saved).toBe(now.update);
      tally.refused += 1;
      agentReads();
      const again = randomOps(dice, read).ops;
      if (again.length === 0) return;
      answer = applyStudioDocOps(now, again, seen);
      if (!answer.ok) throw new Error(answer.problems[0]!.message);
    }
    const { change, changes, doc } = answer;
    const before = readState(saved);
    save(change);
    const after = readState(saved);
    // The small update makes in Main just what the operations made.
    expect(after.toJSON()).toEqual(readState(doc.update).toJSON());
    noteDeleted(before, after);
    calls.push(structuredClone(changes));
    tally.changed += 1;
    const ids = [...seenOf(doc).blocks.keys()];
    spots = changes.blocks.map((each) =>
      ids.indexOf("id" in each ? each.id : (each.place.above ?? each.place.below ?? "")),
    );
    agentReads();
  };
  const takeBack = () => {
    if (calls.length === 0) return;
    const before = wordsIn(readState(saved));
    const back = takeBackStudioDocChanges({ title, update: saved }, calls);
    save(back.change);
    const after = readState(saved);
    expect(after.toJSON()).toEqual(readState(back.doc.update).toJSON());
    // A word the agent had put in a sentence of its own goes with it only when its old block
    // stays, and then the person is offered that one's old text.
    const offered = new Set(
      back.kept.flatMap((each) =>
        "before" in each ? [...wordsIn(schema.nodeFromJSON(each.before))] : [],
      ),
    );
    const left = wordsIn(after);
    const gone = [...before].filter((word) => !left.has(word));
    expect(gone.filter((word) => !offered.has(word))).toEqual([]);
    for (const word of gone) deleted.add(word);
    tally.takenBack += back.restored;
    tally.kept += back.kept.length;
    calls = [];
  };

  for (let step = 0; step < 24; step += 1) {
    const chance = dice.next();
    if (chance < 0.5) type();
    else if (chance < 0.62) save(Y.encodeStateAsUpdate(open));
    else if (chance < 0.72) hear();
    else if (chance < 0.77) agentReads();
    else if (chance < 0.93) agentChanges();
    else takeBack();
  }
  if (dice.chance(0.5)) takeBack();

  // All is saved and heard: both sides are the same, and nothing is left to send.
  save(Y.encodeStateAsUpdate(open));
  hear();
  expect(readProseMirrorDocFromYDoc(open, schema).toJSON()).toEqual(readState(saved).toJSON());
  save(Y.encodeStateAsUpdate(open));
  expect(docUpdateContains(saved, Y.encodeStateAsUpdate(open))).toBe(true);
  open.destroy();
  const left = wordsIn(readState(saved));
  return [...typed].filter((word) => !deleted.has(word) && !left.has(word));
};

const firstSeed = 0;
const seeds = 60;

describe("An agent and a person changing one doc through Main", () => {
  it("ends the same everywhere and loses no word nobody deleted, taking back included", () => {
    const tally: Tally = { changed: 0, refused: 0, repaired: 0, takenBack: 0, kept: 0 };
    for (let seed = firstSeed; seed < firstSeed + seeds; seed += 1) {
      try {
        expect(run(seed, tally)).toEqual([]);
      } catch (error) {
        throw new Error(`Seed ${seed} failed`, { cause: error });
      }
    }
    // Each of these must have come up often, or the test says little.
    for (const count of Object.values(tally)) expect(count).toBeGreaterThan(seeds / 6);
  }, 20_000);
});
