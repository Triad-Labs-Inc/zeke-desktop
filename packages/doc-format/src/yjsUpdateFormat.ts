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
