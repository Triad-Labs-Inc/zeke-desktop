import { EditorState, TextSelection } from "@tiptap/pm/state";
import {
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
  studioSlidesDeckOnly,
} from "@zeke/shared/studioSlidesCommands";
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  type StudioSlideTextParagraph,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import {
  droppedSpaces,
  rebasedChangeCommands,
  sameSlideText,
  slideTextChangeCommands,
  slideTextDoc,
  slideTextParagraphs,
  slideTextSchema,
  slideTextTransactionCommands,
} from "../src/renderer/lib/slideText.ts";

const target = { slideId: "slide-1", elementId: "box" };

const deckOf = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      elements: [{ id: "box", kind: "text", x: 0, y: 0, width: 400, height: 200, paragraphs }],
    },
  ],
});

/** The box's paragraphs after the commands run on the deck. */
const applied = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  commands: ReadonlyArray<StudioSlidesCommand>,
) => {
  const result = applyStudioSlidesCommands(deckOf(paragraphs), commands, studioSlidesDeckOnly);
  if (!result.ok) {
    throw new Error(result.message);
  }
  const el = result.deck.slides[0]!.elements[0]!;
  return el.kind === "text" ? el.paragraphs : [];
};

const plain = (...lines: ReadonlyArray<string>): ReadonlyArray<StudioSlideTextParagraph> =>
  lines.map((text) => ({ runs: text.length > 0 ? [{ text }] : [] }));

describe("slide text as a ProseMirror document", () => {
  it("round-trips paragraphs, bullets and run formats", () => {
    const paragraphs: ReadonlyArray<StudioSlideTextParagraph> = [
      { runs: [{ text: "Revenue " }, { text: "grew", bold: true, color: "#c2603f" }] },
      { runs: [], bullet: true },
      {
        runs: [
          { text: "under", underline: true },
          { text: "it", italic: true },
        ],
        bullet: true,
      },
    ];
    expect(slideTextParagraphs(slideTextDoc(paragraphs))).toEqual(paragraphs);
    // A box with no paragraphs is one empty paragraph to edit, and the same box.
    expect(slideTextParagraphs(slideTextDoc([]))).toEqual([{ runs: [] }]);
    expect(sameSlideText([], [{ runs: [] }])).toBe(true);
    expect(sameSlideText([], [{ runs: [], bullet: true }])).toBe(false);
  });

  it("turns each change into range commands that rebuild the same text", () => {
    const cases: ReadonlyArray<
      readonly [ReadonlyArray<StudioSlideTextParagraph>, ReadonlyArray<StudioSlideTextParagraph>]
    > = [
      [plain("Revenue grew"), plain("Revenue grew 18%")],
      [plain("Revenue grew 18%"), plain("Revenue", " grew 18%")],
      [plain("Revenue", "grew"), plain("Revenuegrew")],
      [plain("One", "Two", "Three"), plain("One", "Three")],
      [plain(""), plain("Typed")],
      [[], plain("Typed")],
      [plain("a😀b"), plain("a😁b")],
      [
        [{ runs: [{ text: "One" }], bullet: true }],
        [{ runs: [{ text: "One" }], bullet: true }, { runs: [{ text: "Two", bold: true }] }],
      ],
    ];
    for (const [before, after] of cases) {
      const commands = slideTextChangeCommands(before, after, target);
      expect(commands.map((c) => c.type)).not.toContain("update_element");
      expect(sameSlideText(applied(before, commands), after)).toBe(true);
    }
  });

  it("makes a held change in the deck's newer text, around what the deck changed", () => {
    const cases: ReadonlyArray<
      readonly [start: string, edited: string, deck: string, result: string]
    > = [
      // Typed at the end; the deck added text before it.
      ["Draft", "Draft 画", "Intro Draft", "Intro Draft 画"],
      // Typed at the end; the deck added text at the same place, which stays after it.
      ["Draft", "Draft 画", "Draft, v2", "Draft 画, v2"],
      // A selection replaced; the deck added text before it.
      ["Hello world", "Hello 世界", "Oh, Hello world", "Oh, Hello 世界"],
      // A selection replaced; the deck changed text after it.
      ["Hello world, all", "Hello 世界, all", "Hello world, everyone", "Hello 世界, everyone"],
      // Both changed the same word: the deck's stays, the typed text goes after it.
      ["Hello world", "Hello 世界", "Hello there", "Hello there世界"],
      // A selection replaced; the deck added text where it starts, which stays.
      ["abcd", "aXd", "aZbcd", "aZXd"],
    ];
    for (const [start, edited, deck, result] of cases) {
      const commands = rebasedChangeCommands(plain(start), plain(edited), plain(deck), target);
      expect(applied(plain(deck), commands)).toEqual(plain(result));
    }
  });

  it("moves a held change by the characters the deck changed, not its formats", () => {
    // The deck bolded the whole box while 你 was composed after "Hello".
    const bolded: ReadonlyArray<StudioSlideTextParagraph> = [
      { runs: [{ text: "Hello world", bold: true }] },
    ];
    const commands = rebasedChangeCommands(
      plain("Hello world"),
      plain("Hello你 world"),
      bolded,
      target,
    );
    expect(applied(bolded, commands)).toEqual([
      {
        runs: [{ text: "Hello", bold: true }, { text: "你" }, { text: " world", bold: true }],
      },
    ]);

    // The deck changed one letter on each side of the composed X.
    const twoEdits = rebasedChangeCommands(
      plain("aaa bbb ccc"),
      plain("aaa bXbb ccc"),
      plain("Aaa bbb ccC"),
      target,
    );
    expect(applied(plain("Aaa bbb ccC"), twoEdits)).toEqual(plain("Aaa bXbb ccC"));
  });

  it("keeps the bullets a held change set when the deck moved on", () => {
    const edited: ReadonlyArray<StudioSlideTextParagraph> = [
      { runs: [{ text: "abx" }] },
      { runs: [{ text: "cd" }], bullet: true },
    ];
    const commands = rebasedChangeCommands(plain("ab", "cd"), edited, plain("ab", "cdZ"), target);
    expect(applied(plain("ab", "cdZ"), commands)).toEqual([
      { runs: [{ text: "abx" }] },
      { runs: [{ text: "cdZ" }], bullet: true },
    ]);
  });

  it("keeps a held bullet change on its own paragraph when the deck adds a paragraph where it starts", () => {
    const commands = rebasedChangeCommands(
      [{ runs: [{ text: "a" }], bullet: true }],
      [{ runs: [{ text: "一丁" }] }],
      [
        { runs: [{ text: "A" }], bullet: true },
        { runs: [{ text: "a" }], bullet: true },
      ],
      target,
    );
    expect(
      applied(
        [
          { runs: [{ text: "A" }], bullet: true },
          { runs: [{ text: "a" }], bullet: true },
        ],
        commands,
      ),
    ).toEqual([{ runs: [{ text: "A" }], bullet: true }, { runs: [{ text: "一丁" }] }]);
  });

  it("never splits a character made of two code units", () => {
    const commands = slideTextChangeCommands(plain("a😀b"), plain("a😁b"), target);
    expect(commands).toEqual([
      expect.objectContaining({
        type: "delete_text",
        range: { start: { paragraph: 0, offset: 1 }, end: { paragraph: 0, offset: 3 } },
      }),
      expect.objectContaining({ type: "insert_text", text: "😁" }),
    ]);
  });

  it("reads typing, formatting and bullets from transactions", () => {
    const state = EditorState.create({ doc: slideTextDoc(plain("Revenue grew", "Next")) });
    const typed = state.tr.insertText(" 18%", 13);
    expect(slideTextTransactionCommands(typed, target)).toEqual({
      typing: true,
      commands: [
        {
          type: "insert_text",
          ...target,
          at: { paragraph: 0, offset: 12 },
          text: " 18%",
          format: {},
        },
      ],
    });

    const bold = state.tr.addMark(2, 8, slideTextSchema.marks.bold.create());
    expect(slideTextTransactionCommands(bold, target)).toEqual({
      typing: false,
      commands: [
        {
          type: "format_text",
          ...target,
          range: { start: { paragraph: 0, offset: 1 }, end: { paragraph: 0, offset: 7 } },
          format: { bold: true },
        },
      ],
    });

    const bullet = state.tr.setNodeAttribute(14, "bullet", true);
    expect(slideTextTransactionCommands(bullet, target).commands).toEqual([
      { type: "set_bullets", ...target, fromParagraph: 1, toParagraph: 1, bullet: true },
    ]);

    // Selecting is not a change.
    const select = state.tr.setSelection(TextSelection.create(state.doc, 3));
    expect(slideTextTransactionCommands(select, target).commands).toEqual([]);
  });

  it("names the spaces the slide does not draw", () => {
    expect(droppedSpaces("  lead and   gap  ", [])).toEqual([
      [0, 2],
      [11, 13],
      [16, 18],
    ]);
    // The space a line wraps at is dropped whole.
    expect(droppedSpaces("one two three", [8])).toEqual([[7, 8]]);
  });
});
