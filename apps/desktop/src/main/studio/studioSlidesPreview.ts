import {
  checkStudioDeckOverflow,
  checkStudioSlideOverflow,
  escapeSvgText,
  isSafeStudioRasterDataUrl,
  renderStudioSlideSvg,
  type StudioChartSpec,
  studioDefaultPreviewSlides,
  studioMaxDocumentDiagnosticItems,
  studioMaxPreviewSlides,
  studioMaxPreviewTotalPngBytes,
  type StudioSlide,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  studioSlidesPreviewHeight,
  type StudioSlidesPreviewResult,
  type StudioSlidesPreviewSlideEntry,
  studioSlidesPreviewWidth,
} from "@zeke/shared";
import { createHash, randomUUID } from "node:crypto";
import {
  type StudioSlidesPrintAssetEntry,
  studioSlidesPrintProtocolScheme,
} from "./studioSlidesPdfExport.ts";

/**
 * Isolated Electron offscreen PNG preview renderer for Native Slides.
 *
 * Security invariants mirror `studioSlidesPdfExport.ts`:
 * - Ephemeral, non-persistent, hidden `BrowserWindow` with `sandbox: true`,
 *   `contextIsolation: true`, `nodeIntegration: false`, `javascript: false`,
 *   `webSecurity: true`, `plugins: false`, `webgl: false`.
 * - Strict CSP (`default-src 'none'; img-src data: zeke-slides-print:; style-src 'unsafe-inline';`).
 * - Exact URL allowlist via `webRequest.onBeforeRequest` + custom protocol handler.
 * - Hard timeout and deterministic `win.destroy()` + session cleanup in `finally`.
 */

export const studioSlidesPreviewTimeoutMs = 20_000;
const studioMaxSlidePreviewHtmlBytes = 8 * 1024 * 1024;
const maxSlideTextPreviewChars = 360;

const safePreviewRasterMimes: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const previewCsp =
  "default-src 'none'; img-src data: zeke-slides-print:; style-src 'unsafe-inline';";

export interface StudioSlidesPreviewRenderSlideInput {
  readonly slideNumber: number;
  readonly slideId: string;
  readonly html: string;
}

export interface StudioSlidesPreviewRenderRequest {
  readonly width: number;
  readonly height: number;
  readonly renderToken: string;
  readonly slides: ReadonlyArray<StudioSlidesPreviewRenderSlideInput>;
  readonly assetsByUrl?: ReadonlyMap<string, StudioSlidesPrintAssetEntry>;
}

export interface StudioSlidesPreviewRenderedSlide {
  readonly slideNumber: number;
  readonly pngBytes?: Uint8Array;
  readonly error?: string;
}

export interface StudioSlidesPreviewRenderOutput {
  readonly visualAvailable: boolean;
  readonly slides: ReadonlyArray<StudioSlidesPreviewRenderedSlide>;
}

export type StudioSlidesPreviewRenderer = (
  request: StudioSlidesPreviewRenderRequest,
) => Promise<StudioSlidesPreviewRenderOutput>;

const isSafePreviewAssetUrlForPrefix = (url: string, assetPrefix: string): boolean => {
  if (!url.startsWith(assetPrefix)) {
    return false;
  }
  return /^\d+$/.test(url.slice(assetPrefix.length));
};

const withHardTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

/** Builds a concise plain-text outline for one slide (used alongside PNG captures). */
export const summarizeSlideTextPreview = (slide: StudioSlide): string => {
  const parts: Array<string> = [];
  for (const el of slide.elements) {
    if (el.kind === "text") {
      for (const paragraph of el.paragraphs) {
        const line = paragraph.runs
          .map((run) => run.text)
          .join("")
          .trim();
        if (line.length > 0) {
          parts.push(paragraph.bullet ? `• ${line}` : line);
        }
      }
    } else if (el.kind === "shape" && el.label !== undefined && el.label.text.trim().length > 0) {
      parts.push(el.label.text.trim());
    } else if (el.kind === "table" && el.rows.length > 0) {
      const header = el.rows[0]!.map((cell) => cell.trim()).filter(Boolean);
      if (header.length > 0) {
        parts.push(`[Table ${el.rows.length}x${el.rows[0]!.length}: ${header.join(" | ")}]`);
      }
    } else if (el.kind === "chart") {
      const label = el.chart?.title ?? el.chartId ?? el.id;
      parts.push(`[Chart: ${label}]`);
    } else if (el.kind === "image") {
      parts.push(`[Image: ${el.alt ?? el.assetId}]`);
    }
    if (parts.join(" / ").length >= maxSlideTextPreviewChars) {
      break;
    }
  }
  const joined = parts.join(" / ");
  return joined.length <= maxSlideTextPreviewChars
    ? joined
    : `${joined.slice(0, maxSlideTextPreviewChars - 1)}…`;
};

const buildSingleSlidePreviewHtml = (args: {
  readonly title: string;
  readonly slide: StudioSlide;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly assetHrefById: Readonly<Record<string, string>>;
  readonly slideIndex: number;
  readonly width: number;
  readonly height: number;
}): string => {
  const svg = renderStudioSlideSvg({
    slide: args.slide,
    theme: args.deck.theme,
    charts: args.charts,
    resolvedAssets: args.resolvedAssets,
    assetHrefById: args.assetHrefById,
    slideIndex: args.slideIndex,
  });
  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${previewCsp}">`,
    `<title>${escapeSvgText(args.title)}</title>`,
    `<style>`,
    `* { box-sizing: border-box; }`,
    `html, body { margin: 0; padding: 0; width: ${args.width}px; height: ${args.height}px; overflow: hidden; background: transparent; }`,
    `body > svg { display: block; width: 100%; height: 100%; }`,
    `</style>`,
    `</head>`,
    `<body>`,
    svg,
    `</body></html>`,
  ].join("");
};

const isOpaqueCapturedFrame = (image: Electron.NativeImage): boolean => {
  if (image.isEmpty()) {
    return false;
  }
  const bmp = image.toBitmap();
  return bmp.length >= 4 && bmp[3] === 255;
};

const capturedFrameDigest = (image: Electron.NativeImage): string =>
  createHash("sha256").update(image.toBitmap()).digest("hex");

/**
 * Production Electron offscreen `BrowserWindow` preview renderer using
 * `webContents.capturePage()` at exact 16:9 preview resolution (`960x540`).
 */
export const createElectronSlidesPreviewRenderer = (options?: {
  readonly timeoutMs?: number;
}): StudioSlidesPreviewRenderer => {
  const timeoutMs = options?.timeoutMs ?? studioSlidesPreviewTimeoutMs;

  return async (
    request: StudioSlidesPreviewRenderRequest,
  ): Promise<StudioSlidesPreviewRenderOutput> => {
    let BrowserWindow: typeof import("electron").BrowserWindow | undefined;
    try {
      const electronModule = await import("electron");
      BrowserWindow =
        electronModule.BrowserWindow ??
        (
          electronModule as {
            readonly default?: { readonly BrowserWindow?: typeof electronModule.BrowserWindow };
          }
        ).default?.BrowserWindow;
    } catch {
      BrowserWindow = undefined;
    }

    if (BrowserWindow === undefined) {
      return {
        visualAvailable: false,
        slides: request.slides.map((slide) => ({
          slideNumber: slide.slideNumber,
          error: "Electron visual preview renderer is unavailable in this environment.",
        })),
      };
    }

    const partition = `studio-slides-preview-${randomUUID()}`;
    const renderToken = request.renderToken;
    const expectedAssetPrefix = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/assets/`;
    const slideHtmlByUrl = new Map<string, Buffer>();
    const slideUrlByNumber = new Map<number, string>();
    const oversizedSlides = new Set<number>();

    for (const slide of request.slides) {
      const buf = Buffer.from(slide.html, "utf8");
      if (buf.byteLength > studioMaxSlidePreviewHtmlBytes) {
        oversizedSlides.add(slide.slideNumber);
        continue;
      }
      const url = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/slide-${slide.slideNumber}.html`;
      slideHtmlByUrl.set(url, buf);
      slideUrlByNumber.set(slide.slideNumber, url);
    }

    const verifiedAssetsByUrl = new Map<string, StudioSlidesPrintAssetEntry>();
    if (request.assetsByUrl !== undefined) {
      for (const [url, entry] of request.assetsByUrl.entries()) {
        if (
          isSafePreviewAssetUrlForPrefix(url, expectedAssetPrefix) &&
          safePreviewRasterMimes.has(entry.mimeType)
        ) {
          verifiedAssetsByUrl.set(url, entry);
        }
      }
    }

    let win: Electron.BrowserWindow | undefined;
    let ses: Electron.Session | undefined;
    let protocolHandled = false;
    try {
      win = new BrowserWindow({
        show: false,
        transparent: true,
        backgroundColor: "#00000000",
        width: request.width,
        height: request.height,
        useContentSize: true,
        enableLargerThanScreen: true,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          // Software offscreen compositor is required so hidden windows have a
          // valid Viz FrameSink and produce real PNG frames without showing UI.
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          plugins: false,
          webgl: false,
          partition,
        },
      });
      ses = win.webContents.session;
      ses.setPermissionRequestHandler((_wc, _permission, callback) => {
        callback(false);
      });
      ses.protocol.handle(studioSlidesPrintProtocolScheme, (protoReq) => {
        const htmlBuf = slideHtmlByUrl.get(protoReq.url);
        if (htmlBuf !== undefined) {
          return new Response(htmlBuf, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": previewCsp,
            },
          });
        }
        const asset = verifiedAssetsByUrl.get(protoReq.url);
        if (asset !== undefined && safePreviewRasterMimes.has(asset.mimeType)) {
          const copy = new Uint8Array(asset.bytes.byteLength);
          copy.set(asset.bytes);
          return new Response(copy, {
            status: 200,
            headers: {
              "content-type": asset.mimeType,
              "x-content-type-options": "nosniff",
            },
          });
        }
        return new Response("Forbidden", { status: 403 });
      });
      protocolHandled = true;

      ses.webRequest.onBeforeRequest((details, callback) => {
        const allowed =
          slideHtmlByUrl.has(details.url) ||
          verifiedAssetsByUrl.has(details.url) ||
          isSafeStudioRasterDataUrl(details.url);
        callback({ cancel: !allowed });
      });
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (event, url) => {
        if (!slideHtmlByUrl.has(url)) {
          event.preventDefault();
        }
      });

      const activeWin = win;

      const rendered = await withHardTimeout(
        (async (): Promise<Array<StudioSlidesPreviewRenderedSlide>> => {
          const results: Array<StudioSlidesPreviewRenderedSlide> = [];
          let previousDigest: string | null = null;
          for (const slide of request.slides) {
            if (oversizedSlides.has(slide.slideNumber)) {
              results.push({
                slideNumber: slide.slideNumber,
                error: "Slide preview HTML exceeds maximum allowed size.",
              });
              continue;
            }
            const url = slideUrlByNumber.get(slide.slideNumber);
            if (url === undefined) {
              results.push({
                slideNumber: slide.slideNumber,
                error: "Slide preview URL could not be constructed.",
              });
              continue;
            }
            // Subscribe BEFORE `loadURL` so we never miss the new page's first
            // opaque compositor frame, while ignoring unpainted transparent
            // frames and stale frames from the previous slide.
            let latestOpaque: Electron.NativeImage | null = null;
            let latestDistinct: Electron.NativeImage | null = null;
            let resolveFresh: ((image: Electron.NativeImage) => void) | null = null;
            const onPaint = (
              _event: Electron.Event,
              _dirty: Electron.Rectangle,
              image: Electron.NativeImage,
            ) => {
              if (!isOpaqueCapturedFrame(image)) {
                return;
              }
              latestOpaque = image;
              const digest = capturedFrameDigest(image);
              if (previousDigest === null || digest !== previousDigest) {
                latestDistinct = image;
                resolveFresh?.(image);
              }
            };
            activeWin.webContents.on("paint", onPaint);
            let painted: Electron.NativeImage | null = null;
            try {
              await activeWin.loadURL(url);
              if (latestDistinct !== null) {
                painted = latestDistinct;
              } else {
                painted = await new Promise<Electron.NativeImage | null>((resolve) => {
                  let settled = false;
                  const finish = (img: Electron.NativeImage | null) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(distinctTimer);
                    clearTimeout(hardTimer);
                    resolveFresh = null;
                    resolve(img);
                  };
                  resolveFresh = (img) => finish(img);
                  // If two consecutive slides are genuinely identical, accept
                  // the latest opaque frame after a brief compositor settle.
                  const distinctTimer = setTimeout(() => {
                    if (latestOpaque !== null) {
                      finish(latestOpaque);
                    }
                  }, 300);
                  const hardTimer = setTimeout(() => finish(latestOpaque), 3_000);
                  activeWin.webContents.invalidate();
                });
              }
            } finally {
              activeWin.webContents.removeListener("paint", onPaint);
            }
            const captured =
              painted ??
              (await activeWin.webContents.capturePage(
                {
                  x: 0,
                  y: 0,
                  width: request.width,
                  height: request.height,
                },
                { stayHidden: true },
              ));
            if (captured.isEmpty()) {
              results.push({
                slideNumber: slide.slideNumber,
                error: "Slide preview capture returned an empty image.",
              });
              continue;
            }
            const size = captured.getSize();
            const normalized =
              size.width !== request.width || size.height !== request.height
                ? captured.resize({
                    width: request.width,
                    height: request.height,
                    quality: "good",
                  })
                : captured;
            previousDigest = capturedFrameDigest(captured);
            const pngBuffer = normalized.toPNG();
            if (pngBuffer.byteLength === 0) {
              results.push({
                slideNumber: slide.slideNumber,
                error: "Slide preview PNG encoding returned empty bytes.",
              });
              continue;
            }
            results.push({
              slideNumber: slide.slideNumber,
              pngBytes: new Uint8Array(
                pngBuffer.buffer,
                pngBuffer.byteOffset,
                pngBuffer.byteLength,
              ),
            });
          }
          return results;
        })(),
        timeoutMs,
        "Timed out while rendering slide preview images.",
      );
      return { visualAvailable: true, slides: rendered };
    } catch (error) {
      return {
        visualAvailable: false,
        slides: request.slides.map((slide) => ({
          slideNumber: slide.slideNumber,
          error:
            error instanceof Error && error.message.length > 0
              ? error.message
              : "Could not render slide preview images.",
        })),
      };
    } finally {
      if (win !== undefined) {
        try {
          if (!win.isDestroyed()) {
            win.destroy();
          }
        } catch {
          // Window already destroyed.
        }
      }
      if (ses !== undefined) {
        try {
          ses.webRequest.onBeforeRequest(null);
        } catch {
          // Ignore teardown errors.
        }
        if (protocolHandled) {
          try {
            ses.protocol.unhandle(studioSlidesPrintProtocolScheme);
          } catch {
            // Ignore teardown errors.
          }
        }
        void ses.clearStorageData().catch(() => undefined);
      }
    }
  };
};

/**
 * Selects bounded 1-based slide numbers for `studio_document_preview`,
 * rejecting out-of-range slide numbers cleanly.
 */
export const resolveRequestedPreviewSlideNumbers = (
  slideCount: number,
  requested?: ReadonlyArray<number>,
):
  | { readonly ok: true; readonly slideNumbers: ReadonlyArray<number> }
  | { readonly ok: false; readonly message: string } => {
  if (slideCount <= 0) {
    return { ok: true, slideNumbers: [] };
  }
  if (requested === undefined || requested.length === 0) {
    const count = Math.min(slideCount, studioDefaultPreviewSlides);
    return {
      ok: true,
      slideNumbers: Array.from({ length: count }, (_, idx) => idx + 1),
    };
  }
  const deduped: Array<number> = [];
  const seen = new Set<number>();
  for (const num of requested) {
    if (!Number.isInteger(num) || num < 1 || num > slideCount) {
      return {
        ok: false,
        message: `Slide number ${num} is out of range (deck has ${slideCount} ${slideCount === 1 ? "slide" : "slides"}).`,
      };
    }
    if (!seen.has(num)) {
      seen.add(num);
      deduped.push(num);
    }
  }
  if (deduped.length > studioMaxPreviewSlides) {
    return {
      ok: false,
      message: `Preview supports at most ${studioMaxPreviewSlides} slides per call.`,
    };
  }
  return { ok: true, slideNumbers: deduped };
};

export const renderSlidesPreviewAsync = async (args: {
  readonly fileId: string;
  readonly versionId: string;
  readonly versionNumber: number;
  readonly title: string;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly slideNumbers: ReadonlyArray<number>;
  readonly renderer?: StudioSlidesPreviewRenderer;
}): Promise<StudioSlidesPreviewResult> => {
  const width = studioSlidesPreviewWidth;
  const height = studioSlidesPreviewHeight;
  const renderToken = randomUUID();
  const assetHrefById: Record<string, string> = {};
  const assetsByUrl = new Map<string, StudioSlidesPrintAssetEntry>();
  let assetIndex = 0;

  for (const [assetId, asset] of Object.entries(args.resolvedAssets)) {
    if (!isSafeStudioRasterDataUrl(asset.dataUrl)) {
      continue;
    }
    const commaIdx = asset.dataUrl.indexOf(",");
    const semiIdx = asset.dataUrl.indexOf(";");
    if (commaIdx < 0 || semiIdx < 5 || semiIdx > commaIdx) {
      continue;
    }
    const verifiedMime = asset.dataUrl.slice("data:".length, semiIdx);
    if (!safePreviewRasterMimes.has(verifiedMime)) {
      continue;
    }
    const rawBytes = new Uint8Array(Buffer.from(asset.dataUrl.slice(commaIdx + 1), "base64"));
    const assetUrl = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/assets/${assetIndex}`;
    assetIndex += 1;
    Object.defineProperty(assetHrefById, assetId, {
      value: assetUrl,
      enumerable: true,
      configurable: true,
      writable: false,
    });
    assetsByUrl.set(assetUrl, { bytes: rawBytes, mimeType: verifiedMime });
  }

  const allOverflow = checkStudioDeckOverflow(args.deck);
  const renderInputs: Array<StudioSlidesPreviewRenderSlideInput> = args.slideNumbers.map(
    (slideNumber) => {
      const slideIndex = slideNumber - 1;
      const slide = args.deck.slides[slideIndex]!;
      return {
        slideNumber,
        slideId: slide.id,
        html: buildSingleSlidePreviewHtml({
          title: args.title,
          slide,
          deck: args.deck,
          charts: args.charts,
          resolvedAssets: args.resolvedAssets,
          assetHrefById,
          slideIndex,
          width,
          height,
        }),
      };
    },
  );

  const renderer = args.renderer ?? createElectronSlidesPreviewRenderer();
  const rendered =
    renderInputs.length > 0
      ? await renderer({
          width,
          height,
          renderToken,
          slides: renderInputs,
          ...(assetsByUrl.size > 0 ? { assetsByUrl } : {}),
        })
      : { visualAvailable: true, slides: [] };

  const renderedByNum = new Map(
    rendered.slides.map((entry) => [entry.slideNumber, entry] as const),
  );
  let totalPngBytes = 0;
  const slideEntries: Array<StudioSlidesPreviewSlideEntry> = args.slideNumbers.map(
    (slideNumber) => {
      const slide = args.deck.slides[slideNumber - 1]!;
      const slideOverflow = checkStudioSlideOverflow(slide);
      const capture = renderedByNum.get(slideNumber);
      let pngBase64: string | undefined;
      let renderError = capture?.error;

      if (capture?.pngBytes !== undefined && capture.pngBytes.byteLength > 0) {
        if (totalPngBytes + capture.pngBytes.byteLength <= studioMaxPreviewTotalPngBytes) {
          totalPngBytes += capture.pngBytes.byteLength;
          pngBase64 = Buffer.from(capture.pngBytes).toString("base64");
        } else {
          renderError =
            "Slide preview PNG omitted to stay within preview payload budget; request fewer slides per call.";
        }
      }

      return {
        slideNumber,
        slideId: slide.id,
        ...(slide.title !== undefined ? { title: slide.title } : {}),
        elementCount: slide.elements.length,
        textPreview: summarizeSlideTextPreview(slide),
        overflowCount: slideOverflow.length,
        ...(pngBase64 !== undefined ? { pngBase64 } : {}),
        ...(renderError !== undefined ? { renderError } : {}),
      };
    },
  );

  return {
    kind: "slides",
    fileId: args.fileId,
    versionId: args.versionId,
    versionNumber: args.versionNumber,
    title: args.title,
    slideCount: args.deck.slides.length,
    width,
    height,
    visualAvailable:
      rendered.visualAvailable && slideEntries.some((s) => s.pngBase64 !== undefined),
    overflowIssueCount: allOverflow.length,
    overflowIssues: allOverflow.slice(0, studioMaxDocumentDiagnosticItems),
    slides: slideEntries,
  };
};
