// @vitest-environment jsdom
import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  checkStudioDeckOverflow,
  defaultStudioSlideTheme,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfficeParseError } from "../src/office/ooxmlZip.ts";
import type { ParsedPptxDeck } from "../src/office/parsePptx.ts";
import { FilePreviewShell } from "../src/renderer/components/file-preview/file-preview-shell.tsx";
import type {
  FilePreviewActions,
  FilePreviewSource,
} from "../src/renderer/components/file-preview/file-preview-types.ts";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { StudioSlidesViewer } from "../src/renderer/components/studio/studio-slides-viewer.tsx";
import { makeOfficeSession, officeWork } from "../src/renderer/lib/office/officeClient.ts";
import { officeWorkerRefused } from "../src/renderer/lib/office/officeWorkerProtocol.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioLibraryFileBinaryPreviewPayload,
  StudioLibraryFileSlidesPreviewPayload,
  StudioResolvedPreviewAsset,
} from "../src/studioIpc.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
});

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };

const tinyPngDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const resolvedAssets: Readonly<Record<string, StudioResolvedPreviewAsset>> = {
  "asset-diagram": { dataUrl: tinyPngDataUrl, mimeType: "image/png" },
};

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

const fiveSlideDeck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Executive Overview",
      notes: "Speaker note for slide one.",
      elements: [
        {
          id: "s1-title",
          kind: "text",
          x: 64,
          y: 64,
          width: 1152,
          height: 88,
          text: "Q4 Operating Review",
          fontSize: 44,
          fontWeight: "bold",
        },
        {
          id: "s1-bullets",
          kind: "text",
          x: 64,
          y: 184,
          width: 1152,
          height: 400,
          text: "Summary points:",
          bullets: [
            "Enterprise workspaces grew 40% year-over-year.",
            "Local cache kept opening latency below 12ms.",
          ],
          fontSize: 22,
        },
      ],
    },
    {
      id: "slide-2",
      title: "Product Visual",
      notes: "Speaker note for slide two.",
      elements: [
        {
          id: "s2-pill",
          kind: "shape",
          shape: "pill",
          x: 64,
          y: 48,
          width: 240,
          height: 44,
          fill: "#5b6b8c",
          label: { text: "DESKTOP FIRST", color: "#ffffff", fontSize: 14, fontWeight: "semibold" },
        },
        {
          id: "s2-image",
          kind: "image",
          x: 64,
          y: 120,
          width: 640,
          height: 480,
          assetId: "asset-diagram",
          fit: "contain",
          alt: "Architecture diagram",
        },
      ],
    },
    {
      id: "slide-3",
      title: "Regional Metrics",
      notes: "Speaker note for slide three.",
      elements: [
        {
          id: "s3-table",
          kind: "table",
          x: 64,
          y: 120,
          width: 1152,
          height: 360,
          headerRow: true,
          rows: [
            ["Region", "Q3", "Q4"],
            ["North America", "$110M", "$142M"],
            ["Europe", "$64M", "$78M"],
          ],
        },
      ],
    },
    {
      id: "slide-4",
      title: "Revenue Chart",
      notes: "Speaker note for slide four.",
      elements: [
        {
          id: "s4-chart",
          kind: "chart",
          x: 80,
          y: 80,
          width: 1120,
          height: 540,
          chartId: revenueChart.id,
        },
      ],
    },
    {
      id: "slide-5",
      title: "Overflow Slide",
      notes: "Speaker note for slide five.",
      elements: [
        {
          id: "s5-overflow-text",
          kind: "text",
          x: 64,
          y: 80,
          width: 240,
          height: 56,
          fontSize: 22,
          text: "Deliberately long text that wraps across several lines and overflows its tight bounding box.",
        },
      ],
    },
  ],
};

const fiveSlideOverflow = checkStudioDeckOverflow(fiveSlideDeck);

describe("<StudioSlidesViewer> and <StudioPreviewPane> (#386)", () => {
  it("renders all 5 element kinds, thumbnails, speaker notes, keyboard navigation, Present Mode, and overflow indicator", () => {
    render(
      <StudioSlidesViewer
        deck={fiveSlideDeck}
        charts={[revenueChart]}
        overflowIssues={fiveSlideOverflow}
        resolvedAssets={resolvedAssets}
        title="q4-review.slides.json"
      />,
    );

    const viewer = screen.getByLabelText("q4-review.slides.json slides viewer");
    const stage = screen.getByTestId("slides-stage");
    const thumbRail = screen.getByLabelText("Slide thumbnails");

    // 5 clickable thumbnails in rail, slide 1 active.
    const thumbButtons = within(thumbRail).getAllByRole("button");
    expect(thumbButtons).toHaveLength(5);
    expect(thumbButtons[0]?.getAttribute("aria-current")).toBe("true");
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 1 of 5");

    // Slide 1: text + bullets + speaker notes.
    expect(stage.textContent).toContain("Q4 Operating Review");
    expect(stage.textContent).toContain("●");
    expect(screen.getByLabelText("Speaker notes").textContent).toContain(
      "Speaker note for slide one.",
    );
    expect(screen.queryByTestId("slides-overflow-badge")).toBeNull();

    // Toggle speaker notes off and back on.
    const notesBtn = screen.getByRole("button", { name: "Toggle speaker notes" });
    fireEvent.click(notesBtn);
    expect(screen.queryByLabelText("Speaker notes")).toBeNull();
    fireEvent.click(notesBtn);
    expect(screen.getByLabelText("Speaker notes").textContent).toContain(
      "Speaker note for slide one.",
    );

    // Navigate to slide 2 via ArrowRight -> shape + local data:image/png image.
    fireEvent.keyDown(viewer, { key: "ArrowRight" });
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 2 of 5");
    expect(stage.textContent).toContain("DESKTOP FIRST");
    const imageEl = stage.querySelector('image[data-asset-id="asset-diagram"]');
    expect(imageEl).not.toBeNull();
    expect(imageEl?.getAttribute("href")).toBe(tinyPngDataUrl);

    // Navigate to slide 3 via Space -> table cells render.
    fireEvent.keyDown(viewer, { key: " " });
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 3 of 5");
    expect(stage.textContent).toContain("North America");
    expect(stage.textContent).toContain("$142M");

    // Navigate to slide 4 via thumbnail click -> embedded vector chart SVG with exact values.
    fireEvent.click(thumbButtons[3]!);
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 4 of 5");
    const chartSvg = stage.querySelector(`svg[data-chart-id="${revenueChart.id}"]`);
    expect(chartSvg).not.toBeNull();
    const chartValues = Array.from(stage.querySelectorAll("[data-value]"))
      .map((node) => node.getAttribute("data-value") ?? "")
      .toSorted((a, b) => a.localeCompare(b));
    expect(chartValues).toEqual(["110", "120", "170", "185", "195", "210", "245", "260"]);

    // Navigate to slide 5 via End -> overflow badge + popover appear.
    fireEvent.keyDown(viewer, { key: "End" });
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 5 of 5");
    const overflowBadge = screen.getByTestId("slides-overflow-badge");
    expect(overflowBadge.textContent).toContain("1 overflow");
    fireEvent.click(overflowBadge);
    const popover = screen.getByTestId("slides-overflow-popover");
    expect(popover.textContent).toContain("s5-overflow-text");

    // Enter Present Mode -> dialog overlay appears, overflow badge is hidden inside overlay,
    // ArrowLeft navigates back to slide 4, Escape exits Present Mode.
    fireEvent.click(screen.getByRole("button", { name: "Present slides" }));
    const overlay = screen.getByTestId("slides-present-overlay");
    expect(overlay.getAttribute("role")).toBe("dialog");
    expect(within(overlay).queryByTestId("slides-overflow-badge")).toBeNull();
    expect(overlay.textContent).toContain("Slide 5 of 5");

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(overlay.textContent).toContain("Slide 4 of 5");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("slides-present-overlay")).toBeNull();

    // Home returns to slide 1.
    fireEvent.keyDown(viewer, { key: "Home" });
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 1 of 5");
  });

  it("renders <StudioSlidesViewer> inside <StudioPreviewPane> for kind='slides' payloads and keeps preview open on Present Mode Escape", () => {
    stubZeke({});
    const slidesFile: StudioLibraryFile = {
      fileId: "file-deck-1",
      sourceChatId: null,
      sourceChatTitle: null,
      origin: "generated",
      relativePath: "q4-review.slides.json",
      storagePath: "library/file-deck-1/current/q4-review.slides.json",
      originalPath: null,
      displayName: "q4-review.slides.json",
      mimeType: "application/json",
      sizeBytes: 4096,
      latestVersionId: "ver-1",
      createdAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-16T00:00:00Z",
      deletedAt: null,
    };
    const version1: StudioLibraryFileVersion = {
      versionId: "ver-1",
      fileId: "file-deck-1",
      versionNumber: 1,
      snapshotPath: "library/file-deck-1/versions/v1.json",
      sha256: "abc",
      sizeBytes: 4096,
      pinned: false,
      runId: null,
      createdAt: "2026-12-16T00:00:00Z",
    };
    const payload: StudioLibraryFileSlidesPreviewPayload = {
      kind: "slides",
      fileId: slidesFile.fileId,
      versionId: version1.versionId,
      versionNumber: 1,
      isLatest: true,
      displayName: slidesFile.displayName,
      relativePath: slidesFile.relativePath,
      mimeType: "application/json",
      sizeBytes: 4096,
      bytes: new Uint8Array(0),
      file: slidesFile,
      version: version1,
      deck: fiveSlideDeck,
      charts: [revenueChart],
      overflowIssues: fiveSlideOverflow,
      resolvedAssets,
    };

    act(() => {
      studioStore.setState({
        scope: scopeA,
        enabled: true,
        libraryFiles: [slidesFile],
        fileVersionsById: { [slidesFile.fileId]: [version1] },
        previewTarget: { fileId: slidesFile.fileId, versionNumber: null },
        previewState: { status: "ready", payload },
      });
    });

    render(<StudioPreviewPane />);

    expect(screen.getByLabelText("Preview of q4-review.slides.json")).toBeTruthy();
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 1 of 5");

    // Enter Present Mode and press Escape: Present Mode closes, but Preview Pane stays open!
    fireEvent.click(screen.getByRole("button", { name: "Present slides" }));
    expect(screen.getByTestId("slides-present-overlay")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("slides-present-overlay")).toBeNull();
    expect(screen.getByLabelText("Preview of q4-review.slides.json")).toBeTruthy();
  });

  it("ignores modifier-key shortcuts and editable inputs, and steps backward immediately after deck shrinks", () => {
    const { rerender } = render(
      <div>
        <input aria-label="Outside text input" />
        <StudioSlidesViewer
          deck={fiveSlideDeck}
          charts={[revenueChart]}
          overflowIssues={fiveSlideOverflow}
          resolvedAssets={resolvedAssets}
          title="Q4 Review"
        />
      </div>,
    );

    const viewer = screen.getByLabelText("Q4 Review slides viewer");
    // Move to slide 5 (index 4).
    fireEvent.keyDown(viewer, { key: "End" });
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 5 of 5");

    // Cmd+ArrowLeft and Ctrl+ArrowLeft must not hijack app/OS shortcuts.
    fireEvent.keyDown(viewer, { key: "ArrowLeft", metaKey: true });
    fireEvent.keyDown(viewer, { key: "ArrowLeft", ctrlKey: true });
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 5 of 5");

    // Enter Present Mode and verify keys originating in an input are ignored.
    fireEvent.click(screen.getByRole("button", { name: "Present slides" }));
    const outsideInput = screen.getByLabelText("Outside text input");
    fireEvent.keyDown(outsideInput, { key: "ArrowLeft" });
    expect(screen.getByTestId("slides-present-overlay").textContent).toContain("Slide 5 of 5");
    fireEvent.keyDown(window, { key: "Escape" });

    // Shrink the deck in place from 5 slides to 2 slides; first Previous click must reach Slide 1.
    const smallerDeck: StudioSlidesDeck = {
      ...fiveSlideDeck,
      slides: fiveSlideDeck.slides.slice(0, 2),
    };
    rerender(
      <div>
        <input aria-label="Outside text input" />
        <StudioSlidesViewer
          deck={smallerDeck}
          charts={[revenueChart]}
          overflowIssues={[]}
          resolvedAssets={resolvedAssets}
          title="Q4 Review"
        />
      </div>,
    );
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 2 of 2");
    fireEvent.click(screen.getByRole("button", { name: "Previous slide" }));
    expect(screen.getByTestId("slides-counter").textContent).toBe("Slide 1 of 2");
  });

  it("traps Tab focus inside Present Mode, marks background inert, sizes stage by width and height, and restores focus on exit", () => {
    const { container } = render(
      <StudioSlidesViewer
        deck={fiveSlideDeck}
        charts={[revenueChart]}
        overflowIssues={fiveSlideOverflow}
        resolvedAssets={resolvedAssets}
        title="Q4 Review"
      />,
    );

    const presentBtn = screen.getByRole("button", { name: "Present slides" });
    fireEvent.click(presentBtn);

    const overlay = screen.getByTestId("slides-present-overlay");
    const presentStage = screen.getByTestId("slides-present-stage");
    expect(presentStage.style.width).toMatch(/^min\(100cqw,.*cqh\)$/);
    expect(container.inert).toBe(true);
    expect(container.hasAttribute("inert")).toBe(true);
    expect(container.getAttribute("aria-hidden")).toBe("true");

    // Tab wraps across enabled controls inside Present Mode and never escapes to the background.
    const nextBtn = within(overlay).getByRole("button", { name: "Next slide" });
    const exitBtn = within(overlay).getByRole("button", { name: "Exit presentation" });
    exitBtn.focus();
    expect(document.activeElement).toBe(exitBtn);

    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(nextBtn);

    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(exitBtn);

    // Exiting Present Mode removes inert and restores focus to the Present button.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("slides-present-overlay")).toBeNull();
    expect(container.inert).toBe(false);
    expect(container.hasAttribute("inert")).toBe(false);
    expect(container.getAttribute("aria-hidden")).toBeNull();
    expect(document.activeElement).toBe(presentBtn);
  });

  it("triggers Export PDF and Export PPTX via saveStudioDocumentExport from StudioPreviewPane", async () => {
    const zeke = stubZeke({});
    const slidesFile: StudioLibraryFile = {
      fileId: "file-export-1",
      sourceChatId: null,
      sourceChatTitle: null,
      origin: "generated",
      relativePath: "board.slides.json",
      storagePath: "library/file-export-1/current/board.slides.json",
      originalPath: null,
      displayName: "board.slides.json",
      mimeType: "application/json",
      sizeBytes: 2048,
      latestVersionId: "ver-1",
      createdAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-16T00:00:00Z",
      deletedAt: null,
    };
    const version1: StudioLibraryFileVersion = {
      versionId: "ver-1",
      fileId: "file-export-1",
      versionNumber: 1,
      snapshotPath: "library/file-export-1/versions/v1.json",
      sha256: "abc",
      sizeBytes: 2048,
      pinned: false,
      runId: null,
      createdAt: "2026-12-16T00:00:00Z",
    };
    const payload: StudioLibraryFileSlidesPreviewPayload = {
      kind: "slides",
      fileId: slidesFile.fileId,
      versionId: version1.versionId,
      versionNumber: 1,
      isLatest: true,
      displayName: slidesFile.displayName,
      relativePath: slidesFile.relativePath,
      mimeType: "application/json",
      sizeBytes: 2048,
      bytes: new Uint8Array(0),
      file: slidesFile,
      version: version1,
      deck: fiveSlideDeck,
      charts: [revenueChart],
      overflowIssues: fiveSlideOverflow,
      resolvedAssets,
    };

    act(() => {
      studioStore.setState({
        scope: scopeA,
        enabled: true,
        libraryFiles: [slidesFile],
        fileVersionsById: { [slidesFile.fileId]: [version1] },
        previewTarget: { fileId: slidesFile.fileId, versionNumber: null },
        previewState: { status: "ready", payload },
      });
    });

    render(<StudioPreviewPane />);

    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => {
      const pdfCall = zeke.studioCalls.find(
        (c) =>
          c.name === "saveStudioDocumentExport" &&
          typeof c.args[0] === "object" &&
          c.args[0] !== null &&
          Reflect.get(c.args[0], "format") === "pdf",
      );
      expect(pdfCall).toBeDefined();
      expect(pdfCall?.args[0]).toEqual({
        fileId: "file-export-1",
        format: "pdf",
        expectedScope: scopeA,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Export PPTX" }));
    await waitFor(() => {
      const pptxCall = zeke.studioCalls.find(
        (c) =>
          c.name === "saveStudioDocumentExport" &&
          typeof c.args[0] === "object" &&
          c.args[0] !== null &&
          Reflect.get(c.args[0], "format") === "pptx",
      );
      expect(pptxCall).toBeDefined();
      expect(pptxCall?.args[0]).toEqual({
        fileId: "file-export-1",
        format: "pptx",
        expectedScope: scopeA,
      });
    });
  });

  it("renders imported .pptx inside FilePreviewShell with fidelity warnings for missing charts and SmartArt", async () => {
    const origParsePptx = officeWork.parsePptx;
    const mockDeck: ParsedPptxDeck = {
      aspectRatio: 16 / 9,
      truncated: false,
      warnings: [
        {
          slideIndex: 1,
          kind: "chart",
          label: "Chart",
          detail: "Embedded PowerPoint chart is not rendered in inline preview.",
        },
        {
          slideIndex: 2,
          kind: "smartart",
          label: "SmartArt",
          detail: "SmartArt diagram is not rendered in inline preview.",
        },
      ],
      slides: [
        {
          index: 1,
          title: "Customer Revenue",
          notes: "Discuss embedded chart in PowerPoint.",
          warnings: [
            {
              slideIndex: 1,
              kind: "chart",
              label: "Chart",
              detail: "Embedded PowerPoint chart is not rendered in inline preview.",
            },
          ],
          elements: [
            {
              kind: "text",
              role: "title",
              box: null,
              paragraphs: [
                {
                  runs: [{ text: "Customer Revenue", bold: true, italic: false }],
                  level: 0,
                  bullet: false,
                  align: "left",
                },
              ],
            },
          ],
        },
        {
          index: 2,
          title: "Org SmartArt",
          notes: "",
          warnings: [
            {
              slideIndex: 2,
              kind: "smartart",
              label: "SmartArt",
              detail: "SmartArt diagram is not rendered in inline preview.",
            },
          ],
          elements: [],
        },
      ],
    };
    officeWork.parsePptx = vi.fn<(bytes: Uint8Array) => Promise<ParsedPptxDeck>>(
      async () => mockDeck,
    );
    const onOpenExternal = vi.fn<() => Promise<void>>(async () => {});

    try {
      const source: FilePreviewSource = {
        id: "file-pptx-1",
        displayName: "customer-deck.pptx",
        subtitlePath: "imports/file-pptx-1/customer-deck.pptx",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        sizeBytes: 12_345,
        loaded: {
          status: "ready",
          versionId: "ver-1",
          bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
          sizeBytes: 12_345,
          mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        },
      };
      const actions: FilePreviewActions = {
        onOpenExternal,
        onClose: () => {},
      };

      render(<FilePreviewShell source={source} actions={actions} />);

      const warningBanner = await screen.findByTestId("pptx-fidelity-warning");
      expect(warningBanner.textContent).toContain("1 chart, 1 SmartArt diagram");
      expect(warningBanner.textContent).toContain("Original .pptx is preserved unchanged");
      expect(screen.getByLabelText("Speaker notes").textContent).toContain(
        "Discuss embedded chart in PowerPoint.",
      );

      // Clicking "Open in app" inside the warning banner opens the preserved original.
      fireEvent.click(within(warningBanner).getByRole("button", { name: "Open in app" }));
      expect(onOpenExternal).toHaveBeenCalledTimes(1);

      // Navigate to Slide 2 (only SmartArt, zero rendered elements) -> calm slide placeholder.
      fireEvent.click(screen.getByRole("button", { name: "Next slide" }));
      expect(screen.getByText(/Slide 2 contains elements not rendered in preview/)).toBeTruthy();
    } finally {
      officeWork.parsePptx = origParsePptx;
    }
  });

  it("handles office worker refusal, crash, and timeout by terminating and cleanly respawning", async () => {
    let spawnCount = 0;
    let terminatedCount = 0;

    const session = makeOfficeSession({
      timeoutMs: 30,
      makeWorker: async () => {
        spawnCount += 1;
        const idx = spawnCount;
        const msgListeners: Array<(event: { readonly data: unknown }) => void> = [];
        const errListeners: Array<() => void> = [];
        function addEventListener(
          type: "message",
          listener: (event: { readonly data: unknown }) => void,
        ): void;
        function addEventListener(type: "error", listener: () => void): void;
        function addEventListener(
          type: "message" | "error",
          listener: ((event: { readonly data: unknown }) => void) | (() => void),
        ): void {
          if (type === "message") {
            msgListeners.push(listener);
          } else {
            errListeners.push(() => {
              listener({ data: undefined });
            });
          }
        }
        return {
          addEventListener,
          terminate() {
            terminatedCount += 1;
          },
          postMessage(message: unknown) {
            const reqId: unknown =
              typeof message === "object" && message !== null
                ? Reflect.get(message, "id")
                : undefined;
            if (idx === 1) {
              queueMicrotask(() => {
                for (const fn of msgListeners) fn({ data: officeWorkerRefused });
              });
            } else if (idx === 2) {
              queueMicrotask(() => {
                for (const fn of errListeners) fn();
              });
            } else if (idx === 3) {
              // Hang to trigger timeout.
            } else {
              queueMicrotask(() => {
                for (const fn of msgListeners) {
                  fn({
                    data: {
                      id: typeof reqId === "number" ? reqId : -1,
                      ok: true,
                      kind: "pptx",
                      deck: { aspectRatio: 16 / 9, slides: [], warnings: [], truncated: false },
                    },
                  });
                }
              });
            }
          },
        };
      },
    });

    const dummy = new Uint8Array([1, 2, 3]);
    let err1: unknown;
    try {
      await session.parsePptx(dummy);
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(OfficeParseError);
    expect(err1 instanceof OfficeParseError ? err1.code : null).toBe("worker_refused");

    let err2: unknown;
    try {
      await session.parsePptx(dummy);
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(OfficeParseError);
    expect(err2 instanceof OfficeParseError ? err2.code : null).toBe("worker_failed");

    let err3: unknown;
    try {
      await session.parsePptx(dummy);
    } catch (e) {
      err3 = e;
    }
    expect(err3).toBeInstanceOf(OfficeParseError);
    expect(err3 instanceof OfficeParseError ? err3.code : null).toBe("timeout");

    // 4th attempt respawns fresh and succeeds!
    const okDeck = await session.parsePptx(dummy);
    expect(okDeck.aspectRatio).toBe(16 / 9);
    expect(spawnCount).toBe(4);
    expect(terminatedCount).toBe(3);
    session.dispose();
  });

  it("passes historical versionNumber to saveStudioDocumentExport and disables export buttons while exporting", async () => {
    const zeke = stubZeke({});
    const slidesFile: StudioLibraryFile = {
      fileId: "file-hist-1",
      sourceChatId: null,
      sourceChatTitle: null,
      origin: "generated",
      relativePath: "board.slides.json",
      storagePath: "library/file-hist-1/current/board.slides.json",
      originalPath: null,
      displayName: "board.slides.json",
      mimeType: "application/json",
      sizeBytes: 2048,
      latestVersionId: "ver-2",
      createdAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-16T00:00:00Z",
      deletedAt: null,
    };
    const version1: StudioLibraryFileVersion = {
      versionId: "ver-1",
      fileId: "file-hist-1",
      versionNumber: 1,
      snapshotPath: "library/file-hist-1/versions/v1.json",
      sha256: "abc",
      sizeBytes: 2048,
      pinned: false,
      runId: null,
      createdAt: "2026-12-16T00:00:00Z",
    };
    const payload: StudioLibraryFileSlidesPreviewPayload = {
      kind: "slides",
      fileId: slidesFile.fileId,
      versionId: version1.versionId,
      versionNumber: 1,
      isLatest: false,
      displayName: slidesFile.displayName,
      relativePath: slidesFile.relativePath,
      mimeType: "application/json",
      sizeBytes: 2048,
      bytes: new Uint8Array(0),
      file: slidesFile,
      version: version1,
      deck: fiveSlideDeck,
      charts: [revenueChart],
      overflowIssues: fiveSlideOverflow,
      resolvedAssets,
    };

    act(() => {
      studioStore.setState({
        scope: scopeA,
        enabled: true,
        libraryFiles: [slidesFile],
        fileVersionsById: { [slidesFile.fileId]: [version1] },
        previewTarget: { fileId: slidesFile.fileId, versionNumber: 1 },
        previewState: { status: "ready", payload },
        busyAction: true,
      });
    });

    render(<StudioPreviewPane />);

    const pdfBtn = screen.getByRole("button", { name: "Export PDF" });
    const pptxBtn = screen.getByRole("button", { name: "Export PPTX" });
    expect(pdfBtn.hasAttribute("disabled")).toBe(true);
    expect(pptxBtn.hasAttribute("disabled")).toBe(true);

    act(() => {
      studioStore.setState({ busyAction: false });
    });

    fireEvent.click(screen.getByRole("button", { name: "Export PPTX" }));
    await waitFor(() => {
      const pptxCall = zeke.studioCalls.find(
        (c) =>
          c.name === "saveStudioDocumentExport" &&
          typeof c.args[0] === "object" &&
          c.args[0] !== null &&
          Reflect.get(c.args[0], "format") === "pptx",
      );
      expect(pptxCall).toBeDefined();
      expect(pptxCall?.args[0]).toEqual({
        fileId: "file-hist-1",
        format: "pptx",
        versionNumber: 1,
        expectedScope: scopeA,
      });
    });
  });

  it("wires verified companionPdfBytes through StudioPreviewPane and FilePreviewShell into PptxViewer", async () => {
    stubZeke({});
    const parseSpy = vi.spyOn(officeWork, "parsePptx").mockResolvedValue({
      slides: [
        {
          index: 1,
          title: "Board Deck",
          elements: [
            {
              kind: "text",
              role: "title",
              box: { xPct: 10, yPct: 10, wPct: 80, hPct: 20 },
              paragraphs: [
                {
                  runs: [{ text: "Board Deck", bold: true, italic: false }],
                  level: 0,
                  bullet: false,
                  align: "left",
                },
              ],
            },
          ],
          notes: "",
          warnings: [],
        },
      ],
      aspectRatio: 16 / 9,
      warnings: [],
      truncated: false,
    } satisfies ParsedPptxDeck);

    try {
      const pptxFile: StudioLibraryFile = {
        fileId: "file-pptx-comp-1",
        sourceChatId: null,
        sourceChatTitle: null,
        origin: "imported",
        relativePath: "board.pptx",
        storagePath: "library/file-pptx-comp-1/current/board.pptx",
        originalPath: "library/file-pptx-comp-1/original/board.pptx",
        displayName: "board.pptx",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        sizeBytes: 512,
        latestVersionId: "ver-1",
        createdAt: "2026-12-16T00:00:00Z",
        updatedAt: "2026-12-16T00:00:00Z",
        deletedAt: null,
      };
      const version1: StudioLibraryFileVersion = {
        versionId: "ver-1",
        fileId: pptxFile.fileId,
        versionNumber: 1,
        snapshotPath: "library/file-pptx-comp-1/versions/v1.pptx",
        sha256: "a".repeat(64),
        sizeBytes: 512,
        pinned: false,
        runId: null,
        createdAt: "2026-12-16T00:00:00Z",
      };
      const withCompanion: StudioLibraryFileBinaryPreviewPayload = {
        fileId: pptxFile.fileId,
        versionId: version1.versionId,
        versionNumber: 1,
        isLatest: true,
        displayName: pptxFile.displayName,
        relativePath: pptxFile.relativePath,
        mimeType: pptxFile.mimeType,
        sizeBytes: 16,
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
        companionPdfBytes: new TextEncoder().encode("%PDF-1.4\n%%EOF\n"),
      };

      act(() => {
        studioStore.setState({
          scope: scopeA,
          enabled: true,
          libraryFiles: [pptxFile],
          fileVersionsById: { [pptxFile.fileId]: [version1] },
          previewTarget: { fileId: pptxFile.fileId, versionNumber: null },
          previewState: { status: "ready", payload: withCompanion },
        });
      });

      render(<StudioPreviewPane />);
      await waitFor(() => expect(screen.getByText("Slide 1 of 1")).toBeTruthy());

      const pdfToggle = screen.getByRole("button", { name: "PDF" });
      expect(pdfToggle.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(pdfToggle);
      expect(screen.getByText("Companion PDF")).toBeTruthy();
      expect(screen.getByRole("button", { name: "PDF" }).getAttribute("aria-pressed")).toBe("true");

      // Switch back to slides and verify omitting companionPdfBytes hides the PDF toggle.
      fireEvent.click(screen.getByRole("button", { name: "Slides" }));
      const withoutCompanion: StudioLibraryFileBinaryPreviewPayload = {
        ...withCompanion,
        versionId: "ver-2",
        versionNumber: 2,
      };
      delete (withoutCompanion as { companionPdfBytes?: Uint8Array }).companionPdfBytes;
      act(() =>
        studioStore.setState({ previewState: { status: "ready", payload: withoutCompanion } }),
      );
      await waitFor(() => expect(screen.queryByRole("button", { name: "PDF" })).toBeNull());

      // Native slides preview also renders the Slides/PDF switcher when companionPdfBytes is present.
      const nativeFile: StudioLibraryFile = {
        ...pptxFile,
        fileId: "slides-native-1",
        origin: "generated",
        relativePath: "native.slides.json",
        displayName: "native.slides.json",
        mimeType: "application/vnd.zeke.slides+json",
      };
      const nativePayload: StudioLibraryFileSlidesPreviewPayload = {
        kind: "slides",
        fileId: nativeFile.fileId,
        versionId: "ver-native-1",
        versionNumber: 1,
        isLatest: true,
        displayName: nativeFile.displayName,
        relativePath: nativeFile.relativePath,
        mimeType: nativeFile.mimeType,
        sizeBytes: 64,
        bytes: new Uint8Array([123, 125]),
        file: nativeFile,
        version: null,
        deck: fiveSlideDeck,
        charts: [revenueChart],
        overflowIssues: [],
        resolvedAssets: {},
        ...(withCompanion.companionPdfBytes !== undefined
          ? { companionPdfBytes: withCompanion.companionPdfBytes }
          : {}),
      };
      act(() => {
        studioStore.setState({
          previewTarget: { fileId: nativeFile.fileId, versionNumber: null },
          previewState: { status: "ready", payload: nativePayload },
        });
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "PDF" })).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "PDF" }));
      expect(screen.getByText("Companion PDF")).toBeTruthy();
    } finally {
      parseSpy.mockRestore();
    }
  });
});
