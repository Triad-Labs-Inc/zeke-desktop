import { parseMessage } from "@zeke/shared/messageMarkdown";
import { describe, expect, it } from "vitest";
import {
  activeFormats,
  applyFormat,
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
    expect(formatted("say [hi] now", "bold")).toBe("say [**hi**] now");
    expect(formatted("say [hi] now", "italic")).toBe("say [_hi_] now");
    expect(formatted("say [hi] now", "strike")).toBe("say [~hi~] now");
    expect(formatted("say [hi] now", "code")).toBe("say [`hi`] now");
    expect(formatted("say |", "bold")).toBe("say **|**");
    expect(formatted("say |", "code")).toBe("say `|`");
  });

  it("takes away empty markers it just added", () => {
    expect(formatted("say **|**", "bold")).toBe("say |");
    expect(formatted("say _|_", "italic")).toBe("say |");
    expect(formatted("say ~|~", "strike")).toBe("say |");
  });

  it("keeps the spaces at a selection's edges outside the markers", () => {
    expect(formatted("say[ hi ]now", "bold")).toBe("say[ **hi** ]now");
  });

  it("uses * for italics inside a word, where _ would stay plain", () => {
    expect(formatted("un[believ]able", "italic")).toBe("un[*believ*]able");
    expect(parseMessage("un*believ*able")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "text", text: "un" },
          { kind: "italic", children: [{ kind: "text", text: "believ" }] },
          { kind: "text", text: "able" },
        ],
      },
    ]);
  });

  it("wraps each line of a selection that spans lines, and skips blank ones", () => {
    expect(formatted("[one\n\ntwo]", "bold")).toBe("[**one**\n\n**two**]");
  });

  it("uses a longer run of backticks for code that holds backticks", () => {
    expect(formatted("[a `b` c]", "code")).toBe("[``a `b` c``]");
    expect(formatted("[`b` x]", "code")).toBe("[`` `b` x``]");
  });

  it("turns a format off when the selection is inside it, or is it with its markers", () => {
    expect(formatted("say **h|i** now", "bold")).toBe("say h|i now");
    expect(formatted("say **[hi]** now", "bold")).toBe("say [hi] now");
    expect(formatted("say [**hi**] now", "bold")).toBe("say [hi] now");
    expect(formatted("say *[hi]* now", "italic")).toBe("say [hi] now");
    expect(formatted("say _hi|_ now", "italic")).toBe("say hi| now");
    expect(formatted("~~[gone]~~", "strike")).toBe("[gone]");
    expect(formatted("run `[ls]`", "code")).toBe("run [ls]");
  });

  it("takes only the bold of ***both*** away, leaving the italics", () => {
    expect(formatted("***b|oth***", "bold")).toBe("*b|oth*");
    expect(formatted("***b|oth***", "italic")).toBe("**b|oth**");
  });

  it("adds a format inside another one", () => {
    expect(formatted("**bold [and] more**", "italic")).toBe("**bold [_and_] more**");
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
    expect(formatted("see [this] here", "code-block")).toBe("see \n```\n[this]\n```\n here");
    expect(formatted("|", "code-block")).toBe("```\n|\n```");
  });

  it("takes the fences away inside a code block", () => {
    expect(formatted("before\n```\nco|de\n```\nafter", "code-block")).toBe("before\nco|de\nafter");
    expect(formatted("```\nunclosed|", "code-block")).toBe("unclosed|");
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
