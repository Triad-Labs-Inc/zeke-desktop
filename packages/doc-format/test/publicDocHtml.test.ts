import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  buildDocSchema,
  docYjsFragmentName,
  renderPublicDocHtml,
  renderPublicDocHtmlFromBlocks,
  renderPublicDocHtmlFromUpdate,
} from "../src/index.ts";

const schema = buildDocSchema();

const text = (value: string, marks?: unknown[]) =>
  marks ? { type: "text", text: value, marks } : { type: "text", text: value };

const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });

const docOf = (...content: unknown[]) => schema.nodeFromJSON({ type: "doc", content });

const render = (...content: unknown[]) => renderPublicDocHtml(docOf(...content));

const link = (href: string) => ({ type: "link", attrs: { href } });

const comment = (commentId: string) => ({ type: "comment", attrs: { commentId } });

describe("renderPublicDocHtml", () => {
  it("renders headings, paragraphs and breaks", () => {
    expect(
      render(
        { type: "heading", attrs: { level: 1 }, content: [text("One")] },
        { type: "heading", attrs: { level: 2 }, content: [text("Two")] },
        { type: "heading", attrs: { level: 3 }, content: [text("Three")] },
        paragraph(text("a"), { type: "hardBreak" }, text("b")),
        { type: "paragraph" },
        { type: "horizontalRule" },
      ),
    ).toBe("<h1>One</h1><h2>Two</h2><h3>Three</h3><p>a<br>b</p><p></p><hr>");
  });

  it("renders lists, task lists, quotes and code", () => {
    expect(
      render(
        {
          type: "bulletList",
          content: [{ type: "listItem", content: [paragraph(text("bullet"))] }],
        },
        {
          type: "orderedList",
          attrs: { start: 3 },
          content: [{ type: "listItem", content: [paragraph(text("third"))] }],
        },
        {
          type: "orderedList",
          content: [{ type: "listItem", content: [paragraph(text("first"))] }],
        },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { checked: true }, content: [paragraph(text("done"))] },
            { type: "taskItem", attrs: { checked: false }, content: [paragraph(text("todo"))] },
          ],
        },
        { type: "blockquote", content: [paragraph(text("quoted"))] },
        { type: "codeBlock", attrs: { language: '"><script>' }, content: [text("a < b\nc")] },
      ),
    ).toBe(
      "<ul><li><p>bullet</p></li></ul>" +
        '<ol start="3"><li><p>third</p></li></ol>' +
        "<ol><li><p>first</p></li></ol>" +
        '<ul class="task-list">' +
        '<li class="task-item is-checked"><span class="task-box is-checked" role="img" aria-label="Done"></span><div class="task-text"><p>done</p></div></li>' +
        '<li class="task-item"><span class="task-box" role="img" aria-label="Not done"></span><div class="task-text"><p>todo</p></div></li>' +
        "</ul>" +
        "<blockquote><p>quoted</p></blockquote>" +
        "<pre><code>a &lt; b\nc</code></pre>",
    );
  });

  it("renders every formatting mark", () => {
    expect(
      render(
        paragraph(
          text("b", [{ type: "bold" }]),
          text("i", [{ type: "italic" }]),
          text("s", [{ type: "strike" }]),
          text("c", [{ type: "code" }]),
          text("all", [{ type: "bold" }, { type: "italic" }, { type: "strike" }]),
        ),
      ),
    ).toBe(
      "<p><strong>b</strong><em>i</em><s>s</s><code>c</code><s><em><strong>all</strong></em></s></p>",
    );
  });

  it("renders a safe link with its own rel and target", () => {
    expect(
      render(
        paragraph(text("site", [link("https://fernhill.example/a?b=1&c=2"), { type: "bold" }])),
      ),
    ).toBe(
      '<p><a href="https://fernhill.example/a?b=1&amp;c=2" rel="noopener noreferrer nofollow" target="_blank"><strong>site</strong></a></p>',
    );
    expect(render(paragraph(text("mail", [link("mailto:team@fernhill.example")])))).toContain(
      '<a href="mailto:team@fernhill.example"',
    );
  });

  it("renders an unsafe link as its text alone", () => {
    for (const href of [
      "javascript:alert(1)",
      " JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "ftp://fernhill.example",
      "/relative",
      "",
    ]) {
      // The schema refuses some of these on parse; build the mark directly.
      const node = schema.text("click", [schema.marks["link"]!.create({ href })]);
      const html = renderPublicDocHtml(
        schema.node("doc", null, [schema.node("paragraph", null, [node])]),
      );
      expect(html).toBe("<p>click</p>");
    }
  });

  it("leaves out every trace of comments", () => {
    const html = render(
      paragraph(
        text("before "),
        text("commented", [comment("c-secret-1"), comment("c-secret-2"), { type: "bold" }]),
        text(" after", [comment("c-secret-3")]),
      ),
    );
    expect(html).toBe("<p>before <strong>commented</strong> after</p>");
    expect(html).not.toContain("c-secret");
    expect(html).not.toContain("data-comment-id");
    expect(html).not.toContain("<span");
  });

  it("escapes every text and attribute", () => {
    const payload = `<script>alert("x")</script> & 'quoted' <img src=x onerror=alert(1)>`;
    const html = render(
      { type: "heading", attrs: { level: 2 }, content: [text(payload)] },
      paragraph(text(payload, [{ type: "code" }])),
      { type: "codeBlock", content: [text(payload)] },
      paragraph(text(payload, [link('https://fernhill.example/"><script>alert(1)</script>')])),
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/"><script/);
    expect(html).toContain(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quoted&#39; &lt;img src=x onerror=alert(1)&gt;",
    );
    expect(html).toContain('href="https://fernhill.example/&quot;&gt;&lt;script&gt;');
  });

  it("escapes the five characters", () => {
    expect(renderPublicDocHtmlFromBlocks([{ kind: "paragraph", text: `&<>"'` }])).toBe(
      "<p>&amp;&lt;&gt;&quot;&#39;</p>",
    );
  });
});

describe("renderPublicDocHtmlFromUpdate", () => {
  it("reads a Yjs update and drops its comments", () => {
    const ydoc = new Y.Doc();
    prosemirrorToYXmlFragment(
      docOf(
        { type: "heading", attrs: { level: 1, blockId: "b-1" }, content: [text("Plan")] },
        {
          type: "paragraph",
          attrs: { blockId: "b-2" },
          content: [text("note", [comment("c-hidden")])],
        },
      ),
      ydoc.getXmlFragment(docYjsFragmentName),
    );
    const html = renderPublicDocHtmlFromUpdate(Y.encodeStateAsUpdate(ydoc));
    expect(html).toBe("<h1>Plan</h1><p>note</p>");
    expect(html).not.toContain("b-1");
    ydoc.destroy();
  });

  it("renders a doc nobody typed in as one empty paragraph", () => {
    expect(renderPublicDocHtmlFromUpdate(Y.encodeStateAsUpdate(new Y.Doc()))).toBe("<p></p>");
  });

  it("renders tables with headers, alignments, marks, safe links, and omits comments without inline styles", () => {
    const html = render({
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [
            {
              type: "tableHeader",
              attrs: { align: "left" },
              content: [paragraph(text("Check"))],
            },
            {
              type: "tableHeader",
              attrs: { align: "right" },
              content: [paragraph(text("Status"))],
            },
          ],
        },
        {
          type: "tableRow",
          content: [
            {
              type: "tableCell",
              attrs: { align: "left" },
              content: [
                paragraph(
                  text("Run "),
                  text("pnpm check", [{ type: "code" }]),
                  text(" "),
                  text("note", [comment("c-1")]),
                ),
              ],
            },
            {
              type: "tableCell",
              attrs: { align: "right" },
              content: [paragraph(text("PR", [link("https://zeke.so")]))],
            },
          ],
        },
      ],
    });
    expect(html).toBe(
      '<div class="doc-table-wrap"><table>' +
        '<thead><tr><th class="doc-cell-align-left"><p>Check</p></th><th class="doc-cell-align-right"><p>Status</p></th></tr></thead>' +
        '<tbody><tr><td class="doc-cell-align-left"><p>Run <code>pnpm check</code> note</p></td>' +
        '<td class="doc-cell-align-right"><p><a href="https://zeke.so" rel="noopener noreferrer nofollow" target="_blank">PR</a></p></td></tr></tbody>' +
        "</table></div>",
    );
    expect(html).not.toContain("style=");
    expect(html).not.toContain("c-1");
  });
});

describe("renderPublicDocHtmlFromBlocks", () => {
  it("renders every kind of block, grouping neighbouring list items", () => {
    expect(
      renderPublicDocHtmlFromBlocks([
        { kind: "heading1", text: "One" },
        { kind: "heading2", text: "Two" },
        { kind: "heading3", text: "Three" },
        { kind: "paragraph", text: "a\nb" },
        { kind: "bulletItem", text: "x" },
        { kind: "bulletItem", text: "y" },
        { kind: "orderedItem", text: "first" },
        { kind: "taskItem", text: "task" },
        { kind: "blockquote", text: "quote" },
        { kind: "codeBlock", text: "a\nb" },
        { kind: "horizontalRule", text: "" },
      ]),
    ).toBe(
      "<h1>One</h1><h2>Two</h2><h3>Three</h3><p>a<br>b</p>" +
        "<ul><li><p>x</p></li><li><p>y</p></li></ul>" +
        "<ol><li><p>first</p></li></ol>" +
        '<ul class="task-list"><li class="task-item"><div class="task-text"><p>task</p></div></li></ul>' +
        "<blockquote><p>quote</p></blockquote>" +
        "<pre><code>a\nb</code></pre><hr>",
    );
  });

  it("escapes block text", () => {
    const html = renderPublicDocHtmlFromBlocks([
      { kind: "paragraph", text: "<script>alert(1)</script>" },
      { kind: "codeBlock", text: "</code><script>" },
    ]);
    expect(html).not.toContain("<script");
    expect(html).toBe(
      "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p><pre><code>&lt;/code&gt;&lt;script&gt;</code></pre>",
    );
  });

  it("renders no blocks as nothing", () => {
    expect(renderPublicDocHtmlFromBlocks([])).toBe("");
  });

  it("renders table blocks as escaped HTML tables", () => {
    const html = renderPublicDocHtmlFromBlocks([
      { kind: "table", text: "Check\tStatus\n<CI>\tPending" },
    ]);
    expect(html).toBe(
      '<div class="doc-table-wrap"><table><thead><tr><th><p>Check</p></th><th><p>Status</p></th></tr></thead>' +
        "<tbody><tr><td><p>&lt;CI&gt;</p></td><td><p>Pending</p></td></tr></tbody></table></div>",
    );
  });

  it("keeps a header row with rowspan > 1 inside tbody instead of breaking layout across thead/tbody", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: { rowspan: 2 },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Group" }] }],
                },
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Item" }] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Detail" }] }],
                },
              ],
            },
          ],
        },
      ],
    });
    const html = renderPublicDocHtml(doc);
    expect(html).not.toContain("<thead>");
    expect(html).toContain('<tbody><tr><th rowspan="2"><p>Group</p></th>');
  });
});
