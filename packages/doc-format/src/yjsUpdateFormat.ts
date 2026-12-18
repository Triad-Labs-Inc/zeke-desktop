import { docStartFormatVersion } from "@zeke/shared/docRules";
import * as Y from "yjs";

/** What a raw Yjs update needs: whether it is empty, and the lowest stored format that reads it. */
export interface YjsUpdateFormat {
  readonly empty: boolean;
  readonly requiredFormatVersion: number;
}

/**
 * Inspects a raw Yjs update in one `Y.decodeUpdate` pass, without building
 * a `Y.Doc`. `versionOfItem` gives the stored format each item it holds
 * needs, or `null` to refuse the whole update. `null` when the bytes are
 * not a Yjs update or an item is refused, else whether it is empty and the
 * highest format any item needs (at least `docStartFormatVersion`).
 */
export const inspectYjsUpdate = (
  update: Uint8Array,
  versionOfItem: (item: Y.Item) => number | null,
): YjsUpdateFormat | null => {
  try {
    const decoded = Y.decodeUpdate(update);
    let requiredFormatVersion: number = docStartFormatVersion;
    for (const struct of decoded.structs) {
      if (struct instanceof Y.Item) {
        const needed = versionOfItem(struct);
        if (needed === null) {
          return null;
        }
        requiredFormatVersion = Math.max(requiredFormatVersion, needed);
      }
    }
    return {
      empty: decoded.structs.length === 0 && decoded.ds.clients.size === 0,
      requiredFormatVersion,
    };
  } catch {
    return null;
  }
};

/**
 * The entry of a kind's meta map that a format `version` newer than the
 * first sets to `true`. Each version has its own key and none is ever
 * overwritten: a raw update that overwrites an entry does not name the
 * entry's key ({@link inspectFormatMarkedYjsUpdate} reads updates raw).
 */
export const formatVersionMarkerKey = (version: number): string => `formatVersion.${version}`;

const formatVersionKeyPrefix = "formatVersion";
const formatVersionKeyPattern = /^formatVersion\.([1-9][0-9]{0,8})$/;

/**
 * Inspects a raw Yjs update of a kind whose format newer than the first
 * announces itself by setting `formatVersion.<n>` to `true` in the root
 * map `metaName` ({@link formatVersionMarkerKey}), so an app that knows an
 * older one turns read-only before it gets the update; the highest `<n>`
 * wins. An update that sets any `formatVersion` entry but to a version up
 * to `newestVersion` is refused: one that named a version far in the
 * future would turn the document read-only for good.
 */
export const inspectFormatMarkedYjsUpdate = (
  update: Uint8Array,
  metaName: string,
  newestVersion: number,
): YjsUpdateFormat | null =>
  inspectYjsUpdate(update, (item) => {
    // A decoded update names a root parent by its name, which Yjs types as a type.
    const parent: unknown = item.parent;
    const key = item.parentSub;
    if (
      parent !== metaName ||
      key === null ||
      !key.startsWith(formatVersionKeyPrefix) ||
      item.content instanceof Y.ContentDeleted
    ) {
      return docStartFormatVersion;
    }
    const version = Number(formatVersionKeyPattern.exec(key)?.[1] ?? Number.NaN);
    const values = item.content instanceof Y.ContentAny ? item.content.getContent() : [];
    return values.length === 1 && values[0] === true && version <= newestVersion ? version : null;
  });
