import {
  checkStudioSlidesExportBudget,
  isSafeStudioRasterDataUrl,
  renderStudioSlidesPrintHtml,
  sanitizeDocumentFileStem,
  type StudioChartSpec,
  type StudioCompanionPdfProvenance,
  studioCompanionPdfProvenanceVersion,
  type StudioCompanionPdfVerificationFailureReason,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  StudioSlidesPrintLimitError,
  verifyCompanionPdfProvenance,
} from "@zeke/shared";
import { Data, Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { isSafeIdSegment, lstatIfExists, studioMaxFileBytes } from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import { readFileBytesNoFollowAsync } from "./studioContainedFile.ts";

/**
 * Isolated Electron `printToPDF` exporter for Native Slides (`.slides.json`)
 * and cryptographically bound companion PDF version verification.
 *
 * Security invariants:
 * - Renders the exact single-layout static SVG/HTML (`renderStudioSlidesPrintHtml`)
 *   inside a hidden, ephemeral, non-persistent `BrowserWindow` with
 *   `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`,
 *   `javascript: false`, `webSecurity: true`, `plugins: false`, `webgl: false`.
 * - Cancels every network / file / blob / protocol request outside the exact
 *   initial `data:text/html;charset=utf-8;base64,...` load and safe raster
 *   `data:image/(png|jpeg|gif|webp);base64,...` images.
 * - Denies all permissions, popups, and navigations; enforces a 30s hard
 *   timeout and always destroys the `BrowserWindow` in `finally`.
 * - Companion PDFs are bound to `(sourceFileId, sourceVersionId,
 *   sourceVersionNumber, sourceSha256, pdfSha256)` so stale or wrong-version
 *   companion PDFs are always rejected.
 */

export const studioSlidesPdfPrintTimeoutMs = 30_000;
export const studioMaxSlidesPrintHtmlBytes = 36 * 1024 * 1024;
export const studioMaxCompanionPdfBytes = 32 * 1024 * 1024;
const studioMaxCompanionManifestBytes = 16 * 1024;

export class StudioSlidesPdfExportError extends Data.TaggedError("StudioSlidesPdfExportError")<{
  readonly code: "limit_exceeded" | "storage_error";
  readonly message: string;
}> {}

export interface StudioSlidesPrintAssetEntry {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

export interface StudioSlidesPdfPrintRequest {
  readonly html: string;
  readonly title: string;
  readonly slideCount: number;
  readonly provenance: StudioCompanionPdfProvenance;
  readonly renderToken?: string;
  readonly assetsByUrl?: ReadonlyMap<string, StudioSlidesPrintAssetEntry>;
}

export type StudioSlidesPdfPrinter = (request: StudioSlidesPdfPrintRequest) => Promise<Uint8Array>;

/** Prints one page of HTML whose pictures are `assetsByUrl`'s; the page's own CSS sizes it. */
export type HtmlPdfPrinter = (
  request: Pick<StudioSlidesPdfPrintRequest, "html" | "renderToken" | "assetsByUrl">,
) => Promise<Uint8Array>;

export interface StudioSlidesPdfExportOutput {
  readonly bytes: Uint8Array;
  readonly pdfSha256: string;
  readonly provenance: StudioCompanionPdfProvenance;
  readonly fileName: string;
}

/** Checks for a valid `%PDF-` header and bounded file size. */
export const isValidPdfBytes = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 5 &&
  bytes.byteLength <= studioMaxFileBytes &&
  bytes[0] === 0x25 && // %
  bytes[1] === 0x50 && // P
  bytes[2] === 0x44 && // D
  bytes[3] === 0x46 && // F
  bytes[4] === 0x2d; // -

export const sha256HexBytes = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Computes the effective companion-PDF `sourceSha256` for a Native Slides deck.
 * When the deck references resolved live images, hashes the document digest
 * together with every resolved asset's bytes so editing a referenced image on
 * disk immediately invalidates any cached companion PDF containing the old image.
 */
export const computeSlidesCompanionSourceSha256 = (
  baseSha256: string,
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
): string => {
  const normalizedBase = baseSha256.toLowerCase();
  const assetIds = Object.keys(resolvedAssets).toSorted();
  if (assetIds.length === 0) {
    return normalizedBase;
  }
  const hash = createHash("sha256").update(normalizedBase).update("\n");
  for (const assetId of assetIds) {
    const asset = resolvedAssets[assetId];
    if (asset === undefined) continue;
    hash
      .update(assetId)
      .update("\0")
      .update(asset.mimeType)
      .update("\0")
      .update(asset.dataUrl)
      .update("\n");
  }
  return hash.digest("hex");
};

export const studioSlidesPrintProtocolScheme = "zeke-slides-print";

const safePrintRasterMimes: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const isSafePrintAssetUrlForPrefix = (url: string, assetPrefix: string): boolean => {
  if (!url.startsWith(assetPrefix)) {
    return false;
  }
  const suffix = url.slice(assetPrefix.length);
  return /^\d+$/.test(suffix);
};

/**
 * Pure request allowlist used by the isolated print `BrowserWindow`'s
 * `webRequest.onBeforeRequest` hook: allows ONLY the exact initial ephemeral
 * HTML URL (`zeke-slides-print://render/<token>/index.html`), verified asset URLs
 * under that exact render prefix, and safe raster `data:image/...` payloads.
 */
export const isAllowedSlidesPrintRequestUrl = (
  requestUrl: string,
  expectedInitialUrl: string,
  allowedAssetUrls?: ReadonlySet<string>,
): boolean => {
  if (requestUrl === expectedInitialUrl || isSafeStudioRasterDataUrl(requestUrl)) {
    return true;
  }
  if (allowedAssetUrls !== undefined && allowedAssetUrls.has(requestUrl)) {
    const slashIdx = expectedInitialUrl.lastIndexOf("/");
    const expectedPrefix = slashIdx > 0 ? `${expectedInitialUrl.slice(0, slashIdx)}/assets/` : "";
    return expectedPrefix.length > 0 && isSafePrintAssetUrlForPrefix(requestUrl, expectedPrefix);
  }
  return false;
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

/**
 * Production Electron isolated `BrowserWindow` PDF printer.
 * Uses a dynamic `import("electron")` so pure Node tests can import this module
 * without requiring an Electron runtime unless printing is actually invoked.
 */
export const createElectronSlidesPdfPrinter = (options?: {
  readonly timeoutMs?: number;
}): HtmlPdfPrinter => {
  const timeoutMs = options?.timeoutMs ?? studioSlidesPdfPrintTimeoutMs;
  return async (request) => {
    const htmlBytes = Buffer.byteLength(request.html, "utf8");
    if (htmlBytes > studioMaxSlidesPrintHtmlBytes) {
      throw new StudioSlidesPdfExportError({
        code: "limit_exceeded",
        message: "Slides print document exceeds maximum export size.",
      });
    }

    const electronModule = await import("electron");
    const BrowserWindow =
      electronModule.BrowserWindow ??
      (
        electronModule as {
          readonly default?: { readonly BrowserWindow?: typeof electronModule.BrowserWindow };
        }
      ).default?.BrowserWindow;
    if (BrowserWindow === undefined) {
      throw new StudioSlidesPdfExportError({
        code: "storage_error",
        message: "Electron BrowserWindow is unavailable for PDF export.",
      });
    }
    const partition = `studio-slides-print-${randomUUID()}`;
    const renderToken = request.renderToken ?? randomUUID();
    const expectedPrintUrl = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/index.html`;
    const expectedAssetPrefix = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/assets/`;
    const htmlBuffer = Buffer.from(request.html, "utf8");
    const verifiedAssetsByUrl = new Map<string, StudioSlidesPrintAssetEntry>();
    if (request.assetsByUrl !== undefined) {
      for (const [url, entry] of request.assetsByUrl.entries()) {
        if (
          isSafePrintAssetUrlForPrefix(url, expectedAssetPrefix) &&
          safePrintRasterMimes.has(entry.mimeType)
        ) {
          verifiedAssetsByUrl.set(url, entry);
        }
      }
    }
    const allowedAssetUrls =
      verifiedAssetsByUrl.size > 0 ? new Set(verifiedAssetsByUrl.keys()) : undefined;

    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 720,
      useContentSize: true,
      enableLargerThanScreen: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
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

    const ses = win.webContents.session;
    let protocolHandled = false;
    try {
      ses.setPermissionRequestHandler((_wc, _permission, callback) => {
        callback(false);
      });
      // Serve the UTF-8 HTML document directly from memory over an ephemeral custom
      // protocol on this isolated session to avoid Chromium's 2 MiB `data:` URL cap
      // while preventing any host filesystem writes or network access.
      ses.protocol.handle(studioSlidesPrintProtocolScheme, (protoReq) => {
        if (protoReq.url === expectedPrintUrl) {
          return new Response(htmlBuffer, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy":
                "default-src 'none'; img-src data: zeke-slides-print:; style-src 'unsafe-inline';",
            },
          });
        }
        const asset = verifiedAssetsByUrl.get(protoReq.url);
        if (asset !== undefined && safePrintRasterMimes.has(asset.mimeType)) {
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
        callback({
          cancel: !isAllowedSlidesPrintRequestUrl(details.url, expectedPrintUrl, allowedAssetUrls),
        });
      });
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (event, url) => {
        if (url !== expectedPrintUrl) {
          event.preventDefault();
        }
      });

      const pdfBuffer = await withHardTimeout(
        (async () => {
          await win.loadURL(expectedPrintUrl);
          return await win.webContents.printToPDF({
            pageSize: { width: 13.333333, height: 7.5 },
            printBackground: true,
            margins: { top: 0, bottom: 0, left: 0, right: 0 },
            preferCSSPageSize: true,
          });
        })(),
        timeoutMs,
        "Timed out while rendering slides PDF.",
      );
      return new Uint8Array(pdfBuffer.buffer, pdfBuffer.byteOffset, pdfBuffer.byteLength);
    } finally {
      try {
        if (!win.isDestroyed()) {
          win.destroy();
        }
      } catch {
        // Window already destroyed.
      }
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
  };
};

export const exportSlidesToPdfEffect = (args: {
  readonly title: string;
  readonly file: Pick<StudioLibraryFile, "fileId">;
  readonly version: Pick<StudioLibraryFileVersion, "versionId" | "versionNumber" | "sha256">;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly printer?: StudioSlidesPdfPrinter;
}): Effect.Effect<StudioSlidesPdfExportOutput, StudioSlidesPdfExportError> =>
  Effect.gen(function* () {
    const budget = checkStudioSlidesExportBudget(args.deck, args.charts);
    if (!budget.ok) {
      return yield* Effect.fail(
        new StudioSlidesPdfExportError({
          code: "limit_exceeded",
          message: budget.message,
        }),
      );
    }

    const provenanceBase: StudioCompanionPdfProvenance = {
      schemaVersion: studioCompanionPdfProvenanceVersion,
      sourceFileId: args.file.fileId,
      sourceVersionId: args.version.versionId,
      sourceVersionNumber: args.version.versionNumber,
      sourceSha256: args.version.sha256,
    };

    const renderToken = randomUUID();
    // Deduplicate verified raster assets once per export via the isolated print
    // protocol so shared slide backgrounds never inflate the HTML past the size cap.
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
      // Derive the served Content-Type strictly from the regex-validated data URL
      // prefix rather than trusting caller-provided `asset.mimeType` metadata.
      const verifiedMime = asset.dataUrl.slice("data:".length, semiIdx);
      if (!safePrintRasterMimes.has(verifiedMime)) {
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

    const html = yield* Effect.try({
      try: () =>
        renderStudioSlidesPrintHtml({
          title: args.title,
          deck: args.deck,
          charts: args.charts,
          resolvedAssets: args.resolvedAssets,
          assetHrefById,
          provenance: provenanceBase,
          maxBytes: studioMaxSlidesPrintHtmlBytes,
        }),
      catch: (error) =>
        error instanceof StudioSlidesPrintLimitError
          ? new StudioSlidesPdfExportError({
              code: "limit_exceeded",
              message: error.message,
            })
          : new StudioSlidesPdfExportError({
              code: "storage_error",
              message: "Could not assemble slides print document.",
            }),
    });

    if (Buffer.byteLength(html, "utf8") > studioMaxSlidesPrintHtmlBytes) {
      return yield* Effect.fail(
        new StudioSlidesPdfExportError({
          code: "limit_exceeded",
          message: "Slides print document exceeds maximum export size.",
        }),
      );
    }

    const printer = args.printer ?? createElectronSlidesPdfPrinter();
    const rawBytes = yield* Effect.tryPromise({
      try: () =>
        printer({
          html,
          title: args.title,
          slideCount: args.deck.slides.length,
          provenance: provenanceBase,
          renderToken,
          assetsByUrl,
        }),
      catch: (error) =>
        error instanceof StudioSlidesPdfExportError
          ? error
          : new StudioSlidesPdfExportError({
              code: "storage_error",
              message: "Could not generate PDF from slides deck.",
            }),
    });

    if (rawBytes.byteLength > studioMaxFileBytes) {
      return yield* Effect.fail(
        new StudioSlidesPdfExportError({
          code: "limit_exceeded",
          message: "Generated PDF exceeds maximum allowed file size.",
        }),
      );
    }
    if (!isValidPdfBytes(rawBytes)) {
      return yield* Effect.fail(
        new StudioSlidesPdfExportError({
          code: "storage_error",
          message: "Generated PDF output failed header verification.",
        }),
      );
    }

    const pdfSha256 = sha256HexBytes(rawBytes);
    const stem = sanitizeDocumentFileStem(args.title);
    return {
      bytes: rawBytes,
      pdfSha256,
      provenance: { ...provenanceBase, pdfSha256 },
      fileName: `${stem}.pdf`,
    };
  });

export type CompanionPdfReadResult =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly provenance: StudioCompanionPdfProvenance;
    }
  | {
      readonly ok: false;
      readonly reason:
        | StudioCompanionPdfVerificationFailureReason
        | "missing_file"
        | "invalid_pdf"
        | "invalid_manifest";
    };

/**
 * Pure verification checking that a companion PDF's bytes are a valid PDF and
 * that both its provenance manifest and byte SHA-256 strictly match `expected`.
 */
export const verifyCompanionPdfManifestAndBytes = (args: {
  readonly manifest: StudioCompanionPdfProvenance | null | undefined;
  readonly pdfBytes: Uint8Array;
  readonly expected: StudioCompanionPdfProvenance;
}):
  | { readonly ok: true; readonly provenance: StudioCompanionPdfProvenance }
  | {
      readonly ok: false;
      readonly reason: StudioCompanionPdfVerificationFailureReason | "invalid_pdf";
    } => {
  if (!isValidPdfBytes(args.pdfBytes)) {
    return { ok: false, reason: "invalid_pdf" };
  }
  const actualPdfSha256 = sha256HexBytes(args.pdfBytes);
  if (
    args.expected.pdfSha256 !== undefined &&
    args.expected.pdfSha256.toLowerCase() !== actualPdfSha256
  ) {
    return { ok: false, reason: "pdf_sha256_mismatch" };
  }
  const verified = verifyCompanionPdfProvenance(args.manifest, {
    ...args.expected,
    pdfSha256: actualPdfSha256,
  });
  if (!verified.ok) {
    return verified;
  }
  return {
    ok: true,
    provenance: {
      ...args.manifest!,
      pdfSha256: actualPdfSha256,
    },
  };
};

const companionPdfPaths = (
  previewsDir: string,
  studioRoot: string,
  fileId: string,
  versionNumber: number,
  allowNonExistent: boolean,
): { readonly pdfPath: string; readonly manifestPath: string } | null => {
  if (!isSafeIdSegment(fileId) || !Number.isSafeInteger(versionNumber) || versionNumber < 1) {
    return null;
  }
  try {
    const base = `${fileId}-v${versionNumber}-companion`;
    const pdfPath = assertContainedPath(previewsDir, `${base}.pdf`, {
      allowNonExistent,
      rejectSymlinks: true,
    });
    const manifestPath = assertContainedPath(previewsDir, `${base}.json`, {
      allowNonExistent,
      rejectSymlinks: true,
    });
    assertContainedPath(studioRoot, pdfPath, { allowNonExistent, rejectSymlinks: true });
    assertContainedPath(studioRoot, manifestPath, { allowNonExistent, rejectSymlinks: true });
    return { pdfPath, manifestPath };
  } catch {
    return null;
  }
};

const writeAtomicFileInDirAsync = async (
  dir: string,
  studioRoot: string,
  targetPath: string,
  bytes: Uint8Array,
): Promise<void> => {
  const tmpPath = assertContainedPath(dir, `.companion-tmp-${randomUUID()}`, {
    allowNonExistent: true,
    rejectSymlinks: true,
  });
  assertContainedPath(studioRoot, tmpPath, { allowNonExistent: true, rejectSymlinks: true });
  const openFlags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(tmpPath, openFlags, 0o600);
  let closed = false;
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
      if (bytesWritten <= 0) {
        throw new Error("Short write while caching companion PDF.");
      }
      offset += bytesWritten;
    }
    await handle.sync();
    await handle.close();
    closed = true;

    const existing = lstatIfExists(targetPath);
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error("Refusing to replace non-regular companion file.");
    }
    await rename(tmpPath, targetPath);
  } catch (error) {
    if (!closed) {
      await handle.close().catch(() => undefined);
    }
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

/**
 * Atomically caches a companion PDF and its cryptographic provenance manifest
 * inside `<scopeDir>/previews/`.
 */
export const writeVerifiedCompanionPdfAsync = async (args: {
  readonly previewsDir: string;
  readonly studioRoot: string;
  readonly provenance: StudioCompanionPdfProvenance;
  readonly pdfBytes: Uint8Array;
}): Promise<StudioCompanionPdfProvenance> => {
  if (!isValidPdfBytes(args.pdfBytes) || args.pdfBytes.byteLength > studioMaxCompanionPdfBytes) {
    throw new Error("Refusing to cache invalid or oversized companion PDF bytes.");
  }
  const paths = companionPdfPaths(
    args.previewsDir,
    args.studioRoot,
    args.provenance.sourceFileId,
    args.provenance.sourceVersionNumber,
    true,
  );
  if (paths === null) {
    throw new Error("Invalid companion PDF cache coordinates.");
  }
  const pdfSha256 = sha256HexBytes(args.pdfBytes);
  const manifest: StudioCompanionPdfProvenance = {
    schemaVersion: studioCompanionPdfProvenanceVersion,
    sourceFileId: args.provenance.sourceFileId,
    sourceVersionId: args.provenance.sourceVersionId,
    sourceVersionNumber: args.provenance.sourceVersionNumber,
    sourceSha256: args.provenance.sourceSha256.toLowerCase(),
    pdfSha256,
  };
  await writeAtomicFileInDirAsync(args.previewsDir, args.studioRoot, paths.pdfPath, args.pdfBytes);
  await writeAtomicFileInDirAsync(
    args.previewsDir,
    args.studioRoot,
    paths.manifestPath,
    Buffer.from(JSON.stringify(manifest), "utf8"),
  );
  return manifest;
};

const parseProvenanceManifestJson = (raw: unknown): StudioCompanionPdfProvenance | null => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const schemaVersion: unknown = Reflect.get(raw, "schemaVersion");
  const sourceFileId: unknown = Reflect.get(raw, "sourceFileId");
  const sourceVersionId: unknown = Reflect.get(raw, "sourceVersionId");
  const sourceVersionNumber: unknown = Reflect.get(raw, "sourceVersionNumber");
  const sourceSha256: unknown = Reflect.get(raw, "sourceSha256");
  const pdfSha256: unknown = Reflect.get(raw, "pdfSha256");
  if (
    schemaVersion !== 1 ||
    typeof sourceFileId !== "string" ||
    typeof sourceVersionId !== "string" ||
    typeof sourceVersionNumber !== "number" ||
    !Number.isSafeInteger(sourceVersionNumber) ||
    typeof sourceSha256 !== "string" ||
    typeof pdfSha256 !== "string"
  ) {
    return null;
  }
  return {
    schemaVersion: studioCompanionPdfProvenanceVersion,
    sourceFileId,
    sourceVersionId,
    sourceVersionNumber,
    sourceSha256,
    pdfSha256,
  };
};

/**
 * Reads a cached companion PDF from `<scopeDir>/previews/` ONLY if its sidecar
 * manifest and PDF SHA-256 strictly match the expected version provenance.
 */
export const readVerifiedCompanionPdfAsync = async (args: {
  readonly previewsDir: string;
  readonly studioRoot: string;
  readonly expected: StudioCompanionPdfProvenance;
}): Promise<CompanionPdfReadResult> => {
  const paths = companionPdfPaths(
    args.previewsDir,
    args.studioRoot,
    args.expected.sourceFileId,
    args.expected.sourceVersionNumber,
    false,
  );
  if (paths === null) {
    return { ok: false, reason: "missing_file" };
  }

  const manifestRead = await readFileBytesNoFollowAsync(
    paths.manifestPath,
    studioMaxCompanionManifestBytes,
    args.studioRoot,
  );
  if (!manifestRead.ok) {
    return { ok: false, reason: "missing_file" };
  }

  let parsedManifest: StudioCompanionPdfProvenance | null = null;
  try {
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(manifestRead.bytes),
    );
    parsedManifest = parseProvenanceManifestJson(json);
  } catch {
    return { ok: false, reason: "invalid_manifest" };
  }
  if (parsedManifest === null) {
    return { ok: false, reason: "invalid_manifest" };
  }

  const pdfRead = await readFileBytesNoFollowAsync(
    paths.pdfPath,
    studioMaxCompanionPdfBytes,
    args.studioRoot,
  );
  if (!pdfRead.ok) {
    return { ok: false, reason: "missing_file" };
  }

  const verified = verifyCompanionPdfManifestAndBytes({
    manifest: parsedManifest,
    pdfBytes: pdfRead.bytes,
    expected: args.expected,
  });
  if (!verified.ok) {
    return verified;
  }

  return {
    ok: true,
    bytes: pdfRead.bytes,
    provenance: verified.provenance,
  };
};
