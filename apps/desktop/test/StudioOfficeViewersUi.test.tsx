// @vitest-environment jsdom
import type {
  RunnerProviderCapability,
  RunTarget,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioProvider,
} from "@zeke/shared";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfficeParseError } from "../src/office/ooxmlZip.ts";
import { parsePptxDeck } from "../src/office/parsePptx.ts";
import { parseXlsxWorkbook } from "../src/office/parseXlsx.ts";
import { FilePreviewShell } from "../src/renderer/components/file-preview/file-preview-shell.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { makeOfficeSession, officeWork } from "../src/renderer/lib/office/officeClient.ts";
import { officeWorkerRefused } from "../src/renderer/lib/office/officeWorkerProtocol.ts";
import { type PdfDocument, pdfWork } from "../src/renderer/lib/pdf.ts";
import type {
  StudioController,
  StudioPreviewTarget,
  StudioSidebarTab,
} from "../src/renderer/lib/useStudio.ts";
import type {
  StudioAnswer,
  StudioArtifactPreviewPayload,
  StudioArtifactWithVersions,
  StudioChatPage,
  StudioPickedAttachments,
  StudioProviderActionKind,
  StudioProviderActionResult,
  StudioRecoverMode,
} from "../src/studioIpc.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import { makeSamplePptx, makeSampleXlsx } from "./studioOfficeFixtures.ts";

installDialogShims();

const originalParseXlsx = officeWork.parseXlsx;
const originalParsePptx = officeWork.parsePptx;
const originalPdfOpen = pdfWork.open;

afterEach(() => {
  cleanup();
  officeWork.parseXlsx = originalParseXlsx;
  officeWork.parsePptx = originalParsePptx;
  pdfWork.open = originalPdfOpen;
  vi.restoreAllMocks();
});

const baseTarget: RunTarget = {
  providerInstanceId: "claude-code:local",
  provider: "claude-code",
  model: "claude-sonnet-4-6",
  options: { permissionMode: "supervised", reasoningEffort: "high" },
};

const readyCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "1.0.30",
    minimumVersion: "1.0.0",
    configDir: null,
    models: ["claude-sonnet-4-6"],
    installCommand: null,
    authCommand: null,
    detail: null,
  },
];

const makeArtifact = (
  artifactId: string,
  displayName: string,
  relativePath: string,
  mimeType: string,
  versions: ReadonlyArray<number>,
): StudioArtifactWithVersions => ({
  artifact: {
    artifactId,
    chatId: "chat-1",
    relativePath,
    displayName,
    mimeType,
    sizeBytes: 1024,
    latestVersionId: `${artifactId}-v${versions[0]}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
    deletedAt: null,
  },
  versions: versions.map((versionNumber) => ({
    versionId: `${artifactId}-v${versionNumber}`,
    artifactId,
    versionNumber,
    runId: "run-1",
    snapshotPath: `/studio/versions/${artifactId}/v${versionNumber}`,
    sha256: `${artifactId}-hash-${versionNumber}`,
    sizeBytes: 1024 * versionNumber,
    pinned: versionNumber === 1,
    createdAt: "2026-01-01T00:01:00.000Z",
  })),
});

function StudioSplitPreviewHarness({
  artifacts,
  readPreview,
}: {
  readonly artifacts: ReadonlyArray<StudioArtifactWithVersions>;
  readonly readPreview: (
    artifactId: string,
    versionNumber: number,
  ) => Promise<StudioAnswer<StudioArtifactPreviewPayload>>;
}) {
  const [previewTarget, setPreviewTarget] = useState<StudioPreviewTarget | null>(null);
  const chatPage: StudioChatPage = {
    revision: 3,
    scope: { accountId: "acct-1", workspaceId: "ws-1" },
    chat: {
      chatId: "chat-1",
      title: "Financial Review",
      status: "active",
      workDir: "/studio/work",
      draftText: "Initial draft",
      lastTarget: baseTarget,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      deletedAt: null,
    },
    messages: [
      {
        messageId: "m-1",
        chatId: "chat-1",
        runId: "run-1",
        role: "assistant",
        content: "Streaming final analysis…",
        attachments: [],
        finalized: false,
        createdAt: "2026-01-01T00:01:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    ],
    runs: [
      {
        runId: "run-1",
        chatId: "chat-1",
        userMessageId: "m-0",
        assistantMessageId: "m-1",
        clientRequestId: "req-1",
        status: "running",
        target: baseTarget,
        origin: "studio",
        parentRunId: null,
        recoveryOfRunId: null,
        providerSessionId: null,
        plan: null,
        errorCode: null,
        errorMessage: null,
        createdAt: "2026-01-01T00:00:30.000Z",
        startedAt: "2026-01-01T00:00:31.000Z",
        suspendedAt: null,
        finishedAt: null,
      },
    ],
    activitiesByRun: {},
    approvals: [],
    providerSessions: [],
    artifacts,
  };

  const controller: StudioController = {
    enabled: true,
    snapshot: {
      enabled: true,
      revision: 3,
      scope: { accountId: "acct-1", workspaceId: "ws-1" },
      chats: [],
      capabilities: readyCapabilities,
      activeRunIds: ["run-1"],
      pendingApprovalCount: 0,
      runnerPhase: "ready",
      notice: null,
    },
    selectedChatId: "chat-1",
    chatPage,
    sidebarTab: "chats",
    previewTarget,
    revealTarget: null,
    focusComposerToken: 0,
    attachmentsByChat: {},
    target: baseTarget,
    favorites: [],
    stickyEfforts: {},
    notice: null,
    busyAction: false,
    setSidebarTab: vi.fn<(tab: StudioSidebarTab) => void>(),
    selectChat: vi.fn<(chatId: string | null) => void>(),
    createNewChat: vi.fn<() => Promise<void>>(async () => undefined),
    archiveChat: vi.fn<(chatId: string) => Promise<void>>(async () => undefined),
    deleteChat: vi.fn<(chatId: string) => Promise<void>>(async () => undefined),
    saveDraft: vi.fn<(chatId: string, draftText: string) => void>(),
    setChatAttachments: vi.fn<StudioController["setChatAttachments"]>(),
    setTarget: vi.fn<(next: RunTarget) => void>(),
    toggleFavorite: vi.fn<(provider: StudioProvider, model: string) => void>(),
    pickAttachments: vi.fn<() => Promise<StudioPickedAttachments>>(async () => ({
      chatId: null,
      attachments: [],
    })),
    sendPrompt: vi.fn<
      (prompt: string, attachments?: ReadonlyArray<StudioAttachmentRef>) => Promise<boolean>
    >(async () => true),
    cancelRun: vi.fn<(runId: string) => Promise<void>>(async () => undefined),
    decideApproval: vi.fn<
      (
        runId: string,
        approvalId: string,
        decision: StudioApprovalDecision,
        decisionNote?: string | null,
      ) => Promise<void>
    >(async () => undefined),
    recoverRun: vi.fn<(chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>>(
      async () => undefined,
    ),
    triggerProviderAction: vi.fn<
      (
        provider: StudioProvider,
        action: StudioProviderActionKind,
        authUrl?: string | null,
      ) => Promise<StudioProviderActionResult | null>
    >(async () => null),
    refreshCapabilities: vi.fn<(force?: boolean) => Promise<void>>(async () => undefined),
    restoreArtifactVersion: vi.fn<(artifactId: string, versionNumber: number) => Promise<boolean>>(
      async () => true,
    ),
    saveArtifactCopy: vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
      async () => undefined,
    ),
    revealArtifact: vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
      async () => undefined,
    ),
    openArtifactExternal: vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
      async () => undefined,
    ),
    openArtifactPreview: (artifactId, versionNumber) =>
      setPreviewTarget({ chatId: "chat-1", artifactId, versionNumber }),
    closeArtifactPreview: () => setPreviewTarget(null),
    readArtifactPreview: readPreview,
    searchFiles: vi.fn<StudioController["searchFiles"]>(async () => ({ ok: true, data: [] })),
    openFileInConversation: vi.fn<StudioController["openFileInConversation"]>(),
    clearRevealTarget: vi.fn<StudioController["clearRevealTarget"]>(),
  };

  return <StudioPage studio={controller} />;
}

describe("Shared File Preview Shell & XLSX/PPTX/Markdown viewers in Studio", () => {
  it("opens XLSX split pane from a file card, switches sheets & versions v2 <-> v1, and keeps composer draft untouched while streaming", async () => {
    const user = userEvent.setup();
    // Run the real pure-TS XLSX parser in-process inside jsdom (jsdom has no Web Workers).
    officeWork.parseXlsx = (bytes) => parseXlsxWorkbook(bytes);

    const xlsxV2 = makeSampleXlsx();
    const xlsxV1 = makeSampleXlsx();
    const readPreview = vi.fn<
      (
        artifactId: string,
        versionNumber: number,
      ) => Promise<StudioAnswer<StudioArtifactPreviewPayload>>
    >(async (artifactId, versionNumber) => ({
      ok: true,
      data: {
        artifactId,
        versionNumber,
        relativePath: "model.xlsx",
        displayName: "model.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sizeBytes: versionNumber === 2 ? xlsxV2.byteLength : xlsxV1.byteLength,
        bytes: versionNumber === 2 ? xlsxV2 : xlsxV1,
      },
    }));

    render(
      <StudioSplitPreviewHarness
        artifacts={[
          makeArtifact(
            "art-xlsx",
            "model.xlsx",
            "model.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            [2, 1],
          ),
        ]}
        readPreview={readPreview}
      />,
    );

    // Type an unsent draft into StudioComposer while the run is actively streaming.
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Studio" });
    await user.clear(composer);
    await user.type(composer, "Keep this unsent draft intact");
    expect(composer.value).toBe("Keep this unsent draft intact");

    // Open the side-by-side preview pane from the file card.
    await user.click(screen.getByRole("button", { name: "Preview" }));

    // Verify formatted currency, formula bar, and sheet tabs load cleanly.
    expect(await screen.findByText("$1,250.50")).toBeTruthy();
    await user.click(screen.getByText("$3,750.50"));
    const formulaInput = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Selected cell formula or value",
    });
    expect(formulaInput.value).toBe("=SUM(B2:B3)");

    // Switch to Sheet 2 (`Assumptions`).
    await user.click(screen.getByRole("tab", { name: "Assumptions" }));
    expect(await screen.findByText("TRUE")).toBeTruthy();

    // Switch preview version v2 -> v1 inside the shared preview header.
    await user.click(screen.getByRole("button", { name: "Preview version for model.xlsx" }));
    await user.click(await screen.findByRole("menuitemradio", { name: /v1/i }));
    await waitFor(() => {
      expect(readPreview).toHaveBeenCalledWith("art-xlsx", 1);
    });
    expect(screen.getByRole("button", { name: "Restore v1" })).toBeTruthy();

    // Composer draft & streaming assistant message stayed 100% untouched!
    expect(composer.value).toBe("Keep this unsent draft intact");
    expect(screen.getByText("Streaming final analysis…")).toBeTruthy();
  });

  it("renders PPTX slides with thumbnail rail, speaker notes, full-screen present mode, and Tier 2 companion PDF switch", async () => {
    const user = userEvent.setup();
    officeWork.parsePptx = (bytes) => parsePptxDeck(bytes);
    const fakePdfDoc: PdfDocument = {
      pageCount: 2,
      pageSize: async () => ({ width: 800, height: 450 }),
      draw: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
      drawText: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
      release: () => undefined,
      close: async () => undefined,
    };
    pdfWork.open = () => ({ document: Promise.resolve(fakePdfDoc), cancel: () => undefined });

    const pptxBytes = makeSamplePptx();
    const companionPdf = new TextEncoder().encode("%PDF-1.4\n%%EOF");

    render(
      <StudioSplitPreviewHarness
        artifacts={[
          makeArtifact(
            "art-pptx",
            "pitch.pptx",
            "pitch.pptx",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            [1],
          ),
        ]}
        readPreview={async (artifactId, versionNumber) => ({
          ok: true,
          data: {
            artifactId,
            versionNumber,
            relativePath: "pitch.pptx",
            displayName: "pitch.pptx",
            mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            sizeBytes: pptxBytes.byteLength,
            bytes: pptxBytes,
            companionPdf: { artifactId: "art-pdf", versionNumber: 1, bytes: companionPdf },
          },
        })}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Preview" }));

    expect(await screen.findByText("Emphasize enterprise momentum.")).toBeTruthy();
    expect(screen.getByText("Slide 1 of 2")).toBeTruthy();

    // Navigate to Slide 2 and verify table content.
    await user.click(screen.getByRole("button", { name: "Next slide" }));
    expect(await screen.findByText("Slide 2 of 2")).toBeTruthy();
    expect(screen.getAllByText("$2.4M").length).toBeGreaterThan(0);

    // Enter & exit full-screen Present mode.
    await user.click(screen.getByRole("button", { name: "Present" }));
    expect(screen.getByRole("dialog", { name: "Presentation mode" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Exit" }));
    expect(screen.queryByRole("dialog", { name: "Presentation mode" })).toBeNull();

    // Toggle Tier 2 companion PDF seamlessly via `lib/pdf.ts`.
    await user.click(screen.getByRole("button", { name: "PDF" }));
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
  });

  it("renders Markdown safely as plain React without HTML injection and CSV as a read-only table", async () => {
    const user = userEvent.setup();
    const mdBytes = new TextEncoder().encode(
      "# Launch Summary\n\n- **Status**: Ready\n- Raw <script>window.xssFlag=1</script> stays literal text",
    );
    const csvBytes = new TextEncoder().encode("Account,ARR\nAcme,$120000\nBeta,$85000");

    render(
      <StudioSplitPreviewHarness
        artifacts={[
          makeArtifact("art-md", "summary.md", "summary.md", "text/markdown", [1]),
          makeArtifact("art-csv", "accounts.csv", "accounts.csv", "text/csv", [1]),
        ]}
        readPreview={async (artifactId, versionNumber) => ({
          ok: true,
          data: {
            artifactId,
            versionNumber,
            relativePath: artifactId === "art-md" ? "summary.md" : "accounts.csv",
            displayName: artifactId === "art-md" ? "summary.md" : "accounts.csv",
            mimeType: artifactId === "art-md" ? "text/markdown" : "text/csv",
            sizeBytes: artifactId === "art-md" ? mdBytes.byteLength : csvBytes.byteLength,
            bytes: artifactId === "art-md" ? mdBytes : csvBytes,
          },
        })}
      />,
    );

    const previewButtons = screen.getAllByRole("button", { name: "Preview" });
    await user.click(previewButtons[0]!);
    expect(await screen.findByText("Launch Summary")).toBeTruthy();
    expect(screen.getByText(/<script>window\.xssFlag=1<\/script>/)).toBeTruthy();
    expect(document.querySelector("script")).toBeNull();

    await user.click(previewButtons[1]!);
    expect(await screen.findByText("$120000")).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();
  });

  it("terminates and respawns the sandboxed Office worker on network-guard refusal or parse timeout", async () => {
    let spawned = 0;
    let terminated = 0;
    let mode: "refuse" | "hang" | "ok" = "refuse";

    const session = makeOfficeSession({
      timeoutMs: 30,
      makeWorker: async () => {
        spawned += 1;
        const messageListeners: Array<(ev: { readonly data: unknown }) => void> = [];
        return {
          addEventListener: (type, listener) => {
            if (type === "message") {
              messageListeners.push(listener);
            }
          },
          postMessage: (msg: unknown) => {
            const reqId =
              typeof msg === "object" && msg !== null && "id" in msg && typeof msg.id === "number"
                ? msg.id
                : 0;
            if (mode === "refuse") {
              queueMicrotask(() => {
                for (const fn of messageListeners) {
                  fn({ data: officeWorkerRefused });
                }
              });
            } else if (mode === "ok") {
              queueMicrotask(() => {
                for (const fn of messageListeners) {
                  fn({
                    data: {
                      id: reqId,
                      ok: true,
                      kind: "xlsx",
                      workbook: { sheets: [], totalCells: 0, truncated: false },
                    },
                  });
                }
              });
            }
          },
          terminate: () => {
            terminated += 1;
          },
        };
      },
    });

    await expect(session.parseXlsx(new Uint8Array([1, 2, 3]))).rejects.toSatisfy(
      (err: unknown) => err instanceof OfficeParseError && err.code === "worker_refused",
    );
    expect(terminated).toBe(1);

    mode = "hang";
    await expect(session.parseXlsx(new Uint8Array([1, 2, 3]))).rejects.toSatisfy(
      (err: unknown) => err instanceof OfficeParseError && err.code === "timeout",
    );
    expect(terminated).toBe(2);

    mode = "ok";
    const recovered = await session.parseXlsx(new Uint8Array([1, 2, 3]));
    expect(recovered.sheets).toEqual([]);
    expect(spawned).toBe(3);
  });

  it("ignores delayed error events from a previously terminated worker after respawning", async () => {
    const workers: Array<{
      readonly fireError: () => void;
      readonly fireMessage: (data: unknown) => void;
    }> = [];

    const session = makeOfficeSession({
      timeoutMs: 30,
      makeWorker: async () => {
        const messageListeners: Array<(ev: { readonly data: unknown }) => void> = [];
        const errorListeners: Array<() => void> = [];
        workers.push({
          fireError: () => {
            for (const fn of errorListeners) {
              fn();
            }
          },
          fireMessage: (data) => {
            for (const fn of messageListeners) {
              fn({ data });
            }
          },
        });
        const workerIndex = workers.length;
        return {
          addEventListener: (type, listener) => {
            if (type === "message") {
              messageListeners.push(listener);
            } else if (type === "error") {
              errorListeners.push(() => listener({ data: undefined }));
            }
          },
          postMessage: (msg: unknown) => {
            if (workerIndex === 2) {
              const reqId =
                typeof msg === "object" && msg !== null && "id" in msg && typeof msg.id === "number"
                  ? msg.id
                  : 0;
              // Simulate a late error arriving from terminated worker 1 before worker 2 replies.
              workers[0]?.fireError();
              queueMicrotask(() => {
                workers[1]?.fireMessage({
                  id: reqId,
                  ok: true,
                  kind: "xlsx",
                  workbook: { sheets: [], totalCells: 0, truncated: false },
                });
              });
            }
          },
          terminate: () => undefined,
        };
      },
    });

    await expect(session.parseXlsx(new Uint8Array([1]))).rejects.toSatisfy(
      (err: unknown) => err instanceof OfficeParseError && err.code === "timeout",
    );

    const result = await session.parseXlsx(new Uint8Array([2]));
    expect(result.sheets).toEqual([]);
  });

  it("keeps PPTX slide raster blob URLs live under React StrictMode", async () => {
    const user = userEvent.setup();
    officeWork.parsePptx = (bytes) => parsePptxDeck(bytes);

    let seq = 0;
    const liveUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      seq += 1;
      const url = `blob:strict-test-${seq}`;
      liveUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      liveUrls.delete(url);
    });

    const pptxBytes = makeSamplePptx();
    render(
      <StrictMode>
        <StudioSplitPreviewHarness
          artifacts={[
            makeArtifact(
              "art-pptx-strict",
              "pitch.pptx",
              "pitch.pptx",
              "application/vnd.openxmlformats-officedocument.presentationml.presentation",
              [1],
            ),
          ]}
          readPreview={async (artifactId, versionNumber) => ({
            ok: true,
            data: {
              artifactId,
              versionNumber,
              relativePath: "pitch.pptx",
              displayName: "pitch.pptx",
              mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
              sizeBytes: pptxBytes.byteLength,
              bytes: pptxBytes,
            },
          })}
        />
      </StrictMode>,
    );

    await user.click(screen.getByRole("button", { name: "Preview" }));
    await user.click(await screen.findByRole("button", { name: "Next slide" }));

    const img = await screen.findByRole<HTMLImageElement>("img", { name: "Quarterly chart" });
    expect(img.getAttribute("src")).toMatch(/^blob:strict-test-/);
    expect(liveUrls.has(img.getAttribute("src") ?? "")).toBe(true);
    expect(createSpy).toHaveBeenCalled();

    cleanup();
    expect(liveUrls.size).toBe(0);
    expect(revokeSpy).toHaveBeenCalled();
  });

  it("renders standalone unversioned FilePreviewShell for byte-backed images without version badges", async () => {
    const liveUrls = new Set<string>();
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = "blob:standalone-png-1";
      liveUrls.add(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      liveUrls.delete(url);
    });

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let readCalls = 0;
    const renderShell = (busy: boolean) => (
      <FilePreviewShell
        busy={busy}
        source={{
          id: "chat-att-1",
          displayName: "diagram.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.byteLength,
          // New inline closure on every parent render must NOT re-fetch bytes.
          readBytes: async () => {
            readCalls += 1;
            return { ok: true, bytes: pngBytes };
          },
        }}
        actions={{ onClose: () => undefined }}
      />
    );

    const { rerender } = render(renderShell(false));

    const img = await screen.findByRole<HTMLImageElement>("img", { name: "diagram.png" });
    expect(img.getAttribute("src")).toBe("blob:standalone-png-1");
    expect(screen.queryByText(/· v1/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Preview version/ })).toBeNull();
    expect(readCalls).toBe(1);

    rerender(renderShell(true));
    rerender(renderShell(false));
    await waitFor(() => {
      expect(readCalls).toBe(1);
    });

    cleanup();
    expect(liveUrls.size).toBe(0);
  });

  it("zeros PDF GPU canvas bitmaps on unmount", async () => {
    let drawnCanvas: HTMLCanvasElement | null = null;
    const fakePdfDoc: PdfDocument = {
      pageCount: 1,
      pageSize: async () => ({ width: 612, height: 792 }),
      draw: (_page, canvas) => {
        drawnCanvas = canvas;
        canvas.width = 612;
        canvas.height = 792;
        return { done: Promise.resolve("drawn"), cancel: () => undefined };
      },
      drawText: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
      release: () => undefined,
      close: async () => undefined,
    };
    pdfWork.open = () => ({ document: Promise.resolve(fakePdfDoc), cancel: () => undefined });

    const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%%EOF");
    const { unmount } = render(
      <FilePreviewShell
        source={{
          id: "doc-pdf-1",
          displayName: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: pdfBytes.byteLength,
          readBytes: async () => ({ ok: true, bytes: pdfBytes }),
        }}
        actions={{ onClose: () => undefined }}
      />,
    );

    expect(await screen.findByLabelText("PDF page 1")).toBeTruthy();
    await waitFor(() => {
      expect(drawnCanvas).not.toBeNull();
      expect(drawnCanvas?.width).toBeGreaterThan(0);
    });

    unmount();
    expect(drawnCanvas!.width).toBe(0);
    expect(drawnCanvas!.height).toBe(0);
  });

  it("rejects concurrent callers cleanly without hanging when the Office worker resets during cold start", async () => {
    const session = makeOfficeSession({
      timeoutMs: 500,
      makeWorker: async () => {
        const messageListeners: Array<(ev: { readonly data: unknown }) => void> = [];
        return {
          addEventListener: (type, listener) => {
            if (type === "message") {
              messageListeners.push(listener);
            }
          },
          postMessage: () => {
            // First caller triggers synchronous worker refusal & reset before the
            // second caller's `await ensureWorker()` continuation runs.
            for (const fn of messageListeners) {
              fn({ data: officeWorkerRefused });
            }
          },
          terminate: () => undefined,
        };
      },
    });

    const [first, second] = await Promise.allSettled([
      session.parseXlsx(new Uint8Array([1])),
      session.parseXlsx(new Uint8Array([2])),
    ]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    expect(second.status === "rejected" && second.reason instanceof OfficeParseError).toBe(true);
  });

  it("renders adversarial unfinished Markdown links in linear time without freezing", async () => {
    const adversarial = `${"[a](".repeat(25_000)}\n\n${"[a](".repeat(10_000)} tail [real](https://example.com)`;
    const bytes = new TextEncoder().encode(adversarial);
    const start = performance.now();
    render(
      <FilePreviewShell
        source={{
          id: "md-dos",
          displayName: "hostile.md",
          mimeType: "text/markdown",
          sizeBytes: bytes.byteLength,
          readBytes: async () => ({ ok: true, bytes }),
        }}
        actions={{ onClose: () => undefined }}
      />,
    );

    expect(await screen.findByText("real")).toBeTruthy();
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it("advances one slide per ArrowRight in presentation mode, zooms slides, and displays truncation warning", async () => {
    const user = userEvent.setup();
    const onOpenExternal = vi.fn<() => Promise<void>>(async () => undefined);
    officeWork.parsePptx = async () => ({
      aspectRatio: 16 / 9,
      truncated: true,
      slides: [
        { index: 1, title: "Intro", elements: [], notes: "" },
        { index: 2, title: "Middle", elements: [], notes: "" },
        { index: 3, title: "End", elements: [], notes: "" },
      ],
    });

    const bytes = new Uint8Array([1, 2, 3]);
    render(
      <FilePreviewShell
        source={{
          id: "pptx-3",
          displayName: "deck.pptx",
          mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          sizeBytes: bytes.byteLength,
          readBytes: async () => ({ ok: true, bytes }),
        }}
        actions={{ onClose: () => undefined, onOpenExternal }}
      />,
    );

    expect(await screen.findByText("Preview truncated for large presentation.")).toBeTruthy();
    const zoomFrame = screen.getByTestId("pptx-slide-zoom-frame");
    expect(zoomFrame.style.width).toBe("100%");

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(zoomFrame.style.width).toBe("115%");

    await user.click(screen.getByRole("button", { name: "Present" }));
    const dialog = screen.getByRole("dialog", { name: "Presentation mode" });
    dialog.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getAllByText(/Slide 2 of 3/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Slide 3 of 3/)).toBeNull();
  });

  it("scrolls selected XLSX cells into view on keyboard movement and respects container width caps", async () => {
    const user = userEvent.setup();
    officeWork.parseXlsx = async () => ({
      totalCells: 40,
      truncated: false,
      sheets: [
        {
          name: "Big",
          rowCount: 40,
          colCount: 2,
          frozenRows: 1,
          frozenCols: 0,
          colWidths: {},
          truncated: false,
          cells: Array.from({ length: 40 }, (_u, row) => ({
            row,
            col: 0,
            ref: `A${row + 1}`,
            display: `Row ${row + 1}`,
            kind: "string" as const,
            align: "left" as const,
          })),
        },
      ],
    });

    const originalResizeObserver = globalThis.ResizeObserver;
    const resizeTriggers: Array<(width: number) => void> = [];
    class FakeResizeObserver implements ResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        resizeTriggers.push((width: number) => {
          const entry: ResizeObserverEntry = {
            target,
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
            contentRect: {
              x: 0,
              y: 0,
              width,
              height: 600,
              top: 0,
              right: width,
              bottom: 600,
              left: 0,
              toJSON: () => ({}),
            },
          };
          this.cb([entry], this);
        });
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    try {
      const bytes = new Uint8Array([1, 2, 3]);
      render(
        <div className="relative flex">
          <FilePreviewShell
            source={{
              id: "xlsx-scroll",
              displayName: "big.xlsx",
              mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              sizeBytes: bytes.byteLength,
              readBytes: async () => ({ ok: true, bytes }),
            }}
            actions={{ onClose: () => undefined }}
          />
        </div>,
      );

      const grid = await screen.findByRole("grid", { name: "Spreadsheet Big" });
      Object.defineProperty(grid, "clientHeight", { configurable: true, value: 140 });
      grid.focus();
      for (let step = 0; step < 10; step += 1) {
        await user.keyboard("{ArrowDown}");
      }
      expect(grid.scrollTop).toBeGreaterThan(0);

      // Verify container-aware split width clamping (724px leaves 320px for chat -> 404px)
      // and narrow-window overlay mode (< 680px).
      const aside = screen.getByRole("complementary", { name: "Preview: big.xlsx" });
      for (const trigger of resizeTriggers) {
        trigger(724);
      }
      await waitFor(() => {
        expect(aside.style.width).toBe("404px");
        expect(aside.getAttribute("data-layout")).toBe("split");
      });

      for (const trigger of resizeTriggers) {
        trigger(600);
      }
      await waitFor(() => {
        expect(aside.getAttribute("data-layout")).toBe("overlay");
      });
    } finally {
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
    }
  });
});
