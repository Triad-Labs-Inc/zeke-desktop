import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { extractSheetsWorkbookFromEnvelope } from "@zeke/shared/studioSheets";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { type StudioPublishKind, studioPublishKindOf } from "../../studioPublishKinds.ts";

/**
 * A Studio document's seed for a Space: the one place that decides what of
 * a local document leaves this computer when it is published.
 *
 * Each kind's builder reads only the parts its Space kind stores and writes
 * them with that kind's Yjs converter, which never stores what is worked out
 * locally. A workbook sends its sheets, cell inputs, formats, named ranges
 * and chart bindings (`workbookToYjsUpdate`); never its calculated values,
 * formatted text, chart specs, IronCalc snapshot or evaluation summary,
 * never the envelope's id, title or metadata (which can name the file it
 * was imported from), and nothing of the library, chats or history around
 * it. Its size is checked here, before anything is sent.
 */

export type StudioPublishSeed =
  | {
      readonly ok: true;
      readonly kind: StudioPublishKind;
      readonly update: Uint8Array;
      readonly formatVersion: number;
    }
  | { readonly ok: false; readonly reason: "not-publishable" | "too-large" };

type SeedBuilder = (envelope: StudioDocumentEnvelope) => Uint8Array | null;

const seedBuilders: Partial<Record<StudioPublishKind["docKind"], SeedBuilder>> = {
  sheets: (envelope) => {
    const workbook = extractSheetsWorkbookFromEnvelope(envelope);
    return workbook === null ? null : workbookToYjsUpdate(workbook);
  },
};

/** The seed of `envelope` for its Space kind, or why it cannot be published. */
export const buildStudioPublishSeed = (envelope: StudioDocumentEnvelope): StudioPublishSeed => {
  const kind = studioPublishKindOf(envelope.kind);
  const build = kind === undefined ? undefined : seedBuilders[kind.docKind];
  if (kind === undefined || build === undefined) {
    return { ok: false, reason: "not-publishable" };
  }
  const update = build(envelope);
  if (update === null) {
    return { ok: false, reason: "not-publishable" };
  }
  if (update.byteLength > docMaxEncodedBytes) {
    return { ok: false, reason: "too-large" };
  }
  return { ok: true, kind, update, formatVersion: newestDocFormatVersionOf(kind.docKind) };
};
