import * as Y from "yjs";

/** How {@link stripRootFromYjsUpdate} handles a root: copied as a map or an array, or left out. */
export type YjsRootKind = "map" | "array" | "strip";

/** A copy of `value` to put in another document: a Yjs type cloned, any other value as it is. */
const copyOf = (value: unknown): unknown =>
  value instanceof Y.AbstractType ? value.clone() : value;

/**
 * A document's whole state without its root map `stripped` (its comment
 * anchors), for a copy.
 *
 * Deleting a Y.Map entry still leaves its key (a comment's id) in the
 * encoded state, so a state that holds `stripped` at all is rebuilt in a
 * fresh `Y.Doc` from its other roots, each handled as `rootKindOf` says;
 * one that never held it is answered as it is. Answers the whole state
 * (`Y.encodeStateAsUpdate`); throws on bytes a `Y.Doc` cannot apply, that
 * are not a whole state, or, when rebuilding, that hold a root the layout
 * does not write (`rootKindOf` answers `undefined`). `noun` names the
 * document in those errors.
 */
export const stripRootFromYjsUpdate = (
  update: Uint8Array,
  stripped: string,
  rootKindOf: (name: string) => YjsRootKind | undefined,
  noun: string,
): Uint8Array => {
  const source = new Y.Doc();
  try {
    Y.applyUpdate(source, update);
    // An anchor waiting on what it builds on is not in `share` yet, so an
    // incomplete update is refused before the check for anchors.
    if (source.store.pendingStructs !== null || source.store.pendingDs !== null) {
      throw new Error(`Not a whole ${noun} state.`);
    }
    if (!source.share.has(stripped)) return update;
    const roots = [...source.share.keys()].map((name) => {
      const kind = rootKindOf(name);
      if (kind === undefined) throw new Error(`Not a ${noun} state.`);
      return { name, kind };
    });
    const target = new Y.Doc();
    try {
      target.transact(() => {
        for (const { name, kind } of roots) {
          if (kind === "strip") continue;
          if (kind === "array") {
            const items = source.getArray<unknown>(name).toArray();
            target.getArray<unknown>(name).insert(0, items.map(copyOf));
            continue;
          }
          const to = target.getMap<unknown>(name);
          for (const [key, value] of source.getMap<unknown>(name).entries()) {
            to.set(key, copyOf(value));
          }
        }
      });
      return Y.encodeStateAsUpdate(target);
    } finally {
      target.destroy();
    }
  } finally {
    source.destroy();
  }
};
