import { readBoardItems } from "@zeke/doc-format/studioBoardAgents";
import type { StudioDocumentOpResult, StudioDocumentPreviewResult } from "@zeke/shared";
import { extractStudioBoardBodyFromEnvelope, studioBoardAssetIds } from "@zeke/shared/studioBoards";
import {
  docImageContentTypeOf,
  docImageContentTypes,
  docImageKindOf,
} from "@zeke/shared/docImageRules";
import {
  studioBoardPreviewLongestSide,
  studioMaxPreviewTotalPngBytes,
} from "@zeke/shared/studioDocumentContracts";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  type BoardPreviewDrawing,
  type BoardPreviewRequest,
} from "../../studioBoardPreviewPage.ts";
import { filePathOf } from "../appPage.ts";
import type { StudioDocumentKindHandler } from "./studioDocumentValidation.ts";
import { resolveDeclaredLibraryImages } from "./studioLibraryImages.ts";

/**
 * A private whiteboard drawn for an agent, by the code that draws the open
 * board: in a hidden window of its own, as a deck's preview is, and like
 * that one without a preload, a network or a session that outlives it.
 */

export const studioBoardPreviewTimeoutMs = 20_000;
const pictureBudget = {
  perAssetBytes: 25 * 1024 * 1024,
  totalBytes: 48 * 1024 * 1024,
  unusedBytes: 0,
};
/** How often a picture that comes out too large is drawn smaller. */
const mostDrawings = 4;

export type StudioBoardPreviewRenderer = (
  request: BoardPreviewRequest,
) => Promise<BoardPreviewDrawing | null>;

type PreparePreview = NonNullable<StudioDocumentKindHandler["preparePreview"]>;

export const makeBoardPreview =
  (render: StudioBoardPreviewRenderer | undefined): PreparePreview =>
  ({ scope, document, file, version, request, store, directories }) =>
    Effect.gen(function* () {
      const body = extractStudioBoardBodyFromEnvelope(document);
      if (body === null) return undefined;
      const items = readBoardItems(body);
      const { frameId } = request;
      const frame = frameId === undefined ? null : items.get(frameId);
      if (frame !== null && frame?.type !== "frame") {
        return () =>
          Effect.succeed({
            ok: false as const,
            error: "not_found" as const,
            message: `There is no frame "${frameId}" on this whiteboard. studio_document_read lists its frames.`,
          });
      }
      const pictures = yield* resolveDeclaredLibraryImages({
        store,
        directories,
        scope,
        envelope: document,
        referencedAssetIds: studioBoardAssetIds(body),
        include: "used",
        budget: pictureBudget,
        mimeTypeOf: (bytes) => {
          const kind = docImageKindOf(bytes);
          return kind === null ? null : docImageContentTypeOf(kind);
        },
      });
      const result = {
        kind: "whiteboard" as const,
        fileId: file.fileId,
        versionId: version.versionId,
        versionNumber: version.versionNumber,
        title: document.title,
        itemCount: items.size,
      };
      const undrawn = (
        renderError: string,
      ): StudioDocumentOpResult<StudioDocumentPreviewResult> => ({
        ok: true,
        data: { ...result, area: null, visualAvailable: false, renderError },
      });
      return () => {
        if (items.size === 0) return Effect.succeed(undrawn("The whiteboard is empty."));
        if (render === undefined) {
          return Effect.succeed(undrawn("Zeke cannot draw a whiteboard here."));
        }
        return Effect.tryPromise(async () => {
          let longestSide = studioBoardPreviewLongestSide;
          for (let drawings = 0; drawings < mostDrawings; drawings += 1) {
            const drawn = await render({
              body,
              pictures: Object.fromEntries(
                Object.entries(pictures).map(([assetId, { dataUrl }]) => [assetId, dataUrl]),
              ),
              frameId: frameId ?? null,
              longestSide,
            });
            if (drawn === null) return undrawn("There is nothing to draw.");
            if (drawn.pngBase64.length * 0.75 <= studioMaxPreviewTotalPngBytes) {
              const { pngBase64, area } = drawn;
              return {
                ok: true as const,
                data: { ...result, area, visualAvailable: true, pngBase64 },
              };
            }
            longestSide = Math.round(longestSide / 1.5);
          }
          return undrawn("The picture is too large. Ask for one frame with frameId.");
        }).pipe(
          Effect.catch(() =>
            Effect.succeed(undrawn("The whiteboard could not be drawn. Try again, or one frame.")),
          ),
        );
      };
    });

const isDrawing = (value: unknown): value is BoardPreviewDrawing => {
  if (typeof value !== "object" || value === null) return false;
  const { pngBase64, area }: { pngBase64?: unknown; area?: unknown } = value;
  return (
    typeof pngBase64 === "string" &&
    Array.isArray(area) &&
    area.length === 4 &&
    area.every((part) => typeof part === "number" && Number.isFinite(part))
  );
};

const pictureStarts = docImageContentTypes.map((type) => `data:${type};base64,`);

/** Whether the hidden page may load `url`: its own files, and pictures as it was given them. */
export const isBoardPreviewUrl = (
  url: string,
  pageUrl: string,
  platform: NodeJS.Platform = process.platform,
): boolean => {
  if (pictureStarts.some((start) => url.startsWith(start))) return true;
  try {
    const [asked, page] = [new URL(url), new URL(pageUrl)];
    if (page.protocol !== "file:") return asked.origin === page.origin;
    // On macOS Node reads an escaped backslash as part of a name; none of the app's has one.
    if (asked.protocol !== "file:" || /%5c/i.test(asked.pathname)) return false;
    const paths = platform === "win32" ? path.win32 : path.posix;
    const folder = `${paths.dirname(filePathOf(page, platform))}${paths.sep}`;
    return filePathOf(asked, platform).startsWith(folder);
  } catch {
    return false;
  }
};

export const createElectronBoardPreviewRenderer =
  (pageUrl: string): StudioBoardPreviewRenderer =>
  async (request) => {
    const { BrowserWindow } = await import("electron");
    const window = new BrowserWindow({
      show: false,
      width: 800,
      height: 600,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webgl: false,
        plugins: false,
        // A hidden window's timers would otherwise run once a second, and drawing takes turns.
        backgroundThrottling: false,
        partition: `studio-board-preview-${randomUUID()}`,
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { webContents } = window;
      const { session } = webContents;
      session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
      session.webRequest.onBeforeRequest(({ url }, answer) =>
        answer({ cancel: !isBoardPreviewUrl(url, pageUrl) }),
      );
      webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      webContents.on("will-navigate", (event) => event.preventDefault());
      const drawing = (async (): Promise<unknown> => {
        await window.loadURL(pageUrl);
        // Twice, so what is written on the board is only ever a string to parse.
        const json = JSON.stringify(JSON.stringify(request));
        return webContents.executeJavaScript(
          `window.drawBoardPreview(${json})`,
        ) as Promise<unknown>;
      })();
      const drawn = await Promise.race([
        drawing,
        new Promise<never>((_resolve, reject) => {
          const fail = (reason: string) => reject(new Error(reason));
          timer = setTimeout(() => fail("Drawing took too long."), studioBoardPreviewTimeoutMs);
          webContents.once("render-process-gone", () => fail("The page that draws went away."));
        }),
      ]);
      if (drawn === null) return null;
      if (!isDrawing(drawn)) throw new Error("The page drew nothing.");
      return drawn;
    } finally {
      clearTimeout(timer);
      if (!window.isDestroyed()) window.destroy();
    }
  };
