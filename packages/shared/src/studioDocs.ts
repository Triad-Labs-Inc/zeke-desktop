import { docStartFormatVersion, newestDocFormatVersionOf } from "./docRules.ts";
import type { StudioDocumentEnvelope } from "./studioDocumentContracts.ts";

/**
 * The body of a Studio prose doc (`.doc.json`): the doc's whole Yjs state
 * (`Y.encodeStateAsUpdate`) in base64, and the stored format it is read
 * with, as a Space doc's seed carries them. Its images are named in the
 * state by `imageId`, each one of the envelope's `assets` (a library file
 * of this workspace), never by bytes or an address.
 *
 * Pure and Effect-free so the window, preload and Main share one shape;
 * Main decodes and checks the state itself.
 */

export const studioDocExtension = ".doc.json";

export interface StudioDocBody {
  /** The whole Yjs state, in standard base64. */
  readonly snapshot: string;
  /** The stored doc format the state is read with (`docRules.ts`). */
  readonly formatVersion: number;
}

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Whether `version` is a stored prose doc format this app reads. */
export const isStudioDocFormatVersion = (version: unknown): version is number =>
  typeof version === "number" &&
  Number.isInteger(version) &&
  version >= docStartFormatVersion &&
  version <= newestDocFormatVersionOf("doc");

/**
 * `body` as a doc body: exactly `snapshot` (non-empty standard base64) and
 * `formatVersion` (a format this app reads), or `null`.
 */
export const studioDocBodyOf = (body: unknown): StudioDocBody | null => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes("snapshot") || !keys.includes("formatVersion")) {
    return null;
  }
  const snapshot: unknown = Reflect.get(body, "snapshot");
  const formatVersion: unknown = Reflect.get(body, "formatVersion");
  if (
    typeof snapshot !== "string" ||
    snapshot.length === 0 ||
    !base64Pattern.test(snapshot) ||
    !isStudioDocFormatVersion(formatVersion)
  ) {
    return null;
  }
  return { snapshot, formatVersion };
};

/** The doc body of `envelope`, or `null` when it is not a prose doc with a well-formed body. */
export const extractStudioDocBodyFromEnvelope = (
  envelope: Pick<StudioDocumentEnvelope, "kind" | "body">,
): StudioDocBody | null => (envelope.kind === "doc" ? studioDocBodyOf(envelope.body) : null);

/** Whether `filePath` names a Studio prose doc. */
export const isStudioDocPath = (filePath: string): boolean =>
  filePath.toLowerCase().endsWith(studioDocExtension);
