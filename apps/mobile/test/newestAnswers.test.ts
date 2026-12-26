import { describe, expect, it } from "vitest";
import {
  type DocAnswers,
  newestDocs,
  newestItems,
  nextNumber,
  noAnswers,
  noDocAnswers,
  numberOf,
  type SpaceAnswers,
  withItem,
  withList,
  withSpaceDocs,
} from "../src/lib/newestAnswers.ts";
import type { Doc, DocFolder } from "../src/lib/wire.ts";
import { docIdOf, docOf, folderIdOf, folderOf } from "./docsSamples.ts";

const [launch, design] = ["s-launch", "s-design"];
const inSpace = (n: number, spaceId: string, title = `Doc ${n}`): Doc =>
  docOf(n, { spaceId, isShared: true, title });

const listed = (at: number, docs: ReadonlyArray<Doc>, answers = noDocAnswers): DocAnswers => ({
  ...answers,
  ...withList(answers, { at, value: docs }),
});
const changed = (at: number, doc: Doc | string, answers: DocAnswers): DocAnswers => ({
  ...answers,
  ...withItem(answers, typeof doc === "string" ? doc : doc.id, {
    at,
    value: typeof doc === "string" ? null : doc,
  }),
});
const shown = (answers: DocAnswers) =>
  newestDocs(answers).docs.map(({ title, spaceId }) => [title, spaceId]);

describe("the answer that started last decides", () => {
  it("gives out one number after another", () => {
    const first = nextNumber();
    expect(nextNumber()).toBeGreaterThan(first);
  });

  it("on each doc, whichever list has it and in whatever order they are taken", () => {
    const list = { at: 5, value: [docOf(1), inSpace(2, launch, "Old")] };
    const page = { at: 7, value: [inSpace(1, launch), inSpace(2, launch, "New")] };
    const expected = [
      ["Doc 1", launch],
      ["New", launch],
    ];
    expect(shown(withSpaceDocs(listed(list.at, list.value), launch, page))).toEqual(expected);
    expect(shown(listed(list.at, list.value, withSpaceDocs(noDocAnswers, launch, page)))).toEqual(
      expected,
    );
    // The other way round, the list was asked for last.
    const older = { ...page, at: 3 };
    expect(shown(withSpaceDocs(listed(list.at, list.value), launch, older))).toEqual([
      ["Doc 1", null],
      ["Old", launch],
    ]);
  });

  it("on what is not there: a doc its Space left out, or the whole list did", () => {
    const both = withSpaceDocs(listed(5, [inSpace(1, launch), inSpace(2, design)]), launch, {
      at: 7,
      value: [],
    });
    expect(shown(both)).toEqual([["Doc 2", design]]);
    expect(newestDocs(both).numberOfDoc(inSpace(1, launch))).toBe(7);
    // The list asked for before says the doc is elsewhere: nothing speaks against that.
    expect(shown(listed(6, [docOf(1)], both))).toEqual([["Doc 1", null]]);
    // And a later list has the last word on every doc.
    expect(shown(listed(8, [inSpace(1, launch)], both))).toEqual([["Doc 1", launch]]);
    expect(shown(listed(8, [], withSpaceDocs(both, launch, { at: 7, value: [docOf(3)] })))).toEqual(
      [],
    );
  });

  it("on a doc two Spaces' lists have: it moved from one to the other", () => {
    const first = withSpaceDocs(noDocAnswers, design, { at: 6, value: [inSpace(1, design)] });
    const both = withSpaceDocs(first, launch, { at: 4, value: [inSpace(1, launch)] });
    expect(shown(both)).toEqual([["Doc 1", design]]);
  });

  it("on a doc that was in a Space and left it: no older answer puts it back where it was before", () => {
    const personal = listed(1, [docOf(1)]);
    const seen = { at: 3, value: [inSpace(1, launch)] };
    const left = { at: 5, value: [] };
    const moved = withSpaceDocs(personal, launch, seen);
    expect(shown(moved)).toEqual([["Doc 1", launch]]);
    const gone = withSpaceDocs(moved, launch, left);
    expect(shown(gone)).toEqual([]);
    // Nor when the two reads answer the other way round.
    expect(shown(withSpaceDocs(withSpaceDocs(personal, launch, left), launch, seen))).toEqual([]);
    // A change that answers late with the doc still there is older than the read without it.
    expect(newestDocs(gone).numberOfDoc(inSpace(1, launch, "Renamed"))).toBe(5);
    expect(newestDocs(gone).numberOfDoc(docOf(1))).toBe(3);
    // One started after it was seen there says where it went, whenever it comes.
    expect(shown(listed(4, [docOf(1)], gone))).toEqual([["Doc 1", null]]);
    const elsewhere = { at: 4, value: [inSpace(1, design)] };
    expect(shown(withSpaceDocs(gone, design, elsewhere))).toEqual([["Doc 1", design]]);
    expect(shown(withSpaceDocs(withSpaceDocs(moved, design, elsewhere), launch, left))).toEqual([
      ["Doc 1", design],
    ]);
  });

  it("on a change: over reads that started before it answered, until a later one", () => {
    const answers = withSpaceDocs(listed(1, [inSpace(1, launch)]), launch, {
      at: 2,
      value: [inSpace(1, launch)],
    });
    const renamed = changed(4, inSpace(1, launch, "Plan"), answers);
    expect(shown(renamed)).toEqual([["Plan", launch]]);
    expect(shown(listed(3, [inSpace(1, launch)], renamed))).toEqual([["Plan", launch]]);
    expect(shown(listed(5, [inSpace(1, launch, "Later")], renamed))).toEqual([["Later", launch]]);
    const deleted = changed(4, docIdOf(1), answers);
    expect(shown(deleted)).toEqual([]);
    expect(shown(withSpaceDocs(deleted, launch, { at: 3, value: [inSpace(1, launch)] }))).toEqual(
      [],
    );
  });

  it("over the phone's own copy, which is older than any answer", () => {
    const page = withSpaceDocs(noDocAnswers, launch, { at: 1, value: [] });
    expect(shown(listed(0, [inSpace(1, launch), docOf(2)], page))).toEqual([["Doc 2", null]]);
  });

  it("on folders and Spaces by the same rule", () => {
    const list = withList<DocFolder>(noAnswers, { at: 5, value: [folderOf(1, "Plans")] });
    const older = withItem(list, folderIdOf(1), { at: 4, value: folderOf(1, "Old") });
    expect(older).toBe(list);
    const made = withItem(list, folderIdOf(2), { at: 6, value: folderOf(2, "New") });
    expect(newestItems(made).map(({ name }) => name)).toEqual(["New", "Plans"]);
    expect(withList(made, { at: 3, value: [] })).toBe(made);
    const none: SpaceAnswers = noAnswers;
    expect(numberOf(none, launch)).toBe(-1);
  });
});
