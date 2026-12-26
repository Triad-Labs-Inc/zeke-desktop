// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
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

/** Selects from after the text `from` up to after `to`, which may stand before it. */
const select = (person: ReturnType<typeof open>, from: string, to: string) => {
  caretAfter(person.editor, from);
  const anchor = person.editor.state.selection.head;
  caretAfter(person.editor, to);
  const { doc, tr, selection } = person.editor.state;
  person.editor.view.dispatch(tr.setSelection(TextSelection.create(doc, anchor, selection.head)));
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

  it("keeps the end of a selection that stays when the other is in rescued words", () => {
    const start = stateOfJson(paragraph("Top"), paragraph("Old"), paragraph("End of it"));
    for (const [from, to, selected] of [
      ["one", "End", " two|End"],
      ["End", "one", " two|End"],
      ["Top", "one", "| one"],
      ["one", "Top", "| one"],
    ] as const) {
      const person = open(start);
      caretAfter(person.editor, "Old");
      person.type(" one two");
      select(person, from, to);
      person.hear(withoutSecond(start));
      const { doc, selection } = person.editor.state;
      expect(blocksOf(doc)).toEqual(["Top", " one two", "End of it"]);
      expect(doc.textBetween(selection.from, selection.to, "|")).toBe(selected);
      expect(selection.anchor < selection.head).toBe(from === "Top" || to === "End");
    }
  });

  it("undoes and redoes typed words that were rescued, step by step", () => {
    const start = stateOfJson(paragraph("Top"), paragraph("Old"), paragraph("End"));
    const person = open(start);
    const read = () => blocksOf(person.editor.state.doc);
    caretAfter(person.editor, "Top");
    person.type(" line");
    person.pause();
    caretAfter(person.editor, "Old");
    person.type(" one");
    person.pause();
    person.type(" two");
    person.hear(withoutSecond(start));
    expect(read()).toEqual(["Top line", " one two", "End"]);

    person.editor.commands.undo();
    expect(read()).toEqual(["Top line", " one", "End"]);
    person.editor.commands.undo();
    expect(read()).toEqual(["Top line", "End"]);
    person.editor.commands.undo();
    expect(read()).toEqual(["Top", "End"]);
    for (let time = 0; time < 3; time += 1) person.editor.commands.redo();
    expect(read()).toEqual(["Top line", " one two", "End"]);

    // What it saves then reads the same, and says nothing new to it.
    const saved = mergeDocStates(withoutSecond(start), person.state()).state;
    expect(blocksOf(readState(saved))).toEqual(read());
    person.hear(saved);
    expect(read()).toEqual(["Top line", " one two", "End"]);
  });

  it("undoes rescued words that were typed, undone and redone, or rescued twice", () => {
    const start = stateOfJson(paragraph("Top"), paragraph("Old"), paragraph("End"));
    const person = open(start);
    const read = () => blocksOf(person.editor.state.doc);
    caretAfter(person.editor, "Old");
    person.type(" one");
    person.pause();
    caretAfter(person.editor, " one");
    const { head } = person.editor.state.selection;
    person.change((tr) => tr.delete(head - 4, head));
    person.editor.commands.undo();
    const first = withoutSecond(start);
    person.hear(first);
    expect(read()).toEqual(["Top", " one", "End"]);

    // The block they were rescued to goes too, while the person writes in it.
    const saved = mergeDocStates(first, person.state()).state;
    caretAfter(person.editor, " one");
    person.pause();
    person.type(" two");
    person.hear(withoutSecond(saved));
    expect(read()).toEqual(["Top", " two", "End"]);
    person.editor.commands.undo();
    expect(read()).toEqual(["Top", "End"]);
  });

  it("undoes only the person's words in a run joined to the other side's", () => {
    // Which of the two comes first is up to Yjs, so try until both have.
    for (let time = 0; time < 12; time += 1) {
      const start = stateOfJson(paragraph(""));
      const [person, other] = [open(start), open(start)];
      person.type("mine");
      other.type("theirs");
      person.hear(mergeDocStates(other.state(), person.state()).state);
      person.editor.commands.undo();
      expect(blocksOf(person.editor.state.doc)).toEqual(["theirs"]);
    }
  });

  it("keeps what someone else wrote among the rescued words when they are undone", () => {
    const start = stateOfJson(paragraph("Top"), paragraph("Old"), paragraph("End"));
    const person = open(start);
    caretAfter(person.editor, "Old");
    person.type(" mine");
    const saved = mergeDocStates(withoutSecond(start), person.state()).state;
    const agent = open(saved);
    caretAfter(agent.editor, " mine");
    agent.type(" theirs");
    person.hear(mergeDocStates(saved, agent.state()).state);
    expect(blocksOf(person.editor.state.doc)).toEqual(["Top", " mine theirs", "End"]);
    person.editor.commands.undo();
    expect(blocksOf(person.editor.state.doc)).toEqual(["Top", " theirs", "End"]);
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

  it("ends the undo history at a restore that only takes words away", () => {
    const start = stateOfJson(paragraph("A"), paragraph("End"));
    const person = open(start);
    caretAfter(person.editor, "A");
    person.type("B");
    person.pause();
    const { head } = person.editor.state.selection;
    person.change((tr) => tr.insertText("C", head - 1, head));
    const saved = mergeDocStates(start, person.state()).state;
    expect(blocksOf(readState(saved))).toEqual(["AC", "End"]);
    person.hear(saved);
    person.hear(docUpdateReadingAs(saved, start));
    person.editor.commands.undo();
    expect(blocksOf(person.editor.state.doc)).toEqual(["A", "End"]);

    // One that changes nothing says nothing.
    const same = docUpdateReadingAs(start, start);
    expect(Y.encodeStateVectorFromUpdate(same)).toEqual(Y.encodeStateVectorFromUpdate(start));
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

/**
 * A person who only types, while an agent takes away or remakes the blocks they
 * type in. Undoing it all leaves none of their words, and redoing it all brings
 * back those that were there. An agent that remakes a block writes its words
 * again as its own, so it only does that to one without theirs. Answers the
 * words that were wrong.
 */
const undoAll = (seed: number): ReadonlyArray<string> => {
  const random = randomOf(seed);
  let saved = stateOfJson(paragraph("Top"), paragraph("Old"), paragraph(""), paragraph("End"));
  const person = open(saved);
  const own = person.editor.schema;
  const typed: Array<string> = [];
  const left = () => wordsOf(person.editor.state.doc);
  for (let step = 0; step < 14; step += 1) {
    if (random(3) > 0) {
      const places: Array<number> = [];
      person.editor.state.doc.descendants((node, position) => {
        if (node.isTextblock) places.push(position + 1 + random(node.content.size + 1));
      });
      const word = String.fromCodePoint(0x4e00 + typed.length);
      typed.push(word);
      person.change((tr) => tr.insert(places[random(places.length)]!, own.text(word)));
      if (random(2) === 0) person.pause();
      if (random(3) === 0) saved = mergeDocStates(saved, person.state()).state;
      continue;
    }
    const agent = open(saved);
    const { doc } = agent.editor.state;
    const $block = doc.resolve(doc.resolve(1 + random(doc.content.size - 1)).before(1) + 1);
    const isTheirs = typed.some((word) => $block.parent.textContent.includes(word));
    agent.change((tr) =>
      isTheirs || random(2) === 0
        ? doc.childCount > 1
          ? tr.delete($block.before(1), $block.after(1))
          : tr
        : tr.setBlockType($block.pos, $block.pos, own.nodes["heading"]!, { level: 2 }),
    );
    saved = mergeDocStates(saved, agent.state()).state;
    person.hear(saved);
  }
  person.hear(saved);
  const { commands } = person.editor;
  const shown = typed.filter((word) => left().has(word));
  const undoManager = yUndoPluginKey.getState(person.editor.state)!.undoManager;
  while (undoManager.undoStack.length > 0) commands.undo();
  const wrong = typed.filter((word) => left().has(word));
  while (undoManager.redoStack.length > 0) commands.redo();
  for (const state of [saved, mergeDocStates(saved, person.state()).state]) {
    person.hear(state);
    const now = left();
    wrong.push(...typed.filter((word) => (now.get(word) ?? 0) !== (shown.includes(word) ? 1 : 0)));
  }
  return wrong;
};

describe("Random typing in blocks that go, all undone and redone", () => {
  it("takes back every word, wherever it was rescued to, and brings each back once", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      try {
        expect(undoAll(seed)).toEqual([]);
      } catch (error) {
        throw new Error(`Seed ${seed} failed`, { cause: error });
      } finally {
        for (const editor of editors.splice(0)) editor.destroy();
      }
    }
  }, 60_000);
});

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
