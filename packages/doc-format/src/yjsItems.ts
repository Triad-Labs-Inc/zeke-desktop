import * as Y from "yjs";

/**
 * What Yjs keeps of a type beneath its public face: the item that placed it
 * in its doc, whose id no edit changes, and the items its text is made of.
 */

/** The item that placed `type` in its parent; `null` for one of the doc's own or one in no doc. */
export const itemOf = (type: Y.XmlFragment | Y.XmlText): Y.Item | null =>
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public way to it
  type._item;

/** The items of `text` in order, deleted ones too. */
export const itemsIn = (text: Y.XmlText): ReadonlyArray<Y.Item> => {
  const items: Array<Y.Item> = [];
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public way to it
  for (let item = text._start; item !== null; item = item.right) items.push(item);
  return items;
};
