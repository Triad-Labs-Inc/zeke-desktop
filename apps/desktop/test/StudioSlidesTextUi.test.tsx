// @vitest-environment jsdom
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  type StudioSlideTextElement,
  type StudioSlideTextParagraph,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EditorView } from "@tiptap/pm/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  browserBaselineInLine,
  fallbackFontExtent,
} from "../src/renderer/components/studio/studio-slides-text-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesSave,
  type StudioSlidesSession,
} from "../src/renderer/lib/studioSlidesSession.ts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { installDialogShims } from "./fakeZeke.tsx";
import { refuseSlidesImages } from "./studioSlidesFixtures.ts";

installDialogShims();

// jsdom has no font loading; Electron's window always does.
Object.defineProperty(document, "fonts", {
  configurable: true,
  value: Object.assign(new EventTarget(), { ready: Promise.resolve(), check: () => true }),
});
// jsdom has no layout: no point on the page finds a text position.
document.elementFromPoint = () => null;
Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
Range.prototype.getBoundingClientRect = () => new DOMRect();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const box = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>): StudioSlideTextElement => ({
  id: "box",
  kind: "text",
  x: 100,
  y: 100,
  width: 400,
  height: 300,
  fontSize: 24,
  paragraphs,
});

const deckWith = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  changes: Partial<StudioSlideTextElement> = {},
): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "slide-1", elements: [{ ...box(paragraphs), ...changes }] }],
});

const plain = (...lines: ReadonlyArray<string>): ReadonlyArray<StudioSlideTextParagraph> =>
  lines.map((text) => ({ runs: [{ text }] }));

/** Renders the editor on a deck with one text box, with every command it applies recorded. */
const renderBox = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  changes: Partial<StudioSlideTextElement> = {},
) => {
  const session = createStudioSlidesSession({
    assetIds: [],
    deck: deckWith(paragraphs, changes),
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: vi.fn<StudioSlidesSave>(async () => ({ ok: true, versionId: "ver-2", versionNumber: 2 })),
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    saveDelayMs: 60_000,
  });
  const applied: Array<ReadonlyArray<StudioSlidesCommand>> = [];
  const apply = session.apply;
  const recording: StudioSlidesSession = {
    ...session,
    apply: (commands, options) => {
      applied.push(commands);
      return apply(commands, options);
    },
  };
  render(
    <StudioSlidesEditor
      session={recording}
      title="Deck"
      subtitle="Studio · Only you"
      charts={[]}
      assetIds={[]}
      resolvedAssets={{}}
      exporting={false}
      onExportPdf={async () => undefined}
      onExportPptx={async () => undefined}
    />,
  );
  const paragraphsNow = () => {
    const el = session.getSnapshot().deck.slides[0]!.elements[0]!;
    return el.kind === "text" ? el.paragraphs : [];
  };
  return { session, applied, paragraphsNow };
};

const stage = () => screen.getByTestId("slides-stage");
const textEditor = () => screen.getByRole("textbox", { name: "Text box" });
const key = (target: Element, init: Parameters<typeof fireEvent.keyDown>[1]) =>
  fireEvent.keyDown(target, init);

/** Selects the box with Tab and starts editing it with Enter, the caret at the end. */
const startEditing = () => {
  stage().focus();
  key(stage(), { key: "Tab" });
  key(stage(), { key: "Enter" });
  return textEditor();
};

/** Lets ProseMirror read what changed in its DOM, as after a key press in a browser. */
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

/** A text node of a paragraph in the editor. */
const textIn = (paragraph: number): Text => {
  const walker = document.createTreeWalker(
    textEditor().querySelectorAll("p")[paragraph]!,
    NodeFilter.SHOW_TEXT,
  );
  const node = walker.nextNode();
  if (!(node instanceof Text)) {
    throw new Error(`Paragraph ${paragraph} has no text.`);
  }
  return node;
};

/** Selects text in the editor the way a drag would, then lets the editor read it. */
const selectText = async (
  from: readonly [paragraph: number, offset: number],
  to: readonly [paragraph: number, offset: number],
) => {
  const range = document.createRange();
  range.setStart(textIn(from[0]), from[1]);
  range.setEnd(textIn(to[0]), to[1]);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  await settle();
};

/** Types where the text node is, as the browser does before the editor reads it. */
const typeInto = async (paragraph: number, offset: number, text: string) => {
  const node = textIn(paragraph);
  node.insertData(offset, text);
  const selection = document.getSelection()!;
  selection.collapse(node, offset + text.length);
  await settle();
};

const undo = () => key(textEditor(), { key: "z", ctrlKey: true });
const redo = () => key(textEditor(), { key: "z", ctrlKey: true, shiftKey: true });

/** A stretch of one line drawn with one format. */
interface LineSegment {
  readonly text: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly color: string | null;
}

/** One line of a text box as drawn: its text by format, where its baseline starts, and how it is anchored. */
interface DrawnLine {
  readonly segments: ReadonlyArray<LineSegment>;
  readonly x: number;
  readonly y: number;
  readonly anchor: string;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** Joins neighbouring stretches of one format and drops empty ones. */
const joinSegments = (segments: ReadonlyArray<LineSegment>): ReadonlyArray<LineSegment> => {
  const joined: Array<LineSegment> = [];
  for (const segment of segments) {
    const last = joined.at(-1);
    if (segment.text.length === 0) {
      continue;
    }
    if (
      last !== undefined &&
      last.bold === segment.bold &&
      last.italic === segment.italic &&
      last.underline === segment.underline &&
      last.color === segment.color
    ) {
      joined[joined.length - 1] = { ...last, text: last.text + segment.text };
    } else {
      joined.push(segment);
    }
  }
  return joined;
};

/** The lines and bullet glyphs the slide's SVG draws for the box. */
const canvasLines = () => {
  const drawn = stage().querySelector('g[data-element-id="box"]')!;
  const texts = [...drawn.querySelectorAll("text")];
  const lines: Array<DrawnLine> = texts
    .filter((text) => text.textContent !== "●")
    .map((text) => ({
      segments: joinSegments(
        [...text.childNodes].map((node) => {
          const tspan = node instanceof Element ? node : null;
          return {
            text: node.textContent ?? "",
            bold: tspan?.getAttribute("font-weight") === "700",
            italic: tspan?.getAttribute("font-style") === "italic",
            underline: tspan?.getAttribute("text-decoration") === "underline",
            color: tspan?.getAttribute("fill") ?? null,
          };
        }),
      ),
      x: round(Number(text.getAttribute("x"))),
      y: round(Number(text.getAttribute("y"))),
      anchor: text.getAttribute("text-anchor") ?? "start",
    }));
  const glyphs = texts
    .filter((text) => text.textContent === "●")
    .map((text) => ({
      x: round(Number(text.getAttribute("x"))),
      y: round(Number(text.getAttribute("y"))),
    }));
  return { lines, glyphs };
};

const px = (value: string) => Number.parseFloat(value);

/**
 * The lines and bullet glyphs the editor shows, placed as a browser lays
 * out its DOM and style: lines end at the slide's line-break widgets, hidden
 * spaces take no room, each line is one line-height tall, a paragraph's own
 * top margin is a bullet gap, and the baseline sits where a browser puts it.
 */
const editorLines = () => {
  const frame = screen.getByTestId("slides-text-editor");
  const editor = textEditor();
  const style = editor.style;
  const left = px(frame.style.left);
  const top = px(frame.style.top);
  const width = px(frame.style.width);
  const lineHeight = px(style.lineHeight);
  const baseline = browserBaselineInLine(lineHeight, px(style.fontSize), fallbackFontExtent);
  const padding = px(style.paddingLeft);
  const bulletIndent = px(style.getPropertyValue("--bullet-indent"));
  const anchors: Record<string, string> = { left: "start", center: "middle", right: "end" };

  const lines: Array<DrawnLine> = [];
  const glyphs: Array<{ x: number; y: number }> = [];
  let lineTop = top + px(style.marginTop);
  for (const p of editor.querySelectorAll("p")) {
    lineTop += px(p.style.marginTop || "0");
    const bullet = p.hasAttribute("data-bullet");
    const anchor = bullet ? "start" : (anchors[style.textAlign] ?? "start");
    const x =
      anchor === "middle"
        ? left + width / 2
        : anchor === "end"
          ? left + width - padding
          : left + padding + (bullet ? bulletIndent : 0);
    if (bullet) {
      const glyphBaseline = browserBaselineInLine(
        lineHeight,
        px(style.getPropertyValue("--bullet-size")),
        fallbackFontExtent,
      );
      glyphs.push({
        x: round(left + padding + px(style.getPropertyValue("--bullet-left"))),
        y: round(lineTop + px(style.getPropertyValue("--bullet-top")) + glyphBaseline),
      });
    }
    let segments: Array<LineSegment> = [];
    const endLine = () => {
      lines.push({
        segments: joinSegments(segments),
        x: round(x),
        y: round(lineTop + baseline),
        anchor,
      });
      segments = [];
      lineTop += lineHeight;
    };
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node instanceof HTMLBRElement && node.classList.contains("ProseMirror-widget")) {
        endLine();
      } else if (
        node instanceof Text &&
        node.parentElement?.closest(".slide-text-dropped-space") === null
      ) {
        const inside = (selector: string) => {
          const found = node.parentElement?.closest(selector);
          return found !== null && found !== undefined && p.contains(found);
        };
        segments.push({
          text: node.data,
          bold: inside("strong"),
          italic: inside("em"),
          underline: inside("u"),
          color:
            node.parentElement?.closest("span[data-color]")?.getAttribute("data-color") ?? null,
        });
      }
    }
    endLine();
  }
  return { lines, glyphs };
};

/**
 * The edited box and the slide's own drawing of it say the same, line by
 * line: the text of each line, so where each wraps; its bold, italic,
 * underlined and coloured stretches; its alignment and where its baseline
 * starts; and each bullet glyph. While editing, the slide keeps drawing the
 * box, hidden, so both can be read.
 */
const expectEditorMatchesCanvas = () => {
  expect(editorLines()).toEqual(canvasLines());
};

describe("inline text editing on a slide", () => {
  it("starts with Enter or a double-click, ends with Escape or a press outside, and hides the box's own text", async () => {
    renderBox(plain("Revenue grew"));
    const editor = startEditing();
    expect(document.activeElement).toBe(editor);
    expect(screen.getByTestId("slides-edit-frame")).toBeTruthy();
    expect(stage().querySelector('g[data-element-id="box"] g[display="none"]')).not.toBeNull();
    expectEditorMatchesCanvas();

    // Escape ends editing and selects the box again; the deck stays open.
    key(editor, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Text box" })).toBeNull();
    expect(document.activeElement).toBe(stage());
    expect(screen.getByText("Text box, Revenue grew selected")).toBeTruthy();

    // A double-click starts again; a press on the slide outside the box ends it.
    vi.spyOn(stage(), "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, studioSlideWidth, studioSlideHeight),
    );
    stage().setPointerCapture = () => undefined;
    fireEvent.doubleClick(stage(), { clientX: 150, clientY: 150 });
    expect(textEditor()).toBeTruthy();
    fireEvent.pointerDown(stage(), { button: 0, clientX: 900, clientY: 600, pointerId: 1 });
    expect(screen.queryByRole("textbox", { name: "Text box" })).toBeNull();
  });

  it.each([
    { align: "center", verticalAlign: "middle" },
    { align: "right", verticalAlign: "bottom" },
    { align: "left", verticalAlign: "top" },
  ] as const)(
    "draws the edited box line for line as the slide does: $align, $verticalAlign",
    (alignment) => {
      renderBox(
        [
          {
            runs: [
              { text: "Revenue grew " },
              { text: "18%", bold: true, color: "#c2410c" },
              { text: " in Q4, ahead of plan and well ahead of last year", italic: true },
            ],
          },
          { runs: [{ text: "Margins held", underline: true }], bullet: true },
          { runs: [] },
          { runs: [{ text: "Hiring slowed in every team but sales and support" }] },
        ],
        { ...alignment, lineHeight: 1.5 },
      );
      startEditing();
      const { lines, glyphs } = canvasLines();
      expect(lines.length).toBeGreaterThan(5);
      expect(glyphs).toHaveLength(1);
      expectEditorMatchesCanvas();
    },
  );

  it("sends typing as inserts and deletes of ranges, one undo step per burst", async () => {
    const { applied, paragraphsNow } = renderBox(plain("Revenue grew"));
    startEditing();
    await typeInto(0, 12, " 18%");
    expect(paragraphsNow()).toEqual(plain("Revenue grew 18%"));
    for (const commands of applied) {
      for (const command of commands) {
        expect(["insert_text", "delete_text"]).toContain(command.type);
      }
    }
    expect(applied.flat()).toContainEqual(
      expect.objectContaining({
        type: "insert_text",
        at: { paragraph: 0, offset: 12 },
        text: " 18%",
      }),
    );

    // Deleting is a range, never the whole text again.
    textIn(0).deleteData(0, 8);
    document.getSelection()!.collapse(textIn(0), 0);
    await settle();
    expect(paragraphsNow()).toEqual(plain("grew 18%"));
    expect(applied.at(-1)).toEqual([
      expect.objectContaining({
        type: "delete_text",
        range: { start: { paragraph: 0, offset: 0 }, end: { paragraph: 0, offset: 8 } },
      }),
    ]);

    // Both edits came in one burst: one undo takes them back.
    undo();
    expect(paragraphsNow()).toEqual(plain("Revenue grew"));
    expect(textEditor().textContent).toBe("Revenue grew");
    redo();
    expect(paragraphsNow()).toEqual(plain("grew 18%"));
    expect(textEditor().textContent).toBe("grew 18%");
    expectEditorMatchesCanvas();
  });

  it("sends an input method's composed text once, when the composition ends", async () => {
    const { applied, paragraphsNow } = renderBox(plain("Hello", "World"));
    const editor = startEditing();
    await selectText([0, 5], [0, 5]);
    const before = applied.length;
    const lineBreaks = () => editor.querySelectorAll("br.ProseMirror-widget").length;
    const breaksBefore = lineBreaks();

    fireEvent.compositionStart(editor, { data: "" });
    // Each step of the composition replaces the text being composed, as a Japanese IME does.
    const composing = textIn(0);
    // Long enough to wrap: the slide's line breaks wait for the composition to end.
    for (const step of [
      " n",
      " に",
      " にほ",
      " にほんご",
      " にほんごのぶんしょうをにゅうりょくするれんしゅう",
    ]) {
      composing.data = `Hello${step}`;
      document.getSelection()!.collapse(composing, composing.data.length);
      await settle();
    }
    expect(applied).toHaveLength(before);
    expect(paragraphsNow()).toEqual(plain("Hello", "World"));
    expect(lineBreaks()).toBe(breaksBefore);

    const composed = " 日本語の文章を入力する練習をしています";
    composing.data = `Hello${composed}`;
    document.getSelection()!.collapse(composing, composing.data.length);
    fireEvent.compositionEnd(editor, { data: composed.trim() });
    // Once for ProseMirror to read the last change, once for the composition's end, which waits on it.
    await settle();
    await settle();
    expect(paragraphsNow()).toEqual(plain(`Hello${composed}`, "World"));
    expect(applied.slice(before)).toEqual([
      [
        expect.objectContaining({
          type: "insert_text",
          at: { paragraph: 0, offset: 5 },
          text: composed,
        }),
      ],
    ]);
    expect(lineBreaks()).toBeGreaterThan(breaksBefore);
    expectEditorMatchesCanvas();

    // The composition is one undo step.
    undo();
    expect(paragraphsNow()).toEqual(plain("Hello", "World"));
  });

  it("leaves a composition alone when the deck changes while it runs, then adds the composed text to the deck's", async () => {
    const { session, paragraphsNow } = renderBox(plain("Draft"));
    const editor = startEditing();
    fireEvent.compositionStart(editor, { data: "" });
    const composing = textIn(0);
    composing.data = "Draft か";
    document.getSelection()!.collapse(composing, composing.data.length);
    await settle();
    act(() => {
      session.receiveVersion({
        assetIds: [],
        deck: deckWith(plain("Draft, v2")),
        versionId: "ver-2",
        versionNumber: 2,
      });
    });
    expect(textIn(0)).toBe(composing);
    expect(textEditor().textContent).toBe("Draft か");

    composing.data = "Draft 画";
    fireEvent.compositionEnd(editor, { data: "画" });
    // Once for ProseMirror to read the last change, once for the composition's end, which waits on it.
    await settle();
    await settle();
    expect(paragraphsNow()).toEqual(plain("Draft 画, v2"));
    expect(textEditor().textContent).toBe("Draft 画, v2");
  });

  it("sends a composition's text when editing ends before the composition is sent", async () => {
    const { session, applied, paragraphsNow } = renderBox(plain("Draft"));
    vi.spyOn(stage(), "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, studioSlideWidth, studioSlideHeight),
    );
    stage().setPointerCapture = () => undefined;
    const editor = startEditing();
    const before = applied.length;
    fireEvent.compositionStart(editor, { data: "" });
    const composing = textIn(0);
    composing.data = "Draft 画";
    document.getSelection()!.collapse(composing, composing.data.length);
    await settle();
    // A press on the slide right after the composition ends, before its text is sent.
    fireEvent.compositionEnd(editor, { data: "画" });
    fireEvent.pointerDown(stage(), { button: 0, clientX: 900, clientY: 600, pointerId: 1 });
    expect(screen.queryByRole("textbox", { name: "Text box" })).toBeNull();
    await settle();
    expect(paragraphsNow()).toEqual(plain("Draft 画"));
    expect(applied).toHaveLength(before + 1);
    act(() => session.undo());
    expect(paragraphsNow()).toEqual(plain("Draft"));
  });

  it("drops an unsent composition, without a notice, when a new version removes its box", async () => {
    const { session, applied } = renderBox(plain("Draft"));
    const editor = startEditing();
    const before = applied.length;
    fireEvent.compositionStart(editor, { data: "" });
    const composing = textIn(0);
    composing.data = "Draft 画";
    document.getSelection()!.collapse(composing, composing.data.length);
    await settle();
    act(() => {
      session.receiveVersion({
        assetIds: [],
        deck: { ...deckWith([]), slides: [{ id: "slide-1", elements: [] }] },
        versionId: "ver-2",
        versionNumber: 2,
      });
    });
    expect(screen.queryByRole("textbox", { name: "Text box" })).toBeNull();
    expect(applied).toHaveLength(before);
    // No notice that the change was refused.
    expect(screen.queryAllByRole("status").map((status) => status.textContent)).toEqual([""]);
  });

  it("adds an unsent composition to the newer text when a new version ends editing", async () => {
    const { session } = renderBox(plain("Draft"));
    const editor = startEditing();
    fireEvent.compositionStart(editor, { data: "" });
    const composing = textIn(0);
    composing.data = "Draft 画";
    document.getSelection()!.collapse(composing, composing.data.length);
    await settle();
    // A slide added before the box's moves it off the slide shown, which ends editing.
    const newer = deckWith(plain("Intro Draft"));
    act(() => {
      session.receiveVersion({
        assetIds: [],
        deck: { ...newer, slides: [{ id: "slide-0", elements: [] }, ...newer.slides] },
        versionId: "ver-2",
        versionNumber: 2,
      });
    });
    expect(screen.queryByRole("textbox", { name: "Text box" })).toBeNull();
    const el = session.getSnapshot().deck.slides[1]!.elements[0]!;
    expect(el.kind === "text" ? el.paragraphs : []).toEqual(plain("Intro Draft 画"));
  });

  it("adds composed text where it was typed when the deck takes text before it mid-composition", async () => {
    const { session, paragraphsNow } = renderBox(plain("Draft"));
    const editor = startEditing();
    fireEvent.compositionStart(editor, { data: "" });
    const composing = textIn(0);
    composing.data = "Draft か";
    document.getSelection()!.collapse(composing, composing.data.length);
    await settle();
    act(() => {
      session.receiveVersion({
        assetIds: [],
        deck: deckWith(plain("Intro Draft")),
        versionId: "ver-2",
        versionNumber: 2,
      });
    });
    composing.data = "Draft 画";
    fireEvent.compositionEnd(editor, { data: "画" });
    // Once for ProseMirror to read the last change, once for the composition's end, which waits on it.
    await settle();
    await settle();
    expect(paragraphsNow()).toEqual(plain("Intro Draft 画"));
    expect(textEditor().textContent).toBe("Intro Draft 画");
  });

  it("formats a range, with undo and redo, and the toolbar shows it", async () => {
    const { applied, paragraphsNow } = renderBox(plain("Revenue grew 18% in Q4"));
    startEditing();
    await selectText([0, 13], [0, 16]);
    key(textEditor(), { key: "b", ctrlKey: true });
    const bold = [
      { runs: [{ text: "Revenue grew " }, { text: "18%", bold: true }, { text: " in Q4" }] },
    ];
    expect(paragraphsNow()).toEqual(bold);
    expect(applied.at(-1)).toEqual([
      expect.objectContaining({
        type: "format_text",
        range: { start: { paragraph: 0, offset: 13 }, end: { paragraph: 0, offset: 16 } },
        format: { bold: true },
      }),
    ]);
    expect(screen.getByRole("button", { name: "Bold" }).getAttribute("aria-pressed")).toBe("true");
    expectEditorMatchesCanvas();

    // The toolbar acts on the same selection.
    fireEvent.click(screen.getByRole("button", { name: "Italic" }));
    expect(paragraphsNow()[0]!.runs[1]).toEqual({ text: "18%", bold: true, italic: true });
    expectEditorMatchesCanvas();

    undo();
    expect(paragraphsNow()).toEqual(bold);
    undo();
    expect(paragraphsNow()).toEqual(plain("Revenue grew 18% in Q4"));
    expect(textEditor().querySelector("strong")).toBeNull();
    redo();
    expect(paragraphsNow()).toEqual(bold);
    expect(textEditor().querySelector("strong")?.textContent).toBe("18%");
    expectEditorMatchesCanvas();
  });

  it("splits and joins paragraphs, with undo and redo", async () => {
    const { applied, paragraphsNow } = renderBox(plain("Revenue grew 18%"));
    startEditing();
    await selectText([0, 12], [0, 12]);
    key(textEditor(), { key: "Enter" });
    expect(paragraphsNow()).toEqual(plain("Revenue grew", " 18%"));
    expect(applied.at(-1)).toEqual([
      expect.objectContaining({
        type: "insert_text",
        at: { paragraph: 0, offset: 12 },
        text: "\n",
      }),
    ]);
    expectEditorMatchesCanvas();

    undo();
    expect(paragraphsNow()).toEqual(plain("Revenue grew 18%"));
    expect(textEditor().querySelectorAll("p")).toHaveLength(1);
    redo();
    expect(paragraphsNow()).toEqual(plain("Revenue grew", " 18%"));
    expect(textEditor().querySelectorAll("p")).toHaveLength(2);

    // Backspace at the start of the second paragraph joins them again.
    await selectText([1, 0], [1, 0]);
    key(textEditor(), { key: "Backspace" });
    expect(paragraphsNow()).toEqual(plain("Revenue grew 18%"));
    expect(applied.at(-1)).toEqual([
      expect.objectContaining({
        type: "delete_text",
        range: { start: { paragraph: 0, offset: 12 }, end: { paragraph: 1, offset: 0 } },
      }),
    ]);
    expectEditorMatchesCanvas();
    undo();
    expect(paragraphsNow()).toEqual(plain("Revenue grew", " 18%"));
    redo();
    expect(paragraphsNow()).toEqual(plain("Revenue grew 18%"));
    expectEditorMatchesCanvas();
  });

  it("toggles bullets on alternating lines, with undo and redo", async () => {
    const { applied, paragraphsNow } = renderBox(plain("One", "Two", "Three", "Four"));
    startEditing();
    const bulletOn = async (paragraph: number) => {
      await selectText([paragraph, 1], [paragraph, 1]);
      key(textEditor(), { key: "L", ctrlKey: true, shiftKey: true });
    };
    await bulletOn(0);
    await bulletOn(2);
    const alternating = [
      { runs: [{ text: "One" }], bullet: true },
      { runs: [{ text: "Two" }] },
      { runs: [{ text: "Three" }], bullet: true },
      { runs: [{ text: "Four" }] },
    ];
    expect(paragraphsNow()).toEqual(alternating);
    expect(applied.at(-1)).toEqual([
      expect.objectContaining({
        type: "set_bullets",
        fromParagraph: 2,
        toParagraph: 2,
        bullet: true,
      }),
    ]);
    expectEditorMatchesCanvas();

    // The toolbar's Bullets takes a selection over two lines: one has a bullet, so both get one.
    await selectText([1, 0], [2, 2]);
    fireEvent.click(screen.getByRole("button", { name: "Bullets" }));
    expect(paragraphsNow().map((p) => p.bullet === true)).toEqual([true, true, true, false]);
    expectEditorMatchesCanvas();

    undo();
    expect(paragraphsNow()).toEqual(alternating);
    undo();
    undo();
    expect(paragraphsNow()).toEqual(plain("One", "Two", "Three", "Four"));
    expect(textEditor().querySelectorAll("p[data-bullet]")).toHaveLength(0);
    redo();
    redo();
    expect(paragraphsNow()).toEqual(alternating);
    expect(textEditor().querySelectorAll("p[data-bullet]")).toHaveLength(2);
    expectEditorMatchesCanvas();
  });

  it("keeps a bullet turned on in an empty box while editing it", () => {
    const { paragraphsNow } = renderBox([]);
    startEditing();
    fireEvent.click(screen.getByRole("button", { name: "Bullets" }));
    expect(paragraphsNow()).toEqual([{ runs: [], bullet: true }]);

    key(textEditor(), { key: "Escape" });
    key(stage(), { key: "Enter" });
    expect(textEditor().querySelectorAll("p[data-bullet]")).toHaveLength(1);

    undo();
    expect(paragraphsNow()).toEqual([]);
  });

  it("keeps a bullet turned on in an empty box with the box selected", () => {
    const { paragraphsNow } = renderBox([]);
    stage().focus();
    key(stage(), { key: "Tab" });
    key(stage(), { key: "L", metaKey: true, shiftKey: true });
    expect(paragraphsNow()).toEqual([{ runs: [], bullet: true }]);
  });

  it("keeps paragraphs and line breaks from an outside paste and drops all its formatting", async () => {
    const { paragraphsNow } = renderBox(plain("Start"));
    const editor = startEditing();
    const clipboardData = {
      types: ["text/html", "text/plain"],
      getData: (type: string) =>
        type === "text/html"
          ? '<p style="color: red; font-family: Papyrus"><b>Bold</b> and <span style="color: red" data-color="#ff0000">red</span><br>next</p><ul><li><u>item</u></li></ul><p data-bullet><i>last</i></p>'
          : "",
    };
    fireEvent.paste(editor, { clipboardData });
    await settle();
    expect(paragraphsNow()).toEqual(plain("StartBold and red", "next", "item", "last"));
    expect(textEditor().querySelector("strong, em, u, span[data-color]")).toBeNull();
    expectEditorMatchesCanvas();
  });

  it("copies plain text a line per paragraph, and a copy from a slide text box keeps its formatting", async () => {
    const copied: ReadonlyArray<StudioSlideTextParagraph> = [
      {
        runs: [
          { text: "Bold", bold: true },
          { text: " red", color: "#112233" },
        ],
      },
      { runs: [{ text: "next", italic: true }], bullet: true },
    ];
    const { paragraphsNow } = renderBox([...copied, ...plain("End")]);
    const editor = startEditing();
    await selectText([0, 0], [1, 4]);
    const clipboard = new Map<string, string>();
    const clipboardData = {
      get types() {
        return [...clipboard.keys()];
      },
      clearData: () => clipboard.clear(),
      setData: (type: string, value: string) => clipboard.set(type, value),
      getData: (type: string) => clipboard.get(type) ?? "",
    };
    fireEvent.copy(editor, { clipboardData });
    expect(clipboard.get("text/plain")).toBe("Bold red\nnext");
    // Every paragraph of the copy is marked as ours, not only the first.
    const copiedHtml = new DOMParser().parseFromString(clipboard.get("text/html")!, "text/html");
    const tops = [...copiedHtml.body.children];
    expect(tops.map((top) => top.tagName)).toEqual(["P", "P"]);
    expect(tops.every((top) => top.hasAttribute("data-zeke-slide-text"))).toBe(true);

    await selectText([2, 3], [2, 3]);
    fireEvent.paste(editor, { clipboardData });
    await settle();
    expect(paragraphsNow()).toEqual([
      ...copied,
      { runs: [{ text: "End" }, { text: "Bold", bold: true }, { text: " red", color: "#112233" }] },
      { runs: [{ text: "next", italic: true }], bullet: true },
    ]);
    expectEditorMatchesCanvas();
  });

  it("drops the formatting of a copy from another ProseMirror editor, as the chat composer's", async () => {
    const { paragraphsNow } = renderBox(plain("Start"));
    const editor = startEditing();
    const clipboardData = {
      types: ["text/html", "text/plain"],
      getData: (type: string) =>
        type === "text/html"
          ? '<p data-pm-slice="1 1 []"><strong>Bold</strong> <em>slanted</em></p>'
          : "",
    };
    fireEvent.paste(editor, { clipboardData });
    await settle();
    expect(paragraphsNow()).toEqual(plain("StartBold slanted"));
  });

  it("keeps the formatting of text dragged within the box", async () => {
    const { paragraphsNow } = renderBox([
      { runs: [{ text: "Bold", bold: true }, { text: " end" }] },
    ]);
    const editor = startEditing();
    await selectText([0, 0], [0, 4]);
    const dragged = new Map<string, string>();
    const dataTransfer = {
      files: [],
      get types() {
        return [...dragged.keys()];
      },
      clearData: () => dragged.clear(),
      setData: (type: string, value: string) => dragged.set(type, value),
      getData: (type: string) => dragged.get(type) ?? "",
    };
    fireEvent.dragStart(editor, { dataTransfer });
    // jsdom has no layout: the drop lands at the end of the text.
    vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue({
      pos: 9,
      inside: -1,
      affinity: 0,
    });
    fireEvent.drop(editor, { dataTransfer });
    await settle();
    expect(paragraphsNow()).toEqual([{ runs: [{ text: " end" }, { text: "Bold", bold: true }] }]);
  });

  it("pastes the text of a copy whose colour the deck does not take, without that colour", async () => {
    const { paragraphsNow } = renderBox(plain("Start"));
    const editor = startEditing();
    const clipboardData = {
      types: ["text/html", "text/plain"],
      getData: (type: string) =>
        type === "text/html"
          ? '<p data-pm-slice="1 1 []" data-zeke-slide-text> <span data-color="#abc">short</span> <span data-color="#11223344">alpha</span></p>'
          : "",
    };
    fireEvent.paste(editor, { clipboardData });
    await settle();
    expect(paragraphsNow()).toEqual(plain("Start short alpha"));
  });

  it("takes a custom colour only as the deck takes it, writing out a short one", async () => {
    const { session, applied } = renderBox(plain("Revenue"));
    stage().focus();
    key(stage(), { key: "Tab" });
    const customColour = async (typed: string) => {
      if (screen.queryByRole("textbox", { name: "Custom colour" }) === null) {
        fireEvent.click(screen.getByRole("button", { name: "Text colour" }));
      }
      const field = await screen.findByRole("textbox", { name: "Custom colour" });
      fireEvent.change(field, { target: { value: typed } });
      key(field, { key: "Enter" });
    };
    await customColour("#11223344");
    expect(applied).toHaveLength(0);
    await customColour("#abc");
    const el = session.getSnapshot().deck.slides[0]!.elements[0]!;
    expect(el.kind === "text" ? el.color : null).toBe("#aabbcc");
  });

  it("shows the colour chosen for a whole box as the box's text colour", async () => {
    renderBox(plain("Revenue"));
    stage().focus();
    key(stage(), { key: "Tab" });
    const accent = `Accent, ${defaultStudioSlideTheme.accent}`;
    fireEvent.click(screen.getByRole("button", { name: "Text colour" }));
    fireEvent.click(await screen.findByRole("button", { name: accent }));
    fireEvent.click(screen.getByRole("button", { name: "Text colour" }));
    const swatch = await screen.findByRole("button", { name: accent });
    expect(swatch.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows a box's own colour while editing text that has none", async () => {
    renderBox(plain("Revenue"), { color: defaultStudioSlideTheme.accent });
    startEditing();
    fireEvent.click(screen.getByRole("button", { name: "Text colour" }));
    const swatch = await screen.findByRole("button", {
      name: `Accent, ${defaultStudioSlideTheme.accent}`,
    });
    expect(swatch.getAttribute("aria-pressed")).toBe("true");
  });

  it("formats a whole selected box from the keyboard and the toolbar", () => {
    const { paragraphsNow, session } = renderBox(plain("One", "Two"));
    stage().focus();
    key(stage(), { key: "Tab" });
    key(stage(), { key: "b", metaKey: true });
    expect(paragraphsNow()).toEqual([
      { runs: [{ text: "One", bold: true }] },
      { runs: [{ text: "Two", bold: true }] },
    ]);
    key(stage(), { key: "L", metaKey: true, shiftKey: true });
    expect(paragraphsNow().every((p) => p.bullet === true)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Size, 24" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "48" }));
    const el = session.getSnapshot().deck.slides[0]!.elements[0]!;
    expect(el.kind === "text" ? el.fontSize : null).toBe(48);
  });

  it("shows the overflow warning as typing fills the box", async () => {
    renderBox(plain("Short"));
    startEditing();
    expect(screen.queryByTestId("slides-overflow-badge")).toBeNull();
    await typeInto(0, 5, " and then many more words ".repeat(40));
    expect(screen.getByTestId("slides-overflow-badge").textContent).toContain("1 overflow");
    expectEditorMatchesCanvas();
  });

  it("takes an agent's newer version while nothing is unsaved, and never replaces unsaved typing", async () => {
    const { session, paragraphsNow } = renderBox(plain("Draft"));
    startEditing();
    act(() => {
      session.receiveVersion({
        assetIds: [],
        deck: deckWith(plain("Agent text")),
        versionId: "ver-2",
        versionNumber: 2,
      });
    });
    expect(textEditor().textContent).toBe("Agent text");

    await typeInto(0, 10, "!");
    expect(paragraphsNow()).toEqual(plain("Agent text!"));
    act(() => {
      session.receiveVersion({
        assetIds: [],
        deck: deckWith(plain("Newer")),
        versionId: "ver-3",
        versionNumber: 3,
      });
    });
    // The person's change stays; the conflict banner asks what to do.
    expect(textEditor().textContent).toBe("Agent text!");
    expect(screen.getByTestId("decks-conflict-banner")).toBeTruthy();
  });

  it("shows Bold on for a bold box, and Bold off makes the box regular", () => {
    const { session } = renderBox(plain("Revenue grew"), { fontWeight: "bold" });
    startEditing();
    const bold = screen.getByRole("button", { name: "Bold" });
    expect(bold.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(bold);
    const el = session.getSnapshot().deck.slides[0]!.elements[0]!;
    expect(el.kind === "text" ? el.fontWeight : null).toBe("normal");
    expect(screen.getByRole("button", { name: "Bold" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("turns a bold box regular with ⌘B while editing it, as the toolbar's Bold does", async () => {
    const { session, paragraphsNow } = renderBox(plain("Revenue grew"), { fontWeight: "bold" });
    startEditing();
    await selectText([0, 0], [0, 7]);
    key(textEditor(), { key: "b", metaKey: true });
    const el = session.getSnapshot().deck.slides[0]!.elements[0]!;
    expect(el.kind === "text" ? el.fontWeight : null).toBe("normal");
    expect(paragraphsNow()).toEqual(plain("Revenue grew"));
    expect(screen.getByRole("button", { name: "Bold" }).getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(textEditor());
  });

  it("steps the font size with ⇧⌘. and ⇧⌘, while editing and while the box is selected", () => {
    const { session } = renderBox(plain("Revenue"));
    const size = () => {
      const el = session.getSnapshot().deck.slides[0]!.elements[0]!;
      return el.kind === "text" ? el.fontSize : null;
    };
    const editor = startEditing();
    key(editor, { key: ">", code: "Period", metaKey: true, shiftKey: true });
    expect(size()).toBe(28);
    key(editor, { key: "Escape" });
    key(stage(), { key: "<", code: "Comma", metaKey: true, shiftKey: true });
    expect(size()).toBe(24);
  });
});
