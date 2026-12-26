// @vitest-environment jsdom
import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioFilesView } from "../src/renderer/components/studio/studio-files-view.tsx";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { StudioSlidesDocument } from "../src/renderer/components/studio/studio-slides-document.tsx";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  createStudioSlidesSession,
  type StudioSlidesSave,
  type StudioSlidesSession,
} from "../src/renderer/lib/studioSlidesSession.ts";
import {
  pendingDocSaveCountForTests,
  resetPendingDocSavesForTests,
} from "../src/renderer/lib/studioWorkspaceSwitch.ts";
import type {
  StudioLibraryFileSlidesPreviewPayload,
  StudioResolvedPreviewAsset,
} from "../src/studioIpc.ts";
import type { SlidesOutput } from "../src/renderer/lib/slidesOutput.ts";
import { fakeSlidesOutput } from "./fakeSlidesOutput.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import {
  declaredAfter,
  makeViewerDeckV1,
  migrateV1Deck,
  refuseSlidesImages,
  savedAnswer,
} from "./studioSlidesFixtures.ts";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetPendingDocSavesForTests();
});

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };

const tinyPngDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const resolvedAssets: Readonly<Record<string, StudioResolvedPreviewAsset>> = {
  "asset-diagram": { dataUrl: tinyPngDataUrl, mimeType: "image/png" },
};
const declaredAssets = [{ assetId: "asset-diagram", libraryFileId: "library-diagram" }];

const revenueChart: StudioChartSpec = {
  id: "chart-q4-rev",
  kind: "column",
  title: "Quarterly Revenue",
  categories: ["Q1", "Q2", "Q3", "Q4"],
  series: [
    { id: "actual", name: "Actual", values: [120, 185, 210, 260] },
    { id: "plan", name: "Plan", values: [110, 170, 195, 245] },
  ],
  valueAxis: { format: "currency", unit: "$" },
  legendPosition: "bottom",
  showDataLabels: true,
};

const fiveSlideDeck: StudioSlidesDeck = migrateV1Deck(makeViewerDeckV1(revenueChart.id));

const makeSession = (
  options: {
    readonly deck?: StudioSlidesDeck;
    readonly canEdit?: boolean;
    readonly save?: StudioSlidesSave;
  } = {},
) => {
  let version = 1;
  const save =
    options.save ??
    vi.fn<StudioSlidesSave>(async (_deck, _base, changes) => {
      version += 1;
      return savedAnswer(version, declaredAfter(declaredAssets, changes), `ver-${version}`);
    });
  const session = createStudioSlidesSession({
    assets: declaredAssets,
    deck: options.deck ?? fiveSlideDeck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: options.canEdit ?? true,
    save,
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    saveDelayMs: 0,
  });
  return { session, save };
};

const renderEditor = (
  session: StudioSlidesSession,
  overrides: { output?: SlidesOutput; onClose?: () => void } = {},
) =>
  render(
    <StudioSlidesEditor
      session={session}
      title="Q4 Review"
      subtitle="Studio · Only you"
      charts={[revenueChart]}
      resolvedAssets={resolvedAssets}
      output={overrides.output ?? fakeSlidesOutput()}
      busy={false}
      {...(overrides.onClose !== undefined ? { onClose: overrides.onClose } : {})}
    />,
  );

const railButtons = () =>
  within(screen.getByRole("navigation", { name: "Slides" })).getAllByRole("button", {
    name: /^Slide \d+:/,
  });

const currentSlideNumber = () =>
  railButtons().findIndex((button) => button.getAttribute("aria-current") === "true") + 1;

const slideStore = (
  payload: StudioLibraryFileSlidesPreviewPayload,
  versions: ReadonlyArray<StudioLibraryFileVersion>,
  target: number | null,
) => {
  act(() => {
    studioStore.setState({
      scope: scopeA,
      enabled: true,
      libraryFiles: [payload.file],
      fileVersionsById: { [payload.file.fileId]: versions },
      previewTarget: { fileId: payload.file.fileId, versionNumber: target },
      previewState: { status: "ready", payload },
    });
  });
};

const deckFile = (fileId: string, latestVersionId: string): StudioLibraryFile => ({
  fileId,
  sourceChatId: null,
  projectId: null,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: "q4-review.slides.json",
  storagePath: `library/${fileId}/current/q4-review.slides.json`,
  originalPath: null,
  displayName: "q4-review.slides.json",
  mimeType: "application/json",
  sizeBytes: 4096,
  latestVersionId,
  createdAt: "2026-12-16T00:00:00Z",
  updatedAt: "2026-12-16T00:00:00Z",
  deletedAt: null,
});

const deckVersion = (fileId: string, versionNumber: number): StudioLibraryFileVersion => ({
  versionId: `ver-${versionNumber}`,
  fileId,
  versionNumber,
  snapshotPath: `library/${fileId}/versions/v${versionNumber}.json`,
  sha256: "abc",
  sizeBytes: 4096,
  pinned: false,
  runId: null,
  createdAt: "2026-12-16T00:00:00Z",
});

const deckPayload = (
  file: StudioLibraryFile,
  version: StudioLibraryFileVersion,
  isLatest: boolean,
): StudioLibraryFileSlidesPreviewPayload => ({
  kind: "slides",
  fileId: file.fileId,
  versionId: version.versionId,
  versionNumber: version.versionNumber,
  isLatest,
  displayName: file.displayName,
  relativePath: file.relativePath,
  mimeType: "application/json",
  sizeBytes: 4096,
  bytes: new Uint8Array(0),
  file,
  version,
  deck: fiveSlideDeck,
  charts: [revenueChart],
  assets: declaredAssets,
  resolvedAssets,
});

const notesField = (): HTMLTextAreaElement => {
  const field = screen.getByRole("textbox", { name: "Speaker notes · slide 1" });
  if (!(field instanceof HTMLTextAreaElement)) {
    throw new Error("Expected the notes to be a textarea.");
  }
  return field;
};

/** The part of a ResizeObserver callback the editor reads. */
type MeasuredWidth = (
  entries: ReadonlyArray<{ readonly contentRect: { readonly width: number } }>,
) => void;

const openMoreMenu = () => {
  fireEvent.click(screen.getByRole("button", { name: "More" }));
};

describe("<StudioSlidesEditor>", () => {
  it("shows every element kind, the slide rail, notes, the overflow check and Present", () => {
    const { session } = makeSession();
    renderEditor(session);
    const stage = screen.getByTestId("slides-stage");
    expect(railButtons()).toHaveLength(5);
    expect(currentSlideNumber()).toBe(1);
    expect(stage.textContent).toContain("Q4 Operating Review");
    expect(stage.textContent).toContain("●");
    expect(notesField().value).toBe("Speaker note for slide one.");
    expect(screen.queryByTestId("slides-overflow-badge")).toBeNull();

    // Fold the notes away and back.
    fireEvent.click(screen.getByRole("button", { name: "Hide speaker notes" }));
    expect(screen.queryByRole("textbox", { name: "Speaker notes · slide 1" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show speaker notes" }));

    // The arrow keys move through the rail.
    fireEvent.keyDown(railButtons()[0]!, { key: "ArrowDown" });
    expect(currentSlideNumber()).toBe(2);
    expect(screen.getByTestId("slides-stage").textContent).toContain("DESKTOP FIRST");
    expect(
      screen
        .getByTestId("slides-stage")
        .querySelector('image[data-asset-id="asset-diagram"]')
        ?.getAttribute("href"),
    ).toBe(tinyPngDataUrl);
    fireEvent.click(railButtons()[3]!);
    expect(
      screen.getByTestId("slides-stage").querySelector(`svg[data-chart-id="${revenueChart.id}"]`),
    ).not.toBeNull();
    fireEvent.keyDown(railButtons()[3]!, { key: "End" });
    expect(currentSlideNumber()).toBe(5);
    expect(screen.getByTestId("slides-overflow-badge").textContent).toContain("1 overflow");

    // Present from the current slide; Escape returns to the slide you finished on.
    fireEvent.click(screen.getByRole("button", { name: "Present" }));
    const overlay = screen.getByTestId("slides-present-overlay");
    expect(overlay.textContent).toContain("Slide 5 of 5");
    expect(within(overlay).queryByTestId("slides-overflow-badge")).toBeNull();
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(overlay.textContent).toContain("Slide 4 of 5");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("slides-present-overlay")).toBeNull();
    expect(currentSlideNumber()).toBe(4);
  });

  it("rings the whole slide for the keyboard only while nothing on it is selected", () => {
    renderEditor(makeSession().session);
    const stage = screen.getByTestId("slides-stage");
    expect(stage.className).toContain("focus-visible:ring-2");
    fireEvent.keyDown(stage, { key: "Tab" });
    expect(screen.getByTestId("slides-selection-frame")).toBeTruthy();
    expect(stage.className).not.toContain("focus-visible:ring");
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(stage.className).toContain("focus-visible:ring-2");
  });

  it("presents with ⌘↵, traps focus, makes the page inert and gives focus back", () => {
    const { session } = makeSession();
    const { container } = renderEditor(session);
    const present = screen.getByRole("button", { name: "Present" });
    present.focus();
    fireEvent.keyDown(present, { key: "Enter", metaKey: true });
    const overlay = screen.getByTestId("slides-present-overlay");
    expect(screen.getByTestId("slides-present-stage").style.width).toMatch(/^min\(100cqw,.*cqh\)$/);
    expect(container.inert).toBe(true);
    const next = within(overlay).getByRole("button", { name: "Next slide" });
    const exit = within(overlay).getByRole("button", { name: "Exit presentation" });
    exit.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(next);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(exit);
    // Keys typed into an input outside are not slide navigation.
    fireEvent.keyDown(window, { key: "ArrowLeft", metaKey: true });
    expect(overlay.textContent).toContain("Slide 1 of 5");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.inert).toBe(false);
    expect(container.getAttribute("aria-hidden")).toBeNull();
    expect(document.activeElement).toBe(present);
  });

  it("adds, duplicates, deletes and reorders slides from the rail, each as one undo step", async () => {
    const { session, save } = makeSession();
    renderEditor(session);

    fireEvent.click(screen.getByRole("button", { name: "New slide" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Title and body" }));
    expect(railButtons()).toHaveLength(6);
    expect(currentSlideNumber()).toBe(2);

    // ⌘D duplicates the selected slide and selects the copy.
    fireEvent.keyDown(railButtons()[1]!, { key: "d", metaKey: true });
    expect(railButtons()).toHaveLength(7);
    expect(currentSlideNumber()).toBe(3);

    // Delete removes it.
    fireEvent.keyDown(railButtons()[2]!, { key: "Delete" });
    expect(railButtons()).toHaveLength(6);

    // ⌥↓ moves the selected slide down.
    fireEvent.click(railButtons()[0]!);
    fireEvent.keyDown(railButtons()[0]!, { key: "ArrowDown", altKey: true });
    expect(session.getSnapshot().deck.slides[1]!.id).toBe(fiveSlideDeck.slides[0]!.id);
    expect(currentSlideNumber()).toBe(2);

    // Undo steps back through each change.
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(session.getSnapshot().deck.slides[0]!.id).toBe(fiveSlideDeck.slides[0]!.id);
    fireEvent.keyDown(screen.getByRole("region", { name: "Q4 Review slides editor" }), {
      key: "z",
      metaKey: true,
    });
    expect(railButtons()).toHaveLength(7);
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect(railButtons()).toHaveLength(6);

    await waitFor(() => expect(save).toHaveBeenCalled());
  });

  it("opens a slide's menu with right-click and moves slides by dragging", () => {
    const { session } = makeSession();
    renderEditor(session);

    const third = railButtons()[2]!.closest("li")!;
    fireEvent.contextMenu(third);
    expect(currentSlideNumber()).toBe(3);
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    expect(railButtons()).toHaveLength(6);

    const store = new Map<string, string>();
    const dataTransfer = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
      effectAllowed: "",
    };
    const first = railButtons()[0]!.closest("li")!;
    const last = railButtons()[5]!.closest("li")!;
    fireEvent.dragStart(first, { dataTransfer });
    fireEvent.dragOver(last, { dataTransfer, clientY: 10 });
    expect(screen.getByTestId("slides-drop-line")).toBeTruthy();
    fireEvent.drop(last, { dataTransfer, clientY: 10 });
    const ids = session.getSnapshot().deck.slides.map((slide) => slide.id);
    expect(ids.at(-1)).toBe(fiveSlideDeck.slides[0]!.id);
    expect(screen.queryByTestId("slides-drop-line")).toBeNull();
  });

  it("edits speaker notes as one undo step per burst of typing and saves them", async () => {
    const { session, save } = makeSession();
    renderEditor(session);
    const notes = notesField();
    fireEvent.change(notes, { target: { value: "Open with the 18%." } });
    fireEvent.change(notes, { target: { value: "Open with the 18%, then the Team plan." } });
    expect(session.getSnapshot().deck.slides[0]!.notes).toBe(
      "Open with the 18%, then the Team plan.",
    );
    await waitFor(() => expect(save).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(notesField().value).toBe("Speaker note for slide one.");
  });

  it("shows the Studio conflict banner for a deck and resolves it", async () => {
    const save = vi.fn<StudioSlidesSave>(async () => ({
      ok: false,
      conflict: true,
      message: "Document has moved to version v4; reload before patching.",
      latestVersionNumber: 4,
    }));
    const { session } = makeSession({ save });
    const onClose = vi.fn<() => void>();
    renderEditor(session, { onClose });
    fireEvent.change(notesField(), {
      target: { value: "Mine" },
    });
    const banner = await screen.findByTestId("decks-conflict-banner");
    expect(banner.textContent).toContain(
      "This deck changed while you were editing. Reload to see the latest, or reapply your edit on top.",
    );
    expect(within(banner).getByRole("button", { name: "Reapply edit" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled")).toBe(true);

    // Closing the banner keeps the change and says it is not saved.
    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss conflict" }));
    // Closing now would drop the change, so the editor asks first.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Not saved" }));
    expect(screen.getByTestId("decks-conflict-banner")).toBeTruthy();

    // An agent's v4 arrives; Reload latest shows it and drops the change.
    act(() => {
      session.receiveVersion({
        assets: [],
        deck: { ...fiveSlideDeck, slides: fiveSlideDeck.slides.slice(0, 2) },
        versionId: "ver-4",
        versionNumber: 4,
      });
    });
    fireEvent.click(screen.getByRole("button", { name: /Reload latest/ }));
    expect(screen.queryByTestId("decks-conflict-banner")).toBeNull();
    expect(railButtons()).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("folds the toolbar to fit a narrow pane: Align inside Arrange, zoom in ⋯, the overflow count alone", () => {
    // The editor is 380 px wide, as the preview pane can be in the smallest window.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly #cb: MeasuredWidth;
        constructor(cb: MeasuredWidth) {
          this.#cb = cb;
        }
        observe() {
          this.#cb([{ contentRect: { width: 380 } }]);
        }
        disconnect() {}
      },
    );
    try {
      const { session } = makeSession();
      renderEditor(session);
      fireEvent.keyDown(railButtons()[0]!, { key: "End" });
      const badge = screen.getByTestId("slides-overflow-badge");
      expect(badge.textContent).toBe("1");
      expect(badge.getAttribute("aria-label")).toBe("Layout overflow warnings, 1 overflow");
      // The status never shrinks; the tools scroll if they must.
      expect(badge.parentElement!.className).toContain("shrink-0");
      expect(screen.getByRole("toolbar", { name: "Edit" }).className).toContain("overflow-x-auto");

      expect(screen.queryByRole("button", { name: "Align" })).toBeNull();
      const stage = screen.getByTestId("slides-stage");
      stage.focus();
      fireEvent.keyDown(stage, { key: "a", metaKey: true });
      fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
      expect(screen.getByRole("menuitem", { name: "Align left" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /^Bring to front/ })).toBeTruthy();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });

      // Zoom moves into ⋯, and Format sits with the status, outside the scrolling tools.
      expect(screen.queryByRole("button", { name: /^Zoom/ })).toBeNull();
      expect(
        within(screen.getByRole("toolbar", { name: "Edit" })).queryByRole("button", {
          name: "Format",
        }),
      ).toBeNull();
      expect(screen.getByRole("button", { name: "Format" })).toBeTruthy();
      openMoreMenu();
      fireEvent.click(screen.getByRole("menuitemradio", { name: "200%" }));
      expect(screen.getByTestId("slides-stage").style.width).toBe("2560px");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps undo and redo working after a press on the grey around the slide or the page", () => {
    const { session } = makeSession();
    renderEditor(session);
    const stage = screen.getByTestId("slides-stage");
    stage.focus();
    fireEvent.keyDown(stage, { key: "a", metaKey: true });
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    const moved = session.getSnapshot().deck;
    expect(moved).not.toBe(fiveSlideDeck);

    // The grey clears the selection and keeps the keys on the slide.
    const surround = stage.parentElement!;
    fireEvent.pointerDown(surround, { button: 0 });
    expect(document.activeElement).toBe(stage);
    expect(screen.queryByText(/objects selected$/)).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "z", metaKey: true });
    expect(session.getSnapshot().deck).toBe(fiveSlideDeck);

    // With focus left on the page after a press in the editor, ⇧⌘Z and ⌘Z still reach the deck.
    stage.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "z", metaKey: true, shiftKey: true });
    expect(session.getSnapshot().deck).toBe(moved);
    fireEvent.keyDown(document.body, { key: "z", metaKey: true });
    expect(session.getSnapshot().deck).toBe(fiveSlideDeck);
    fireEvent.keyDown(document.body, { key: "z", metaKey: true, shiftKey: true });
    expect(session.getSnapshot().deck).toBe(moved);
  });

  it("leaves ⌘Z alone after a press outside the editor, such as on text in the chat beside it", () => {
    const { session } = makeSession();
    renderEditor(session);
    const stage = screen.getByTestId("slides-stage");
    stage.focus();
    fireEvent.keyDown(stage, { key: "a", metaKey: true });
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    const moved = session.getSnapshot().deck;

    const chat = document.createElement("p");
    chat.textContent = "A message beside the deck";
    document.body.append(chat);
    try {
      fireEvent.pointerDown(chat, { button: 0 });
      stage.blur();
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: "z", metaKey: true });
      expect(session.getSnapshot().deck).toBe(moved);
    } finally {
      chat.remove();
    }
  });

  it("never closes the deck on Escape: from a thumbnail, the slide, the notes or the page", async () => {
    const { session } = makeSession();
    const onClose = vi.fn<() => void>();
    renderEditor(session, { onClose });
    const stage = screen.getByTestId("slides-stage");
    for (const target of [railButtons()[1]!, stage, notesField(), document.body]) {
      target.focus();
      fireEvent.keyDown(target, { key: "Escape" });
    }
    // Escape with an object selected clears the selection and leaves the deck open.
    stage.focus();
    fireEvent.keyDown(stage, { key: "a", metaKey: true });
    expect(screen.getByText(/objects selected$/)).toBeTruthy();
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(screen.queryByText(/objects selected$/)).toBeNull();
    await act(async () => undefined);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Q4 Review slides editor" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("saves a pending change before closing, and asks when it cannot be saved", async () => {
    const answers: Array<(answer: Awaited<ReturnType<StudioSlidesSave>>) => void> = [];
    const save = vi.fn<StudioSlidesSave>(
      () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    );
    const { session } = makeSession({ save });
    const onClose = vi.fn<() => void>();
    renderEditor(session, { onClose });
    fireEvent.change(notesField(), { target: { value: "Last words" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    // A second close while the save runs does not close twice.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();

    // The save fails, so closing would lose the change: the editor asks.
    act(() => {
      answers[0]!({ ok: false, conflict: false, message: "The disk is full." });
    });
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("asks before Close leaves the editor while a change cannot be saved", async () => {
    const save = vi.fn<StudioSlidesSave>(async () => ({
      ok: false,
      conflict: true,
      message: "Document has moved to version v4; reload before patching.",
      latestVersionNumber: 4,
    }));
    const { session } = makeSession({ save });
    const onClose = vi.fn<() => void>();
    renderEditor(session, { onClose });
    fireEvent.change(notesField(), { target: { value: "Mine" } });
    await screen.findByTestId("decks-conflict-banner");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave without saving" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close anything once the editor is gone before its save ends", async () => {
    const answers: Array<(answer: Awaited<ReturnType<StudioSlidesSave>>) => void> = [];
    const save = vi.fn<StudioSlidesSave>(
      () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    );
    const { session } = makeSession({ save });
    const onClose = vi.fn<() => void>();
    const { unmount } = renderEditor(session, { onClose });
    fireEvent.change(notesField(), { target: { value: "Last words" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => {
      answers[0]!(savedAnswer(2, declaredAssets, "ver-2"));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("waits for saves before exporting and refuses to edit a read-only deck", async () => {
    const exportDeck = vi.fn<SlidesOutput["exportDeck"]>(async () => ({
      ok: false,
      message: "No room.",
    }));
    const { session } = makeSession({ canEdit: false });
    renderEditor(session, { output: fakeSlidesOutput({ exportDeck }) });
    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New slide" })).toBeNull();
    expect(notesField().readOnly).toBe(true);
    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "PDF" }));
    await waitFor(() => expect(exportDeck).toHaveBeenCalledWith("pdf"));
    expect(await screen.findByText("No room.")).toBeTruthy();
  });
});

describe("the Slides editor in the Studio preview pane", () => {
  it("says over the open deck what a download from its row left out", async () => {
    stubZeke({
      studioHandlers: {
        saveStudioDocumentExport: async () => ({
          ok: true,
          data: { saved: true, fileName: "Q4.pdf", warnings: ["2 pictures were left out."] },
        }),
      },
    });
    const file = deckFile("file-deck-1", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    act(() => studioStore.setState({ snapshotLoaded: true, activeView: "files" }));
    render(
      <>
        <StudioFilesView />
        <StudioPreviewPane />
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Q4 Review" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^PDF/ }));
    const preview = screen.getByLabelText("Preview of Q4 Review");
    expect(await within(preview).findByText("2 pictures were left out.")).toBeTruthy();
    expect(within(preview).getAllByTestId("file-preview-disclosure")).toHaveLength(1);
    fireEvent.click(within(preview).getByRole("button", { name: "Dismiss note" }));
    expect(within(preview).queryByTestId("file-preview-disclosure")).toBeNull();
  });

  it("opens a live deck in the editor, keeps it open after presenting and exports from the ⋯ menu", async () => {
    const zeke = stubZeke({});
    const file = deckFile("file-deck-1", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    render(<StudioPreviewPane />);

    expect(screen.getByRole("heading", { name: "Q4 Review" })).toBeTruthy();
    expect(screen.getByText("Studio · Only you")).toBeTruthy();
    // The latest version can be published (board E27).
    expect(screen.getByRole("button", { name: "Publish to a Space" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Present" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByLabelText("Preview of Q4 Review")).toBeTruthy();

    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "PowerPoint" }));
    await waitFor(() => {
      const call = zeke.studioCalls.find((c) => c.name === "saveStudioDocumentExportToDownloads");
      // Exactly the version on screen, which holds every saved change.
      expect(call?.args[0]).toEqual({
        fileId: file.fileId,
        format: "pptx",
        versionNumber: 1,
        expectedScope: scopeA,
      });
    });
    // The confirmation names the file and shows it in Finder.
    const toast = (await screen.findByText("export.pptx saved")).closest<HTMLElement>(
      '[role="status"]',
    )!;
    expect(toast.textContent).toContain("In Downloads · Show in Finder");
    fireEvent.click(within(toast).getByRole("button", { name: "Show in Finder" }));
    await waitFor(() => {
      const call = zeke.studioCalls.find((c) => c.name === "showStudioDocumentExport");
      expect(call?.args[0]).toEqual({ exportId: "export-1" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(studioStore.getState().previewTarget).toBeNull());
  });

  it("puts Studio's Expand in the deck's own header only when the page offers focus mode", () => {
    stubZeke({});
    const file = deckFile("file-deck-focus", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    const onToggleExpand = vi.fn<() => void>();
    const { rerender } = render(<StudioPreviewPane />);
    expect(screen.queryByRole("button", { name: "Expand preview" })).toBeNull();

    rerender(
      <StudioPreviewPane focus={{ expanded: false, onToggleExpand, backLabel: "Back to chat" }} />,
    );
    const editor = screen.getByRole("region", { name: "Q4 Review slides editor" });
    // One header, the editor's, holding Expand beside Present.
    expect(editor.querySelectorAll("header")).toHaveLength(1);
    const expand = within(editor.querySelector("header")!).getByRole("button", {
      name: "Expand preview",
    });
    fireEvent.click(expand);
    expect(onToggleExpand).toHaveBeenCalledTimes(1);

    rerender(
      <StudioPreviewPane focus={{ expanded: true, onToggleExpand, backLabel: "Back to chat" }} />,
    );
    // Expanded: the way back sits over the editor, and Expand turns into its way back too.
    expect(screen.getByRole("button", { name: "Back to chat" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to split view" })).toBeTruthy();
    expect(screen.queryByText(/\.slides\.json/)).toBeNull();
  });

  it("refreshes only the live deck that is open now", async () => {
    const zeke = stubZeke({});
    const file = deckFile("file-deck-open", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    const callsBefore = zeke.studioCalls.length;
    // A closed deck's late refresh must not start a read or cancel the open one's.
    await act(() => studioStore.getState().actions.refreshLivePreview("file-deck-closed"));
    expect(zeke.studioCalls.length).toBe(callsBefore);
    await act(() => studioStore.getState().actions.refreshLivePreview(file.fileId));
    expect(zeke.studioCalls.length).toBeGreaterThan(callsBefore);
  });

  it("saves edits through the Studio store, also under React's strict double effects", async () => {
    const zeke = stubZeke({});
    const file = deckFile("file-deck-strict", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    render(
      <StrictMode>
        <StudioPreviewPane />
      </StrictMode>,
    );
    fireEvent.click(screen.getByRole("button", { name: "New slide" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Blank" }));
    await waitFor(() => {
      const call = zeke.studioCalls.find((c) => c.name === "patchStudioDocument");
      expect(call?.args[0]).toMatchObject({
        fileId: file.fileId,
        expectedBaseVersionId: "ver-1",
        expectedBaseVersionNumber: 1,
        expectedScope: scopeA,
      });
    });
  });

  it("is waited for before the app quits, while it is open and once it has closed", async () => {
    const zeke = stubZeke({});
    const file = deckFile("file-deck-quit", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    render(<StudioPreviewPane />);
    expect(zeke.askToSaveStudioEdits()).not.toBeNull();
    const patch = window.zeke.patchStudioDocument.bind(window.zeke);
    const arrive = Promise.withResolvers<void>();
    vi.spyOn(window.zeke, "patchStudioDocument").mockImplementation(async (request) => {
      await arrive.promise;
      return patch(request);
    });
    const patches = () => zeke.studioCalls.filter((call) => call.name === "patchStudioDocument");
    fireEvent.click(screen.getByRole("button", { name: "New slide" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Blank" }));
    act(() => studioStore.getState().actions.closeFilePreview());
    expect(screen.queryByTestId("slides-stage")).toBeNull();
    const asked = zeke.askToSaveStudioEdits();
    expect(asked).not.toBeNull();
    arrive.resolve();
    await asked;
    expect(patches()).toHaveLength(1);
    await waitFor(() => expect(zeke.askToSaveStudioEdits()).toBeNull());
  });

  it("saves in its own workspace only, once it is back when the app moved on first", async () => {
    const zeke = stubZeke({});
    const file = deckFile("file-deck-moved", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    render(<StudioPreviewPane />);
    fireEvent.click(screen.getByRole("button", { name: "New slide" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Blank" }));
    act(() => studioStore.getState().actions.setScope({ ...scopeA, workspaceId: "ws-b" }));
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    const patches = () => zeke.studioCalls.filter((call) => call.name === "patchStudioDocument");
    expect(patches()).toHaveLength(0);
    act(() => studioStore.getState().actions.setScope(scopeA));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]!.args[0]).toMatchObject({
      fileId: file.fileId,
      expectedBaseVersionNumber: 1,
      expectedScope: scopeA,
    });
  });

  it("adds a picture to the deck's own workspace, even when the app has moved on", async () => {
    const zeke = stubZeke({});
    const file = deckFile("file-deck-picture", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    render(<StudioPreviewPane />);
    const read = Promise.withResolvers<ArrayBuffer>();
    const picture = Object.assign(new File(["x"], "photo.png", { type: "image/png" }), {
      arrayBuffer: () => read.promise,
    });
    fireEvent.drop(screen.getByTestId("slides-stage").parentElement!, {
      dataTransfer: { files: [picture], types: ["Files"] },
    });
    act(() => studioStore.getState().actions.setScope({ ...scopeA, workspaceId: "ws-b" }));
    read.resolve(new ArrayBuffer(1));
    const imports = () =>
      zeke.studioCalls.filter((call) => call.name === "importStudioSlidesImage");
    await waitFor(() => expect(imports()).toHaveLength(1));
    expect(imports()[0]!.args[0]).toMatchObject({ expectedScope: scopeA });
  });

  it("shows a stale deck read-only with no version chrome and exports what it shows", async () => {
    const zeke = stubZeke({});
    const file = deckFile("file-hist-1", "ver-2");
    const v1 = deckVersion(file.fileId, 1);
    const v2 = deckVersion(file.fileId, 2);
    slideStore(deckPayload(file, v1, false), [v2, v1], 1);
    render(<StudioPreviewPane />);

    expect(screen.queryByText(/Version 1/)).toBeNull();
    expect(screen.queryByRole("button", { name: "New slide" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Publish to a Space" })).toBeNull();
    openMoreMenu();
    expect(screen.queryByRole("menuitem", { name: /^Open version/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /^Restore version/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "PowerPoint" }));
    await waitFor(() => {
      const call = zeke.studioCalls.find((c) => c.name === "saveStudioDocumentExportToDownloads");
      expect(call?.args[0]).toEqual({
        fileId: file.fileId,
        format: "pptx",
        versionNumber: 1,
        expectedScope: scopeA,
      });
    });
  });

  it("shows an export's warnings over the live deck when an agent saved a newer version meanwhile", async () => {
    stubZeke({
      studioHandlers: {
        // Version 1 exported, while an agent's version 2 became the newest.
        saveStudioDocumentExportToDownloads: async () => ({
          ok: true,
          data: {
            exportId: "export-1",
            fileName: "q4-review-v1.pptx",
            folderName: "Downloads",
            versionNumber: 1,
            isLatestVersion: false,
            warnings: ["One chart was drawn as a picture."],
          },
        }),
      },
    });
    const file = deckFile("file-deck-warn", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    render(<StudioPreviewPane />);
    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "PowerPoint" }));
    await waitFor(() => {
      expect(studioStore.getState().previewDisclosure).toEqual({
        fileId: file.fileId,
        versionNumber: null,
        title: "Downloaded q4-review-v1.pptx",
        warnings: ["One chart was drawn as a picture."],
      });
    });
  });
});

describe("presenter view from Studio", () => {
  it("ends when the workspace changes and the deck closes", async () => {
    const zeke = stubZeke({ presenterViewOffered: true });
    const file = deckFile("file-deck-present", "ver-1");
    const version = deckVersion(file.fileId, 1);
    slideStore(deckPayload(file, version, true), [version], null);
    render(<StudioPreviewPane />);
    await act(async () => undefined);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Present" }));
    });
    expect(zeke.presenter.started).toHaveLength(1);

    act(() => {
      studioStore.getState().actions.setScope({ accountId: "acct-a", workspaceId: "ws-b" });
    });
    expect(zeke.presenter.endedIds).toEqual([1]);
  });
});

describe("an export's warnings", () => {
  it("are left unshown when the person opens another version while the export runs", async () => {
    let answer: (() => void) | undefined;
    stubZeke({
      studioHandlers: {
        saveStudioDocumentExportToDownloads: () =>
          new Promise((resolve) => {
            answer = () =>
              resolve({
                ok: true,
                data: {
                  exportId: "export-1",
                  fileName: "q4-review.pptx",
                  folderName: "Downloads",
                  versionNumber: 2,
                  isLatestVersion: true,
                  warnings: ["One chart was drawn as a picture."],
                },
              });
          }),
      },
    });
    const file = deckFile("file-deck-switch", "ver-2");
    const v1 = deckVersion(file.fileId, 1);
    const v2 = deckVersion(file.fileId, 2);
    slideStore(deckPayload(file, v2, true), [v2, v1], null);
    const exported = studioStore
      .getState()
      .actions.exportDocumentToDownloads(file.fileId, "pptx", 2);
    // The person opens version 1 while the live deck's export runs.
    act(() => {
      studioStore.setState({ previewTarget: { fileId: file.fileId, versionNumber: 1 } });
    });
    await act(async () => {
      answer?.();
      await exported;
    });
    expect(studioStore.getState().previewDisclosure).toBeNull();
  });
});

/** A deck opened at version 1 whose later version shows a picture with no preview. */
const openWithCutPicture = () => {
  const file = deckFile("file-deck-cut", "ver-1");
  const cut = { assetId: "asset-cut", libraryFileId: "library-cut" };
  // Too large to load while nothing showed it.
  const opened = {
    ...deckPayload(file, deckVersion(file.fileId, 1), true),
    assets: [...declaredAssets, cut],
  };
  const pastedBack: StudioSlidesDeck = {
    ...fiveSlideDeck,
    slides: fiveSlideDeck.slides.map((slide, index) =>
      index === 0
        ? {
            ...slide,
            elements: [
              ...slide.elements,
              {
                id: "back",
                kind: "image",
                assetId: cut.assetId,
                x: 0,
                y: 0,
                width: 9,
                height: 9,
              },
            ],
          }
        : slide,
    ),
  };
  const onRefreshLatest = vi.fn<() => Promise<void>>(async () => undefined);
  const show = (payload: StudioLibraryFileSlidesPreviewPayload) => (
    <StudioSlidesDocument
      payload={payload}
      title="Q4 Review"
      menuGroups={[]}
      onPatchDocument={async () => ({ ok: false, error: "internal_error", message: "No." })}
      onRefreshLatest={onRefreshLatest}
      onImportImage={refuseSlidesImages}
      presenter={undefined}
      exportToDownloads={async () => ({ ok: false, message: "Not in this test." })}
      onShowExport={() => undefined}
      busy={false}
      onClose={() => undefined}
    />
  );
  const view = render(show(opened));
  const shownWithoutPreview = (versionNumber: number) => ({
    ...deckPayload(file, deckVersion(file.fileId, versionNumber), true),
    assets: opened.assets,
    deck: pastedBack,
  });
  return { view, show, onRefreshLatest, shownWithoutPreview };
};

describe("<StudioSlidesDocument>", () => {
  it("reads the deck again once for a picture its saved version shows without a preview", () => {
    const { view, show, onRefreshLatest, shownWithoutPreview } = openWithCutPicture();
    expect(onRefreshLatest).not.toHaveBeenCalled();

    view.rerender(show(shownWithoutPreview(2)));
    expect(onRefreshLatest).toHaveBeenCalledTimes(1);
    // A picture that still has no preview after that read is not asked for again.
    view.rerender(show(shownWithoutPreview(2)));
    expect(onRefreshLatest).toHaveBeenCalledTimes(1);
  });

  it("asks again when the person's next save overtakes the read before it answers", () => {
    const { view, show, onRefreshLatest, shownWithoutPreview } = openWithCutPicture();
    view.rerender(show(shownWithoutPreview(2)));
    expect(onRefreshLatest).toHaveBeenCalledTimes(1);
    // The save's own version arrives and the read for version 2 is dropped.
    view.rerender(show(shownWithoutPreview(3)));
    expect(onRefreshLatest).toHaveBeenCalledTimes(2);
    // The read of version 3 answers, still without a preview: not asked again.
    view.rerender(show(shownWithoutPreview(3)));
    view.rerender(show(shownWithoutPreview(3)));
    expect(onRefreshLatest).toHaveBeenCalledTimes(2);
  });
});
