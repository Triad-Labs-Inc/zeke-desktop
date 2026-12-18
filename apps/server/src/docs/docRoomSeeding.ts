import { decodeYDocFromUpdate } from "@zeke/doc-format";
import type { DocKind } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type * as Y from "yjs";
import { docKindFormatOf } from "./docKindFormats.ts";
import type { DocRoomStorage } from "./docRoomStorage.ts";

/**
 * What the Worker asks a brand-new doc's room to start from: the state of
 * a kept version or a create's seed, comment marks already taken off.
 */
export interface DocSeedRequest {
  readonly workspaceId: string;
  readonly docId: string;
  readonly formatVersion: number;
  /** The doc's whole state as one Yjs update. */
  readonly update: Uint8Array;
  readonly kind: DocKind;
}

/**
 * Gives an empty room its first state. It only ever fills an empty room:
 * `false`, with nothing stored, for a room that already holds a doc (any
 * meta or any update row, this doc's own included), or an update that is
 * empty, larger than `docMaxEncodedBytes`, not one its kind reads, or one
 * a fresh Y.Doc cannot apply. The
 * update is stored as an edit, so the new doc's readable copy is
 * projected for search. The room takes the seed's kind.
 */
export const seedEmptyRoom = (storage: DocRoomStorage, seed: DocSeedRequest, now: number) => {
  if (storage.readMeta() !== undefined || storage.totals().rows > 0) {
    return false;
  }
  if (seed.update.byteLength === 0 || seed.update.byteLength > docMaxEncodedBytes) {
    return false;
  }
  const read = docKindFormatOf(seed.kind).inspectUpdate(seed.update);
  if (read === null || read.empty) {
    return false;
  }
  let ydoc: Y.Doc | undefined;
  try {
    ydoc = decodeYDocFromUpdate(seed.update);
  } catch {
    return false;
  } finally {
    ydoc?.destroy();
  }
  storage.writeMeta({
    workspaceId: seed.workspaceId,
    docId: seed.docId,
    formatVersion: Math.max(seed.formatVersion, read.requiredFormatVersion),
    updatedAt: now,
    kind: seed.kind,
  });
  if (storage.append(seed.update, now, { edit: true }).kind !== "stored") {
    storage.destroy();
    return false;
  }
  return true;
};
