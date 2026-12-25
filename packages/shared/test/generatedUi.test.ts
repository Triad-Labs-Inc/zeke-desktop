import { describe, expect, it, vi } from "vitest";
import {
  checkGeneratedUi,
  generatedUiComponents,
  generatedUiLimits,
  generatedUiPlainWords,
  generatedUiQuestions,
  readSavedGeneratedUi,
  saveGeneratedUi,
} from "../src/generatedUi.ts";
import { cleanGeneratedUiText } from "../src/generatedUiText.ts";
import { generatedUiGuide, generatedUiGuideExamples } from "../src/generatedUiGuide.ts";

const field = (id: string, more: object = {}) => ({
  type: "TextField",
  props: { id, label: `Question ${id}`, ...more },
});

const layout = (elements: Record<string, unknown>, root = "root") => ({ root, elements });

const optionsOf = (key: string) => Array.from({ length: 30 }, (_, index) => `${key} ${index}`);

const errorsOf = (input: unknown): string => {
  const check = checkGeneratedUi(input);
  return check.ok ? "" : check.errors.join("\n");
};

const specOf = (input: unknown) => {
  const check = checkGeneratedUi(input);
  if (!check.ok) {
    throw new Error(check.errors.join("\n"));
  }
  return check.spec;
};

const stackOf = (count: number) => {
  const keys = Array.from({ length: count }, (_, index) => `q${index}`);
  return layout({
    root: { type: "Stack", children: keys },
    ...Object.fromEntries(keys.map((key) => [key, { type: "Divider" }])),
    q0: field("a"),
  });
};
const nested = (levels: number) => {
  const elements: Record<string, unknown> = { leaf: field("a") };
  let inner = "leaf";
  for (let level = levels - 1; level > 0; level -= 1) {
    elements[`s${level}`] = { type: "Stack", children: [inner] };
    inner = `s${level}`;
  }
  return layout(elements, inner);
};

describe("a full layout", () => {
  it("comes back with defaults filled in, options as objects and children listed", () => {
    expect(
      specOf(
        layout({ root: { type: "Choice", props: { id: "a", label: "A?", options: ["x", "y"] } } }),
      ),
    ).toEqual({
      root: "root",
      elements: {
        root: {
          type: "Choice",
          props: {
            id: "a",
            label: "A?",
            options: [{ label: "x" }, { label: "y" }],
            other: true,
            optional: false,
          },
          children: [],
        },
      },
    });
  });

  it("lists its questions in reading order, not the order they were written in", () => {
    const spec = specOf(
      layout({
        last: field("last"),
        first: field("first"),
        row: { type: "Row", children: ["first", "last"] },
        root: { type: "Stack", children: ["row"] },
      }),
    );
    expect(generatedUiQuestions(spec).map(({ props }) => props.id)).toEqual(["first", "last"]);
  });

  it("does not change when checked again", () => {
    for (const example of generatedUiGuideExamples) {
      const spec = specOf(example);
      expect(specOf(spec)).toEqual(spec);
    }
  });
});

describe("what is refused", () => {
  const choice = (options: unknown, more: object = {}) =>
    layout({ root: { type: "Choice", props: { id: "a", label: "A?", options, ...more } } });
  const compare = (preview: unknown) =>
    layout({
      root: {
        type: "Compare",
        props: {
          id: "a",
          label: "A?",
          options: [
            { label: "x", preview },
            { label: "y", preview: { kind: "text", text: "y" } },
          ],
        },
      },
    });

  it.each<[string, unknown, string]>([
    ["nothing", undefined, "JSON object"],
    ["a list", [], "JSON object"],
    ["neither form", { title: "x" }, "Send question"],
    ["an unknown component", layout({ root: { type: "Button" } }), 'unknown component "Button"'],
    ["a name every object has", layout({ root: { type: "constructor" } }), "unknown component"],
    ["a component with no type", layout({ root: {} }), "unknown component. Use Stack"],
    ["an unknown prop", layout({ root: field("a", { href: "x" }) }), 'unknown "href"'],
    ["a missing prop", layout({ root: { type: "TextField", props: { id: "a" } } }), ".label"],
    ["an empty text", layout({ root: field("a", { label: "  " }) }), "it is blank"],
    ["an element that is no object", layout({ root: "Stack" }), "must be an object"],
    ["props that are a list", layout({ root: { type: "Divider", props: [] } }), "props must be"],
    ["no elements", { root: "root" }, "elements: must be"],
    ["a root that is not there", layout({ a: field("a") }), "root: must be the key"],
    ["a root every object has", layout({ a: field("a") }, "toString"), "root: must be the key"],
    [
      "a child that is not there",
      layout({ root: { type: "Stack", children: ["a"] } }),
      '"a" is not in elements',
    ],
    [
      "children that are not keys",
      layout({ root: { type: "Stack", children: [1] } }),
      "list of element keys",
    ],
    ["a layout with no children", layout({ root: { type: "Row" } }), "at least one child"],
    [
      "a question with children",
      layout({ root: { ...field("a"), children: ["b"] }, b: field("b") }),
      "can't have children",
    ],
    [
      "a layout holding itself",
      layout({ root: { type: "Stack", children: ["root"] } }),
      "makes a loop",
    ],
    [
      "a longer loop",
      layout({ root: { type: "Stack", children: ["a"] }, a: { type: "Row", children: ["root"] } }),
      "makes a loop",
    ],
    [
      "the same child twice",
      layout({ root: { type: "Stack", children: ["a", "a"] }, a: field("a") }),
      "already used",
    ],
    [
      "a child of two parents",
      layout({
        root: { type: "Stack", children: ["one", "two"] },
        one: { type: "Row", children: ["a"] },
        two: { type: "Row", children: ["a"] },
        a: field("a"),
      }),
      "already used",
    ],
    [
      "an element out of reach",
      layout({ root: field("a"), stray: field("b") }),
      "stray: is not reached",
    ],
    [
      "a loop out of reach",
      layout({
        root: field("a"),
        x: { type: "Stack", children: ["y"] },
        y: { type: "Stack", children: ["x"] },
      }),
      "x: is not reached",
    ],
    [
      "two questions with one id",
      layout({ root: { type: "Stack", children: ["a", "b"] }, a: field("same"), b: field("same") }),
      '"same" is used by two questions',
    ],
    ["an id every object has", layout({ root: field("constructor") }), "use a letter"],
    ["an id that is a path", layout({ root: field("a/b") }), "use a letter"],
    [
      "no question",
      layout({ root: { type: "Text", props: { text: "Hi" } } }),
      "at least one question",
    ],
    ["one option", choice(["x"]), "2 to 20 options"],
    ["options that are no list", choice({}), "2 to 20 options"],
    ["two options alike", choice(["x", "x "]), "looks the same as another option"],
    [
      "an option with an address",
      choice([{ label: "x", url: "https://example.com" }, "y"]),
      'unknown "url"',
    ],
    ["a switch that is a word", choice(["x", "y"], { other: "yes" }), "true or false"],
    [
      "min over max",
      layout({ root: { type: "Number", props: { id: "a", label: "A", min: 2, max: 1 } } }),
      "min is larger",
    ],
    [
      "a limit that is a word",
      layout({ root: { type: "Number", props: { id: "a", label: "A", min: "1" } } }),
      "must be a number",
    ],
    ["no preview", compare(undefined), ".preview: must be an object"],
    ["a preview of HTML", compare({ kind: "html", html: "<b>" }), 'kind "text", "code" or "image"'],
    [
      "a picture from the web",
      compare({ kind: "image", url: "https://example.com/a.png" }),
      'unknown "url"',
    ],
    [
      "an address as a file",
      compare({ kind: "image", fileId: "https://example.com/a.png", versionNumber: 1 }),
      "not an address",
    ],
    [
      "a version that is none",
      compare({ kind: "image", fileId: "f", versionNumber: 0 }),
      "whole number from 1",
    ],
  ])("%s", (_name, input, message) => {
    expect(errorsOf(input)).toContain(message);
  });

  // json-render's own features that would act, load, compute or hide.
  it.each<[string, object]>([
    ["on", { on: { press: { action: "send" } } }],
    ["visible", { visible: { $state: "/a" } }],
    ["repeat", { repeat: { statePath: "/a" } }],
    ["watch", { watch: { "/a": { action: "setState" } } }],
    ["slots", { slots: { header: ["root"] } }],
  ])("json-render's %s on an element", (name, more) => {
    expect(errorsOf(layout({ root: { ...field("a"), ...more } }))).toContain(`unknown "${name}"`);
  });

  it.each<[string, unknown]>([
    ["$state", { $state: "/secret" }],
    ["$bindState", { $bindState: "/secret" }],
    ["$template", { $template: "${/secret}" }],
    ["$computed", { $computed: "run" }],
    ["$cond", { $cond: true, $then: "a", $else: "b" }],
  ])("a %s expression in place of text", (_name, expression) => {
    expect(errorsOf(layout({ root: field("a", { label: expression }) }))).toContain("must be text");
    expect(errorsOf({ question: expression })).toContain("must be text");
    expect(errorsOf(choice([expression, "y"]))).toContain("unknown");
  });

  it("starting state", () => {
    expect(errorsOf({ ...layout({ root: field("a") }), state: { a: 1 } })).toContain(
      'unknown "state"',
    );
  });

  it("an object that holds itself, without throwing", () => {
    const loop: Record<string, unknown> = {};
    loop["question"] = loop;
    expect(errorsOf(loop)).toContain("JSON object");
  });

  it("a __proto__ key, from real JSON", () => {
    const input: unknown = JSON.parse(
      '{"root":"__proto__","elements":{"__proto__":{"type":"TextField","props":{"id":"a","label":"A"}}}}',
    );
    expect(errorsOf(input)).toContain("use a letter");
  });
});

describe("limits", () => {
  it("takes as much as they allow, and no more", () => {
    expect(errorsOf(stackOf(generatedUiLimits.elements - 1))).toBe("");
    expect(errorsOf(stackOf(generatedUiLimits.elements))).toContain("the limit is 60");
    expect(errorsOf(nested(generatedUiLimits.depth))).toBe("");
    expect(errorsOf(nested(generatedUiLimits.depth + 1))).toContain("nested too deeply");
    expect(errorsOf({ question: "x".repeat(200) })).toBe("");
    expect(errorsOf({ question: "x".repeat(201) })).toContain("201 characters; the limit is 200");
    const labels = Array.from({ length: 21 }, (_, index) => `Option ${index}`);
    expect(errorsOf({ question: "Q", options: labels.slice(1) })).toBe("");
    expect(errorsOf({ question: "Q", options: labels })).toContain("2 to 20");
  });

  it("counts questions", () => {
    const keys = Array.from({ length: 21 }, (_, index) => `q${index}`);
    expect(
      errorsOf(
        layout({
          root: { type: "Stack", children: keys },
          ...Object.fromEntries(keys.map((key) => [key, field(key)])),
        }),
      ),
    ).toContain("21 questions; the limit is 20");
  });

  it("counts bytes, not characters, before reading anything else", () => {
    expect(errorsOf({ question: "é".repeat(16_400) })).toMatch(/is \d+ bytes; the limit is 32768/);
  });

  it("counts the layout as it is saved, with its defaults filled in", () => {
    const keys = Array.from({ length: 16 }, (_, index) => `q${index}`);
    // Bare labels are much smaller than the objects they are saved as.
    const sent = layout({
      root: { type: "Stack", children: keys },
      ...Object.fromEntries(
        keys.map((key) => [
          key,
          {
            type: "Select",
            props: {
              id: key,
              label: key,
              options: Array.from({ length: 50 }, (_, index) => `${"x".repeat(26)}${index}`),
            },
          },
        ]),
      ),
    });
    expect(new TextEncoder().encode(JSON.stringify(sent)).length).toBeLessThan(
      generatedUiLimits.bytes,
    );
    expect(errorsOf(sent)).toMatch(/is \d+ bytes; the limit is 32768\. That counts the defaults/);
  });

  it("keeps a long list of errors, and a long word in one, short", () => {
    const keys = Array.from({ length: 30 }, (_, index) => `q${index}`);
    const check = checkGeneratedUi(
      layout(Object.fromEntries(keys.map((key) => [key, { type: "x".repeat(500) }])), "q0"),
    );
    const errors = check.ok ? [] : check.errors;
    expect(errors).toHaveLength(9);
    expect(errors.at(-1)).toBe("And 22 more.");
    expect(Math.max(...errors.map((error) => error.length))).toBeLessThan(300);
  });
});

describe("what a person could not see", () => {
  it("is taken out of every text", () => {
    const dirty = "Del\u200Bete\u202E it\u0007\u2066?";
    const spec = specOf(
      layout({
        root: { type: "Stack", children: ["title", "about", "pick"] },
        title: { type: "Heading", props: { text: dirty } },
        about: { type: "Text", props: { text: `${dirty}\r\n\n\n\n\nMore` } },
        pick: {
          type: "Compare",
          props: {
            id: "pick",
            label: dirty,
            options: [
              { label: dirty, note: dirty, preview: { kind: "text", text: dirty } },
              { label: "b", preview: { kind: "code", code: `\n  if (a)\u2028\tb\u202C;\n` } },
              {
                label: "c",
                preview: { kind: "image", fileId: "f", versionNumber: 1, alt: dirty },
              },
            ],
          },
        },
      }),
    );
    const json = JSON.stringify(spec);
    expect(json.split("Delete it?")).toHaveLength(8);
    expect(json).not.toMatch(/\p{Default_Ignorable_Code_Point}|\\u0007/u);
    expect(json).toContain(JSON.stringify("Delete it?\n\nMore"));
    expect(json).toContain(JSON.stringify("  if (a)\n\tb;"));
  });

  it("leaves one run of words in a label", () => {
    const spec = specOf({ question: " Send\n\n\n it \t now? " });
    expect(spec.elements[spec.root]?.props).toMatchObject({ label: "Send it now?" });
  });

  it.each([
    ["spaces", " \u00A0\u3000\n"],
    ["zero-width spaces", "\u200B\u2060\uFEFF"],
    ["a Hangul filler", "\u3164\uFFA0\u115F"],
    ["braille's blank", "\u2800\u2800"],
    ["direction marks", "\u200E\u202E\u2067"],
    ["joiners", "\u200D\u200C"],
    ["control characters", "\u0000\u001B\u0085"],
    ["tags", "\u{E0041}\u{E0042}"],
    ["variation selectors", "\uFE0F\u{E0100}"],
    ["a soft hyphen", "\u00AD"],
    ["a mark on nothing", "\u0301"],
  ])("does not pass for words: %s", (_name, blank) => {
    expect(errorsOf({ question: blank })).toContain("it is blank");
    expect(errorsOf({ question: "Which?", options: ["x", blank] })).toContain("it is blank");
  });

  it.each([
    ["a zero-width space", "Keep it", "Keep\u200B it"],
    ["wide letters", "Yes", "Ｙｅｓ"],
    ["a ligature", "file", "ﬁle"],
    ["an odd space", "Keep it", "Keep\u2003it"],
    ["two spaces", "Keep it", "Keep  it"],
    ["accents written two ways", "café", "cafe\u0301"],
    ["accents held apart", "café", "cafe\u034F\u0301"],
    ["an emoji's plain form", "❤\uFE0F Love", "❤\uFE0E Love"],
    ["a joiner", "می\u200Cخواهم", "میخواهم"],
    ["a braille blank", "Keep it", "Keep\u2800it"],
  ])("does not make two options out of one: %s", (_name, one, other) => {
    expect(errorsOf({ question: "Which?", options: [one, other] })).toContain("looks the same");
  });

  it.each(["Something else…", "something else...", "Something\u00A0else"])(
    "refuses an option that passes for the app's own last row: %s",
    (label) => {
      expect(errorsOf({ question: "Which?", options: ["x", label] })).toContain(
        "offered by itself",
      );
      expect(errorsOf({ question: "Which?", options: ["x", label], other: false })).toBe("");
    },
  );
});

describe("ordinary text in any language", () => {
  it.each([
    ["Persian, with its joiner", "می\u200Cخواهم آن را بفرستم؟"],
    ["Arabic, with vowels", "هَلْ تُرِيدُ الإرسالَ؟"],
    ["Hebrew, with a direction mark", "לשלוח 5\u200F% עכשיו?"],
    ["Hindi, with both joiners", "क्\u200Dष और क्\u200Cष"],
    ["Bengali", "র\u200D্যাব কি?"],
    ["Sinhala", "ශ්\u200Dරී ලංකා"],
    ["Malayalam", "അവന്\u200D വന്നോ?"],
    ["Tamil", "அனுப்பலாமா?"],
    ["Thai", "ส่งเลยไหม"],
    ["Khmer", "ផ្ញើឥឡូវនេះ?"],
    ["Burmese", "ပို့မလား။"],
    ["Tibetan", "བསྐུར་རམ།"],
    ["Mongolian, with a variant", "ᠮᠣᠩᠭᠣᠯ\u180B ᠤᠤ"],
    ["Chinese, with a variant", "葛\u{E0100}飾区へ送る？"],
    ["Japanese, with its own space", "今すぐ\u3000送りますか？"],
    ["Korean, in parts", "\u1112\u1161\u11AB글"],
    ["Vietnamese", "Gửi ngay bây giờ?"],
    ["French, with its own space", "Envoyer\u00A0? Oui\u202F!"],
    ["Greek and Cyrillic", "Αποστολή; Отправить?"],
    ["Mathematics", "x\u0305 ≤ 5 ∑ ≨\uFE00"],
    ["a family", "👨\u200D👩\u200D👧\u200D👦"],
    ["a person with a skin tone and hair", "👩🏽\u200D🦰 👨🏿\u200D⚕\uFE0F"],
    ["flags", "🏳\uFE0F\u200D🌈 🏴\u200D☠\uFE0F 🇫🇷"],
    ["Scotland", "🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"],
    ["keys and hearts", "1\uFE0F\u20E3 #\uFE0F\u20E3 ❤\uFE0F\u200D🔥 👁\uFE0F\u200D🗨\uFE0F"],
    ["symbols alone", "→"],
  ])("comes through untouched: %s", (_name, text) => {
    expect(cleanGeneratedUiText(text, false)).toBe(text);
    expect(cleanGeneratedUiText(text, true)).toBe(text);
    expect(errorsOf({ question: text, options: [text, "Other"] })).toBe("");
  });

  it("keeps a joiner or a mark only where it does something", () => {
    expect(cleanGeneratedUiText("ab\u200Dc\u200C", false)).toBe("abc");
    expect(cleanGeneratedUiText("Pay\u200F 5", false)).toBe("Pay 5");
    expect(cleanGeneratedUiText("ש\u200F\u200F\u200F!", false)).toBe("ש\u200F!");
    expect(cleanGeneratedUiText("hi\u{E0068}\u{E0069}", false)).toBe("hi");
  });

  it.each([
    ["Tibetan, eight on one letter", "\u0F67\u0F90\u0FB5\u0FA8\u0FB3\u0FBA\u0FBC\u0FBB\u0F82"],
    ["Hebrew, with vowels and chant", "בְּרֵאשִׁ֖ית בָּרָ֣א אֱלֹהִ֑ים"],
    ["Arabic, with every sign", "ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ ۝"],
    ["Burmese, stacked", "က္ကျွန်ုပ်တို့"],
    ["Khmer, stacked", "ស្ត្រី"],
    ["Thai, with tones", "ที่นี่ น้ำ"],
    ["Hindi, stacked", "र्त्स्न्य"],
    ["Tamil", "ஸ்ரீ"],
    ["Vietnamese, in parts", "Tiếng Việt".normalize("NFD")],
    ["Yoruba, in parts", "ẹ̀kọ́".normalize("NFD")],
    ["phonetics", "ɔ̃̀ː"],
    ["eight on a Latin letter", `a${"\u0301".repeat(8)}`],
  ])("keeps the marks of %s", (_name, text) => {
    expect(cleanGeneratedUiText(text, false)).toBe(text);
  });

  it("cuts a pile of marks at eight, joiners between them or not", () => {
    expect(cleanGeneratedUiText(`a${"\u0301".repeat(500)}b`, false)).toBe(
      `a${"\u0301".repeat(8)}b`,
    );
    const piled = cleanGeneratedUiText(`क${"\u0941\u200D".repeat(500)}ख`, false);
    expect(piled.match(/\p{M}/gu)).toHaveLength(8);
    expect(piled.endsWith("ख")).toBe(true);
  });

  it("is clean after one cleaning, whatever is put together", () => {
    const pieces = [
      "a",
      " ",
      "\n",
      "\t",
      "\r",
      "م",
      "क",
      "👩",
      "🏽",
      "🏴",
      "1",
      "葛",
      "ש",
      "\u200B",
      "\u200C",
      "\u200D",
      "\u200F",
      "\u202E",
      "\uFE0F",
      "\uFE00",
      "\u180B",
      "\u{E0100}",
      "\u{E0067}",
      "\u{E007F}",
      "\u3164",
      "\u0301",
      "\uD800",
      "\uDC00",
      "\u2800",
      "\u00A0",
    ];
    // A fixed sequence, so a failure can be run again.
    let seed = 7;
    const next = () => (seed = (seed * 48_271) % 2_147_483_647);
    for (let round = 0; round < 6_000; round += 1) {
      // Every third one from the marks and what may stand between them, long enough to pile up.
      const from =
        round % 3 === 0 ? ["क", "ש", "\u0941", "\u0301", "\u200D", "\u200C", "\u200F"] : pieces;
      const text = Array.from(
        { length: round % 3 === 0 ? 40 : 8 },
        () => from[next() % from.length],
      ).join("");
      for (const lines of [true, false]) {
        const once = cleanGeneratedUiText(text, lines);
        expect(cleanGeneratedUiText(once, lines)).toBe(once);
      }
    }
  });
});

describe("numbers and formulas", () => {
  it.each([
    ["10²", "102"],
    ["H₂O", "H2O"],
    ["①", "1"],
    ["Ⓐ", "A"],
    ["1ª", "1a"],
    ["x⁻¹", "x-1"],
  ])("%s and %s are two options", (one, other) => {
    expect(errorsOf({ question: "Which?", options: [one, other] })).toBe("");
  });

  it.each([
    ["10²", "10\u200B²"],
    ["10²", "１０²"],
    ["H₂O", "Ｈ₂Ｏ"],
    ["① Now", "①\u2003Now"],
  ])("%s is still one option with %s", (one, other) => {
    expect(errorsOf({ question: "Which?", options: [one, other] })).toContain("looks the same");
  });
});

/** How long cleaning these texts takes, in milliseconds. */
const timeOf = (texts: ReadonlyArray<string>): number => {
  const start = performance.now();
  for (const text of texts) {
    cleanGeneratedUiText(text, true);
    cleanGeneratedUiText(text, false);
  }
  return performance.now() - start;
};

describe("the time cleaning takes", () => {
  // One long text takes about as long as the same text in 16 parts, or 16 times as long where
  // each character reads the whole text again. The bound is far from both, and as both sides
  // take equally long, a slow machine slows both.
  it.each([
    ["direction marks", "a\u200E"],
    ["direction marks in Hebrew", "ש\u200F"],
    ["joiners", "a\u200D"],
    ["marks", "\u0301"],
    ["marks and joiners", "\u0941\u200D"],
    ["spaces", " "],
    ["blank lines", " \n"],
    ["spaces before a letter", `${" ".repeat(400)}\na`],
    ["variation selectors", "\uFE0F"],
    ["flags without an end", "\u{1F3F4}\u{E0067}\u{E0062}"],
    ["broken surrogates", "\uD800"],
  ])("grows with the text, not with its square: %s", (_name, piece) => {
    const textOf = (length: number) => piece.repeat(Math.ceil(length / piece.length));
    const inOne = [textOf(32_000)];
    const inParts = Array.from({ length: 16 }, () => textOf(2_000));
    const times = Array.from({ length: 6 }, () => [timeOf(inOne), timeOf(inParts)] as const);
    const least = (side: 0 | 1) => Math.min(...times.map((time) => time[side]));
    expect(least(0) / Math.max(least(1), 0.05)).toBeLessThan(5);
  });
});

describe("the short form", () => {
  it("asks for one of the options", () => {
    const spec = specOf({ question: "Which?", options: ["x", { label: "y", note: "why" }] });
    expect(spec.elements[spec.root]).toEqual({
      type: "Choice",
      props: {
        id: "answer",
        label: "Which?",
        options: [{ label: "x" }, { label: "y", note: "why" }],
        other: true,
        optional: false,
      },
      children: [],
    });
  });

  it("asks for several, and can leave out Something else…", () => {
    const spec = specOf({ question: "Which?", options: ["x", "y"], multiple: true, other: false });
    expect(spec.elements[spec.root]).toMatchObject({
      type: "MultiChoice",
      props: { other: false },
    });
  });

  it("asks for words when there are no options", () => {
    const spec = specOf({ question: "Why?" });
    expect(spec.elements[spec.root]).toMatchObject({ type: "LongText", props: { label: "Why?" } });
  });

  it.each<[unknown, string]>([
    [{ question: "Q", options: ["x"] }, "options: must be a list"],
    [{ question: "Q", options: ["x", "y"], multiple: "yes" }, "multiple: must be"],
    [{ question: "Q", multiple: true }, "need options"],
    [{ question: "Q", root: "x" }, 'unknown "root"'],
  ])("says what is wrong in its own terms: %j", (input, message) => {
    expect(errorsOf(input)).toContain(message);
  });
});

describe("a saved question", () => {
  const spec = specOf(generatedUiGuideExamples[1]);

  it("reads back after a trip through JSON", () => {
    const stored: unknown = JSON.parse(JSON.stringify(saveGeneratedUi(spec)));
    expect(stored).toMatchObject({ version: 1 });
    expect(readSavedGeneratedUi(stored)).toEqual({ status: "ready", spec });
  });

  it("from a newer app reads as its words, whatever its shape", () => {
    expect(
      readSavedGeneratedUi({
        version: 2,
        spec: {
          pages: [
            { title: "Launch", ask: { label: "When?", options: ["Now", { label: "Later" }] } },
          ],
        },
      }),
    ).toEqual({
      status: "plain",
      reason: "newer",
      words: { lines: ["Launch", "When?", "Now", "Later"], complete: true },
    });
  });

  it.each<[unknown]>([
    [null],
    ["x"],
    [{}],
    [{ version: 1 }],
    [{ version: 1, spec: { root: "a" } }],
  ])("that is broken still reads: %j", (saved) => {
    expect(readSavedGeneratedUi(saved)).toMatchObject({ status: "plain", reason: "broken" });
  });

  it("reads out every question and option of the largest layouts the checks allow", () => {
    const keys = Array.from({ length: generatedUiLimits.questions }, (_, index) => `q${index}`);
    const largest = specOf(
      layout({
        root: { type: "Stack", children: keys },
        ...Object.fromEntries(
          keys.map((key) => [
            key,
            { type: "Select", props: { id: key, label: `Ask ${key}`, options: optionsOf(key) } },
          ]),
        ),
      }),
    );
    const { lines, complete } = generatedUiPlainWords(largest);
    expect(complete).toBe(true);
    expect(lines).toEqual(keys.flatMap((key) => [`Ask ${key}`, ...optionsOf(key)]));
  });

  it("reads words under keys it has never heard of, and none of the app's own names", () => {
    expect(
      generatedUiPlainWords({
        root: "a",
        steps: [{ type: "Ask", id: "x", prompt: "When?", children: ["b", { hint: "Soon" }] }],
      }),
    ).toEqual({ lines: ["When?", "Soon"], complete: true });
  });

  it("reads out numbers with what they are for, but no versions", () => {
    const asked = specOf(
      layout({ root: { type: "Number", props: { id: "a", label: "How many?", min: 1, max: 20 } } }),
    );
    expect(generatedUiPlainWords(saveGeneratedUi(asked))).toEqual({
      lines: ["How many?", "min: 1", "max: 20"],
      complete: true,
    });
    expect(
      generatedUiPlainWords({ version: 3, versionNumber: 4, options: [10, 2.5], id: 7 }).lines,
    ).toEqual(["options: 10", "options: 2.5"]);
  });

  it.each<[string, object, boolean]>([
    [
      "only what it knows",
      { type: "YesNo", id: "a", label: "Q", other: true, optional: false },
      true,
    ],
    ["numbers", { type: "Number", label: "Q", min: 1, step: 5 }, true],
    ["a component it does not know", { type: "Slider", label: "Q" }, false],
    ["a preview it does not know", { label: "Q", preview: { kind: "video", text: "x" } }, false],
    ["an image", { label: "Q", preview: { kind: "image", fileId: "f", versionNumber: 1 } }, false],
    ["a switch it does not know", { label: "Q", secret: true }, false],
  ])(
    "may answer a newer question only when nothing is left out: %s",
    (_name, element, complete) => {
      const reading = readSavedGeneratedUi({
        version: 2,
        spec: { root: "a", elements: { a: element } },
      });
      expect(reading).toMatchObject({ status: "plain", reason: "newer", words: { complete } });
      expect(reading.status === "plain" && reading.words.lines[0]).toBe("Q");
    },
  );

  it("does not clean a text too long to show", () => {
    const cleaning = vi.spyOn(String.prototype, "replace");
    try {
      expect(generatedUiPlainWords({ label: "a\u200E".repeat(1_000_000) })).toEqual({
        lines: [],
        complete: false,
      });
      expect(cleaning).not.toHaveBeenCalled();
    } finally {
      cleaning.mockRestore();
    }
  });

  it("says so when it could not read all of it, by length, count or depth", () => {
    let deep: unknown = "At the bottom";
    for (let level = 0; level < 40; level += 1) {
      deep = [deep];
    }
    for (const value of [
      Array.from({ length: 500 }, () => "x".repeat(5_000)),
      Array.from({ length: 20_000 }, () => 1),
      deep,
    ]) {
      const words = generatedUiPlainWords(value);
      expect(words.complete).toBe(false);
      expect(words.lines.join("").length).toBeLessThanOrEqual(65_536);
    }
  });

  it("reads out nothing hidden", () => {
    expect(generatedUiPlainWords({ a: "Pay\u202E 01$", b: "\u200B", c: "\u3164" }).lines).toEqual([
      "Pay 01$",
    ]);
  });
});

describe("the agents' guide", () => {
  it("is short, and names every component and prop", () => {
    expect(generatedUiGuide.length).toBeLessThan(4_500);
    for (const [name, { props }] of Object.entries(generatedUiComponents)) {
      const line = generatedUiGuide.split("\n").find((each) => each.startsWith(`- ${name}(`));
      for (const prop of Object.keys(props)) {
        expect(line).toContain(prop);
      }
    }
  });

  it("gives examples that pass", () => {
    for (const example of generatedUiGuideExamples) {
      expect(errorsOf(example)).toBe("");
      expect(generatedUiGuide).toContain(JSON.stringify(example));
    }
  });
});
