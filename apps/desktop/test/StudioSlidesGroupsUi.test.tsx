// @vitest-environment jsdom
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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

const shape = (id: string, x: number, y: number): StudioSlideElement => ({
  id,
  kind: "shape",
  shape: "rect",
  x,
  y,
  width: 100,
  height: 100,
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

const editor = (session: StudioSlidesSession, title: string) => (
  <StudioSlidesEditor
    key={title}
    session={session}
    title={title}
    subtitle="Studio · Only you"
    charts={[]}
    assetIds={[]}
    resolvedAssets={{}}
    exporting={false}
    onExportPdf={async () => undefined}
    onExportPptx={async () => undefined}
  />
);

const stageAt = (index = 0): HTMLElement => {
  const stage = screen.getAllByTestId("slides-stage")[index]!;
  stage.setPointerCapture = () => undefined;
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, studioSlideWidth, studioSlideHeight),
  );
  return stage;
};

const at = (x: number, y: number) => ({ clientX: x, clientY: y });

const drag = (target: Element, stage: Element, from: [number, number], to: [number, number]) => {
  fireEvent.pointerDown(target, { pointerId: 1, button: 0, ...at(...from) });
  fireEvent.pointerMove(stage, { pointerId: 1, ...at(...to), metaKey: true });
  fireEvent.pointerUp(stage, { pointerId: 1, ...at(...to), metaKey: true });
};

const click = (stage: HTMLElement, x: number, y: number, shiftKey = false) => {
  fireEvent.pointerDown(stage, { pointerId: 1, button: 0, ...at(x, y), shiftKey });
  fireEvent.pointerUp(stage, { pointerId: 1, ...at(x, y), shiftKey });
};

const status = (index = 0) =>
  screen.getAllByTestId("slides-stage")[index]!.querySelector('[role="status"]')?.textContent;

const elementsOf = (session: StudioSlidesSession) => session.getSnapshot().deck.slides[0]!.elements;

const box = (session: StudioSlidesSession, id: string) => {
  const el = elementsOf(session).find((e) => e.id === id)!;
  return { x: el.x, y: el.y, width: el.width, height: el.height, rotation: el.rotation ?? 0 };
};

describe("groups", () => {
  it("groups, transforms the members together, ungroups, and undoes each step", () => {
    const session = makeSession(
      deckWith([shape("a", 100, 100), shape("b", 300, 100), shape("c", 700, 500)]),
    );
    render(editor(session, "Deck"));
    const stage = stageAt();
    click(stage, 150, 150);
    click(stage, 350, 150, true);
    fireEvent.keyDown(stage, { key: "g", metaKey: true });
    const groupId = elementsOf(session)[0]!.groupId;
    expect(groupId).toBeDefined();
    expect(elementsOf(session)[1]!.groupId).toBe(groupId);

    // Clicking one member selects the whole group.
    click(stage, 1000, 650);
    click(stage, 150, 150);
    expect(status()).toBe("Group of 2 objects selected");

    // Move: both members together (⌘ keeps it free of snapping).
    drag(stage, stage, [150, 150], [200, 180]);
    expect(box(session, "a")).toMatchObject({ x: 150, y: 130 });
    expect(box(session, "b")).toMatchObject({ x: 350, y: 130 });

    // Resize from the group's corner: members scale within the group's box.
    const corner = stage.querySelector('[data-handle="se"]')!;
    drag(corner, stage, [450, 230], [750, 330]);
    expect(box(session, "a")).toMatchObject({ x: 150, y: 130, width: 200, height: 200 });
    expect(box(session, "b")).toMatchObject({ x: 550, y: 130, width: 200, height: 200 });

    // Turn a quarter about the group's centre (450, 230).
    const knob = stage.querySelector('[data-handle="rotate"]')!;
    drag(knob, stage, [450, 100], [700, 230]);
    const a = box(session, "a");
    expect(a.rotation).toBe(90);
    // a's centre (250, 230) swings to (450, 30).
    expect(a.x + a.width / 2).toBeCloseTo(450, 0);
    expect(a.y + a.height / 2).toBeCloseTo(30, 0);

    // Ungroup: each object is its own again.
    fireEvent.keyDown(stage, { key: "g", metaKey: true, shiftKey: true });
    expect(elementsOf(session).every((el) => el.groupId === undefined)).toBe(true);

    // Undo each step back to the start.
    act(() => session.undo());
    expect(box(session, "a").rotation).toBe(90);
    expect(elementsOf(session)[0]!.groupId).toBe(groupId);
    act(() => session.undo());
    expect(box(session, "a")).toMatchObject({ rotation: 0, width: 200 });
    act(() => session.undo());
    expect(box(session, "a")).toMatchObject({ width: 100, x: 150 });
    act(() => session.undo());
    expect(box(session, "a")).toMatchObject({ x: 100, y: 100 });
    act(() => session.undo());
    expect(elementsOf(session)[0]!.groupId).toBeUndefined();
  });

  it("makes one group when the selection holds a group: no groups inside groups", () => {
    const session = makeSession(
      deckWith([shape("a", 100, 100), shape("b", 300, 100), shape("c", 700, 500)]),
    );
    render(editor(session, "Deck"));
    const stage = stageAt();
    click(stage, 150, 150);
    click(stage, 350, 150, true);
    fireEvent.keyDown(stage, { key: "g", metaKey: true });
    click(stage, 150, 150);
    click(stage, 750, 550, true);
    fireEvent.keyDown(stage, { key: "g", metaKey: true });
    const ids = new Set(elementsOf(session).map((el) => el.groupId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toBeDefined();
  });

  it("pastes a group into another deck with a new group id", () => {
    const deckA = makeSession(
      deckWith([
        { ...shape("a", 100, 100), groupId: "g1" },
        { ...shape("b", 300, 100), groupId: "g1" },
      ]),
    );
    const deckB = makeSession(deckWith([]));
    render(
      <>
        {editor(deckA, "A")}
        {editor(deckB, "B")}
      </>,
    );
    const stageA = stageAt(0);
    const stageB = stageAt(1);
    const store = new Map<string, string>();
    const clipboardData = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
    };
    click(stageA, 150, 150);
    expect(status(0)).toBe("Group of 2 objects selected");
    fireEvent.copy(stageA, { clipboardData });
    fireEvent.paste(stageB, { clipboardData });
    const pasted = elementsOf(deckB);
    expect(pasted).toHaveLength(2);
    expect(pasted[0]!.groupId).toBeDefined();
    expect(pasted[0]!.groupId).toBe(pasted[1]!.groupId);
    expect(pasted[0]!.groupId).not.toBe("g1");
    act(() => deckB.undo());
    expect(elementsOf(deckB)).toHaveLength(0);
  });

  it("selects the whole group again when undo brings it back under a selected member", () => {
    const session = makeSession(deckWith([shape("a", 100, 100), shape("b", 300, 100)]));
    render(editor(session, "Deck"));
    const stage = stageAt();
    click(stage, 150, 150);
    click(stage, 350, 150, true);
    fireEvent.keyDown(stage, { key: "g", metaKey: true });
    fireEvent.keyDown(stage, { key: "g", metaKey: true, shiftKey: true });
    click(stage, 150, 150);
    expect(status()).toBe("Shape selected");

    act(() => session.undo());
    expect(status()).toBe("Group of 2 objects selected");
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    expect(box(session, "a").x).toBe(101);
    expect(box(session, "b").x).toBe(301);
  });

  it("keeps the whole group selected after ungrouping one a box selection touched", () => {
    const session = makeSession(
      deckWith([
        { ...shape("a", 100, 100), groupId: "g1" },
        { ...shape("b", 300, 100), groupId: "g1" },
      ]),
    );
    render(editor(session, "Deck"));
    const stage = stageAt();
    // The box touches only a.
    drag(stage, stage, [50, 50], [150, 150]);
    expect(status()).toBe("Group of 2 objects selected");

    fireEvent.keyDown(stage, { key: "g", metaKey: true, shiftKey: true });
    expect(elementsOf(session).every((el) => el.groupId === undefined)).toBe(true);
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    expect(box(session, "a").x).toBe(101);
    expect(box(session, "b").x).toBe(301);
  });

  it("keeps the copies selected after ⌘D and ⌘V, so → moves the copies", () => {
    const deckA = makeSession(
      deckWith([
        { ...shape("a", 100, 100), groupId: "g1" },
        { ...shape("b", 300, 100), groupId: "g1" },
      ]),
    );
    const deckB = makeSession(deckWith([]));
    render(
      <>
        {editor(deckA, "A")}
        {editor(deckB, "B")}
      </>,
    );
    const stageA = stageAt(0);
    const stageB = stageAt(1);
    const store = new Map<string, string>();
    const clipboardData = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
    };

    click(stageA, 150, 150);
    fireEvent.keyDown(stageA, { key: "d", metaKey: true });
    expect(elementsOf(deckA)).toHaveLength(4);
    expect(status(0)).toBe("Group of 2 objects selected");
    const [, , copyA, copyB] = elementsOf(deckA);
    fireEvent.keyDown(stageA, { key: "ArrowRight" });
    expect(box(deckA, "a").x).toBe(100);
    expect(box(deckA, "b").x).toBe(300);
    expect(box(deckA, copyA!.id).x).toBe(copyA!.x + 1);
    expect(box(deckA, copyB!.id).x).toBe(copyB!.x + 1);

    click(stageA, 150, 150);
    fireEvent.copy(stageA, { clipboardData });
    fireEvent.paste(stageB, { clipboardData });
    expect(status(1)).toBe("Group of 2 objects selected");
    const pasted = elementsOf(deckB);
    expect(pasted).toHaveLength(2);
    fireEvent.keyDown(stageB, { key: "ArrowRight" });
    expect(elementsOf(deckB).map((el) => el.x)).toEqual(pasted.map((el) => el.x + 1));
  });

  it.each([90, 45])(
    "grows one object turned %i° along its own sides, keeping its shape",
    (rotation) => {
      const session = makeSession(
        deckWith([{ ...shape("a", 500, 300), width: 200, height: 50, rotation }]),
      );
      render(editor(session, `Deck ${rotation}`));
      const stage = stageAt();
      click(stage, 600, 325);
      expect(status()).toBe("Shape selected");
      fireEvent.keyDown(stage, { key: "ArrowRight", altKey: true, shiftKey: true });
      fireEvent.keyDown(stage, { key: "ArrowUp", altKey: true });
      expect(box(session, "a")).toMatchObject({ width: 210, height: 49, rotation });
    },
  );

  it("aligns, turns and grows a group as one object, keeping its layout", () => {
    const session = makeSession(
      deckWith([
        { ...shape("a", 100, 100), groupId: "g1" },
        { ...shape("b", 300, 100), groupId: "g1" },
      ]),
    );
    render(editor(session, "Deck"));
    const stage = stageAt();
    click(stage, 150, 150);
    expect(status()).toBe("Group of 2 objects selected");

    // Align left: the group, not each member, goes to the slide's left edge.
    fireEvent.click(screen.getByRole("button", { name: "Align left" }));
    expect(box(session, "a")).toMatchObject({ x: 0 });
    expect(box(session, "b")).toMatchObject({ x: 200 });

    // Rotation 90 turns the group about its centre (150, 150).
    const rotation = screen.getByRole("textbox", { name: "Rotation" });
    fireEvent.change(rotation, { target: { value: "90" } });
    fireEvent.keyDown(rotation, { key: "Enter" });
    const a = box(session, "a");
    expect(a.rotation).toBe(90);
    expect(a.x + a.width / 2).toBeCloseTo(150, 0);
    expect(a.y + a.height / 2).toBeCloseTo(50, 0);

    // ⌥→ grows the group's box, scaling its members together.
    act(() => session.undo());
    stage.focus();
    fireEvent.keyDown(stage, { key: "ArrowRight", altKey: true, shiftKey: true });
    expect(box(session, "a").width).toBeCloseTo(103.3, 1);
    expect(box(session, "b").x).toBeCloseTo(206.7, 1);
  });
});
