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
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenDocContext } from "../src/renderer/components/doc-message-card.tsx";
import { StudioSlidesDocument } from "../src/renderer/components/studio/studio-slides-document.tsx";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesSave,
  type StudioSlidesSession,
} from "../src/renderer/lib/studioSlidesSession.ts";
import type { StudioPublishedCopy, StudioPublishZekeApi } from "../src/studioPublishIpc.ts";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { fakeSlidesOutput } from "./fakeSlidesOutput.ts";
import { studioDeckDocumentProps } from "./studioDeckFixtures.tsx";
import { refuseSlidesImages, savedAnswer } from "./studioSlidesFixtures.ts";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * The Slides editor in a narrow window (#455, board F31a): under 1,180 px
 * the Format panel is a drawer, the slides a filmstrip under the slide
 * with Notes, Align inside Arrange and zoom in ⋯; under 760 px the deck
 * is read-only and asks for a wider window, keeping whatever was being
 * edited when the window shrank. A Studio deck's Publish to a Space shows
 * its first word alone in a narrow window, keeping its full name.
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

/** The filmstrip, or the rail where the window is wide. */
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
    expect(document.activeElement).toBe(notes);
    fireEvent.click(notes);
    fireEvent.click(screen.getByRole("button", { name: "Hide speaker notes" }));
    expect(notesField()).toBeNull();
    expect(document.activeElement).toBe(notes);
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

describe("The filmstrip", () => {
  it("scrolls the chosen slide into view when it changes from elsewhere", () => {
    stubWindowWidth(900);
    const scrolled: Array<Element> = [];
    // jsdom has no scrollIntoView; Electron's window has.
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value(this: Element) {
        scrolled.push(this);
      },
    });
    const session = makeSession();
    renderEditor(session);
    expect(scrolled.at(-1)).toBe(slideButtons()[0]);
    fireEvent.click(slideButtons()[2]!);
    expect(currentSlideNumber()).toBe(3);
    expect(scrolled.at(-1)).toBe(slideButtons()[2]);
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });
});

describe("A narrow Studio pane in a wide window", () => {
  it("keeps the rail, with small tiles, and the speaker notes, and folds Format into a drawer", () => {
    stubWindowWidth(1_400);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly #measured: (entries: ReadonlyArray<{ contentRect: { width: number } }>) => void;
        constructor(
          measured: (entries: ReadonlyArray<{ contentRect: { width: number } }>) => void,
        ) {
          this.#measured = measured;
        }
        observe() {
          this.#measured([{ contentRect: { width: 900 } }]);
        }
        disconnect() {}
      },
    );
    renderEditor(makeSession());
    expect(screen.queryByTestId("slides-filmstrip")).toBeNull();
    expect(filmstrip().className).toContain("w-[118px]");
    expect(slideButtons()).toHaveLength(3);
    expect(notesArea().value).toBe("First");
    expect(formatDrawer()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Format" }));
    expect(formatDrawer()).toBeTruthy();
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
    // A right-click selects the slide; there is no menu to open or outline left behind.
    fireEvent.contextMenu(slideButtons()[1]!.closest("li")!);
    expect(currentSlideNumber()).toBe(2);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(slideButtons()[2]!);
    expect(slideButtons()[1]!.className).not.toContain("outline-muted-foreground");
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

    // The composition has not ended when the box goes away.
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

describe("A typed value in the Format panel", () => {
  it.each([900, 740])(
    "is applied when the window shrinks to %i px before Enter or leaving the field",
    (width) => {
      const window = stubWindowWidth(1_400);
      const session = makeSession();
      renderEditor(session);
      stage().focus();
      fireEvent.keyDown(stage(), { key: "Tab" });
      const x = screen.getByRole("textbox", { name: "X position" });
      x.focus();
      fireEvent.change(x, { target: { value: "160" } });
      expect(first(session).elements[0]).toMatchObject({ x: 100 });

      window.resize(width);
      expect(screen.queryByRole("textbox", { name: "X position" })).toBeNull();
      expect(first(session).elements[0]).toMatchObject({ x: 160, y: 100 });
    },
  );
});

const published: StudioPublishedCopy = {
  requestId: "r-1",
  spaceId: "s-fin",
  spaceName: "Finance",
  docId: "doc-1",
  title: "Leadership deck",
  publishedAt: "2026-12-18T10:00:00.000Z",
};

/** A Studio deck in its document, its publish calls answering with `listed` and never publishing. */
const renderStudioDeck = (listed: ReadonlyArray<StudioPublishedCopy> = []) => {
  stubZeke({ spaces: adaSpaces([fakeSpaceSummary("s-fin", "Finance")]) });
  const api = {
    publishStudioDocument: vi.fn<StudioPublishZekeApi["publishStudioDocument"]>(
      () => new Promise(() => undefined),
    ),
    cancelStudioPublish: vi.fn<StudioPublishZekeApi["cancelStudioPublish"]>(async () => true),
    listStudioPublishedCopies: vi.fn<StudioPublishZekeApi["listStudioPublishedCopies"]>(
      async () => listed,
    ),
  };
  render(
    <OpenDocContext value={null}>
      <StudioSlidesDocument {...studioDeckDocumentProps(deck, api)} />
    </OpenDocContext>,
  );
  return screen.getByRole("heading", { name: "Leadership deck.slides.json" }).closest("header")!;
};

describe("Publish to a Space on a Studio deck", () => {
  it.each([900, 740])(
    "shows Publish alone in a %i px window, keeps its name, and opens the same dialog",
    async (width) => {
      stubWindowWidth(width);
      const header = renderStudioDeck([published]);
      const publish = await within(header).findByRole("button", { name: "Publish to a Space" });
      expect(publish.textContent).toBe("Publish");
      expect(publish.className).toContain("shrink-0");
      // Before Present, whose label is its icon alone here, and ⋯.
      const present = within(header).getByRole("button", { name: "Present" });
      expect(within(present).getByText("Present").className).toContain("sr-only");
      expect(
        publish.compareDocumentPosition(present) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(within(header).getByRole("button", { name: "More" })).toBeTruthy();
      // Where it went stays under the name, cut short rather than pushing the buttons out.
      const note = await within(header).findByTestId("studio-published-note");
      expect(note.className).toContain("truncate");
      expect(note.textContent).toContain("Published to Finance on");

      await userEvent.setup().click(publish);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("heading").textContent).toBe(
        "Publish a copy of “Leadership deck”",
      );
    },
  );

  it("keeps its full words in a wide window", async () => {
    stubWindowWidth(1_400);
    const header = renderStudioDeck();
    const publish = await within(header).findByRole("button", { name: "Publish to a Space" });
    expect(publish.textContent).toBe("Publish to a Space");
    expect(publish.hasAttribute("aria-label")).toBe(false);
  });
});
