// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { canSplit } from "@tiptap/pm/transform";
import { updateYFragment, yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { docUpdateReadingAs, mergeDocStates } from "../src/docMerge.ts";
import { mergeIntoEditor } from "../src/docMergeEditor.ts";
import { RepairIds } from "./docMergeRepairs.ts";
import {
  buildDocSchema,
  createCollaborativeDocExtensions,
  decodeYDocFromUpdate,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";

/**
 * A saved version merged into the doc of a real editor: the caret goes where
 * the person's words went, and undo never writes words twice.
 */

const editors: Array<Editor> = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const schema = buildDocSchema();
const paragraph = (text: string) => ({
  type: "paragraph",
  content: text === "" ? [] : [{ type: "text", text }],
});

const stateOfJson = (...content: ReadonlyArray<unknown>) => {
  const ydoc = new Y.Doc();
  const node = schema.nodeFromJSON({ type: "doc", content });
  updateYFragment(ydoc, ydoc.getXmlFragment(docYjsFragmentName), node, {
    mapping: new Map(),
    isOMark: new Map(),
  });
  return Y.encodeStateAsUpdate(ydoc);
};
const readState = (state: Uint8Array) => readProseMirrorDocFromYDoc(decodeYDocFromUpdate(state));

/** An open doc: the editor on it, what it would save, and how it hears of a saved version. */
const open = (state: Uint8Array) => {
  const ydoc = decodeYDocFromUpdate(state);
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: createCollaborativeDocExtensions(ydoc),
  });
  editors.push(editor);
  return {
    editor,
    state: () => Y.encodeStateAsUpdate(ydoc),
    hear: (saved: Uint8Array) => mergeIntoEditor(editor, saved, "saved elsewhere"),
    change: (make: (tr: Transaction) => Transaction) => editor.view.dispatch(make(editor.state.tr)),
    type: (words: string) => editor.view.dispatch(editor.state.tr.insertText(words)),
    /** Ends the undo step: what comes next is another. */
    pause: () => yUndoPluginKey.getState(editor.state)?.undoManager.stopCapturing(),
  };
};

const blocksOf = (node: ProseMirrorNode) => {
  const blocks: Array<string> = [];
  node.descendants((child) => {
    if (child.isTextblock) blocks.push(child.textContent);
  });
  return blocks;
};

const caretAfter = (editor: Editor, words: string) => {
  let found = -1;
  editor.state.doc.descendants((node, position) => {
    const at = node.isText ? (node.text ?? "").indexOf(words) : -1;
    if (at >= 0 && found < 0) found = position + at + words.length;
  });
  editor.commands.setTextSelection(found);
};

/** The second block taken away by someone else. */
const withoutSecond = (state: Uint8Array) => {
  const agent = open(state);
  const start = agent.editor.state.doc.child(0).nodeSize;
  agent.change((tr) => tr.delete(start, start + tr.doc.child(1).nodeSize));
  return mergeDocStates(state, agent.state()).state;
};

describe("mergeIntoEditor", () => {
  it("takes the caret along when the block it is in is gone, and its words are rescued", () => {
    const start = stateOfJson(paragraph("Top"), paragraph("Old"), paragraph("End"));
    const person = open(start);
    caretAfter(person.editor, "Old");
    person.type(" meet at noo");
    const sent = person.state();
    person.type("n on Friday");
    person.hear(mergeDocStates(withoutSecond(start), sent).state);
    expect(blocksOf(person.editor.state.doc)).toEqual(["Top", " meet at noon on Friday", "End"]);
    person.type("!");
    expect(blocksOf(person.editor.state.doc)).toEqual(["Top", " meet at noon on Friday!", "End"]);
  });

  it("keeps the caret among the words when it was not at their end, and a selection too", () => {
    const start = stateOfJson(paragraph("Top"), paragraph("Old"), paragraph("End"));
    const person = open(start);
    caretAfter(person.editor, "Old");
    person.type(" one two");
    const at = person.editor.state.selection.head;
    person.editor.commands.setTextSelection({ from: at - 7, to: at - 4 });
    person.hear(withoutSecond(start));
    const { from, to } = person.editor.state.selection;
    expect(person.editor.state.doc.textBetween(from, to)).toBe("one");
  });

  it("keeps the caret in words joined to what the other side typed in the same paragraph", () => {
    // Which of the two comes first is up to Yjs, so try until both have.
    for (let time = 0; time < 12; time += 1) {
      const start = stateOfJson(paragraph(""));
      const [person, other] = [open(start), open(start)];
      person.type("mine");
      other.type("theirs");
      const saved = mergeDocStates(other.state(), person.state()).state;
      person.type("More");
      person.hear(saved);
      person.type("!");
      expect(blocksOf(person.editor.state.doc)).toHaveLength(1);
      expect(blocksOf(person.editor.state.doc)[0]).toContain("mineMore!");
    }
  });

  it("ends the undo history at a restore, and only there", () => {
    const start = stateOfJson(paragraph("one foo two"), paragraph("End"));
    const person = open(start);
    caretAfter(person.editor, "one foo ");
    const { head } = person.editor.state.selection;
    person.change((tr) => tr.delete(head - 4, head));
    person.pause();
    const saved = mergeDocStates(start, person.state()).state;

    // Someone else's change leaves it alone.
    const agent = open(saved);
    caretAfter(agent.editor, "End");
    agent.type(" of it");
    const changed = mergeDocStates(saved, agent.state()).state;
    person.hear(changed);
    person.editor.commands.undo();
    expect(blocksOf(person.editor.state.doc)).toEqual(["one foo two", "End of it"]);
    person.editor.commands.redo();
    expect(blocksOf(person.editor.state.doc)).toEqual(["one two", "End of it"]);

    person.hear(docUpdateReadingAs(mergeDocStates(changed, person.state()).state, start));
    expect(blocksOf(person.editor.state.doc)).toEqual(["one foo two", "End"]);
    person.editor.commands.undo();
    expect(blocksOf(person.editor.state.doc)).toEqual(["one foo two", "End"]);
    person.type("new ");
    person.editor.commands.undo();
    expect(blocksOf(person.editor.state.doc)).toEqual(["one foo two", "End"]);
  });
});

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

/** How often each word stands in `node`, in its text or on a picture: a word is one letter. */
const wordsOf = (node: ProseMirrorNode) => {
  const words = new Map<string, number>();
  let text = node.textBetween(0, node.content.size, "");
  node.descendants(({ attrs }) => {
    if (typeof attrs["caption"] === "string") text += attrs["caption"];
  });
  for (const word of text) words.set(word, (words.get(word) ?? 0) + 1);
  return words;
};

/**
 * Two editors, an agent and a file, in an order `seed` decides: edits, undo and
 * redo, saves that arrive late or are held after the editor closed, restores.
 * Answers the words lost that nobody deleted.
 */
const run = (seed: number) => {
  const random = randomOf(seed);
  let nextWord = 0x4e00;
  const typed = new Set<string>();
  const deleted = new Set<string>();
  const newWord = () => {
    const word = String.fromCodePoint((nextWord += 1));
    typed.add(word);
    return word;
  };
  let saved = stateOfJson(paragraph(newWord() + newWord()), paragraph(""), {
    type: "bulletList",
    content: [newWord(), newWord()].map((word) => ({
      type: "listItem",
      content: [paragraph(word)],
    })),
  });
  const earlier = [saved];
  const ids = new RepairIds();
  const save = (state: Uint8Array) => {
    saved = mergeDocStates(saved, state).state;
    ids.look(decodeYDocFromUpdate(saved));
    earlier.push(saved);
  };
  /** Notes what an edit took away; undo and redo may bring it back. */
  const note = (before: ProseMirrorNode, now: ProseMirrorNode, isUndo: boolean) => {
    const [was, is] = [wordsOf(before), wordsOf(now)];
    for (const [word, count] of was) if ((is.get(word) ?? 0) < count) deleted.add(word);
    if (!isUndo) return;
    for (const [word, count] of is) if ((was.get(word) ?? 0) < count) deleted.delete(word);
  };

  const edit = ({ editor, change, pause }: ReturnType<typeof open>) => {
    const { doc } = editor.state;
    const places: Array<number> = [];
    doc.descendants((node, position) => {
      if (!node.isTextblock) return;
      for (let at = 0; at <= node.content.size; at += 1) places.push(position + 1 + at);
    });
    const place = places[random(places.length)];
    if (place === undefined) return;
    const $place = doc.resolve(place);
    const own = editor.schema;
    change((tr) => {
      switch (random(10)) {
        case 0:
          return canSplit(doc, place) ? tr.split(place) : tr;
        case 1:
          return tr.delete(place, Math.min($place.end(), place + 1 + random(3)));
        case 2:
          return doc.childCount > 1 ? tr.delete($place.before(1), $place.after(1)) : tr;
        case 3:
          return tr.setBlockType(place, place, own.nodes["heading"]!, { level: 2 });
        case 4:
          return tr.insert(
            $place.after(1),
            own.node("docImage", { imageId: `image-${random(1_000_000)}` }),
          );
        case 5: {
          doc.forEach(({ type, attrs }, position) => {
            if (type.name !== "docImage" || random(2) === 0) return;
            tr.setNodeAttribute(
              position,
              "caption",
              `${String(attrs["caption"] ?? "")}${newWord()}`,
            );
          });
          return tr;
        }
        default:
          return tr.insert(place, own.text(newWord()));
      }
    });
    note(doc, editor.state.doc, false);
    if (random(2) === 0) pause();
  };

  const people = [open(saved), open(saved)];
  const sent: Array<Uint8Array> = [];
  for (let step = 0; step < 45; step += 1) {
    const index = random(people.length);
    const person = people[index]!;
    const { editor } = person;
    switch (random(12)) {
      case 0: {
        const before = editor.state.doc;
        if (random(3) === 0) editor.commands.redo();
        else editor.commands.undo();
        note(before, editor.state.doc, true);
        break;
      }
      case 1:
      case 2:
        sent.push(person.state());
        break;
      case 3:
      case 4:
        if (sent.length > 0) save(sent.splice(random(sent.length), 1)[0]!);
        break;
      case 5:
      case 6:
        person.hear(saved);
        ids.look(decodeYDocFromUpdate(person.state()));
        break;
      case 7:
        // It closes with its edits held, and the doc is opened again.
        sent.push(person.state());
        editor.destroy();
        people[index] = open(saved);
        break;
      case 8: {
        const agent = open(saved);
        edit(agent);
        save(agent.state());
        break;
      }
      case 9:
        if (random(3) === 0) {
          const before = readState(saved);
          save(docUpdateReadingAs(saved, earlier[random(earlier.length)]!));
          note(before, readState(saved), false);
        }
        break;
      default:
        edit(person);
    }
  }
  for (const state of sent) save(state);
  let rounds = 0;
  for (let isSettled = false; !isSettled && rounds < 6; rounds += 1) {
    const before = saved;
    isSettled = true;
    for (const person of people) {
      save(person.state());
      if (person.hear(saved)) isSettled = false;
    }
    if (saved !== before) isSettled = false;
  }
  expect(rounds).toBeLessThan(6);
  for (const { editor } of people) {
    expect(blocksOf(editor.state.doc)).toEqual(blocksOf(readState(saved)));
  }
  expect([...ids.clashes]).toEqual([]);
  const kept = wordsOf(readState(saved));
  return [...typed].filter((word) => !deleted.has(word) && !kept.has(word));
};

describe("Random edits, undo and restores in real editors", () => {
  it("lose no word nobody deleted, and end the same everywhere", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      try {
        expect(run(seed)).toEqual([]);
      } catch (error) {
        throw new Error(`Seed ${seed} failed`, { cause: error });
      } finally {
        for (const editor of editors.splice(0)) editor.destroy();
      }
    }
  }, 60_000);
});
