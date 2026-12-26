import type { StudioDocumentOpFailureWire } from "@zeke/shared";
import { studioBoardAssetIds } from "@zeke/shared/studioBoards";
import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import {
  checkStudioBoardBody,
  emptyStudioBoardBody,
  type StudioBoardCheck,
  stringifyStudioBoardFile,
} from "@zeke/doc-format/whiteboardFile";
import { Effect } from "effect";
import {
  makeBoardDownload,
  makeBoardPreview,
  type StudioBoardPreviewRenderer,
} from "./studioBoardPreview.ts";
import { createElectronSlidesPdfPrinter, type HtmlPdfPrinter } from "./studioSlidesPdfExport.ts";
import type { StudioDocumentKindHandler } from "./studioDocumentValidation.ts";

/**
 * Main-process `StudioDocumentKindHandler` for private whiteboards
 * (`.board.json`, `studioBoards.ts`). A save keeps the board's items sorted
 * and declares only the pictures something on it shows: the window declares
 * one again when an undo brings it back.
 * An agent's operations are applied before this sees the board (`studioBoardAgents.ts`).
 */

// The registry (`studioDocumentValidation.ts`) builds this handler, so it
// imports only types from there.

/**
 * Boards that passed, by their body. One save reads the same board several
 * times over, and checking ten thousand items takes tens of milliseconds
 * of the main process.
 */
const passed = new WeakMap<object, Extract<StudioBoardCheck, { ok: true }>>();

const checkBoard = ({ body, assets }: StudioDocumentEnvelope): StudioBoardCheck => {
  const declared = new Set(assets.map((asset) => asset.assetId));
  const known = body === undefined ? undefined : passed.get(body);
  if (known !== undefined && [...studioBoardAssetIds(known.body)].every((id) => declared.has(id))) {
    return known;
  }
  const checked = checkStudioBoardBody(body, declared);
  if (checked.ok) {
    passed.set(checked.body, checked);
    if (body !== undefined) passed.set(body, checked);
  }
  return checked;
};

/** The envelope as a whiteboard is stored; unchanged when its body does not read, which is then refused. */
const normalizeBoardEnvelope = (document: StudioDocumentEnvelope): StudioDocumentEnvelope => {
  const { body = emptyStudioBoardBody } = document;
  const checked = checkBoard({ ...document, body });
  if (!checked.ok) return document;
  const shown = studioBoardAssetIds(checked.body);
  return {
    ...document,
    body: checked.body,
    assets: document.assets
      .filter((asset) => shown.has(asset.assetId))
      .toSorted((a, b) => (a.assetId < b.assetId ? -1 : 1)),
  };
};

export const makeStudioBoardHandler = (
  options: {
    readonly previewRenderer?: StudioBoardPreviewRenderer;
    readonly pdfPrinter?: HtmlPdfPrinter;
  } = {},
): StudioDocumentKindHandler => ({
  kind: "whiteboard",

  preparePreview: makeBoardPreview(options.previewRenderer),

  prepareExport: makeBoardDownload(
    options.previewRenderer,
    options.pdfPrinter ?? createElectronSlidesPdfPrinter(),
  ),

  prepareEnvelope: ({ document }) =>
    Effect.sync(() => ({ ok: true as const, document: normalizeBoardEnvelope(document) })),

  applyKindPatch: ({ next }) =>
    Effect.sync(() => ({ ok: true as const, document: normalizeBoardEnvelope(next) })),

  shownAssetIds: (document) => {
    const checked = checkBoard(document);
    return checked.ok ? studioBoardAssetIds(checked.body) : new Set();
  },

  validateEnvelope: (document): { readonly ok: true } | StudioDocumentOpFailureWire => {
    if (document.elements.length > 0 || document.charts.length > 0) {
      return {
        ok: false,
        error: "invalid_payload",
        message: "A whiteboard keeps its content in its body only.",
      };
    }
    const checked = checkBoard(document);
    return checked.ok
      ? { ok: true }
      : { ok: false, error: checked.problem.code, message: checked.problem.message };
  },

  serialize: stringifyStudioBoardFile,
});
