import { safeLinkUrl } from "../src/messageLinks.ts";
import { describe, expect, it } from "vitest";
import {
  type MessageBlock,
  type MessageInline,
  maxEmphasisDepth,
  parseMessage,
} from "../src/messageMarkdown.ts";

const text = (value: string): MessageInline => ({ kind: "text", text: value });
const code = (value: string): MessageInline => ({ kind: "code", code: value });
const bold = (...children: MessageInline[]): MessageInline => ({ kind: "bold", children });
const italic = (...children: MessageInline[]): MessageInline => ({ kind: "italic", children });
const link = (url: string, ...children: MessageInline[]): MessageInline => ({
  kind: "link",
  url,
  children,
});
const paragraph = (...children: MessageInline[]): MessageBlock => ({
  kind: "paragraph",
  children,
});

/** The pieces of a text that is one paragraph. */
function inlines(value: string) {
  const blocks = parseMessage(value);
  expect(blocks).toHaveLength(1);
  const [block] = blocks;
  if (block?.kind !== "paragraph") {
    throw new Error(`expected one paragraph for ${JSON.stringify(value)}`);
  }
  return block.children;
}

/** Every piece of the tree, in reading order, without recursion. */
function allInlines(blocks: MessageBlock[]) {
  const found: MessageInline[] = [];
  // Reversed, so popping from the end visits the pieces in reading order.
  const pending: MessageInline[] = blocks
    .flatMap((block) => (block.kind === "paragraph" ? block.children : []))
    .toReversed();
  while (pending.length > 0) {
    const piece = pending.pop()!;
    found.push(piece);
    if (piece.kind === "bold" || piece.kind === "italic" || piece.kind === "link") {
      pending.push(...piece.children.toReversed());
    }
  }
  return found;
}

/** The text and code of `pieces`, joined: what a reader sees. */
function visibleText(pieces: MessageInline[]) {
  return pieces
    .map((piece) => (piece.kind === "text" ? piece.text : piece.kind === "code" ? piece.code : ""))
    .join("");
}

/** `characters` without Markdown's marker characters and whitespace. */
function withoutSyntax(characters: string) {
  return characters.replace(/[*_`\\\s]/g, "");
}

/** How deeply the pieces nest, without recursion. */
function depthOf(blocks: MessageBlock[]) {
  let deepest = 0;
  const pending: { piece: MessageInline; depth: number }[] = blocks.flatMap((block) =>
    block.kind === "paragraph" ? block.children.map((piece) => ({ piece, depth: 1 })) : [],
  );
  while (pending.length > 0) {
    const { piece, depth } = pending.pop()!;
    deepest = Math.max(deepest, depth);
    if (piece.kind === "bold" || piece.kind === "italic" || piece.kind === "link") {
      pending.push(...piece.children.map((child) => ({ piece: child, depth: depth + 1 })));
    }
  }
  return deepest;
}

/**
 * `*a _a *a … deep … a* a_ a*`: markers alternating `*` and `_`, each
 * opening after a space and closing before one, nested `depth` deep.
 */
function nestedMarkers(depth: number) {
  const markers = Array.from({ length: depth }, (_, index) => (index % 2 === 0 ? "*" : "_"));
  const opening = markers.map((marker) => `${marker}a `).join("");
  const closing = markers
    .toReversed()
    .map((marker) => ` a${marker}`)
    .join("");
  return `${opening}deep${closing}`;
}

describe("parseMessage", () => {
  it("keeps plain text, line breaks and blank lines as typed", () => {
    expect(parseMessage("hello")).toEqual([paragraph(text("hello"))]);
    expect(parseMessage("one\ntwo\n\n\nthree")).toEqual([paragraph(text("one\ntwo\n\n\nthree"))]);
    expect(parseMessage("one\r\ntwo\rthree")).toEqual([paragraph(text("one\ntwo\nthree"))]);
  });

  it("returns no blocks for empty or blank text", () => {
    expect(parseMessage("")).toEqual([]);
    expect(parseMessage("  \n\n \t")).toEqual([]);
  });

  it("reads bold, italics and both", () => {
    expect(inlines("**bold**")).toEqual([bold(text("bold"))]);
    expect(inlines("*italic* and _italic_")).toEqual([
      italic(text("italic")),
      text(" and "),
      italic(text("italic")),
    ]);
    expect(inlines("***both***")).toEqual([bold(italic(text("both")))]);
    expect(inlines("a*b*c")).toEqual([text("a"), italic(text("b")), text("c")]);
  });

  it("nests bold and italics", () => {
    expect(inlines("**bold _and italic_**")).toEqual([
      bold(text("bold "), italic(text("and italic"))),
    ]);
    expect(inlines("*a **b** c*")).toEqual([italic(text("a "), bold(text("b")), text(" c"))]);
    expect(inlines("*a *b* c*")).toEqual([italic(text("a "), italic(text("b")), text(" c"))]);
  });

  it("leaves markers that do not pair, or would cross, as typed", () => {
    expect(inlines("**open")).toEqual([text("**open")]);
    expect(inlines("2 * 3 * 4")).toEqual([text("2 * 3 * 4")]);
    expect(inlines("**a*")).toEqual([text("**a*")]);
    expect(inlines("****")).toEqual([text("****")]);
    expect(inlines("*a **b* c**")).toEqual([italic(text("a **b")), text(" c**")]);
  });

  it("reads underscores only at the edge of a word", () => {
    expect(inlines("snake_case_name")).toEqual([text("snake_case_name")]);
    expect(inlines("call _this_ now")).toEqual([text("call "), italic(text("this")), text(" now")]);
    expect(inlines("__not bold__")).toEqual([text("__not bold__")]);
  });

  it("lets emphasis cross a line break but not a blank line", () => {
    expect(inlines("*one\ntwo*")).toEqual([italic(text("one\ntwo"))]);
    expect(inlines("*one\n\ntwo*")).toEqual([text("*one\n\ntwo*")]);
  });

  it("reads inline code without reading inside it", () => {
    expect(inlines("run `pnpm **check**` now")).toEqual([
      text("run "),
      code("pnpm **check**"),
      text(" now"),
    ]);
    expect(inlines("`` a ` b ``")).toEqual([code("a ` b")]);
    expect(inlines("`<script>`")).toEqual([code("<script>")]);
    expect(inlines("see ```inline``` here")).toEqual([text("see "), code("inline"), text(" here")]);
  });

  it("leaves unclosed backticks, and backticks across lines, as typed", () => {
    expect(inlines("a `b")).toEqual([text("a `b")]);
    expect(inlines("a `b\nc` d")).toEqual([text("a `b\nc` d")]);
    expect(inlines("`` a `")).toEqual([text("`` a `")]);
  });

  it("reads code blocks without reading inside them", () => {
    expect(parseMessage("```\n**not bold**\n<b>x</b>\n```")).toEqual([
      { kind: "code-block", code: "**not bold**\n<b>x</b>" },
    ]);
    expect(parseMessage("before\n```ts\nconst a = 1;\n```\nafter")).toEqual([
      paragraph(text("before")),
      { kind: "code-block", code: "const a = 1;" },
      paragraph(text("after")),
    ]);
  });

  it("runs an unclosed code block to the end of the text", () => {
    expect(parseMessage("```\nline one\nline two")).toEqual([
      { kind: "code-block", code: "line one\nline two" },
    ]);
  });

  it("drops the blank lines around a code block, and the language word", () => {
    const blocks = parseMessage("text\n\n```javascript\nx\n```\n\nmore");
    expect(blocks).toEqual([
      paragraph(text("text")),
      { kind: "code-block", code: "x" },
      paragraph(text("more")),
    ]);
    expect(JSON.stringify(blocks)).not.toContain("javascript");
  });

  it("reads a line that is not a fence opening as text", () => {
    expect(parseMessage("```js and more")).toEqual([paragraph(text("```js and more"))]);
  });

  it("reads links whose url passes the link rule", () => {
    expect(inlines("[Zeke](https://zeke.example)")).toEqual([
      link("https://zeke.example/", text("Zeke")),
    ]);
    expect(inlines("[mail](mailto:a@zeke.example)")).toEqual([
      link("mailto:a@zeke.example", text("mail")),
    ]);
    expect(inlines("[wiki](https://en.wikipedia.org/wiki/Foo_(bar)) after")).toEqual([
      link("https://en.wikipedia.org/wiki/Foo_(bar)", text("wiki")),
      text(" after"),
    ]);
  });

  it("reads bold, italics and code in a link's label, but not another link", () => {
    expect(inlines("[**b** `c`](https://zeke.example)")).toEqual([
      link("https://zeke.example/", bold(text("b")), text(" "), code("c")),
    ]);
    expect(inlines("[see https://a.example](https://zeke.example)")).toEqual([
      link("https://zeke.example/", text("see https://a.example")),
    ]);
  });

  it("leaves a link with a refused url exactly as typed", () => {
    for (const typed of [
      "[x](javascript:alert(1))",
      "[x](JaVaScRiPt:alert(1))",
      "[x](data:text/html,hi)",
      "[x](file:///etc/passwd)",
      "[x](zeke-desktop://auth/callback#token=abc)",
      "[x](https://google.com@evil.example)",
      "[x](//evil.example)",
      "[x](relative/path)",
    ]) {
      expect(inlines(typed)).toEqual([text(typed)]);
    }
  });

  it("does not read text shaped almost like a link as one", () => {
    expect(inlines("[x]")).toEqual([text("[x]")]);
    expect(inlines("[x] (mailto:a@zeke.example)")).toEqual([text("[x] (mailto:a@zeke.example)")]);
    // A safe URL in them is still a bare URL, shown as typed.
    for (const typed of [
      "[](https://zeke.example)",
      "[x] (https://zeke.example)",
      "[x](https://zeke.example",
      "[x](https://zeke.example/a b)",
      "[a\nb](https://zeke.example)",
    ]) {
      const pieces = allInlines(parseMessage(typed));
      expect(visibleText(pieces)).toBe(typed);
      const links = pieces.filter((piece) => piece.kind === "link");
      expect(links.map((piece) => piece.children)).toEqual(
        links.map((piece) => [text(piece.url.replace(/\/$/, ""))]),
      );
    }
  });

  it("reads an image as a ! followed by a link", () => {
    expect(inlines("![alt](https://evil.example/pixel.png)")).toEqual([
      text("!"),
      link("https://evil.example/pixel.png", text("alt")),
    ]);
  });

  it("turns bare URLs into links, without trailing punctuation", () => {
    expect(inlines("see https://zeke.example/a.")).toEqual([
      text("see "),
      link("https://zeke.example/a", text("https://zeke.example/a")),
      text("."),
    ]);
    expect(inlines("(at http://zeke.example/x)!")).toEqual([
      text("(at "),
      link("http://zeke.example/x", text("http://zeke.example/x")),
      text(")!"),
    ]);
    expect(inlines("https://en.wikipedia.org/wiki/Foo_(bar), ok")).toEqual([
      link(
        "https://en.wikipedia.org/wiki/Foo_(bar)",
        text("https://en.wikipedia.org/wiki/Foo_(bar)"),
      ),
      text(", ok"),
    ]);
    expect(inlines("**https://zeke.example**")).toEqual([
      bold(link("https://zeke.example/", text("https://zeke.example"))),
    ]);
  });

  it("leaves bare text that is not a safe URL as typed", () => {
    for (const typed of [
      "xhttps://zeke.example",
      "https://",
      "https://google.com@evil.example",
      "javascript:alert(1)",
      "www.zeke.example",
    ]) {
      expect(inlines(typed)).toEqual([text(typed)]);
    }
  });

  it("makes punctuation after a backslash plain", () => {
    expect(inlines("\\*not italic\\*")).toEqual([text("*not italic*")]);
    expect(inlines("\\`not code\\`")).toEqual([text("`not code`")]);
    expect(inlines("\\[x](https://zeke.example)")).toEqual([
      text("[x]("),
      link("https://zeke.example/", text("https://zeke.example")),
      text(")"),
    ]);
    expect(inlines("C:\\path\\a")).toEqual([text("C:\\path\\a")]);
  });

  it("leaves HTML, entities, headings, lists and tables as typed", () => {
    for (const typed of [
      "<script>alert(1)</script>",
      '<img src=x onerror="alert(1)">',
      "&lt;b&gt; &amp; &#60;",
      "# heading",
      "- item\n- item",
      "1. first",
      "| a | b |\n|---|---|",
      "> quote",
      "~~strike~~",
    ]) {
      expect(inlines(typed)).toEqual([text(typed)]);
    }
  });

  it(`caps nesting at ${maxEmphasisDepth} markers and leaves deeper ones as typed`, () => {
    const depth = 50;
    const nested = nestedMarkers(depth);
    const blocks = parseMessage(nested);
    // The markers, and the text inside the deepest one.
    expect(depthOf(blocks)).toBe(maxEmphasisDepth + 1);
    expect(
      allInlines(blocks)
        .filter((piece) => piece.kind === "text")
        .map((piece) => piece.text)
        .join(""),
    ).toContain("deep");
  });
});

describe("parseMessage on hostile text", () => {
  // Each must parse in a few milliseconds; the bound is generous for slow CI.
  const hostile: [string, string][] = [
    ["10,000 *", "*".repeat(10_000)],
    ["10,000 _", "_".repeat(10_000)],
    ["10,000 [", "[".repeat(10_000)],
    ["10,000 backticks", "`".repeat(10_000)],
    ["5,000 `` ` ``", "` ".repeat(5_000)],
    ["3,333 **a", "**a".repeat(3_333)],
    ["1,600 nested * and _", nestedMarkers(1_600)],
    ["[ x5000 + ]( x5000", "[".repeat(5_000) + "](".repeat(2_500)],
    ["[a]( x2500", "[a](".repeat(2_500)],
    ["[a](https:// x800", "[a](https://".repeat(800)],
    [
      "backtick runs of rising length",
      Array.from({ length: 140 }, (_, n) => "`".repeat(n)).join("a"),
    ],
    ["https:// x1250", "https://".repeat(1_250)],
    ["10,000 h", "h".repeat(10_000)],
    ["10,000 newlines", "\n".repeat(10_000)],
    ["2,500 fence lines", "```\n".repeat(2_500)],
    ["10,000 backslashes", "\\".repeat(10_000)],
    ["10,000 (", `[a](${"(".repeat(9_990)}`],
    ["mixed", "*_`[](h\\\n".repeat(1_100)],
  ];

  for (const [name, value] of hostile) {
    it(`parses ${name} quickly`, () => {
      expect(value.length).toBeLessThanOrEqual(10_000);
      const started = performance.now();
      parseMessage(value);
      // Far above what a linear parser needs, even on a slow machine; a
      // quadratic one takes much longer on these inputs.
      expect(performance.now() - started).toBeLessThan(1_000);
    });
  }

  it("never throws on seeded random text, keeps every link safe, and loses no plain character", () => {
    const alphabet = [
      "*",
      "**",
      "_",
      "`",
      "``",
      "```",
      "\\",
      "[",
      "]",
      "(",
      ")",
      "!",
      "<",
      ">",
      "&",
      " ",
      "\n",
      "\n\n",
      "a",
      "bc",
      "h",
      "https://zeke.example/",
      "http://a.example",
      "javascript:alert(1)",
      "zeke-desktop://auth",
      "#",
      "-",
      ".",
    ];
    let seed = 12_345;
    /** A small deterministic generator (a linear congruential one), so failures repeat. */
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };

    const problems: string[] = [];
    for (let round = 0; round < 3_000; round += 1) {
      let value = "";
      const length = Math.floor(random() * 40);
      for (let index = 0; index < length; index += 1) {
        value += alphabet[Math.floor(random() * alphabet.length)];
      }

      const blocks = parseMessage(value);
      const leaves: string[] = [];
      for (const block of blocks) {
        if (block.kind === "code-block") {
          leaves.push(block.code);
          continue;
        }
        const pieces = allInlines([block]);
        leaves.push(visibleText(pieces));
        for (const piece of pieces) {
          if (piece.kind === "link" && safeLinkUrl(piece.url) !== piece.url) {
            problems.push(`unsafe link ${piece.url} in ${JSON.stringify(value)}`);
          }
        }
      }

      // Without "]" there are no [label](url) links, whose url is not
      // shown, and without a fence's language word nothing else is hidden:
      // every character that is not Markdown syntax must be shown, in order.
      const hidesNothing = !value.includes("]") && !/^```[A-Za-z0-9_+#.-]+[ \t]*$/m.test(value);
      if (hidesNothing && withoutSyntax(leaves.join("")) !== withoutSyntax(value)) {
        problems.push(`lost characters in ${JSON.stringify(value)}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

const mention = (token: Extract<MessageInline, { kind: "mention" }>["mention"]): MessageInline => ({
  kind: "mention",
  mention: token,
});

describe("mention tokens", () => {
  it("are read as mention pieces, in emphasis and link labels too, but not in code", () => {
    expect(parseMessage("Hi <@u-ada>, **<!channel>** and [<!here>](https://example.com)")).toEqual([
      paragraph(
        text("Hi "),
        mention({ kind: "person", userId: "u-ada" }),
        text(", "),
        bold(mention({ kind: "channel" })),
        text(" and "),
        link("https://example.com/", mention({ kind: "here" })),
      ),
    ]);
    expect(parseMessage("`<@u-ada>`")).toEqual([paragraph(code("<@u-ada>"))]);
  });

  it("leave a < that starts no token as typed, and end a bare URL before one", () => {
    expect(parseMessage("a < b <@ <b>")).toEqual([paragraph(text("a < b <@ <b>"))]);
    expect(parseMessage("https://example.com<@u-ada>")).toEqual([
      paragraph(
        link("https://example.com/", text("https://example.com")),
        mention({ kind: "person", userId: "u-ada" }),
      ),
    ]);
  });
});
