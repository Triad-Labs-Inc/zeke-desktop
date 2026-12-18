// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { studioMaxDocumentCharts } from "@zeke/shared/studioDocumentContracts";
import {
  defaultStudioSlideTheme,
  type StudioSlide,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import { studioSlideBuiltInThemes } from "@zeke/shared/studioSlidesThemes";
import { afterEach, describe, expect, it } from "vitest";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesSession,
} from "../src/renderer/lib/studioSlidesSession.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import { refuseSlidesImages, savedAnswer } from "./studioSlidesFixtures.ts";
import { fakeSlidesOutput } from "./fakeSlidesOutput.ts";

installDialogShims();

afterEach(() => {
  cleanup();
});

const night = studioSlideBuiltInThemes.find((t) => t.id === "night")!.theme;

const deckOf = (slides: ReadonlyArray<StudioSlide>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides,
});

const titleBox = {
  id: "title",
  kind: "text",
  x: 80,
  y: 48,
  width: 1120,
  height: 104,
  paragraphs: [{ runs: [{ text: "Revenue" }] }],
} as const;

const makeSession = (deck: StudioSlidesDeck) => {
  let version = 1;
  return createStudioSlidesSession({
    assets: [],
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: async () => {
      version += 1;
      return savedAnswer(version, [], `ver-${version}`);
    },
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    saveDelayMs: 60_000,
  });
};

const renderEditor = (session: StudioSlidesSession) =>
  render(
    <StudioSlidesEditor
      session={session}
      title="Plan"
      subtitle="Studio · Only you"
      charts={[]}
      resolvedAssets={{}}
      output={fakeSlidesOutput()}
      exporting={false}
    />,
  );

const deckNow = (session: StudioSlidesSession) => session.getSnapshot().deck;

const railItem = (index: number) => {
  const rail = screen.getByRole("navigation", { name: "Slides" });
  const buttons = within(rail).getAllByRole("button", { name: /^Slide \d+:/ });
  return buttons[index]!.closest("li")!;
};

const openSubmenu = (name: string) => {
  const trigger = screen.getByRole("menuitem", { name });
  fireEvent.click(trigger);
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
};

describe("layouts in the Slides editor", () => {
  it("adds a slide from the layout chosen under New slide after", () => {
    const session = makeSession(deckOf([{ id: "s1", elements: [] }]));
    renderEditor(session);
    fireEvent.contextMenu(railItem(0));
    openSubmenu("New slide after");
    fireEvent.click(screen.getByRole("menuitem", { name: "Two columns" }));
    const added = deckNow(session).slides[1]!;
    expect(added.layout).toBe("twoColumns");
    expect(added.elements).toHaveLength(3);
    // The new slide is shown; its empty starter boxes carry a hint there only, never in the rail.
    expect(document.querySelectorAll("[data-empty-text-hint]")).toHaveLength(3);
    const rail = screen.getByRole("navigation", { name: "Slides" });
    expect(rail.querySelectorAll("[data-empty-text-hint]")).toHaveLength(0);
  });

  it("adds a slide with the current slide's layout on ⌃M, and Title and body after one with none", () => {
    const session = makeSession(
      deckOf([
        { id: "made", layout: "section", elements: [] },
        { id: "agent", elements: [] },
      ]),
    );
    renderEditor(session);
    const editor = screen.getByRole("region", { name: "Plan slides editor" });
    fireEvent.keyDown(editor, { key: "m", ctrlKey: true });
    expect(deckNow(session).slides[1]!.layout).toBe("section");

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Slides" })).getAllByRole("button", {
        name: /^Slide 3:/,
      })[0]!,
    );
    fireEvent.keyDown(editor, { key: "m", ctrlKey: true });
    expect(deckNow(session).slides[3]!.layout).toBe("titleAndBody");
  });

  it("changes the current slide's layout from the toolbar, adding only missing boxes", () => {
    const start = deckOf([{ id: "s1", elements: [titleBox] }]);
    const session = makeSession(start);
    renderEditor(session);
    fireEvent.click(screen.getByRole("button", { name: "Layout" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Title and body" }));
    const slide = deckNow(session).slides[0]!;
    expect(slide.layout).toBe("titleAndBody");
    expect(slide.elements[0]).toEqual(titleBox);
    expect(slide.elements.map((el) => el.kind)).toEqual(["text", "text"]);

    // Every box is there now, so a second change adds none and says so.
    fireEvent.click(screen.getByRole("button", { name: "Layout" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Title and body" }));
    expect(deckNow(session).slides[0]!.elements).toHaveLength(2);
    expect(screen.getByText(/adds no boxes here/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(deckNow(session)).toEqual(start);
  });

  it("keeps the arrow keys of a thumbnail's open menu in the menu", () => {
    const session = makeSession(
      deckOf([
        { id: "s1", elements: [] },
        { id: "s2", elements: [] },
      ]),
    );
    renderEditor(session);
    fireEvent.contextMenu(railItem(0));
    const item = screen.getByRole("menuitem", { name: "New slide after" });
    fireEvent.keyDown(item, { key: "ArrowRight" });
    fireEvent.keyDown(item, { key: "ArrowDown" });
    const rail = screen.getByRole("navigation", { name: "Slides" });
    const first = within(rail).getAllByRole("button", { name: /^Slide \d+:/ })[0]!;
    expect(first.getAttribute("aria-current")).toBe("true");
  });

  it("changes layout from a thumbnail's menu", () => {
    const session = makeSession(deckOf([{ id: "s1", elements: [] }]));
    renderEditor(session);
    fireEvent.contextMenu(railItem(0));
    openSubmenu("Change layout");
    fireEvent.click(screen.getByRole("menuitem", { name: "Big number" }));
    expect(deckNow(session).slides[0]!.layout).toBe("bigNumber");
    expect(deckNow(session).slides[0]!.elements).toHaveLength(2);
  });

  it("says why a chart layout cannot be added at the chart limit, and adds nothing", () => {
    const slides: Array<StudioSlide> = Array.from({ length: 4 }, (_, s) => ({
      id: `s${s}`,
      elements: Array.from({ length: studioMaxDocumentCharts / 4 }, (_c, i) =>
        newStudioSlideChart(`c${s}-${i}`, "column"),
      ),
    }));
    const session = makeSession(deckOf(slides));
    renderEditor(session);
    fireEvent.contextMenu(railItem(0));
    openSubmenu("New slide after");
    fireEvent.click(screen.getByRole("menuitem", { name: "Title and chart" }));
    expect(deckNow(session).slides).toHaveLength(4);
    expect(
      screen.getByText(`A deck holds at most ${studioMaxDocumentCharts} charts.`),
    ).toBeTruthy();
  });
});

describe("themes and the slide's background in the Slides editor", () => {
  it("changes theme from the toolbar as one undo step", () => {
    const start = deckOf([{ id: "s1", background: { color: "#ffffff" }, elements: [] }]);
    const session = makeSession(start);
    renderEditor(session);
    fireEvent.click(screen.getByRole("button", { name: "Theme" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Night" }));
    expect(deckNow(session).theme).toEqual(night);
    expect(deckNow(session).slides[0]!.background).toEqual({ color: night.background });

    fireEvent.click(screen.getByRole("button", { name: "Theme" }));
    expect(screen.getByRole("menuitem", { name: "Night" }).getAttribute("aria-current")).toBe(
      "true",
    );
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Night" }), { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(deckNow(session)).toBe(start);
  });

  it("sets the slide's background on the Slide tab, and returns it to the theme's", () => {
    const session = makeSession(deckOf([{ id: "s1", elements: [] }]));
    renderEditor(session);
    const panel = screen.getByRole("complementary", { name: "Format" });
    fireEvent.click(within(panel).getByRole("tab", { name: "Slide" }));
    fireEvent.click(within(panel).getByRole("button", { name: /^Background colour/ }));
    fireEvent.click(
      screen.getByRole("button", { name: `Accent, ${defaultStudioSlideTheme.accent}` }),
    );
    expect(deckNow(session).slides[0]!.background).toEqual({
      color: defaultStudioSlideTheme.accent,
    });

    fireEvent.click(within(panel).getByRole("button", { name: /^Background colour/ }));
    fireEvent.click(screen.getByRole("button", { name: "Theme background" }));
    expect(deckNow(session).slides[0]!.background).toBeUndefined();
  });
});
