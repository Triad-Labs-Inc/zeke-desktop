import * as Y from "yjs";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import { elementId, elementsOf } from "./studioDocModel.ts";

/**
 * Who wrote in a block, by the ids Yjs gives each open copy of a doc. Which
 * person an id is, only the doc's room knows. Yjs does not say who deleted
 * something, so a block somebody only took words out of names nobody.
 */

/** The copies that wrote something in `update`, which must be a Yjs update. */
export const docUpdateClientIds = (update: Uint8Array): ReadonlyArray<number> => [
  ...Y.parseUpdateMeta(update).from.keys(),
];

/** The Yjs state vector `bytes` hold, or `null`. */
export const readDocStateVector = (bytes: Uint8Array): ReadonlyMap<number, number> | null => {
  try {
    return Y.decodeStateVector(bytes);
  } catch {
    return null;
  }
};

const writtenSince = (
  parent: Y.XmlElement | Y.XmlText,
  since: ReadonlyMap<number, number>,
  into: Set<number>,
) => {
  const read = (item: Y.Item) => {
    const { client, clock } = item.id;
    if (clock + item.length > (since.get(client) ?? 0)) into.add(client);
    if (!(item.content instanceof Y.ContentType)) return;
    const { type } = item.content;
    if (type instanceof Y.XmlElement || type instanceof Y.XmlText) writtenSince(type, since, into);
  };
  /* oxlint-disable eslint/no-underscore-dangle -- Yjs has no public way to the items of a type */
  for (const [key, item] of parent._map) {
    // Given to a block that has none by whichever copy sees it first: nobody's words.
    if (key !== "blockId") read(item);
  }
  for (let item = parent._start; item !== null; item = item.right) read(item);
  /* oxlint-enable eslint/no-underscore-dangle */
};

/**
 * The copies that wrote in each block of `sinceOf`, after the state vector
 * it is given with. A block the doc no longer holds is not in the answer.
 */
export const readDocBlockEditors = (
  update: Uint8Array,
  sinceOf: ReadonlyMap<string, ReadonlyMap<number, number>>,
): ReadonlyMap<string, ReadonlySet<number>> => {
  const editors = new Map<string, ReadonlySet<number>>();
  if (sinceOf.size === 0) return editors;
  const ydoc = decodeYDocFromUpdate(update);
  try {
    for (const element of elementsOf(ydoc.getXmlFragment(docYjsFragmentName))) {
      const id = elementId(element);
      const since = sinceOf.get(id);
      if (since === undefined) continue;
      const clients = new Set<number>();
      writtenSince(element, since, clients);
      editors.set(id, clients);
    }
    return editors;
  } finally {
    ydoc.destroy();
  }
};
