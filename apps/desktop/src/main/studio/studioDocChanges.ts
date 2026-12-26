import { docUpdateReadingAs } from "@zeke/doc-format/docMerge";
import type { StudioDocChanges } from "@zeke/doc-format/studioDocAgents";
import type {
  StudioDocumentAssetRef,
  StudioDocumentEnvelope,
  StudioDocumentOpFailureWire,
  StudioDocumentPatchOp,
} from "@zeke/shared";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { extractStudioDocBodyFromEnvelope, studioDocBodyOf } from "@zeke/shared/studioDocs";
import type { StudioDocUndone } from "../../studioIpc.ts";
import { mergePrivateDocUpdate, readPrivateDocSnapshot } from "./studioDocYjs.ts";
import { applyDocumentPatchOps, failDocOp } from "./studioDocumentValidation.ts";

/**
 * What a change of a private prose doc makes of it. `changeDoc`
 * (`studioDocumentOps.ts`) calls it on the doc as the file holds it at that
 * moment, while no other save can come between, and merges what it answers.
 */

export interface StudioDocNow {
  readonly document: StudioDocumentEnvelope;
  /** The doc's whole Yjs state. */
  readonly update: Uint8Array;
}

export type StudioDocChanged =
  | {
      readonly ok: true;
      /**
       * The doc's state with the change: made from `StudioDocNow.update`, or an
       * editor's whole state that has not seen the latest saves.
       */
      readonly update: Uint8Array;
      /** Left out, both stay as they are. */
      readonly title?: string;
      readonly assets?: ReadonlyArray<StudioDocumentAssetRef>;
      /** Of an agent's call: what it changed, block by block, for the version it is saved as. */
      readonly changes?: StudioDocChanges;
      /** Of an Undo: the run whose changes it takes back, and what came of it. */
      readonly undone?: { readonly runId: string; readonly undone: StudioDocUndone };
    }
  | StudioDocumentOpFailureWire;

/** Must have no other effect: it runs again when the file changed on disk meanwhile. */
export type StudioDocChange = (now: StudioDocNow) => StudioDocChanged;

const isSavedBeside = (op: StudioDocumentPatchOp) =>
  op.op === "set_title" || op.op === "upsert_asset";

/**
 * A save of the open editor: its whole state, with the title and the pictures
 * it adds. Two editors' saves held for one workspace come as one, in order.
 */
export const docEditsSaved =
  (ops: ReadonlyArray<StudioDocumentPatchOp>): StudioDocChange =>
  ({ document }) => {
    const bodies = ops
      .filter((op) => !isSavedBeside(op))
      .map((op) => (op.op === "merge_body" ? studioDocBodyOf(op.body) : null));
    let update: Uint8Array | null = null;
    for (const body of bodies) {
      const edits = body === null ? null : new Uint8Array(Buffer.from(body.snapshot, "base64"));
      if (edits !== null && edits.byteLength > docMaxEncodedBytes) {
        return failDocOp(
          "limit_exceeded",
          `A doc's saved state cannot be over ${docMaxEncodedBytes / 1_000_000} MB.`,
        );
      }
      const merged: Uint8Array | null =
        edits === null || update === null ? edits : mergePrivateDocUpdate(update, edits);
      if (merged === null) {
        return failDocOp(
          "invalid_payload",
          "A doc's edits are merge_body with { snapshot, formatVersion }, beside set_title and upsert_asset.",
        );
      }
      update = merged;
    }
    if (update === null) {
      return failDocOp("invalid_payload", "A doc's edits need a merge_body.");
    }
    const beside = ops.filter(isSavedBeside);
    const applied =
      beside.length === 0
        ? { ok: true as const, document }
        : applyDocumentPatchOps(document, beside);
    return applied.ok
      ? { ok: true, update, title: applied.document.title, assets: applied.document.assets }
      : applied;
  };

/**
 * The doc as `earlier` was, as an edit on top of what it is now. All that was
 * saved since gives way; an open editor that has not saved yet merges it and
 * keeps its unsaved words. Its pictures are the files they were then, whatever
 * their ids name now; those added since stay declared, as that editor may show
 * one it has not saved yet.
 */
export const docReadingAs =
  (earlier: StudioDocumentEnvelope): StudioDocChange =>
  ({ document, update }) => {
    const body = extractStudioDocBodyFromEnvelope(earlier);
    const reading = body === null ? null : readPrivateDocSnapshot(body.snapshot);
    if (reading === null) {
      return failDocOp("storage_error", "That point in this file's history does not read.");
    }
    const shown = new Map(
      earlier.assets
        .filter(({ assetId }) => reading.imageIds.includes(assetId))
        .map((asset) => [asset.assetId, asset]),
    );
    const declared = new Set(document.assets.map((asset) => asset.assetId));
    try {
      return {
        ok: true,
        update: docUpdateReadingAs(update, reading.update),
        title: earlier.title,
        assets: [
          ...document.assets.map((asset) => shown.get(asset.assetId) ?? asset),
          ...[...shown.values()].filter(({ assetId }) => !declared.has(assetId)),
        ],
      };
    } catch {
      return failDocOp("invalid_payload", "This doc could not be read.");
    }
  };
