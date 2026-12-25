import { docStartFormatVersion, newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { inspectYjsUpdateFormat } from "@zeke/doc-format";
import { Effect } from "effect";
import type { StudioDocumentFailureCode, StudioDocumentOpFailureWire } from "@zeke/shared";
import { docNotDownloaded } from "../../docFileIpc.ts";
import { downloadNameOf } from "../../downloadFormats.ts";
import { docMimeTypes, writeDocFile } from "../docFiles/docFile.ts";
import { checkDocImage } from "./studioDocImages.ts";
import { resolveDeclaredLibraryImages } from "./studioLibraryImages.ts";
import type { HtmlPdfPrinter } from "./studioSlidesPdfExport.ts";
import type { StudioDocumentKindHandler } from "./studioDocumentValidation.ts";
import {
  emptyPrivateDocUpdate,
  normalizePrivateDocUpdate,
  type PrivateDocReading,
  readPrivateDocSnapshot,
} from "./studioDocYjs.ts";

/**
 * Main-process `StudioDocumentKindHandler` for private prose docs
 * (`.doc.json`, body `{ snapshot, formatVersion }`: `studioDocs.ts`).
 *
 * - A new doc without a body starts as one empty paragraph, a state the
 *   editor opens and a Space takes as a seed.
 * - Every save takes comment marks and link previews off the state
 *   (`normalizePrivateDocUpdate`) and stores the format it needs at least.
 * - Each image block names one of the envelope's declared `assets` by its
 *   `imageId`; `shownAssetIds` reports them, so every library file behind
 *   one is authorized in this scope and a gone, unshown one is dropped
 *   (`validateAndAuthorize`), as for a deck's pictures.
 *
 * Agents never create or patch a doc (`studioAgentDocumentKinds`).
 */

// The registry (`studioDocumentValidation.ts`) builds this handler, so it
// imports only types from there.
const failDocOp = (
  error: StudioDocumentFailureCode,
  message: string,
): StudioDocumentOpFailureWire => ({ ok: false, error, message });

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** The doc's envelope with its body as a private doc stores it; unchanged when the body does not read. */
const normalizeDocEnvelope = (document: StudioDocumentEnvelope): StudioDocumentEnvelope => {
  if (document.body === undefined) {
    return {
      ...document,
      body: { snapshot: toBase64(emptyPrivateDocUpdate()), formatVersion: docStartFormatVersion },
    };
  }
  const body = studioDocBodyOf(document.body);
  if (body === null) {
    return document;
  }
  const update = new Uint8Array(Buffer.from(body.snapshot, "base64"));
  if (update.byteLength > docMaxEncodedBytes) {
    return document;
  }
  let normalized: Uint8Array;
  try {
    normalized = normalizePrivateDocUpdate(update);
  } catch {
    // Bytes Yjs cannot apply: `validateEnvelope` refuses them.
    return document;
  }
  const required = inspectYjsUpdateFormat(normalized)?.requiredFormatVersion;
  const formatVersion = Math.min(
    newestDocFormatVersionOf("doc"),
    Math.max(body.formatVersion, required ?? docStartFormatVersion),
  );
  return {
    ...document,
    body: {
      snapshot: normalized === update ? body.snapshot : toBase64(normalized),
      formatVersion,
    },
  };
};

/** The most bytes of pictures one file is made with; the ones past it are said to be missing. */
const exportImagesMaxBytes = 128 * 1024 * 1024;

export const makeStudioDocHandler = (
  options: { readonly pdfPrinter?: HtmlPdfPrinter } = {},
): StudioDocumentKindHandler => {
  // A save reads the same state for its shown images and then to validate
  // it; validating is its last read, so the reading (a whole decoded state)
  // is let go there rather than held until the next save.
  let lastRead: { readonly snapshot: string; readonly reading: PrivateDocReading | null } | null =
    null;
  const readSnapshot = (snapshot: string): PrivateDocReading | null => {
    if (lastRead?.snapshot !== snapshot) {
      lastRead = { snapshot, reading: readPrivateDocSnapshot(snapshot) };
    }
    return lastRead.reading;
  };

  return {
    kind: "doc",

    prepareEnvelope: ({ document }) =>
      Effect.sync(() => ({ ok: true as const, document: normalizeDocEnvelope(document) })),

    prepareExport: ({ scope, document, file, version, format, store, directories }) => {
      const body = studioDocBodyOf(document.body);
      if (body === null || (format !== "docx" && format !== "pdf" && format !== "md")) {
        return Effect.undefined;
      }
      const readImages = (imageIds: ReadonlySet<string>) =>
        resolveDeclaredLibraryImages({
          store,
          directories,
          scope,
          envelope: document,
          referencedAssetIds: imageIds,
          include: "used",
          budget: {
            perAssetBytes: docImageMaxBytes,
            totalBytes: exportImagesMaxBytes,
            unusedBytes: 0,
          },
          mimeTypeOf: (bytes) => checkDocImage(bytes)?.mimeType ?? null,
        }).pipe(
          Effect.map(
            (images) =>
              new Map(
                Object.entries(images).map(([imageId, { dataUrl }]) => [
                  imageId,
                  new Uint8Array(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64")),
                ]),
              ),
          ),
        );
      return Effect.succeed(() =>
        writeDocFile({
          update: new Uint8Array(Buffer.from(body.snapshot, "base64")),
          title: document.title,
          format,
          readImages,
          printer: options.pdfPrinter,
        }).pipe(
          Effect.map(({ bytes, warnings }) => ({
            ok: true as const,
            data: {
              fileId: file.fileId,
              versionId: version.versionId,
              versionNumber: version.versionNumber,
              format,
              mimeType: docMimeTypes[format],
              fileName: downloadNameOf(document.title, format),
              encoding: "base64" as const,
              contentBase64: toBase64(bytes),
              byteLength: bytes.byteLength,
              ...(warnings.length > 0 ? { warnings } : {}),
            },
          })),
          Effect.catch(({ why }) =>
            Effect.logWarning(`A private doc was not downloaded: ${why}`).pipe(
              Effect.as(failDocOp("storage_error", docNotDownloaded)),
            ),
          ),
        ),
      );
    },

    applyKindPatch: ({ next }) =>
      Effect.sync(() => ({ ok: true as const, document: normalizeDocEnvelope(next) })),

    shownAssetIds: (document) => {
      const body = studioDocBodyOf(document.body);
      const reading = body === null ? null : readSnapshot(body.snapshot);
      return new Set(reading?.imageIds ?? []);
    },

    validateEnvelope: (document) => {
      if (document.elements.length > 0 || document.charts.length > 0) {
        return failDocOp("invalid_payload", "A doc keeps its content in its body only.");
      }
      const body = studioDocBodyOf(document.body);
      if (body === null) {
        return failDocOp(
          "invalid_payload",
          "A doc's body must be { snapshot, formatVersion }: its Yjs state in base64 and a format this app reads.",
        );
      }
      if (Math.floor((body.snapshot.length * 3) / 4) > docMaxEncodedBytes + 2) {
        return failDocOp(
          "limit_exceeded",
          `A doc's saved state cannot be over ${docMaxEncodedBytes / 1_000_000} MB.`,
        );
      }
      const reading = readSnapshot(body.snapshot);
      lastRead = null;
      if (reading === null) {
        return failDocOp("invalid_payload", "The doc's state could not be read.");
      }
      if (reading.hasCommentMarks || reading.hasLinkPreviews) {
        return failDocOp(
          "invalid_payload",
          "A private doc cannot hold comment marks or link previews.",
        );
      }
      if (body.formatVersion < reading.requiredFormatVersion) {
        return failDocOp("invalid_payload", "The doc's format version is too low for its content.");
      }
      const declared = new Set(document.assets.map((asset) => asset.assetId));
      const undeclared = reading.imageIds.find((imageId) => !declared.has(imageId));
      if (undeclared !== undefined) {
        return failDocOp(
          "unauthorized_asset",
          "An image in the doc is not one of its declared assets.",
        );
      }
      return { ok: true as const };
    },
  };
};
