// @vitest-environment jsdom
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import {
  serializeSlideClipboard,
  studioSlidesClipboardType,
} from "@zeke/shared/studioSlidesClipboard";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesSave,
  type StudioSlidesSession,
} from "../src/renderer/lib/studioSlidesSession.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import { declaredAfter, refuseSlidesImages, savedAnswer } from "./studioSlidesFixtures.ts";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "slide-1", elements },
    { id: "slide-2", elements: [] },
  ],
});

const twoBoxes = deckWith([text("a", "Alpha", 100, 100), text("b", "Beta", 400, 300)]);

const makeSession = (deck: StudioSlidesDeck): StudioSlidesSession => {
  let version = 1;
  // The document declares this photo, though it is too large to preview.
  const assets = [{ assetId: "big-photo", libraryFileId: "library-big-photo" }];
  const save = vi.fn<StudioSlidesSave>(async (_deck, _base, changes) => {
    version += 1;
    return savedAnswer(version, declaredAfter(assets, changes), `ver-${version}`);
  });
  return createStudioSlidesSession({
    assets,
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save,
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    // Saves wait, so undo history is all that changes during a test.
    saveDelayMs: 60_000,
  });
};

const renderEditor = (session: StudioSlidesSession, title = "Q4 Review") =>
  render(
    <StudioSlidesEditor
      session={session}
      title={title}
      subtitle="Studio · Only you"
      charts={[]}
      resolvedAssets={{}}
      exporting={false}
      onExportPdf={async () => undefined}
      onExportPptx={async () => undefined}
    />,
  );

/** Draws the stage at `zoom` with its top left at (50, 20) on screen. */
const stageAt = (zoom: number, index = 0): HTMLElement => {
  const stage = screen.getAllByTestId("slides-stage")[index]!;
  stage.setPointerCapture = () => undefined;
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(
    new DOMRect(50, 20, studioSlideWidth * zoom, studioSlideHeight * zoom),
  );
  return stage;
};

/** A screen point for a slide point on a stage drawn at `zoom`. */
const at = (zoom: number, x: number, y: number) => ({
  clientX: 50 + x * zoom,
  clientY: 20 + y * zoom,
});

const drag = (
  target: Element,
  stage: Element,
  from: { clientX: number; clientY: number },
  to: { clientX: number; clientY: number },
  extra: { shiftKey?: boolean } = {},
) => {
  fireEvent.pointerDown(target, { pointerId: 1, button: 0, ...from, ...extra });
  fireEvent.pointerMove(stage, { pointerId: 1, ...to, ...extra });
  fireEvent.pointerUp(stage, { pointerId: 1, ...to, ...extra });
};

const elementOf = (session: StudioSlidesSession, id: string, slide = 0) =>
  session.getSnapshot().deck.slides[slide]!.elements.find((el) => el.id === id);

const selectionStatus = () => screen.getByTestId("slides-stage").querySelector('[role="status"]');

describe("editing objects on the slide", () => {
  for (const zoom of [0.5, 1, 2]) {
    it(`moves, resizes and rotates by the same slide units at ${zoom * 100}%`, () => {
      const session = makeSession(twoBoxes);
      renderEditor(session);
      const stage = stageAt(zoom);

      // Drag the first box 40 right and 30 down.
      drag(stage, stage, at(zoom, 150, 150), at(zoom, 190, 180));
      expect(elementOf(session, "a")).toMatchObject({ x: 140, y: 130, width: 200, height: 100 });

      // Shift-drag its bottom-right handle: the ratio holds.
      const handle = stage.querySelector('[data-handle="se"]')!;
      drag(handle, stage, at(zoom, 340, 230), at(zoom, 540, 330), { shiftKey: true });
      expect(elementOf(session, "a")).toMatchObject({ x: 140, y: 130, width: 400, height: 200 });

      // Turn it a quarter by pulling the knob to the right of its centre.
      const knob = stage.querySelector('[data-handle="rotate"]')!;
      drag(knob, stage, at(zoom, 340, 100), at(zoom, 600, 230));
      expect(elementOf(session, "a")).toMatchObject({ rotation: 90 });

      // Each gesture is one undo step.
      act(() => session.undo());
      expect(elementOf(session, "a")).not.toHaveProperty("rotation");
      act(() => session.undo());
      expect(elementOf(session, "a")).toMatchObject({ width: 200, height: 100 });
      act(() => session.undo());
      expect(elementOf(session, "a")).toMatchObject({ x: 100, y: 100 });
    });
  }

  it("selects by click, Shift-click, marquee and Select all, and Escape clears", () => {
    const session = makeSession(twoBoxes);
    const onClose = vi.fn<() => void>();
    render(
      <StudioSlidesEditor
        session={session}
        title="Q4 Review"
        subtitle="Studio · Only you"
        charts={[]}
        resolvedAssets={{}}
        exporting={false}
        onExportPdf={async () => undefined}
        onExportPptx={async () => undefined}
        onClose={onClose}
      />,
    );
    const stage = stageAt(1);
    const press = (x: number, y: number, shiftKey = false) => {
      fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, x, y), shiftKey });
      fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, x, y), shiftKey });
    };

    press(150, 150);
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");
    expect(stage.querySelectorAll("[data-handle]")).toHaveLength(9);
    press(450, 350, true);
    expect(selectionStatus()?.textContent).toBe("2 objects selected");
    // Several objects: an outline each and one frame with corner handles only.
    expect(screen.getAllByTestId("slides-object-outline")).toHaveLength(2);
    expect(stage.querySelectorAll("[data-handle]")).toHaveLength(4);
    press(450, 350, true);
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");

    // Escape clears the selection, and only the selection.
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(selectionStatus()?.textContent).toBe("");
    expect(onClose).not.toHaveBeenCalled();

    // A marquee from empty space picks what it touches.
    drag(stage, stage, at(1, 50, 50), at(1, 450, 350));
    expect(selectionStatus()?.textContent).toBe("2 objects selected");
    press(1000, 650);
    expect(selectionStatus()?.textContent).toBe("");
    fireEvent.keyDown(stage, { key: "a", metaKey: true });
    expect(selectionStatus()?.textContent).toBe("2 objects selected");

    // Moving several objects moves them together, as one undo step.
    drag(stage, stage, at(1, 150, 150), at(1, 160, 170));
    expect(elementOf(session, "a")).toMatchObject({ x: 110, y: 120 });
    expect(elementOf(session, "b")).toMatchObject({ x: 410, y: 320 });
    act(() => session.undo());
    expect(elementOf(session, "b")).toMatchObject({ x: 400, y: 300 });
  });

  it("selects, moves, resizes and deletes from the keyboard alone", () => {
    const session = makeSession(twoBoxes);
    renderEditor(session);
    const stage = stageAt(1);
    stage.focus();

    fireEvent.keyDown(stage, { key: "Tab" });
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");
    fireEvent.keyDown(stage, { key: "Tab" });
    expect(selectionStatus()?.textContent).toBe("Text box, Beta selected");
    fireEvent.keyDown(stage, { key: "Tab", shiftKey: true });
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");

    fireEvent.keyDown(stage, { key: "ArrowRight" });
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    fireEvent.keyDown(stage, { key: "ArrowDown", shiftKey: true });
    expect(elementOf(session, "a")).toMatchObject({ x: 102, y: 110 });
    // A run of nudges is one undo step.
    act(() => session.undo());
    expect(elementOf(session, "a")).toMatchObject({ x: 100, y: 100 });

    fireEvent.keyDown(stage, { key: "ArrowRight", altKey: true, shiftKey: true });
    fireEvent.keyDown(stage, { key: "ArrowUp", altKey: true });
    expect(elementOf(session, "a")).toMatchObject({ width: 210, height: 99 });

    fireEvent.keyDown(stage, { key: "Delete" });
    expect(elementOf(session, "a")).toBeUndefined();
    act(() => session.undo());
    expect(elementOf(session, "a")).toBeDefined();

    // Tab past the last object lets focus leave the slide.
    fireEvent.keyDown(stage, { key: "Tab" });
    fireEvent.keyDown(stage, { key: "Tab" });
    const leaving = fireEvent.keyDown(stage, { key: "Tab" });
    expect(leaving).toBe(true);
    expect(selectionStatus()?.textContent).toBe("");
  });

  it("duplicates, cuts, copies and pastes, also into another deck", () => {
    const deckA = makeSession(twoBoxes);
    const deckB = makeSession(deckWith([]));
    render(
      <>
        <StudioSlidesEditor
          session={deckA}
          title="Deck A"
          subtitle="Studio · Only you"
          charts={[]}
          resolvedAssets={{}}
          exporting={false}
          onExportPdf={async () => undefined}
          onExportPptx={async () => undefined}
        />
        <StudioSlidesEditor
          session={deckB}
          title="Deck B"
          subtitle="Studio · Only you"
          charts={[]}
          resolvedAssets={{}}
          exporting={false}
          onExportPdf={async () => undefined}
          onExportPptx={async () => undefined}
        />
      </>,
    );
    const stageA = stageAt(1, 0);
    const stageB = stageAt(1, 1);
    const store = new Map<string, string>();
    const clipboardData = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
      files: [],
    };

    fireEvent.pointerDown(stageA, { pointerId: 1, button: 0, ...at(1, 150, 150) });
    fireEvent.pointerUp(stageA, { pointerId: 1, ...at(1, 150, 150) });

    // ⌘D duplicates beside the original, as one undo step.
    fireEvent.keyDown(stageA, { key: "d", metaKey: true });
    const afterDuplicate = deckA.getSnapshot().deck.slides[0]!.elements;
    expect(afterDuplicate).toHaveLength(3);
    expect(afterDuplicate[2]).toMatchObject({ kind: "text", x: 116, y: 116 });
    expect(afterDuplicate[2]!.id).not.toBe("a");
    act(() => deckA.undo());
    expect(deckA.getSnapshot().deck.slides[0]!.elements).toHaveLength(2);

    fireEvent.pointerDown(stageA, { pointerId: 1, button: 0, ...at(1, 150, 150) });
    fireEvent.pointerUp(stageA, { pointerId: 1, ...at(1, 150, 150) });
    fireEvent.copy(stageA, { clipboardData });
    expect(store.get("text/plain")).toBe("Alpha");

    // Paste into deck B: same place, new id, one undo step.
    fireEvent.paste(stageB, { clipboardData });
    const pasted = deckB.getSnapshot().deck.slides[0]!.elements;
    expect(pasted).toHaveLength(1);
    expect(pasted[0]).toMatchObject({ kind: "text", x: 100, y: 100 });
    expect(pasted[0]!.id).not.toBe("a");
    act(() => deckB.undo());
    expect(deckB.getSnapshot().deck.slides[0]!.elements).toHaveLength(0);

    // Cut takes it out of deck A; pasting back puts it where it was.
    fireEvent.cut(stageA, { clipboardData });
    expect(elementOf(deckA, "a")).toBeUndefined();
    fireEvent.paste(stageA, { clipboardData });
    expect(deckA.getSnapshot().deck.slides[0]!.elements.at(-1)).toMatchObject({ x: 100, y: 100 });

    // Text that is not slide objects is left alone.
    store.clear();
    store.set("text/plain", "Just words");
    fireEvent.paste(stageB, { clipboardData });
    expect(deckB.getSnapshot().deck.slides[0]!.elements).toHaveLength(0);
  });

  it("puts everything back when Escape is pressed during a drag", () => {
    const session = makeSession(twoBoxes);
    renderEditor(session);
    const stage = stageAt(1);
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 150, 150) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(1, 300, 300) });
    fireEvent.keyDown(stage, { key: "Escape" });
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, 300, 300) });
    expect(elementOf(session, "a")).toMatchObject({ x: 100, y: 100 });
    expect(session.getSnapshot().canUndo).toBe(false);
    // The selection stays, so a second Escape clears it.
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");

    // Escape during a marquee gives back the selection it began with.
    fireEvent.pointerDown(stage, { pointerId: 2, button: 0, ...at(1, 900, 600), shiftKey: true });
    fireEvent.pointerMove(stage, { pointerId: 2, ...at(1, 350, 250), shiftKey: true });
    expect(selectionStatus()?.textContent).toBe("2 objects selected");
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");
    expect(screen.queryByTestId("slides-marquee")).toBeNull();
    fireEvent.pointerUp(stage, { pointerId: 2, ...at(1, 350, 250) });

    // Without Shift too: the selection from before the press comes back.
    fireEvent.pointerDown(stage, { pointerId: 3, button: 0, ...at(1, 900, 600) });
    fireEvent.pointerMove(stage, { pointerId: 3, ...at(1, 350, 250) });
    expect(selectionStatus()?.textContent).toBe("Text box, Beta selected");
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");
  });

  it("ignores every other key during a drag, so the drag is still kept", () => {
    const session = makeSession(twoBoxes);
    renderEditor(session);
    const stage = stageAt(1);
    stage.focus();
    // A nudge first, so an undo during the drag would have something to undo.
    fireEvent.keyDown(stage, { key: "Tab" });
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    expect(elementOf(session, "a")).toMatchObject({ x: 101 });

    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 151, 150) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(1, 171, 160) });
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    fireEvent.keyDown(stage, { key: "Delete" });
    fireEvent.keyDown(stage, { key: "Tab" });
    fireEvent.keyDown(stage, { key: "z", metaKey: true });
    // A real payload, so a paste that got through would add an object.
    const payload = serializeSlideClipboard([text("p", "Pasted", 600, 500)]);
    const clipboardData = {
      setData: () => undefined,
      getData: (type: string) => (type === studioSlidesClipboardType ? payload : ""),
      files: [],
    };
    fireEvent.cut(stage, { clipboardData });
    fireEvent.paste(stage, { clipboardData });
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, 171, 160) });

    expect(elementOf(session, "a")).toMatchObject({ x: 121, y: 110 });
    expect(session.getSnapshot().deck.slides[0]!.elements).toHaveLength(2);
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");
  });

  it("ends a drag unsaved if the pointer is lost without a release", () => {
    const session = makeSession(twoBoxes);
    renderEditor(session);
    const stage = stageAt(1);
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 150, 150) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(1, 300, 300) });
    fireEvent.lostPointerCapture(stage, { pointerId: 1 });
    expect(elementOf(session, "a")).toMatchObject({ x: 100, y: 100 });
    // Keys work again at once.
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    expect(elementOf(session, "a")).toMatchObject({ x: 101 });
  });

  it("selects in a read-only deck, for copying, but moves nothing", () => {
    const session = createStudioSlidesSession({
      assets: [],
      deck: twoBoxes,
      versionId: "ver-1",
      versionNumber: 1,
      canEdit: false,
      save: vi.fn<StudioSlidesSave>(),
      requestLatest: () => undefined,
      importImage: refuseSlidesImages,
    });
    renderEditor(session);
    const stage = stageAt(1);
    drag(stage, stage, at(1, 150, 150), at(1, 300, 300));
    expect(selectionStatus()?.textContent).toBe("Text box, Alpha selected");
    expect(elementOf(session, "a")).toMatchObject({ x: 100, y: 100 });
    expect(stage.querySelectorAll("[data-handle]")).toHaveLength(0);
  });

  it("drops a drag when someone else changes the slide during it", () => {
    const session = makeSession(twoBoxes);
    renderEditor(session);
    const stage = stageAt(1);
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 150, 150) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(1, 300, 300) });
    // An agent moves the box first.
    const agentDeck = deckWith([text("a", "Alpha", 700, 500), text("b", "Beta", 400, 300)]);
    act(() =>
      session.receiveVersion({
        assets: [],
        deck: agentDeck,
        versionId: "agent-2",
        versionNumber: 2,
      }),
    );
    fireEvent.pointerUp(stageAt(1), { pointerId: 1, ...at(1, 300, 300) });
    expect(elementOf(session, "a")).toMatchObject({ x: 700, y: 500 });
    expect(session.getSnapshot().canUndo).toBe(false);
    expect(screen.getByText(/This object changed while you were dragging/)).toBeTruthy();
  });

  it("keeps a drag when someone else changes only another slide", () => {
    const session = makeSession(twoBoxes);
    renderEditor(session);
    const stage = stageAt(1);
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 150, 150) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(1, 300, 300) });
    const agentDeck: StudioSlidesDeck = {
      ...twoBoxes,
      slides: [twoBoxes.slides[0]!, { id: "slide-2", elements: [text("n", "New", 0, 0)] }],
    };
    act(() =>
      session.receiveVersion({
        assets: [],
        deck: agentDeck,
        versionId: "agent-2",
        versionNumber: 2,
      }),
    );
    fireEvent.pointerUp(stageAt(1), { pointerId: 1, ...at(1, 300, 300) });
    expect(elementOf(session, "a")).toMatchObject({ x: 250, y: 250 });
    expect(session.getSnapshot().deck.slides[1]!.elements).toHaveLength(1);
  });

  it("copies and duplicates in drawing order, so copies overlap as the originals do", () => {
    const overlapping = deckWith([
      text("back", "Back", 100, 100),
      text("front", "Front", 150, 150),
    ]);
    const session = makeSession(overlapping);
    renderEditor(session);
    const stage = stageAt(1);
    // Select the front one first, then the back one.
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 320, 220) });
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, 320, 220) });
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 120, 120), shiftKey: true });
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, 120, 120), shiftKey: true });
    fireEvent.keyDown(stage, { key: "d", metaKey: true });
    const words = session
      .getSnapshot()
      .deck.slides[0]!.elements.map((el) =>
        el.kind === "text" ? el.paragraphs[0]!.runs[0]!.text : "",
      );
    expect(words).toEqual(["Back", "Front", "Back", "Front"]);
  });

  it("pastes back a cut image the preview never loaded", () => {
    const withPhoto = deckWith([
      { id: "photo", kind: "image", x: 100, y: 100, width: 300, height: 200, assetId: "big-photo" },
    ]);
    const session = makeSession(withPhoto);
    // The photo was too large to preview, so it has no resolved asset.
    renderEditor(session);
    const stage = stageAt(1);
    const store = new Map<string, string>();
    const clipboardData = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
      files: [],
    };
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 200, 200) });
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, 200, 200) });
    fireEvent.cut(stage, { clipboardData });
    expect(session.getSnapshot().deck.slides[0]!.elements).toHaveLength(0);
    fireEvent.paste(stage, { clipboardData });
    expect(session.getSnapshot().deck.slides[0]!.elements[0]).toMatchObject({
      kind: "image",
      assetId: "big-photo",
    });
  });

  it("changes the zoom from the toolbar", () => {
    const session = makeSession(twoBoxes);
    renderEditor(session);
    fireEvent.click(screen.getByRole("button", { name: "Zoom, Fit" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "200%" }));
    expect(screen.getByTestId("slides-stage").style.width).toBe("2560px");
    expect(screen.getByRole("button", { name: "Zoom, 200%" })).toBeTruthy();
  });
});
