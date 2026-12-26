// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownContent } from "../src/renderer/components/file-preview/markdown-content.tsx";
import { markdownHtml } from "../src/renderer/lib/markdownHtml.ts";

/** What a doc or an email gets of Markdown copied in the window. */

afterEach(cleanup);

const copied = (text: string): string => {
  const { container } = render(
    <MarkdownContent
      text={text}
      showCopyButton
      onOpenLink={() => undefined}
      resolveLocalLink={(path) =>
        path === "plan.md" ? { title: "plan.md", onOpen: () => undefined } : null
      }
    />,
  );
  return markdownHtml(container.querySelectorAll("[data-markdown]"));
};

describe("copied Markdown", () => {
  it.each([
    ["headings, one level up from how they are drawn", "# A\n\n### B", "<h1>A</h1><h3>B</h3>"],
    [
      "line breaks and marks",
      "a\n**b** *c* ~~d~~ `e`",
      "<p>a<br><strong>b</strong> <em>c</em> <s>d</s> <code>e</code></p>",
    ],
    [
      "what looks like HTML, as words",
      '<img src="x"> & co',
      "<p>&lt;img src=&quot;x&quot;&gt; &amp; co</p>",
    ],
    [
      "a web link",
      "[site](https://example.com/?a=1&b=2)",
      '<p><a href="https://example.com/?a=1&amp;b=2">site</a></p>',
    ],
    ["a file's link, by its words", "See [the plan](plan.md).", "<p>See the plan.</p>"],
    ["a quote and a line", "> said\n\n---", "<blockquote>said</blockquote><hr>"],
    [
      "code of a language, without its label",
      "```ts\na < b\nc\n```",
      "<pre><code>a &lt; b\nc</code></pre>",
    ],
    ["code of none, without its button", "```\na\n```", "<pre><code>a</code></pre>"],
    ["tasks", "- [x] a\n- [ ] b", "<ul><li>☑ a</li><li>☐ b</li></ul>"],
    [
      "a table with its alignment",
      "| a | b |\n| --- | ---: |\n| 1 | 2 |",
      '<table><thead><tr><th>a</th><th style="text-align:right">b</th></tr></thead><tbody><tr><td>1</td><td style="text-align:right">2</td></tr></tbody></table>',
    ],
    ["a list that starts late", "3. a\n4. b", '<ol start="3"><li>a</li><li>b</li></ol>'],
    [
      "siblings that skip a level",
      "- a\n    - b\n    - c\n- d",
      "<ul><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ul>",
    ],
    [
      "numbered steps inside a numbered step, and the next one",
      "1. a\n   1. b\n   2. c\n2. d\n3. e",
      "<ol><li>a<ol><li>b</li><li>c</li></ol></li><li>d</li><li>e</li></ol>",
    ],
    [
      "bullets under a numbered step, and its next step",
      "1. a\n   - b\n   - c\n   - d\n2. e",
      "<ol><li>a<ul><li>b</li><li>c</li><li>d</li></ul></li><li>e</li></ol>",
    ],
    [
      "a list of another kind right after one",
      "- a\n1. b",
      "<ul><li>a</li></ul><ol><li>b</li></ol>",
    ],
  ])("keeps %s", (_, text, html) => {
    expect(copied(text)).toBe(html);
  });
});
