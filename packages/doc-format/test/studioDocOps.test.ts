import { describe, expect, it } from "vitest";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { commentIdsIn } from "../src/studioDocModel.ts";
import { applyStudioDocOps, docPageLength, readStudioDocBlocks } from "../src/studioDocAgents.ts";
import { maxNewDocBlocks } from "../src/studioDocOps.ts";
import {
  allBlocks,
  applied,
  commented,
  docOf,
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
    const { doc: edited } = applied(doc, { op: "replace_blocks", blocks: [two], markdown: "two!" });
    const answer = refused(
      edited,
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
    expect(applyStudioDocOps(edited, below, seen).ok).toBe(true);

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
    expect(first!.message).toContain("not read block");
    expect(second!.message).toContain("read it by its id first");
    expect(third!.message).toContain('Now: "Plan"');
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
      'no block "nope" now',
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
    ).toEqual({ pictures: true, links: true, tables: false });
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
        { op: "insert_blocks", after: one, markdown: "x".repeat(500_001) },
        { op: "set_title", title: "t".repeat(201) },
        { op: "set_title", title: " " },
      ),
    ).toEqual(
      Array.from({ length: 11 }, (_, at) => [at, at === 8 ? "limit_exceeded" : "invalid_payload"]),
    );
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
