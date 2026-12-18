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
import { refuseSlidesImages } from "./studioSlidesFixtures.ts";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const shape = (id: string, x: number, y: number, width = 100, height = 50): StudioSlideElement => ({
  id,
  kind: "shape",
  shape: "rect",
  x,
  y,
  width,
  height,
});

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "slide-1", elements }],
});

const makeSession = (deck: StudioSlidesDeck): StudioSlidesSession =>
  createStudioSlidesSession({
    assetIds: [],
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: vi.fn<StudioSlidesSave>(async () => ({ ok: true, versionId: "ver-2", versionNumber: 2 })),
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    saveDelayMs: 60_000,
  });

const renderEditor = (session: StudioSlidesSession) =>
  render(
    <StudioSlidesEditor
      session={session}
      title="Q4 Review"
      subtitle="Studio · Only you"
      charts={[]}
      assetIds={[]}
      resolvedAssets={{}}
      exporting={false}
      onExportPdf={async () => undefined}
      onExportPptx={async () => undefined}
    />,
  );

/** The stage drawn at `zoom` with its top left at (50, 20) on screen. */
const stageAt = (zoom: number): HTMLElement => {
  const stage = screen.getByTestId("slides-stage");
  stage.setPointerCapture = () => undefined;
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(
    new DOMRect(50, 20, studioSlideWidth * zoom, studioSlideHeight * zoom),
  );
  return stage;
};

const at = (zoom: number, x: number, y: number) => ({
  clientX: 50 + x * zoom,
  clientY: 20 + y * zoom,
});

const elementOf = (session: StudioSlidesSession, id: string) =>
  session.getSnapshot().deck.slides[0]!.elements.find((el) => el.id === id);

const drawnOrder = () =>
  [...screen.getByTestId("slides-stage").querySelectorAll("[data-element-id]")].map((g) =>
    g.getAttribute("data-element-id"),
  );

const click = (stage: HTMLElement, zoom: number, x: number, y: number, shiftKey = false) => {
  fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(zoom, x, y), shiftKey });
  fireEvent.pointerUp(stage, { pointerId: 1, ...at(zoom, x, y), shiftKey });
};

describe("guides and snapping", () => {
  it("snaps to the slide's edge within 4 screen pixels and shows a guide, unless ⌘ is held", () => {
    const session = makeSession(deckWith([shape("a", 100, 100), shape("b", 600, 400)]));
    renderEditor(session);
    // At 50%, 4 screen pixels are 8 slide units.
    const stage = stageAt(0.5);
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(0.5, 120, 120) });
    // Left edge to x = 6: within 8 units of the slide's left edge.
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(0.5, 26, 120) });
    expect(screen.getAllByTestId("slides-guide").length).toBeGreaterThan(0);
    expect(screen.getByTestId("slides-drag-ghost")).toBeTruthy();
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(0.5, 26, 120) });
    expect(elementOf(session, "a")).toMatchObject({ x: 0, y: 100 });
    expect(screen.queryByTestId("slides-guide")).toBeNull();

    // With ⌘ held, it lands exactly where dropped.
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(0.5, 20, 120) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(0.5, 26, 120), metaKey: true });
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(0.5, 26, 120), metaKey: true });
    expect(elementOf(session, "a")).toMatchObject({ x: 6 });
  });

  it("snaps to another object's centre", () => {
    const session = makeSession(deckWith([shape("a", 100, 100), shape("b", 600, 400)]));
    renderEditor(session);
    const stage = stageAt(1);
    // Move a so its centre (x + 50) lands 3 units from b's centre (650).
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 150, 120) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(1, 647, 120) });
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, 647, 120) });
    expect(elementOf(session, "a")).toMatchObject({ x: 600 });
  });
});

/** Types a value into a position field and presses Enter. */
const typeInto = (name: string, value: string) => {
  const field = screen.getByRole("textbox", { name });
  fireEvent.change(field, { target: { value } });
  fireEvent.keyDown(field, { key: "Enter" });
};

describe("equal gaps", () => {
  it("shows the gap in a pill and snaps to it when it matches a gap nearby", () => {
    // a and b sit 80 apart; c is dragged to about 77 right of b.
    const session = makeSession(
      deckWith([shape("a", 100, 100), shape("b", 280, 100), shape("c", 700, 110)]),
    );
    renderEditor(session);
    const stage = stageAt(1);
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(1, 720, 120) });
    fireEvent.pointerMove(stage, { pointerId: 1, ...at(1, 477, 120) });
    expect(screen.getByTestId("slides-gap")).toBeTruthy();
    expect(stage.textContent).toContain("80");
    fireEvent.pointerUp(stage, { pointerId: 1, ...at(1, 477, 120) });
    expect(elementOf(session, "c")).toMatchObject({ x: 460, y: 110 });
    expect(screen.queryByTestId("slides-gap")).toBeNull();
  });
});

describe("the Format panel", () => {
  it("aligns and distributes a selection, each as one undo step", () => {
    const session = makeSession(
      deckWith([shape("a", 100, 100), shape("b", 400, 210, 200), shape("c", 900, 150, 60)]),
    );
    renderEditor(session);
    const stage = stageAt(1);
    fireEvent.keyDown(stage, { key: "a", metaKey: true });
    const panel = screen.getByRole("complementary", { name: "Format" });
    expect(within(panel).getByText("3 objects")).toBeTruthy();
    expect(
      within(panel).getByRole("button", { name: "to slide" }).getAttribute("aria-pressed"),
    ).toBe("false");

    fireEvent.click(within(panel).getByRole("button", { name: "Align top" }));
    expect(["a", "b", "c"].map((id) => elementOf(session, id)!.y)).toEqual([100, 100, 100]);

    fireEvent.click(within(panel).getByRole("button", { name: "Distribute across" }));
    const xs = ["a", "b", "c"].map((id) => elementOf(session, id)!);
    // Outer two stay; the gaps either side of b are equal.
    expect(xs[0]!.x).toBe(100);
    expect(xs[2]!.x).toBe(900);
    expect(xs[1]!.x - 200).toBeCloseTo(900 - (xs[1]!.x + 200), 0);

    act(() => session.undo());
    expect(elementOf(session, "b")).toMatchObject({ x: 400, y: 100 });
  });

  it("aligns several objects to the slide when switched", () => {
    const session = makeSession(deckWith([shape("a", 100, 100), shape("b", 400, 300)]));
    renderEditor(session);
    fireEvent.keyDown(stageAt(1), { key: "a", metaKey: true });
    const panel = screen.getByRole("complementary", { name: "Format" });
    fireEvent.click(within(panel).getByRole("button", { name: "to slide" }));
    expect(
      within(panel).getByRole("button", { name: "to slide" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(within(panel).getByRole("button", { name: "Align right" }));
    expect(elementOf(session, "a")).toMatchObject({ x: 1180 });
    expect(elementOf(session, "b")).toMatchObject({ x: 1180 });
  });

  it("aligns one object to the slide", () => {
    const session = makeSession(deckWith([shape("a", 100, 100)]));
    renderEditor(session);
    click(stageAt(1), 1, 120, 120);
    const panel = screen.getByRole("complementary", { name: "Format" });
    expect(
      within(panel).getByRole("button", { name: "to slide" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(within(panel).getByRole("button", { name: "Align centre" }));
    expect(elementOf(session, "a")).toMatchObject({ x: 590 });
  });

  it("sets X, Y, rotation, width and height from typed values, with a locked ratio", () => {
    const session = makeSession(deckWith([shape("a", 100, 100, 200, 100)]));
    renderEditor(session);
    click(stageAt(1), 1, 150, 150);
    typeInto("X position", "64");
    typeInto("Y position", "90");
    typeInto("Rotation", "15");
    typeInto("Width", "300");
    expect(elementOf(session, "a")).toMatchObject({
      x: 64,
      y: 90,
      rotation: 15,
      width: 300,
      height: 100,
    });
    fireEvent.click(screen.getByRole("button", { name: "Lock ratio" }));
    typeInto("Height", "200");
    expect(elementOf(session, "a")).toMatchObject({ width: 600, height: 200 });
    // At the smallest size the ratio still holds.
    typeInto("Width", "1");
    expect(elementOf(session, "a")).toMatchObject({ width: 3, height: 1 });

    // Escape puts a half-typed value back, and something that is not a number changes nothing.
    const x = screen.getByRole("textbox", { name: "X position" });
    fireEvent.change(x, { target: { value: "999" } });
    fireEvent.keyDown(x, { key: "Escape" });
    expect(x).toHaveProperty("value", "64");
    typeInto("Y position", "far");
    expect(elementOf(session, "a")).toMatchObject({ y: 90 });
  });
});

describe("the Format panel's edge cases", () => {
  it("stays in place with nothing selected, and keeps a line flat with Lock ratio", () => {
    const line: StudioSlideElement = {
      id: "l",
      kind: "shape",
      shape: "line",
      x: 100,
      y: 300,
      width: 400,
      height: 0,
    };
    const session = makeSession(deckWith([line]));
    renderEditor(session);
    expect(screen.getByRole("complementary", { name: "Format" }).textContent).toContain(
      "Select an object",
    );
    fireEvent.keyDown(stageAt(1), { key: "a", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Lock ratio" }));
    typeInto("Width", "600");
    expect(elementOf(session, "l")).toMatchObject({ width: 600, height: 0 });
  });
});

describe("undo from a Format field", () => {
  it("undoes the deck once the typed value is applied, but not while typing", () => {
    const session = makeSession(deckWith([shape("a", 100, 100)]));
    renderEditor(session);
    click(stageAt(1), 1, 120, 120);
    typeInto("X position", "500");
    expect(elementOf(session, "a")).toMatchObject({ x: 500 });
    const x = screen.getByRole("textbox", { name: "X position" });
    // Something typed and not applied: undo stays in the field.
    fireEvent.change(x, { target: { value: "7" } });
    fireEvent.keyDown(x, { key: "z", metaKey: true });
    expect(elementOf(session, "a")).toMatchObject({ x: 500 });
    fireEvent.keyDown(x, { key: "Escape" });
    // Nothing pending: undo reaches the deck.
    fireEvent.keyDown(x, { key: "z", metaKey: true });
    expect(elementOf(session, "a")).toMatchObject({ x: 100 });
  });
});

describe("arranging layers", () => {
  it("draws an old deck's zIndex stacking unchanged", () => {
    const session = makeSession(
      deckWith([
        { ...shape("c", 140, 140), zIndex: 3 },
        shape("a", 100, 100),
        shape("b", 120, 120),
      ]),
    );
    renderEditor(session);
    expect(drawnOrder()).toEqual(["a", "b", "c"]);
  });

  it("brings forward, sends backward and goes to the front and back, as drawn", () => {
    const session = makeSession(
      deckWith([shape("a", 100, 100), shape("b", 120, 120), shape("c", 140, 140)]),
    );
    renderEditor(session);
    const stage = stageAt(1);
    // Select a (only a is under this point).
    click(stage, 1, 105, 105);
    fireEvent.keyDown(stage, { key: "]", code: "BracketRight", metaKey: true });
    expect(drawnOrder()).toEqual(["b", "a", "c"]);
    fireEvent.keyDown(stage, { key: "}", code: "BracketRight", metaKey: true, shiftKey: true });
    expect(drawnOrder()).toEqual(["b", "c", "a"]);
    fireEvent.keyDown(stage, { key: "[", code: "BracketLeft", metaKey: true });
    expect(drawnOrder()).toEqual(["b", "a", "c"]);
    fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Send to back/ }));
    expect(drawnOrder()).toEqual(["a", "b", "c"]);
    // The saved list order is the drawing order.
    expect(session.getSnapshot().deck.slides[0]!.elements.map((el) => el.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});
