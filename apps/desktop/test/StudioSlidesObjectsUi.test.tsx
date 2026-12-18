// @vitest-environment jsdom
import {
  collectReferencedSlideAssetIds,
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  studioMaxSlideImageCrop,
  studioSlideImageRefusals,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { probeRasterDimensions } from "@zeke/shared/studioRasterDimensions";
import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesImportImage,
  type StudioSlidesSave,
  type StudioSlidesSession,
} from "../src/renderer/lib/studioSlidesSession.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import { declaredAfter, savedAnswer } from "./studioSlidesFixtures.ts";
import { fakeSlidesOutput } from "./fakeSlidesOutput.ts";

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

const tinyPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** A PNG's bytes that claim `width` × `height`, as the size probe reads them. */
const pngOf = (width: number, height: number): Uint8Array<ArrayBuffer> => {
  const bytes = Uint8Array.from(atob(tinyPngBase64), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};
const dataUrlOf = (bytes: Uint8Array) =>
  `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;

const photoBytes = pngOf(800, 400);
const photoUrl = dataUrlOf(photoBytes);

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "slide-1", elements }],
});

/** Studio's import, answering with the size of the bytes it was given, as the real one does. */
const importAsLibrary: StudioSlidesImportImage = async ({ bytes }) => ({
  ok: true,
  data: {
    libraryFileId: "library-photo",
    mimeType: "image/png",
    size: probeRasterDimensions(bytes),
  },
});

const makeSession = (
  deck: StudioSlidesDeck,
  importImage: StudioSlidesImportImage = importAsLibrary,
): StudioSlidesSession => {
  // As a saved version does, it declares every picture its deck shows.
  const assets = [...collectReferencedSlideAssetIds(deck)].map((assetId) => ({
    assetId,
    libraryFileId: `library-${assetId}`,
  }));
  return createStudioSlidesSession({
    assets,
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: vi.fn<StudioSlidesSave>(async (_deck, _base, changes) =>
      savedAnswer(2, declaredAfter(assets, changes), "ver-2"),
    ),
    requestLatest: () => undefined,
    importImage,
    saveDelayMs: 60_000,
  });
};

const renderEditor = (session: StudioSlidesSession, resolvedAssets = {}) =>
  render(
    <StudioSlidesEditor
      session={session}
      title="Q4 Review"
      subtitle="Studio · Only you"
      charts={[]}
      resolvedAssets={resolvedAssets}
      output={fakeSlidesOutput()}
      exporting={false}
    />,
  );

const elements = (session: StudioSlidesSession) => session.getSnapshot().deck.slides[0]!.elements;
const assetIdOf = (el: StudioSlideElement) => (el.kind === "image" ? el.assetId : null);
const only = (session: StudioSlidesSession) => {
  const [el, ...rest] = elements(session);
  expect(rest).toHaveLength(0);
  return el!;
};
const stage = () => screen.getByTestId("slides-stage");
const panel = () => screen.getByRole("complementary", { name: "Format" });

/** Selects the slide's first object from the keyboard. */
const selectFirst = () => {
  stage().focus();
  fireEvent.keyDown(stage(), { key: "Tab" });
};

const undo = () => fireEvent.keyDown(stage(), { key: "z", metaKey: true });

const typeInto = (name: string, value: string) => {
  const field = within(panel()).getByRole("textbox", { name });
  fireEvent.change(field, { target: { value } });
  fireEvent.keyDown(field, { key: "Enter" });
};

/** Picks a theme colour in the colour field called `field`. */
const chooseColour = (field: RegExp, swatch: RegExp) => {
  fireEvent.click(within(panel()).getByRole("button", { name: field }));
  fireEvent.click(screen.getByRole("button", { name: swatch }));
};

const openInsertMenu = () => fireEvent.click(screen.getByRole("button", { name: "Insert" }));

const fileInput = () => document.querySelector<HTMLInputElement>('input[type="file"]')!;

const choosePicture = (file: File) => {
  Object.defineProperty(fileInput(), "files", { value: [file], configurable: true });
  fireEvent.change(fileInput());
};

describe("the Insert menu and its shortcuts", () => {
  it("inserts a text box in the middle of the slide, ready to type, as one undo step", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    openInsertMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Text box/ }));
    expect(only(session)).toMatchObject({ kind: "text", x: 400, y: 320, paragraphs: [] });
    expect(screen.getByRole("textbox", { name: "Text box" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Text box" }), { key: "Escape" });
    undo();
    expect(elements(session)).toHaveLength(0);
  });

  it("inserts each of the four shapes from the Shape submenu, selected", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    const names = ["Rectangle", "Rounded rectangle", "Ellipse", "Pill"];
    for (const name of names) {
      openInsertMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Shape" }));
      fireEvent.click(screen.getByRole("menuitem", { name }));
    }
    expect(elements(session).map((el) => (el.kind === "shape" ? el.shape : el.kind))).toEqual([
      "rect",
      "roundRect",
      "ellipse",
      "pill",
    ]);
    expect(within(panel()).getByRole("heading", { level: 3 }).textContent).toBe("Shape · Pill");
    undo();
    expect(elements(session)).toHaveLength(3);
  });

  it("inserts a line and a text box with L and T, and from the toolbar's icons", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "l" });
    expect(only(session)).toMatchObject({ kind: "shape", shape: "line", height: 0 });
    stage().focus();
    fireEvent.keyDown(stage(), { key: "t" });
    expect(elements(session).at(-1)).toMatchObject({ kind: "text" });
    // Typing T in the new box is text, not another box.
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Text box" }), { key: "t" });
    expect(elements(session)).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Line" }));
    fireEvent.click(screen.getByRole("button", { name: "Shape" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Ellipse" }));
    expect(
      elements(session)
        .slice(2)
        .map((el) => (el.kind === "shape" ? el.shape : "")),
    ).toEqual(["line", "ellipse"]);
  });

  it("adds a new slide from the menu", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    openInsertMenu();
    const item = screen.getByRole("menuitem", { name: /^New slide/ });
    // ⌘M is macOS's Minimize, so the menu shows Control-M.
    expect(item.textContent).toContain("⌃M");
    expect(item.getAttribute("aria-keyshortcuts")).toBe("Control+M");
    fireEvent.click(item);
    expect(session.getSnapshot().deck.slides).toHaveLength(2);
  });

  it("adds a new slide after the current one with ⌃M, but not with ⌘M", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    fireEvent.keyDown(stage(), { key: "m", metaKey: true });
    expect(session.getSnapshot().deck.slides).toHaveLength(1);
    fireEvent.keyDown(stage(), { key: "m", ctrlKey: true });
    expect(session.getSnapshot().deck.slides).toHaveLength(2);
    expect(screen.getByRole("group", { name: "Slide 2" })).toBeTruthy();
  });

  it("leaves ⌃M to the field being typed in, such as the speaker notes", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    const notes = screen.getByRole("textbox", { name: "Speaker notes · slide 1" });
    fireEvent.keyDown(notes, { key: "m", ctrlKey: true });
    expect(session.getSnapshot().deck.slides).toHaveLength(1);
  });
});

describe("pictures", () => {
  it("inserts a chosen picture at its size in the middle of the slide and shows it at once", async () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    openInsertMenu();
    const click = vi.spyOn(fileInput(), "click").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Image…/ }));
    expect(click).toHaveBeenCalledTimes(1);
    choosePicture(new File([pngOf(400, 200)], "photo.png", { type: "image/png" }));
    await waitFor(() => expect(elements(session)).toHaveLength(1));
    expect(only(session)).toMatchObject({ kind: "image", x: 440, y: 260, width: 400, height: 200 });
    const assetId = assetIdOf(only(session));
    expect(stage().querySelector(`image[data-asset-id="${assetId}"]`)).toBeTruthy();
    expect(stage().textContent).not.toContain("Image unavailable");
    undo();
    expect(elements(session)).toHaveLength(0);
  });

  it("takes a pasted picture and a dropped one", async () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    stage().focus();
    const pasted = new File([photoBytes], "screenshot.png", { type: "image/png" });
    fireEvent.paste(stage(), { clipboardData: { getData: () => "", files: [pasted] } });
    await waitFor(() => expect(elements(session)).toHaveLength(1));

    const dropped = new File([photoBytes], "dropped.png", { type: "image/png" });
    fireEvent.drop(stage().parentElement!, {
      dataTransfer: { files: [dropped], types: ["Files"] },
    });
    await waitFor(() => expect(elements(session)).toHaveLength(2));
    expect(elements(session).every((el) => el.kind === "image")).toBe(true);
  });

  it("adds dropped pictures only while the deck has room to show them", async () => {
    // Slides after the first show all but two of the pictures a document holds.
    const full = Array.from({ length: 4 }, (_slide, s) => ({
      id: `pictures-${s}`,
      elements: Array.from({ length: s < 3 ? 64 : 62 }, (_, i) => ({
        id: `photo-${s}-${i}`,
        kind: "image" as const,
        assetId: `asset-${s}-${i}`,
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      })),
    }));
    const deck = { ...deckWith([]), slides: [...deckWith([]).slides, ...full] };
    expect(full.flatMap((slide) => slide.elements)).toHaveLength(studioMaxDocumentAssets - 2);
    const session = makeSession(deck);
    renderEditor(session);
    const dropped = Array.from(
      { length: 5 },
      (_, i) => new File([photoBytes], `dropped-${i}.png`, { type: "image/png" }),
    );
    fireEvent.drop(stage().parentElement!, { dataTransfer: { files: dropped, types: ["Files"] } });
    await waitFor(() => expect(elements(session)).toHaveLength(2));
    await screen.findByText(studioSlideImageRefusals.tooMany);
  });

  it("refuses a picture over the size limit with a clear message, and adds nothing", async () => {
    const importImage = vi.fn<StudioSlidesImportImage>(importAsLibrary);
    const session = makeSession(deckWith([]), importImage);
    renderEditor(session);
    const huge = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "huge.png", {
      type: "image/png",
    });
    choosePicture(huge);
    await screen.findByText(studioSlideImageRefusals.tooLarge);
    expect(importImage).not.toHaveBeenCalled();
    expect(elements(session)).toHaveLength(0);
  });
});

describe("notices", () => {
  it("shows the session's notice that arrived under the editor's own once that one is dismissed", async () => {
    const real = makeSession(deckWith([]));
    // The session's own notice, put in place as a reapply past the picture limit would.
    let sessionNotice: { readonly message: string } | null = null;
    let base = real.getSnapshot();
    let snapshot = base;
    const listeners = new Set<() => void>();
    const session: StudioSlidesSession = {
      ...real,
      getSnapshot: () => {
        const next = real.getSnapshot();
        if (next !== base || snapshot.notice !== sessionNotice) {
          base = next;
          snapshot = { ...next, notice: sessionNotice };
        }
        return snapshot;
      },
      subscribe: (listener) => {
        listeners.add(listener);
        const stop = real.subscribe(listener);
        return () => {
          listeners.delete(listener);
          stop();
        };
      },
    };
    renderEditor(session);
    choosePicture(
      new File([new Uint8Array(8 * 1024 * 1024 + 1)], "huge.png", { type: "image/png" }),
    );
    await screen.findByText(studioSlideImageRefusals.tooLarge);
    act(() => {
      sessionNotice = { message: studioSlideImageRefusals.notReapplied };
      for (const listener of listeners) listener();
    });
    expect(screen.queryByText(studioSlideImageRefusals.notReapplied)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(studioSlideImageRefusals.tooLarge)).toBeNull();
    expect(screen.getByText(studioSlideImageRefusals.notReapplied)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(studioSlideImageRefusals.notReapplied)).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });
});

describe("the Format panel for a shape", () => {
  const pill: StudioSlideElement = {
    id: "pill",
    kind: "shape",
    shape: "pill",
    x: 100,
    y: 100,
    width: 200,
    height: 80,
    fill: "#F6E6DF",
    stroke: "#C2603F",
    strokeWidth: 2,
    opacity: 0.5,
    label: { text: "+18% QoQ", fontSize: 26 },
  };

  it("switches kind keeping its text, fill, border and opacity, one undo step each", () => {
    const session = makeSession(deckWith([pill]));
    renderEditor(session);
    selectFirst();
    fireEvent.click(within(panel()).getByRole("radio", { name: "Ellipse" }));
    expect(only(session)).toEqual({ ...pill, shape: "ellipse" });
    undo();
    expect(only(session)).toEqual(pill);
  });

  it("changes fill, border, opacity and the text inside", () => {
    const session = makeSession(deckWith([pill]));
    renderEditor(session);
    selectFirst();
    chooseColour(/^Fill,/, /^Accent,/);
    expect(only(session)).toMatchObject({ fill: defaultStudioSlideTheme.accent });
    typeInto("Border weight", "3");
    expect(only(session)).toMatchObject({ strokeWidth: 4 });
    chooseColour(/^Border,/, /^None$/);
    expect(only(session)).not.toHaveProperty("stroke");
    expect(only(session)).not.toHaveProperty("strokeWidth");
    typeInto("Opacity", "100");
    expect(only(session)).not.toHaveProperty("opacity");
    typeInto("Text inside", "+20% QoQ");
    expect(only(session)).toMatchObject({ label: { text: "+20% QoQ", fontSize: 26 } });
    fireEvent.click(within(panel()).getByRole("radio", { name: "Left" }));
    expect(only(session)).toMatchObject({ label: { align: "left" } });
    undo();
    undo();
    expect(only(session)).toMatchObject({ label: { text: "+18% QoQ" } });
  });

  it("changes the size and colour of the text inside, one undo step each", () => {
    const session = makeSession(deckWith([pill]));
    renderEditor(session);
    selectFirst();
    typeInto("Text size", "40");
    expect(only(session)).toMatchObject({ label: { text: "+18% QoQ", fontSize: 40 } });
    chooseColour(/^Text colour,/, /^Accent,/);
    expect(only(session)).toMatchObject({
      label: { fontSize: 40, color: defaultStudioSlideTheme.accent },
    });
    undo();
    expect(only(session)).toEqual({ ...pill, label: { ...pill.label, fontSize: 40 } });
    undo();
    expect(only(session)).toEqual(pill);
  });
});

describe("the Format panel for a line", () => {
  const line: StudioSlideElement = {
    id: "line",
    kind: "shape",
    shape: "line",
    x: 100,
    y: 300,
    width: 400,
    height: 0,
    stroke: "#37352F",
  };

  it("sets colour, weight and arrow ends, and the canvas draws the heads", () => {
    const session = makeSession(deckWith([line]));
    renderEditor(session);
    selectFirst();
    expect(within(panel()).getByRole("heading", { level: 3 }).textContent).toBe("Line");
    expect(within(panel()).queryByRole("button", { name: /^Fill/ })).toBeNull();
    chooseColour(/^Line colour,/, /^Accent,/);
    typeInto("Line weight", "3");
    fireEvent.click(within(panel()).getByRole("button", { name: "End" }));
    expect(only(session)).toMatchObject({
      stroke: defaultStudioSlideTheme.accent,
      strokeWidth: 4,
      arrowEnd: true,
    });
    expect(stage().querySelectorAll("[data-arrow-head]")).toHaveLength(1);
    fireEvent.click(within(panel()).getByRole("button", { name: "Start" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "End" }));
    expect(only(session)).toMatchObject({ arrowStart: true });
    expect(only(session)).not.toHaveProperty("arrowEnd");
    undo();
    expect(only(session)).toMatchObject({ arrowStart: true, arrowEnd: true });
  });
});

describe("the Format panel for a picture", () => {
  const photo: StudioSlideElement = {
    id: "photo",
    kind: "image",
    assetId: "photo",
    x: 100,
    y: 100,
    width: 400,
    height: 200,
  };
  const assets = { photo: { dataUrl: photoUrl, mimeType: "image/png" } };

  it("crops keeping the picture in place, resets to its own size, and undoes each", () => {
    const session = makeSession(deckWith([photo]));
    renderEditor(session, assets);
    selectFirst();
    fireEvent.click(within(panel()).getByRole("button", { name: "Crop" }));
    typeInto("Crop left", "25");
    expect(only(session)).toMatchObject({
      x: 200,
      width: 300,
      crop: { left: 0.25, top: 0, right: 0, bottom: 0 },
    });
    fireEvent.click(within(panel()).getByRole("button", { name: "Reset size" }));
    // The cropped part of the 800 × 400 picture is 600 × 400, about the same centre.
    expect(only(session)).toMatchObject({ x: 50, y: 0, width: 600, height: 400 });
    undo();
    undo();
    expect(only(session)).toEqual(photo);
  });

  it("takes the largest crop a side has room for", () => {
    const session = makeSession(
      deckWith([{ ...photo, crop: { left: 0.0006, top: 0, right: 0, bottom: 0 } }]),
    );
    renderEditor(session, assets);
    selectFirst();
    fireEvent.click(within(panel()).getByRole("button", { name: "Crop" }));
    typeInto("Crop right", "99");
    const cropped = only(session);
    const crop = cropped.kind === "image" ? cropped.crop : undefined;
    expect(crop?.right).toBeGreaterThan(0.949);
    expect(crop!.left + crop!.right).toBeLessThanOrEqual(studioMaxSlideImageCrop);
  });

  it("sets corner radius, border, opacity and a description", () => {
    const session = makeSession(deckWith([photo]));
    renderEditor(session, assets);
    selectFirst();
    typeInto("Corner radius", "6");
    chooseColour(/^Border,/, /^Text,/);
    typeInto("Opacity", "80");
    typeInto("Description", "The team at the October offsite");
    expect(only(session)).toMatchObject({
      borderRadius: 6,
      stroke: defaultStudioSlideTheme.foreground,
      opacity: 0.8,
      alt: "The team at the October offsite",
    });
    expect(
      within(panel()).getByText("Read aloud by screen readers and kept in exports."),
    ).toBeTruthy();
    expect(stage().querySelector("image title")?.textContent).toBe(
      "The team at the October offsite",
    );
    undo();
    expect(only(session)).not.toHaveProperty("alt");
  });

  it("replaces the picture keeping its box", async () => {
    const session = makeSession(
      deckWith([{ ...photo, crop: { left: 0.1, top: 0, right: 0, bottom: 0 } }]),
    );
    renderEditor(session, assets);
    selectFirst();
    vi.spyOn(fileInput(), "click").mockImplementation(() => undefined);
    fireEvent.click(within(panel()).getByRole("button", { name: "Replace…" }));
    choosePicture(new File([pngOf(100, 100)], "new.png", { type: "image/png" }));
    await waitFor(() => expect(only(session)).not.toHaveProperty("crop"));
    expect(only(session)).toMatchObject({ x: 100, y: 100, width: 400, height: 200 });
    expect(assetIdOf(only(session))).not.toBe("photo");
    undo();
    expect(assetIdOf(only(session))).toBe("photo");
  });
});

describe("the Format panel's Text section", () => {
  const box: StudioSlideElement = {
    id: "title",
    kind: "text",
    x: 100,
    y: 100,
    width: 600,
    height: 100,
    paragraphs: [{ runs: [{ text: "Revenue" }] }],
    fontSize: 40,
  };

  it("sets font, size, colour, alignment and line spacing for the selected text box", () => {
    const session = makeSession(deckWith([box]));
    renderEditor(session);
    selectFirst();
    fireEvent.click(within(panel()).getByRole("button", { name: /^Font,/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Georgia" }));
    typeInto("Font size", "54");
    chooseColour(/^Text colour,/, /^Accent,/);
    fireEvent.click(within(panel()).getByRole("radio", { name: "Centre" }));
    fireEvent.click(within(panel()).getByRole("button", { name: /^Line spacing/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "1.5" }));
    expect(only(session)).toMatchObject({
      fontFamily: "serif",
      fontSize: 54,
      align: "center",
      lineHeight: 1.5,
      color: defaultStudioSlideTheme.accent,
    });
    undo();
    expect(only(session)).not.toHaveProperty("lineHeight");
    // Line spacing is in the panel now, not the toolbar's alignment menu.
    fireEvent.click(screen.getByRole("button", { name: "Alignment" }));
    expect(screen.queryByText("Line spacing", { selector: "[role=menu] *" })).toBeNull();
  });

  it("moves the text tools into the Format drawer in a narrow pane, closed by ✕ or Escape", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly #cb: (entries: ReadonlyArray<{ contentRect: { width: number } }>) => void;
        constructor(cb: (entries: ReadonlyArray<{ contentRect: { width: number } }>) => void) {
          this.#cb = cb;
        }
        observe() {
          this.#cb([{ contentRect: { width: 464 } }]);
        }
        disconnect() {}
      },
    );
    const session = makeSession(deckWith([box]));
    renderEditor(session);
    const toolbar = screen.getByRole("toolbar", { name: "Edit" });
    expect(within(toolbar).queryByRole("button", { name: "Bold" })).toBeNull();
    expect(within(toolbar).queryByRole("button", { name: /^Font/ })).toBeNull();
    expect(within(toolbar).getByRole("button", { name: "Insert" })).toBeTruthy();

    selectFirst();
    fireEvent.click(screen.getByRole("button", { name: "Format" }));
    expect(within(panel()).getByRole("heading", { name: "Text box" })).toBeTruthy();
    fireEvent.click(within(panel()).getByRole("button", { name: "Bold" }));
    expect(only(session)).toMatchObject({ paragraphs: [{ runs: [{ bold: true }] }] });
    fireEvent.click(within(panel()).getByRole("button", { name: "Bullets" }));
    expect(only(session)).toMatchObject({ paragraphs: [{ bullet: true }] });

    fireEvent.keyDown(within(panel()).getByRole("button", { name: "Bold" }), { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Format" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Format" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Close Format" }));
    expect(screen.queryByRole("complementary", { name: "Format" })).toBeNull();
    // The deck stays open.
    expect(screen.getByRole("region", { name: "Q4 Review slides editor" })).toBeTruthy();
  });
});
