import { describe, expect, it } from "vitest";
import {
  decodeYDocFromUpdate,
  extractDocBlocks,
  inspectYjsUpdateFormat,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import { markdownToDoc, maxMarkdownFileChars } from "../src/markdown.ts";

/** A Markdown file as the doc it makes: its title, its ProseMirror doc, and what it left out. */
const read = (text: string) => {
  const made = markdownToDoc(text);
  if (made === null) throw new Error("No doc.");
  const ydoc = decodeYDocFromUpdate(made.update);
  const doc = readProseMirrorDocFromYDoc(ydoc);
  ydoc.destroy();
  return {
    title: made.title,
    leftOut: made.leftOut,
    doc,
    rows: extractDocBlocks(doc).map((block) => [block.kind, block.text]),
  };
};

const linksOf = (text: string) => {
  const found: Array<[string, unknown]> = [];
  read(text).doc.descendants((node) => {
    const link = node.marks.find((mark) => mark.type.name === "link");
    if (link !== undefined) found.push([node.text ?? "", link.attrs["href"]]);
  });
  return found;
};

describe("A Markdown file as a doc", () => {
  it("keeps a report's title, headings, lists, tables, quotes and code", () => {
    const report = [
      "# Content plan",
      "",
      "**Goal:** publish *one* piece a week.",
      "",
      "## Calendar",
      "",
      "| Week | Publish |",
      "| --- | :-: |",
      "| 4 Jan | Fix claims<br>Collect facts |",
      "",
      "1. First",
      "   - Nested",
      "2. Second",
      "",
      "- [x] Done",
      "- [ ] To do",
      "",
      "> Quoted",
      "",
      "```ts",
      "const a = 1;",
      "```",
    ].join("\n");
    const { title, rows, leftOut } = read(report);
    expect(title).toBe("Content plan");
    expect(leftOut).toEqual({ pictures: false, links: false });
    expect(rows).toEqual([
      ["paragraph", "Goal: publish one piece a week."],
      ["heading2", "Calendar"],
      ["table", "Week\tPublish\n4 Jan\tFix claims Collect facts"],
      ["orderedItem", "First"],
      ["bulletItem", "Nested"],
      ["orderedItem", "Second"],
      ["taskItem", "Done"],
      ["taskItem", "To do"],
      ["blockquote", "Quoted"],
      ["codeBlock", "const a = 1;"],
    ]);
  });

  it("takes a title only from the file's one top heading, at its start", () => {
    expect(read("Intro\n\n# Later").title).toBeNull();
    const several = read("# Week 1\n\nA\n\n# Week 2\n\nB");
    expect(several.title).toBeNull();
    expect(several.rows[0]).toEqual(["heading1", "Week 1"]);
    const long = read(`# ${"a".repeat(201)}`);
    expect(long.title).toBeNull();
    expect(long.rows).toHaveLength(1);
  });

  it("joins wrapped lines with a space, and breaks where the file asks", () => {
    expect(read("one\ntwo\r\n  three").rows).toEqual([["paragraph", "one two three"]]);
    expect(read("one  \ntwo\\\nthree<br/>four").rows).toEqual([
      ["paragraph", "one\ntwo\nthree\nfour"],
    ]);
    expect(read("- one\n  two\n> three\nfour").rows).toEqual([
      ["bulletItem", "one two"],
      ["blockquote", "three"],
      ["paragraph", "four"],
    ]);
  });

  it("shows the words of pictures and of links a doc cannot hold, and says so", () => {
    const web = read("![A chart](https://example.com/a.png)");
    expect(web.rows).toEqual([["paragraph", "A chart"]]);
    expect(web.leftOut).toEqual({ pictures: true, links: false });
    expect(linksOf("![A chart](https://example.com/a.png)")).toEqual([
      ["A chart", "https://example.com/a.png"],
    ]);
    expect(read("![](./a.png) and ![Local](./b.png)").rows).toEqual([
      ["paragraph", "Picture and Local"],
    ]);

    const local = read("See [the notes](./notes.md), [week 1](#week-1) and [it](javascript:x).");
    expect(local.rows).toEqual([["paragraph", "See the notes, week 1 and it."]]);
    expect(local.leftOut).toEqual({ pictures: false, links: true });
    expect(linksOf("[a](./a.md) [b](https://example.com/b)")).toEqual([
      ["b", "https://example.com/b"],
    ]);
  });

  it("keeps what it has no block for as words: front matter, HTML, footnotes, deep headings", () => {
    const { title, rows } = read(
      "\uFEFF---\ntitle: Plan\ntags: [a]\n---\n# Plan\n\n#### Deep\n\n<details>x</details>\n\nNote[^1]",
    );
    expect(title).toBe("Plan");
    expect(rows).toEqual([
      ["codeBlock", "title: Plan\ntags: [a]"],
      ["heading3", "Deep"],
      ["paragraph", "<details>x</details>"],
      ["paragraph", "Note[^1]"],
    ]);
    expect(read("---\n\nJust a rule\n\n---").rows.map(([kind]) => kind)).toEqual([
      "horizontalRule",
      "paragraph",
      "horizontalRule",
    ]);
  });

  it("makes a doc of plain text and of an empty file, and none of one over the limit", () => {
    expect(read("Only words, 2 * 3 * 4.").rows).toEqual([["paragraph", "Only words, 2 * 3 * 4."]]);
    for (const empty of ["", "\n\n", "# Only a title"]) {
      expect(read(empty).rows).toEqual([["paragraph", ""]]);
      expect(inspectYjsUpdateFormat(markdownToDoc(empty)!.update)?.empty).toBe(false);
    }
    expect(markdownToDoc("a".repeat(maxMarkdownFileChars + 1))).toBeNull();
  });

  it("makes a valid doc of any mix of Markdown, the same one each time", () => {
    const parts = [
      "# ", "#### ", "- ", "  - ", "1. ", "> ", "```", "---", "| a | b |", "|---|---|", "**", "_",
      "~~", "`", "[a](./b)", "![", "](x)", "<br>", "\\", "\n", "\n\n", "  \n", "\t", "word", "é", "😀",
    ]; // prettier-ignore
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
    for (let round = 0; round < 1_500; round += 1) {
      const text = Array.from(
        { length: 1 + (next() % 24) },
        () => parts[(next() >> 8) % parts.length],
      ).join("");
      expect(markdownToDoc(text)).not.toBeNull();
    }
    const mixed = parts.join("a");
    expect(read(mixed).doc.toJSON()).toEqual(read(mixed).doc.toJSON());
  });
});
