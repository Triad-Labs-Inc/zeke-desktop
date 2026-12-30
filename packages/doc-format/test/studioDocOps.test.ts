import { describe, expect, it } from "vitest";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { commentIdsIn } from "../src/studioDocModel.ts";
import {
  applyStudioDocOps,
  docPageLength,
  readStudioDocBlocks,
  type StudioDocState,
  takeBackStudioDocChanges,
  unseenStudioDocBlocks,
} from "../src/studioDocAgents.ts";
import { maxNewDocBlocks } from "../src/studioDocOps.ts";
import {
  allBlocks,
  applied,
  commented,
  docOf,
  edited,
  jsonById,
  list,
  markdownOf,
  node,
  nodeOf,
  paragraph,
  picture,
  refused,
  seenOf,
  text,
  words,
} from "./studioDocFixtures.ts";

const idsOf = (doc: ReturnType<typeof docOf>) => allBlocks(doc).map(({ id }) => id);
const cell = (value: string, attrs: object = {}, type = "tableCell") =>
  node(type, attrs, words(value));
const row = (...cells: unknown[]) => node("tableRow", {}, ...cells);

const insertAfter = (after: string | null | undefined, markdown = "new") => ({
  op: "insert_blocks",
  after,
  markdown,
});
const replaceWith = (blocks: ReadonlyArray<unknown>, markdown: string) => ({
  op: "replace_blocks",
  blocks,
  markdown,
});

const paragraphOf = (blockId: string, ...content: unknown[]) =>
  node("paragraph", { blockId }, ...content);

/** The line that stands for a block or a part. */
const lineOf = (id: string | undefined) => `![](zeke:${id})`;
const tableWith = (cells: string) => ({
  op: "insert_blocks",
  after: null,
  markdown: `| Name | Answer |\n| --- | --- |\n${cells}`,
});
const manyBlocks = (count: number) => ({
  op: "insert_blocks",
  after: null,
  markdown: Array.from({ length: count }, (_, at) => String(at)).join("\n\n"),
});

/** A table whose every cell has a comment named after it, its columns 100, 101 and so on wide. */
const commentedTable = (...rows: ReadonlyArray<ReadonlyArray<string>>) =>
  node(
    "table",
    { blockId: "t" },
    ...rows.map((cells, at) =>
      row(
        ...cells.map((value, column) =>
          node(
            at === 0 ? "tableHeader" : "tableCell",
            { colwidth: [100 + column] },
            paragraph(...(value === "" ? [] : [commented(value, value)])),
          ),
        ),
      ),
    ),
  );
const tableText = (...rows: ReadonlyArray<ReadonlyArray<string>>) =>
  [rows[0]!, rows[0]!.map(() => "---"), ...rows.slice(1)]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");

/** What is left of the comments and column widths of `was` once an agent wrote `is` in its place. */
const tableAfter = (
  was: ReadonlyArray<ReadonlyArray<string>>,
  is: ReadonlyArray<ReadonlyArray<string>>,
) => {
  const doc = docOf([commentedTable(...was)]);
  const answer = applied(doc, {
    op: "replace_blocks",
    blocks: idsOf(doc),
    markdown: tableText(...is),
  });
  expect(markdownOf(answer.doc)).toEqual([tableText(...is)]);
  const back = takeBackStudioDocChanges(answer.doc, [answer.changes]);
  expect(nodeOf(back.doc).toJSON()).toEqual(nodeOf(doc).toJSON());
  const widths: Array<unknown> = [];
  nodeOf(answer.doc)
    .child(0)
    .child(0)
    .forEach(({ attrs }) => {
      const width: unknown = attrs["colwidth"];
      widths.push(Array.isArray(width) ? width[0] : null);
    });
  return { widths, lost: answer.lostCommentIds.toSorted() };
};

/** The words each comment covers. */
const commentsOf = (doc: ReturnType<typeof docOf>) => {
  const found: Record<string, string> = {};
  nodeOf(doc).descendants((child) => {
    for (const { type, attrs } of child.marks) {
      if (type.name !== "comment") continue;
      const id = String(attrs["commentId"]);
      found[id] = `${found[id] ?? ""}${child.text ?? ""}`;
    }
  });
  return found;
};

describe("An agent's operations on a doc", () => {
  it("replaces, inserts and deletes blocks and sets the title, all from the ids it read", () => {
    const doc = docOf([words("one"), words("two"), words("three"), words("four")]);
    const [one, two, three, four] = idsOf(doc);
    const { doc: after, changes } = applied(
      doc,
      { op: "insert_blocks", after: null, markdown: "# Start" },
      { op: "replace_blocks", blocks: [two, three], markdown: "**2**\n\n- a\n- b\n\n3" },
      { op: "insert_blocks", after: three, markdown: "after three" },
      { op: "insert_blocks", after: three, markdown: "and more" },
      { op: "delete_blocks", blocks: [four] },
      { op: "set_title", title: " New plan " },
    );
    expect(after.title).toBe("New plan");
    expect(markdownOf(after)).toEqual([
      "# Start",
      "one",
      "**2**",
      "- a\n- b",
      "3",
      "after three",
      "and more",
    ]);
    expect(idsOf(after)[1]).toBe(one);
    expect(changes.title).toEqual({ before: "Plan", after: "New plan" });
    expect(changes.blocks.map(({ kind }) => kind)).toEqual([
      "added",
      "changed",
      "added",
      "changed",
      "added",
      "added",
      "removed",
    ]);
    expect(changes.blocks.at(-1)).toMatchObject({ wasId: four, place: { below: null } });
  });

  it("keeps the ids of blocks changed in place, and gives new ones their blockId", () => {
    const doc = docOf([node("paragraph", { blockId: "p" }, text("old words"))]);
    const [id] = idsOf(doc);
    const { doc: after } = applied(doc, {
      op: "replace_blocks",
      blocks: [id],
      markdown: "new words\n\nmore",
    });
    expect(idsOf(after)[0]).toBe(id);
    expect(nodeOf(after).child(0).attrs["blockId"]).toBe("p");
    expect(nodeOf(after).child(1).attrs["blockId"]).toMatch(/^[\da-f-]{36}$/);
  });

  it("changes nothing when it is given what it read", () => {
    const doc = docOf([
      paragraph(commented("said", "c"), text(" https://zeke.example")),
      node("blockquote", {}, words("a"), { type: "paragraph" }, words("b")),
      node(
        "table",
        {},
        row(cell("h", { colwidth: [90] }, "tableHeader")),
        row(cell("x", { colwidth: [90] })),
      ),
      list([words("one"), picture("map")]),
    ]);
    const blocks = allBlocks(doc);
    const { doc: after, changes } = applied(doc, {
      op: "replace_blocks",
      blocks: blocks.map(({ id }) => id),
      markdown: blocks.map(({ markdown }) => markdown).join("\n\n"),
    });
    expect(nodeOf(after).toJSON()).toEqual(nodeOf(doc).toJSON());
    expect(changes).toEqual({ version: 1, title: null, blocks: [] });
  });

  it("refuses to change a block that is no longer as it was read, and shows it", () => {
    const doc = docOf([words("one"), words("two")]);
    const seen = seenOf(doc);
    const [one, two] = idsOf(doc);
    const { doc: now } = applied(doc, { op: "replace_blocks", blocks: [two], markdown: "two!" });
    const answer = refused(
      now,
      [
        { op: "replace_blocks", blocks: [one], markdown: "ONE" },
        { op: "delete_blocks", blocks: [two] },
      ],
      seen,
    );
    expect(answer.problems).toHaveLength(1);
    expect(answer.problems[0]).toMatchObject({
      index: 1,
      op: "delete_blocks",
      code: "version_conflict",
    });
    expect(answer.problems[0]!.message).toContain("changed since you read it");
    expect(answer.blocks).toMatchObject([{ id: two, markdown: "two!" }]);
    // Text may still go in below it, and what it did not name may have changed.
    const below = [
      { op: "insert_blocks", after: two, markdown: "below" },
      { op: "delete_blocks", blocks: [one] },
    ];
    expect(applyStudioDocOps(now, below, seen).ok).toBe(true);

    const { doc: without } = applied(doc, { op: "delete_blocks", blocks: [two] });
    expect(refused(without, below, seen).problems).toMatchObject([{ index: 0, code: "not_found" }]);
  });

  it("shows what a person put between the blocks an agent replaces together", () => {
    const doc = docOf([words("one"), words("two")]);
    const seen = seenOf(doc);
    const [one, two] = idsOf(doc);
    const { doc: now } = applied(doc, { op: "insert_blocks", after: one, markdown: "between" });
    const op = { op: "replace_blocks", blocks: [one, two], markdown: "both" };
    const answer = refused(now, [op], seen);
    expect(answer.problems).toMatchObject([{ index: 0, code: "version_conflict" }]);
    expect(answer.blocks).toMatchObject([{ markdown: "between" }]);
    // Known to it, it is the agent's own mistake.
    expect(refused(now, [op]).problems).toMatchObject([{ code: "invalid_payload" }]);
  });

  it("never changes a block too large to be read, and puts text beside it", () => {
    const doc = docOf([words("one"), words("x".repeat(48_001))]);
    const [one, huge] = idsOf(doc);
    const seen = { title: "Plan", blocks: new Map([[one!, seenOf(doc).blocks.get(one!)!]]) };
    for (const op of [
      { op: "delete_blocks", blocks: [huge] },
      { op: "replace_blocks", blocks: [huge], markdown: "short" },
    ]) {
      const answer = refused(doc, [op], seen);
      expect(answer.problems).toMatchObject([{ code: "limit_exceeded" }]);
      expect(answer.problems[0]!.message).toContain("before or after it");
      expect(answer.blocks).toEqual([]);
    }
    const beside = [null, huge].map((after) => ({ op: "insert_blocks", after, markdown: "New" }));
    expect(applyStudioDocOps(doc, beside, seen).ok).toBe(true);
  });

  it("tells which blocks an earlier version would take away unread", () => {
    const huge = "x".repeat(48_001);
    const doc = docOf([words("one"), words("two"), words(huge)]);
    const [one] = idsOf(doc);
    const seen = seenOf(doc);
    const without = { title: "Plan", blocks: new Map([[one!, seen.blocks.get(one!)!]]) };
    const unseen = (earlier: StudioDocState) =>
      unseenStudioDocBlocks(doc, without, earlier.update).blocks;
    expect(unseenStudioDocBlocks(doc, seen, docOf([words("x")]).update)).toEqual({
      blocks: [],
      isOutlineSeen: true,
      isSame: false,
    });
    // What is too large to be read, and stays, is in nobody's way.
    expect(unseen(docOf([words(huge)]))).toMatchObject([{ markdown: "two" }]);
    expect(unseen(docOf([words("two")]))).toHaveLength(2);
  });

  it("tells what is gone, new or elsewhere since a doc was read, whatever is still there", () => {
    const doc = docOf([words("one"), words("two"), words("three")]);
    const seen = seenOf(doc);
    const [one, two] = idsOf(doc);
    const against = (now: StudioDocState, saw = seen) =>
      unseenStudioDocBlocks(now, saw, doc.update);
    expect(against(doc)).toEqual({ blocks: [], isOutlineSeen: true, isSame: true });

    const without = edited(doc, (fragment) => fragment.delete(1, 1));
    expect(against(without)).toEqual({ blocks: [], isOutlineSeen: false, isSame: false });
    const moved = applied(doc, insertAfter(null, lineOf(two))).doc;
    const all = new Map([...seen.blocks, ...seenOf(moved).blocks]);
    expect(against(moved, { ...seen, blocks: all })).toEqual({
      blocks: [],
      isOutlineSeen: false,
      isSame: false,
    });
    // Nor was all of it read when only some of it was shown as it stands now.
    const some = { ...seen, outline: { ...seen.outline!, shownIds: new Set([one!]) } };
    expect(against(doc, some).isOutlineSeen).toBe(false);
  });

  it("takes a doc for the same as before only when going back would change nothing", () => {
    const doc = docOf([paragraphOf("a", text("one")), paragraphOf("b", text("two"))]);
    const isSame = (now: StudioDocState) =>
      unseenStudioDocBlocks(now, seenOf(now), doc.update).isSame;
    expect(isSame(doc)).toBe(true);
    // Deleted and typed again: the words are the same, the block is another.
    expect(isSame(docOf([paragraphOf("a", text("one")), paragraphOf("c", text("two"))]))).toBe(
      false,
    );
    // Going back would take the comment away.
    expect(
      isSame(docOf([paragraphOf("a", text("one")), paragraphOf("b", commented("two", "why"))])),
    ).toBe(false);
  });

  it("says how the blocks stand before and after a change", () => {
    const doc = docOf([words("one"), words("two")]);
    const [one, two] = idsOf(doc);
    const { outline } = readStudioDocBlocks(doc);
    expect(readStudioDocBlocks(doc, { ids: [two!] }).outline).toBe(outline);
    const rewritten = applied(doc, replaceWith([one], "1"));
    expect(rewritten.outline).toEqual({ before: outline, after: outline });
    const more = applied(doc, insertAfter(one));
    expect(more.outline).toEqual({
      before: outline,
      after: readStudioDocBlocks(more.doc).outline,
    });
    expect(more.outline.after).not.toBe(outline);
  });

  it("refuses a block, or a title, that was never read", () => {
    const doc = docOf([words("one"), words("x".repeat(30_000))]);
    const [one, long] = idsOf(doc);
    const nothing = { title: null, blocks: new Map<string, string>() };
    const answer = refused(
      doc,
      [
        { op: "delete_blocks", blocks: [one] },
        { op: "delete_blocks", blocks: [long] },
        { op: "set_title", title: "T" },
      ],
      nothing,
    );
    const [first, second, third] = answer.problems;
    expect(new Set(answer.problems.map(({ code }) => code))).toEqual(new Set(["version_conflict"]));
    expect(first!.message).toContain("no record of you reading block");
    expect(second!.message).toContain("read it by its id");
    expect(third!.message).toContain('Now: "Plan"');
    // In a Space the title was another's to give, and only a read tells it.
    const inSpace = applyStudioDocOps(doc, [{ op: "set_title", title: "T" }], nothing, {
      isInSpace: true,
    });
    expect(inSpace).toMatchObject({ ok: false, problems: [{ code: "version_conflict" }] });
    expect(JSON.stringify(inSpace)).not.toMatch(/Plan|Now:/);
    expect(answer.blocks.map(({ mark }) => mark === null)).toEqual([false, true]);
  });

  it("moves or deletes a picture whole, and refuses to rewrite or drop it", () => {
    const doc = docOf([
      words("one"),
      picture("map"),
      words("two"),
      list([words("item"), picture("inner")]),
    ]);
    const [one, map, two, items] = idsOf(doc);
    const [, , , listed] = allBlocks(doc);
    const inner = listed!.parts[0]!.id;
    const mapJson = nodeOf(doc).child(1).toJSON() as unknown;

    const moved = applied(doc, {
      op: "insert_blocks",
      after: two,
      markdown: `![anything](zeke:${map})`,
    });
    expect(nodeOf(moved.doc).child(2).toJSON()).toEqual(mapJson);
    expect(moved.changes.blocks).toMatchObject([
      {
        kind: "moved",
        wasId: map,
        before: mapJson,
        after: mapJson,
        place: { above: one, below: two },
      },
    ]);
    const intoQuote = applied(doc, {
      op: "replace_blocks",
      blocks: [two],
      markdown: `> two\n>\n> ![](zeke:${map})`,
    });
    expect(nodeOf(intoQuote.doc).child(1).child(1).toJSON()).toEqual(mapJson);
    expect(applied(doc, { op: "delete_blocks", blocks: [map] }).changes.blocks).toMatchObject([
      { kind: "removed", wasId: map, before: mapJson },
    ]);

    const problem = (...ops: unknown[]) => refused(doc, ops).problems[0]!.message;
    expect(problem({ op: "replace_blocks", blocks: [map], markdown: "a map" })).toContain(
      "cannot be rewritten",
    );
    expect(problem({ op: "replace_blocks", blocks: [items], markdown: "- item" })).toContain(
      "leaves out ![Picture: inner]",
    );
    expect(problem({ op: "delete_blocks", blocks: [inner] })).toContain(
      "replace that block without it",
    );
    expect(problem({ op: "insert_blocks", after: null, markdown: `![](zeke:${inner})` })).toContain(
      "to move it out",
    );
    expect(
      problem({ op: "insert_blocks", after: null, markdown: `see ![](zeke:${map})` }),
    ).toContain("line of its own");
    expect(problem({ op: "insert_blocks", after: null, markdown: "![](zeke:nope)" })).toContain(
      'no block "nope"',
    );
    expect(
      problem({
        op: "insert_blocks",
        after: null,
        markdown: `![](zeke:${map})\n\n![](zeke:${map})`,
      }),
    ).toContain("in two places");

    const dropped = applied(
      doc,
      { op: "delete_blocks", blocks: [inner] },
      { op: "replace_blocks", blocks: [items], markdown: "- item" },
    );
    expect(markdownOf(dropped.doc).at(-1)).toBe("- item");
    const out = applied(doc, {
      op: "replace_blocks",
      blocks: [items],
      markdown: `- item\n\n![](zeke:${inner})`,
    });
    expect(nodeOf(out.doc).lastChild?.attrs["alt"]).toBe("inner");
  });

  it("moves any block whole by the line that stands for it", () => {
    const doc = docOf([paragraph(commented("said", "c")), words("two")]);
    const [said, two] = idsOf(doc);
    const { doc: after, lostCommentIds } = applied(doc, {
      op: "insert_blocks",
      after: two,
      markdown: `![](zeke:${said})`,
    });
    expect(markdownOf(after)).toEqual(["two", "said"]);
    expect(commentsOf(after)).toEqual({ c: "said" });
    expect(lostCommentIds).toEqual([]);
  });

  it("keeps a comment on the words that stay, and names those whose words are gone", () => {
    const doc = docOf([
      paragraph(
        text("The "),
        commented("launch", "word"),
        text(" is on "),
        commented("4 January", "date"),
        text(" in "),
        commented("the north harbour", "place"),
        text("."),
      ),
      list([paragraph(commented("first", "item"))], [words("second")]),
      paragraph(commented("gone", "gone")),
    ]);
    const [first, items, gone] = idsOf(doc);
    const { doc: after, lostCommentIds } = applied(
      doc,
      {
        op: "replace_blocks",
        blocks: [first],
        markdown: "The **launch** is now on 5 January in the old north harbour.",
      },
      {
        op: "replace_blocks",
        blocks: [items],
        markdown: "- [ ] zero\n- [ ] first\n- [x] second one",
      },
      { op: "delete_blocks", blocks: [gone] },
    );
    expect(commentsOf(after)).toEqual({
      word: "launch",
      date: "January",
      place: "thenorth harbour",
      item: "first",
    });
    expect(lostCommentIds).toEqual(["gone"]);
    const replaced = applied(doc, {
      op: "replace_blocks",
      blocks: [first],
      markdown: "The start is on 4 January in the north harbour.",
    });
    // The words around it stay, but what it was about is gone.
    expect(commentsOf(replaced.doc)).not.toHaveProperty("word");
    expect(commentsOf(replaced.doc)).toMatchObject({
      date: "4 January",
      place: "the north harbour",
    });
    expect(replaced.lostCommentIds).toEqual(["word"]);
    const rewritten = applied(doc, {
      op: "replace_blocks",
      blocks: [first],
      markdown: "Nothing alike.",
    });
    expect(rewritten.lostCommentIds.toSorted()).toEqual(["date", "place", "word"]);
    const heading = applied(doc, { op: "replace_blocks", blocks: [gone], markdown: "## gone" });
    expect(commentsOf(heading.doc)["gone"]).toBe("gone");
  });

  it("keeps a table's widths, cells and lines that Markdown does not say", () => {
    const doc = docOf([
      node(
        "table",
        { blockId: "t" },
        row(
          cell("Week", { colwidth: [90] }, "tableHeader"),
          cell("What", { colwidth: null, align: "right" }, "tableHeader"),
        ),
        row(
          cell("1", { colwidth: [90] }, "tableHeader"),
          node("tableCell", { align: "right" }, words("a"), words("b")),
        ),
        row(cell("2", { colwidth: [90] }), cell("c", { align: "right" })),
      ),
      node("table", {}, row(cell("only")), row(cell("cells"))),
    ]);
    const [table, plain] = idsOf(doc);
    const { doc: after } = applied(
      doc,
      {
        op: "replace_blocks",
        blocks: [table],
        markdown: "| Week | What |\n| --- | --: |\n| 1 | a<br>B |\n| 1.5 | new |\n| 2 | c |",
      },
      { op: "replace_blocks", blocks: [plain], markdown: "|  |\n| --- |\n| only |\n| changed |" },
    );
    const was = nodeOf(doc);
    const is = nodeOf(after);
    const [t, was0] = [is.child(0), was.child(0)];
    expect(t.attrs["blockId"]).toBe("t");
    expect(t.childCount).toBe(4);
    expect(t.child(0).toJSON()).toEqual(was0.child(0).toJSON());
    expect(t.child(3).toJSON()).toEqual(was0.child(2).toJSON());
    expect(t.child(1).child(0).toJSON()).toEqual(was0.child(1).child(0).toJSON());
    expect(t.child(1).child(1).childCount).toBe(2);
    expect(t.child(1).child(1).textContent).toBe("aB");
    expect(t.child(2).child(0).attrs["colwidth"]).toEqual([90]);
    expect(is.child(1).toJSON()).toMatchObject({
      content: [{ content: [{ type: "tableCell" }] }, { content: [{ type: "tableCell" }] }],
    });
  });

  it("knows a table's columns and rows again, whichever were renamed, moved, added or removed", () => {
    const was = [
      ["Owner", "Status"],
      ["Alice", "Open"],
      ["Bob", "Done"],
    ];
    const renamed = [
      ["Assignee", "Status", "Notes"],
      ["Alice", "Open", ""],
      ["Bob", "Done", "Late"],
    ];
    expect(tableAfter(was, renamed)).toEqual({ widths: [100, 101, null], lost: ["Owner"] });
    const twoRenamed = [
      ["No", "Assignee", "State"],
      ["1", "Alice", "Open"],
      ["2", "Bob", "Done"],
    ];
    expect(tableAfter(was, twoRenamed)).toEqual({
      widths: [null, 100, 101],
      lost: ["Owner", "Status"],
    });
    // As many as before, but not the same ones.
    const other = [
      ["Status", "Notes"],
      ["Open", "Late"],
      ["Done", "Soon"],
    ];
    expect(tableAfter(was, other)).toEqual({
      widths: [101, null],
      lost: ["Alice", "Bob", "Owner"],
    });
    const swapped = was.map(([owner, status]) => [status!, owner!]);
    expect(tableAfter(was, swapped)).toEqual({ widths: [101, 100], lost: [] });
    // Only the headings changed places: the cells stay what they were.
    const corrected = [["Status", "Owner"], ...was.slice(1)];
    expect(tableAfter(was, corrected).lost).toEqual(["Owner", "Status"]);
    // A heading and all below it anew, between the same neighbours.
    const rewritten = [
      ["Person", "Status"],
      ["Cleo", "Open"],
      ["Dan", "Done"],
    ];
    expect(tableAfter(was, rewritten)).toEqual({
      widths: [100, 101],
      lost: ["Alice", "Bob", "Owner"],
    });
  });

  it("keeps the comments of a table's rows that changed places, beside a new column too", () => {
    const names = Array.from({ length: 30 }, (_, at) => [`Name ${at}`, `Town ${at}`]);
    const was = [["Name", "Town"], ...names];
    const sorted = [["Name", "Town"], ...names.toReversed()];
    expect(tableAfter(was, sorted).lost).toEqual([]);
    const wider = [
      ["Name", "Place", "Note"],
      ["Someone", "new", "x"],
      ...names.map((cells, at) => [...cells, `Note ${at}`]),
    ];
    expect(tableAfter(was, wider)).toEqual({ widths: [100, 101, null], lost: ["Town"] });
  });

  it("keeps empty lines in a quote and a code block's full language", () => {
    const doc = docOf([
      node("blockquote", {}, words("a"), { type: "paragraph" }, words("b")),
      node("codeBlock", { language: "ts twoslash" }, text("let a;")),
    ]);
    const [quote, code] = idsOf(doc);
    const { doc: after } = applied(
      doc,
      { op: "replace_blocks", blocks: [quote], markdown: "> a\n>\n> B" },
      { op: "replace_blocks", blocks: [code], markdown: "```ts\nlet b;\n```" },
    );
    expect(nodeOf(after).child(0).childCount).toBe(3);
    expect(nodeOf(after).child(1).attrs["language"]).toBe("ts twoslash");
  });

  it("refuses a block's own line beside a part of that block, whichever way they are named", () => {
    const doc = docOf([
      list([words("item"), picture("inner")]),
      node("blockquote", {}, words("said"), picture("other")),
      words("end"),
    ]);
    const [items, quote, end] = idsOf(doc);
    const [listed, quoted] = allBlocks(doc);
    const inner = listed!.parts[0]!.id;
    const insert = (markdown: string) => ({ op: "insert_blocks", after: end, markdown });
    const replace = (markdown: string) => ({ op: "replace_blocks", blocks: [items], markdown });
    for (const ops of [
      [replace(`${lineOf(items)}\n\n${lineOf(inner)}`)],
      [replace(`${lineOf(inner)}\n\n${lineOf(items)}`)],
      [insert(lineOf(items)), replace(lineOf(inner))],
      [replace(lineOf(inner)), insert(lineOf(items))],
      [replace(lineOf(items)), { op: "delete_blocks", blocks: [inner] }],
      [{ op: "delete_blocks", blocks: [inner] }, insert(lineOf(items)), replace("- item")],
    ]) {
      const { problems } = refused(doc, ops);
      expect(problems).toMatchObject([{ code: "invalid_payload" }]);
      expect(problems[0]!.message).toContain(`${items} goes in whole by its own line`);
    }
    // Another block's part is no concern of this one, nor is a part that is its own block.
    const both = applied(doc, {
      op: "replace_blocks",
      blocks: [items, quote],
      markdown: `${lineOf(quoted!.parts[0]!.id)}\n\n${lineOf(items)}`,
    });
    expect(markdownOf(both.doc)).toHaveLength(3);
  });

  it("takes a block's own line for the block wherever a block may start", () => {
    const doc = docOf([words("one"), picture("a|b")]);
    const [, map] = allBlocks(doc);
    const line = map!.markdown;
    const kinds = (markdown: string) => {
      const { doc: after } = applied(doc, { op: "insert_blocks", after: null, markdown });
      const found: Array<string> = [];
      nodeOf(after).forEach((block) => {
        found.push(block.type.name);
      });
      expect(found.slice(-1)).toEqual(["paragraph"]);
      return found.slice(0, -1);
    };
    const bare = line.replaceAll("\\", "");
    expect(bare).toContain("a|b");
    expect(kinds(`- item\n${line}`)).toEqual(["bulletList", "docImage"]);
    expect(kinds(`- item\n  - inner\n ${line}\nafter`)).toEqual([
      "bulletList",
      "docImage",
      "paragraph",
    ]);
    expect(kinds(`1. item\n${line}\n2. next`)).toEqual(["orderedList", "docImage", "orderedList"]);
    expect(kinds(`> - item\n${line}`)).toEqual(["blockquote", "docImage"]);
    expect(kinds(`> - item\n> ${line}`)).toEqual(["blockquote"]);
    // Text right below it is not part of the item it is in.
    expect(kinds(`- ${line}\nafter`)).toEqual(["bulletList", "paragraph"]);
    expect(kinds(`- item\n  ${line}\nafter`)).toEqual(["bulletList", "paragraph"]);
    for (const own of [line, bare]) {
      expect(kinds(`| A | B |\n| --- | --- |\n| 1 | 2 |\n${own}`)).toEqual(["table", "docImage"]);
    }
    expect(kinds(`${line}\n---`)).toEqual(["docImage", "horizontalRule"]);
    expect(kinds(`<div>\n${line}\n</div>`)).toEqual(["paragraph", "docImage", "paragraph"]);
    expect(kinds(`[a]: https://zeke.example\n${line}\n[a]`)).toEqual(["docImage", "paragraph"]);
  });

  it("leaves a block's own line in code alone, and refuses one in the middle of a text", () => {
    const doc = docOf([words("one"), picture("map")]);
    const line = allBlocks(doc)[1]!.markdown;
    for (const markdown of [
      `    ${line}`,
      `text\n\n\t${line}`,
      `- item\n\n      ${line}`,
      `>     ${line}`,
      `\`\`\`\n${line}\n\`\`\``,
      `- \`\`\`\n  ${line}\n  \`\`\``,
      `see \`${line}\``,
    ]) {
      const { doc: after, changes } = applied(doc, insertAfter(null, markdown));
      expect(changes.blocks.every(({ kind }) => kind === "added")).toBe(true);
      expect(nodeOf(after).textContent).toContain(line);
      expect(nodeOf(after).lastChild!.toJSON()).toEqual(nodeOf(doc).lastChild!.toJSON());
    }
    for (const markdown of [
      `text\n    ${line}`,
      `- item\n      ${line}`,
      `# ${line}`,
      `| A |\n| --- |\n| ${line} |`,
      `[${line}](https://zeke.example)`,
      line.slice(1),
      `![map][1]\n\n${line.replace(/.*\((.*)\)/, "[1]: $1")}`,
    ]) {
      const { problems } = refused(doc, [insertAfter(null, markdown)]);
      expect(problems[0]!.message).toContain("line of its own");
    }
  });

  it("puts a text after the block it names, or refuses where that is no longer one place", () => {
    const doc = docOf(["a", "b", "c", "d"].map(words));
    const [a, b, c, d] = idsOf(doc);
    const problem = (...ops: ReadonlyArray<unknown>) => {
      const { problems } = refused(doc, ops);
      expect(problems).toHaveLength(1);
      return problems[0]!.message;
    };
    for (const ops of [
      [replaceWith([a, b], "a\n\nB"), insertAfter(a)],
      [insertAfter(a), replaceWith([a, b], "a\n\nB")],
    ]) {
      expect(problem(...ops)).toContain(`insert it after ${b}`);
    }
    expect(problem(replaceWith([a, b, c], "x"), insertAfter(b))).toContain(`insert it after ${c}`);
    // One that its own line put elsewhere, also within what replaces it.
    for (const move of [
      insertAfter(null, lineOf(b)),
      insertAfter(d, `> d\n>\n> ${lineOf(b)}`),
      replaceWith([a, b], `${lineOf(b)}\n\n${lineOf(a)}`),
      replaceWith([b], `${lineOf(b)}\n\nmore`),
    ]) {
      expect(problem(move, insertAfter(b))).toContain("put elsewhere by its own line");
      expect(problem(insertAfter(b), move)).toContain("put elsewhere by its own line");
    }
    expect(problem(insertAfter(b, lineOf(c)), insertAfter(c))).toContain(
      "put elsewhere by its own line",
    );

    const after = (...ops: ReadonlyArray<unknown>) => markdownOf(applied(doc, ...ops).doc);
    expect(after(replaceWith([a, b], "x\n\ny"), insertAfter(b), insertAfter(b, "newer"))).toEqual([
      "x",
      "y",
      "new",
      "newer",
      "c",
      "d",
    ]);
    expect(after(replaceWith([a, b], `x\n\n${lineOf(b)}`), insertAfter(b))).toEqual([
      "x",
      "b",
      "new",
      "c",
      "d",
    ]);
    expect(
      after({ op: "delete_blocks", blocks: [b, c] }, insertAfter(b), insertAfter(c, "2")),
    ).toEqual(["a", "new", "2", "d"]);
    expect(after(insertAfter(b, `> ${lineOf(b)}`), insertAfter(c))).toEqual([
      "a",
      "> b",
      "c",
      "new",
      "d",
    ]);
    expect(after(insertAfter(a), insertAfter(a, lineOf(d)), insertAfter(a, "last"))).toEqual([
      "a",
      "new",
      "d",
      "last",
      "b",
      "c",
    ]);
    expect(
      after(replaceWith([a], "A"), replaceWith([b], "B"), insertAfter(a), insertAfter(b)),
    ).toEqual(["A", "new", "B", "new", "c", "d"]);
  });

  it("refuses a table row with more cells than its heading, and shows how to write a bar", () => {
    const doc = docOf([words("one")]);
    const [problem] = refused(doc, [tableWith("| one | yes | no |")]).problems;
    expect(problem!.code).toBe("invalid_payload");
    expect(problem!.message).toContain('"| one | yes | no |"');
    expect(problem!.message).toContain("as \\|");
    expect(markdownOf(applied(doc, tableWith("| one | yes \\| no |")).doc)[0]).toContain(
      "yes \\| no",
    );
    // One bar too many at the end holds nothing.
    expect(markdownOf(applied(doc, tableWith("| one | yes |  |")).doc)[0]).toContain(
      "| one | yes |",
    );
  });

  it("keeps a refusal short however much it is about", () => {
    const pictures = Array.from({ length: 200 }, (_, at) => picture(`${at} ${"long ".repeat(30)}`));
    const doc = docOf([
      ...Array.from({ length: 20 }, (_, at) => words(`${at} ${"word ".repeat(4_000)}`)),
      list([words("item"), ...pictures]),
    ]);
    const ids = idsOf(doc);
    const nothing = { title: null, blocks: new Map<string, string>() };
    const stale = refused(
      doc,
      ids.slice(0, 20).map((id) => ({ op: "delete_blocks", blocks: [id] })),
      nothing,
    );
    expect(stale.problems).toHaveLength(20);
    expect(stale.blocks.map(({ id }) => id)).toEqual(ids.slice(0, 20));
    expect(stale.blocks[0]!.mark).not.toBeNull();
    expect(stale.blocks.at(-1)).toMatchObject({ markdown: "", mark: null });
    expect(JSON.stringify(stale).length).toBeLessThan(docPageLength * 1.5);
    const left = refused(doc, [{ op: "replace_blocks", blocks: [ids[20]], markdown: "- item" }]);
    expect(left.problems[0]!.message).toContain("197 more");
    expect(JSON.stringify(left.problems).length).toBeLessThan(2_000);
  });

  it("refuses too many new blocks before it writes any", () => {
    const doc = docOf([words("one")]);
    const started = performance.now();
    expect(refused(doc, [manyBlocks(60_000)]).problems[0]).toMatchObject({
      code: "limit_exceeded",
    });
    expect(refused(doc, [manyBlocks(3_000), manyBlocks(3_000)]).problems).toMatchObject([
      { index: 1, code: "limit_exceeded" },
    ]);
    expect(applied(doc, manyBlocks(maxNewDocBlocks)).changes.blocks).toHaveLength(maxNewDocBlocks);
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  it("says what the Markdown held that a doc cannot", () => {
    const doc = docOf([words("one")]);
    expect(
      applied(doc, {
        op: "insert_blocks",
        after: null,
        markdown: "![x](https://zeke.example/x.png) [f](./f.md)",
      }).leftOut,
    ).toEqual({ pictures: 1, links: true, tables: false });
    const links = (markdown: string) =>
      applied(doc, { op: "insert_blocks", after: null, markdown }).leftOut.links;
    expect(links("See [the site][1].\n\n[1]: https://zeke.example")).toBe(false);
    expect(links("See the site.\n\n[1]: https://zeke.example")).toBe(true);
    expect(links("```\n[1]: https://zeke.example\n```")).toBe(false);
  });

  it("never leaves a doc without a block, and fills one nobody typed in", () => {
    const doc = docOf([words("one")]);
    const { doc: emptied } = applied(doc, { op: "delete_blocks", blocks: idsOf(doc) });
    expect(nodeOf(emptied).toJSON()).toMatchObject({ content: [{ type: "paragraph" }] });
    expect(readStudioDocBlocks(emptied).blocks).toHaveLength(1);
  });

  it("refuses what is no operation, and changes nothing when one of several is refused", () => {
    const doc = docOf([words("one"), words("two"), words("three")]);
    const [one, two, three] = idsOf(doc);
    const problems = (...ops: unknown[]) =>
      refused(doc, ops).problems.map(({ index, code }) => [index, code]);
    expect(refused(doc, []).problems[0]).toMatchObject({ index: null, code: "invalid_payload" });
    expect(refused(doc, "x").problems[0]).toMatchObject({ index: null, code: "invalid_payload" });
    expect(problems(...Array.from({ length: 201 }, () => ({})))).toEqual([
      [null, "limit_exceeded"],
    ]);
    expect(
      problems(
        null,
        { op: "toString" },
        { op: "delete_blocks", blocks: [one], more: 1 },
        { op: "delete_blocks", blocks: [] },
        { op: "delete_blocks", blocks: [1] },
        { op: "insert_blocks", markdown: "x" },
        { op: "insert_blocks", after: one, markdown: " " },
        { op: "insert_blocks", after: one, markdown: "\ud800" },
        { op: "set_title", title: "t".repeat(201) },
        { op: "set_title", title: " " },
      ),
    ).toEqual(Array.from({ length: 10 }, (_, at) => [at, "invalid_payload"]));
    const half = "x".repeat(50_001);
    const inserts = [1, 2].map(() => ({ op: "insert_blocks", after: one, markdown: half }));
    expect(problems(...inserts)).toEqual([[null, "limit_exceeded"]]);
    expect(applied(doc, inserts[0]).ok).toBe(true);
    for (const ops of [
      [{ op: "replace_blocks", blocks: [one, three], markdown: "x" }],
      [{ op: "replace_blocks", blocks: [two, one], markdown: "x" }],
      [{ op: "replace_blocks", blocks: [one, one], markdown: "x" }],
      [
        { op: "replace_blocks", blocks: [one], markdown: "x" },
        { op: "replace_blocks", blocks: [one], markdown: "y" },
      ],
      [
        { op: "replace_blocks", blocks: [one], markdown: "x" },
        { op: "delete_blocks", blocks: [one] },
      ],
      [{ op: "delete_blocks", blocks: [one, one] }],
      [
        { op: "set_title", title: "a" },
        { op: "set_title", title: "b" },
      ],
      [{ op: "insert_blocks", after: null, markdown: "[ref]: https://zeke.example" }],
      [
        { op: "insert_blocks", after: null, markdown: "fine" },
        { op: "delete_blocks", blocks: ["nope"] },
      ],
    ]) {
      expect(refused(doc, ops).problems).toHaveLength(1);
    }
  });

  it("refuses what the doc has no room for, but not what makes a full one smaller", () => {
    const doc = docOf(["a", "b", "c"].map((letter) => words(letter.repeat(490_000))));
    expect(doc.update.byteLength).toBeLessThan(docMaxEncodedBytes);
    const [first] = idsOf(doc);
    const more = { op: "insert_blocks", after: null, markdown: "d".repeat(100_000) };
    expect(refused(doc, [more]).problems[0]).toMatchObject({ index: null, code: "limit_exceeded" });
    expect(applyStudioDocOps(doc, [{ op: "delete_blocks", blocks: [first] }], seenOf(doc)).ok).toBe(
      true,
    );
  });

  it("changes a large doc quickly", () => {
    const doc = docOf(
      Array.from({ length: 8_000 }, (_, at) => words(`Paragraph ${at} of a long report`)),
    );
    const ids = idsOf(doc);
    const seen = seenOf(doc);
    const started = performance.now();
    const answer = applyStudioDocOps(
      doc,
      Array.from({ length: 100 }, (_, at) => ({
        op: "replace_blocks",
        blocks: [ids[at * 70]],
        markdown: `Changed ${at}`,
      })),
      seen,
    );
    expect(performance.now() - started).toBeLessThan(4_000);
    if (!answer.ok) throw new Error("Refused.");
    expect(answer.change.byteLength).toBeLessThan(30_000);
    expect(jsonById(answer.doc).size).toBe(8_000);
    expect(commentIdsIn(nodeOf(answer.doc)).size).toBe(0);
  });
});
