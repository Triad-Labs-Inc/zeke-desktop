import type * as Y from "yjs";

/**
 * What names a block of a prose doc: the Yjs id of its element. Everyone who
 * holds the doc has the same one, and it stays while the block is edited in
 * place. The element must be in a doc.
 */
export const elementId = (element: Y.XmlElement): string => {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public way to an element's id
  const item = element._item;
  if (item === null) throw new Error("This element is in no doc.");
  return `${item.id.client.toString(36)}.${item.id.clock.toString(36)}`;
};
