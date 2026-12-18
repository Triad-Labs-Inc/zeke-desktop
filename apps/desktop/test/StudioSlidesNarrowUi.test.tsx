// @vitest-environment jsdom
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesSave,
  type StudioSlidesSession,
} from "../src/renderer/lib/studioSlidesSession.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import { fakeSlidesOutput } from "./fakeSlidesOutput.ts";
import { refuseSlidesImages, savedAnswer } from "./studioSlidesFixtures.ts";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * The Slides editor in a narrow window (#455, board F31a): under 1,180 px
 * the Format panel is a drawer, the slides a filmstrip under the slide
 * with Notes, Align inside Arrange and zoom in ⋯; under 760 px the deck
 * is read-only and asks for a wider window, keeping whatever was being
 * edited when the window shrank.
 */

installDialogShims();

// jsdom has no font loading or layout; Electron's window has both.
Object.defineProperty(document, "fonts", {
  configurable: true,
  value: Object.assign(new EventTarget(), { ready: Promise.resolve(), check: () => true }),
});
document.elementFromPoint = () => null;
Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
Range.prototype.getBoundingClientRect = () => new DOMRect();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const text = (id: string, words: string, x: number, y: number): StudioSlideElement => ({
  id,
  kind: "text",
  x,
  y,
  width: 200,
  height: 100,
  paragraphs: [{ runs: [{ text: words }] }],
});

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "slide-1", title: "Plan", elements: [text("a", "Alpha", 100, 100)], notes: "First" },
    { id: "slide-2", title: "Numbers", elements: [] },
    { id: "slide-3", title: "Close", elements: [] },
  ],
};

const makeSession = (): StudioSlidesSession =>
  createStudioSlidesSession({
    assets: [],
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: vi.fn<StudioSlidesSave>(async () => savedAnswer(2, [], "ver-2")),
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    // Saves wait, so undo history is all that changes during a test.
    saveDelayMs: 60_000,
  });

const renderEditor = (session: StudioSlidesSession) =>
  render(
    <StudioSlidesEditor
      session={session}
      title="Q4 Review"
      subtitle="Studio · Only you"
      charts={[]}
      resolvedAssets={{}}
      output={fakeSlidesOutput()}
      busy={false}
    />,
  );

const filmstrip = () => screen.getByRole("navigation", { name: "Slides" });
const slideButtons = () => within(filmstrip()).getAllByRole("button", { name: /^Slide \d+:/ });
const currentSlideNumber = () =>
  slideButtons().findIndex((button) => button.getAttribute("aria-current") === "true") + 1;
const editToolbar = () => screen.queryByRole("toolbar", { name: "Edit" });
const formatDrawer = () => screen.queryByRole("complementary", { name: "Format" });
const notesField = () => screen.queryByRole("textbox", { name: /^Speaker notes · slide/ });
const notesArea = (): HTMLTextAreaElement => {
  const field = notesField();
  if (!(field instanceof HTMLTextAreaElement)) {
    throw new Error("Expected the notes to be a textarea.");
  }
  return field;
};
const stage = () => screen.getByTestId("slides-stage");
const first = (session: StudioSlidesSession) => session.getSnapshot().deck.slides[0]!;
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

/** Draws the stage at 100% with its top left at (0, 0) on screen. */
const stageAtFullSize = () => {
  const el = stage();
  el.setPointerCapture = () => undefined;
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, studioSlideWidth, studioSlideHeight),
  );
  return el;
};

describe("A 900 px window", () => {
  it("folds the Format panel into a drawer, the slides into a filmstrip with Notes, and Align into Arrange", () => {
    stubWindowWidth(900);
    const session = makeSession();
    renderEditor(session);

    // The filmstrip under the slide: the count, each slide, + and Notes.
    const strip = screen.getByTestId("slides-filmstrip");
    expect(strip.textContent).toContain("1 / 3");
    expect(slideButtons()).toHaveLength(3);
    expect(currentSlideNumber()).toBe(1);
    expect(within(strip).getByRole("button", { name: "New slide" })).toBeTruthy();
    fireEvent.keyDown(slideButtons()[0]!, { key: "ArrowRight" });
    expect(currentSlideNumber()).toBe(2);
    expect(strip.textContent).toContain("2 / 3");
    fireEvent.keyDown(slideButtons()[1]!, { key: "Home" });

    // Notes open over the filmstrip and fold away with Notes or Escape.
    expect(notesField()).toBeNull();
    const notes = within(strip).getByRole("button", { name: "Notes" });
    expect(notes.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(notes);
    expect(notes.getAttribute("aria-expanded")).toBe("true");
    expect(notesArea().value).toBe("First");
    fireEvent.keyDown(notesField()!, { key: "Escape" });
    expect(notesField()).toBeNull();
    fireEvent.click(notes);
    fireEvent.click(notes);
    expect(notesField()).toBeNull();

    // The toolbar keeps undo, Insert, the text tools and Arrange, with Align inside it.
    const toolbar = editToolbar()!;
    expect(within(toolbar).getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(within(toolbar).getByRole("button", { name: "Insert" })).toBeTruthy();
    expect(within(toolbar).getByRole("button", { name: "Bold" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Align" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Zoom/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Layout" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Theme" })).toBeNull();
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
    expect(screen.getByRole("menuitem", { name: "Align left" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    // The Format drawer: closed at first, opened by Format, closed with ✕ or Escape.
    expect(formatDrawer()).toBeNull();
    const format = screen.getByRole("button", { name: "Format" });
    expect(format.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(format);
    expect(format.getAttribute("aria-pressed")).toBe("true");
    expect(formatDrawer()!.className).toContain("w-[280px]");
    fireEvent.click(within(formatDrawer()!).getByRole("button", { name: "Close Format" }));
    expect(formatDrawer()).toBeNull();
    fireEvent.click(format);
    fireEvent.keyDown(within(formatDrawer()!).getByRole("button", { name: "Close Format" }), {
      key: "Escape",
    });
    expect(formatDrawer()).toBeNull();

    // With nothing selected, the drawer opens on the Slide tab, which has Layout and Theme.
    fireEvent.pointerDown(stage().parentElement!, { button: 0 });
    fireEvent.click(format);
    expect(within(formatDrawer()!).getByRole("button", { name: "Layout" })).toBeTruthy();
    expect(within(formatDrawer()!).getByRole("button", { name: "Theme" })).toBeTruthy();
  });
});

describe("A window under 760 px", () => {
  it("shows the deck read-only and asks for a wider window, with slides, notes and Present still there", () => {
    stubWindowWidth(740);
    const session = makeSession();
    renderEditor(session);
    const bar = screen.getByTestId("slides-narrow-bar");
    expect(bar.getAttribute("role")).toBe("status");
    expect(bar.textContent).toContain("Read-only");
    expect(bar.textContent).toContain("Widen the window to edit this deck.");
    expect(editToolbar()).toBeNull();
    expect(screen.queryByRole("button", { name: "Format" })).toBeNull();
    expect(formatDrawer()).toBeNull();
    expect(within(filmstrip()).queryByRole("button", { name: "New slide" })).toBeNull();

    fireEvent.click(slideButtons()[2]!);
    expect(currentSlideNumber()).toBe(3);
    fireEvent.click(slideButtons()[0]!);
    fireEvent.click(within(filmstrip()).getByRole("button", { name: "Notes" }));
    expect(notesArea().readOnly).toBe(true);
    expect(screen.getByRole("button", { name: "Present" })).toBeTruthy();

    // Nothing changes the deck: keys that would edit or undo do nothing.
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "Delete" });
    fireEvent.keyDown(stage(), { key: "t" });
    fireEvent.keyDown(stage(), { key: "z", metaKey: true });
    expect(session.getSnapshot().deck).toBe(deck);
  });

  it("keeps a move in progress when the window shrinks mid-drag, and saves it", () => {
    const window = stubWindowWidth(900);
    const session = makeSession();
    renderEditor(session);
    const el = stageAtFullSize();
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 150, clientY: 150 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 250, clientY: 200 });

    window.resize(740);
    expect(screen.getByTestId("slides-narrow-bar")).toBeTruthy();
    expect(first(session).elements[0]).toMatchObject({ x: 200, y: 150 });
    // The release after it changes nothing more.
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 400, clientY: 400 });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 400, clientY: 400 });
    expect(first(session).elements[0]).toMatchObject({ x: 200, y: 150 });

    // Wide again, the move is one undo step like any other.
    window.resize(900);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(first(session).elements[0]).toMatchObject({ x: 100, y: 100 });
  });

  it("keeps typed text and notes when the window shrinks mid-edit", async () => {
    const window = stubWindowWidth(900);
    const session = makeSession();
    renderEditor(session);

    // Speaker notes save as they are typed.
    fireEvent.click(within(filmstrip()).getByRole("button", { name: "Notes" }));
    fireEvent.change(notesField()!, { target: { value: "First, then the plan" } });

    // Text being typed in a box, still mid-composition when the window shrinks.
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "Enter" });
    const editor = screen.getByRole("textbox", { name: "Text box" });
    fireEvent.compositionStart(editor, { data: "" });
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const composing = walker.nextNode();
    if (!(composing instanceof Text)) {
      throw new Error("The box has no text.");
    }
    composing.data = "Alpha 画";
    document.getSelection()!.collapse(composing, composing.data.length);
    await settle();
    fireEvent.compositionEnd(editor, { data: "画" });

    window.resize(740);
    expect(screen.queryByRole("textbox", { name: "Text box" })).toBeNull();
    await settle();
    expect(first(session).elements[0]).toMatchObject({
      paragraphs: [{ runs: [{ text: "Alpha 画" }] }],
    });
    expect(first(session).notes).toBe("First, then the plan");
    expect(notesArea().value).toBe("First, then the plan");
    expect(notesArea().readOnly).toBe(true);
  });
});
