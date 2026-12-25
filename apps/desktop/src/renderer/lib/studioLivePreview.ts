import { extractStudioBoardBodyFromEnvelope } from "@zeke/shared/studioBoards";
import { extractStudioDocBodyFromEnvelope } from "@zeke/shared/studioDocs";
import { extractSheetsWorkbookFromEnvelope } from "@zeke/shared/studioSheets";
import {
  collectEnvelopeAndDeckCharts,
  extractSlidesDeckFromEnvelope,
} from "@zeke/shared/studioSlides";
import type {
  StudioDocumentPatchResult,
  StudioLibraryFilePreviewPayload,
} from "../../studioIpc.ts";
import { isStudioMarkdownFile } from "../../studioPublishKinds.ts";

/**
 * The open live preview of an editable Studio document stays in place when the
 * document changes: a newer version is read silently, and our own save updates
 * the preview from the saved document, so an editor showing it never reloads.
 */

/**
 * Editable documents, and Markdown files, whose live preview updates in place:
 * an agent saving the file must not close a publish dialog open over it.
 */
export const refreshesLivePreviewInPlace = (payload: StudioLibraryFilePreviewPayload): boolean =>
  payload.kind === "sheets" ||
  payload.kind === "slides" ||
  payload.kind === "doc" ||
  payload.kind === "whiteboard" ||
  isStudioMarkdownFile(payload);

/** The live preview after our own save, or `null` when the saved document cannot show in it. */
export const livePreviewPayloadAfterPatch = (
  current: StudioLibraryFilePreviewPayload,
  saved: StudioDocumentPatchResult,
): StudioLibraryFilePreviewPayload | null => {
  const { file, version, document } = saved;
  const shared = {
    fileId: file.fileId,
    versionId: version.versionId,
    versionNumber: version.versionNumber,
    isLatest: true,
    displayName: file.displayName,
    relativePath: file.relativePath,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    bytes: new TextEncoder().encode(JSON.stringify(document)),
    file,
    version,
  };
  if (current.kind === "sheets") {
    const workbook = extractSheetsWorkbookFromEnvelope(document);
    return workbook === null
      ? null
      : { kind: "sheets", ...shared, workbook, charts: document.charts };
  }
  if (current.kind === "slides") {
    const deck = extractSlidesDeckFromEnvelope(document);
    // The resolved images carry over; a picture our own save declares is
    // shown by the slides session that took it. A companion PDF belonged to
    // the previous version and is dropped.
    return deck === null
      ? null
      : {
          kind: "slides",
          ...shared,
          deck,
          charts: collectEnvelopeAndDeckCharts(document, deck),
          assets: document.assets,
          resolvedAssets: current.resolvedAssets,
        };
  }
  if (current.kind === "doc") {
    // As for a deck: the images already read carry over, and one our own
    // save declares is drawn by the open editor that took it.
    const body = extractStudioDocBodyFromEnvelope(document);
    return body === null
      ? null
      : {
          kind: "doc",
          ...shared,
          title: document.title,
          body,
          assets: document.assets,
          resolvedAssets: current.resolvedAssets,
        };
  }
  if (current.kind === "whiteboard") {
    const body = extractStudioBoardBodyFromEnvelope(document);
    return body === null
      ? null
      : { kind: "whiteboard", ...shared, title: document.title, body, assets: document.assets };
  }
  return null;
};
