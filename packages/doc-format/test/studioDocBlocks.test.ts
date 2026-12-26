import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { docPageLength, readStudioDocBlocks, writtenDocBlocks } from "../src/studioDocAgents.ts";
import {
  allBlocks,
  applied,
  commented,
  Dice,
  docOf,
  edited,
  list,
  markdownOf,
  node,
  paragraph,
  picture,
  randomBlocks,
  runsOf,
  schema,
  text,
  textAt,
  words,
} from "./studioDocFixtures.ts";

const cell = (attrs: object, ...content: unknown[]) => node("tableCell", attrs, ...content);
const row = (...cells: unknown[]) => node("tableRow", {}, ...cells);

describe("A doc's blocks for an agent", () => {
  it("reads every kind of block and mark as Markdown, or as a line that stands for it", () => {
    const doc = docOf([
      node("heading", { level: 2 }, text("Goals")),
      paragraph(
        text("b", { type: "bold" }),
        text("i", { type: "italic" }),
        text(" "),
        text("s", { type: "strike" }),
        text(" "),
        text("c", { type: "code" }),
        { type: "hardBreak" },
        text("site", { type: "link", attrs: { href: "https://zeke.example" } }),
      ),
      list([words("one"), picture("map")]),
      node("orderedList", { start: 3 }, node("listItem", {}, words("three"))),
      node("taskList", {}, node("taskItem", { checked: true }, words("done"))),
      node("blockquote", {}, words("said")),
      node("codeBlock", { language: "ts" }, text("let a;")),
      { type: "horizontalRule" },
      picture("sales"),
      node("docLinkPreview", { url: "https://zeke.example/page" }),
      node("table", {}, row(cell({}, words("a"))), row(cell({}, words("b")))),
      node(
        "table",
        {},
        row(cell({ colspan: 2 }, words("wide"))),
        row(cell({}, words("l")), cell({}, words("r"))),
      ),
      { type: "paragraph" },
    ]);
    const { title, page, pages, blocks, missingIds } = readStudioDocBlocks(doc);
    expect({ title, page, pages, missingIds }).toEqual({
      title: "Plan",
      page: 1,
      pages: 1,
      missingIds: [],
    });
    const ids = (at: number) => blocks[at]!.parts.map(({ id }) => id);
    expect(blocks.map(({ markdown }) => markdown)).toEqual([
      "## Goals",
      "<strong>b</strong>*i* ~~s~~ `c`\\\n[site](https://zeke.example)",
      `- one\n\n  ![Picture: map](zeke:${ids(2)[0]})`,
      "3. three",
      "- [x] done",
      "> said",
      "```ts\nlet a;\n```",
      "---",
      `![Picture: sales](zeke:${blocks[8]!.id})`,
      `![Link preview: https://zeke.example/page](zeke:${blocks[9]!.id})`,
      "|  |\n| --- |\n| a |\n| b |",
      `![Table: 2 rows, with merged or missing cells](zeke:${blocks[11]!.id})`,
      "",
    ]);
    expect(blocks.flatMap(({ isPart }, at) => (isPart ? [at] : []))).toEqual([8, 9, 11]);
    expect(blocks[11]!.parts[0]).toMatchObject({
      kind: "table",
      text: "|  |  |\n| --- | --- |\n| wide |  |\n| l | r |",
    });
    // Every node and mark of the schema is in the doc above, but for a comment and a table's heading.
    const used = new Set<string>(["doc", "comment", "tableHeader"]);
    const collect = (parent: Y.XmlFragment) => {
      for (const child of parent.toArray()) {
        if (child instanceof Y.XmlElement) {
          used.add(child.nodeName);
          collect(child);
        } else if (child instanceof Y.XmlText) {
          for (const { marks } of runsOf(child))
            for (const name of ["text", ...marks]) used.add(name);
        }
      }
    };
    edited(doc, collect);
    const names = [...Object.keys(schema.nodes), ...Object.keys(schema.marks)];
    expect(names.filter((name) => !used.has(name))).toEqual([]);
  });

  it("says when a block has comments, and a comment is no change of it", () => {
    const [plain] = readStudioDocBlocks(docOf([words("Ship it now")])).blocks;
    const [block] = readStudioDocBlocks(
      docOf([paragraph(text("Ship "), commented("it", "c-1"), text(" "), commented("now", "c-2"))]),
    ).blocks;
    expect(block).toMatchObject({ markdown: "Ship it now", comments: 2 });
    expect(block!.mark).toBe(plain!.mark);
  });

  it("keeps a block's id while others change, and tells by its mark that it changed itself", () => {
    const doc = docOf([words("one"), words("two"), words("three")]);
    const before = allBlocks(doc);
    const after = allBlocks(edited(doc, (fragment) => textAt(fragment, 1).insert(0, "new ")));
    expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
    expect(after.map(({ mark }, at) => mark === before[at]!.mark)).toEqual([true, false, true]);
  });

  it("keeps ids and marks when the editor gives blocks their blockId", () => {
    const doc = docOf([words("one"), list([words("two")])]);
    const named = edited(doc, (fragment) => {
      const block = fragment.get(0);
      if (block instanceof Y.XmlElement) block.setAttribute("blockId", "x");
    });
    expect(allBlocks(named)).toEqual(allBlocks(doc));
  });

  it("gives a large doc in pages, and a very long block in full only by its id", () => {
    const long = "word ".repeat(8_000).trim();
    const doc = docOf([
      ...Array.from({ length: 400 }, (_, at) => words(`Paragraph ${at} ${"x".repeat(200)}`)),
      words(long),
    ]);
    const { pages } = readStudioDocBlocks(doc);
    expect(pages).toBeGreaterThan(3);
    const shown = Array.from({ length: pages }, (_, at) =>
      readStudioDocBlocks(doc, { page: at + 1 }),
    );
    for (const { blocks } of shown) {
      const length = blocks.reduce((sum, { markdown }) => sum + markdown.length, 0);
      expect(length).toBeLessThanOrEqual(docPageLength);
    }
    const all = shown.flatMap(({ blocks }) => blocks);
    expect(all).toHaveLength(401);
    expect(new Set(all.map(({ id }) => id)).size).toBe(401);
    const last = all.at(-1)!;
    expect(last).toMatchObject({ mark: null, fullLength: long.length });
    const { blocks, missingIds } = readStudioDocBlocks(doc, { ids: [last.id, "gone"] });
    expect(blocks[0]!.markdown).toBe(long);
    expect(blocks[0]!.mark).not.toBeNull();
    expect(missingIds).toEqual(["gone"]);
    expect(readStudioDocBlocks(doc, { page: 99 }).page).toBe(pages);

    const huge = docOf([words("y".repeat(48_001))]);
    const [block] = readStudioDocBlocks(huge, {
      ids: [readStudioDocBlocks(huge).blocks[0]!.id],
    }).blocks;
    expect(block).toMatchObject({ mark: null, fullLength: 48_001 });
    expect(block!.markdown).toHaveLength(docPageLength);
  });

  it("can be changed where an exclamation mark stands right before a link", () => {
    const link = { type: "link", attrs: { href: "https://zeke.example" } };
    const [block] = readStudioDocBlocks(
      docOf([paragraph(text("Wow!"), text("site", link))]),
    ).blocks;
    expect(block).toMatchObject({ isPart: false, markdown: "Wow\\![site](https://zeke.example)" });
  });

  it("counts a picture's words and a preview's address in how long a page is", () => {
    const long = "word ".repeat(1_000).trim();
    for (const block of [
      node("docImage", { alt: long }),
      node("docImage", { caption: long }),
      node("docLinkPreview", { url: `https://zeke.example/${"a".repeat(5_000)}` }),
    ]) {
      const doc = docOf(Array.from({ length: 20 }, () => block));
      const { pages, blocks } = readStudioDocBlocks(doc);
      expect(pages).toBe(5);
      const length = blocks.reduce(
        (sum, { markdown, parts }) => sum + markdown.length + parts[0]!.text.length,
        0,
      );
      expect(length).toBeLessThanOrEqual(docPageLength);
    }
  });

  it("reads a doc nobody has typed in", () => {
    const empty = { title: "", update: Y.encodeStateAsUpdate(new Y.Doc()) };
    expect(readStudioDocBlocks(empty)).toMatchObject({ blocks: [], page: 1, pages: 1 });
  });

  it("stands for a block Markdown would read back differently, such as one nested too deep", () => {
    let deep: unknown = words("deep");
    for (let depth = 0; depth < 12; depth += 1) deep = node("blockquote", {}, deep);
    const [block] = readStudioDocBlocks(docOf([deep])).blocks;
    expect(block).toMatchObject({ isPart: true, parts: [{ kind: "other" }] });
    expect(block!.parts[0]!.text).toContain("deep");
  });

  it("reads random docs back as they are, but for what a line stands for", () => {
    let others = 0;
    let all = 0;
    for (let seed = 0; seed < 150; seed += 1) {
      const doc = docOf(randomBlocks(new Dice(seed), 1, 8));
      for (const { parts, isPart } of allBlocks(doc)) {
        all += 1;
        if (isPart && parts[0]!.kind === "other") others += 1;
      }
    }
    // Emphasis against an emoji, and text under an empty item: Markdown reads those differently.
    expect(others / all).toBeLessThan(0.03);
  });

  it("knows what a call wrote as reading it does, new ids and marks alike", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const doc = docOf(randomBlocks(new Dice(seed), 1, 8));
      const blocks = allBlocks(doc);
      const [first, last] = [blocks[0]!, blocks.at(-1)!];
      const markdown = "## New *one*\n\n- [x] a\n\n| a |\n| - |\n| b |";
      const answer = applied(
        doc,
        { op: "replace_blocks", blocks: [first.id], markdown: `New\n\n${first.markdown}` },
        { op: "insert_blocks", after: last.id, markdown },
      );
      const read = new Map(allBlocks(answer.doc).map((block) => [block.id, block]));
      const written = writtenDocBlocks(answer.changes);
      expect(written.length).toBeGreaterThan(3);
      for (const { id, mark, start } of written) {
        const block = read.get(id)!;
        expect(block.mark, `seed ${seed}`).toBe(mark);
        // What stands for a part reads as its own words here.
        const isTold = block.parts.length > 0 || block.markdown.startsWith(start);
        expect(isTold, `seed ${seed}`).toBe(true);
      }
    }
  });

  it("reads a doc of the largest size quickly", () => {
    const doc = docOf(randomBlocks(new Dice(1), 1_100, 1_100));
    const started = performance.now();
    readStudioDocBlocks(doc);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(markdownOf(docOf([words("x")]))).toEqual(["x"]);
  });
});
