import { parseMessage } from "@zeke/shared/messageMarkdown";
import { safeLinkUrl } from "@zeke/shared/messageLinks";
import type { MessageInline } from "@zeke/shared/messageMarkdown";
import { describe, expect, it } from "vitest";
import { toSentText } from "../src/renderer/lib/mentions.ts";
import {
  activeFormats,
  applyFormat,
  canInsertLink,
  continuedList,
  isInCodeBlock,
  insertedPairOf,
  leftEmptyPair,
  type Format,
  insertLink,
  insertText,
  linkAddressAt,
  linkAddressFrom,
  removeLink,
  replacementOf,
  type TextSelection,
} from "../src/renderer/lib/textFormatting.ts";

/**
 * A text with its selection written in it: `[` and `]` around the
 * selection, or `|` for a caret. Neither may appear otherwise.
 */
function marked(value: string): TextSelection {
  const caret = value.indexOf("|");
  if (caret !== -1) {
    return { text: value.replace("|", ""), selectionStart: caret, selectionEnd: caret };
  }
  const start = value.indexOf("[");
  const end = value.indexOf("]") - 1;
  return {
    text: value.replace("[", "").replace("]", ""),
    selectionStart: start,
    selectionEnd: end,
  };
}

/** `selection` written as {@link marked} reads it. */
function written(selection: TextSelection): string {
  const { text, selectionStart, selectionEnd } = selection;
  if (selectionStart === selectionEnd) {
    return `${text.slice(0, selectionStart)}|${text.slice(selectionStart)}`;
  }
  return `${text.slice(0, selectionStart)}[${text.slice(selectionStart, selectionEnd)}]${text.slice(selectionEnd)}`;
}

const formatted = (before: string, format: Format) => written(applyFormat(marked(before), format));

describe("inline formats", () => {
  it("wraps the selection, or puts empty markers at the caret", () => {
    expect(formatted("say [hi] now", "bold")).toBe("say [*hi*] now");
    expect(formatted("say [hi] now", "italic")).toBe("say [_hi_] now");
    expect(formatted("say [hi] now", "strike")).toBe("say [~hi~] now");
    expect(formatted("say [hi] now", "code")).toBe("say [`hi`] now");
    expect(formatted("say |", "bold")).toBe("say *|*");
    expect(formatted("say |", "code")).toBe("say `|`");
  });

  it("takes away empty markers it just added", () => {
    expect(formatted("say *|*", "bold")).toBe("say |");
    expect(formatted("say _|_", "italic")).toBe("say |");
    expect(formatted("say ~|~", "strike")).toBe("say |");
  });

  it("keeps the spaces at a selection's edges outside the markers", () => {
    expect(formatted("say[ hi ]now", "bold")).toBe("say[ *hi* ]now");
  });

  it("widens bold, italics and strikethrough inside a word to the whole word", () => {
    expect(formatted("un[believ]able", "bold")).toBe("[*unbelievable*]");
    expect(formatted("un[believ]able", "italic")).toBe("[_unbelievable_]");
    expect(formatted("wo|rd", "italic")).toBe("[_word_]");
    // A caret touching a word takes it: markers against a word are never read.
    expect(formatted("word| next", "bold")).toBe("[*word*] next");
    expect(formatted("say |", "italic")).toBe("say _|_");
    // Code is read anywhere, so it keeps the selection.
    expect(formatted("un[believ]able", "code")).toBe("un[`believ`]able");
  });

  it("wraps each line of a selection that spans lines, and skips blank ones", () => {
    expect(formatted("[one\n\ntwo]", "bold")).toBe("[*one*\n\n*two*]");
  });

  it("uses a longer run of backticks for code that holds backticks", () => {
    expect(formatted("[a `b` c]", "code")).toBe("[``a `b` c``]");
    expect(formatted("[`b` x]", "code")).toBe("[`` `b` x``]");
  });

  it("turns a format off when the selection is inside it, or is it with its markers", () => {
    expect(formatted("say *h|i* now", "bold")).toBe("say h|i now");
    expect(formatted("say **[hi]** now", "bold")).toBe("say [hi] now");
    expect(formatted("say [*hi*] now", "bold")).toBe("say [hi] now");
    expect(formatted("say _[hi]_ now", "italic")).toBe("say [hi] now");
    expect(formatted("say _hi|_ now", "italic")).toBe("say hi| now");
    expect(formatted("~~[gone]~~", "strike")).toBe("[gone]");
    expect(formatted("run `[ls]`", "code")).toBe("run [ls]");
  });

  it("nests bold and italics in either order, and takes them off in either order", () => {
    // Bold, then italics on the same selection.
    const bold = applyFormat(marked("say [hi] now"), "bold");
    const both = applyFormat(bold, "italic");
    expect(written(both)).toBe("say [_*hi*_] now");
    expect(written(applyFormat(both, "italic"))).toBe("say [*hi*] now");
    expect(written(applyFormat(both, "bold"))).toBe("say [_hi_] now");
    // Italics, then bold.
    const italic = applyFormat(marked("say [hi] now"), "italic");
    const other = applyFormat(italic, "bold");
    expect(written(other)).toBe("say [*_hi_*] now");
    expect(written(applyFormat(other, "bold"))).toBe("say [_hi_] now");
    expect(written(applyFormat(other, "italic"))).toBe("say [*hi*] now");
  });

  it("adds a format inside another one", () => {
    expect(formatted("*bold [and] more*", "italic")).toBe("*bold [_and_] more*");
    expect(formatted("_it [and] more_", "bold")).toBe("_it [*and*] more_");
  });
});

describe("line formats", () => {
  it("prefixes the caret's line, keeping the caret in its text", () => {
    expect(formatted("one\ntw|o\nthree", "quote")).toBe("one\n> tw|o\nthree");
    expect(formatted("tw|o", "bulleted-list")).toBe("- tw|o");
    expect(formatted("|", "numbered-list")).toBe("1. |");
  });

  it("numbers every line a selection touches, and skips blank ones", () => {
    expect(formatted("[one\ntwo\n\nthree]", "numbered-list")).toBe("[1. one\n2. two\n\n3. three]");
    expect(formatted("o[ne\ntw]o", "bulleted-list")).toBe("[- one\n- two]");
  });

  it("does not touch the line a selection ends at the start of", () => {
    expect(formatted("[one\n]two", "quote")).toBe("[> one]\ntwo");
  });

  it("replaces another line format", () => {
    expect(formatted("[- one\n- two]", "numbered-list")).toBe("[1. one\n2. two]");
    expect(formatted("> quo|ted", "bulleted-list")).toBe("- quo|ted");
  });

  it("takes the prefix away when every line has it", () => {
    expect(formatted("[1. one\n2. two]", "numbered-list")).toBe("[one\ntwo]");
    expect(formatted("> quo|ted", "quote")).toBe("quo|ted");
    expect(formatted(">|", "quote")).toBe("|");
  });
});

describe("code blocks", () => {
  it("puts fences on lines of their own around the selection", () => {
    expect(formatted("[a\nb]", "code-block")).toBe("```\n[a\nb]\n```");
    // Whole lines, so nothing but the two fence lines is added.
    expect(formatted("see [this] here", "code-block")).toBe("```\nsee [this] here\n```");
    expect(formatted("one\ntw|o", "code-block")).toBe("one\n```\ntw|o\n```");
    expect(formatted("|", "code-block")).toBe("```\n|\n```");
  });

  it("takes the fences away inside a code block", () => {
    expect(formatted("before\n```\nco|de\n```\nafter", "code-block")).toBe("before\nco|de\nafter");
    expect(formatted("```\nunclosed|", "code-block")).toBe("unclosed|");
  });

  it("counts a caret on a fence line as inside the block", () => {
    expect(formatted("a\n``|`\nx\n```", "code-block")).toBe("a\n|x");
    expect(formatted("```\nx\n``|`", "code-block")).toBe("x|");
    expect(activeFormats(marked("```js|\nx\n```")).has("code-block")).toBe(true);
  });

  it("gives the text back when turned on and off", () => {
    for (const value of ["see [this] here", "[a\nb]", "one\ntw|o", "|", "x\n[\n]y", "> [q]"]) {
      const on = applyFormat(marked(value), "code-block");
      expect(applyFormat(on, "code-block").text).toBe(marked(value).text);
    }
  });
});

const activeAt = (value: string) => [...activeFormats(marked(value))].toSorted();

describe("activeFormats", () => {
  it("names every format of the parser that holds the selection", () => {
    expect(activeAt("**bo|ld**")).toEqual(["bold"]);
    expect(activeAt("**_b|i_**")).toEqual(["bold", "italic"]);
    expect(activeAt("~[gone]~")).toEqual(["strike"]);
    expect(activeAt("`co|de`")).toEqual(["code"]);
    expect(activeAt("[la|bel](https://zeke.example)")).toEqual(["link"]);
    expect(activeAt("> - quo|ted")).toEqual(["quote"]);
    expect(activeAt("- it|em")).toEqual(["bulleted-list"]);
    expect(activeAt("1. it|em")).toEqual(["numbered-list"]);
    expect(activeAt("```\nco|de\n```")).toEqual(["code-block"]);
  });

  it("names nothing where the parser reads nothing", () => {
    expect(activeAt("plain| text")).toEqual([]);
    expect(activeAt("snake_ca|se_name")).toEqual([]);
    expect(activeAt("**not| closed")).toEqual([]);
    expect(activeAt("```\n**not| bold**\n```")).toEqual(["code-block"]);
    expect(activeAt("[x](javascript:al|ert(1))")).toEqual([]);
    expect(activeAt("**bold** a|fter")).toEqual([]);
  });
});

describe("links", () => {
  it("makes the selection the label, or the address when nothing is selected", () => {
    expect(written(insertLink(marked("see [docs] now"), "https://zeke.example"))).toBe(
      "see [docs](https://zeke.example)| now",
    );
    expect(written(insertLink(marked("see |"), "https://zeke.example"))).toBe(
      "see [https://zeke.example](https://zeke.example)|",
    );
  });

  it("puts the link after a selection that cannot be a label", () => {
    const value = { text: "a\nb", selectionStart: 0, selectionEnd: 3 };
    expect(insertLink(value, "https://z.example").text).toBe(
      "a\nb [https://z.example](https://z.example)",
    );
  });

  it("changes the address of the link at the caret, and takes a link away keeping its label", () => {
    const inLink = marked("go [he|re](https://old.example) now");
    expect(linkAddressAt(inLink)).toBe("https://old.example");
    expect(insertLink(inLink, "https://new.example").text).toBe(
      "go [here](https://new.example) now",
    );
    expect(written(removeLink(inLink))).toBe("go he|re now");
    expect(linkAddressAt(marked("plain|"))).toBeUndefined();
  });

  it("accepts only an address the link rule accepts, adding https:// when no scheme is written", () => {
    expect(linkAddressFrom("  zeke.so/docs ")).toBe("https://zeke.so/docs");
    expect(linkAddressFrom("https://zeke.so")).toBe("https://zeke.so");
    expect(linkAddressFrom("mailto:ada@zeke.so")).toBe("mailto:ada@zeke.so");
    expect(linkAddressFrom("javascript:alert(1)")).toBeUndefined();
    expect(linkAddressFrom("https://google.com@evil.example")).toBeUndefined();
    expect(linkAddressFrom("")).toBeUndefined();
  });
});

describe("insertText and replacementOf", () => {
  it("inserts an emoji at the caret, or over the selection", () => {
    expect(written(insertText(marked("hi |there"), "👋"))).toBe("hi 👋|there");
    expect(written(insertText(marked("hi [you]"), "👋"))).toBe("hi 👋|");
  });

  it("finds the one stretch that changed", () => {
    expect(replacementOf("say hi now", "say **hi** now")).toEqual({
      start: 4,
      end: 6,
      inserted: "**hi**",
    });
    expect(replacementOf("aaa", "aaaa")).toEqual({ start: 3, end: 3, inserted: "a" });
    expect(replacementOf("> one", "one")).toEqual({ start: 0, end: 2, inserted: "" });
    expect(replacementOf("same", "same")).toEqual({ start: 4, end: 4, inserted: "" });
  });
});

describe("pressing an inline format twice", () => {
  const formats = ["bold", "italic", "strike", "code"] as const;
  const awkward = [
    "[a\nb]",
    "[hi\n]there",
    "[ hi ]",
    "say [ two words ] now",
    "[- a\n- b]",
    "[> quoted\n> lines]",
    "[1. one\n\n2. two]",
    "- [a]",
    "un[believ]able",
    "ab|c",
    "say |",
    "x [y] z",
    "*[bold]*",
    "_[it]_",
  ];

  it("gives the text back, for every format and awkward selection", () => {
    for (const format of formats) {
      for (const value of awkward) {
        const once = applyFormat(marked(value), format);
        const twice = applyFormat(once, format);
        expect(twice.text).toBe(marked(value).text);
      }
    }
  });

  it("wraps list and quote lines after their marker, so the list stays a list", () => {
    expect(formatted("[- a\n- b]", "bold")).toBe("[- *a*\n- *b*]");
    expect(formatted("[> q]", "strike")).toBe("[> ~q~]");
    expect(formatted("[1. one]", "italic")).toBe("[1. _one_]");
    expect(parseMessage("- *a*\n- *b*")[0]?.kind).toBe("list");
  });

  it("strikes a whole word rather than writing markers the parser would not read", () => {
    expect(formatted("a[b]c", "strike")).toBe("[~abc~]");
    expect(formatted("wo|rd here", "strike")).toBe("[~word~] here");
    const struck = applyFormat(marked("a[b]c"), "strike");
    expect([...activeFormats(struck)]).toEqual(["strike"]);
  });
});

describe("formatting a picked name", () => {
  const ann = { userId: "u-ann", name: "Ann" };

  it("keeps the mention through bold, italics and strikethrough, and drops it in code on purpose", () => {
    for (const format of ["bold", "italic", "strike"] as const) {
      const result = applyFormat(marked("Hi [@Ann] now"), format);
      expect(toSentText(result.text, [ann], true)).toContain("<@u-ann>");
      const here = applyFormat(marked("Hi [@here] now"), format);
      expect(toSentText(here.text, [], true)).toContain("<!here>");
    }
    // Nested, in either order.
    for (const [first, second] of [
      ["bold", "italic"],
      ["italic", "bold"],
    ] as const) {
      const nested = applyFormat(applyFormat(marked("Hi [@Ann] now"), first), second);
      expect(nested.text).toMatch(first === "bold" ? /_\*@Ann\*_/ : /\*_@Ann_\*/);
      expect(toSentText(nested.text, [ann], true)).toContain("<@u-ann>");
    }
    const coded = applyFormat(marked("Hi [@Ann] now"), "code");
    expect(toSentText(coded.text, [ann], true)).toBe("Hi `@Ann` now");
  });
});

/** The links `text` reads as, with their address and their label's text. */
function linksIn(text: string) {
  const found: Array<{ url: string; label: string }> = [];
  const visit = (pieces: ReadonlyArray<MessageInline>) => {
    for (const piece of pieces) {
      if (piece.kind === "link") {
        found.push({
          url: piece.url,
          label: piece.children.map((child) => (child.kind === "text" ? child.text : "")).join(""),
        });
      } else if ("children" in piece) {
        visit(piece.children);
      }
    }
  };
  for (const block of parseMessage(text)) {
    if (block.kind === "paragraph") {
      visit(block.children);
    }
  }
  return found;
}

describe("a link the link box writes", () => {
  it("reads back as the address typed, parentheses and brackets included", () => {
    for (const address of [
      "https://zeke.example/docs",
      "https://en.wikipedia.org/wiki/Foo_(bar)",
      "https://en.wikipedia.org/wiki/A_(b)_(c)",
      "https://x.example/a)b",
      "https://x.example/a(b",
      "https://x.example/[x]",
      "mailto:ada@zeke.example",
    ]) {
      const result = insertLink(marked("see [docs] now"), address);
      const links = linksIn(result.text);
      expect(links).toHaveLength(1);
      expect(decodeURI(links[0]!.url)).toBe(safeLinkUrl(address));
      expect(links[0]!.label).toBe("docs");
    }
  });

  it("keeps the address as typed when the parser reads it so", () => {
    expect(insertLink(marked("[w]"), "https://en.wikipedia.org/wiki/Foo_(bar)").text).toBe(
      "[w](https://en.wikipedia.org/wiki/Foo_(bar))",
    );
    expect(insertLink(marked("[w]"), "https://x.example/a)b").text).toBe(
      "[w](https://x.example/a%29b)",
    );
  });

  it("leaves a selection that cannot be a label as typed, the link after it", () => {
    for (const label of ["ends with \\", "a]b", "a[b"]) {
      const result = insertLink(
        { text: label, selectionStart: 0, selectionEnd: label.length },
        "https://z.example",
      );
      expect(result.text.startsWith(label)).toBe(true);
      expect(linksIn(result.text)).toEqual([
        { url: "https://z.example/", label: "https://z.example" },
      ]);
    }
  });
});

describe("markers the parser would not read", () => {
  it("wraps text that starts or ends with other markers, and finds the format again", () => {
    for (const [value, format] of [
      ["[*ab* c]", "italic"],
      ["[_a_ b]", "bold"],
      ["[*@Ann*]", "italic"],
      ["[_@Ann_]", "bold"],
    ] as const) {
      const once = applyFormat(marked(value), format);
      expect(once.text).not.toBe(marked(value).text);
      expect([...activeFormats(once)]).toContain(format);
      expect(applyFormat(once, format).text).toBe(marked(value).text);
    }
  });

  it("turns off a format that sits right inside other markers", () => {
    expect(formatted("[*_x_*]", "italic")).toBe("[*x*]");
    expect(formatted("[_*x*_]", "bold")).toBe("[_x_]");
  });

  it("does nothing when the format's markers would not be read around the selection", () => {
    for (const [value, format] of [
      ["[*a* b]", "bold"],
      ["[a *b*]", "bold"],
      ["[**a** b]", "bold"],
      ["[_a_ b]", "italic"],
      ["[~a~ b]", "strike"],
      ["[a ~b~]", "strike"],
    ] as const) {
      expect(formatted(value, format)).toBe(value);
    }
  });
});

describe("a code block the person never closed", () => {
  it("is a block to the parser, so the row shows it and takes off only its fence line", () => {
    const unclosed = marked("intro\n```\nco|de\nmore");
    expect(parseMessage(unclosed.text).map((block) => block.kind)).toEqual([
      "paragraph",
      "code-block",
    ]);
    expect(activeFormats(unclosed).has("code-block")).toBe(true);
    expect(written(applyFormat(unclosed, "code-block"))).toBe("intro\nco|de\nmore");
  });

  it("is no block when the fence line is not one, and then nothing is taken off", () => {
    const notFence = marked("```js and more\nco|de");
    expect(parseMessage(notFence.text).map((block) => block.kind)).toEqual(["paragraph"]);
    expect(formatted("```js and more\nco|de", "code-block")).toBe(
      "```js and more\n```\nco|de\n```",
    );
  });
});

describe("Enter in a code block, Shift+Enter in a list", () => {
  it("knows a caret between a block's fences, or after an open fence, is in a code block", () => {
    expect(isInCodeBlock(marked("```\nco|de\n```"))).toBe(true);
    expect(isInCodeBlock(marked("```|"))).toBe(true);
    expect(isInCodeBlock(marked("```js|\nx"))).toBe(true);
    expect(isInCodeBlock(marked("```\nx\n```|"))).toBe(false);
    expect(isInCodeBlock(marked("plain| `code`"))).toBe(false);
    expect(isInCodeBlock(marked("``|`js and more"))).toBe(false);
  });

  it("continues a list with the next marker, and ends it on an empty item", () => {
    expect(written(continuedList(marked("- one|")) ?? marked("|"))).toBe("- one\n- |");
    expect(written(continuedList(marked("1. one\n2. two|")) ?? marked("|"))).toBe(
      "1. one\n2. two\n3. |",
    );
    expect(written(continuedList(marked("- one\n- |")) ?? marked("|"))).toBe("- one\n|");
    expect(continuedList(marked("plain|"))).toBeUndefined();
    expect(continuedList(marked("> quoted|"))).toBeUndefined();
    expect(continuedList(marked("```\n- not a list|\n```"))).toBeUndefined();
    expect(continuedList(marked("- [one]"))).toBeUndefined();
  });
});

describe("links inside code", () => {
  it("cannot be inserted inside inline code or a code block", () => {
    expect(canInsertLink(marked("see `co|de`"))).toBe(false);
    expect(canInsertLink(marked("```\nco|de\n```"))).toBe(false);
    expect(canInsertLink(marked("see co|de"))).toBe(true);
  });
});

describe("an empty pair the row put at the caret", () => {
  it("is known from a format that put markers at a caret, and only then", () => {
    const before = marked("say |");
    const pair = insertedPairOf(before, applyFormat(before, "bold"));
    expect(pair).toEqual({ text: "say **", start: 4, end: 6 });
    const word = marked("wo|rd");
    expect(insertedPairOf(word, applyFormat(word, "bold"))).toBeUndefined();
    const on = marked("say *|*");
    expect(insertedPairOf(on, applyFormat(on, "bold"))).toBeUndefined();
  });

  it("stays while the caret is inside, goes once it leaves, and is forgotten once anything is typed", () => {
    const pair = { text: "say ** now", start: 4, end: 6 };
    expect(leftEmptyPair(pair, marked("say *|* now"))).toBe("keep");
    const left = leftEmptyPair(pair, marked("say ** no|w"));
    expect(left === "keep" || left === "forget" ? left : written(left)).toBe("say  no|w");
    const before = leftEmptyPair(pair, marked("s|ay ** now"));
    expect(before === "keep" || before === "forget" ? before : written(before)).toBe("s|ay  now");
    expect(leftEmptyPair(pair, marked("say *x|* now"))).toBe("forget");
    expect(leftEmptyPair(pair, marked("Say ** now|"))).toBe("forget");
  });
});

describe("formatting many lines", () => {
  it("bolds and unbolds 1,000 lines quickly", () => {
    const text = Array.from({ length: 1_000 }, (_, index) => `line ${index}`).join("\n");
    const started = performance.now();
    const on = applyFormat({ text, selectionStart: 0, selectionEnd: text.length }, "bold");
    const off = applyFormat(on, "bold");
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(on.text.split("\n")[999]).toBe("*line 999*");
    expect(off.text).toBe(text);
  });
});
