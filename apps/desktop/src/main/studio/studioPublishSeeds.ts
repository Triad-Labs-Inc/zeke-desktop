import { workbookFromYjsUpdate, workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { extractSheetsWorkbookFromEnvelope } from "@zeke/shared/studioSheets";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { createHash } from "node:crypto";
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
      /**
       * SHA-256 hex of what `update` holds, the same for the same content
       * however often it is built: the update's own bytes are not, as each
       * build writes under a new Yjs client id.
       */
      readonly sha256: string;
    }
  | { readonly ok: false; readonly reason: "not-publishable" | "too-large" };

interface SeedBuilder {
  readonly build: (envelope: StudioDocumentEnvelope) => Uint8Array | null;
  /** What a seed holds, as the Space reads it, in a form that is the same for the same content. */
  readonly contentOf: (update: Uint8Array) => string;
}

const seedBuilders: Partial<Record<StudioPublishKind["docKind"], SeedBuilder>> = {
  sheets: {
    build: (envelope) => {
      const workbook = extractSheetsWorkbookFromEnvelope(envelope);
      return workbook === null ? null : workbookToYjsUpdate(workbook);
    },
    contentOf: (update) => JSON.stringify(workbookFromYjsUpdate(update)),
  },
};

/** The seed of `envelope` for its Space kind, or why it cannot be published. */
export const buildStudioPublishSeed = (envelope: StudioDocumentEnvelope): StudioPublishSeed => {
  const kind = studioPublishKindOf(envelope.kind);
  const builder = kind === undefined ? undefined : seedBuilders[kind.docKind];
  if (kind === undefined || builder === undefined) {
    return { ok: false, reason: "not-publishable" };
  }
  const update = builder.build(envelope);
  if (update === null) {
    return { ok: false, reason: "not-publishable" };
  }
  if (update.byteLength > docMaxEncodedBytes) {
    return { ok: false, reason: "too-large" };
  }
  return {
    ok: true,
    kind,
    update,
    formatVersion: newestDocFormatVersionOf(kind.docKind),
    sha256: createHash("sha256").update(builder.contentOf(update)).digest("hex"),
  };
};
