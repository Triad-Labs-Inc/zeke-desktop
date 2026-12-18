// @vitest-environment jsdom
import { deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlideTheme,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { HereNowBadge } from "../src/renderer/components/here-now-badge.tsx";
import { KindTile } from "../src/renderer/components/doc-kind-mark.tsx";
import { OpenDocContext } from "../src/renderer/components/doc-message-card.tsx";
import {
  StudioConflictBanner,
  StudioErrorBanner,
} from "../src/renderer/components/studio/studio-document-banners.tsx";
import { StudioPublishBar } from "../src/renderer/components/studio/studio-publish-bar.tsx";
import { SheetCellPresence } from "../src/renderer/components/studio/studio-sheets-presence.tsx";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesSave,
} from "../src/renderer/lib/studioSlidesSession.ts";
import type { CellPresenceMark } from "../src/renderer/lib/sheetsPresence.ts";
import { AudienceView } from "../src/renderer/present/audience-view.tsx";
import { PresenterView } from "../src/renderer/present/presenter-view.tsx";
import type { AudienceWindowApi, PresenterWindowApi } from "../src/slidesPresenterIpc.ts";
import type { StudioPublishZekeApi } from "../src/studioPublishIpc.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  openDocsSidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { fakeSlidesOutput } from "./fakeSlidesOutput.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { refuseSlidesImages, savedAnswer } from "./studioSlidesFixtures.ts";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * The dark theme over every Spaces M1 screen (#455, boards F32a and F32b):
 * surfaces, borders and text come from the `.dark` tokens, the slide's
 * desk is darker than the page, your selection stays ink with a light
 * ring, and a slide keeps its deck's own colours whatever the app's theme.
 * jsdom applies no stylesheet, so these read the classes that render
 * under `.dark`; spacesDarkThemeTokens.test.ts reads the tokens themselves.
 */

installDialogShims();
installEditorShims();

// jsdom has no font loading or layout; Electron's window has both.
Object.defineProperty(document, "fonts", {
  configurable: true,
  value: Object.assign(new EventTarget(), { ready: Promise.resolve(), check: () => true }),
});

beforeEach(() => {
  document.documentElement.classList.add("dark");
});

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove("dark");
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The renderer's sources as text, by their path under src/renderer.
const sources: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(
      [
        "../src/renderer/components/*.tsx",
        "../src/renderer/components/studio/*.tsx",
        "../src/renderer/present/*.tsx",
      ],
      { query: "?raw", import: "default", eager: true },
    ),
  ).map(([file, text]) => [file.replace("../src/renderer/", ""), text]),
);
const sourceOf = (file: string) => {
  const text = sources[file];
  if (text === undefined) throw new Error(`No source ${file}`);
  return text;
};

/** Colour classes that read in one theme only. */
const lightOnlyClass =
  /(?:^|\s)((?:[a-z-]+:)*(?:bg|text|border|ring|fill|stroke|outline|divide)-(?:white|black|(?:gray|slate|zinc|neutral|stone)-\d{2,3}|\[#[0-9a-fA-F]{3,8}\])(?:\/\d+)?)(?=\s|$)/g;

/**
 * Every light-only colour class under `root`, with no `dark:` partner on the
 * same element. A slide's drawing is the deck's, not the app's: its colours
 * are checked by {@link expectDeckColours} instead.
 */
const lightOnlyClassesIn = (root: Element): ReadonlyArray<string> =>
  [root, ...root.querySelectorAll("*")].flatMap((element) => {
    if (element.closest("svg[data-slide-id]") !== null) return [];
    const classes = element.getAttribute("class") ?? "";
    return [...classes.matchAll(lightOnlyClass)]
      .map((m) => m[1]!)
      .filter((cls) => !cls.startsWith("dark:"))
      .filter((cls) => {
        const property = cls.replace(/^(?:[a-z-]+:)*/, "").split("-")[0];
        return !classes.includes(`dark:${property}-`);
      });
  });

/** Each slide drawing under `root`: its first shape, its classes and its text fills. */
const slideDrawingsIn = (root: ParentNode) =>
  [...root.querySelectorAll<SVGSVGElement>("svg[data-slide-id]")].map((svg) => {
    const rect = svg.querySelector(":scope > rect");
    return {
      viewBox: svg.getAttribute("viewBox"),
      cover: [rect?.getAttribute("width"), rect?.getAttribute("height")],
      fill: rect?.getAttribute("fill"),
      classes: svg.getAttribute("class") ?? "",
      text: [...svg.querySelectorAll("text")].map((text) => text.getAttribute("fill")),
    };
  });

/**
 * Every slide drawing under `root` is painted edge to edge in `theme`'s
 * background, its words in `theme`'s foreground, and nothing in it follows
 * the app's theme (no `dark:` class).
 */
const expectDeckColours = (root: ParentNode, theme: StudioSlideTheme, minimum = 1) => {
  const drawings = slideDrawingsIn(root);
  expect(drawings.length).toBeGreaterThanOrEqual(minimum);
  for (const drawing of drawings) {
    expect(drawing.viewBox).toBe(`0 0 ${studioSlideWidth} ${studioSlideHeight}`);
    expect(drawing.cover).toEqual([String(studioSlideWidth), String(studioSlideHeight)]);
    expect(drawing.fill).toBe(theme.background);
    expect(drawing.classes).not.toContain("dark:");
    for (const fill of drawing.text) expect(fill).toBe(theme.foreground);
  }
};

const darkDeckTheme: StudioSlideTheme = {
  ...defaultStudioSlideTheme,
  background: "#1f2a37",
  surface: "#2b3746",
  foreground: "#f2f1ef",
  mutedForeground: "#a9b4c2",
  border: "#3b4756",
};

const textBox = (id: string, words: string, x: number, y: number): StudioSlideElement => ({
  id,
  kind: "text",
  x,
  y,
  width: 200,
  height: 100,
  paragraphs: [{ runs: [{ text: words }] }],
});

const deckIn = (theme: StudioSlideTheme): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...theme },
  slides: [
    { id: "slide-1", title: "Plan", elements: [textBox("a", "Alpha", 100, 100)], notes: "First" },
    { id: "slide-2", title: "Numbers", elements: [textBox("b", "Beta", 100, 100)] },
    { id: "slide-3", title: "Close", elements: [] },
  ],
});

const renderEditor = (deck: StudioSlidesDeck) => {
  const session = createStudioSlidesSession({
    assets: [],
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: vi.fn<StudioSlidesSave>(async () => savedAnswer(2, [], "ver-2")),
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    saveDelayMs: 60_000,
  });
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
  return session;
};

const editorRegion = () => screen.getByRole("region", { name: "Q4 Review slides editor" });
const stage = () => screen.getByTestId("slides-stage");

/** Selects the text box at (100, 100) on a stage drawn at 100%. */
const selectFirstObject = () => {
  const el = stage();
  el.setPointerCapture = () => undefined;
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, studioSlideWidth, studioSlideHeight),
  );
  fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 150, clientY: 150 });
  fireEvent.pointerUp(el, { pointerId: 1, clientX: 150, clientY: 150 });
  return screen.getByTestId("slides-selection-frame");
};

const byName = (a: string, b: string) => a.localeCompare(b);
const studio = (prefix: string) =>
  Object.keys(sources)
    .filter((file) => file.startsWith(`components/studio/${prefix}`))
    .toSorted(byName);

describe("Spaces M1 sources in the dark theme", () => {
  // Every colour class in these files reads in both themes, apart from the
  // ones below, each on purpose:
  // - deck content: layout previews draw a light slide in either theme;
  // - always dark: the presentation, presenter and audience views, and the
  //   toasts (bg-toast), whose white text and rings stay on dark;
  // - the slide canvas's fallback, covered edge to edge by the deck's own;
  // - saturated marks: collaborators' name tags and thumbnail dots, white
  //   on their colour, the dots ringed white on the slide they sit on.
  const exceptions: Readonly<Record<string, ReadonlyArray<string>>> = {
    "components/app-shell.tsx": ["bg-black/10", "dark:bg-black/45"],
    "components/private-copy-notice.tsx": ["focus-visible:ring-white/60", "hover:bg-white/10"],
    // Under a rect that paints the whole slide in the deck's background; the
    // canvas markup is pinned by StudioSlidesCanvasRichText's render hashes.
    "components/studio/studio-slide-canvas.tsx": ["bg-white"],
    "components/studio/studio-slides-chart-data.tsx": [
      "dark:shadow-[0_12px_32px_rgb(0_0_0/0.45)]",
      "shadow-[0_12px_32px_rgb(55_53_47/0.16)]",
    ],
    "components/studio/studio-slides-editor.tsx": [
      "border-amber-500/40",
      "dark:text-amber-300",
      "text-amber-700",
    ],
    "components/studio/studio-slides-export.tsx": ["focus-visible:ring-white/60"],
    "components/studio/studio-slides-layouts.tsx": [
      "bg-[#1f2a37]",
      "bg-[#37352f]",
      "bg-[#c9c7c1]",
      "bg-[#d9d3c7]",
      "bg-[#f2f1ef]",
      "bg-[#fbfaf7]",
      "text-[#1f2a37]",
    ],
    "components/studio/studio-slides-presence.tsx": ["border-white", "text-white"],
    "components/studio/studio-slides-present.tsx": ["bg-[#191816]"],
    "components/studio/studio-sheets-presence.tsx": ["text-white"],
    "components/studio/studio-document-banners.tsx": [
      "bg-amber-500/10",
      "dark:text-amber-300",
      "text-amber-600",
    ],
    "present/audience-view.tsx": ["bg-black"],
    "present/presenter-view.tsx": [
      "bg-[#191816]",
      "bg-[#F2F1EF]",
      "border-[#2E2C2A]",
      "border-[#4A4744]",
      "focus-visible:ring-[#F2F1EF]/60",
      "hover:bg-white",
      "hover:bg-white/5",
      "hover:text-[#F2F1EF]",
      "text-[#191816]",
      "text-[#A39F9A]",
      "text-[#F2F1EF]",
    ],
  };
  const files = [
    "components/space-home.tsx",
    "components/spaces-overview.tsx",
    "components/space-members-dialog.tsx",
    "components/create-space-dialog.tsx",
    "components/space-dialogs.tsx",
    "components/space-sidebar-rows.tsx",
    "components/doc-place-dialogs.tsx",
    "components/docs-sidebar.tsx",
    "components/docs-sidebar-rows.tsx",
    "components/docs-sidebar-top-rows.tsx",
    "components/docs-sidebar-toggle.tsx",
    "components/doc-kind-mark.tsx",
    "components/here-now-badge.tsx",
    "components/app-shell.tsx",
    "components/deck-page.tsx",
    "components/deck-page-actions.tsx",
    "components/deck-banners.tsx",
    "components/deck-version-preview.tsx",
    "components/sheet-page.tsx",
    "components/sheet-page-actions.tsx",
    "components/sheet-version-preview.tsx",
    "components/doc-history-panel.tsx",
    "components/doc-presence.tsx",
    "components/doc-banners.tsx",
    "components/private-copy-notice.tsx",
    ...studio("studio-slide"),
    ...studio("studio-sheets-"),
    ...studio("studio-publish-"),
    "components/studio/studio-doc-editor.tsx",
    "components/studio/studio-copied-from-note.tsx",
    "components/studio/studio-document-banners.tsx",
    "present/presenter-view.tsx",
    "present/audience-view.tsx",
  ];
  const palette =
    "gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
  const colourClass = new RegExp(
    String.raw`(?<![\w\-\[])(?:[a-z\-]+:)*(?:bg|text|border|ring|fill|stroke|outline|shadow|from|to|via|divide|decoration)-(?:white|black|(?:${palette})-\d{2,3}|\[[^\]\s]*(?:#[0-9a-fA-F]{3,8}|rgba?\()[^\]\s]*\])(?:\/\d+)?(?![\w\-])`,
    "g",
  );

  it.each(files)("%s uses the theme's tokens, apart from its listed exceptions", (file) => {
    const found = [...new Set(sourceOf(file).match(colourClass) ?? [])].toSorted(byName);
    expect(found).toEqual((exceptions[file] ?? []).toSorted(byName));
  });
});

describe("Small Spaces marks in the dark theme", () => {
  it("draws the kind tiles on their dark tints and here now in the online green", () => {
    render(
      <div data-testid="marks">
        <KindTile kind="doc" />
        <KindTile kind="slides" />
        <KindTile kind="sheets" />
        <HereNowBadge count={2} size="home" />
      </div>,
    );
    const marks = screen.getByTestId("marks");
    const classes = [...marks.children].map((child) => child.getAttribute("class") ?? "");
    expect(classes[0]).toContain("bg-kind-doc-tile");
    expect(classes[1]).toContain("bg-kind-slides-tile");
    expect(classes[2]).toContain("bg-kind-sheets-tile");
    expect(classes[3]).toContain("text-online");
    expect(lightOnlyClassesIn(marks)).toEqual([]);
  });

  it("keeps collaborators' name tags white on their own colour, over a frame in it", () => {
    const mark: CellPresenceMark = {
      collaborator: {
        connectionId: "c-1",
        userId: "u-priya",
        name: "Priya Raman",
        color: { strong: "#b4412f", tint: "#fbebe7" },
        cells: {
          sheetId: "s-model",
          startRow: 0,
          startCol: 0,
          endRow: 0,
          endCol: 0,
          editing: null,
        },
      },
      top: true,
      right: true,
      bottom: true,
      left: true,
      tag: true,
      typing: null,
    };
    render(
      <div data-testid="cell">
        <SheetCellPresence marks={[mark]} />
      </div>,
    );
    const tag = screen.getByTestId("sheet-presence-tag");
    expect(tag.className).toContain("text-white");
    expect(tag.style.backgroundColor).toBe("rgb(180, 65, 47)");
    expect(screen.getByTestId("sheet-presence-frame").style.borderTop).toContain("2px solid");
  });

  it("gives Studio's conflict, error and published banners dark-aware colours", () => {
    render(
      <div data-testid="banners">
        <StudioConflictBanner
          documentNoun="deck"
          message="The deck changed."
          latestVersionNumber={3}
          onReloadLatest={() => undefined}
          onReapplyEdit={null}
          onDismiss={() => undefined}
        />
        <StudioErrorBanner documentNoun="deck" message="Not saved." onDismiss={() => undefined} />
      </div>,
    );
    const conflict = screen.getByTestId("decks-conflict-banner");
    expect(conflict.className).toContain("border-border");
    expect(conflict.className).toContain("text-foreground");
    const icon = conflict.querySelector("svg");
    expect(icon?.getAttribute("class")).toContain("dark:text-amber-300");
    const error = screen.getByTestId("decks-error-banner");
    expect(error.className).toContain("bg-destructive/10");
    expect(error.className).toContain("text-destructive");
    expect(lightOnlyClassesIn(screen.getByTestId("banners"))).toEqual([]);
  });
});

describe("The Slides editor in the dark theme (F32b)", () => {
  it.each([1400, 900])(
    "sets the slide on the dark desk at %i px, with your selection ink and ringed",
    (width) => {
      stubWindowWidth(width);
      renderEditor(deckIn(defaultStudioSlideTheme));
      const surround = stage().parentElement!;
      expect(surround.className).toContain("bg-slide-stage");
      expect(surround.className).not.toMatch(/(?:^|\s)bg-muted(?:\s|$)/);
      expect(stage().className).toContain("shadow-slide");

      const frame = selectFirstObject();
      expect(frame.className).toContain("border-slide-selection");
      expect(frame.className).toContain("shadow-slide-selection");
      expect(frame.className).not.toContain("border-foreground");
      const handles = [...frame.querySelectorAll("[data-handle] > span")];
      expect(handles.length).toBeGreaterThan(0);
      for (const handle of handles) {
        expect(handle.className).toContain("border-slide-selection");
        expect(handle.className).toContain("bg-slide-handle");
        expect(handle.className).not.toContain("bg-background");
      }
      expect(lightOnlyClassesIn(editorRegion())).toEqual([]);
    },
  );

  it("opens the narrow Format drawer and the filmstrip on dark surfaces", () => {
    stubWindowWidth(900);
    renderEditor(deckIn(defaultStudioSlideTheme));
    fireEvent.click(screen.getByRole("button", { name: "Format" }));
    const drawer = screen.getByRole("complementary", { name: "Format" });
    expect(drawer.className).toMatch(/bg-(?:background|sidebar|popover)/);
    const filmstrip = screen.getByRole("navigation", { name: "Slides" });
    expect(filmstrip.className).toContain("bg-sidebar");
    expect(lightOnlyClassesIn(drawer)).toEqual([]);
    expect(lightOnlyClassesIn(filmstrip)).toEqual([]);
  });

  it("shows the read-only bar under 760 px on the page's own surface", () => {
    stubWindowWidth(740);
    renderEditor(deckIn(defaultStudioSlideTheme));
    const bar = screen.getByTestId("slides-narrow-bar");
    expect(bar.className).toContain("bg-background");
    expect(bar.className).toContain("border-border");
    expect(lightOnlyClassesIn(bar)).toEqual([]);
  });
});

describe("A slide keeps its deck's theme in either app theme", () => {
  it.each([
    ["a light deck in the dark app", defaultStudioSlideTheme, true],
    ["a dark deck in the light app", darkDeckTheme, false],
    ["a dark deck in the dark app", darkDeckTheme, true],
  ] as const)(
    "draws %s in the deck's colours: the slide, the rail and the presentation",
    (_name, theme, dark) => {
      document.documentElement.classList.toggle("dark", dark);
      stubWindowWidth(1400);
      renderEditor(deckIn(theme));
      // The slide and each rail thumbnail.
      expectDeckColours(editorRegion(), theme, 4);

      // ⌘↵ presents, the slide drawn in the deck's colours on the dark stage.
      fireEvent.keyDown(editorRegion(), { key: "Enter", metaKey: true });
      const overlay = screen.getByTestId("slides-present-overlay");
      expect(overlay.className).toContain("bg-[#191816]");
      expectDeckColours(overlay, theme);
    },
  );

  it.each([
    ["a light deck in the dark app", defaultStudioSlideTheme, true],
    ["a dark deck in the light app", darkDeckTheme, false],
  ] as const)("draws %s's filmstrip in the deck's colours", (_name, theme, dark) => {
    document.documentElement.classList.toggle("dark", dark);
    stubWindowWidth(900);
    renderEditor(deckIn(theme));
    const filmstrip = screen.getByRole("navigation", { name: "Slides" });
    expect(filmstrip.className).toContain("bg-sidebar");
    expectDeckColours(filmstrip, theme, 3);
    expectDeckColours(stage(), theme);
  });

  it("draws a light deck in the deck's colours in the presenter and audience windows", async () => {
    const deck = deckIn(defaultStudioSlideTheme);
    const load = { title: "Q4 Review", deck, charts: [], resolvedAssets: {}, startIndex: 0 };
    const presenterApi = {
      load: vi.fn<PresenterWindowApi["load"]>(async () => ({ ...load, index: 0 })),
      onSlideChanged: () => () => undefined,
      step: vi.fn<PresenterWindowApi["step"]>(),
      jump: vi.fn<PresenterWindowApi["jump"]>(),
      swapScreens: vi.fn<PresenterWindowApi["swapScreens"]>(),
      end: vi.fn<PresenterWindowApi["end"]>(),
    } satisfies PresenterWindowApi;
    render(<PresenterView api={presenterApi} />);
    const presenter = await screen.findByRole("main", { name: "Presenter view" });
    await waitFor(() => expect(slideDrawingsIn(presenter).length).toBeGreaterThanOrEqual(2));
    expectDeckColours(presenter, defaultStudioSlideTheme, 2);
    cleanup();

    const audienceApi = {
      load: vi.fn<AudienceWindowApi["load"]>(async () => ({
        slide: deck.slides[1]!,
        theme: deck.theme,
        charts: [],
        resolvedAssets: {},
      })),
      onSlideChanged: () => () => undefined,
      step: vi.fn<AudienceWindowApi["step"]>(),
      jump: vi.fn<AudienceWindowApi["jump"]>(),
      end: vi.fn<AudienceWindowApi["end"]>(),
    } satisfies AudienceWindowApi;
    const { container } = render(<AudienceView api={audienceApi} />);
    await waitFor(() => expect(slideDrawingsIn(container).length).toBe(1));
    expectDeckColours(container, defaultStudioSlideTheme);
  });
});

const q1 = "60000000-0000-4000-8000-000000000001";
const deckId = "d-q4";
const sheetId = "d-fy27";
const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

const spaceDeck = deckIn(defaultStudioSlideTheme);
const spaceDeckSnapshot = deckToYjsUpdate(spaceDeck);
const olderDeck = deckToYjsUpdate({
  ...spaceDeck,
  slides: [
    {
      id: "slide-kept",
      title: "Kept",
      elements: [
        { ...newStudioSlideTextBox("el-kept"), paragraphs: [{ runs: [{ text: "Kept" }] }] },
      ],
    },
  ],
});
const workbookOf = (a1: string): StudioSheetsWorkbook => ({
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [{ sheetId: "s-model", name: "Model", index: 0, cells: { A1: { input: a1 } } }],
  charts: [],
});
const sheetSnapshot = workbookToYjsUpdate(workbookOf("Live 741"));

const launch = (role: DocEncoded["role"] = "edit") => {
  const docs = [
    fakeDoc(deckId, "Q4 business review", { kind: "slides", spaceId: q1, isShared: true, role }),
    fakeDoc(sheetId, "FY27 revenue model", { kind: "sheets", spaceId: q1, isShared: true, role }),
    fakeDoc("d-notes", "Planning notes", { spaceId: q1, isShared: true, role }),
  ];
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs(docs),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 3 })]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", {
        role,
        memberCount: 3,
        createdBy: adaAccount.id,
        members: [
          { userId: adaAccount.id, name: "Ada Lovelace", image: null, role: "edit" },
          { userId: "u-priya", name: "Priya Raman", image: null, role: "edit" },
          { userId: "u-jonah", name: "Jonah Okafor", image: null, role: "view" },
        ],
      }),
    },
    openDocSnapshot: (id) =>
      id === deckId ? spaceDeckSnapshot : id === sheetId ? sheetSnapshot : undefined,
    openState: (base) => ({ ...base, synced: true }),
    versions: [
      fakeVersion("50000000-0000-4000-8000-000000000001", deckId, 1, base64Of(olderDeck), {
        title: "Q4 business review",
        createdAt: "2026-12-10T08:15:00.000Z",
      }),
      fakeVersion(
        "50000000-0000-4000-8000-000000000002",
        sheetId,
        1,
        base64Of(workbookToYjsUpdate(workbookOf("Kept 500"))),
        { title: "FY27 revenue model", createdAt: "2026-12-10T08:15:00.000Z" },
      ),
    ],
    studioSnapshot: emptyStudioSnapshot(),
  });
  render(<App />);
  return zeke;
};

const openQ1 = async () => {
  const user = userEvent.setup();
  await openDocsSidebar(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  return { user, home };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

describe("Spaces screens in the dark theme (F32a)", () => {
  it.each([1400, 900])(
    "draws a Space's home at %i px on the dark tokens, its tiles on dark tints",
    async (width) => {
      stubWindowWidth(width);
      launch();
      const { user, home } = await openQ1();
      expect(lightOnlyClassesIn(home)).toEqual([]);
      const rows = within(within(home).getByRole("list", { name: "Documents" })).getAllByRole(
        "button",
      );
      const tiles = rows.map((row) =>
        row.querySelector("[class*='bg-kind-']")?.getAttribute("class"),
      );
      expect(tiles.some((tile) => tile?.includes("bg-kind-slides-tile"))).toBe(true);
      expect(tiles.some((tile) => tile?.includes("bg-kind-sheets-tile"))).toBe(true);
      // New is the primary button, which turns light on dark; the open tab is underlined in foreground.
      const newButton = within(home).getByRole("button", { name: "New" });
      expect(newButton.className).toContain("bg-primary");
      expect(newButton.className).toContain("text-primary-foreground");
      const tab = within(within(home).getByRole("tablist", { name: "Kinds" })).getAllByRole(
        "tab",
      )[0]!;
      expect(tab.className).toContain("data-selected:border-foreground");

      // Its Members dialog.
      await user.click(within(home).getByRole("button", { name: "Members" }));
      const dialog = await screen.findByRole("dialog", { name: "Members of Q1 planning" });
      expect(lightOnlyClassesIn(dialog)).toEqual([]);
    },
    20_000,
  );

  it("draws the narrow Docs sidebar over a darker scrim", async () => {
    stubWindowWidth(900);
    launch();
    const user = userEvent.setup();
    const nav = await openDocsSidebar(user);
    const backdrop = screen.getByTestId("docs-sidebar-backdrop");
    expect(backdrop.className).toContain("bg-black/10");
    expect(backdrop.className).toContain("dark:bg-black/45");
    expect(lightOnlyClassesIn(nav)).toEqual([]);
  }, 20_000);

  it("draws the Spaces overview and Create a Space on the dark tokens", async () => {
    stubWindowWidth(1400);
    launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    expect(lightOnlyClassesIn(docsNav())).toEqual([]);
    await user.click(within(docsNav()).getByRole("button", { name: "Spaces" }));
    const overview = await screen.findByRole("main", { name: "Spaces" });
    expect(lightOnlyClassesIn(overview)).toEqual([]);

    await user.click(within(docsNav()).getByRole("button", { name: "Create a Space" }));
    const dialog = await screen.findByRole("dialog", { name: "Create a Space" });
    expect(lightOnlyClassesIn(dialog)).toEqual([]);
  }, 20_000);
});

const openDoc = async (title: string) => {
  const { user, home } = await openQ1();
  await user.click(within(home).getByRole("button", { name: new RegExp(title) }));
  const main = await screen.findByRole("main", { name: title });
  return { user, main };
};

describe("Space decks and sheets in the dark theme", () => {
  it("draws a Space deck's page and its version preview on the dark desk, in the deck's colours", async () => {
    stubWindowWidth(1400);
    launch();
    const { user, main } = await openDoc("Q4 business review");
    const editor = await within(main).findByRole("region", {
      name: "Q4 business review slides editor",
    });
    expect(lightOnlyClassesIn(main)).toEqual([]);
    expect(stage().parentElement!.className).toContain("bg-slide-stage");
    expectDeckColours(editor, defaultStudioSlideTheme, 3);

    await user.click(within(header(main)).getByRole("button", { name: "History" }));
    const panel = await screen.findByRole("complementary", { name: "History" });
    expect(lightOnlyClassesIn(panel)).toEqual([]);
    await user.click(await within(panel).findByRole("button", { name: /Version 1/ }));
    const version = await within(main).findByRole("region", {
      name: "Version of Q4 business review",
    });
    await waitFor(() => expect(slideDrawingsIn(version).length).toBeGreaterThanOrEqual(2));
    expectDeckColours(version, defaultStudioSlideTheme, 2);
    expect(lightOnlyClassesIn(version)).toEqual([]);
  }, 20_000);

  it.each([900, 740])(
    "draws a Space deck at %i px on dark surfaces, slides in the deck's colours",
    async (width) => {
      stubWindowWidth(width);
      launch();
      const { main } = await openDoc("Q4 business review");
      await within(main).findByRole("region", { name: "Q4 business review slides editor" });
      expect(lightOnlyClassesIn(main)).toEqual([]);
      expectDeckColours(
        within(main).getByRole("navigation", { name: "Slides" }),
        spaceDeck.theme,
        3,
      );
    },
    20_000,
  );

  it("draws a Space sheet, its toolbar, History and version preview on the dark tokens", async () => {
    stubWindowWidth(1400);
    launch();
    const { user, main } = await openDoc("FY27 revenue model");
    await within(main).findByRole("grid", { name: "Spreadsheet Model" });
    expect(lightOnlyClassesIn(main)).toEqual([]);

    await user.click(within(header(main)).getByRole("button", { name: "History" }));
    const panel = await screen.findByRole("complementary", { name: "History" });
    await user.click(await within(panel).findByRole("button", { name: /Version 1/ }));
    const version = await within(main).findByRole("region", {
      name: "Version of FY27 revenue model",
    });
    await within(version).findByText("Kept 500");
    expect(lightOnlyClassesIn(version)).toEqual([]);
    expect(lightOnlyClassesIn(panel)).toEqual([]);
  }, 20_000);

  it("draws Take a private copy and its toast on the dark tokens", async () => {
    stubWindowWidth(1400);
    launch();
    const { user, main } = await openDoc("FY27 revenue model");
    await within(main).findByRole("grid", { name: "Spreadsheet Model" });
    await user.click(within(header(main)).getByRole("button", { name: "Sheet options" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Take a private copy to Studio" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Take a private copy" });
    expect(dialog.className).toContain("shadow-dialog");
    expect(lightOnlyClassesIn(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Take a copy" }));
    const toast = await within(main).findByTestId("private-copy-toast");
    expect(toast.className).toContain("bg-toast");
    // The toast is dark in both themes: only its white hover and focus ring are fixed colours.
    expect(new Set(lightOnlyClassesIn(toast))).toEqual(
      new Set(["hover:bg-white/10", "focus-visible:ring-white/60"]),
    );
  }, 20_000);
});

describe("Publishing from Studio in the dark theme", () => {
  it("draws the publish bar and Publish to a Space on the dark tokens", async () => {
    stubZeke({
      spaces: adaSpaces([fakeSpaceSummary("s-fin", "Finance")]),
    });
    const api = {
      publishStudioDocument: vi.fn<StudioPublishZekeApi["publishStudioDocument"]>(
        () => new Promise(() => undefined),
      ),
      cancelStudioPublish: vi.fn<StudioPublishZekeApi["cancelStudioPublish"]>(async () => true),
      listStudioPublishedCopies: vi.fn<StudioPublishZekeApi["listStudioPublishedCopies"]>(
        async () => [],
      ),
    };
    const { container } = render(
      <OpenDocContext value={null}>
        <StudioPublishBar
          fileId="file-1"
          documentKind="sheets"
          title="Q4 forecast"
          scope={{ accountId: "ada-id", workspaceId: "w-engine" }}
          api={api}
        />
      </OpenDocContext>,
    );
    await act(async () => undefined);
    expect(lightOnlyClassesIn(container)).toEqual([]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    const dialog = await screen.findByRole("dialog");
    expect(lightOnlyClassesIn(dialog)).toEqual([]);
  });
});
