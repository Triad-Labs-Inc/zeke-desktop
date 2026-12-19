// @vitest-environment jsdom
import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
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
import { makeOfficeSession, officeWork } from "../src/renderer/lib/office/officeClient.ts";
import { officeWorkerRefused } from "../src/renderer/lib/office/officeWorkerProtocol.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioLibraryFileBinaryPreviewPayload,
  StudioLibraryFileSlidesPreviewPayload,
} from "../src/studioIpc.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { makeViewerDeckV1, migrateV1Deck } from "./studioSlidesFixtures.ts";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
});

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };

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

describe("Imported PowerPoint previews in <StudioPreviewPane> (#386)", () => {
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
        projectId: null,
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
        assets: [],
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
      // The deck's verified PDF copy is a choice in the editor's ⋯ menu.
      await waitFor(() => expect(screen.getByRole("button", { name: "More" })).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "More" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Show the PDF copy" }));
      expect(screen.queryByTestId("slides-stage")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "More" }));
      expect(screen.getByRole("menuitem", { name: "Show the slides" })).toBeTruthy();
    } finally {
      parseSpy.mockRestore();
    }
  });
});
