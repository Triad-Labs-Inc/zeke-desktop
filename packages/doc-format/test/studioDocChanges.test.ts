import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mergeDocStates } from "../src/docMerge.ts";
import { decodeYDocFromUpdate } from "../src/index.ts";
import {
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
});
