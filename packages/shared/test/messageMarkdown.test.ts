import { safeLinkUrl } from "../src/messageLinks.ts";
import { describe, expect, it } from "vitest";
import {
  blocksWithSpacing,
  countedMentions,
  formattingSpans,
  lineMarker,
  type MessageBlock,
  type MessageInline,
  maxEmphasisDepth,
  parseMessage,
} from "../src/messageMarkdown.ts";

const text = (value: string): MessageInline => ({ kind: "text", text: value });
const code = (value: string): MessageInline => ({ kind: "code", code: value });
const bold = (...children: MessageInline[]): MessageInline => ({ kind: "bold", children });
const italic = (...children: MessageInline[]): MessageInline => ({ kind: "italic", children });
const strike = (...children: MessageInline[]): MessageInline => ({ kind: "strike", children });
const link = (url: string, ...children: MessageInline[]): MessageInline => ({
  kind: "link",
  url,
  children,
});
const paragraph = (...children: MessageInline[]): MessageBlock => ({
  kind: "paragraph",
  children,
});
const quote = (...children: MessageInline[]): MessageBlock => ({ kind: "quote", children });
const bullets = (...items: MessageInline[][]): MessageBlock => ({
  kind: "list",
  ordered: false,
  start: 1,
  items,
});
const numbers = (start: number, ...items: MessageInline[][]): MessageBlock => ({
  kind: "list",
  ordered: true,
  start,
  items,
});

/** The pieces of every block that holds pieces, in reading order. */
function blockPieces(blocks: MessageBlock[]): MessageInline[] {
  return blocks.flatMap((block) => {
    if (block.kind === "code-block") {
      return [];
    }
    return block.kind === "list" ? block.items.flat() : block.children;
  });
}

/** Whether `piece` holds other pieces. */
const hasChildren = (
  piece: MessageInline,
): piece is Extract<MessageInline, { children: MessageInline[] }> => "children" in piece;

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
  const pending: MessageInline[] = blockPieces(blocks).toReversed();
  while (pending.length > 0) {
    const piece = pending.pop()!;
    found.push(piece);
    if (hasChildren(piece)) {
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
  return characters.replace(/[*_~`>\\\s-]/g, "");
}

/** How deeply the pieces nest, without recursion. */
function depthOf(blocks: MessageBlock[]) {
  let deepest = 0;
  const pending: { piece: MessageInline; depth: number }[] = blockPieces(blocks).map((piece) => ({
    piece,
    depth: 1,
  }));
  while (pending.length > 0) {
    const { piece, depth } = pending.pop()!;
    deepest = Math.max(deepest, depth);
    if (hasChildren(piece)) {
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

  it("reads *bold*, **bold** and ***bold*** as bold, and _italic_ as italics", () => {
    expect(inlines("*bold* and _italic_")).toEqual([
      bold(text("bold")),
      text(" and "),
      italic(text("italic")),
    ]);
    expect(inlines("**bold**")).toEqual([bold(text("bold"))]);
    expect(inlines("***bold***")).toEqual([bold(text("bold"))]);
  });

  it("reads * only at the edge of a word, as _ and ~", () => {
    expect(inlines("2*3*4")).toEqual([text("2*3*4")]);
    expect(inlines("a*b*c")).toEqual([text("a*b*c")]);
    expect(inlines("un**believ**able")).toEqual([text("un**believ**able")]);
  });

  it("nests bold and italics, in either order", () => {
    expect(inlines("*_both_*")).toEqual([bold(italic(text("both")))]);
    expect(inlines("_*both*_")).toEqual([italic(bold(text("both")))]);
    expect(inlines("*bold _and italic_*")).toEqual([
      bold(text("bold "), italic(text("and italic"))),
    ]);
    expect(inlines("_a *b* c_")).toEqual([italic(text("a "), bold(text("b")), text(" c"))]);
    expect(inlines("*a *b* c*")).toEqual([bold(text("a "), bold(text("b")), text(" c"))]);
  });

  it("leaves markers that do not pair, or would cross, as typed", () => {
    expect(inlines("**open")).toEqual([text("**open")]);
    expect(inlines("2 * 3 * 4")).toEqual([text("2 * 3 * 4")]);
    expect(inlines("**a*")).toEqual([text("**a*")]);
    expect(inlines("****")).toEqual([text("****")]);
    expect(inlines("*a **b* c**")).toEqual([bold(text("a **b")), text(" c**")]);
  });

  it("reads underscores only at the edge of a word", () => {
    expect(inlines("snake_case_name")).toEqual([text("snake_case_name")]);
    expect(inlines("call _this_ now")).toEqual([text("call "), italic(text("this")), text(" now")]);
    expect(inlines("__not bold__")).toEqual([text("__not bold__")]);
  });

  it("lets emphasis cross a line break but not a blank line", () => {
    expect(inlines("*one\ntwo*")).toEqual([bold(text("one\ntwo"))]);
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

  it("leaves HTML, entities, headings, tables and almost-lists as typed", () => {
    for (const typed of [
      "<script>alert(1)</script>",
      '<img src=x onerror="alert(1)">',
      "&lt;b&gt; &amp; &#60;",
      "# heading",
      "| a | b |\n|---|---|",
      "-item",
      "  - indented",
      "* star",
      "1.first",
      "1) first",
      "1234567890. too long a number",
      ">quote",
      ">> nested",
      "-> arrow",
    ]) {
      expect(inlines(typed)).toEqual([text(typed)]);
    }
  });

  it("reads strikethrough with one or two tildes, at the edge of a word", () => {
    expect(inlines("~gone~ and ~~gone~~")).toEqual([
      strike(text("gone")),
      text(" and "),
      strike(text("gone")),
    ]);
    expect(inlines("a~b~c")).toEqual([text("a~b~c")]);
    expect(inlines("~5 to ~10")).toEqual([text("~5 to ~10")]);
    expect(inlines("~~~three~~~")).toEqual([text("~~~three~~~")]);
    expect(inlines("~a~~")).toEqual([text("~a~~")]);
    expect(inlines("~**b** _i_~")).toEqual([strike(bold(text("b")), text(" "), italic(text("i")))]);
    expect(inlines("https://zeke.example/~ada~")).toEqual([
      link("https://zeke.example/~ada", text("https://zeke.example/~ada")),
      text("~"),
    ]);
  });

  it("reads quotes, one line at a time, and leaves out their marker", () => {
    expect(parseMessage("> one\n> **two**\n>\n> three")).toEqual([
      quote(text("one\n"), bold(text("two")), text("\n\nthree")),
    ]);
    expect(parseMessage("before\n> quoted\nafter")).toEqual([
      paragraph(text("before")),
      quote(text("quoted")),
      paragraph(text("after")),
    ]);
    expect(parseMessage("> *one\n> two*")).toEqual([quote(text("*one\ntwo*"))]);
    expect(parseMessage(">  two spaces")).toEqual([quote(text(" two spaces"))]);
  });

  it("reads bulleted and numbered lists, numbered from the first item", () => {
    expect(parseMessage("- one\n- **two**\n- ")).toEqual([
      bullets([text("one")], [bold(text("two"))], []),
    ]);
    expect(parseMessage("1. one\n2. two")).toEqual([numbers(1, [text("one")], [text("two")])]);
    expect(parseMessage("3. three\n3. four")).toEqual([
      numbers(3, [text("three")], [text("four")]),
    ]);
    expect(parseMessage("- a\n1. b\n> c\n- d")).toEqual([
      bullets([text("a")]),
      numbers(1, [text("b")]),
      quote(text("c")),
      bullets([text("d")]),
    ]);
  });

  it("drops the blank lines around quotes and lists, and keeps the rest as paragraphs", () => {
    expect(parseMessage("intro\n\n- a\n- b\n\n\noutro\n\nend")).toEqual([
      paragraph(text("intro")),
      bullets([text("a")], [text("b")]),
      paragraph(text("outro\n\nend")),
    ]);
    expect(parseMessage("- a\n\n- b")).toEqual([bullets([text("a")]), bullets([text("b")])]);
    expect(parseMessage("- a\n```\n- not a list\n```\n> q")).toEqual([
      bullets([text("a")]),
      { kind: "code-block", code: "- not a list" },
      quote(text("q")),
    ]);
  });

  it("leaves a line after a backslash a line of text", () => {
    expect(parseMessage("\\- not a list\n\\> not a quote\n1\\. not a list")).toEqual([
      paragraph(text("- not a list\n> not a quote\n1. not a list")),
    ]);
  });

  it("reads links, code and HTML-looking text in quotes and lists as anywhere else", () => {
    expect(parseMessage("- [x](javascript:alert(1))\n- <b>hi</b>\n- `**a**`")).toEqual([
      bullets([text("[x](javascript:alert(1))")], [text("<b>hi</b>")], [code("**a**")]),
    ]);
    expect(parseMessage("> [Google](https://evil.example)")).toEqual([
      quote(link("https://evil.example/", text("Google"))),
    ]);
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
    ["10,000 ~", "~".repeat(10_000)],
    ["3,333 ~a ", "~a ".repeat(3_333)],
    ["2,500 list lines", "- a\n".repeat(2_500)],
    ["2,000 numbered lines", "1. a\n".repeat(2_000)],
    ["3,333 quote lines", "> \n".repeat(3_333)],
    ["alternating blocks", "- a\n> b\n1. c\nd\n".repeat(660)],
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
      "~",
      "~~",
      "> ",
      "- ",
      "1. ",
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
        // A numbered item's number is not one of the pieces.
        if (block.kind === "list" && block.ordered) {
          leaves.push(`${block.start}.`);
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
      const hidesNothing =
        !value.includes("]") &&
        !/^```[A-Za-z0-9_+#.-]+[ \t]*$/m.test(value) &&
        !/^\d+\. /m.test(value);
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

  it("end a bare URL before a backslash that escapes punctuation, so the escape holds", () => {
    expect(countedMentions("https://example.com/a\\<!channel>")).toEqual([]);
    expect(countedMentions("https://example.com/a\\<@u-ada>")).toEqual([]);
    expect(parseMessage("https://example.com/a\\<!here>")).toEqual([
      paragraph(link("https://example.com/a", text("https://example.com/a")), text("<!here>")),
    ]);
    // A backslash before a letter is no escape: the URL is refused as before.
    expect(parseMessage("https://example.com/a\\b")).toEqual([
      paragraph(text("https://example.com/a\\b")),
    ]);
  });

  it("count a token after an escaped backtick that once belonged to a bare URL", () => {
    // Before the URL ended at the backslash, its last character was the
    // backtick, which paired with the one after the token as code; now
    // the backtick is escaped and opens nothing, so the token counts.
    expect(
      countedMentions("https://example.com/a\\`<!here>`").map((counted) => counted.token),
    ).toEqual([{ kind: "here" }]);
  });
});

/** Each span of `value` as its kind and the text of its markers and content. */
const spansOf = (value: string) =>
  formattingSpans(value)
    .map((span) => ({
      kind: span.kind,
      open: value.slice(span.openStart, span.contentStart),
      content: value.slice(span.contentStart, span.contentEnd),
      close: value.slice(span.contentEnd, span.closeEnd),
    }))
    .toSorted((a, b) => a.kind.localeCompare(b.kind));

describe("formattingSpans", () => {
  it("says where each inline format's markers and content are", () => {
    expect(spansOf("**b** _i_ ~s~ `c` [l](https://zeke.example)")).toEqual([
      { kind: "bold", open: "**", content: "b", close: "**" },
      { kind: "code", open: "`", content: "c", close: "`" },
      { kind: "italic", open: "_", content: "i", close: "_" },
      { kind: "link", open: "[", content: "l", close: "](https://zeke.example)" },
      { kind: "strike", open: "~", content: "s", close: "~" },
    ]);
  });

  it("says where nested bold and italics are, and reads ***x*** as bold", () => {
    expect(spansOf("*_x_*")).toEqual([
      { kind: "bold", open: "*", content: "_x_", close: "*" },
      { kind: "italic", open: "_", content: "x", close: "_" },
    ]);
    expect(spansOf("***x***")).toEqual([{ kind: "bold", open: "***", content: "x", close: "***" }]);
  });

  it("says where code blocks, quotes and lists are", () => {
    expect(spansOf("```js\na\nb\n```\n> q\n> r\n- x\n1. y")).toEqual([
      { kind: "bulleted-list", open: "", content: "- x", close: "" },
      { kind: "code-block", open: "```js\n", content: "a\nb", close: "\n```" },
      { kind: "numbered-list", open: "", content: "1. y", close: "" },
      { kind: "quote", open: "", content: "> q\n> r", close: "" },
    ]);
    expect(spansOf("```\nopen")).toEqual([
      { kind: "code-block", open: "```\n", content: "open", close: "" },
    ]);
  });

  it("has no span for what stays plain: unpaired markers, refused links, bare URLs, deep nesting", () => {
    expect(spansOf("**a [x](javascript:a) https://zeke.example ~5")).toEqual([]);
    const deep = formattingSpans(nestedMarkers(50));
    expect(deep).toHaveLength(maxEmphasisDepth);
  });
});

describe("lineMarker", () => {
  it("reads a line's quote or list marker as the blocks do", () => {
    expect(lineMarker("> q")).toEqual({ kind: "quote", length: 2 });
    expect(lineMarker(">")).toEqual({ kind: "quote", length: 1 });
    expect(lineMarker("- a")).toEqual({ kind: "bullet", length: 2 });
    expect(lineMarker("12. a")).toEqual({ kind: "number", length: 4, number: 12 });
    for (const line of [">q", " - a", "1) a", "* a", "plain"]) {
      expect(lineMarker(line)).toBeUndefined();
    }
  });
});

describe("blocksWithSpacing", () => {
  it("says which blocks come after a blank line", () => {
    expect(
      blocksWithSpacing("one\n- a\n\n- b\n\n\n```\nx\n```\nlast").map(
        (entry) => entry.afterBlankLine,
      ),
    ).toEqual([false, false, true, true, false]);
  });
});

const domain = (url: string, typed: string): MessageInline => ({
  kind: "link",
  url,
  children: [text(typed)],
  bare: "domain",
});

/** Spans or mentions in the order of where they start. */
const byPlace = <T extends { readonly start?: number; readonly openStart?: number }>(
  list: ReadonlyArray<T>,
) => list.toSorted((a, b) => (a.start ?? a.openStart ?? 0) - (b.start ?? b.openStart ?? 0));

/** The url `safeLinkUrl` makes of `typed`, which must pass. */
const safeUrl = (typed: string) => safeLinkUrl(typed)!;

describe("bare domains", () => {
  it("become links to https://, without a sentence's punctuation", () => {
    expect(inlines("see zeke.so.")).toEqual([
      text("see "),
      domain("https://zeke.so/", "zeke.so"),
      text("."),
    ]);
    expect(inlines("(see example.com)")).toEqual([
      text("(see "),
      domain("https://example.com/", "example.com"),
      text(")"),
    ]);
    expect(inlines("www.zeke.so, example.com.au!")).toEqual([
      domain("https://www.zeke.so/", "www.zeke.so"),
      text(", "),
      domain("https://example.com.au/", "example.com.au"),
      text("!"),
    ]);
    expect(inlines("ZEKE.SO")).toEqual([domain("https://zeke.so/", "ZEKE.SO")]);
    expect(inlines("xn--p1ai.xn--p1ai")).toEqual([
      domain("https://xn--p1ai.xn--p1ai/", "xn--p1ai.xn--p1ai"),
    ]);
  });

  it("take a path, a query and a fragment, ending as a bare URL ends", () => {
    expect(inlines("docs.zeke.so/billing?x=1#y.")).toEqual([
      domain("https://docs.zeke.so/billing?x=1#y", "docs.zeke.so/billing?x=1#y"),
      text("."),
    ]);
    expect(inlines("(zeke.so/a)")).toEqual([
      text("("),
      domain("https://zeke.so/a", "zeke.so/a"),
      text(")"),
    ]);
    expect(inlines("zeke.so/wiki/Foo_(bar)")).toEqual([
      domain("https://zeke.so/wiki/Foo_(bar)", "zeke.so/wiki/Foo_(bar)"),
    ]);
    expect(inlines("zeke.so/\\<@u-ada>")).toEqual([
      domain("https://zeke.so/", "zeke.so/"),
      text("<@u-ada>"),
    ]);
  });

  it("open what the link rule accepts, as https", () => {
    for (const typed of ["zeke.so", "docs.zeke.so/billing", "example.com/a?b=c#d"]) {
      const [piece] = inlines(typed);
      const url = piece?.kind === "link" ? piece.url : "";
      expect(url.startsWith("https://")).toBe(true);
      expect(safeLinkUrl(url)).toBe(url);
      expect(safeLinkUrl(`https://${typed}`)).toBe(url);
    }
  });

  it("stay text when they read as a file name, a version or an abbreviation", () => {
    for (const typed of [
      "notes.md",
      "README.md",
      "build.zip",
      "clip.mov",
      "main.py",
      "run.sh",
      "lib.rs",
      "tool.pl",
      "archive.tar.gz",
      "Node.js",
      "Mr.Smith",
      "v1.2.3",
      "1.2.3.4",
      "e.g. this",
      "i.e.",
      "zeke.example",
      "zeke",
      "zeke.",
      ".so",
      "zeke..so",
      "-zeke.so-",
      "zeke.so-",
    ]) {
      expect(inlines(typed)).toEqual([text(typed)]);
    }
  });

  it("are never read in code, in an email address, in a path or in another URL", () => {
    expect(inlines("`zeke.so`")).toEqual([code("zeke.so")]);
    expect(parseMessage("```\nzeke.so\n```")).toEqual([{ kind: "code-block", code: "zeke.so" }]);
    for (const typed of [
      "ann@zeke.so",
      "ann.lee@zeke.so",
      "zeke.so@ann",
      "/var/zeke.so",
      "src/zeke.so",
      "C:\\dir\\zeke.so",
      "~/zeke.so",
      "my_lib.so",
      "zeke.so_old",
      "zeke.so:8080",
      "zeke.so:8080/a",
      "café.zeke.so",
      "zeke.soé",
      "zeke\\.so",
    ]) {
      expect(visibleText(allInlines(parseMessage(typed)))).toBe(typed.replace("\\.", "."));
      expect(allInlines(parseMessage(typed)).some((piece) => piece.kind === "link")).toBe(false);
    }
    expect(inlines("https://a.com/zeke.so")).toEqual([
      link("https://a.com/zeke.so", text("https://a.com/zeke.so")),
    ]);
    expect(inlines("[zeke.so](https://a.com)")).toEqual([link("https://a.com/", text("zeke.so"))]);
  });

  it("sit in emphasis and beside mentions", () => {
    expect(inlines("_zeke.so_ *example.com* ~zeke.so~")).toEqual([
      italic(domain("https://zeke.so/", "zeke.so")),
      text(" "),
      bold(domain("https://example.com/", "example.com")),
      text(" "),
      strike(domain("https://zeke.so/", "zeke.so")),
    ]);
    expect(inlines("zeke.so<@u-ada> zeke.so: <!here>")).toEqual([
      domain("https://zeke.so/", "zeke.so"),
      mention({ kind: "person", userId: "u-ada" }),
      text(" "),
      domain("https://zeke.so/", "zeke.so"),
      text(": "),
      mention({ kind: "here" }),
    ]);
  });

  it("leave a sentence's closing brackets, quotes and ellipsis out, domains and URLs alike", () => {
    for (const [before, after] of [
      ["[", "]"],
      ["{", "}"],
      ["\u201C", "\u201D"],
      ["\u2018", "\u2019"],
      ["\u00AB", "\u00BB"],
      ["\u300C", "\u300D"],
      ["", "\u2026"],
      ["", "\u3002"],
      ["(", ")."],
      ["[", "]\u201D"],
    ] as const) {
      for (const typed of ["zeke.so/docs", "https://zeke.so/docs"]) {
        const url = "https://zeke.so/docs";
        const linked = typed === url ? link(url, text(typed)) : domain(url, typed);
        expect(inlines(`${before}${typed}${after}`)).toEqual([
          ...(before === "" ? [] : [text(before)]),
          linked,
          text(after),
        ]);
      }
    }
    expect(inlines("[zeke.so]")).toEqual([
      text("["),
      domain("https://zeke.so/", "zeke.so"),
      text("]"),
    ]);
  });

  it("keep brackets they hold balanced, and those inside them", () => {
    expect(inlines("zeke.so/a[1]")).toEqual([
      domain(safeUrl("https://zeke.so/a[1]"), "zeke.so/a[1]"),
    ]);
    expect(inlines("[zeke.so/a[1]]")).toEqual([
      text("["),
      domain(safeUrl("https://zeke.so/a[1]"), "zeke.so/a[1]"),
      text("]"),
    ]);
    expect(inlines("zeke.so/{x}")).toEqual([domain(safeUrl("https://zeke.so/{x}"), "zeke.so/{x}")]);
    expect(inlines("https://zeke.so/a[1]]")).toEqual([
      link(safeUrl("https://zeke.so/a[1]"), text("https://zeke.so/a[1]")),
      text("]"),
    ]);
    expect(inlines("zeke.so/don\u2019t")).toEqual([
      domain(safeUrl("https://zeke.so/don\u2019t"), "zeke.so/don\u2019t"),
    ]);
  });

  it("never link a letter a combining mark completes, before or after", () => {
    for (const typed of [
      "zeke.so\u0301",
      "zeke.so\u0301 more",
      "e\u0301zeke.so",
      "e\u0301https://zeke.so",
      "zeke.so_\u0301",
    ]) {
      expect(allInlines(parseMessage(typed)).some((piece) => piece.kind === "link")).toBe(false);
      expect(visibleText(allInlines(parseMessage(typed)))).toBe(typed);
    }
    // Emphasis reads as before: a mark does not count as a word's letter there.
    expect(formattingSpans("*a\u0301*")).toEqual(
      formattingSpans("*a*").map((span) => ({
        ...span,
        contentEnd: span.contentEnd + 1,
        closeEnd: span.closeEnd + 1,
      })),
    );
  });

  it("are never read in an email address with formatting markers between", () => {
    for (const typed of [
      "a@**zeke.so**",
      "user@_example.com_",
      "ann@~zeke.so~",
      "ann@*_zeke.so_*",
      "a**zeke.so**",
      "my__zeke.so",
    ]) {
      expect(allInlines(parseMessage(typed)).some((piece) => piece.kind === "link")).toBe(false);
    }
    expect(inlines("docs/_x.so_")).toEqual([
      text("docs/"),
      italic(domain("https://x.so/", "x.so")),
    ]);
    expect(inlines("**zeke.so**, (_example.com_)")).toEqual([
      bold(domain("https://zeke.so/", "zeke.so")),
      text(", ("),
      italic(domain("https://example.com/", "example.com")),
      text(")"),
    ]);
  });

  it("change no mention and no formatting span", () => {
    // The same text with every `.` a `,` holds no bare domain, and every
    // other character in the same place.
    const alphabet = [
      "zeke.so",
      "example.com",
      "notes.md",
      "a",
      ".",
      " ",
      "*",
      "_",
      "~",
      "`",
      "\\",
      "<@u-ada>",
      "<!here>",
      "[x](https://zeke.example)",
      "https://zeke.example",
      "@",
      "-",
      "\n",
      "> ",
      "(",
      ")",
      "[",
      "]",
      "{",
      "}",
      "\u201D",
      "\u2026",
      "\u0301",
    ];
    // Paths too, with what they may end with, but no `[`, `(` or emphasis
    // marker: a path takes a link's start (the test after this one) and a
    // marker inside it, as a bare URL does.
    const pathAlphabet = [
      "zeke.so/x",
      "https://zeke.so/x",
      "zeke.so",
      "a",
      ".",
      " ",
      "`",
      "\\",
      "<@u-ada>",
      "<!here>",
      "@",
      "]",
      ")",
      "{",
      "}",
      "\u201D",
      "\u2019",
      "\u2026",
      "\u3002",
      "\u0301",
      "\n",
    ];
    let seed = 4_242;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const problems: string[] = [];
    for (let round = 0; round < 4_000; round += 1) {
      const letters = round % 2 === 0 ? alphabet : pathAlphabet;
      let value = "";
      const length = Math.floor(random() * 30);
      for (let index = 0; index < length; index += 1) {
        value += letters[Math.floor(random() * letters.length)];
      }
      const withoutDomains = value.replaceAll(".", ",");
      if (
        JSON.stringify(countedMentions(value)) !== JSON.stringify(countedMentions(withoutDomains))
      ) {
        problems.push(`mentions differ in ${JSON.stringify(value)}`);
      }
      if (
        JSON.stringify(byPlace(formattingSpans(value))) !==
        JSON.stringify(byPlace(formattingSpans(withoutDomains)))
      ) {
        problems.push(`spans differ in ${JSON.stringify(value)}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("swallow the start of a refused link in their path, as a bare URL does", () => {
    // Crafted text only: the path takes the `[`, so what the refused link
    // hid or held reads differently, for the server and the window alike.
    expect(countedMentions("zeke.so/[<!here>](javascript:x)")).toHaveLength(1);
    expect(countedMentions("zeke,so/[<!here>](javascript:x)")).toHaveLength(0);
    expect(countedMentions("zeke.so/[`](javascript:x) <!here> `")).toHaveLength(0);
    expect(countedMentions("zeke,so/[`](javascript:x) <!here> `")).toHaveLength(1);
  });

  it("parse hostile text full of dots and labels quickly", () => {
    for (const value of [
      "a.".repeat(5_000),
      "a.so ".repeat(2_000),
      "-a".repeat(5_000),
      "a.b".repeat(3_333),
      "zeke.so/(".repeat(1_111),
      "zeke.so@".repeat(1_250),
      "_a.so".repeat(2_000),
      `${"a".repeat(9_990)}.so`,
    ]) {
      expect(value.length).toBeLessThanOrEqual(10_000);
      const started = performance.now();
      parseMessage(value);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });
});
