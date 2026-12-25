import { act, fireEvent } from "@testing-library/react";
import {
  blockIdOf,
  buildDocSchema,
  carriesBlockId,
  readProseMirrorDocFromYDoc,
} from "@zeke/doc-format";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocImageAdapter, DocLinkPreviewAdapter, DocLinkPreviewData } from "../src/index.ts";
import { maxMarkdownPasteChars, parseMarkdownToSlice } from "@zeke/doc-format/markdown";
import { isPlainTextHtmlWrapper } from "../src/markdownPaste.ts";
import { docOf, paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";
import { flush, nodesOf, pngFile } from "./mediaHelpers.ts";

/**
 * CPU milliseconds `run` spends in this test worker. CI runs every package's suite at
 * once on a small runner, where wall-clock time here stretches about 50 times (plain
 * DOM tests take a second); CPU time does not count the waits for a core.
 */
const withCpuMs = <A,>(run: () => A): { readonly result: A; readonly cpuMs: number } => {
  const before = process.cpuUsage();
  const result = run();
  const spent = process.cpuUsage(before);
  return { result, cpuMs: (spent.user + spent.system) / 1_000 };
};

interface ClipboardPayload {
  readonly text?: string;
  readonly html?: string;
  readonly extra?: Readonly<Record<string, string>>;
  readonly items?: ReadonlyArray<{ readonly kind: string; readonly getAsFile: () => File | null }>;
}

const pasteClipboard = (
  target: Element,
  { text: plainText = "", html = "", extra = {}, items = [] }: ClipboardPayload,
) => {
  const types: string[] = [];
  if (plainText !== "") types.push("text/plain");
  if (html !== "") types.push("text/html");
  for (const key of Object.keys(extra)) types.push(key);
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (type: string) =>
        type === "text/plain" ? plainText : type === "text/html" ? html : (extra[type] ?? ""),
      files: [],
      items,
      types,
    },
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
};

const pastePlainTextShortcut = (target: Element, payload: ClipboardPayload) => {
  act(() => {
    fireEvent.keyDown(target, { key: "Shift", keyCode: 16, shiftKey: true });
  });
  const event = pasteClipboard(target, payload);
  act(() => {
    fireEvent.keyUp(target, { key: "Shift", keyCode: 16, shiftKey: false });
  });
  return event;
};

const setupEditor = (
  content?: Parameters<typeof seededDoc>[0],
  props: Omit<Parameters<typeof renderDocEditor>[1], "mode"> & {
    readonly mode?: "edit" | "view" | "comment";
  } = {},
) => {
  const ydoc = content === undefined ? new Y.Doc() : seededDoc(content);
  const view = renderDocEditor(ydoc, { mode: "edit", ...props });
  act(() => {
    view.editor().commands.focus("end");
  });
  return { ydoc, ...view };
};

describe("Markdown paste — full Markdown formatting", () => {
  it("converts a full AI Markdown sample into valid ProseMirror blocks and marks", () => {
    const sample = [
      "# Heading One",
      "",
      "## Heading Two ##",
      "",
      "### Heading Three",
      "",
      "#### Heading Four Clamped",
      "",
      "Intro with **bold**, __also bold__, *italic*, _also italic_, ***both***, ~~strike~~, `inline code`, and ``code with `tick` inside``.",
      "",
      'Links: [Zeke](https://zeke.so), [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)), [Angle](<https://zeke.so/a_(b)>), [Titled](https://zeke.so/docs "Docs"), [`codeLink`](https://zeke.so/code), <https://zeke.so/auto>, <mailto:founders@triadlabs.ai>, and bare https://zeke.so/bare.',
      "",
      "- Bullet one",
      "  - Nested bullet",
      "    - Deep bullet",
      "- Bullet two",
      "  1. Ordered child one",
      "  2. Ordered child two",
      "",
      "3. Ordered start three",
      "4. Ordered four",
      "",
      "- Loose one",
      "",
      "- Loose two",
      "",
      "- [ ] Open task",
      "- [x] Done lower",
      "- [X] Done upper",
      "  - [x] Nested done",
      "",
      "> Quoted paragraph",
      ">",
      "> > Nested quote",
      "",
      "---",
      "",
      "```ts",
      "const msg = `hello ${name}`;",
      "// # not a heading, **not bold**",
      "```",
      "",
      "Line one\\",
      "Line two  ",
      "Line three",
    ].join("\n");

    const { ydoc, body, editor } = setupEditor();
    pasteClipboard(body(), { text: sample });

    // Schema validation on both live state and Y.Doc projection.
    expect(() => editor().state.doc.check()).not.toThrow();
    expect(() => readProseMirrorDocFromYDoc(ydoc)).not.toThrow();

    const blocks = docOf(ydoc).content ?? [];
    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "heading",
      "heading",
      "heading",
      "paragraph",
      "paragraph",
      "bulletList",
      "orderedList",
      "bulletList",
      "taskList",
      "blockquote",
      "horizontalRule",
      "codeBlock",
      "paragraph",
    ]);

    // Headings H1..H3 and H4 clamped to H3, closing hashes stripped.
    expect(blocks[0]).toEqual({
      type: "heading",
      attrs: { level: 1 },
      content: [text("Heading One")],
    });
    expect(blocks[1]).toEqual({
      type: "heading",
      attrs: { level: 2 },
      content: [text("Heading Two")],
    });
    expect(blocks[2]).toEqual({
      type: "heading",
      attrs: { level: 3 },
      content: [text("Heading Three")],
    });
    expect(blocks[3]).toEqual({
      type: "heading",
      attrs: { level: 3 },
      content: [text("Heading Four Clamped")],
    });

    // Inline marks on paragraph 1.
    const inlineRuns = blocks[4]?.content ?? [];
    expect(inlineRuns).toContainEqual(text("bold", [{ type: "bold" }]));
    expect(inlineRuns).toContainEqual(text("also bold", [{ type: "bold" }]));
    expect(inlineRuns).toContainEqual(text("italic", [{ type: "italic" }]));
    expect(inlineRuns).toContainEqual(text("also italic", [{ type: "italic" }]));
    expect(inlineRuns).toContainEqual(text("both", [{ type: "bold" }, { type: "italic" }]));
    expect(inlineRuns).toContainEqual(text("strike", [{ type: "strike" }]));
    expect(inlineRuns).toContainEqual(text("inline code", [{ type: "code" }]));
    expect(inlineRuns).toContainEqual(text("code with `tick` inside", [{ type: "code" }]));

    // Links on paragraph 2 (including balanced parens, angle, title, code-inside-link, autolinks, bare URL).
    const linkRuns = (blocks[5]?.content ?? []).filter((run) =>
      run.marks?.some((mark) => mark.type === "link"),
    );
    const linkSummary = linkRuns.map((run) => {
      const attrs = run.marks?.find((mark) => mark.type === "link")?.attrs as
        Readonly<Record<string, unknown>> | undefined;
      return {
        text: run.text,
        href: typeof attrs?.["href"] === "string" ? attrs["href"] : undefined,
      };
    });
    expect(linkSummary).toEqual([
      { text: "Zeke", href: "https://zeke.so" },
      { text: "Wiki", href: "https://en.wikipedia.org/wiki/Foo_(bar)" },
      { text: "Angle", href: "https://zeke.so/a_(b)" },
      { text: "Titled", href: "https://zeke.so/docs" },
      { text: "codeLink", href: "https://zeke.so/code" },
      { text: "https://zeke.so/auto", href: "https://zeke.so/auto" },
      { text: "mailto:founders@triadlabs.ai", href: "mailto:founders@triadlabs.ai" },
      { text: "https://zeke.so/bare", href: "https://zeke.so/bare" },
    ]);
    // Trailing period after bare URL stays unlinked.
    expect(blocks[5]?.content?.at(-1)).toEqual(text("."));

    // Nested bullet + ordered child list.
    const bulletList = blocks[6];
    expect(bulletList?.content).toHaveLength(2);
    expect(bulletList?.content?.[0]?.content?.[1]?.type).toBe("bulletList");
    expect(bulletList?.content?.[1]?.content?.[1]).toEqual({
      type: "orderedList",
      attrs: { start: 1, type: null },
      content: [
        { type: "listItem", content: [paragraph(text("Ordered child one"))] },
        { type: "listItem", content: [paragraph(text("Ordered child two"))] },
      ],
    });

    // Ordered list preserving `start: 3`.
    expect(blocks[7]).toEqual({
      type: "orderedList",
      attrs: { start: 3, type: null },
      content: [
        { type: "listItem", content: [paragraph(text("Ordered start three"))] },
        { type: "listItem", content: [paragraph(text("Ordered four"))] },
      ],
    });

    // Loose list stays ONE bulletList with 2 items.
    expect(blocks[8]).toEqual({
      type: "bulletList",
      content: [
        { type: "listItem", content: [paragraph(text("Loose one"))] },
        { type: "listItem", content: [paragraph(text("Loose two"))] },
      ],
    });

    // Task list with nested checked item.
    expect(blocks[9]).toEqual({
      type: "taskList",
      content: [
        { type: "taskItem", attrs: { checked: false }, content: [paragraph(text("Open task"))] },
        { type: "taskItem", attrs: { checked: true }, content: [paragraph(text("Done lower"))] },
        {
          type: "taskItem",
          attrs: { checked: true },
          content: [
            paragraph(text("Done upper")),
            {
              type: "taskList",
              content: [
                {
                  type: "taskItem",
                  attrs: { checked: true },
                  content: [paragraph(text("Nested done"))],
                },
              ],
            },
          ],
        },
      ],
    });

    // Blockquote with nested blockquote.
    expect(blocks[10]).toEqual({
      type: "blockquote",
      content: [
        paragraph(text("Quoted paragraph")),
        { type: "blockquote", content: [paragraph(text("Nested quote"))] },
      ],
    });

    // Horizontal rule.
    expect(blocks[11]).toEqual({ type: "horizontalRule" });

    // Fenced code block preserves language, template backticks, and raw Markdown verbatim.
    expect(blocks[12]).toEqual({
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [text("const msg = `hello ${name}`;\n// # not a heading, **not bold**")],
    });

    // Paragraph with hardBreaks (trailing `\` and trailing two spaces stripped).
    expect(blocks[13]).toEqual({
      type: "paragraph",
      content: [
        text("Line one"),
        { type: "hardBreak" },
        text("Line two"),
        { type: "hardBreak" },
        text("Line three"),
      ],
    });
  });

  it("supports Setext headings, tilde fences, 1) ordered lists, and 2-space nested bullets under ordered items", () => {
    const sample = [
      "Title One",
      "===",
      "",
      "Title Two",
      "---",
      "",
      "1) First",
      "  - Nested under ordered",
      "2) Second",
      "",
      "~~~py",
      "print('`hi`')",
      "~~~",
    ].join("\n");

    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: sample });

    expect(docOf(ydoc).content).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Title One")] },
      { type: "heading", attrs: { level: 2 }, content: [text("Title Two")] },
      {
        type: "orderedList",
        attrs: { start: 1, type: null },
        content: [
          {
            type: "listItem",
            content: [
              paragraph(text("First")),
              {
                type: "bulletList",
                content: [{ type: "listItem", content: [paragraph(text("Nested under ordered"))] }],
              },
            ],
          },
          { type: "listItem", content: [paragraph(text("Second"))] },
        ],
      },
      {
        type: "codeBlock",
        attrs: { language: "py" },
        content: [text("print('`hi`')")],
      },
    ]);
  });
});

describe("Markdown paste — mixed HTML and plain-text wrappers", () => {
  it("parses Markdown from VS Code / terminal styled div+span+br wrappers", () => {
    const md = "# Release Notes\n\n- **Fast** paste\n- `code`";
    const vscodeHtml =
      '<meta charset="utf-8"><div style="color:#d4d4d4;font-family:monospace;font-weight:normal;">' +
      '<div><span style="color:#569cd6;"># Release Notes</span></div><br>' +
      "<div><span>- **Fast** paste</span></div>" +
      "<div><span>- `code`</span></div></div>";

    expect(isPlainTextHtmlWrapper(vscodeHtml, md)).toBe(true);

    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: md, html: vscodeHtml });

    expect(docOf(ydoc).content).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Release Notes")] },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [paragraph(text("Fast", [{ type: "bold" }]), text(" paste"))],
          },
          {
            type: "listItem",
            content: [paragraph(text("code", [{ type: "code" }]))],
          },
        ],
      },
    ]);
  });

  it("parses Markdown from browser <p> plain wrappers", () => {
    const md = "## Summary\n\nShipped **v2**.";
    const browserHtml = "<p>## Summary</p><p>Shipped **v2**.</p>";
    expect(isPlainTextHtmlWrapper(browserHtml, md)).toBe(true);

    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: md, html: browserHtml });

    expect(docOf(ydoc).content).toEqual([
      { type: "heading", attrs: { level: 2 }, content: [text("Summary")] },
      paragraph(text("Shipped "), text("v2", [{ type: "bold" }]), text(".")),
    ]);
  });

  it("parses Markdown from Google Docs <b style='font-weight:normal'> wrappers", () => {
    const md = "# Docs Plan\n\n- Item A";
    const gdocsHtml =
      '<b style="font-weight:normal;" id="docs-internal-guid-1">' +
      "<p><span># Docs Plan</span></p><p><span>- Item A</span></p></b>";
    expect(isPlainTextHtmlWrapper(gdocsHtml, md)).toBe(true);

    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: md, html: gdocsHtml });

    expect(docOf(ydoc).content).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Docs Plan")] },
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [paragraph(text("Item A"))] }],
      },
    ]);
  });

  it.each([
    ["<h1>", "<h1>Title</h1>", "# Title"],
    ["<strong>", "<p><strong>Bold</strong></p>", "**Bold**"],
    ["<ul>", "<ul><li>One</li></ul>", "- One"],
    ["<a href>", '<p><a href="https://zeke.so">Zeke</a></p>', "[Zeke](https://zeke.so)"],
    ["<pre><code>", "<pre><code>x = 1</code></pre>", "```\nx = 1\n```"],
    [
      '<span style="font-weight: 700">',
      '<p><span style="font-weight: 700"># Not markdown</span></p>',
      "# Not markdown",
    ],
    [
      '<span style="font-style: italic">',
      '<p><span style="font-style: italic"># Not markdown</span></p>',
      "# Not markdown",
    ],
    [
      '<span style="text-decoration: line-through">',
      '<p><span style="text-decoration: line-through"># Not markdown</span></p>',
      "# Not markdown",
    ],
    ["<b> without normal weight", "<p><b># Not markdown</b></p>", "# Not markdown"],
    ["<table>", "<table><tr><td># Cell</td></tr></table>", "# Cell"],
  ])("treats genuine rich HTML (%s) as HTML, not a Markdown wrapper", (_label, html, plain) => {
    expect(isPlainTextHtmlWrapper(html, plain)).toBe(false);
  });

  it("preserves genuine rich HTML on paste instead of overwriting with Markdown", () => {
    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), {
      text: "# Literal hash in rich bold",
      html: '<p><span style="font-weight: 700"># Literal hash in rich bold</span></p>',
    });

    const blocks = docOf(ydoc).content ?? [];
    expect(blocks[0]?.type).toBe("paragraph");
    expect(blocks[0]?.content?.[0]).toEqual(
      text("# Literal hash in rich bold", [{ type: "bold" }]),
    );
  });

  it("preserves internal ProseMirror copies carrying data-pm-slice", () => {
    const md = "# Heading text";
    const pmHtml = '<p data-pm-slice="1 1 []"># Heading text</p>';
    expect(isPlainTextHtmlWrapper(pmHtml, md)).toBe(false);

    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: md, html: pmHtml });

    expect(docOf(ydoc).content).toEqual([paragraph(text("# Heading text"))]);
  });
});

describe("Markdown paste — ordinary plain text and standalone URLs", () => {
  it.each([
    "Hello world",
    "snake_case_name",
    "foo__bar__baz",
    "2 * 3 * 4",
    "#hashtag",
    "C:\\Users\\alice\\notes.txt",
    "~50 ~60",
  ])("preserves ordinary plain text %j untouched", (plain) => {
    const schema = buildDocSchema();
    expect(parseMarkdownToSlice(plain, schema)).toBeNull();

    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: plain });

    expect(docOf(ydoc).content).toEqual([paragraph(text(plain))]);
  });

  it("preserves multi-paragraph plain text without Markdown formatting", () => {
    const plain = "First plain paragraph.\n\nSecond plain paragraph.";
    expect(parseMarkdownToSlice(plain, buildDocSchema())).toBeNull();

    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: plain });

    expect(docOf(ydoc).content).toEqual([
      paragraph(text("First plain paragraph.")),
      paragraph(text("Second plain paragraph.")),
    ]);
  });

  it("keeps plain math operators literal alongside a bare URL or inside rich HTML", () => {
    const plainWithUrl = setupEditor();
    pasteClipboard(plainWithUrl.body(), { text: "See https://zeke.so for 2 * 3 * 4" });
    const runs = docOf(plainWithUrl.ydoc).content?.[0]?.content ?? [];
    expect(runs.map((run) => run.text).join("")).toBe("See https://zeke.so for 2 * 3 * 4");
    expect(runs.some((run) => run.marks?.some((mark) => mark.type === "italic"))).toBe(false);
    expect(runs.some((run) => run.marks?.some((mark) => mark.type === "link"))).toBe(true);

    const richHtml = setupEditor();
    pasteClipboard(richHtml.body(), {
      text: "Math: 2 * 3 * 4",
      html: "<p><strong>Math:</strong> 2 * 3 * 4</p>",
    });
    expect(docOf(richHtml.ydoc).content).toEqual([
      paragraph(text("Math:", [{ type: "bold" }]), text(" 2 * 3 * 4")),
    ]);
  });

  it("leaves standalone URL paste to LinkPreviewPaste (link + preview card)", async () => {
    const url = "https://fernhill.example.com/notes";
    const preview: DocLinkPreviewData = {
      pageId: "3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99",
      url,
      state: "ready",
      siteName: "Fernhill",
      title: "Weekly notes",
      description: "What shipped.",
      hasImage: false,
      hasIcon: false,
    };
    const resolveLinkPreview = vi.fn<NonNullable<DocLinkPreviewAdapter["resolveLinkPreview"]>>(
      async () => preview,
    );
    const linkPreviewAdapter: DocLinkPreviewAdapter = {
      readLinkPreview: vi.fn<DocLinkPreviewAdapter["readLinkPreview"]>(async () => preview),
      resolveLinkPreview,
      pictureSrc: () => null,
    };

    const { ydoc, body } = setupEditor([paragraph(text("See: "))], { linkPreviewAdapter });
    pasteClipboard(body(), { text: url });
    await flush();

    expect(resolveLinkPreview).toHaveBeenCalledWith(url);
    const blocks = docOf(ydoc).content ?? [];
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "docLinkPreview"]);
    expect(blocks[0]?.content?.[1]?.marks?.[0]).toMatchObject({
      type: "link",
      attrs: { href: url },
    });
  });
});

describe("Markdown paste — security and unsafe constructs", () => {
  it("never creates link marks for unsafe or unsupported schemes and never creates docImage for Markdown images", () => {
    const malicious = [
      "# Security check",
      "",
      "[js](javascript:alert(1))",
      "[data](data:text/html,<script>alert(1)</script>)",
      "[file](file:///etc/passwd)",
      "[vb](vbscript:msgbox(1))",
      "[thread](t3-thread://v2/example/thread)",
      "[slack](slack://channel?team=T1&id=C1)",
      "[tel](tel:+15551234567)",
      "[rel](/relative/path)",
      "<javascript:alert(1)>",
      "<file:///etc/passwd>",
      "![diagram](https://zeke.so/pic.png)",
    ].join("\n");

    const onOpenLink = vi.fn<(href: string) => void>();
    const { ydoc, body, editor } = setupEditor(undefined, { onOpenLink });
    pasteClipboard(body(), { text: malicious });

    expect(() => editor().state.doc.check()).not.toThrow();
    expect(nodesOf(editor(), "docImage")).toHaveLength(0);
    expect(body().querySelector("img")).toBeNull();
    expect(body().querySelector("a")).toBeNull();

    // Zero link marks anywhere in the document.
    let linkMarkCount = 0;
    editor().state.doc.descendants((node) => {
      if (node.marks.some((mark) => mark.type.name === "link")) linkMarkCount += 1;
      return true;
    });
    expect(linkMarkCount).toBe(0);
    expect(body().textContent).toContain("![diagram](https://zeke.so/pic.png)");
    expect(body().textContent).toContain("thread");
    expect(body().textContent).not.toContain("t3-thread://");
    expect(body().textContent).not.toContain("slack://");
    expect(body().textContent).toContain("js");
    // Unsupported schemes in `[label](scheme:...)` never leave raw scheme markup in the body.
    expect(body().textContent).not.toContain("[js](javascript:alert(1))");
    // Relative paths and angle-bracketed unsafe autolinks stay literal with zero links.
    expect(readProseMirrorDocFromYDoc(ydoc).textContent).toContain("[rel](/relative/path)");
    expect(readProseMirrorDocFromYDoc(ydoc).textContent).toContain("<javascript:alert(1)>");
    expect(onOpenLink).not.toHaveBeenCalled();
  });

  it("keeps standalone Markdown image syntax literal without creating docImage or links", () => {
    const { body, editor } = setupEditor();
    pasteClipboard(body(), { text: "![alt](https://zeke.so/photo.png)" });

    expect(nodesOf(editor(), "docImage")).toHaveLength(0);
    expect(body().querySelector("a")).toBeNull();
    expect(body().textContent).toBe("![alt](https://zeke.so/photo.png)");
  });
});

describe("Markdown paste — code contexts and paste-as-plain-text", () => {
  it("pastes Markdown literally inside a codeBlock", () => {
    const { ydoc, body, editor } = setupEditor([
      { type: "codeBlock", attrs: { language: "ts" }, content: [text("const a = 1;\n")] },
    ]);
    act(() => {
      editor().commands.focus("end");
    });

    const pasted = "# Heading\n**bold** and `tick`";
    pasteClipboard(body(), { text: pasted });

    expect(docOf(ydoc).content).toEqual([
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [text("const a = 1;\n# Heading\n**bold** and `tick`")],
      },
    ]);
  });

  it("pastes Markdown literally inside an inline code mark (caret and full selection)", () => {
    const { ydoc, body, editor } = setupEditor([
      paragraph(text("Run "), text("foo", [{ type: "code" }]), text(" now")),
    ]);

    // Caret inside `foo` (after `fo`, position 7: 1 + 4("Run ") + 2("fo")).
    act(() => {
      editor().chain().focus().setTextSelection(7).run();
    });
    pasteClipboard(body(), { text: "**bold** `bar`" });

    expect(docOf(ydoc).content).toEqual([
      paragraph(text("Run "), text("fo**bold** `bar`o", [{ type: "code" }]), text(" now")),
    ]);

    // Selection wholly inside the inline code mark replaces literally within code.
    act(() => {
      editor().chain().focus().setTextSelection({ from: 5, to: 22 }).run();
    });
    pasteClipboard(body(), {
      text: "# not heading",
      html: "<div><span># not heading</span></div>",
    });

    expect(docOf(ydoc).content).toEqual([
      paragraph(text("Run "), text("# not heading", [{ type: "code" }]), text(" now")),
    ]);
  });

  it("pastes strictly literally on Shift+paste (paste-as-plain-text) without Markdown or inline paste rules", () => {
    const { ydoc, body } = setupEditor();
    pastePlainTextShortcut(body(), {
      text: "# Heading\n\n**bold** and `code`",
      html: "<h1>Heading</h1><p><strong>bold</strong></p>",
    });

    expect(docOf(ydoc).content).toEqual([
      paragraph(text("# Heading")),
      paragraph(text("**bold** and `code`")),
    ]);
  });
});

describe("Markdown paste — editing integration, escapes, and hostile input", () => {
  it("merges inline Markdown inside an existing paragraph and replaces selections cleanly", () => {
    const { ydoc, body, editor } = setupEditor([paragraph(text("Hello world"))]);

    // Caret between "Hello " and "world" (pos 7).
    act(() => {
      editor().chain().focus().setTextSelection(7).run();
    });
    pasteClipboard(body(), { text: "**big** " });

    expect(docOf(ydoc).content).toEqual([
      paragraph(text("Hello "), text("big", [{ type: "bold" }]), text(" world")),
    ]);

    // Replace "world" with a Markdown link.
    act(() => {
      editor().chain().focus().setTextSelection({ from: 11, to: 16 }).run();
    });
    pasteClipboard(body(), { text: "[Zeke](https://zeke.so)" });

    const runs = docOf(ydoc).content?.[0]?.content ?? [];
    expect(runs).toEqual([
      text("Hello "),
      text("big", [{ type: "bold" }]),
      text(" "),
      {
        type: "text",
        text: "Zeke",
        marks: [
          {
            type: "link",
            attrs: {
              href: "https://zeke.so",
              target: "_blank",
              rel: "noopener noreferrer nofollow",
              class: null,
              title: null,
            },
          },
        ],
      },
    ]);
  });

  it("supports single-step Yjs undo/redo and assigns unique blockIds to every pasted block", () => {
    const { ydoc, body, editor } = setupEditor([paragraph(text("Start"))]);

    act(() => {
      editor().commands.focus("end");
    });
    pasteClipboard(body(), {
      text: "# Section\n\n- Item A\n- Item B\n\n---\n\n```\ncode\n```",
    });

    const ids: Array<string | null> = [];
    editor().state.doc.descendants((node) => {
      if (carriesBlockId(node)) {
        ids.push(blockIdOf(node));
      }
      return true;
    });
    expect(ids.length).toBeGreaterThanOrEqual(5);
    expect(ids.every((id) => id !== null)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    // Single undo removes the entire pasted Markdown structure.
    act(() => {
      editor().commands.undo();
    });
    expect(docOf(ydoc).content).toEqual([paragraph(text("Start"))]);

    // Redo restores it.
    act(() => {
      editor().commands.redo();
    });
    expect((docOf(ydoc).content ?? []).map((b) => b.type)).toEqual([
      "paragraph",
      "heading",
      "bulletList",
      "horizontalRule",
      "codeBlock",
    ]);
  });

  it.each(["view", "comment"] as const)("rejects Markdown paste in %s mode", (mode) => {
    const { ydoc, body } = setupEditor([paragraph(text("Locked"))], { mode });
    const before = docOf(ydoc);
    pasteClipboard(body(), { text: "# Attempted heading\n\n**bold**" });
    expect(docOf(ydoc)).toEqual(before);
  });

  it("handles escaped Markdown punctuation without letting paste rules format it", () => {
    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: "**bold** and \\*literal\\* and \\`not code\\`" });

    expect(docOf(ydoc).content).toEqual([
      paragraph(text("bold", [{ type: "bold" }]), text(" and *literal* and `not code`")),
    ]);

    // Standalone escaped text without other Markdown is not formatted as italic either.
    const solo = setupEditor();
    pasteClipboard(solo.body(), { text: "\\*literal\\*" });
    expect(docOf(solo.ydoc).content).toEqual([paragraph(text("\\*literal\\*"))]);
  });

  it("refreshes comment highlights when pasting inline code over a commented range", () => {
    const { body, editor } = setupEditor(
      [paragraph(text("Alpha", [{ type: "comment", attrs: { commentId: "c-1" } }]), text(" beta"))],
      { openCommentIds: new Set(["c-1"]) },
    );

    expect(body().querySelectorAll(".zeke-doc-comment--open")).toHaveLength(1);

    // Replace "Alpha" with inline code via Markdown paste.
    act(() => {
      editor().chain().focus().setTextSelection({ from: 1, to: 6 }).run();
    });
    pasteClipboard(body(), { text: "`code`" });

    expect(body().querySelectorAll(".zeke-doc-comment--open")).toHaveLength(0);
    expect(body().querySelector("code")?.textContent).toBe("code");
  });

  it("handles hostile inputs quickly and skips Markdown parsing above the size cap", () => {
    const schema = buildDocSchema();

    const manyBackticks = "`a".repeat(5_000);
    const manyStars = "*a ".repeat(1_000);
    const deepQuotes = "> ".repeat(60) + "deep text";
    const manyBrokenLinks = "[a](".repeat(2_000) + ")";

    const { result: quoteSlice, cpuMs } = withCpuMs(() => {
      expect(parseMarkdownToSlice(manyBackticks, schema)).not.toBeNull();
      expect(parseMarkdownToSlice(manyStars, schema)).toBeNull();
      expect(parseMarkdownToSlice(manyBrokenLinks, schema)).toBeNull();
      return parseMarkdownToSlice(deepQuotes, schema);
    });
    expect(cpuMs).toBeLessThan(1_000);

    expect(quoteSlice).not.toBeNull();
    let quoteDepth = 0;
    let cursor = quoteSlice?.content.firstChild ?? null;
    while (cursor !== null && cursor.type.name === "blockquote") {
      quoteDepth += 1;
      cursor = cursor.firstChild;
    }
    expect(quoteDepth).toBe(8);
    expect(() => quoteSlice?.content.firstChild?.check()).not.toThrow();

    // Size cap guard.
    const oversized = "# " + "a".repeat(maxMarkdownPasteChars);
    expect(parseMarkdownToSlice(oversized, schema)).toBeNull();
  });

  it("stays linear-time on rejected bare URLs and detached delimiter openersBottom cases", () => {
    const schema = buildDocSchema();

    // Each takes at most ~150 ms of CPU on a laptop. The sizes keep the old quadratic
    // parsers far past the budget: invalid `http://[` re-scanning the tail took ~4.3s at
    // 6,000 (~70s here), and removed DelimNodes invalidating openersBottom took ~1.8s at
    // 30,000 (~13s here).
    const bareUrls = withCpuMs(() => parseMarkdownToSlice("http://[".repeat(24_000), schema));
    expect(bareUrls.result).toBeNull();
    expect(bareUrls.cpuMs).toBeLessThan(2_000);
    const delimiters = withCpuMs(() =>
      parseMarkdownToSlice("*a ".repeat(40_000) + "**a_** ".repeat(40_000), schema),
    );
    expect(delimiters.result).not.toBeNull();
    expect(delimiters.cpuMs).toBeLessThan(2_000);
  });

  it("parses code spans inside link labels even when another same-length code span follows", () => {
    const { ydoc, body } = setupEditor();
    pasteClipboard(body(), { text: "[`foo`](https://zeke.so) and `bar`" });

    expect(docOf(ydoc).content).toEqual([
      paragraph(
        {
          type: "text",
          text: "foo",
          marks: [
            {
              type: "link",
              attrs: {
                href: "https://zeke.so",
                target: "_blank",
                rel: "noopener noreferrer nofollow",
                class: null,
                title: null,
              },
            },
          ],
        },
        text(" and "),
        text("bar", [{ type: "code" }]),
      ),
    ]);
  });

  it("prevents LinkPreviewPaste from unfurling on Shift+paste and inside inline code", async () => {
    const url = "https://fernhill.example.com/notes";
    const preview: DocLinkPreviewData = {
      pageId: "3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99",
      url,
      state: "ready",
      siteName: "Fernhill",
      title: "Notes",
      description: "Weekly notes",
      hasImage: false,
      hasIcon: false,
    };
    const resolveLinkPreview = vi.fn<NonNullable<DocLinkPreviewAdapter["resolveLinkPreview"]>>(
      async () => preview,
    );
    const linkPreviewAdapter: DocLinkPreviewAdapter = {
      pictureSrc: () => null,
      readLinkPreview: async () => preview,
      resolveLinkPreview,
    };

    // Shift+paste of a standalone URL stays plain text with no link mark and no preview card.
    const shiftView = setupEditor(undefined, { linkPreviewAdapter });
    pastePlainTextShortcut(shiftView.body(), { text: url });
    await flush();
    expect(resolveLinkPreview).not.toHaveBeenCalled();
    expect(nodesOf(shiftView.editor(), "docLinkPreview")).toHaveLength(0);
    expect(docOf(shiftView.ydoc).content).toEqual([paragraph(text(url))]);

    // Pasting a standalone URL inside inline code stays literal code with no preview card.
    const codeView = setupEditor([paragraph(text("fn", [{ type: "code" }]))], {
      linkPreviewAdapter,
    });
    act(() => {
      codeView.editor().chain().focus().setTextSelection(2).run();
    });
    pasteClipboard(codeView.body(), { text: url });
    await flush();
    expect(resolveLinkPreview).not.toHaveBeenCalled();
    expect(nodesOf(codeView.editor(), "docLinkPreview")).toHaveLength(0);
    expect(docOf(codeView.ydoc).content).toEqual([paragraph(text(`f${url}n`, [{ type: "code" }]))]);
  });

  it("handles AllSelection over code-marked text, partial code overlap, and multiline inline-code paste", () => {
    // Cmd+A (AllSelection) over a doc whose text happens to be inline code must still parse Markdown.
    const allView = setupEditor([paragraph(text("foo", [{ type: "code" }]))]);
    act(() => {
      allView.editor().commands.selectAll();
    });
    pasteClipboard(allView.body(), { text: "# Heading\n\nBody" });
    expect(docOf(allView.ydoc).content).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Heading")] },
      paragraph(text("Body")),
    ]);

    // Partial selection straddling inline code and normal text formats Markdown normally.
    const overlapView = setupEditor([paragraph(text("code", [{ type: "code" }]), text(" plain"))]);
    act(() => {
      overlapView.editor().chain().focus().setTextSelection({ from: 3, to: 10 }).run();
    });
    pasteClipboard(overlapView.body(), { text: "**bold**" });
    expect(docOf(overlapView.ydoc).content).toEqual([
      paragraph(text("co", [{ type: "code" }]), text("bold", [{ type: "bold" }]), text("n")),
    ]);

    // Multiline paste inside inline code emits hardBreak nodes rather than raw `\n` inside paragraph text.
    const multiView = setupEditor([paragraph(text("ab", [{ type: "code" }]))]);
    act(() => {
      multiView.editor().chain().focus().setTextSelection(2).run();
    });
    pasteClipboard(multiView.body(), { text: "line1\nline2" });
    expect(docOf(multiView.ydoc).content).toEqual([
      paragraph(
        text("aline1", [{ type: "code" }]),
        { type: "hardBreak" },
        text("line2b", [{ type: "code" }]),
      ),
    ]);
  });

  it("rejects control characters in angle-bracketed links and keeps empty-alt images literal", () => {
    const ctrlView = setupEditor();
    pasteClipboard(ctrlView.body(), {
      text: "# Links\n\n[tab](<ht\ttps://evil.com>) [nul](<\u0000https://zeke.so>) [bell](<https://zeke.so/a\u0007b>)",
    });
    const ctrlDoc = readProseMirrorDocFromYDoc(ctrlView.ydoc);
    const links: Array<{ readonly text: string; readonly href: string }> = [];
    ctrlDoc.descendants((node) => {
      if (node.isText) {
        for (const mark of node.marks) {
          if (mark.type.name === "link" && typeof mark.attrs["href"] === "string") {
            links.push({ text: node.text ?? "", href: mark.attrs["href"] });
          }
        }
      }
      return true;
    });
    // None of the malformed Markdown links may be parsed as `[label](url)` links,
    // and no resulting link href may contain ASCII control or format characters.
    expect(links.some((link) => ["tab", "nul", "bell"].includes(link.text))).toBe(false);
    expect(links.some((link) => /[\p{Cc}\p{Cf}]/u.test(link.href))).toBe(false);
    expect(links.some((link) => link.href.includes("evil.com"))).toBe(false);

    // Empty-alt Markdown image stays literal both standalone and inside Markdown.
    const soloImg = setupEditor();
    pasteClipboard(soloImg.body(), { text: "![](https://zeke.so/pic.png)" });
    expect(docOf(soloImg.ydoc).content).toEqual([paragraph(text("![](https://zeke.so/pic.png)"))]);

    const docImg = setupEditor();
    pasteClipboard(docImg.body(), { text: "# Hi\n\n![](https://zeke.so/pic.png)" });
    expect(docOf(docImg.ydoc).content).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Hi")] },
      paragraph(text("![](https://zeke.so/pic.png)")),
    ]);
  });

  it("matches Tiptap parseHTML rules and bounds in isPlainTextHtmlWrapper", () => {
    // Font weight >= 500 and `<b style="font-weight: 400">` parse as bold in Tiptap.
    expect(
      isPlainTextHtmlWrapper('<p><span style="font-weight: 500"># Title</span></p>', "# Title"),
    ).toBe(false);
    expect(
      isPlainTextHtmlWrapper('<b style="font-weight: 400"><p># Title</p></b>', "# Title"),
    ).toBe(false);
    // Comment marks are rich HTML.
    expect(
      isPlainTextHtmlWrapper('<p><span data-comment-id="c-1"># Title</span></p>', "# Title"),
    ).toBe(false);
    // Literal text mentioning `data-pm-slice` (not an attribute) is still a plain wrapper.
    expect(
      isPlainTextHtmlWrapper(
        "<div><span>Mentions data-pm-slice and **bold**</span></div>",
        "Mentions data-pm-slice and **bold**",
      ),
    ).toBe(true);
    // `<style>` content is stripped before comparing body text.
    expect(
      isPlainTextHtmlWrapper("<style>div{color:red}</style><div># Title</div>", "# Title"),
    ).toBe(true);
    // Mismatched body text vs plainText is rejected.
    expect(isPlainTextHtmlWrapper("<div>Different</div>", "# Title")).toBe(false);
    // Oversized HTML payloads are rejected without parsing.
    expect(isPlainTextHtmlWrapper(`<div>${"a".repeat(maxMarkdownPasteChars * 4)}</div>`, "a")).toBe(
      false,
    );
  });

  it("does not turn wrapped prose numbers into ordered lists or erase selection on empty Shift+paste", () => {
    // CommonMark §5.2: only ordered list starting at 1 may interrupt a paragraph.
    const prose = setupEditor();
    pasteClipboard(prose.body(), { text: "I arrived May 5,\n2025. Then left." });
    expect(docOf(prose.ydoc).content?.every((b) => b.type === "paragraph")).toBe(true);

    // Shift+paste whose HTML produces an empty slice does not wipe the selection.
    const emptyShift = setupEditor([paragraph(text("Keep me"))]);
    act(() => {
      emptyShift.editor().chain().focus().setTextSelection({ from: 1, to: 8 }).run();
    });
    pastePlainTextShortcut(emptyShift.body(), { text: "", html: "<div></div>" });
    expect(docOf(emptyShift.ydoc).content).toEqual([paragraph(text("Keep me"))]);
  });

  it("keeps a local edit before a Markdown paste on its own undo step (stopCapturing)", () => {
    const { ydoc, body, editor } = setupEditor();

    act(() => {
      editor().commands.insertContent("Typed ");
    });
    pasteClipboard(body(), { text: "# Pasted\n\n- Item" });

    // First undo reverts only the Markdown paste, leaving the prior local edit intact.
    act(() => {
      editor().commands.undo();
    });
    expect(docOf(ydoc).content).toEqual([paragraph(text("Typed "))]);
  });

  it("keeps Shift+paste of a URL over a selection literal and suppresses autolink on Shift+paste and escaped URLs", () => {
    // Shift+paste of a URL over a selection must replace literally instead of turning the selection into a link.
    const selView = setupEditor([paragraph(text("hello world"))]);
    act(() => {
      selView.editor().chain().focus().setTextSelection({ from: 1, to: 6 }).run();
    });
    pastePlainTextShortcut(selView.body(), { text: "https://zeke.so" });
    expect(docOf(selView.ydoc).content).toEqual([paragraph(text("https://zeke.so world"))]);

    // Shift+paste of a URL followed by a space or newline must not be auto-linked by Tiptap's autolink plugin.
    const trailingSpace = setupEditor();
    pastePlainTextShortcut(trailingSpace.body(), { text: "https://zeke.so " });
    expect(docOf(trailingSpace.ydoc).content).toEqual([paragraph(text("https://zeke.so "))]);

    const multiLine = setupEditor();
    pastePlainTextShortcut(multiLine.body(), { text: "https://zeke.so\n\nSecond" });
    expect(docOf(multiLine.ydoc).content).toEqual([
      paragraph(text("https://zeke.so")),
      paragraph(text("Second")),
    ]);

    // Escaped URL inside Markdown must stay literal text even when followed by a space.
    const escapedUrl = setupEditor();
    pasteClipboard(escapedUrl.body(), { text: "**bold** https\\://zeke.so " });
    expect(docOf(escapedUrl.ydoc).content).toEqual([
      paragraph(text("bold", [{ type: "bold" }]), text(" https://zeke.so ")),
    ]);
  });

  it("preserves VS Code source code pastes as code blocks while formatting VS Code Markdown", () => {
    // Python code from VS Code carries `vscode-editor-data` with `mode: "python"` — preserve as codeBlock.
    const pyCode = "# Calculate total\ndef total(a, b):\n    return a + b";
    const pyView = setupEditor();
    pasteClipboard(pyView.body(), {
      text: pyCode,
      html: `<div><span># Calculate total</span><br><span>def total(a, b):</span><br><span>    return a + b</span></div>`,
      extra: { "vscode-editor-data": JSON.stringify({ version: 1, mode: "python" }) },
    });
    expect(docOf(pyView.ydoc).content).toEqual([
      { type: "codeBlock", attrs: { language: "python" }, content: [text(pyCode)] },
    ]);

    // Markdown from VS Code (`mode: "markdown"`) still converts to native Markdown blocks.
    const mdView = setupEditor();
    pasteClipboard(mdView.body(), {
      text: "# Release Plan\n\n- **Ready**",
      html: "<div><span># Release Plan</span><br><br><span>- **Ready**</span></div>",
      extra: { "vscode-editor-data": JSON.stringify({ version: 1, mode: "markdown" }) },
    });
    expect(docOf(mdView.ydoc).content).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Release Plan")] },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [paragraph(text("Ready", [{ type: "bold" }]))],
          },
        ],
      },
    ]);
  });

  it("falls through to DocImageUploads on empty Shift+paste when the image is in clipboardData.items", async () => {
    const uploadImage = vi.fn<NonNullable<DocImageAdapter["uploadImage"]>>(async () => ({
      id: "img-1",
      width: 64,
      height: 48,
    }));
    const view = setupEditor(undefined, {
      imageAdapter: {
        imageSrc: (id) => `zeke-file://doc-image/acct/ws/doc/${id}`,
        uploadImage,
      },
    });
    const file = pngFile();
    pastePlainTextShortcut(view.body(), {
      text: "",
      html: "<div></div>",
      items: [{ kind: "file", getAsFile: () => file }],
    });
    await flush();
    expect(uploadImage).toHaveBeenCalledTimes(1);
  });

  it("handles long single delimiter runs in linear time and preserves LIFO emphasis nesting", () => {
    const schema = buildDocSchema();
    // 200,000 `*` pairs (~400 KB, below the 500 KB cap) previously caused billions of array moves.
    const longDelims = `${"*".repeat(200_000)}x${"*".repeat(200_000)}`;
    const { result: slice, cpuMs } = withCpuMs(() => parseMarkdownToSlice(longDelims, schema));
    expect(slice).not.toBeNull();
    expect(cpuMs).toBeLessThan(1_000);
    const firstText = slice?.content.firstChild?.firstChild;
    expect(firstText?.text).toBe("x");
    expect(firstText?.marks.map((mark) => mark.type.name)).toEqual(["bold"]);

    // Verify `openList.reverse()` preserves outer-before-inner LIFO mark order on partial closers.
    const nested = setupEditor();
    pasteClipboard(nested.body(), { text: "***a* b**" });
    expect(docOf(nested.ydoc).content).toEqual([
      paragraph(text("a", [{ type: "bold" }, { type: "italic" }]), text(" b", [{ type: "bold" }])),
    ]);
  });

  it("supports CommonMark lazy paragraph continuations in wrapped lists without swallowing trailing blocks", () => {
    // Lazy continuation keeps wrapped list items inside a single list.
    const wrapped = setupEditor();
    pasteClipboard(wrapped.body(), { text: "- first\ncontinued\n- second" });
    expect(docOf(wrapped.ydoc).content).toEqual([
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [paragraph(text("first"), { type: "hardBreak" }, text("continued"))],
          },
          {
            type: "listItem",
            content: [paragraph(text("second"))],
          },
        ],
      },
    ]);

    // A blank line ends the list rather than lazily continuing it.
    const afterBlank = setupEditor();
    pasteClipboard(afterBlank.body(), { text: "- first\n\noutside" });
    expect(docOf(afterBlank.ydoc).content).toEqual([
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [paragraph(text("first"))] }],
      },
      paragraph(text("outside")),
    ]);

    // Unindented text after an indented blockquote or nested non-paragraph list stays outside the list.
    const afterQuote = setupEditor();
    pasteClipboard(afterQuote.body(), { text: "- note\n  > quote\noutside" });
    expect(docOf(afterQuote.ydoc).content).toEqual([
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              paragraph(text("note")),
              { type: "blockquote", content: [paragraph(text("quote"))] },
            ],
          },
        ],
      },
      paragraph(text("outside")),
    ]);

    const afterNestedHeading = setupEditor();
    pasteClipboard(afterNestedHeading.body(), { text: "- outer\n  - # Heading\noutside" });
    expect(docOf(afterNestedHeading.ydoc).content?.map((block) => block.type)).toEqual([
      "bulletList",
      "paragraph",
    ]);

    // Deeper-indented block inside an ordered list does not pull trailing text into the list item.
    const afterOrderedHeading = setupEditor();
    pasteClipboard(afterOrderedHeading.body(), { text: "1. item\n      # Heading\noutside" });
    expect(docOf(afterOrderedHeading.ydoc).content?.map((block) => block.type)).toEqual([
      "orderedList",
      "paragraph",
    ]);

    // 4-space-indented block markers under a 3-space-indented list are not promoted into blocks inside the item.
    const threeSpaceHeading = setupEditor();
    pasteClipboard(threeSpaceHeading.body(), { text: "   - first\n    # Heading" });
    expect(docOf(threeSpaceHeading.ydoc).content?.map((block) => block.type)).toEqual([
      "bulletList",
      "paragraph",
    ]);

    const threeSpaceRule = setupEditor();
    pasteClipboard(threeSpaceRule.body(), { text: "   - first\n    ---" });
    expect(docOf(threeSpaceRule.ydoc).content?.map((block) => block.type)).toEqual([
      "bulletList",
      "paragraph",
    ]);
  });

  it("supports short Setext heading underlines and standalone explicit hard breaks", () => {
    const schema = buildDocSchema();

    // Short Setext underlines (`=`, `--`, `-`) produce headings per CommonMark.
    const shortSetext = setupEditor();
    pasteClipboard(shortSetext.body(), { text: "Title\n=\n\nSubtitle\n--\n\nSection\n-" });
    expect(docOf(shortSetext.ydoc).content).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Title")] },
      { type: "heading", attrs: { level: 2 }, content: [text("Subtitle")] },
      { type: "heading", attrs: { level: 2 }, content: [text("Section")] },
    ]);
    // Standalone `-` or `=` without a preceding paragraph stays plain text.
    expect(parseMarkdownToSlice("-", schema)).toBeNull();
    expect(parseMarkdownToSlice("=", schema)).toBeNull();

    // Standalone explicit hard break suffixes (`\` and two trailing spaces) trigger Markdown paste.
    const backslashBreak = setupEditor();
    pasteClipboard(backslashBreak.body(), { text: "first\\\nsecond" });
    expect(docOf(backslashBreak.ydoc).content).toEqual([
      paragraph(text("first"), { type: "hardBreak" }, text("second")),
    ]);

    const spaceBreak = setupEditor();
    pasteClipboard(spaceBreak.body(), { text: "first  \nsecond" });
    expect(docOf(spaceBreak.ydoc).content).toEqual([
      paragraph(text("first"), { type: "hardBreak" }, text("second")),
    ]);

    // Escaped trailing backslash or single trailing space stays ordinary plain text.
    expect(parseMarkdownToSlice("first\\\\\nsecond", schema)).toBeNull();
    expect(parseMarkdownToSlice("first \nsecond", schema)).toBeNull();
  });
});

describe("Markdown paste — GFM tables and unsupported link schemes", () => {
  const reproSample = [
    "**[PR #396](https://github.com/Triad-Labs-Inc/zeke-desktop/pull/396)** is now open.",
    "",
    "| Check | Status |",
    "|---|---|",
    "| Issue reproduced | ✅ |",
    "| Full `pnpm check` | ✅ |",
    "| GitHub CI | Pending |",
    "",
    "The [Neon thread](t3-thread://v2/example/thread) is monitoring checks.",
  ].join("\n");

  it("converts the screenshot repro sample into bold HTTPS link, native table, and inert unsupported-link text", () => {
    const onOpenLink = vi.fn<(href: string) => void>();
    const { ydoc, body, editor } = setupEditor(undefined, { onOpenLink });
    pasteClipboard(body(), { text: reproSample });

    expect(() => editor().state.doc.check()).not.toThrow();
    expect(() => readProseMirrorDocFromYDoc(ydoc)).not.toThrow();

    const blocks = docOf(ydoc).content ?? [];
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "table", "paragraph"]);

    // First paragraph: bold HTTPS link preserved.
    const links = body().querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toBe("PR #396");
    expect(links[0]?.getAttribute("href")).toBe(
      "https://github.com/Triad-Labs-Inc/zeke-desktop/pull/396",
    );

    // Table rendered inside scrollable wrapper with header row and 3 body rows.
    const wrapper = body().querySelector(".zeke-doc-table-wrap");
    expect(wrapper).not.toBeNull();
    const headers = [...body().querySelectorAll("th")].map((el) => el.textContent);
    const cells = [...body().querySelectorAll("td")].map((el) => el.textContent);
    expect(headers).toEqual(["Check", "Status"]);
    expect(cells).toEqual([
      "Issue reproduced",
      "✅",
      "Full pnpm check",
      "✅",
      "GitHub CI",
      "Pending",
    ]);
    expect(body().querySelector("td code")?.textContent).toBe("pnpm check");

    // Unsupported `t3-thread://` link renders its readable label as inert text with no anchor.
    expect(blocks[2]).toEqual(paragraph(text("The Neon thread is monitoring checks.")));
    expect(body().textContent).not.toContain("t3-thread://");
    expect(onOpenLink).not.toHaveBeenCalled();
  });

  it("supports alignments, pipe-less tables, single-column tables, inline formatting, escaped pipes, and code-span pipes", () => {
    const md = [
      "| Left | Center | Right |",
      "|:---|:---:|---:|",
      "| **bold** | `a | b` | a \\| b |",
      "| [Mail](mailto:founders@triadlabs.ai) | [**Inert** `code`](t3-thread://v2/a) | short |",
      "| padded |",
      "| one | two | three | excess ignored |",
    ].join("\n");

    const { body, editor } = setupEditor();
    pasteClipboard(body(), { text: md });
    expect(() => editor().state.doc.check()).not.toThrow();

    const ths = [...body().querySelectorAll("th")];
    expect(ths.map((th) => th.getAttribute("data-align"))).toEqual(["left", "center", "right"]);
    const rows = [...body().querySelectorAll("tr")];
    expect(rows).toHaveLength(5);
    expect(rows[1]?.querySelectorAll("td")[0]?.querySelector("strong")?.textContent).toBe("bold");
    expect(rows[1]?.querySelectorAll("td")[1]?.querySelector("code")?.textContent).toBe("a | b");
    expect(rows[1]?.querySelectorAll("td")[2]?.textContent).toBe("a | b");
    expect(rows[2]?.querySelectorAll("td")[0]?.querySelector("a")?.getAttribute("href")).toBe(
      "mailto:founders@triadlabs.ai",
    );
    expect(rows[2]?.querySelectorAll("td")[1]?.querySelector("a")).toBeNull();
    expect(rows[2]?.querySelectorAll("td")[1]?.textContent).toBe("Inert code");
    // Short row padded to 3 cells; excess cell dropped.
    expect(rows[3]?.querySelectorAll("td")).toHaveLength(3);
    expect(rows[4]?.querySelectorAll("td")).toHaveLength(3);

    // Pipe-less 2-column table and single-column piped table.
    const compact = setupEditor();
    pasteClipboard(compact.body(), { text: "A | B\n---|---\n1 | 2\n\n| Solo |\n|---|\n| One |" });
    expect(docOf(compact.ydoc).content?.map((b) => b.type)).toEqual([
      "table",
      "table",
      "paragraph",
    ]);
  });

  it("preserves normal text with pipes, escaped pipes, Setext headings, code blocks, rich HTML tables, and Shift+paste", () => {
    const schema = buildDocSchema();

    // Ordinary text with pipes and mismatched column counts stay untouched plain text.
    expect(parseMarkdownToSlice("a | b | c", schema)).toBeNull();
    expect(parseMarkdownToSlice("| foo | bar |\n| baz | qux |", schema)).toBeNull();
    expect(parseMarkdownToSlice("| A | B |\n|---|---|---|", schema)).toBeNull();
    expect(parseMarkdownToSlice("foo \\| bar", schema)).toBeNull();

    // `A | B\n---` has no pipe on the underline -> Setext H2, NOT a table.
    const setext = setupEditor();
    pasteClipboard(setext.body(), { text: "A | B\n---" });
    expect(docOf(setext.ydoc).content).toEqual([
      { type: "heading", attrs: { level: 2 }, content: [text("A | B")] },
    ]);

    // Fenced code block containing a Markdown table stays a literal codeBlock.
    const fenced = setupEditor();
    pasteClipboard(fenced.body(), {
      text: "```md\n| A | B |\n|---|---|\n| 1 | 2 |\n```",
    });
    expect(docOf(fenced.ydoc).content).toEqual([
      {
        type: "codeBlock",
        attrs: { language: "md" },
        content: [text("| A | B |\n|---|---|\n| 1 | 2 |")],
      },
    ]);

    // Shift+paste keeps Markdown table pipes and unsupported link syntax strictly literal.
    const shiftView = setupEditor();
    pastePlainTextShortcut(shiftView.body(), { text: reproSample });
    expect(shiftView.body().querySelector("table")).toBeNull();
    expect(shiftView.body().textContent).toContain("| Check | Status |");
    expect(shiftView.body().textContent).toContain("[Neon thread](t3-thread://v2/example/thread)");

    // Rich HTML table paste creates a native table, clamps hostile colspan, and appends a trailing paragraph.
    const richTable = setupEditor();
    pasteClipboard(richTable.body(), {
      text: "A\tB\n1\t2",
      html: '<table><tr><th colspan="999999">A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>',
    });
    expect(richTable.body().querySelector("table")).not.toBeNull();
    expect(docOf(richTable.ydoc).content?.map((b) => b.type)).toEqual(["table", "paragraph"]);
    expect(
      Number(richTable.body().querySelector("th")?.getAttribute("colspan") ?? "1"),
    ).toBeLessThanOrEqual(50);
  });

  it("interrupts a paragraph before a table and pastes Markdown tables inside an existing table safely", () => {
    const interrupting = setupEditor();
    pasteClipboard(interrupting.body(), {
      text: "Summary:\n| Key | Value |\n|---|---|\n| A | 1 |\nAfter table",
    });
    expect(docOf(interrupting.ydoc).content?.map((b) => b.type)).toEqual([
      "paragraph",
      "table",
      "paragraph",
    ]);

    // Pasting a Markdown table while caret is inside an existing cell inserts cleanly without crashing.
    const nested = setupEditor();
    pasteClipboard(nested.body(), { text: "| A | B |\n|---|---|\n| 1 | 2 |" });
    act(() => {
      nested.editor().commands.focus("start");
    });
    pasteClipboard(nested.body(), { text: "| X | Y |\n|---|---|\n| 9 | 8 |" });
    expect(() => nested.editor().state.doc.check()).not.toThrow();
    expect(nested.body().textContent).toContain("X");
    expect(nested.body().textContent).toContain("9");

    // Pasting mixed Markdown (paragraph + table) while inside a cell inserts after the table with no loss.
    const mixed = setupEditor();
    pasteClipboard(mixed.body(), { text: "| A | B |\n|---|---|\n| 1 | 2 |" });
    act(() => {
      mixed.editor().commands.focus("start");
    });
    pasteClipboard(mixed.body(), { text: reproSample });
    expect(() => mixed.editor().state.doc.check()).not.toThrow();
    expect(mixed.body().querySelectorAll("table")).toHaveLength(2);
    expect(mixed.body().textContent).toContain("Neon thread");
  });

  it("caps hostile oversized pipe tables and alternating header/delimiter runs in linear time", () => {
    const schema = buildDocSchema();
    const wideHeader = "|a".repeat(2_000) + "|";
    const wideDelim = "|-".repeat(2_000) + "|";
    // Alternating header/delimiter run exceeding maxTableCells must not go quadratic.
    const alternating = "|a|\n|-|\n".repeat(15_000);
    const { result, cpuMs } = withCpuMs(() => [
      parseMarkdownToSlice(`${wideHeader}\n${wideDelim}`, schema),
      parseMarkdownToSlice(alternating, schema),
    ]);
    expect(result).toEqual([null, null]);
    expect(cpuMs).toBeLessThan(1_500);
  });

  it("does not split a table when pasting non-paragraph Markdown blocks inside a cell, and appends a trailing paragraph after a standalone pasted table", () => {
    for (const blockMd of [
      "# Heading inside cell",
      "- Bullet one\n- Bullet two",
      "> Quoted text",
      "```ts\nconst x = 1;\n```",
      "---",
    ]) {
      const view = setupEditor();
      pasteClipboard(view.body(), { text: "| A | B |\n|---|---|\n| 1 | 2 |" });
      // Standalone pasted table at doc end includes a trailing paragraph so touch users are never trapped.
      expect(docOf(view.ydoc).content?.map((b) => b.type)).toEqual(["table", "paragraph"]);
      act(() => {
        let cellBPos = -1;
        view.editor().state.doc.descendants((node, pos) => {
          if (node.type.name === "tableHeader" && node.textContent === "B") {
            cellBPos = pos + 2;
            return false;
          }
          return true;
        });
        view.editor().commands.setTextSelection(cellBPos);
      });
      pasteClipboard(view.body(), { text: blockMd });
      expect(() => view.editor().state.doc.check()).not.toThrow();
      // The table must remain a single intact 2x2 table (never split into two tables).
      expect(view.body().querySelectorAll("table")).toHaveLength(1);
      expect(view.body().querySelectorAll("tr")).toHaveLength(2);
    }
  });

  it("handles escaped opening backticks inside table cells and terminates lists before a table", () => {
    const escapedBacktick = setupEditor();
    pasteClipboard(escapedBacktick.body(), {
      text: "| Code | Value |\n|---|---|\n| \\` | `ok` |",
    });
    expect([...escapedBacktick.body().querySelectorAll("td")].map((td) => td.textContent)).toEqual([
      "`",
      "ok",
    ]);
    expect(escapedBacktick.body().querySelector("td code")?.textContent).toBe("ok");

    // Table directly after a list item without a blank line ends the list instead of nesting inside <li>.
    const afterList = setupEditor();
    pasteClipboard(afterList.body(), {
      text: "- Item\n| A | B |\n|---|---|\n| 1 | 2 |",
    });
    expect(docOf(afterList.ydoc).content?.map((block) => block.type)).toEqual([
      "bulletList",
      "table",
      "paragraph",
    ]);
  });
});
