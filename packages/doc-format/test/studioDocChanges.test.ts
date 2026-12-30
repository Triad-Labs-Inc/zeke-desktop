import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mergeDocStates } from "../src/docMerge.ts";
import { decodeYDocFromUpdate } from "../src/index.ts";
import {
  renameStudioDocChanges,
  type StudioDocChanges,
  type StudioDocState,
  takeBackStudioDocChanges,
  takeBackStudioDocRun,
} from "../src/studioDocAgents.ts";
import {
  allBlocks,
  applied,
  docOf,
  edited,
  list,
  markdownOf,
  node,
  nodeOf,
  paragraph,
  picture,
  schema,
  text,
  textAt,
  words,
} from "./studioDocFixtures.ts";

const idsOf = (doc: StudioDocState) => allBlocks(doc).map(({ id }) => id);

const takenBack = (now: StudioDocState, calls: ReadonlyArray<StudioDocChanges>) =>
  markdownOf(takeBackStudioDocChanges(now, calls).doc);

const heading = (value: string) => node("heading", { level: 2 }, text(value));

/** A block an agent split, after a person wrote in its first half and the rest was taken back. */
const splitThenEdited = (before: string, markdown: string) => {
  const doc = docOf([words(before)]);
  const answer = applied(doc, { op: "replace_blocks", blocks: idsOf(doc), markdown });
  const since = edited(answer.doc, (fragment) => textAt(fragment, 0).insert(0, "My "));
  return takenBack(since, [answer.changes]);
};

/** How many blocks there are once `second` was deleted, the first rewritten and edited, and all taken back. */
const blocksLeft = (second: unknown, markdown: string) => {
  const doc = docOf([words("Launch it now."), second, words("End")]);
  const [first, removed] = idsOf(doc);
  const { doc: after, changes } = applied(
    doc,
    { op: "delete_blocks", blocks: [removed] },
    { op: "replace_blocks", blocks: [first], markdown },
  );
  const since = edited(after, (fragment) => textAt(fragment, 0).insert(0, "So: "));
  return nodeOf(takeBackStudioDocChanges(since, [changes]).doc).childCount;
};

/** The doc once a second sentence was put in the first block, that edited, the second rewritten, and all taken back. */
const joinedThenEdited = (moved: string, second: unknown, markdown: string) => {
  const doc = docOf([words("Launch."), second, words("End")]);
  const [first, other] = idsOf(doc);
  const { doc: after, changes } = applied(
    doc,
    { op: "replace_blocks", blocks: [first], markdown: `Launch. ${moved}` },
    { op: "replace_blocks", blocks: [other], markdown },
  );
  const since = edited(after, (fragment) => textAt(fragment, 0).insert(0, "So: "));
  const { doc: now, kept, keptReasons } = takeBackStudioDocChanges(since, [changes]);
  return { now: markdownOf(now), reasons: kept.map((change) => keptReasons.get(change)) };
};

/** The doc after `calls`, each given the ids the blocks have by then. */
const runOf = (
  doc: StudioDocState,
  ...calls: ReadonlyArray<(ids: ReadonlyArray<string>) => object>
) => {
  const changes: Array<StudioDocChanges> = [];
  let now = doc;
  for (const call of calls) {
    const answer = applied(now, call(idsOf(now)));
    now = answer.doc;
    changes.push(answer.changes);
  }
  return { now, changes };
};
const replaceAt = (at: number, markdown: string) => (ids: ReadonlyArray<string>) => ({
  op: "replace_blocks",
  blocks: [ids[at]],
  markdown,
});
const rewriteAt = (at: number, value: string) => (fragment: Y.XmlFragment) => {
  const line = textAt(fragment, at);
  line.delete(0, line.length);
  line.insert(0, value);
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
    const { state, repaired } = mergeDocStates(typing.update, back.change);
    expect(repaired).toBe(false);
    // Which comes first of two things written at one spot is up to Yjs.
    const [one, items] = markdownOf({ ...doc, update: state });
    for (const word of ["one", "typed"]) expect(one).toContain(word);
    for (const word of ["- a\n- ", "b", "too"]) expect(items).toContain(word);
  });

  it("puts back what nobody edited, though the agent used words of what stays", () => {
    const doc = docOf(
      [
        paragraph(
          text("Goal:", { type: "bold" }),
          text(
            " give people clear, up-to-date pages for the questions they ask most, one piece a week from 4 January.",
          ),
        ),
        heading("Week 1 · 4 January"),
        words(
          "Fix the claims that disagree with each other. Start with the pricing page, then the comparison pages.",
        ),
        heading("Week 2 · 11 January"),
        words(
          "Publish the guide to approval-controlled agents. It answers the question we get most from larger teams.",
        ),
        words("Ask two customers for a quote each."),
        heading("Week 3 · 18 January"),
        words("Publish Pricing and fit, and update the comparison table."),
        heading("Week 4 · 25 January"),
        words(
          "Publish the Slack and Google Drive guide. Look back at what people read most and plan February.",
        ),
      ],
      "January content plan",
    );
    const ids = idsOf(doc);
    const { doc: after, changes } = applied(
      doc,
      {
        op: "replace_blocks",
        blocks: [ids[4]],
        markdown:
          "Launch week for the new pricing. Publish Pricing and fit on Monday, with the comparison table at the top.",
      },
      { op: "delete_blocks", blocks: [ids[5]] },
      {
        op: "replace_blocks",
        blocks: [ids[7]],
        markdown: "Publish the guide to approval-controlled agents, moved here from week 2.",
      },
    );
    const since = edited(after, (fragment) => {
      const week3 = textAt(fragment, 6);
      const clause = ", moved here from week 2";
      week3.delete(week3.length - clause.length - 1, clause.length);
      week3.insert(week3.length, " Ask Priya to review it first.");
    });
    const back = takeBackStudioDocChanges(since, [changes]);
    expect(back.restored).toBe(2);
    expect(back.kept).toMatchObject([{ kind: "changed", id: ids[7] }]);
    const [kept] = back.kept;
    expect(kept?.kind === "changed" && schema.nodeFromJSON(kept.before).textContent).toBe(
      "Publish Pricing and fit, and update the comparison table.",
    );
    const week3 = "Publish the guide to approval-controlled agents. Ask Priya to review it first.";
    expect(markdownOf(back.doc)).toEqual(
      markdownOf(doc).map((markdown, at) => (at === 7 ? week3 : markdown)),
    );
  });

  it("keeps a short text or eight words in a row that the agent moved, not a sentence it wrote over", () => {
    const long = "the plan we agreed on with all three teams in june";
    expect(splitThenEdited("Ship it now. Goals", "Ship it now.\n\n## Goals")).toEqual([
      "My Ship it now.",
      "## Goals",
    ]);
    const first = "Ship it now and tell all who were waiting for it since last year.";
    expect(splitThenEdited(`${first} Keep ${long}.`, `${first}\n\nDrop ${long}, or not.`)).toEqual([
      `My ${first}`,
      `Drop ${long}, or not.`,
    ]);
    expect(
      splitThenEdited("Ship it now. Publish it.", "Ship it now.\n\nPublish it on Monday."),
    ).toEqual(["My Ship it now."]);
  });

  it("brings no block back whose words the agent joined to one that stays", () => {
    const quote = "Ask two customers for a quote and Priya first";
    const doc = docOf(["Launch the pricing page.", quote, "End"].map(words));
    const [launch, ask] = idsOf(doc);
    const joined = applied(doc, {
      op: "replace_blocks",
      blocks: [launch, ask],
      markdown: `Launch the pricing page. ${quote}`,
    });
    const typed = (value: string) =>
      edited(joined.doc, (fragment) => {
        const block = textAt(fragment, 0);
        block.insert(block.length, value);
      });
    const back = takeBackStudioDocChanges(typed(" on Monday"), [joined.changes]);
    expect(markdownOf(back.doc)).toEqual([`Launch the pricing page. ${quote} on Monday`, "End"]);
    expect(back.restored).toBe(0);
    expect(back.kept.map((change) => [change.kind, back.keptReasons.get(change)])).toEqual([
      ["changed", "edited"],
      ["removed", "stillThere"],
    ]);
    // Nobody edited it, or the person deleted those words from it: the block is brought back.
    expect(takenBack(joined.doc, [joined.changes])).toEqual(markdownOf(doc));
    const cut = edited(joined.doc, (fragment) => {
      textAt(fragment, 0).delete(0, "Launch the pricing page. ".length);
    });
    expect(takenBack(cut, [joined.changes])).toEqual(["Launch the pricing page.", quote, "End"]);
  });

  it("brings a removed block back when only some of it, or only its words, is in one that stays", () => {
    expect(blocksLeft(words("Goals"), "Launch it now. Goals")).toBe(2);
    expect(blocksLeft(words("Goals"), "Launch it now, for the goals.")).toBe(3);
    expect(blocksLeft(words("Ask Ann. Ask Bo."), "Launch it now. Ask Ann.")).toBe(3);
    const said = node("blockquote", {}, words("Goals"), picture("map"));
    expect(blocksLeft(said, "Launch it now. Goals")).toBe(3);
    // One the doc had twice was never the other's words.
    expect(blocksLeft(words("Launch it now."), "Launch it now. Today.")).toBe(3);
  });

  describe("once a person put back words that an earlier call had written", () => {
    it.each([
      ["of other words", "Ship on Monday.", "Ship on Tuesday.", "Ship on Friday."],
      // The words of the first are none that would be lost, so nothing else keeps these.
      ["of the same words", "ship on monday.", "Ship on Monday.", "Ship on Friday."],
    ])("keeps them, in blocks %s", (_name, a, b, c) => {
      const doc = docOf([words(a), words("End")]);
      const { now, changes } = runOf(doc, replaceAt(0, b), replaceAt(0, c));
      const since = edited(now, rewriteAt(0, b));
      const back = takeBackStudioDocRun(since, changes, []);
      expect(markdownOf(takeBackStudioDocChanges(since, changes).doc)).toEqual([b, "End"]);
      expect(back).toMatchObject({ restored: 0, removed: 0 });
      expect(back.kept).toHaveLength(1);
      expect(back.kept[0]).toMatchObject({ reason: "edited", mark: { kind: "changed" } });
      expect(schema.nodeFromJSON(back.kept[0]?.mark.before).textContent).toBe(a);
    });

    it("keeps them in a block the run had added, and where the run had moved one", () => {
      const doc = docOf([words("One is here."), words("Two is here.")]);
      const added = runOf(
        doc,
        (ids) => ({ op: "insert_blocks", after: ids[1], markdown: "Extra." }),
        replaceAt(2, "Extra, longer."),
      );
      const kept = takeBackStudioDocChanges(
        edited(added.now, rewriteAt(2, "Extra.")),
        added.changes,
      );
      expect(markdownOf(kept.doc)).toEqual(["One is here.", "Two is here.", "Extra."]);
      expect(kept.restored).toBe(0);

      // As a call records a block it moved up there.
      const top = docOf([words("Two is here."), words("One is here.")]);
      const [two = "", one = ""] = idsOf(top);
      const json: unknown = nodeOf(top).child(0).toJSON();
      const move: StudioDocChanges = {
        version: 1,
        title: null,
        blocks: [
          {
            kind: "moved",
            id: two,
            wasId: "gone.1",
            before: json,
            after: json,
            place: { above: one, below: null },
          },
        ],
      };
      expect(markdownOf(takeBackStudioDocChanges(top, [move]).doc)).toEqual([
        "One is here.",
        "Two is here.",
      ]);
      const again = runOf(top, replaceAt(0, "Something else."));
      const stays = takeBackStudioDocChanges(edited(again.now, rewriteAt(0, "Two is here.")), [
        move,
        ...again.changes,
      ]);
      expect(markdownOf(stays.doc)).toEqual(["Two is here.", "One is here."]);
      expect(stays.kept).toHaveLength(2);
    });

    it("keeps a title of theirs", () => {
      const { now, changes } = runOf(
        docOf([words("one")]),
        () => ({ op: "set_title", title: "Draft" }),
        () => ({ op: "set_title", title: "Final" }),
      );
      expect(takeBackStudioDocRun({ ...now, title: "Draft" }, changes, [])).toMatchObject({
        title: "Draft",
        renaming: "kept",
      });
      expect(takeBackStudioDocRun(now, changes, [])).toMatchObject({
        title: "Plan",
        renaming: "restored",
      });
    });
  });

  it("tells why each change stays", () => {
    const doc = docOf([
      list([words("item"), picture("map")]),
      words("Two is here. Three is there."),
    ]);
    const [items, two] = allBlocks(doc);
    const { doc: after, changes } = applied(
      doc,
      {
        op: "replace_blocks",
        blocks: [items!.id],
        markdown: `- item changed\n\n![](zeke:${items!.parts[0]!.id})`,
      },
      { op: "replace_blocks", blocks: [two!.id], markdown: "Two is here.\n\nThree is there." },
    );
    const since = edited(after, (fragment) => {
      textAt(fragment, 0, 0, 0).insert(0, "my ");
      textAt(fragment, 2).insert(0, "my ");
    });
    const { kept, keptReasons } = takeBackStudioDocChanges(since, [changes]);
    const reasons = kept.map((change) => [change.kind, keptReasons.get(change)]);
    expect(reasons).toHaveLength(4);
    expect(reasons).toEqual(
      expect.arrayContaining([
        ["changed", "edited"],
        ["added", "tied"],
        ["added", "onlyCopy"],
      ]),
    );
    expect(keptReasons.size).toBe(kept.length);
  });

  it("leaves an older run to be taken back after a newer one was", () => {
    const doc = docOf(["One", "Two", "Three"].map(words));
    const older = applied(
      doc,
      { op: "replace_blocks", blocks: [idsOf(doc)[1]], markdown: "Second" },
      { op: "insert_blocks", after: idsOf(doc)[1], markdown: "Added" },
    );
    const second = idsOf(older.doc)[1];
    for (const op of [
      { op: "replace_blocks", blocks: [second], markdown: "## Second" },
      { op: "replace_blocks", blocks: [second], markdown: "- Second" },
      { op: "replace_blocks", blocks: [second], markdown: "Second\n\nMore" },
      { op: "replace_blocks", blocks: [second], markdown: "Second, better" },
      { op: "delete_blocks", blocks: [second, idsOf(older.doc)[2]] },
      { op: "insert_blocks", after: null, markdown: `![](zeke:${second})` },
    ]) {
      const newer = applied(older.doc, op);
      const first = takeBackStudioDocChanges(newer.doc, [newer.changes]);
      expect(nodeOf(first.doc).toJSON()).toEqual(nodeOf(older.doc).toJSON());
      const calls = renameStudioDocChanges(
        structuredClone([older.changes]),
        new Map(structuredClone([...first.renamed])),
      );
      const both = takeBackStudioDocChanges(first.doc, calls);
      expect(both.kept).toEqual([]);
      expect(nodeOf(both.doc).toJSON()).toEqual(nodeOf(doc).toJSON());
    }
    const [same] = renameStudioDocChanges([older.changes], new Map([["elsewhere", "new"]]));
    expect(same).toBe(older.changes);
  });

  it("keeps the half of a sentence the agent moved, though each of its words is elsewhere too", () => {
    const doc = docOf([
      words("The launch is in May. The budget is still open."),
      words("The budget for May is small."),
      words("The launch team is still open to ideas."),
    ]);
    const { doc: after, changes } = applied(doc, {
      op: "replace_blocks",
      blocks: [idsOf(doc)[0]],
      markdown: "The launch is in May.\n\nThe budget is still open.",
    });
    const since = edited(after, (fragment) => {
      const half = textAt(fragment, 0);
      half.insert(half.length, " Or June.");
    });
    const back = takeBackStudioDocChanges(since, [changes]);
    expect(markdownOf(back.doc).slice(0, 2)).toEqual([
      "The launch is in May. Or June.",
      "The budget is still open.",
    ]);
    expect(back.kept.map(({ kind }) => kind).toSorted()).toEqual(["added", "changed"]);
  });

  it("puts a deleted block back between neighbours that were another kind meanwhile", () => {
    const doc = docOf(["Goals", "Old note", "Scope", "Last"].map(words));
    const [goals, note, scope] = idsOf(doc);
    const ops = [
      { op: "replace_blocks", blocks: [goals], markdown: "## Goals" },
      { op: "delete_blocks", blocks: [note] },
      { op: "replace_blocks", blocks: [scope], markdown: "## Scope" },
    ];
    const once = applied(doc, ...ops);
    expect(takenBack(once.doc, [once.changes])).toEqual(["Goals", "Old note", "Scope", "Last"]);
    // One neighbour is enough, and it may have changed in a call of its own.
    const first = applied(doc, ops[0], ops[2]);
    const second = applied(first.doc, { op: "delete_blocks", blocks: [note] });
    const third = applied(second.doc, {
      op: "replace_blocks",
      blocks: [idsOf(second.doc)[0]],
      markdown: "- Goals",
    });
    const gone = edited(third.doc, (fragment) => fragment.delete(1, 1));
    expect(takenBack(gone, [first.changes, second.changes, third.changes])).toEqual([
      "Goals",
      "Old note",
      "Last",
    ]);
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

  it("takes changes that belong together back together, though a moved sentence holds one", () => {
    const doc = docOf([words("Intro. Send it."), picture("map"), words("End")]);
    const [intro, map] = idsOf(doc);
    const { doc: after, changes } = applied(
      doc,
      { op: "replace_blocks", blocks: [intro], markdown: "Intro." },
      { op: "insert_blocks", after: map, markdown: `> Send it.\n>\n> ![](zeke:${map})` },
    );
    const since = edited(after, (fragment) => textAt(fragment, 0).insert(0, "My "));
    const back = takeBackStudioDocChanges(since, [changes]);
    expect(nodeOf(back.doc).toJSON()).toEqual(nodeOf(since).toJSON());
    expect(back.restored).toBe(0);
    expect(
      Object.fromEntries(back.kept.map((change) => [change.kind, back.keptReasons.get(change)])),
    ).toEqual({ changed: "edited", added: "onlyCopy", removed: "tied" });
    expect(nodeOf(takeBackStudioDocChanges(after, [changes]).doc).toJSON()).toEqual(
      nodeOf(doc).toJSON(),
    );
  });

  it("keeps a sentence that only a change held back for another one has", () => {
    // The edit holds the quote, the quote the picture's old list, and that the sentence moved out of it.
    const doc = docOf([
      words("Intro. Send it."),
      list([words("Call Ann first."), picture("map")]),
      words("End"),
    ]);
    const [intro, items, end] = idsOf(doc);
    const inner = allBlocks(doc)[1]!.parts[0]!.id;
    const { doc: after, changes } = applied(
      doc,
      { op: "replace_blocks", blocks: [intro], markdown: "Intro." },
      {
        op: "replace_blocks",
        blocks: [items],
        markdown: `- Later\n\n> Send it.\n>\n> ![](zeke:${inner})`,
      },
      { op: "insert_blocks", after: end, markdown: "Call Ann first." },
    );
    const since = edited(after, (fragment) => textAt(fragment, 0).insert(0, "My "));
    const back = takeBackStudioDocChanges(since, [changes]);
    expect(nodeOf(back.doc).toJSON()).toEqual(nodeOf(since).toJSON());
    const reasons = back.kept.map((change) => back.keptReasons.get(change));
    expect(reasons).toEqual(expect.arrayContaining(["edited", "onlyCopy", "tied", "onlyCopy"]));
  });

  it("leaves a rewritten block as it is when all it lost is in one that stays", () => {
    const bo = "Ask Bo first.";
    const stays = { reasons: ["stillThere", "edited"] };
    expect(joinedThenEdited(bo, words("Ask Bo first."), "Something new.")).toEqual({
      now: ["So: Launch. Ask Bo first.", "Something new.", "End"],
      ...stays,
    });
    expect(joinedThenEdited(bo, words("Ask Ann. Ask Bo first."), "Ask Ann.")).toEqual({
      now: ["So: Launch. Ask Bo first.", "Ask Ann.", "End"],
      ...stays,
    });
    // Another sentence of it is nowhere else.
    expect(joinedThenEdited(bo, words("Ask Ann. Ask Bo first."), "Something new.")).toEqual({
      now: ["So: Launch. Ask Bo first.", "Ask Ann. Ask Bo first.", "End"],
      reasons: ["edited"],
    });
    // One or two words may be there by chance.
    expect(joinedThenEdited("Done.", words("Done."), "Open.").now).toEqual([
      "So: Launch. Done.",
      "Done.",
      "End",
    ]);
  });

  it("brings no block back whose words a later call turned into another kind that stays", () => {
    const doc = docOf(["Goals", "Scope", "End"].map(words));
    const [goals, scope] = idsOf(doc);
    const joined = applied(doc, {
      op: "replace_blocks",
      blocks: [goals, scope],
      markdown: "- Goals\n- Scope",
    });
    const items = idsOf(joined.doc)[0];
    const quoted = applied(joined.doc, {
      op: "replace_blocks",
      blocks: [items],
      markdown: "> Goals\n>\n> Scope",
    });
    const since = edited(quoted.doc, (fragment) => textAt(fragment, 0, 0).insert(5, " of May"));
    const back = takeBackStudioDocChanges(since, [joined.changes, quoted.changes]);
    expect(nodeOf(back.doc).toJSON()).toEqual(nodeOf(since).toJSON());
    expect(back.restored).toBe(0);
    expect(takenBack(quoted.doc, [joined.changes, quoted.changes])).toEqual(markdownOf(doc));
  });
});
