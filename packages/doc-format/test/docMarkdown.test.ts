import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { renderDocMarkdown, renderDocMarkdownFromUpdate } from "../src/docMarkdown.ts";
import { buildDocSchema, docYjsFragmentName } from "../src/index.ts";

const schema = buildDocSchema();

const text = (value: string, ...marks: unknown[]) => ({ type: "text", text: value, marks });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const words = (value: string) => paragraph(text(value));
const node = (type: string, attrs: object, ...content: unknown[]) => ({ type, attrs, content });
const render = (...content: unknown[]) =>
  renderDocMarkdown(schema.nodeFromJSON({ type: "doc", content }));

const bold = { type: "bold" };
const italic = { type: "italic" };
const strike = { type: "strike" };
const code = { type: "code" };
const link = (href: string) => ({ type: "link", attrs: { href } });
const breakLine = { type: "hardBreak" };

const lineOf = (value: string) => render(words(value)).trimEnd();

const picture = (alt: string, caption: string) => ({
  type: "docImage",
  attrs: { imageId: crypto.randomUUID(), alt, caption },
});

describe("renderDocMarkdown", () => {
  it("puts the title over the text, and answers nothing for an empty doc", () => {
    const doc = schema.nodeFromJSON({ type: "doc", content: [words("Hello")] });
    expect(renderDocMarkdown(doc, " Q3 *plan*\n ")).toBe("# Q3 \\*plan\\*\n\nHello\n");
    expect(render({ type: "paragraph" })).toBe("");
  });

  it("writes headings, paragraphs, breaks and rules", () => {
    expect(
      render(
        node("heading", { level: 1 }, text("One")),
        node("heading", { level: 2 }, text("Two"), breakLine, text("lines")),
        node("heading", { level: 3 }, text("C #")),
        paragraph(text("a "), breakLine, text(" b"), breakLine),
        { type: "paragraph" },
        { type: "horizontalRule" },
      ),
    ).toBe("# One\n\n## Two lines\n\n### C \\#\n\na\\\nb\n\n---\n");
  });

  it("writes every mark, nested as Markdown needs", () => {
    expect(
      render(
        paragraph(
          text("b", bold),
          text(" "),
          text("i", italic),
          text(" "),
          text("s", strike),
          text(" "),
          text("a|b", code),
          text(" "),
          text("all", bold, italic, strike),
        ),
        paragraph(text("plain "), text("bold ", bold), text("both", bold, italic), text(" end")),
      ),
    ).toBe("**b** *i* ~~s~~ `a|b` ***~~all~~***\n\nplain **bold *both*** end\n");
  });

  it("uses tags where signs would not close", () => {
    expect(render(paragraph(text("Note:", bold), text("now")))).toBe("<strong>Note:</strong>now\n");
    expect(render(paragraph(text("a", bold), text("b", italic)))).toBe("<strong>a</strong>*b*\n");
    expect(render(paragraph(text("a", bold), text("b", link("https://zeke.example"))))).toBe(
      "**a**[b](https://zeke.example)\n",
    );
  });

  it("writes links, and an unsafe one as its text", () => {
    expect(
      render(
        paragraph(text("site", link("https://zeke.example/a_(b)?c=1&d=2"), bold), text(".")),
        paragraph(text("https://zeke.example/x_y", link("https://zeke.example/x_y"))),
        paragraph(text("mail", link("mailto:team@zeke.example"))),
        { type: "docLinkPreview", attrs: { url: "https://zeke.example/page" } },
      ),
    ).toBe(
      "[**site**](https://zeke.example/a_%28b%29?c=1&d=2).\n\n<https://zeke.example/x_y>\n\n" +
        "[mail](mailto:team@zeke.example)\n\n<https://zeke.example/page>\n",
    );
    const unsafe = schema.text("click", [
      schema.marks["link"]!.create({ href: "javascript:alert(1)" }),
    ]);
    expect(
      renderDocMarkdown(schema.node("doc", null, schema.node("paragraph", null, unsafe))),
    ).toBe("click\n");
  });

  it("keeps an exclamation mark apart from a link right after it", () => {
    const site = text("site", link("https://zeke.example"));
    expect(render(paragraph(text("Wow!"), site))).toBe("Wow\\![site](https://zeke.example)\n");
    expect(render(paragraph(text("Wow! "), site))).toBe("Wow! [site](https://zeke.example)\n");
    expect(render(paragraph(text("Wow!", bold), site))).toBe(
      "**Wow!**[site](https://zeke.example)\n",
    );
  });

  it("escapes what Markdown would read as its own, and nothing else", () => {
    expect(lineOf("2 * 3, snake_case, _x_, [1], a < b, <b>, AT&T &amp; `q` ~5")).toBe(
      "2 \\* 3, snake_case, \\_x\\_, \\[1\\], a < b, \\<b>, AT&T \\&amp; \\`q\\` \\~5",
    );
    expect(lineOf("at https://zeke.example/a_b*, or")).toBe("at <https://zeke.example/a_b>\\*, or");
    expect(lineOf("# no heading")).toBe("\\# no heading");
    expect(lineOf("- no list")).toBe("\\- no list");
    expect(lineOf("1. no list")).toBe("1\\. no list");
    expect(lineOf("> no quote")).toBe("\\> no quote");
    expect(lineOf("---")).toBe("\\---");
    expect(lineOf("#tag -5 1.5")).toBe("#tag -5 1.5");
  });

  it("writes nested lists, tasks, and two lists in a row", () => {
    const item = (...content: unknown[]) => node("listItem", {}, ...content);
    expect(
      render(
        node(
          "bulletList",
          {},
          item(
            words("one"),
            node(
              "orderedList",
              { start: 9 },
              item(words("nine")),
              item(words("ten"), words("more")),
            ),
          ),
          item(words("two")),
        ),
        node(
          "taskList",
          {},
          node(
            "taskItem",
            { checked: true },
            words("done"),
            node("taskList", {}, node("taskItem", { checked: false }, words("todo"))),
          ),
        ),
        node("bulletList", {}, item({ type: "paragraph" }, words("under"))),
      ),
    ).toBe(
      "- one\n\n  9. nine\n\n  10. ten\n\n      more\n- two\n\n* [x] done\n  - [ ] todo\n\n-\n  under\n",
    );
  });

  it("writes quotes and code blocks, their own signs kept", () => {
    expect(
      render(
        node("blockquote", {}, words("a"), node("blockquote", {}, words("b"))),
        node("codeBlock", { language: "ts" }, text("const a = `b`;\n\n```")),
        { type: "codeBlock" },
      ),
    ).toBe("> a\n>\n> > b\n\n````ts\nconst a = `b`;\n\n```\n````\n\n```\n```\n");
  });

  it("writes tables with alignment, merged cells and a missing heading row", () => {
    const cell = (type: string, attrs: object, ...content: unknown[]) =>
      node(type, attrs, ...content);
    const row = (...cells: unknown[]) => node("tableRow", {}, ...cells);
    expect(
      render(
        node(
          "table",
          {},
          row(
            cell("tableHeader", {}, words("Name")),
            cell("tableHeader", { align: "right" }, words("A|B")),
            cell("tableHeader", { align: "center" }, words("C")),
          ),
          row(
            cell("tableCell", { rowspan: 2 }, words("tall"), words("two")),
            cell("tableCell", { colspan: 2 }, paragraph(text("x"), breakLine, text("y"))),
          ),
          row(cell("tableCell", {}, words("1")), cell("tableCell", {}, { type: "paragraph" })),
        ),
        node("table", {}, row(cell("tableCell", {}, words("only")))),
      ),
    ).toBe(
      "| Name | A\\|B | C |\n| --- | ---: | :---: |\n| tall<br>two | x<br>y |  |\n|  | 1 |  |\n\n" +
        "|  |\n| --- |\n| only |\n",
    );
  });

  it("writes a picture as its description", () => {
    expect(
      render(picture("Sales by month", "Figure 1"), picture("", "A *map*"), picture("", "")),
    ).toBe("*Picture: Sales by month (Figure 1)*\n\n*Picture: A \\*map\\**\n\n*Picture*\n");
  });

  it("reads a doc's stored state and says nothing of its comments", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [paragraph(text("said", { type: "comment", attrs: { commentId: "c-1" } }))],
    });
    const ydoc = new Y.Doc();
    prosemirrorToYXmlFragment(doc, ydoc.getXmlFragment(docYjsFragmentName));
    expect(renderDocMarkdownFromUpdate(Y.encodeStateAsUpdate(ydoc), "T")).toBe("# T\n\nsaid\n");
  });

  it("writes very large and odd docs at once", () => {
    const started = performance.now();
    const ticks = "`a".repeat(200_000);
    const fence = render(node("codeBlock", {}, text(ticks)), paragraph(text(ticks, code)));
    expect(fence.startsWith("```\n")).toBe(true);

    const cell = (colspan: number) => node("tableCell", { colspan }, { type: "paragraph" });
    const row = (...cells: unknown[]) => node("tableRow", {}, ...cells);
    const ragged = render(
      node(
        "table",
        {},
        row(...Array.from({ length: 100 }, () => cell(50))),
        ...Array.from({ length: 5_000 }, () => row(cell(1))),
      ),
    );
    expect(ragged.length).toBeLessThan(200_000);

    const marked = Array.from({ length: 100_000 }, (_, at) =>
      text(at % 2 === 0 ? "ab " : "cd ", ...(at % 2 === 0 ? [bold] : [italic, strike])),
    );
    expect(render(paragraph(...marked)).length).toBeGreaterThan(700_000);

    const long = Array.from({ length: 20_000 }, (_, at) => words(`Paragraph ${at}`));
    render(...long, words(`${" ".repeat(200_000)}x`));
    expect(performance.now() - started).toBeLessThan(8_000);
  });
});
